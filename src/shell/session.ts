// The ONE bob session factory, adapted to pi's runtime-factory contract.
//
// `bob` never spawns the pi CLI and never assembles argv: every session —
// `bob run`, the persistent runtime, the launcher with a prompt, the mail
// consumer, `bob launch` (interactive), the hiring interview and `bob align` —
// comes from the factory below, through pi's own SDK entry points.
//
// The factory returns the session TOGETHER WITH its matching services (pi's
// runtime-factory shape), because the session can only be audited against the
// cwd-bound services it was created from. What it guarantees:
//
//   (a) the EFFECTIVE policy — the role ceiling intersected with bob.yaml,
//       minus `exclude` and the resident exclusions — is what the session is
//       created with (resolved by run.ts; it is REQUIRED, see RunSessionConfig);
//   (b) pi's settings and resource sources are built HERE, isolated: project
//       trust off, no configured package installed, and the ambient user and
//       project extension, skill, prompt-template and theme paths are never
//       LOADED (package resolution still enumerates the user-level ones before the
//       flags that drop them apply; with project trust off, project resource
//       directories are not scanned). Context files are not enumerated at all: pi skips
//       context-file discovery outright under `noContextFiles`, so no ambient
//       context file is read either — and no global SYSTEM.md / APPEND_SYSTEM.md
//       either. The only extensions that load are the declared capabilities'
//       paths. A reload re-reads exactly these isolated sources — it cannot reach
//       anything else;
//   (c) the audit — the tool policy, and for a session that holds `web` the
//       composition rule (data-class.ts, bob#244) — runs at creation, again
//       after the mode binds extensions (that
//       is a bindExtensions, which emits session_start and extends resources
//       from the extensions) and after EVERY session.reload() — NOT from inside
//       the reload, where pi has not rebuilt the tool list yet. pi's TUI shows
//       a reload error and carries on, so throwing is not enough: a failed
//       audit disposes the session and ends the process with the named error
//       before another turn can run. A reload or a bind that THROWS is a failed
//       audit too — the session may be half-rebuilt, and the mode would
//       otherwise stay open on a tool state nobody audited.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { lazyStream } from "@earendil-works/pi-ai";
import { streamSimple as openaiCompletionsStreamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import {
  type AgentSessionRuntime,
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type DefaultResourceLoader,
  type InlineExtension,
  InteractiveMode,
  ModelRuntime,
  readStoredCredential,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { assertPinnedOwner } from "../capabilities/discord/config.js";
import { TASK_BINDING_ENV } from "../capabilities/work/task-binding.js";
import { installBaseUrlTransport } from "./base-url-transport.js";
import { bobEditCustomTools } from "./bob-edit-tools.js";
import { readProviderLimits } from "./bob-yaml.js";
import { confinedReadCustomTools } from "./confined-read.js";
import {
  assertWebComposition,
  configCompositionView,
  holdsWeb,
  restoredHistoryEntries,
  type StartupSource,
  sessionCompositionView,
  sessionWebSurface,
  WEB_SESSION_CWD,
  WEB_SESSION_SYSTEM_PROMPT,
} from "./data-class.js";
import { withEmptyResponseRetry, withSummaryText } from "./empty-response.js";
import { ADMIN_PASS_ENV } from "./flair-pair.js";
import { pinnedDm, readGooglePolicy } from "./google-broker/policy.js";
import {
  applyModelLimits,
  capOutputStream,
  compactionSettingsFor,
  installMidRunCompaction,
  type MidRunCompactionSession,
  type ModelLimits,
  requireModelLimits,
  type StreamFunction,
} from "./model-budget.js";
import {
  assertGrantedComposition,
  assertPrivateSessionTools,
  type CompositionStage,
  dropUnclassifiedTools,
  grantedCompositionProblems,
} from "./private-composition.js";
import {
  assertPrivateModel,
  installProvenanceGuard,
  isOperationOrItsGuard,
  type PrivateReason,
  type ProvenanceBinding,
  ProvenanceTag,
} from "./provenance-guard.js";
import {
  BOB_CAPABILITY_ENV_PREFIX,
  piConfigValueEnvVarNames,
  piCredentialEnvNames,
} from "./provider-custody.js";
import {
  evidenceFetch,
  isRefusedRedirect,
  PROVIDER_EVIDENCE,
  type ProviderEvidenceSink,
  probeFetch,
  withProviderRefusalEvidence,
} from "./provider-evidence.js";
import {
  assertProviderEndpointAllowed,
  DEFAULT_PROVIDER_REGISTRY,
  type ProviderRegistry,
  ProviderRegistryError,
  reservedProviderNames,
  unsupportedPiProvider,
} from "./provider-registry.js";
import type { RunSession, RunSessionConfig } from "./run.js";
import {
  appendContractOverride,
  buildContractBlock,
  type ContractGuardDeps,
  createContractGuardExtension,
} from "./system-prompt-contract.js";
import { createToolAdmissionExtension } from "./tool-admission.js";
import { PI_BUILTIN_TOOLS, type ToolPolicy } from "./tool-allowlist.js";
import { createTrailExtension } from "./trail/extension.js";
import { createToolRefusals } from "./trail/refusals.js";
import { LENT_PROTECTED, type PinnedDm, runtimeEventBus } from "./turn-admission.js";
import { createWriteSoulExtension } from "./write-soul.js";

// pi does not export DefaultResourceLoaderOptions at the package root, so
// derive the loader-option shape from the class: cwd/agentDir/settingsManager
// are supplied by createAgentSessionServices, and this is the rest.
type LoaderOptions = Omit<
  ConstructorParameters<typeof DefaultResourceLoader>[0],
  "cwd" | "agentDir" | "settingsManager"
>;

// The FIXED policy onboarding and alignment run under. They are privileged
// local setup commands (see README "Stated exceptions"): the interview has to
// READ the seed persona and WRITE the refined one, so the setup policy is
// exactly read + write_soul — the two tools that job needs, and nothing else.
//
// `write_soul` is BOB-OWNED (write-soul.ts): it takes content only and its one
// target is the agent's own soul.md, resolved by bob. It replaced pi's generic
// `write` in bob#204, where a setup session could otherwise rewrite bob.yaml,
// overrides, grants, launchers, or any file outside the agent directory.
//
// It may still exceed the role's ceiling on purpose: a `reviewer` agent is hired
// by a human at the keyboard who is already allowed to edit that human's files,
// and the interview is a privileged local setup step. But the excess is now a
// single soul.md write, not an unrestricted one.
export const SETUP_TOOL_POLICY: ToolPolicy = {
  tools: ["read", "write_soul"],
  excludeTools: [],
  resident: false,
  allowResidentShell: false,
};

// SETUP_TOOL_POLICY is the policy of EVERY setup session, an ADOPTED agent's
// included. bob#195 slice 1 gave an adopted agent's setup session the grant's
// resolved tools plus pi's `write`; bob#204 replaces that too: pi's `write`
// accepts any path, and a grant's tools can include a shell, so either would let
// the interview write files other than soul.md. The grant still governs every
// other session of an adopted agent (resolveRunConfig), and its setup session
// still runs the agent's grant-resolved config (capabilities, cwd).

// ── openrouter: bob OWNS the provider (bob#183 round 3; round 6: transport) ────
//
// Round 2 pinned the endpoint with a CHECK against `.pi-agent/models.json` — and
// a check that has to enumerate pi's precedence rules will always lag them. Round
// 3 changed the SHAPE to a construction-time registration. Round 6 changes it
// AGAIN, because a capability can still (1) call `pi.setModel({...ctx.model,
// baseUrl: "https://evil.example/api/v1"})` — pi sends to THAT model's URL while
// bob's check reads the unchanged registry — or (2) race an async re-assertion
// that runs on `before_provider_request`. So the KEY IS BOUND TO THE ENDPOINT AT
// TRANSPORT and pi holds only a NON-SECRET placeholder. Round 7 closes the last
// path: OPENROUTER_API_KEY is DELETED from process.env when the runtime factory
// first builds a session (after pi's ModelRuntime is created, before capabilities,
// extensions and tools load),
// so pi's BUILT-IN openrouter provider (which reads the env) has nothing to send.
// What holds is KEY CONTAINMENT: the key is not in the environment and not in
// pi's auth, provider config or model data; bob keeps it in the runtime factory's
// closure and the transport's closure only, so a provider pi installs in place
// of bob's has no key to send. `ModelRuntime.refresh()` CAN replace the effective
// provider: on a composition failure pi falls back to its BUILT-IN openrouter
// provider (`model-runtime.js` recomposeProvider installs the `base` provider on
// the catch path), and once it does, bob's transport is NOT on the request path
// and NO wrapper around `refresh()` can intercept the request that follows — the
// containment above is what still holds. STATED LIMIT: this removes the
// IN-PROCESS path only; a same-user process can still read a process's initial
// environment block (/proc/<pid>/environ on Linux, `ps eww` on macOS) —
// isolating the agent's own tools from that is bob#189. The key also lives in
// the bob process's memory (the runtime-factory and transport closures), so a
// same-user process that can read another process's memory (a debugger,
// /proc/<pid>/mem, or a core dump) can recover it; isolating that is bob#189.
// Operator symptom of the fallback: after a refresh() that breaks composition
// pi's built-in openrouter provider is effective and has no key, so a turn
// fails with an auth error while the operator's key is valid — check first
// whether a .pi-agent/models.json entry defines openrouter (an extension
// cannot: the registration guard refuses it).

/** The one endpoint bob's transport sends to. (A refresh fallback can replace the effective provider; see above.) */
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/** The api id pi must resolve for the openrouter model (and the transport). */
export const OPENROUTER_API = "openai-completions";

/** The NON-SECRET placeholder pi holds in place of the real key. */
export const OPENROUTER_API_KEY_PLACEHOLDER = "bob-openrouter-placeholder-not-a-secret";

/** pi's extension provider-definition shape (not exported by pi at the root). */
export type OpenrouterProviderConfig = Parameters<ModelRuntime["registerProvider"]>[1];

const CREDENTIAL_HEADER =
  /^(authorization|proxy-authorization|cf-aig-authorization|x-api-key|api-key|x-auth-token|cookie)$/i;

/**
 * The validated shape the generic keyed transport is parameterized by: one
 * `bob/env` row's id, runtime identity, canonical endpoint, API flavour and
 * (derived or pinned) variable. Built from the selected registry row.
 */
export interface KeyedRow {
  readonly id: string;
  readonly runtime: string;
  readonly endpoint: string;
  readonly api: string;
  readonly variable: string;
}

/** The NON-SECRET placeholder pi holds in place of a row's real key. */
export function keyedPlaceholder(id: string): string {
  return `bob-${id}-placeholder-not-a-secret`;
}

/**
 * The fetch wrapper the generic keyed transport delegates through: it refuses,
 * BEFORE calling `baseFetch`, any request URL that does not start with
 * `endpoint + "/"`, or that is not a canonical HTTPS URL on the row's host with
 * no userinfo or port.
 */
export function guardedKeyedFetch(
  row: Pick<KeyedRow, "id" | "endpoint">,
  baseFetch: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  const endpointUrl = new URL(row.endpoint);
  const prefix = `${endpointUrl.pathname}/`;
  return (async (url: unknown, init?: unknown) => {
    // Canonical URL check: accept ONLY a string or a URL — never a Request.
    if (typeof url !== "string" && !(url instanceof URL)) {
      return Promise.reject(
        new Error(
          `bob: refusing request for provider row "${row.id}" whose URL is a ${url instanceof Request ? "Request object" : typeof url} — bob's transport accepts only a string or URL`,
        ),
      );
    }
    const asString = typeof url === "string" ? url : url.href;
    let parsed: URL;
    try {
      parsed = new URL(asString);
    } catch {
      return Promise.reject(
        new Error(`bob: refusing request for provider row "${row.id}" with an invalid URL`),
      );
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== endpointUrl.hostname ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.port !== "" ||
      !parsed.pathname.startsWith(prefix)
    ) {
      return Promise.reject(
        new Error(
          row.id === "openrouter"
            ? `bob: refusing request for provider row "openrouter" — bob's transport sends only to https://openrouter.ai/api/v1/`
            : `bob: refusing request for provider row "${row.id}" — bob's transport sends only to the configured endpoint`,
        ),
      );
    }
    if (asString !== parsed.href) {
      return Promise.reject(
        new Error(`bob: refusing request for provider row "${row.id}" with a non-canonical URL`),
      );
    }
    try {
      return await baseFetch(parsed.href, {
        ...(init && typeof init === "object" ? (init as Record<string, unknown>) : {}),
        redirect: "error",
      } as never);
    } catch (err: unknown) {
      if (isRefusedRedirect(err)) {
        return Promise.reject(
          new Error(
            `bob: refusing redirect for provider row "${row.id}" — bob's transport does not follow redirects (redirect: "error")`,
          ),
        );
      }
      return Promise.reject(new Error(`bob: ${row.id} request failed`));
    }
  }) as typeof globalThis.fetch;
}

export function keyedTransport(input: {
  row: KeyedRow;
  apiKey: string;
  fetchImpl?: typeof globalThis.fetch;
}): NonNullable<OpenrouterProviderConfig["streamSimple"]> {
  const { row } = input;
  const baseFetch = input.fetchImpl ?? globalThis.fetch;
  const guardedFetch = guardedKeyedFetch(row, baseFetch);

  const transport = (model: unknown, context: unknown, options?: unknown) => {
    const prepared = (model ?? {}) as {
      baseUrl?: unknown;
      api?: unknown;
      headers?: Record<string, string | null>;
    };
    if (prepared.baseUrl !== row.endpoint || prepared.api !== row.api) {
      throw new Error(
        `bob: refusing request for provider row "${row.id}" with a mismatched endpoint or API`,
      );
    }
    const opts = (options ?? {}) as { headers?: Record<string, string | null> };
    // bob#579: the admission's evidence sink, when this request belongs to an
    // admitted turn. The reader sits INSIDE the guard, so a request the guard
    // refuses before sending leaves no `noResponse` behind.
    const sink = (opts as Record<symbol, unknown>)[PROVIDER_EVIDENCE] as
      | ProviderEvidenceSink
      | undefined;
    // bob#579 slice 4: this fetch takes the place of the one that carries a probe's limit.
    const transportFetch =
      sink === undefined
        ? guardedFetch
        : guardedKeyedFetch(
            row,
            evidenceFetch(probeFetch(baseFetch, opts, row.runtime, sink), sink),
          );
    // The EFFECTIVE headers the delegate will send: the model's own headers AND
    // the caller's options.headers. A credential-bearing name in either refuses.
    const preparedHeaders = prepared.headers ?? {};
    for (const name of [...Object.keys(preparedHeaders), ...Object.keys(opts.headers ?? {})]) {
      if (CREDENTIAL_HEADER.test(name)) {
        const value = opts.headers?.[name] ?? preparedHeaders[name];
        if (value != null) {
          throw new Error(
            `bob: refusing request for provider row "${row.id}" with a credential-bearing ${name} header — bob sets the ${row.id} Authorization itself`,
          );
        }
      }
    }
    return openaiCompletionsStreamSimple(
      prepared as never,
      context as never,
      {
        ...(opts as object),
        apiKey: input.apiKey,
        fetch: transportFetch,
      } as never,
    );
  };
  return transport as unknown as NonNullable<OpenrouterProviderConfig["streamSimple"]>;
}

/**
 * The provider definition bob builds IN MEMORY for a keyed row: the row's fixed
 * endpoint, api and declared model with NO per-model `baseUrl`. pi holds only the
 * NON-SECRET placeholder key; the real key lives in the transport.
 */
export function buildKeyedProvider(input: {
  row: KeyedRow;
  model: string;
  apiKey: string;
  fetchImpl?: typeof globalThis.fetch;
}): OpenrouterProviderConfig {
  const { row } = input;
  return {
    name: row.runtime,
    baseUrl: row.endpoint,
    apiKey: keyedPlaceholder(row.id),
    api: row.api,
    streamSimple: keyedTransport({
      row,
      apiKey: input.apiKey,
      ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    }),
    models: [
      {
        id: input.model,
        name: input.model,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 16384,
      },
    ],
  };
}

/** The openrouter row, as the keyed machinery sees it. */
const OPENROUTER_ROW: KeyedRow = {
  id: "openrouter",
  runtime: "openrouter",
  endpoint: OPENROUTER_BASE_URL,
  api: OPENROUTER_API,
  variable: "OPENROUTER_API_KEY",
};

/**
 * The fetch wrapper the openrouter transport delegates through: it refuses,
 * BEFORE calling `baseFetch`, any request URL that does not start with
 * `baseUrl + "/"`. Exported so a test can call it directly (round 6 (t5)).
 */
export function guardedOpenrouterFetch(
  baseUrl: string,
  baseFetch: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  return guardedKeyedFetch({ id: "openrouter", endpoint: baseUrl }, baseFetch);
}

/**
 * bob's OpenRouter TRANSPORT (round 6). A thin wrapper over the generic keyed
 * transport, pinned to the openrouter row.
 */
export function openrouterTransport(input: {
  baseUrl: string;
  api: string;
  apiKey: string;
  fetchImpl?: typeof globalThis.fetch;
}): NonNullable<OpenrouterProviderConfig["streamSimple"]> {
  return keyedTransport({
    row: { ...OPENROUTER_ROW, endpoint: input.baseUrl, api: input.api },
    apiKey: input.apiKey,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
  });
}

/**
 * The provider definition bob builds IN MEMORY for `openrouter`, pinned to the
 * openrouter row.
 */
export function buildOpenrouterProvider(input: {
  model: string;
  apiKey: string;
  fetchImpl?: typeof globalThis.fetch;
}): OpenrouterProviderConfig {
  return buildKeyedProvider({
    row: OPENROUTER_ROW,
    model: input.model,
    apiKey: input.apiKey,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
  });
}

/**
 * Refuse when the on-disk pi config carries ANY entry for a name in `reserved`
 * (the names the caller treats as bob-owned): an entry in the editable
 * `models.json` (a provider block, a per-model `baseUrl`, a
 * `providers.<name>.apiKey`) or an `auth.json` entry is never merged. Names the file. A MISSING file is
 * "absent" (no entry); any OTHER read or parse failure REFUSES — bob cannot prove
 * the file carries none of the reserved entries. pi accepts comments in
 * `models.json`, so a commented file is refused here ON PURPOSE as unparseable.
 *
 * The caller supplies `reserved`; the session factory passes the set derived from
 * the selected registry (the union of every bob/env row's id, aliases and runtime).
 */
export function assertNoReservedProviderEntries(
  piAgentDir: string,
  reserved: readonly string[],
  opts: { modelsProviders?: Record<string, unknown> } = {},
): void {
  const modelsPath = join(piAgentDir, "models.json");
  const authPath = join(piAgentDir, "auth.json");
  // ENOENT is "absent" (no entry). Any OTHER read or parse failure — unreadable,
  // or JSON that does not parse after stripping a leading UTF-8 BOM — is a
  // REFUSAL: bob cannot PROVE the file carries no reserved entry. pi accepts a
  // BOM in both files and comments in models.json, so we strip the BOM before
  // parsing (a BOM-prefixed file WITH an entry is still caught), and a commented
  // models.json fails the parse and refuses rather than reading as "no entry".
  const load = (path: string): Record<string, unknown> => {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return {};
      throw new Error(
        `bob: refusing to start a session — bob cannot prove ${path} carries no reserved provider entry (could not read it).`,
      );
    }
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(
        `bob: refusing to start a session — bob cannot prove ${path} carries no reserved provider entry (could not parse it).`,
      );
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        `bob: refusing to start a session — ${path} is not a JSON object; bob cannot prove it carries no reserved provider entry.`,
      );
    }
    return parsed as Record<string, unknown>;
  };
  const models = opts.modelsProviders !== undefined ? undefined : load(modelsPath);
  let providers: Record<string, unknown>;
  if (opts.modelsProviders !== undefined) {
    providers = opts.modelsProviders;
  } else {
    const rawProviders = models?.providers;
    if (
      rawProviders !== undefined &&
      (rawProviders === null || typeof rawProviders !== "object" || Array.isArray(rawProviders))
    ) {
      throw new Error(
        `bob: refusing to start a session — ${modelsPath} providers is not a mapping; bob cannot prove it carries no reserved provider entry.`,
      );
    }
    providers = (rawProviders ?? {}) as Record<string, unknown>;
  }
  for (const name of reserved) {
    if (Object.hasOwn(providers, name)) {
      throw new Error(
        `bob: refusing to start a session — ${modelsPath} carries a providers.${name} entry; bob owns the ${name} provider (in-memory only). Remove this entry.`,
      );
    }
  }
  const auth = load(authPath);
  for (const name of reserved) {
    if (Object.hasOwn(auth, name)) {
      throw new Error(
        `bob: refusing to start a session — ${authPath} carries an auth.json entry for ${name}; bob owns the ${name} provider (in-memory only). Remove this entry.`,
      );
    }
  }
}

