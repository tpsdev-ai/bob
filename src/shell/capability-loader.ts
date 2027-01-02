// Capability loader — resolves an agent's `bob.yaml capabilities:` list against
// the blessed catalog, validates each capability's config block against its
// manifest's typebox schema, and composes the result into the pi session.
//
// HOW capabilities reach pi (the key design choice): each resolved capability's
// `piPackage` becomes an entry in pi's `DefaultResourceLoader`
// `additionalExtensionPaths`. That option routes through pi's package resolver
// (`resolveExtensionSources`), which accepts npm:/git:/local-path sources — it
// is the in-process / SDK-level equivalent of a `settings.json`
// `packages`/`extensions` entry. We use this rather than `createAgentSession`'s
// `customTools` (that's for Bob-authored *inline* tools, not capability
// *packages* that pi must load + lifecycle) and rather than writing a
// `settings.json` to disk (the embedded SDK path is configured via loader
// options, not a per-agent settings file). pi then owns tool exposure, hooks,
// and the extension lifecycle — no Bob-side tool/hook registry.

import { Value } from "typebox/value";
import {
  assertV1SpeechOrigins,
  DEFAULT_WAKE_NAME,
  VOICE_CAPTURE_UNSUPPORTED,
  WAKE_NAME_SCHEMA,
} from "../capabilities/reachy/config.js";
import {
  BobYamlError,
  isEmptyBlock,
  isOwnServerModel,
  lineOf,
  lineOfKey,
  type ProviderFallbackEntry,
  parseBobYamlBlock,
  readBlock,
  readCapabilities,
  readProviderEntry,
  topLevelKey,
} from "./bob-yaml.js";
import type { BobCapabilityManifest, CatalogEntry } from "./capability.js";
import { lookupCapability as defaultLookup } from "./capability-catalog.js";
import { resolveExtensionSource as defaultResolveSource } from "./capability-resolve.js";
import { assertWebComposition, capabilityListView } from "./data-class.js";
import {
  DEFAULT_PROVIDER_REGISTRY,
  type ProviderRegistry,
  resolveRuntimeProviderName,
} from "./provider-registry.js";
import type { RoleTemplate } from "./role-loader.js";

// One resolved, validated capability.
export interface ResolvedCapability {
  name: string;
  manifest: BobCapabilityManifest;
  // The agent's validated config block for this capability (from the bob.yaml
  // block keyed by the capability name), or {} when no block was present.
  config: Record<string, unknown>;
  // The pi extension source to hand to the resource loader. This is the
  // manifest's `piPackage` RESOLVED (capability-resolve.ts): a package specifier
  // becomes the absolute path of its installed entry point; npm:/git: sources
  // pass through for pi to fetch.
  piPackage: string;
}

// The full resolution result for an agent.
export interface CapabilityResolution {
  capabilities: ResolvedCapability[];
  // pi extension sources, in declared order — feed straight into
  // DefaultResourceLoader's `additionalExtensionPaths`.
  extensionSources: string[];
}

type PrivateMemoriesRole = Pick<RoleTemplate, "role" | "privateMemories">;

export interface ResolveCapabilitiesOptions {
  // The bob.yaml contents (already read by the caller).
  yamlText: string;
  // Catalog lookup. Injectable for tests; defaults to the blessed catalog.
  lookup?: (name: string) => CatalogEntry | undefined;
  // Turns a manifest's `piPackage` into a source pi can load. Injectable for
  // tests; defaults to Node ESM package resolution from the shell package.
  resolveSource?: (capability: string, spec: string) => string;
  // When set, only these DECLARED capability names are resolved and loaded;
  // others are skipped. The caller (the position resolver) has already validated
  // the skipped names against the grant/position, so this is how a capability
  // disabled by the local override layer is not loaded.
  only?: readonly string[];
  // bob#600: loads the agent's packaged role, whose `privateMemories` goes into
  // the `flair` config. Read for a declared `flair` only. A session's config
  // resolution passes it; without it the block's own value stands.
  role?: () => PrivateMemoriesRole;
}

