// bob#579 slice 3 — `provider.fallbacks`: the start-time half. It takes every
// listed provider's key out of the environment BEFORE the first session is
// built, so that session's environment cleanup cannot lose a key a
// fallback session needs, and it refuses a start when an entry or the primary fails
// a check below.
// The switch itself is in provider-switch.ts and persistent.ts (slice 4).
import { join } from "node:path";
import {
  DEFAULT_COMPACTION_SETTINGS,
  ModelRuntime,
  readStoredCredential,
} from "@earendil-works/pi-coding-agent";
import type { ProviderFallbackEntry } from "./bob-yaml.js";
import { readGooglePolicy } from "./google-broker/policy.js";
import { storedCredentialFingerprint } from "./login.js";
import { compactionSettingsFor } from "./model-budget.js";
import { privateModelRefusal, provenanceBinding } from "./provenance-guard.js";
import { piConfigValueEnvVarNames } from "./provider-custody.js";
import {
  DEFAULT_PROVIDER_REGISTRY,
  type ProviderRecord,
  type ProviderRegistry,
  providerApiForRuntime,
  resolveRuntimeProviderName,
} from "./provider-registry.js";
import type { RunSessionConfig } from "./run.js";
import { assertPiFilesRegular, takeProviderKey } from "./session.js";

export interface PrepareFallbacksInput {
  // The agent's name, for the remedies that name a bob command.
  agent: string;
  // The resident session's config: its provider, model and compaction threshold.
  config: RunSessionConfig;
  entries: readonly ProviderFallbackEntry[];
  // The pi agent directory that holds auth.json and models.json.
  agentDir: string;
  registry?: ProviderRegistry;
  // The agent's resolved capability names (grant or bob.yaml), so a start that
  // cannot serve the agent's channels is refused here.
  capabilities: readonly string[];
  noticeChannel?: string;
}

/**
 * bob#579 slice 4: pi's adapters that send every request through the fetch bob gives
 * them. The limit, the single request and the evidence of a probe depend on that.
 * Bedrock's sends through the AWS SDK's own client; Vertex's can first wait for a
 * token from Google, with no limit.
 */
const PROBE_APIS: ReadonlySet<string> = new Set([
  "anthropic-messages",
  "azure-openai-responses",
  "google-generative-ai",
  "mistral-conversations",
  "openai-codex-responses",
  "openai-completions",
  "openai-responses",
  "pi-messages",
]);

/** The keys taken into custody, by variable, for the map that every session of
 * the runtime shares. */
export interface PreparedFallbacks {
  custodyKeys: Map<string, string>;
}

/**
 * The resident session's config with the entry's provider, row, model, window,
 * limits and address; not persistent; nothing else changes.
 */
export function fallbackSessionConfig(
  base: RunSessionConfig,
  entry: ProviderFallbackEntry,
  registry: ProviderRegistry = DEFAULT_PROVIDER_REGISTRY,
): RunSessionConfig {
  const provider = resolveRuntimeProviderName(entry.name, registry);
  // bob#579 slice 4: a fallback session must NOT take the runtime's one notice
  // slot (the last loaded Discord capability wins, and this one closes with the
  // session), so the hand-over is dropped here.
  const { baseUrl: _residentBaseUrl, providerNotice: _notice, ...rest } = base;
  return {
    ...rest,
    provider,
    providerRecord: registry.find(entry.name),
    model: entry.model,
    modelLimits: {
      provider,
      model: entry.model,
      contextWindow: entry.contextWindow,
    },
    yamlModel: { provider, model: entry.model },
    // Every entry states its address: its own base_url, or null for "no
    // override" (the factory then reads no address from bob.yaml, which
    // describes the PRIMARY and would refuse the entry's model).
    baseUrl: entry.baseUrl ?? null,
    persistent: false,
  };
}

const REPAIR = "Remedy: repair that file, then start again.";

function refusal(where: string, detail: string): Error {
  return new Error(`bob: ${where}: ${detail}`);
}