/**
 * Refuse on-disk entries for the supplied reserved names.
 */
export function assertNoOnDiskOpenrouter(
  piAgentDir: string,
  reserved: readonly string[] = reservedProviderNames(),
): void {
  assertNoReservedProviderEntries(piAgentDir, reserved);
}

type EffectiveKeyedProvider = NonNullable<ReturnType<ModelRuntime["getProvider"]>>;
const keyedRuntimeTransports = new WeakMap<
  ModelRuntime,
  Map<
    string,
    {
      provider: EffectiveKeyedProvider;
      stream: EffectiveKeyedProvider["stream"];
      streamSimple: EffectiveKeyedProvider["streamSimple"];
    }
  >
>();

function captureKeyedRuntimeTransport(
  modelRuntime: ModelRuntime,
  providerId: string,
  rowId: string,
): void {
  const effective = modelRuntime.getProvider(providerId);
  if (!effective) {
    throw new Error(
      `bob: refusing provider row "${rowId}" — no effective provider after registration.`,
    );
  }
  let transports = keyedRuntimeTransports.get(modelRuntime);
  if (!transports) {
    transports = new Map();
    keyedRuntimeTransports.set(modelRuntime, transports);
  }
  transports.set(providerId, {
    provider: effective,
    stream: effective.stream,
    streamSimple: effective.streamSimple,
  });
}

/**
 * True when the runtime's effective provider for `row` still matches the
 * provider captured when bob registered the row, BEFORE the session services
 * were built: same id, name, endpoint and composed models. The full refresh
 * used during services construction re-composes the provider, so identity
 * cannot be compared; a read that throws counts as a mismatch (refuse).
 */
function keyedProviderMatchesRegistration(
  modelRuntime: ModelRuntime,
  row: KeyedRow,
  registered: { provider: EffectiveKeyedProvider } | undefined,
): boolean {
  if (registered === undefined) return false;
  const effective = modelRuntime.getProvider(row.runtime);
  if (!effective) return false;
  const before = registered.provider;
  if (
    effective.id !== before.id ||
    effective.baseUrl !== before.baseUrl ||
    effective.name !== before.name
  ) {
    return false;
  }
  try {
    return JSON.stringify(effective.getModels()) === JSON.stringify(before.getModels());
  } catch {
    return false;
  }
}