// Resolve + validate an agent's declared capabilities. Throws a single,
// actionable error on the first problem (unknown capability, not-yet-built
// capability, a config block written in a YAML shape the reader doesn't support
// — `BobYamlError` from readBlock, a config block that fails its schema, a
// capability package that isn't installed, or a set that composes `web` with a
// private-class capability) so a misconfigured agent fails fast
// at session setup rather than silently running under-equipped.
export function resolveCapabilities(opts: ResolveCapabilitiesOptions): CapabilityResolution {
  const lookup = opts.lookup ?? defaultLookup;
  const resolveSource = opts.resolveSource ?? defaultResolveSource;
  const declared = readCapabilities(opts.yamlText);
  // bob#356 V2b: the agent-level `voice:` block's keys and `voice.capture` are
  // checked whether or not `reachy` is declared or loaded.
  readVoiceCapture(opts.yamlText);
  const only = opts.only === undefined ? undefined : new Set(opts.only);
  const names = only === undefined ? declared : declared.filter((n) => only.has(n));

  const resolved: ResolvedCapability[] = [];
  const seen = new Set<string>();

  // Duplicate detection runs over the FULL declared list, so a capability
  // declared twice is refused even when only one occurrence would be loaded.
  const declaredSeen = new Set<string>();
  for (const name of declared) {
    if (declaredSeen.has(name)) {
      throw new Error(`capability "${name}" is declared more than once in capabilities:`);
    }
    declaredSeen.add(name);
  }

  for (const name of names) {
    if (seen.has(name)) {
      throw new Error(`capability "${name}" is declared more than once in capabilities:`);
    }
    seen.add(name);

    const entry = lookup(name);
    if (!entry) {
      throw new Error(
        `unknown capability "${name}" — not in Bob's blessed catalog. Only blessed capabilities may be loaded.`,
      );
    }
    if (entry.notYetImplemented) {
      throw new Error(
        `capability "${name}" is blessed but not yet implemented (its pi package doesn't exist yet). Remove it from capabilities: until it ships.`,
      );
    }

    const config = projectAgentSettings(
      name,
      readBlock(opts.yamlText, name) ?? {},
      opts.yamlText,
      opts.role,
    );
    if (!Value.Check(entry.manifest.configSchema, config)) {
      const first = [...Value.Errors(entry.manifest.configSchema, config)][0];
      const where = first?.instancePath ? ` (at ${first.instancePath})` : "";
      throw new Error(
        `capability "${name}" config is invalid${where}: ${first?.message ?? "schema check failed"}`,
      );
    }

    // Resolve LAST — after the name and its config are known good, so a missing
    // package doesn't mask a typo'd capability or a bad config block. Resolution
    // is what turns "blessed" into "on disk"; it throws with the package name
    // and how to install it.
    resolved.push({
      name,
      manifest: entry.manifest,
      config,
      piPackage: resolveSource(name, entry.manifest.piPackage),
    });
  }

  // bob#244: the composition rule at YAML load. A set that holds `web` may hold
  // only public-class capabilities (data-class.ts). This check sees only the
  // capability set; the session factory checks the rest of the session —
  // tools, startup context, history — at creation, bind and reload. Over the
  // capabilities that will actually LOAD (`only` applied): a disabled
  // capability composes nothing. A config block that fails its schema is
  // refused above, before this check runs.
  assertWebComposition(capabilityListView(resolved.map((c) => c.name)), lookup, "capabilities");

  return {
    capabilities: resolved,
    extensionSources: resolved.map((c) => c.piPackage),
  };
}