/** Refuse a primary whose key in auth.json refers to an environment variable: building a
 *  session on another provider, here one of `setting`, can remove that variable. */
function assertPrimaryKeyIsStored(
  { agent, agentDir, config }: Pick<PrepareFallbacksInput, "agent" | "agentDir" | "config">,
  setting: string,
): void {
  const kind = config.providerRecord?.auth.kind;
  // An `env` or keyless row takes no key from auth.json.
  if (kind === "env" || kind === "none") return;
  const stored = readStoredCredential(config.provider, join(agentDir, "auth.json"));
  if (stored?.type !== "api_key" || piConfigValueEnvVarNames(stored.key).length === 0) return;
  // `bob login` refuses a damaged store, so the login is no remedy there.
  const check = storedCredentialFingerprint(agentDir, config.provider);
  if (!check.ok) throw refusal("provider", `${check.reason}. ${REPAIR}`);
  throw refusal(
    "provider",
    `the stored key for ${config.provider} refers to an environment variable, which bob does not support with ${setting}. Remedy: store the key itself with bob login ${agent} ${config.provider}.`,
  );
}

/** Refuse a keyless entry whose model pi does not serve at the entry's address. */
function assertKeylessModel(
  where: string,
  agent: string,
  entry: ProviderFallbackEntry,
  row: ProviderRecord | undefined,
  model: { baseUrl: string; api: string } | undefined,
): void {
  const address = entry.baseUrl ?? row?.endpoint;
  if (model !== undefined && model.baseUrl === address && model.api === "openai-completions")
    return;
  const remedy =
    entry.baseUrl === undefined
      ? `give this entry a base_url and run bob models ${agent}.`
      : `check the model id and run bob models ${agent}.`;
  throw refusal(
    where,
    `a keyless entry needs an openai-completions model at ${address ?? "its row's endpoint"} in models.json — ${remedy}`,
  );
}

/**
 * bob#356: refuse a start whose `voice.provider` the provenance guard would refuse to a
 * private session, with the guard's own decision, or whose model pi does not serve.
 */
export async function assertVoiceProvider(
  input: Pick<PrepareFallbacksInput, "agent" | "agentDir" | "config" | "registry">,
  entry: ProviderFallbackEntry,
): Promise<void> {
  const where = "voice.provider";
  const { googleSetPoint: google } = input.config;
  const { provider, providerRecord: row } = fallbackSessionConfig(
    input.config,
    entry,
    input.registry,
  );
  const binding = provenanceBinding(
    row,
    entry.model,
    entry.baseUrl,
    google && readGooglePolicy(google.hostRoot, google.agent),
  );
  const refused = privateModelRefusal(binding, {
    provider,
    id: entry.model,
    baseUrl: binding.rows[0]?.endpoint,
  });
  if (refused !== undefined) {
    throw refusal(
      where,
      `${refused}. A voice turn runs only on a local model without a key, for example name: ollama with base_url: http://127.0.0.1:11434/v1.`,
    );
  }
  assertPiFilesRegular(input.agentDir);
  assertPrimaryKeyIsStored(input, where);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(input.agentDir, "auth.json"),
    modelsPath: join(input.agentDir, "models.json"),
  });
  const model = modelRuntime.getModel(provider, entry.model);
  const address = binding.rows[0]?.endpoint;
  if (model?.baseUrl === address && model?.api === "openai-completions") return;
  const scaffolds =
    row?.override !== undefined && providerApiForRuntime(provider, input.registry) !== undefined;
  const scaffold =
    entry.baseUrl === undefined
      ? `give voice.provider a base_url and run bob models ${input.agent}`
      : `check the model id and run bob models ${input.agent}`;
  throw refusal(
    where,
    `pi finds no model "${entry.model}" of provider "${provider}" with the API openai-completions at ${address}. Remedy: ${scaffolds ? scaffold : "add it to .pi-agent/models.json in the agent's folder; bob models does not write a model for this provider"}.`,
  );
}