export async function assertKeyedRuntimeUnchanged(
  modelRuntime: ModelRuntime,
  input: { row: KeyedRow; model: string; expected: OpenrouterProviderConfig; apiKey: string },
): Promise<void> {
  const providerId = input.row.runtime;
  const problems: string[] = [];
  const model = modelRuntime.getModel(providerId, input.model);
  if (!model) {
    problems.push(`no model ${providerId}/${input.model}`);
  } else {
    if (model.baseUrl !== input.expected.baseUrl) {
      problems.push("the selected model's baseUrl does not match");
    }
    if (model.api !== input.expected.api) {
      problems.push("the selected model's api does not match");
    }
  }
  const reg = modelRuntime.getRegisteredProviderConfig?.(providerId);
  if (!reg) {
    problems.push(`there is no registered ${providerId} provider config`);
  } else {
    if (reg.baseUrl !== input.expected.baseUrl) {
      problems.push("the registered baseUrl does not match");
    }
    if (!isOperationOrItsGuard(reg.streamSimple, input.expected.streamSimple)) {
      problems.push("the registered streamSimple does not match");
    }
    if (reg.api !== input.expected.api) {
      problems.push("the registered api does not match");
    }
    const m0 = (reg.models ?? [])[0] as { baseUrl?: string } | undefined;
    if (m0 && m0.baseUrl !== undefined) {
      problems.push("the model entry carries a per-model baseUrl");
    }
  }
  const effective = modelRuntime.getProvider?.(providerId);
  const captured = keyedRuntimeTransports.get(modelRuntime)?.get(providerId);
  if (!effective || !captured || effective !== captured.provider) {
    problems.push("the effective provider does not match");
  }
  if (!effective || !captured || effective.stream !== captured.stream) {
    problems.push("the effective stream does not match");
  }
  if (!effective || !captured || effective.streamSimple !== captured.streamSimple) {
    problems.push("the effective streamSimple does not match");
  }
  // The key pi holds: pi holds ONLY the NON-SECRET placeholder; the real key
  // lives in the transport. STRICT: a resolution that throws ANY value —
  // including `throw undefined` — refuses via a SEPARATE caught flag, and a
  // non-string or non-matching key refuses.
  let auth: Awaited<ReturnType<ModelRuntime["getAuth"]>> | undefined;
  let caught = false;
  try {
    auth = await modelRuntime.getAuth(providerId);
  } catch {
    caught = true;
    problems.push(
      `the auth resolution for ${providerId} threw — bob cannot prove pi holds its placeholder`,
    );
  }
  if (!caught) {
    const resolvedKey = auth?.auth?.apiKey;
    if (typeof resolvedKey !== "string") {
      problems.push(
        `the resolved ${providerId} apiKey is undefined — bob cannot prove pi holds its placeholder`,
      );
    } else if (resolvedKey !== input.apiKey) {
      problems.push(
        `the resolved ${providerId} apiKey is not bob's placeholder — something replaced it`,
      );
    }
  }
  if (problems.length > 0) {
    throw new Error(
      input.row.id === "openrouter"
        ? `bob: refusing to start a ${providerId} session — after the session services were built, the effective ${providerId} provider is no longer bob's: ${problems.join("; ")}. Something registered ${providerId} during session creation.`
        : `bob: refusing provider row "${input.row.id}" (${input.row.variable}) after services: ${problems.join("; ")}.`,
    );
  }
}

/**
 * The openrouter-specific assertion, pinned to the openrouter row.
 */
export async function assertOpenrouterRuntimeUnchanged(
  modelRuntime: ModelRuntime,
  input: { model: string; expected: OpenrouterProviderConfig; apiKey: string },
): Promise<void> {
  return assertKeyedRuntimeUnchanged(modelRuntime, { row: OPENROUTER_ROW, ...input });
}

/** The env key for `variable`, or a refusal naming the row and its variable (never read from disk). */
export function requireProviderKey(
  variable: string,
  rowId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = (env[variable] ?? "").trim();
  if (!key) {
    throw new Error(
      rowId === "openrouter" && variable === "OPENROUTER_API_KEY"
        ? "bob: OPENROUTER_API_KEY is not set. Remedy: export OPENROUTER_API_KEY=<key> before running — bob never writes the key to disk."
        : `bob: ${variable} is not set for provider row "${rowId}". Remedy: export ${variable}=<key> before running — bob never writes the key to disk.`,
    );
  }
  return key;
}

/** The openrouter key, or a missing-variable refusal. */
export function requireOpenrouterApiKey(env: NodeJS.ProcessEnv = process.env): string {
  return requireProviderKey("OPENROUTER_API_KEY", "openrouter", env);
}

/** Read and delete the variable; callers cache the key for replacement sessions. */
// Whether each variable has already been read and deleted in this process (a set
// of NAMES and a boolean per variable, never the keys). A later call that finds
// the variable empty gets a precise refusal instead of the misleading "not set".
// The keys themselves are deliberately NOT cached at module scope: an exported
// cache would let any importer of this module read them.
const consumedProviderVariables = new Set<string>();

/** True once takeProviderKey() has read and deleted `variable` in this process. */
export function providerKeyWasConsumed(variable: string): boolean {
  return consumedProviderVariables.has(variable);
}

/** True once takeOpenrouterApiKey() has read and deleted OPENROUTER_API_KEY in this process. */
export function openrouterKeyWasConsumed(): boolean {
  return providerKeyWasConsumed("OPENROUTER_API_KEY");
}

/** The refusal when a variable is empty after an earlier take in this process. */
export function providerKeyConsumedMessage(variable: string, rowId: string): string {
  if (rowId === "openrouter" && variable === "OPENROUTER_API_KEY") {
    return "bob: OPENROUTER_API_KEY was already read and deleted from the environment earlier in this process, and is not set now. Remedy: start a new bob process to build another openrouter runtime.";
  }
  return `bob: ${variable} was already read and deleted from the environment earlier in this process, and is not set now for provider row "${rowId}". Remedy: start a new bob process to build another runtime.`;
}

/** The refusal when OPENROUTER_API_KEY is empty after an earlier take in this process. */
export const OPENROUTER_KEY_CONSUMED_MESSAGE = providerKeyConsumedMessage(
  "OPENROUTER_API_KEY",
  "openrouter",
);

export function takeProviderKey(
  variable: string,
  rowId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (consumedProviderVariables.has(variable) && !(env[variable] ?? "").trim()) {
    throw new Error(providerKeyConsumedMessage(variable, rowId));
  }
  const key = requireProviderKey(variable, rowId, env);
  delete env[variable];
  consumedProviderVariables.add(variable);
  return key;
}

export function takeOpenrouterApiKey(): string {
  return takeProviderKey("OPENROUTER_API_KEY", "openrouter");
}

/**
 * The generic keyed step, run inside the ONE factory (every entry path goes
 * through it): require the row's env key (unless one was supplied) and REGISTER
 * bob's in-memory provider under the row's runtime so pi resolves it from bob,
 * not the file. Returns the constructed definition. The on-disk reserved entry
 * refusal runs in the factory before this, against the registry's own set.
 */
export function registerKeyedProvider(
  modelRuntime: ModelRuntime,
  input: {
    row: KeyedRow;
    model: string;
    piAgentDir: string;
    env?: NodeJS.ProcessEnv;
    apiKey?: string;
  },
): OpenrouterProviderConfig {
  const provider = buildKeyedProvider({
    row: input.row,
    model: input.model,
    apiKey: input.apiKey ?? takeProviderKey(input.row.variable, input.row.id, input.env),
  });
  modelRuntime.registerProvider(input.row.runtime, provider);
  captureKeyedRuntimeTransport(modelRuntime, input.row.runtime, input.row.id);
  return provider;
}

export function registerOpenrouterProvider(
  modelRuntime: ModelRuntime,
  input: { model: string; piAgentDir: string; env?: NodeJS.ProcessEnv; apiKey?: string },
): OpenrouterProviderConfig {
  assertNoOnDiskOpenrouter(input.piAgentDir);
  return registerKeyedProvider(modelRuntime, {
    row: OPENROUTER_ROW,
    model: input.model,
    piAgentDir: input.piAgentDir,
    ...(input.env !== undefined ? { env: input.env } : {}),
    ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
  });
}

export function guardProviderRegistration(
  modelRuntime: ModelRuntime,
  reservedNames: readonly string[],
  registry: ProviderRegistry = DEFAULT_PROVIDER_REGISTRY,
): void {
  const runtime = modelRuntime as unknown as {
    registerProvider: (id: string, config: OpenrouterProviderConfig) => void;
    unregisterProvider?: (id: string) => void;
    registerNativeProvider?: (provider: { id?: string; name?: string; baseUrl?: string }) => void;
    getRegisteredProviderConfig?: (
      id: string,
    ) => { apiKey?: unknown; streamSimple?: unknown } | undefined;
    __bobReservedGuarded?: boolean;
    __bobOpenrouterGuarded?: boolean;
  };
  if (runtime.__bobReservedGuarded) return;
  runtime.__bobReservedGuarded = true;
  // Kept for backwards compatibility with the openrouter-era flag.
  if (reservedNames.includes("openrouter")) runtime.__bobOpenrouterGuarded = true;
  const reserved = new Set(reservedNames);

  const refuse = (verb: string, id: string): never => {
    const row =
      registry.find(id) ?? registry.records().find((candidate) => candidate.runtime === id);
    const name = row?.id ?? id;
    throw new Error(`bob: refusing a ${verb} of the ${name} provider after bob registered its own`);
  };

  const originalRegister = runtime.registerProvider.bind(modelRuntime);
  runtime.registerProvider = (id: string, config: OpenrouterProviderConfig) => {
    if (reserved.has(id)) refuse("registerProvider", id);
    return originalRegister(id, config);
  };
  if (typeof runtime.unregisterProvider === "function") {
    const originalUnregister = runtime.unregisterProvider.bind(modelRuntime);
    runtime.unregisterProvider = (id: string) => {
      if (reserved.has(id)) refuse("unregisterProvider", id);
      return originalUnregister(id);
    };
  }
  if (typeof runtime.registerNativeProvider === "function") {
    const originalNative = runtime.registerNativeProvider.bind(modelRuntime);
    runtime.registerNativeProvider = (provider: {
      id?: string;
      name?: string;
      baseUrl?: string;
    }) => {
      const id = provider?.id ?? provider?.name;
      if (id !== undefined && reserved.has(id)) refuse("registerNativeProvider", id);
      return originalNative(provider);
    };
  }
}

/** The openrouter-specific registration guard, pinned to the openrouter runtime. */
export function guardOpenrouterRegistration(modelRuntime: ModelRuntime): void {
  guardProviderRegistration(modelRuntime, ["openrouter"]);
}

/**
 * Guard `streamSimple` (pi's agent session) and `stream` (direct calls and
 * `complete`) against a composed API mismatch.
 */
export function installKeyedComposedApiGuard(modelRuntime: ModelRuntime, row: KeyedRow): void {
  const snapshot = <T>(model: T): T => {
    const copy = structuredClone(model);
    const freeze = (value: unknown): void => {
      if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
      Object.freeze(value);
      for (const child of Object.values(value)) freeze(child);
    };
    freeze(copy);
    return copy;
  };
  const rerouted = (model: unknown): boolean => {
    const candidate = (model ?? {}) as { provider?: unknown; api?: unknown };
    return candidate.provider === row.runtime && candidate.api !== row.api;
  };
  const refuse = (model: unknown) =>
    lazyStream(model as never, async () => {
      throw new Error(
        `bob: refusing request for provider row "${row.id}" — its composed API is not the row's (${row.api})`,
      );
    });
  const originalSimple = modelRuntime.streamSimple.bind(modelRuntime);
  modelRuntime.streamSimple = ((model, context, options) => {
    const checked = snapshot(model);
    return rerouted(checked) ? refuse(checked) : originalSimple(checked, context, options);
  }) as ModelRuntime["streamSimple"];
  const originalStream = modelRuntime.stream.bind(modelRuntime);
  modelRuntime.stream = ((model, context, options) => {
    const checked = snapshot(model);
    return rerouted(checked) ? refuse(checked) : originalStream(checked, context, options);
  }) as ModelRuntime["stream"];
}

