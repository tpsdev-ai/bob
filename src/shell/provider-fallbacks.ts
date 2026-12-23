// bob#579 slice 3 — `provider.fallbacks`: the start-time half. It takes every
// listed provider's key out of the environment BEFORE the first session is
// built, so that session's environment cleanup cannot lose a key a
// fallback session needs, and it refuses a start when an entry fails a check below.
// The switch itself is in provider-switch.ts and persistent.ts (slice 4).
import { join } from "node:path";
import {
  DEFAULT_COMPACTION_SETTINGS,
  ModelRuntime,
  readStoredCredential,
} from "@earendil-works/pi-coding-agent";
import type { ProviderFallbackEntry } from "./bob-yaml.js";
import { storedCredentialFingerprint } from "./login.js";
import { compactionSettingsFor } from "./model-budget.js";
import { piConfigValueEnvVarNames } from "./provider-custody.js";
import {
  DEFAULT_PROVIDER_REGISTRY,
  type ProviderRegistry,
  resolveRuntimeProviderName,
} from "./provider-registry.js";
import type { RunSessionConfig } from "./run.js";
import { takeProviderKey } from "./session.js";

export interface PrepareFallbacksInput {
  // The agent's name, for the remedies that name a bob command.
  agent: string;
  // The resident session's config; only its compaction threshold is read here.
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

function refusal(where: string, detail: string): Error {
  return new Error(`bob: ${where}: ${detail}`);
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
 * a VM-authenticated entry without its address or stand-in key in those files,
 * a window too small to compact, a discord agent with no notice_channel, and a
 * reachy agent (not supported yet).
 */
export async function prepareFallbacks(input: PrepareFallbacksInput): Promise<PreparedFallbacks> {
  const registry = input.registry ?? DEFAULT_PROVIDER_REGISTRY;
  const custodyKeys = new Map<string, string>();
  const authPath = join(input.agentDir, "auth.json");
  const needsRuntime = input.entries.some((entry) => {
    const row = registry.find(entry.name);
    return row?.auth.kind !== "env";
  });
  const modelRuntime = needsRuntime
    ? await ModelRuntime.create({ authPath, modelsPath: join(input.agentDir, "models.json") })
    : undefined;

  for (const [index, entry] of input.entries.entries()) {
    const where = `provider.fallbacks[${index}]`;
    const row = registry.find(entry.name);
    const provider = resolveRuntimeProviderName(entry.name, registry);
    const kind = row?.auth.kind;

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
      // A provider with no row of bob's own (pi owns the login, for example
      // openai-codex) is still checked: every provider that is not keyless or
      // VM-authenticated needs a stored credential to run.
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
        throw refusal(where, `${check.reason}. Remedy: repair that file, then start again.`);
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
      const address = entry.baseUrl ?? row.endpoint;
      const model = modelRuntime?.getModel(provider, entry.model);
      if (model === undefined || model.baseUrl !== address || model.api !== "openai-completions") {
        const remedy =
          entry.baseUrl === undefined
            ? `give this entry a base_url and run bob models ${input.agent}.`
            : `check the model id and run bob models ${input.agent}.`;
        throw refusal(
          where,
          `a keyless entry needs an openai-completions model at ${address ?? "its row's endpoint"} in models.json — ${remedy}`,
        );
      }
    } else if (kind !== "env" && modelRuntime !== undefined) {
      const model = modelRuntime.getModel(provider, entry.model);
      if (model === undefined) {
        throw refusal(
          where,
          `pi does not know ${provider}/${entry.model}. Remedy: check the model id.`,
        );
      }
      // The gateway's row says how it authenticates; pi takes its address and a
      // stand-in key from the agent's own files, as `bob onboard` writes them.
      if (kind === "vm") {
        const key = storedCredentialFingerprint(input.agentDir, provider);
        if (model.baseUrl !== row?.endpoint || !key.ok || !key.present) {
          throw refusal(
            where,
            `${entry.name} needs its address and a stand-in key in ${input.agentDir}. Remedy: set providers.${provider}.baseUrl to ${row?.endpoint} in models.json and store any api_key for ${provider} in auth.json.`,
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