/**
 * Check every listed entry and take its key into custody, BEFORE the first
 * session is built. It returns only the custody map: the resident config is
 * not finished yet (the standing contract and later fields are added after
 * this step), so slice 4 builds each entry's session from that finished
 * config with `fallbackSessionConfig`.
 *
 * Refuses, naming the entry: a credential that is missing or cannot be used, a
 * provider or model pi does not know (an env row's model is not checked), a
 * keyless entry whose model models.json does not serve at the entry's address,
 * a VM-authenticated entry without its address or stand-in key in the agent's files,
 * a model whose API is not in `PROBE_APIS`, a window too small to compact, a
 * discord agent with no notice_channel, and a reachy agent (not supported yet).
 * The primary comes back through a probe too, so it is refused for such an API, and,
 * when its key comes from auth.json, for a key that refers to an environment
 * variable: building a fallback's session can remove that variable.
 */
export async function prepareFallbacks(input: PrepareFallbacksInput): Promise<PreparedFallbacks> {
  const registry = input.registry ?? DEFAULT_PROVIDER_REGISTRY;
  const custodyKeys = new Map<string, string>();
  const authPath = join(input.agentDir, "auth.json");
  const { provider: primary, model: primaryModel, providerRecord } = input.config;
  const rows = [providerRecord, ...input.entries.map((entry) => registry.find(entry.name))];
  const needsRuntime = rows.some((row) => row?.auth.kind !== "env");
  assertPiFilesRegular(input.agentDir);
  const modelRuntime = needsRuntime
    ? await ModelRuntime.create({ authPath, modelsPath: join(input.agentDir, "models.json") })
    : undefined;

  if (modelRuntime !== undefined) {
    const kind = providerRecord?.auth.kind;
    // The session build refuses an entry in models.json for an `env` row and says to remove it.
    const model = kind === "env" ? undefined : modelRuntime.getModel(primary, primaryModel);
    if (model !== undefined && !PROBE_APIS.has(model.api)) {
      throw refusal(
        "provider",
        `${primary}/${primaryModel} is not supported with provider.fallbacks yet: bob cannot limit its requests. Remedy: remove provider.fallbacks or change the provider.`,
      );
    }
    assertPrimaryKeyIsStored(input, "provider.fallbacks");
  }

  for (const [index, entry] of input.entries.entries()) {
    const where = `provider.fallbacks[${index}]`;
    const row = registry.find(entry.name);
    const provider = resolveRuntimeProviderName(entry.name, registry);
    const kind = row?.auth.kind;
    const model = kind === "env" ? undefined : modelRuntime?.getModel(provider, entry.model);

    // Before the credential: no login makes such a model a fallback.
    if (model !== undefined && !PROBE_APIS.has(model.api)) {
      throw refusal(
        where,
        `${provider}/${entry.model} is not supported as a fallback yet: bob cannot limit its requests. Remedy: list another provider.`,
      );
    }

    // (a) the credential this entry would authenticate with.
    if (kind === "env" && row !== undefined) {
      const variable = row.auth.variable;
      // Custody BEFORE the first session: its cleanup removes pi's own credential
      // variables (for example OPENROUTER_API_KEY) from the environment.
      try {
        custodyKeys.set(variable, takeProviderKey(variable, row.id));
      } catch (error) {
        throw refusal(where, (error as Error).message.replace(/^bob: /, ""));
      }
    } else if (kind !== "none" && kind !== "vm") {
      // Every other provider needs a stored credential to run, one with no row of
      // bob's own (pi owns the login, for example openai-codex) included.
      const login = `bob login ${input.agent} ${provider}`;
      // `bob login` offers only the providers pi knows.
      if (modelRuntime?.getProvider(provider) === undefined) {
        throw refusal(
          where,
          `pi does not know the provider ${provider}. Remedy: add it with its model to ${join(input.agentDir, "models.json")}, then run ${login}.`,
        );
      }
      const check = storedCredentialFingerprint(input.agentDir, provider);
      if (!check.ok) {
        // `bob login` refuses the same store, so the login is no remedy here.
        throw refusal(where, `${check.reason}. ${REPAIR}`);
      }
      if (!check.present) {
        throw refusal(
          where,
          `no stored credential for ${entry.name} in auth.json. Remedy: ${login}.`,
        );
      }
      const stored = readStoredCredential(provider, authPath);
      if (stored?.type === "api_key" && piConfigValueEnvVarNames(stored.key).length > 0) {
        throw refusal(
          where,
          `the stored key for ${entry.name} refers to an environment variable, which bob does not support for a fallback. Remedy: store the key itself with ${login}.`,
        );
      }
      if (!check.usable) {
        throw refusal(
          where,
          `the stored credential for ${entry.name} cannot be used: a fallback needs a stored key or a completed sign-in, not an empty value, a placeholder or a "!" command. Remedy: ${login}.`,
        );
      }
    }

    // (b) the model pi knows, at the address the entry runs at. An env row is
    // built in memory, so models.json decides nothing for it.
    if (kind === "none" && row !== undefined) {
      assertKeylessModel(where, input.agent, entry, row, model);
    } else if (kind !== "env") {
      if (model === undefined) {
        throw refusal(
          where,
          `pi does not know ${provider}/${entry.model}. Remedy: check the model id.`,
        );
      }
      // The gateway's row says how it authenticates; pi takes its address and a
      // stand-in key from the agent's own files, as `bob onboard` writes them.
      if (kind === "vm") {
        const check = storedCredentialFingerprint(input.agentDir, provider);
        if (!check.ok) throw refusal(where, `${check.reason}. ${REPAIR}`);
        const stored = readStoredCredential(provider, authPath);
        const key = stored?.type === "api_key" ? stored.key : undefined;
        const literal = key && !key.startsWith("!") && piConfigValueEnvVarNames(key).length === 0;
        if (model.baseUrl !== row?.endpoint || !literal) {
          throw refusal(
            where,
            `${entry.name} needs its address and a stand-in key in ${input.agentDir}. Remedy: set providers.${provider}.baseUrl to ${row?.endpoint} in models.json and store any api_key for ${provider} in auth.json, but no reference to a variable and no "!" command.`,
          );
        }
      }
    }

    // (c) a window the session can compact within.
    if (input.config.compactionThreshold !== undefined) {
      try {
        compactionSettingsFor(entry.contextWindow, input.config.compactionThreshold);
      } catch {
        throw refusal(
          where,
          `a ${entry.contextWindow}-token window is too small to compact with session.compaction_threshold ${input.config.compactionThreshold}.`,
        );
      }
    } else if (
      entry.contextWindow - DEFAULT_COMPACTION_SETTINGS.reserveTokens <=
      DEFAULT_COMPACTION_SETTINGS.keepRecentTokens
    ) {
      throw refusal(
        where,
        `a ${entry.contextWindow}-token window leaves no room to compact (needs more than ${DEFAULT_COMPACTION_SETTINGS.reserveTokens + DEFAULT_COMPACTION_SETTINGS.keepRecentTokens}).`,
      );
    }

    // (d) a discord agent needs the channel its notices go to.
    if (input.capabilities.includes("discord") && input.noticeChannel === undefined) {
      throw refusal(
        where,
        "this agent has the discord capability, so provider.notice_channel must name the channel provider notices go to.",
      );
    }

    // (e) reachy is not supported alongside fallbacks yet.
    if (input.capabilities.includes("reachy")) {
      throw refusal(where, "the reachy capability is not supported with provider.fallbacks yet.");
    }
  }

  return { custodyKeys };
}

/** The one start-time log line, when every entry passed. */
export function fallbacksLogLine(count: number): string {
  return `[bob] provider.fallbacks: ${count} checked; a refused turn runs on the next listed provider`;
}