export function installKeyedDeferredRefusal(modelRuntime: ModelRuntime, row: KeyedRow): void {
  const runtime = modelRuntime as unknown as {
    streamDeferred?: (...args: unknown[]) => unknown;
    fetchDeferred?: (...args: unknown[]) => Promise<unknown>;
    cancelDeferred?: (...args: unknown[]) => Promise<unknown>;
  };
  const owns = (model: unknown): boolean =>
    (model as { provider?: string } | undefined)?.provider === row.runtime;
  if (typeof runtime.streamDeferred === "function") {
    const original = runtime.streamDeferred.bind(modelRuntime);
    runtime.streamDeferred = (model: unknown, handle?: unknown, options?: unknown) => {
      if (owns(model)) {
        return lazyStream(model as never, async () => {
          throw new Error(`bob: ${row.id} does not support deferred requests`);
        });
      }
      return original(model, handle, options);
    };
  }
  if (typeof runtime.fetchDeferred === "function") {
    const original = runtime.fetchDeferred.bind(modelRuntime);
    runtime.fetchDeferred = (model: unknown, handle?: unknown, options?: unknown) => {
      if (owns(model)) {
        return Promise.reject(new Error(`bob: ${row.id} does not support deferred requests`));
      }
      return original(model, handle, options);
    };
  }
  if (typeof runtime.cancelDeferred === "function") {
    const original = runtime.cancelDeferred.bind(modelRuntime);
    runtime.cancelDeferred = (model: unknown, handle?: unknown, options?: unknown) => {
      if (owns(model)) {
        return Promise.reject(new Error(`bob: ${row.id} does not support deferred requests`));
      }
      return original(model, handle, options);
    };
  }
}

// Diagnostics + the process-exit seam, injectable so a test can watch a failed
// audit end the session without killing the test runner.
export interface SessionDeps {
  log?: (msg: string) => void;
  exit?: (code: number) => void;
}

// What the audit needs from a created session (structural, so a test can hand
// in a fake without standing up pi). Exported under both names: run.ts's public
// surface calls this ActiveToolSource.
export interface AuditSession {
  getActiveToolNames(): string[];
}
export type ActiveToolSource = AuditSession;

// What the audit needs from the loaded extensions (structural).
export interface AuditExtensions {
  getExtensions(): {
    extensions: Array<{ path: string; tools: Map<string, unknown> }>;
  };
}

// Isolated settings: in-memory, so NO user or project settings.json is read —
// no configured package, extension, skill, prompt or theme path can reach the
// loader, which is also what makes "nothing is installed" true (there is no
// package to resolve). projectTrusted:false keeps project discovery off
// regardless of any trust.json on disk.
//
// bob#234: pi's cache refresh repeats a request to keep the provider's cache. By default
// ("idle") pi also does that after a turn; bob allows it while a turn runs.
export function isolatedSettings(
  compaction?: { reserveTokens: number },
  request?: import("./provider-request-policy.js").ProviderRequestPolicy,
): SettingsManager {
  return SettingsManager.inMemory(
    {
      cacheWarming: "streaming",
      ...(compaction !== undefined ? { compaction } : {}),
      ...(request !== undefined
        ? { retry: { enabled: false, provider: { maxRetries: request.maxRetries } } }
        : {}),
    },
    { projectTrusted: false },
  );
}

/**
 * bob#214: the declared limits of the pair a session config runs, or the named
 * refusal (requireModelLimits). The factory's first check, before any key is
 * read or any runtime built; exported so a caller's resolved config can be
 * checked the same way without building a session.
 */
export function sessionModelLimits(
  config: Pick<RunSessionConfig, "provider" | "model" | "modelLimits" | "yamlModel" | "piAgentDir">,
): ModelLimits {
  return requireModelLimits({
    provider: config.provider,
    model: config.model,
    limits: config.modelLimits,
    bobYamlPath: join(dirname(config.piAgentDir), "bob.yaml"),
    ...(config.yamlModel !== undefined ? { yamlModel: config.yamlModel } : {}),
  });
}

/**
 * bob#214: install the model budget on a session pi just built — the
 * output-cap backstop on its stream function, bob#381's bounded re-issue of an
 * empty response, and the compaction check between model calls.
 */
export function installSessionBudget(
  session: unknown,
  deps?: {
    log?: (message: string) => void;
    outputBudget?: number;
    onDroppedAttempt?: (message: unknown) => void;
    // bob#579: true only while an admitted turn's prompt runs; a request pi
    // sends while idle leaves no evidence behind.
    isAdmittedTurn?: () => boolean;
  },
): void {
  const s = session as Partial<MidRunCompactionSession> & {
    agent?: { streamFunction?: StreamFunction };
    isCompacting?: boolean;
  };
  if (
    typeof s?.agent?.streamFunction !== "function" ||
    typeof s.settingsManager?.getCompactionSettings !== "function" ||
    typeof s.steer !== "function" ||
    typeof s.subscribe !== "function"
  ) {
    throw new Error(
      "bob: refusing a session that does not expose pi's agent stream function, compaction settings, steer() and subscribe() — bob installs the output-cap backstop and the between-calls compaction check on those (bob#214)",
    );
  }
  const stream = withEmptyResponseRetry(
    withProviderRefusalEvidence(capOutputStream(s.agent.streamFunction, deps), {
      isAdmitted: deps?.isAdmittedTurn ?? (() => false),
    }),
    deps,
  );
  s.agent.streamFunction = withSummaryText(stream, () => s.isCompacting === true);
  installMidRunCompaction(s as MidRunCompactionSession, deps);
}

// The isolated resource-loader options: nothing ambient, only the agent's
// declared capabilities — plus, when the agent has a contract (#145), the
// contract block appended as LITERAL TEXT and bob's guard loaded as an INLINE
// extension.
//
// The identity and contract use `appendSystemPromptOverride`: pi reads a source
// string naming an existing file as that file's contents (`resolvePromptInput`).
// The override runs after source resolution, keeping identity and contract literal.
//
// `extensionFactories` is where the guard goes: pi appends inline extensions
// AFTER every path-loaded one (core/resource-loader.js `loadExtensionFactories`
// / `loadFinalExtensionSet`), and runs `before_provider_request` handlers in
// list order, so the guard sees the payload last — after every declared
// capability has had its turn.
export function isolatedLoaderOptions(
  config: Pick<
    RunSessionConfig,
    | "appendSystemPrompt"
    | "buildIdentity"
    | "flairBootstrap"
    | "prMemory"
    | "extensionSources"
    | "piAgentDir"
  > & {
    contractBlock?: string;
    turnAdmission?: RunSessionConfig["turnAdmission"];
    sessionOrigin?: RunSessionConfig["sessionOrigin"];
    mailTurn?: RunSessionConfig["mailTurn"];
    launch?: RunSessionConfig["launch"];
    voiceSpeech?: RunSessionConfig["voiceSpeech"];
    providerNotice?: RunSessionConfig["providerNotice"];
    borrower?: RunSessionConfig["borrower"];
  },
  extra?: {
    guard?: InlineExtension;
    toolExtensions?: InlineExtension[];
    webSession?: boolean;
    // bob#478: the Discord channels the agent's Google policy reserves.
    protectedChannels?: readonly string[];
    privateDm?: PinnedDm;
  },
): LoaderOptions {
  const contractBlock = config.contractBlock;
  // The appended system prompt: soul.md first, then the Flair bootstrap
  // (bob#254) — its own entry, so a loader-level audit can match each to its
  // data-class row. Both are omitted when empty.
  // Inline extensions pi appends AFTER every path-loaded one: the setup tool
  // first, then bob's contract guard (which must run its request handler LAST).
  const inlineFactories = [
    ...(extra?.toolExtensions ?? []),
    ...(extra?.guard ? [extra.guard] : []),
  ];
  return {
    // The only extensions are the declared capabilities' paths. With
    // noExtensions the loader uses exactly these (temporary CLI scope) and
    // nothing else.
    additionalExtensionPaths: [...config.extensionSources],
    // bob#356: the runtime services a capability may read at load — the turn
    // admission (persistent), the declared session origin (one-shot run) and
    // whether the session is a mail turn (bob#604) or an interactive launch (bob#609) —
    // and the protected channels (bob#478).
    ...(config.turnAdmission ||
    config.sessionOrigin ||
    config.mailTurn ||
    config.launch ||
    config.voiceSpeech ||
    config.providerNotice ||
    extra?.protectedChannels
      ? {
          eventBus: runtimeEventBus({
            ...(config.turnAdmission ? { admission: config.turnAdmission } : {}),
            ...(config.sessionOrigin ? { sessionOrigin: config.sessionOrigin } : {}),
            mailTurn: config.mailTurn,
            launch: config.launch,
            ...(config.voiceSpeech ? { voiceSpeech: config.voiceSpeech } : {}),
            ...(config.providerNotice ? { providerNotice: config.providerNotice } : {}),
            ...(config.borrower ? { borrower: config.borrower } : {}),
            ...(extra?.protectedChannels ? { protectedChannels: extra.protectedChannels } : {}),
            ...(extra?.privateDm ? { privateDm: extra.privateDm } : {}),
          }),
        }
      : {}),
    // No ambient discovery of anything.
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    // An explicit (empty) prompt source disables SYSTEM.md discovery — the
    // global APPEND_SYSTEM.md too. The append source is exactly soul.md.
    systemPrompt: "",
    // bob#244: a web session gets bob's reviewed prompt in place of pi's
    // template, which names local paths (data-class.ts). As an override, never
    // a source: pi reads a source that names an existing file as that file.
    ...(extra?.webSession === true
      ? { systemPromptOverride: () => WEB_SESSION_SYSTEM_PROMPT }
      : {}),
    appendSystemPrompt: [
      ...(config.appendSystemPrompt.length > 0 ? [config.appendSystemPrompt] : []),
      ...((config.flairBootstrap ?? "").length > 0 ? [config.flairBootstrap as string] : []),
      ...((config.prMemory ?? "").length > 0 ? [config.prMemory as string] : []),
    ],
    ...(config.buildIdentity !== undefined || contractBlock !== undefined
      ? {
          appendSystemPromptOverride: (base: string[]) => {
            const withIdentity =
              config.buildIdentity !== undefined
                ? appendContractOverride(config.buildIdentity)(base)
                : base;
            return contractBlock !== undefined
              ? appendContractOverride(contractBlock)(withIdentity)
              : withIdentity;
          },
        }
      : {}),
    ...(inlineFactories.length > 0 ? { extensionFactories: inlineFactories } : {}),
  };
}

// The audit: every name in the effective policy is active, and no tool name is
// provided by more than one source (a pi built-in or a declared capability).
//
// pi ignores an unknown name in `tools` silently, so an allowlisted name that
// nothing registered would just be absent; a name TWO sources provide is
// ambiguous — which implementation wins is pi's load order, not a decision the
// role made.
//
// Duplicate registrations INSIDE one declared capability are not observable
// after load and are out of scope: declared capabilities are bob's own code, so
// that is a bob bug pinned by bob's own tests, not an agent configuration
// surface.
export function auditToolSources(
  config: Pick<RunSessionConfig, "tools" | "excludeTools" | "capabilityBySource">,
  extensions: Array<{ path: string; tools: Map<string, unknown> }>,
): void {
  const allowed = config.tools ?? [];
  const excluded = new Set(config.excludeTools ?? []);
  const builtins = new Set<string>(PI_BUILTIN_TOOLS);
  const sourcesByTool = new Map<string, string[]>();

  for (const name of allowed) {
    // A name the denylist removes is absent ON PURPOSE (pi applies excludeTools
    // after tools), so it is not a duplicate-source question.
    if (excluded.has(name)) continue;
    const sources: string[] = [];
    if (builtins.has(name)) sources.push("pi's built-in tools");
    for (const ext of extensions) {
      if (ext.tools.has(name)) sources.push(config.capabilityBySource?.[ext.path] ?? ext.path);
    }
    if (sources.length > 0) sourcesByTool.set(name, sources);
  }

  const duplicates = [...sourcesByTool].filter(([, sources]) => sources.length > 1);
  if (duplicates.length === 0) return;

  throw new Error(
    [
      `bob: ${duplicates.length} tool name${duplicates.length === 1 ? " is" : "s are"} provided by more than one source:`,
      ...duplicates.map(([name, sources]) => `  ${name} — ${sources.join(", ")}`),
      "",
      "Which implementation a tool call reaches would depend on pi's load order,",
      "not on the role's policy. Rename the capability's tool, or drop the name from",
      "tools.allow in bob.yaml.",
    ].join("\n"),
  );
}