// The env var a capability extension reads its resolved config from, by
// convention: BOB_CAP_<NAME_UPPER>. A capability is a pi extension loaded
// in-process (jiti); pi has no notion of Bob's per-capability config, so Bob
// hands the *validated* config block to the extension through this env var as a
// JSON blob. The blob carries config only — paths, ids, flags — NEVER a secret
// (the discord capability's token stays on disk; config holds a file PATH).
export function capabilityEnvVar(name: string): string {
  return `BOB_CAP_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

// Build the { envVar: jsonConfig } map for a resolution. The caller sets these
// on the environment before the session's resource loader loads the extensions,
// so each extension can read + re-validate its own config block. Returns an
// empty object when no capabilities declare config. NOTE: validated config
// blocks never contain secrets (schemas forbid an inlined token), so this map
// is safe to set in-process — but it must NOT be logged wholesale.
export function capabilityConfigEnv(resolution: CapabilityResolution): Record<string, string> {
  const out: Record<string, string> = {};
  for (const cap of resolution.capabilities) {
    out[capabilityEnvVar(cap.name)] = JSON.stringify(cap.config);
  }
  return out;
}

// ─── bob#356: agent-level settings projected into one capability ──────────────

// The keys of the agent-level `voice:` block: the wake name, capture and the
// provider of voice turns (bob#356).
const VOICE_KEYS = ["wakeName", "capture", "provider"] as const;

/** The `voice:` block, {} when absent: then an error elsewhere in the file is not reported
 *  as one of this block. {} too for a `voice:` with nothing under it, for example with its
 *  keys in comments. Read as YAML, because `provider` is a mapping, which `readBlock`
 *  refuses. Throws on a key bob does not know, and when `voice` itself is in quotes. */
function readVoiceBlock(yamlText: string): Record<string, unknown> {
  const key = topLevelKey(yamlText, "voice");
  // Without the key a file that is no YAML can still have the line: then the next call throws.
  if (key === undefined && !/^\uFEFF?voice\s*:/m.test(yamlText)) return {};
  const line = key?.line ?? 1;
  if (key?.plain === false)
    throw new BobYamlError("voice", line, "write this key without quotes, at the start of a line.");
  const block = parseBobYamlBlock(yamlText, "voice");
  if (block === undefined || (block === null && isEmptyBlock(yamlText, "voice"))) return {};
  const supported = VOICE_KEYS.join(", ");
  if (block === null || typeof block !== "object" || Array.isArray(block)) {
    throw new BobYamlError("voice", line, `must be a mapping with the keys ${supported}.`);
  }
  for (const name of Object.keys(block)) {
    if (!(VOICE_KEYS as readonly string[]).includes(name)) {
      throw new BobYamlError(
        "voice",
        lineOfKey(yamlText, "voice", name),
        `unknown key "${name}" — supported keys are ${supported}.`,
      );
    }
  }
  return block as Record<string, unknown>;
}

/** The agent's wake name: bob.yaml `voice.wakeName`, or "jarvis" (the class
 *  name) when the block or the key is absent. Bob-owned: it is the ONLY source,
 *  projected into the `reachy` capability's config and pushed to the sidecar.
 *  Throws on an unknown key or a value that is not a wake-name shape. */
export function readVoiceWakeName(yamlText: string): string {
  const name = readVoiceBlock(yamlText).wakeName;
  if (name === undefined) return DEFAULT_WAKE_NAME;
  if (!Value.Check(WAKE_NAME_SCHEMA, name)) {
    throw new BobYamlError(
      "voice",
      lineOf(yamlText, /^\s+wakeName\s*:/),
      "wakeName must be 2-32 lowercase letters, words joined by one space or hyphen (e.g. jarvis).",
    );
  }
  return name as string;
}

/** bob#356: `voice.provider`, the provider of voice turns, in the form of one
 *  `provider.fallbacks` entry. Throws on an entry that is not right and on a model with an
 *  Ollama cloud tag, and gives an Ollama model `:local`. It checks `base_url` as for a fallback
 *  (the URL, and what the provider's row allows); whether a private session may ask the provider
 *  is checked at the start (`assertVoiceProvider`). Undefined when bob.yaml sets none. */
export function readVoiceProvider(
  yamlText: string,
  registry: ProviderRegistry = DEFAULT_PROVIDER_REGISTRY,
): ProviderFallbackEntry | undefined {
  const value = readVoiceBlock(yamlText).provider;
  if (value === undefined) return undefined;
  const refuse = (detail: string): never => {
    const line = lineOfKey(yamlText, "voice", "provider");
    throw new BobYamlError("voice", line, `voice.provider: ${detail}`);
  };
  const words = { entry: "", provider: "the provider of voice turns" };
  const entry = readProviderEntry(value, registry, refuse, words);
  // Ollama passes some models on to ollama.com: one that its name says, and one that only the
  // server knows. Asked for with `:local`, Ollama 0.18.0 or later serves the model itself or
  // refuses (bob#613).
  if (!isOwnServerModel(entry.model)) {
    return refuse('"model" must not be an Ollama cloud model such as "name:cloud".');
  }
  const ollama = /^ollama(-newton)?$/.test(resolveRuntimeProviderName(entry.name, registry));
  const model = ollama && !/:local$/i.test(entry.model) ? `${entry.model}:local` : entry.model;
  return { ...entry, model };
}

/** bob#356 V2b: the agent's `voice.capture`. Absent is false, and false is the
 *  only value this release accepts: any other value throws the named
 *  VOICE_CAPTURE_UNSUPPORTED refusal at load. Bob-owned, projected into the
 *  `reachy` capability's config and pushed to the sidecar in `configure`. */
export function readVoiceCapture(yamlText: string): false {
  const { capture } = readVoiceBlock(yamlText);
  if (capture !== undefined && capture !== false) {
    throw new BobYamlError("voice", lineOf(yamlText, /^\s+capture\s*:/), VOICE_CAPTURE_UNSUPPORTED);
  }
  return false;
}

/** bob#600: the `flair` block with the role's `privateMemories` applied. The role
 *  can turn the setting on and bob.yaml may turn it on for one agent; a `false`
 *  against the role widens who can read the agent's memories and is refused. */
export function projectPrivateMemories(
  block: Record<string, unknown>,
  yamlText: string,
  role: PrivateMemoriesRole | undefined,
): Record<string, unknown> {
  const own = block.private_memories;
  const line = () => lineOf(yamlText, /^\s+private_memories\s*:/);
  if (own !== undefined && typeof own !== "boolean") {
    throw new BobYamlError("flair", line(), '"private_memories" must be true or false.');
  }
  if (role?.privateMemories !== true) return block;
  if (own === false) {
    throw new BobYamlError(
      "flair",
      line(),
      `bob.yaml widens who can read this agent's memories beyond the "${role.role}" role: flair.private_memories is false, but the role saves memories privately. bob.yaml may turn the setting on, never off against the role (roles/${role.role}/role.json).`,
    );
  }
  return { ...block, private_memories: true };
}