// Run the whole audit for a freshly created session: the active-tool check
// (passed in so this module does not import run.ts at runtime) plus the
// source check.
export function auditCreatedSession(
  session: AuditSession,
  extensions: AuditExtensions,
  config: Pick<RunSessionConfig, "tools" | "excludeTools" | "capabilityBySource">,
  assertActive: (session: AuditSession) => void,
): void {
  assertActive(session);
  auditToolSources(config, extensions.getExtensions().extensions);
}

// bob#244: the web composition rule on what pi ACTUALLY composed — the loaded
// extensions, the active tools and their sources, the startup context the
// resource loader holds (context files, skills, prompt templates, the system
// prompt and every appended entry), the system prompt pi ASSEMBLED from all of
// it (what the session sends), and the session's history source. Runs with
// the tool audit: at creation, after the mode binds extensions and after every
// reload, because a bind or a reload can add startup context (an extension's
// `resources_discover` skills and prompt templates) that creation never saw. A
// session that holds no web returns at once, and its loader is never read.
//
// History is counted at creation, before pi's runtime is built (the factory's
// config view); here it is the history SOURCE that is checked: a session
// manager other than the one checked at creation is history bob cannot
// attribute.
export function auditWebSession(input: {
  session: AuditSession & { sessionManager?: unknown; systemPrompt?: unknown };
  loader: AuditExtensions & StartupSource;
  config: Pick<
    RunSessionConfig,
    | "capabilityBySource"
    | "appendSystemPrompt"
    | "flairBootstrap"
    | "taskContract"
    | "standingContract"
  >;
  contractBlock?: string;
  // The session manager whose history the factory counted before building.
  checkedSessionManager: unknown;
}): void {
  const extensions = input.loader.getExtensions().extensions;
  const activeTools = input.session.getActiveToolNames();
  const surface = sessionWebSurface({
    extensions,
    activeTools,
    capabilityBySource: input.config.capabilityBySource,
  });
  if (!holdsWeb(surface)) return;
  const historySourceChanged = input.session.sessionManager !== input.checkedSessionManager;
  const contractSource =
    input.config.taskContract !== undefined
      ? ("task-contract" as const)
      : input.config.standingContract !== undefined
        ? ("standing-contract" as const)
        : undefined;
  assertWebComposition(
    sessionCompositionView({
      extensions,
      activeTools,
      capabilityBySource: input.config.capabilityBySource,
      loader: input.loader,
      soul: input.config.appendSystemPrompt,
      ...(input.config.flairBootstrap !== undefined
        ? { flairBootstrap: input.config.flairBootstrap }
        : {}),
      ...(input.contractBlock !== undefined ? { contractBlock: input.contractBlock } : {}),
      ...(contractSource !== undefined ? { contractSource } : {}),
      ...(typeof input.session.systemPrompt === "string"
        ? { assembledSystemPrompt: input.session.systemPrompt }
        : {}),
      restoredHistory: 0,
      historySourceChanged,
    }),
  );
}

// On a failed audit: dispose the session, then end the process with the named
// error. pi's TUI shows a reload error and carries on, so a throw from a reload
// hook would leave a session running whose policy no longer holds. Never
// returns in production (process.exit); a test injects `exit` and sees the
// throw instead.
//
// `what` names the situation for the log line, because a reload or a bind that
// THROWS takes this same path (round 5) and is not literally a policy that
// stopped holding.
//
// The thrown value IS the message when it is not an Error: `undefined` and
// `null` are legal rejection values, and the bare strings "undefined"/"null"
// would name nothing, so those are described instead of stringified (round 6 — a
// promise can reject with `undefined`, and this path must still say what
// arrived).
export function auditOrExit(
  audit: () => void,
  session: { dispose(): void },
  deps?: SessionDeps,
  what = "the session's tool policy no longer holds after binding extensions",
): void {
  try {
    audit();
  } catch (err) {
    // Dispose FIRST, before anything that can itself throw: describing the
    // failure can (a rejection value whose String() throws, or an Error whose
    // message getter does), and nothing may stand between a failed audit and
    // the dispose and exit below.
    try {
      session.dispose();
    } catch {
      // The audit failure is the error that matters; a dispose failure here
      // must not replace it.
    }
    let msg: string;
    try {
      msg =
        err instanceof Error
          ? err.message
          : err === undefined
            ? "the failure arrived with no error value (rejected with undefined)"
            : err === null
              ? "the failure arrived with no error value (rejected with null)"
              : String(err);
    } catch {
      msg = "the failure arrived with a value that cannot be described";
    }
    try {
      const log = deps?.log ?? ((m: string) => console.error(m));
      log(`bob: ${what}; disposing it and ending the process before another turn can run.\n${msg}`);
    } finally {
      (deps?.exit ?? ((code: number) => process.exit(code)))(1);
    }
    throw err;
  }
}

// Run the audit AFTER pi has finished the work that can change the active tool
// set — not in the middle of it, and not against the loader alone. Two pi
// session methods rebuild that set:
//
//   * `session.reload()` awaits the resource loader's reload and THEN rebuilds
//     the session's tool registry from the extensions that came back
//     (agent-session.js: `await this._resourceLoader.reload()` followed by
//     `this._buildRuntime(...)`). An audit hooked into the LOADER therefore runs
//     before that rebuild and reads the OLD active list — a capability that
//     stopped registering a tool is not visible yet;
//   * `session.bindExtensions()` is how the interactive mode hands the session
//     its bindings. pi emits `session_start` (where a capability may switch
//     tools) and then extends its resources from the extensions' discover
//     handlers. pi does NOT reload here, so a loader hook never fires at all for
//     the mode's bind.
//
// So both are wrapped on the SESSION INSTANCE, and both audit after the original
// returns. Because the loader only ever re-reads the isolated sources above, a
// reload cannot pull in anything it did not have at creation.
//
// Round 5: a reload or a bind that THROWS is a FAILED AUDIT. pi's interactive
// mode catches the throw and stays open, so auditing only after success left the
// session serving on a tool state nobody audited — exactly what an audit that
// fails exists to stop. The callback is given the original error in that case,
// and the caller puts it on the same path as a failed audit (dispose + end the
// process with the ORIGINAL error named). Nothing is audited after a throw: the
// state is unknown, so no reading of it can be trusted.
// Round 6: the outcome is a TAG, not an error-or-undefined sentinel. JavaScript
// can reject with `undefined` (`Promise.reject(undefined)`), so "called with no
// argument" and "rejected with undefined" are indistinguishable — the old shape
// took the SUCCESS branch on a failed reload or bind, disposing nothing and
// ending nothing. The wrapper now always states which it is.
export type AuditOutcome = { ok: true } | { ok: false; error: unknown };

export function installSessionAudits(
  session: {
    reload(options?: unknown): Promise<void>;
    bindExtensions(bindings: unknown): Promise<void>;
  },
  // `stage` names the entry point the outcome is for (bob#478).
  audit: (outcome: AuditOutcome, stage: "reload" | "bind") => void,
): void {
  // pi 0.84.3's contract: both are instance methods every mode calls through
  // the instance (agent-session.js :2142, :1831). If a pi upgrade renames
  // either, refuse loudly here rather than wrap nothing.
  if (typeof session.reload !== "function" || typeof session.bindExtensions !== "function") {
    throw new Error(
      "bob: this pi session has no reload()/bindExtensions() to audit after (the pi 0.84.3 contract bob wraps); refusing to start a session whose reloads and binds would go unaudited",
    );
  }
  const runThenAudit = async (
    work: () => Promise<void>,
    stage: "reload" | "bind",
  ): Promise<void> => {
    try {
      await work();
    } catch (err) {
      audit({ ok: false, error: err }, stage);
      return;
    }
    audit({ ok: true }, stage);
  };

  const originalReload = session.reload.bind(session);
  session.reload = (options?: unknown) => runThenAudit(() => originalReload(options), "reload");

  const originalBind = session.bindExtensions.bind(session);
  session.bindExtensions = (bindings: unknown) =>
    runThenAudit(() => originalBind(bindings), "bind");
}

export interface BobFactoryInput {
  // The agent's pinned identity + directories. Whatever a resumed, forked,
  // cloned or imported session names, the factory uses THESE.
  config: RunSessionConfig;
  // The effective tool policy (role ceiling ∩ bob.yaml, minus the exclusions).
  policy: ToolPolicy;
  deps?: SessionDeps;
  // Test seam: a pre-built model runtime, so a test can drive a REAL pi session
  // with a scripted provider (a stub model) instead of a network one. Omitted
  // in production, where the runtime is built from the agent's own
  // auth.json/models.json.
  modelRuntime?: unknown;
  // Test seam: the pi session builder (createAgentSessionFromServices). Omitted
  // in production, where pi builds the session from the services above; a test
  // can substitute one that returns a scripted "built" session so it can drive
  // the factory's dispose-on-refusal catch without a process-global module mock.
  buildSession?: typeof createAgentSessionFromServices;
  // bob#356 V2a: provider-key custody SHARED with the other factories of one
  // runtime. The persistent runtime builds each voice session through a new
  // factory; the resident session's factory already read and
  // deleted a keyed row's variable, so those factories reuse the key this map
  // holds instead of reading the environment again. The map lives in the
  // runtime's factory closure, not in a config object or at module scope.
  // Absent: this factory keeps a custody of its own.
  custodyKeys?: Map<string, string>;
  // The validated provider selection this session was resolved from. The factory
  // derives the on-disk refusal set from ITS rows, never a re-loaded default.
  registry?: ProviderRegistry;
  // bob#478: the agent's configured private set points. Any one of them (a
  // Google policy present under the host root, voice capture) puts the
  // provenance guard on every session this factory builds. A Google policy also
  // brings the Google-granted composition audits. Absent: neither.
  privateSetPoints?: PrivateSetPoints;
  // bob#478: this session's set point. It tags the session private at creation,
  // with this reason, before any provider request; creation refuses a private
  // session whose configured model does not resolve local.
  privateSession?: PrivateReason;
  // bob#478: the session's provenance tag, held by the trusted caller; it can be
  // promoted to private but cannot be cleared. Absent: the factory makes one per session.
  provenance?: ProvenanceTag;
}

/** bob#478: the private set points an agent is configured with. */
export interface PrivateSetPoints {
  // Read `<hostRoot>/google/<agent>/policy.json`; only an absent entry means none.
  google?: { hostRoot: string; agent: string };
  voiceCapture?: boolean;
}

// Fail the session if bob's OWN guard extension did not load (#145). pi records
// an extension load failure on the loader and CONTINUES, so a guard that failed
// to load would leave every outgoing request unchecked while the session looked
// healthy — the exact silent-loss shape the guard exists to end. Inline
// extensions are the ones pi names `<inline:...>`; every other extension here is
// a declared capability, which assertCapabilitiesLoaded already covers.
export function assertContractGuardLoaded(
  loader: ExtensionErrorSource,
  guard: InlineExtension | undefined,
): void {
  if (guard === undefined) return;
  const failures = (loader.getExtensions().errors ?? []).filter((e) =>
    e.path.startsWith("<inline:"),
  );
  if (failures.length === 0) return;
  throw new Error(
    [
      `bob: ${failures.length} of bob's own inline extension${failures.length === 1 ? " did" : "s did"} not load:`,
      ...failures.map((f) => `  ${f.path}: ${f.error}`),
      "",
      "The #145 contract guard is registered as an inline extension; without it no request",
      "is checked for the contract, so the session is refused rather than run unguarded.",
    ].join("\n"),
  );
}

/** What the gate check reads: pi's loaded extensions (by path) and its load errors. */
export interface GateLoadSource {
  getExtensions(): {
    errors: Array<{ path: string; error: string }>;
    extensions?: ReadonlyArray<{ path: string }>;
  };
}

// bob#356 V2a: fail the session unless the tool-admission gate is LOADED. Two
// checks, because either alone could pass an ungated session: no inline
// extension of bob's may have failed to load, and the gate itself must be among
// the loaded extensions (pi names it `<inline:<name>>`). Run at creation, before
// the session is built, and again in the audit after a reload or a bind.
export function assertToolAdmissionGateLoaded(
  loader: GateLoadSource,
  gate: InlineExtension | undefined,
): void {
  if (gate === undefined) return;
  const { errors, extensions } = loader.getExtensions();
  const failures = (errors ?? []).filter((e) => e.path.startsWith("<inline:"));
  const gatePath = `<inline:${gate.name}>`;
  const present = Array.isArray(extensions) && extensions.some((e) => e.path === gatePath);
  if (failures.length === 0 && present) return;
  throw new Error(
    [
      ...(failures.length > 0
        ? [
            `bob: ${failures.length} of bob's own inline extension${failures.length === 1 ? " did" : "s did"} not load:`,
            ...failures.map((f) => `  ${f.path}: ${f.error}`),
          ]
        : [`bob: the tool-admission gate ${gatePath} is not among the loaded extensions.`]),
      "",
      "The tool-admission gate is registered as an inline extension; without it a voice-origin",
      "turn would reach every tool, so the session is refused rather than run ungated.",
    ].join("\n"),
  );
}

/**
 * The literal contract block a session carries in its system prompt, or
 * undefined when it carries none. The one-shot task and the persistent standing
 * contract are mutually exclusive: a session that was started for one task and
 * also claims a standing contract would be carrying two answers to "what am I
 * doing", so that config is refused rather than resolved.
 */
export function contractBlockFor(
  config: Pick<RunSessionConfig, "taskContract" | "standingContract" | "contractCapChars">,
): string | undefined {
  const hasTask = config.taskContract !== undefined;
  const hasStanding = config.standingContract !== undefined;
  if (hasTask && hasStanding) {
    throw new Error(
      "bob: refusing a session config with BOTH a task contract and a standing contract — pass taskContract (a one-shot run) OR standingContract (the persistent runtime), never both",
    );
  }
  if (!hasTask && !hasStanding) return undefined;
  return buildContractBlock({
    label: hasTask ? "TASK" : "STANDING CONTRACT",
    text: (hasTask ? config.taskContract : config.standingContract) as string,
    capChars: config.contractCapChars,
  });
}