/** Apply the agent-level settings bob projects into a capability's config
 *  block. `flair` receives the role's `privateMemories`. `reachy` receives the wake name from `voice.wakeName` and capture
 *  from `voice.capture`; its own block may set neither (two sources of truth
 *  is how a device goes silently deaf). */
function projectAgentSettings(
  name: string,
  block: Record<string, unknown>,
  yamlText: string,
  role: ResolveCapabilitiesOptions["role"],
): Record<string, unknown> {
  if (name === "flair") return projectPrivateMemories(block, yamlText, role?.());
  if (name !== "reachy") return block;
  assertV1SpeechOrigins(block);
  if (Object.hasOwn(block, "wakeName")) {
    throw new Error(
      'capability "reachy" config sets wakeName, but the wake name is bob-owned at the agent level: move it to `voice:` → `wakeName:` (bob#356).',
    );
  }
  if (Object.hasOwn(block, "capture")) {
    throw new Error(
      'capability "reachy" config sets capture, but capture is bob-owned at the agent level: move it to `voice:` → `capture:` (bob#356).',
    );
  }
  return {
    ...block,
    wakeName: readVoiceWakeName(yamlText),
    capture: readVoiceCapture(yamlText),
  };
}

/** The tools a capability registers under its configured value (bob#356): the
 *  `toolsByConfig` row for its config, or every tool it declares when it has no
 *  such map. */
export function configuredCapabilityTools(cap: {
  manifest: BobCapabilityManifest;
  config: Record<string, unknown>;
}): readonly string[] {
  const conditional = cap.manifest.provides?.toolsByConfig;
  if (!conditional) return cap.manifest.provides?.tools ?? [];
  const raw = cap.config[conditional.field];
  const value = typeof raw === "string" ? raw : conditional.default;
  return conditional.values[value] ?? [];
}

/** Every allowlisted (and not excluded) tool that a declared capability
 *  provides in its UNION but does not register under its configured value —
 *  e.g. `reachy_look` while `reachy.profile` is `voice`. Each entry names the
 *  tool and why. */
export function conditionalToolRefusals(
  policy: { tools: readonly string[]; excludeTools: readonly string[] },
  capabilities: ReadonlyArray<{
    name: string;
    manifest: BobCapabilityManifest;
    config: Record<string, unknown>;
  }>,
): string[] {
  const excluded = new Set(policy.excludeTools);
  const out: string[] = [];
  for (const cap of capabilities) {
    const conditional = cap.manifest.provides?.toolsByConfig;
    if (!conditional) continue;
    const union = new Set(cap.manifest.provides?.tools ?? []);
    const registered = new Set(configuredCapabilityTools(cap));
    const raw = cap.config[conditional.field];
    const value = typeof raw === "string" ? raw : conditional.default;
    for (const tool of policy.tools) {
      if (excluded.has(tool) || !union.has(tool) || registered.has(tool)) continue;
      out.push(
        `${tool} (${cap.name}.${conditional.field} is ${value}, which does not register it)`,
      );
    }
  }
  return out;
}

/** Refuse, by name and before any session, an allowlist naming a tool the
 *  configured capability does not register. Without this the session's
 *  registry audit still refuses it, but only as "not active". */
export function assertConditionalTools(
  policy: { tools: readonly string[]; excludeTools: readonly string[] },
  capabilities: ReadonlyArray<{
    name: string;
    manifest: BobCapabilityManifest;
    config: Record<string, unknown>;
  }>,
): void {
  const problems = conditionalToolRefusals(policy, capabilities);
  if (problems.length === 0) return;
  throw new Error(
    `bob: ${problems.length} allowlisted tool${problems.length === 1 ? "" : "s"} the configured capability does not register: ${problems.join("; ")}. Fix: drop ${problems.length === 1 ? "it" : "them"} from tools.allow, or change the capability's setting.`,
  );
}