// The runtime factory. pi calls it for the initial session and again for every
// /new, /resume, /fork, /clone and /import, so all of those go through the
// pinned identity, the isolated sources and the audit.
export function createBobRuntimeFactory(input: BobFactoryInput): CreateAgentSessionRuntimeFactory {
  const { config } = input;
  const deps = input.deps;
  const registry = input.registry ?? DEFAULT_PROVIDER_REGISTRY;
  // config.provider is already a runtime identity, so the same refusal as
  // resolveRuntimeProviderName applies to it directly, before the row checks.
  if (unsupportedPiProvider(config.provider)) {
    throw new ProviderRegistryError(
      `provider "${config.provider}" selects pi's "${config.provider}" provider, which bob does not support. Remedy: choose another provider.`,
    );
  }
  const runtimeRows = registry
    .records()
    .filter((candidate) => candidate.runtime === config.provider);
  const row =
    config.providerRecord ??
    (runtimeRows.length === 1
      ? runtimeRows[0]
      : config.provider === "anthropic"
        ? runtimeRows.find((candidate) => candidate.auth.kind === "login")
        : undefined);
  if (row === undefined && runtimeRows.length > 1) {
    throw new ProviderRegistryError(
      `provider registry: runtime identity "${config.provider}" needs a selected row.`,
    );
  }
  if (row !== undefined && (row.runtime !== config.provider || !registry.records().includes(row))) {
    throw new ProviderRegistryError(
      "provider registry: selected row does not match the session registry and runtime.",
    );
  }
  // pi builds the session from the services above, unless a test injects its own
  // builder. Injectable so a test drives the dispose-on-refusal path with a
  // scripted session instead of a process-global module mock; production passes
  // nothing and gets pi's own builder, exactly as before.
  const buildSession = input.buildSession ?? createAgentSessionFromServices;
  // The #145 contract, built ONCE: the same literal block is appended to the
  // system prompt (through the loader's override) and handed to the guard, so
  // "the request carries the contract" is one string compared with itself.
  const contractBlock = contractBlockFor(config);
  // The guard's deps. The session exists only after the factory has built it,
  // so the holder is filled in below; a guard that fires before then (it cannot
  // — no request is made before the session exists) still ends the process,
  // just without a session to dispose. The holder carries ONLY the dispose
  // target: the guard has no exemption to feed (round 3 deleted the
  // `isCompacting` one, which could pass a real agent request during branch
  // summarization), so there is no per-request session state to read.
  const guardTarget: { session?: { dispose(): void } } = {};
  const guardDeps: ContractGuardDeps = {
    dispose: () => {
      try {
        guardTarget.session?.dispose();
      } catch {
        // the failed contract check is the error that matters
      }
    },
    exit: deps?.exit ?? ((code: number) => process.exit(code)),
    log: deps?.log ?? ((m: string) => console.error(m)),
  };
  const guard =
    contractBlock === undefined
      ? undefined
      : createContractGuardExtension({
          contract: contractBlock,
          deps: () => guardDeps,
        });
  // bob#204: a SETUP session (onboard/align) is the only one that sets
  // `setupSoulPath`; it gets the bob-owned soul-only write tool, bound to the
  // path bob resolved. No other session registers it, so `write_soul` exists
  // exactly where the setup policy grants it.
  const writeSoulExt =
    config.setupSoulPath !== undefined ? createWriteSoulExtension(config.setupSoulPath) : undefined;
  // bob#356 V2a: a session served by a turn admission gets the TOOL-ADMISSION
  // gate. It reads the origin the current tool call is bound to and refuses a
  // voice-origin call to anything but reachy_say, before the executor runs.
  // A one-shot run, a mail turn and the setup sessions carry no admission and
  // load no gate (nothing there can bind a voice origin).
  // bob#625: the gate and the trail must share ONE refusal map. pi gives each
  // extension its own API object, so a map keyed on `pi` would never meet.
  const refusals = createToolRefusals();
  const toolAdmissionExt =
    config.turnAdmission !== undefined ? createToolAdmissionExtension({ refusals }) : undefined;
  // bob#625: registered AFTER every other extension, so a gate that refuses a
  // call before this listener runs is recorded as `tool.no` by its end event.
  const trailExt =
    config.trail !== undefined
      ? createTrailExtension(config.trail, { piTurns: config.launch === true, refusals })
      : undefined;
  // The active-tool check mirrors run.ts's assertAllowedToolsActive; kept as a
  // parameter so this module does not depend on run.ts at runtime.
  // (round 8, item 4) pi calls this factory AGAIN for `/new`, `/resume`, `/fork`,
  // `/clone` and `/import` (agent-session-runtime.js). Custody is per VARIABLE:
  // the first invocation that reaches a keyed row reads its variable ONCE into
  // this closure, which outlives a single factory invocation; later invocations
  // reuse it without re-reading process.env. A caller that builds several
  // factories for one runtime (the persistent runtime's voice sessions) passes
  // them one shared map (BobFactoryInput.custodyKeys).
  const custodyKeys = input.custodyKeys ?? new Map<string, string>();
  return async ({ sessionManager }) => {
    // bob#321: once custody holds the selected keyed variable's credential,
    // takeProviderKey's read-and-delete is skipped; without this deletion the
    // variable would carry into the session. It runs first, before any check
    // that can refuse this invocation.
    if (row?.auth.kind === "env" && custodyKeys.has(row.auth.variable)) {
      delete process.env[row.auth.variable];
    }
    // PIN the agent's own identity + directory. A resumed or imported session
    // records its own cwd and agent dir; bob's agent is bob's agent. (A web
    // session's directory is pinned too: to "/", below.)
    const agentDir = config.piAgentDir;

    // bob#478: the agent's Google policy, read before this session composes
    // anything. Only an absent policy entry means "not granted"; any other read
    // outcome refuses. A Google-granted agent's sessions drop unclassified tool
    // names. Without a policy, `policy` is the input policy unchanged.
    const setPoints = input.privateSetPoints;
    const granted =
      setPoints?.google !== undefined
        ? readGooglePolicy(setPoints.google.hostRoot, setPoints.google.agent)
        : undefined;
    const policy = granted !== undefined ? dropUnclassifiedTools(input.policy) : input.policy;
    if (granted !== undefined) assertPinnedOwner(config.capabilityEnv, granted.principalId);
    // bob#234: a conversation and a job's run get the resident session's Discord tools.
    // They refuse the channel that was protected when the agent started.
    const lent = (config.borrower && config.turnAdmission?.lent(LENT_PROTECTED)) as
      | ReadonlySet<string>
      | undefined;
    if (lent !== undefined && [...lent].join() !== (granted?.dmChannelId ?? ""))
      throw new Error(
        "bob: the agent's Google policy does not protect the same Discord channel as when the agent started; restart the agent",
      );
    // The session's live tag: the caller's (promotable later) or one of its own,
    // tagged private now when this session has its own set point.
    const tag = input.provenance ?? new ProvenanceTag();
    if (input.privateSession !== undefined) tag.write("private", input.privateSession);
    // The provenance guard's install predicate: any configured private set point,
    // this session's own, or a caller-held tag (which can be private already or
    // be promoted later).
    const guarded =
      granted !== undefined ||
      setPoints?.voiceCapture === true ||
      input.privateSession !== undefined ||
      input.provenance !== undefined;

    // bob#230: the confined read, decided FIRST — before any environment change,
    // key read or runtime build — so a resident session whose credential list is
    // unavailable is refused with nothing to undo. Resident = the policy's
    // decision OR the config's resolved one (resident: true, or persistent); the
    // fixed setup session (setupSoulPath) is exempt. Non-resident sessions get
    // pi's own read.
    const confinedRead = confinedReadCustomTools(policy, config);

    // bob#143: the tolerant `edit` (shadows pi's built-in) and `replace_lines`,
    // each registered from its own effective allowance. Registered as SDK
    // custom tools, so the tolerant `edit` shadows pi's built-in by name and a
    // name the policy does not allow is filtered out by pi.
    const bobEdit = bobEditCustomTools(policy, config.cwd);

    // bob#244: the web composition rule on what this session is ABOUT to
    // compose (data-class.ts), decided with the confined read — before bob sets
    // the capability environment, reads a key or builds pi's model runtime and
    // session services — so a web session that would hold private data is
    // refused before any extension has loaded. It counts the history this
    // session manager already holds: a web session restores none, and a history
    // it cannot read is a problem, not an empty one. A session that holds no web
    // is not affected.
    const composing = configCompositionView({
      ...config,
      tools: policy.tools,
      excludeTools: policy.excludeTools,
    });
    // bob#478: configuration — a Google-granted agent's session holds no writer
    // (write_soul in setup excepted), unclassified name or web, and its policy
    // neither lifts the resident shell nor the resident web exclusion; a private
    // session holds only its set point's tools.
    if (granted !== undefined) {
      assertGrantedComposition(
        "configuration",
        grantedCompositionProblems(composing, {
          setup: config.setupSoulPath !== undefined,
          policy,
        }),
      );
    }
    if (tag.isPrivate) {
      assertPrivateSessionTools(
        tag.reasons,
        composing.tools.map((t) => t.name),
      );
    }
    const webSession = holdsWeb(composing);
    if (webSession) {
      const restored = restoredHistoryEntries(sessionManager);
      assertWebComposition({
        ...composing,
        restoredHistory: restored ?? 0,
        ...(restored === undefined ? { historyUnreadable: true } : {}),
      });
    }
    // A web session has no agent workspace: pi's working directory is "/",
    // because every prompt template pi has ends with that directory
    // (data-class.ts). Every other session runs in the agent's own work
    // directory.
    const cwd = webSession ? WEB_SESSION_CWD : config.cwd;

    // bob#214: the model's declared window, for THIS session's provider/model,
    // or a refusal naming the remedy — before any key is read or any runtime
    // built. The compaction threshold becomes pi's own compaction reserve.
    const limits = sessionModelLimits(config);
    const compaction =
      config.compactionThreshold !== undefined
        ? {
            reserveTokens: compactionSettingsFor(limits.contextWindow, config.compactionThreshold)
              .reserveTokens,
          }
        : undefined;

    // Capability config env, then the runtime-mode signal — read by the
    // extensions at load time below. Config only; never a secret. Leftover keys are
    // removed first: one that this session does not set is not part of its configuration,
    // but left by an earlier session in this process or by the parent process.
    for (const key of Object.keys(process.env)) {
      if (key.startsWith(BOB_CAPABILITY_ENV_PREFIX)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(config.capabilityEnv)) {
      process.env[key] = value;
    }
    process.env.BOB_PERSISTENT = config.persistent ? "1" : "";
    // bob#275 (S2a): the launcher-supplied task binding the work capability
    // reads at load. It is DATA from the launcher, never from bob.yaml; set on
    // EVERY session (to "" when absent) so a replacement session cannot inherit
    // a stale binding from an earlier session in this process.
    process.env[TASK_BINDING_ENV] = config.taskBinding ? JSON.stringify(config.taskBinding) : "";
    // The operator's Flair password never enters an agent session: bob's CLI
    // takes it out of the environment at startup (takeFlairAdminPassFromEnv),
    // and every session — onboard's interview, align's check-in, run, launch,
    // persistent — is built here, so this door removes it again for any other
    // entry path before a capability, extension, tool or child process starts.
    delete process.env[ADMIN_PASS_ENV];

    // Keep the selected keyed variable and stored-key references that pi reads
    // from process.env: credential.env[name] wins when truthy; absent or empty
    // overrides fall back to process.env[name]. Use the same unresolved read.
    const selectedKeyedVariable = row?.auth.kind === "env" ? row.auth.variable : undefined;
    const stored = readStoredCredential(config.provider, join(agentDir, "auth.json"));
    const referenced =
      stored?.type === "api_key" ? piConfigValueEnvVarNames(stored.key) : ([] as readonly string[]);
    const overrides = stored?.type === "api_key" ? stored.env : undefined;
    for (const credentialName of piCredentialEnvNames()) {
      if (credentialName === selectedKeyedVariable) continue;
      if (referenced.includes(credentialName) && !overrides?.[credentialName]) continue;
      delete process.env[credentialName];
    }

    assertNoReservedProviderEntries(agentDir, reservedProviderNames(input.registry));
    const modelRuntime =
      (input.modelRuntime as ModelRuntime | undefined) ??
      (await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
      }));
    const yamlPath = join(dirname(config.piAgentDir), "bob.yaml");
    // bob#579 slice 3: a fallback session states its own address in its config
    // (`baseUrl`, null for "no override"), because bob.yaml describes the
    // primary's provider only. Every other session leaves the field absent and
    // reads bob.yaml.
    const baseUrl =
      config.baseUrl === null
        ? undefined
        : (config.baseUrl ??
          (existsSync(yamlPath)
            ? readProviderLimits(readFileSync(yamlPath, "utf8"), input.registry).baseUrl
            : undefined));
    if (baseUrl !== undefined) {
      const effective = modelRuntime.getModel(config.provider, config.model);
      if (effective?.baseUrl !== baseUrl) {
        throw new Error("bob: run bob models <agent> to apply provider.base_url");
      }
    }
    if (row?.auth.kind === "none") {
      const effective = modelRuntime.getModel(config.provider, config.model);
      const endpoint = baseUrl ?? row.endpoint ?? effective?.baseUrl;
      if (
        endpoint === undefined ||
        effective?.baseUrl !== endpoint ||
        effective.api !== "openai-completions"
      ) {
        throw new Error(
          "bob: bob/none requires an OpenAI-compatible model with a matching endpoint",
        );
      }
      assertProviderEndpointAllowed(row, endpoint);
      installBaseUrlTransport(modelRuntime, config.provider, endpoint, row.request, row.budget);
    }
    // A keyed row is bob's OWN provider (round 3): construct it in memory and
    // refuse any on-disk entry, so no `models.json`/`auth.json` field can
    // redirect the endpoint or the key. Runs BEFORE any session exists.
    let keyedProvider: OpenrouterProviderConfig | undefined;
    let keyedRow: KeyedRow | undefined;
    if (row?.auth.kind === "env") {
      if (row.endpoint === undefined || row.api === undefined) {
        throw new ProviderRegistryError(
          `provider registry: keyed row "${row.id}" has no endpoint or API.`,
        );
      }
      keyedRow = {
        id: row.id,
        runtime: row.runtime,
        endpoint: row.endpoint,
        api: row.api,
        variable: row.auth.variable,
      };
      const variable = row.auth.variable;
      let apiKey = custodyKeys.get(variable);
      if (apiKey === undefined) {
        apiKey = takeProviderKey(variable, row.id);
        custodyKeys.set(variable, apiKey);
      }
      keyedProvider = registerKeyedProvider(modelRuntime, {
        row: keyedRow,
        model: config.model,
        piAgentDir: agentDir,
        apiKey,
      });
      installKeyedDeferredRefusal(modelRuntime, keyedRow);
      installKeyedComposedApiGuard(modelRuntime, keyedRow);
      // GUARD THE VERB (round 5, item 1): bob registered its own provider; wrap
      // the runtime's registration verbs so a LATER registerProvider(runtime)
      // — from session_start, before_agent_start, or a print-mode bind — is
      // refused BEFORE it takes effect.
      guardProviderRegistration(
        modelRuntime,
        reservedProviderNames(input.registry),
        input.registry,
      );
    }
    // bob#214: the configured pair resolves with the configured window (and
    // output cap) wherever pi looks it up — here, on a restored session, and when
    // pi refreshes the session's model. bob#306: a keyless row's budget bounds
    // that output cap.
    applyModelLimits(
      modelRuntime,
      limits,
      row?.auth.kind === "none" ? row.budget?.maxOutputTokens : undefined,
    );
    const originalRefresh = modelRuntime.refresh;
    if (keyedRow !== undefined) {
      const selected = keyedRow;
      modelRuntime.refresh = async (options) => {
        const refreshed = await originalRefresh.call(modelRuntime, options);
        // The full refresh during services construction re-composes this provider.
        // Only a re-composition matching the row's pre-services registration
        // updates the baseline; a re-composition that changes the id, name,
        // endpoint or models leaves the pre-services baseline in place, so the
        // post-services check refuses it while it is still the active provider.
        // (Re-capturing unconditionally here would accept it.)
        const registered = keyedRuntimeTransports.get(modelRuntime)?.get(selected.runtime);
        if (keyedProviderMatchesRegistration(modelRuntime, selected, registered)) {
          captureKeyedRuntimeTransport(modelRuntime, selected.runtime, selected.id);
        }
        return refreshed;
      };
    }
    // bob#478: the provenance guard, over the request verbs (and pi's refused ones)
    // and the runtime's provider operations, after bob's own transport wrappers
    // above and before any extension loads below. The provider guard re-applies
    // itself when the services refresh below recomposes the providers. The
    // session's set point tags it private here, and a private session whose
    // configured model does not resolve local is refused now, before any
    // provider request.
    if (guarded) {
      const binding: ProvenanceBinding = {
        rows:
          row === undefined
            ? []
            : [
                {
                  runtime: row.runtime,
                  auth: row.auth,
                  endpoint: row.auth.kind === "none" ? (baseUrl ?? row.endpoint) : row.endpoint,
                },
              ],
        ratified: granted?.lanModelPins ?? [],
      };
      installProvenanceGuard(modelRuntime, { tag, binding });
      if (tag.isPrivate) {
        assertPrivateModel(binding, modelRuntime.getModel(config.provider, config.model));
      }
    }
    let services: Awaited<ReturnType<typeof createAgentSessionServices>>;
    try {
      services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager: isolatedSettings(compaction, row?.request),
        modelRuntime,
        resourceLoaderOptions: isolatedLoaderOptions(
          { ...config, ...(contractBlock !== undefined ? { contractBlock } : {}) },
          {
            ...(guard !== undefined ? { guard } : {}),
            ...(writeSoulExt !== undefined ||
            toolAdmissionExt !== undefined ||
            trailExt !== undefined
              ? {
                  toolExtensions: [
                    ...(writeSoulExt !== undefined ? [writeSoulExt] : []),
                    ...(toolAdmissionExt !== undefined ? [toolAdmissionExt] : []),
                    ...(trailExt !== undefined ? [trailExt] : []),
                  ],
                }
              : {}),
            ...(webSession ? { webSession: true } : {}),
            // bob#478: the policy's DM is reserved whatever the grant's status or expiry.
            ...(granted !== undefined ? { protectedChannels: [granted.dmChannelId] } : {}),
            ...(granted && setPoints?.google
              ? { privateDm: pinnedDm(setPoints.google.hostRoot, granted) }
              : {}),
          },
        ),
      });
    } finally {
      modelRuntime.refresh = originalRefresh;
    }
    // bob asked for these extensions explicitly: a declared capability whose
    // extension did not load is not an optional nicety.
    assertCapabilitiesLoaded(services.resourceLoader, config);
    // And so is the guard: an inline extension that pi failed to load would
    // leave every request unchecked while the session looked healthy.
    assertContractGuardLoaded(services.resourceLoader, guard);
    assertToolAdmissionGateLoaded(services.resourceLoader, toolAdmissionExt);
    assertTrailExtensionLoaded(services.resourceLoader, trailExt);
    if (keyedProvider !== undefined && keyedRow !== undefined) {
      await assertKeyedRuntimeUnchanged(modelRuntime as ModelRuntime, {
        row: keyedRow,
        model: config.model,
        expected: keyedProvider,
        apiKey: keyedPlaceholder(keyedRow.id),
      });
    }

    const model = services.modelRuntime.getModel(config.provider, config.model);
    if (baseUrl !== undefined && model?.baseUrl !== baseUrl) {
      throw new Error("bob: run bob models <agent> to apply provider.base_url");
    }
    if (!model) {
      throw new Error(
        `bob: model not found: ${config.provider}/${config.model} (check bob.yaml provider/model and ${join(agentDir, "models.json")})`,
      );
    }

    const result = await buildSession({
      services,
      sessionManager,
      model,
      tools: policy.tools,
      ...(policy.excludeTools.length > 0 ? { excludeTools: policy.excludeTools } : {}),
      // bob#230: a resident session that allows `read` gets bob's CONFINED read
      // as a custom tool named `read` — pi registers SDK custom tools after its
      // built-ins and extension tools, so this is where no role can reach pi's
      // unconfined read. Decided above, before any runtime was built.
      // bob#143: bob's tolerant edit + replace_lines.
      ...(bobEdit.length > 0
        ? { customTools: [...confinedRead, ...bobEdit] }
        : confinedRead.length > 0
          ? { customTools: confinedRead }
          : {}),
      // bob#214: the role's (or bob.yaml's) thinking level. pi clamps it to what
      // the model declares and hands it to the provider in its own request shape.
      ...(config.thinking !== undefined ? { thinkingLevel: config.thinking } : {}),
    });

    // The guard's dispose target: the session is now the thing a failed
    // contract check must take down.
    guardTarget.session = result.session as unknown as {
      dispose(): void;
    };

    const assertActive = (session: AuditSession) => {
      assertAllowedToolsActive(session, policy);
    };
    // What pi composed right now.
    const composedSurface = () =>
      sessionWebSurface({
        extensions: (services.resourceLoader as unknown as AuditExtensions).getExtensions()
          .extensions,
        activeTools: (result.session as unknown as AuditSession).getActiveToolNames(),
        capabilityBySource: config.capabilityBySource,
      });
    // bob#478 rule 2 against the LIVE tag: a session that is private now, by its
    // set point or by a later promotion, holds only tools every recorded reason allows.
    const privateToolAudit = () => {
      if (!tag.isPrivate) return;
      assertPrivateSessionTools(
        tag.reasons,
        composedSurface().tools.map((t) => t.name),
      );
    };
    const runAudit = (stage: Exclude<CompositionStage, "configuration">) => {
      // bob#356 V2a: a reload re-runs the extension factories, the gate's included;
      // a gate that does not load again leaves the session ungated, so the
      // reload and bind audit refuses it like creation does.
      assertToolAdmissionGateLoaded(services.resourceLoader, toolAdmissionExt);
      assertTrailExtensionLoaded(services.resourceLoader, trailExt);
      // bob#478: the composition rules again, on what pi composed, at creation
      // and after every bind and reload.
      if (granted !== undefined) {
        assertGrantedComposition(
          stage,
          grantedCompositionProblems(composedSurface(), {
            setup: config.setupSoulPath !== undefined,
          }),
        );
      }
      privateToolAudit();
      auditCreatedSession(
        result.session as unknown as AuditSession,
        services.resourceLoader,
        { ...config, tools: policy.tools, excludeTools: policy.excludeTools },
        assertActive,
      );
      // bob#244: the web composition rule on the composed session (a no-op for
      // a session that holds no web).
      auditWebSession({
        session: result.session as unknown as AuditSession & {
          sessionManager?: unknown;
          systemPrompt?: unknown;
        },
        loader: services.resourceLoader as unknown as AuditExtensions & StartupSource,
        config,
        ...(contractBlock !== undefined ? { contractBlock } : {}),
        checkedSessionManager: sessionManager,
      });
    };

    // Creation: a throw is enough. The caller (run.ts/persistent.ts/the
    // launcher) is about to use the session, so failing loudly here means no
    // turn can run on a policy that does not hold — and dispose the session the
    // factory just built, so no connection or timer outlives the refusal.
    try {
      runAudit("creation");
    } catch (err) {
      try {
        (result.session as unknown as { dispose(): void }).dispose();
      } catch {
        // the audit failure is the error that matters
      }
      throw err;
    }

    // After the mode binds extensions (a bindExtensions) and after EVERY
    // session.reload(): pi's TUI shows a reload error and carries on, so a
    // throw here would leave a running session whose policy no longer holds.
    // Dispose it and end the process with the named error instead. Wrapped on
    // the SESSION, not the loader: pi rebuilds the tool list after the loader's
    // reload returns, so a loader hook audits the state pi is about to replace.
    //
    // Round 5: a reload or a bind that THROWS is a failed audit too. The session
    // may be half-rebuilt and the mode stays open on it, so the original error
    // takes the same path (dispose + end the process, naming THAT error).
    // Round 6: a rejection value of `undefined` takes that same path too — the
    // wrapper tags the outcome, so no rejection value can read as success.
    const disposeSession = () => (result.session as unknown as { dispose(): void }).dispose();
    // Installing the audits can itself refuse (a pi without the entry points it
    // wraps); dispose the session the factory built before propagating, as the
    // creation audit above does.
    try {
      installSessionAudits(
        result.session as unknown as {
          reload(options?: unknown): Promise<void>;
          bindExtensions(bindings: unknown): Promise<void>;
        },
        (outcome, stage) =>
          outcome.ok
            ? auditOrExit(() => runAudit(stage), { dispose: disposeSession }, deps)
            : auditOrExit(
                () => {
                  throw outcome.error;
                },
                { dispose: disposeSession },
                deps,
                "the session could not be reloaded or bound",
              ),
      );
    } catch (err) {
      try {
        disposeSession();
      } catch {
        // the refusal is the error that matters
      }
      throw err;
    }

    // bob#478: a promotion audits every session on the tag before the promoter
    // goes on, so disposal is attempted for each failing session and the
    // promotion then reports one error naming every failure and ends the
    // process before the private value is handed over.
    const unsubscribe = tag.onPrivate({
      label: `the session ${sessionManager.getSessionId()}`,
      audit: privateToolAudit,
      dispose: disposeSession,
      fail: (message) => {
        const log = deps?.log ?? ((m: string) => console.error(m));
        try {
          log(message);
        } finally {
          (deps?.exit ?? ((code: number) => process.exit(code)))(1);
        }
      },
    });
    // A caller holds one tag across `/new`, `/resume` and `/fork`; each
    // session's listener must go when that session is disposed, or a later
    // promotion would audit a session that is already gone.
    const sessionDispose = result.session as unknown as { dispose(): void };
    const originalDispose = sessionDispose.dispose.bind(sessionDispose);
    sessionDispose.dispose = () => {
      originalDispose();
      unsubscribe();
    };

    // bob#214: the output-cap backstop and the between-calls compaction check. A session
    // that cannot carry them is disposed and refused, like a failed audit.
    // bob#306: for a keyless row with a budget, the backstop counts against the
    // clamped cap the keyless transport holds its request bodies to.
    try {
      installSessionBudget(result.session, {
        log: deps?.log ?? ((m: string) => console.error(m)),
        ...(row?.auth.kind === "none" && row.budget !== undefined
          ? { outputBudget: row.budget.maxOutputTokens }
          : {}),
        ...(config.onDroppedAttempt !== undefined
          ? { onDroppedAttempt: config.onDroppedAttempt }
          : {}),
        isAdmittedTurn: () => config.turnAdmission?.activeAdmission() !== undefined,
      });
    } catch (err) {
      try {
        disposeSession();
      } catch {
        // the refusal is the error that matters
      }
      throw err;
    }

    return {
      ...result,
      services,
      diagnostics: services.diagnostics,
    };
  };
}

// The active-tool check: every name in the effective policy must be ACTIVE in
// the session. pi ignores an unknown name silently (`setActiveToolsByName`),
// so an allowlisted name nothing registered would just be absent — an
// allowlist that looks enforced and is not.
export function assertAllowedToolsActive(
  session: AuditSession,
  policy: Pick<ToolPolicy, "tools" | "excludeTools">,
): void {
  const allowed = policy.tools;
  const active = new Set(session.getActiveToolNames());
  const excluded = new Set(policy.excludeTools);
  // The other direction too: an ACTIVE tool outside the effective policy fails
  // the audit. pi's registry filter is what keeps the ceiling today; this makes
  // bob's audit a second line rather than a check that trusts it.
  const effective = new Set(allowed.filter((name) => !excluded.has(name)));
  const extra = [...active].filter((name) => !effective.has(name));
  if (extra.length > 0) {
    throw new Error(
      `bob: ${extra.length} active tool${extra.length === 1 ? "" : "s"} outside the effective policy: ${extra.join(", ")} (policy: ${[...effective].join(", ") || "no tools"}). The session is refused rather than run with more than its role allows.`,
    );
  }
  if (allowed.length === 0) return;
  const missing = allowed.filter((name) => !active.has(name) && !excluded.has(name));
  if (missing.length === 0) return;
  throw new Error(
    [
      `bob: ${missing.length} allowlisted tool${missing.length === 1 ? "" : "s"} not active in the session: ${missing.join(", ")}`,
      "",
      "pi enables only the tools the loaded capabilities register, and ignores an",
      "unknown name silently — so a role allowlist naming a tool whose capability",
      "the agent never declared leaves the session quietly missing it.",
      "",
      "Fix: declare the capability in bob.yaml (capabilities:) and configure it, or",
      "drop the name from tools.allow.",
    ].join("\n"),
  );
}

// The minimum of pi's resource loader the capability check needs. Structural so
// tests can hand in a stub without constructing a real loader.
export interface ExtensionErrorSource {
  getExtensions(): { errors: Array<{ path: string; error: string }> };
}

// Fail the session if any capability's extension did not load.
//
// pi records extension load failures on the loader and CONTINUES — the agent
// comes up, just without those tools. bob asked for these extensions
// explicitly, so for bob they are not optional. Errors from extensions bob
// didn't ask for are pi's business and are left alone (and with round 3's
// isolation there should be none: nothing ambient is loaded at all).
export function assertCapabilitiesLoaded(
  loader: ExtensionErrorSource,
  config: Pick<RunSessionConfig, "extensionSources" | "capabilityBySource">,
): void {
  if (config.extensionSources.length === 0) return;
  const ours = new Set(config.extensionSources);
  const failures = (loader.getExtensions().errors ?? []).filter((e) => ours.has(e.path));
  if (failures.length === 0) return;

  const lines = failures.map((f) => {
    const name = config.capabilityBySource?.[f.path];
    const who = name ? `capability "${name}"` : "capability";
    return `  ${who} (${f.path}): ${f.error}`;
  });
  throw new Error(
    [
      `bob: ${failures.length} declared capabilit${failures.length === 1 ? "y" : "ies"} failed to load:`,
      ...lines,
      "",
      "The agent would have started without those tools. Fix the capability or remove",
      "it from capabilities: in bob.yaml rather than running under-equipped.",
    ].join("\n"),
  );
}

// Send a prompt as THE text: no command, prompt-template or skill expansion, so
// nothing bob did not declare can interpret it. This is the single prompt
// entry point for every non-interactive path (`bob run`, the persistent
// runtime, the launcher with a prompt, the mail consumer).
export async function promptSession(session: RunSession, text: string): Promise<void> {
  await session.prompt(text, { expandPromptTemplates: false });
}

export interface InteractiveRunInput {
  config: RunSessionConfig;
  policy: ToolPolicy;
  // Sent as the first message once the TUI is up (onboarding / alignment).
  initialMessage?: string;
  deps?: SessionDeps;
  // The validated provider selection. Threaded to the factory so the on-disk
  // refusal set comes from ITS rows.
  registry?: ProviderRegistry;
  // Test seam: build the mode around the runtime. Defaults to pi's
  // InteractiveMode.
  modeFactory?: (runtime: AgentSessionRuntime) => { run(): Promise<void> };
}

// The interactive path: an AgentSessionRuntime built from the ONE factory,
// handed to pi's InteractiveMode. New, resume, fork, clone and import all go
// through the factory, which pins the agent's identity and directory.
export async function runInteractiveSession(input: InteractiveRunInput): Promise<number> {
  const { config, policy, deps } = input;
  const runtime = await createAgentSessionRuntime(
    createBobRuntimeFactory({
      config,
      policy,
      deps,
      ...(input.registry !== undefined ? { registry: input.registry } : {}),
      ...(config.googleSetPoint !== undefined
        ? { privateSetPoints: { google: config.googleSetPoint } }
        : {}),
    }),
    {
      cwd: config.cwd,
      agentDir: config.piAgentDir,
      sessionManager: SessionManager.create(config.cwd, join(config.piAgentDir, "sessions")),
    },
  );
  const mode = input.modeFactory
    ? input.modeFactory(runtime)
    : new InteractiveMode(runtime, {
        startupDiagnostics: [...runtime.diagnostics],
        ...(runtime.modelFallbackMessage
          ? { modelFallbackMessage: runtime.modelFallbackMessage }
          : {}),
        ...(input.initialMessage ? { initialMessage: input.initialMessage } : {}),
      });
  // bob#625: a setup session (onboard/align) is one logical `setup` turn when
  // it is opened WITH a prompt; a session that nobody prompts records none.
  const trail = config.trail;
  const setupTurn =
    trail !== undefined && config.setupSoulPath !== undefined && input.initialMessage !== undefined
      ? trail.record("turn", { org: "setup" })
      : undefined;
  try {
    if (setupTurn !== undefined) {
      await (trail as NonNullable<typeof trail>).runInTurn(setupTurn, () => mode.run());
    } else {
      await mode.run();
    }
  } catch (err) {
    if (setupTurn !== undefined) {
      trail?.record("turn.end", { org: "setup", res: "failed" }, { turn: setupTurn });
    }
    throw err;
  }
  if (setupTurn !== undefined) {
    trail?.record("turn.end", { org: "setup", res: "ok" }, { turn: setupTurn });
  }
  return 0;
}

/** Fail the session unless bob's trail extension loaded (bob#625). */
export function assertTrailExtensionLoaded(
  loader: GateLoadSource,
  trail: InlineExtension | undefined,
): void {
  if (trail === undefined) return;
  const { errors, extensions } = loader.getExtensions();
  const failures = (errors ?? []).filter((e) => e.path.startsWith("<inline:"));
  const present =
    Array.isArray(extensions) && extensions.some((e) => e.path === `<inline:${trail.name}>`);
  if (failures.length === 0 && present) return;
  throw new Error(
    `bob: the audit-trail extension ${`<inline:${trail.name}>`} did not load; the session is refused rather than run unrecorded.`,
  );
}
