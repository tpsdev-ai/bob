// bob#579 slice 3 — `provider.fallbacks`: the reader's checks (bob-yaml.ts) run
// wherever bob.yaml is read; THIS module is the start-time half. It takes every
// listed provider's key into the runtime's shared custody map BEFORE the first
// session is built, so the resident session's environment cleanup cannot lose a
// key the fallback session will need, and it refuses a start that could not run
// an entry later. bob does not switch to an entry yet (slice 4).
import { join } from "node:path";
import { ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent";
import type { ProviderFallbackEntry } from "./bob-yaml.js";
import { compactionSettingsFor } from "./model-budget.js";
import { piConfigValueEnvVarNames } from "./provider-custody.js";
import {
  DEFAULT_PROVIDER_REGISTRY,
  type ProviderRegistry,
  resolveRuntimeProviderName,
} from "./provider-registry.js";
import type { RunSessionConfig } from "./run.js";
import { PI_KEEP_RECENT_TOKENS } from "./session-budget.js";

// pi's default compaction reserve (its DEFAULT_COMPACTION_SETTINGS.reserveTokens):
// without a session.compaction_threshold the window must leave room for both the
// reserve and the tokens pi keeps verbatim.
const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;

export interface PrepareFallbacksInput {
  // The agent's name, for the `bob models <agent>` remedy.
  agent: string;
  // The resident session's config: its tools, exclusions, contract, soul,
  // admission and session budget are what an entry's session copies.
  config: RunSessionConfig;
  entries: readonly ProviderFallbackEntry[];
  // The pi agent directory that holds auth.json and models.json.
  agentDir: string;
  registry?: ProviderRegistry;
  // The agent's resolved capability names (grant or bob.yaml), so a start that
  // cannot serve the agent's channels is refused here.
  capabilities: readonly string[];
  noticeChannel?: string;
  // The runtime's shared custody map (the same one the factory reads). Absent:
  // a fresh one is returned for the caller to pass on.
  custodyKeys?: Map<string, string>;
  env?: NodeJS.ProcessEnv;
  // Test seam: a prepared runtime, so a test can drive the model check without
  // a real models.json.
  modelRuntime?: unknown;
}

export interface PreparedFallbacks {
  // The shared map the factory must receive: one key per listed env row.
  custodyKeys: Map<string, string>;
  // One config per entry, in the owner's order. Slice 3 builds them; slice 4
  // runs them.
  sessions: RunSessionConfig[];
}

/**
 * The resident session's config with the entry's provider, row, model, window,
 * limits and address. Everything else — tools, exclusions, contract, soul,
 * admission, session budget — is the resident config's. It is not persistent,
 * and it copies nothing of a conversation.
 */
export function fallbackSessionConfig(
  base: RunSessionConfig,
  entry: ProviderFallbackEntry,
  registry: ProviderRegistry = DEFAULT_PROVIDER_REGISTRY,
): RunSessionConfig {
  const provider = resolveRuntimeProviderName(entry.name, registry);
  const { baseUrl: _residentBaseUrl, ...rest } = base;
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
    ...(entry.baseUrl !== undefined ? { baseUrl: entry.baseUrl } : {}),
    persistent: false,
  };
}

function refusal(where: string, detail: string): Error {
  return new Error(`bob: ${where}: ${detail}`);
}

/**
 * Check every listed entry and take its key into custody. Runs BEFORE the first
 * session is built. Refuses, naming the entry, a key that could not be read, a
 * model the agent's models.json cannot serve, a window too small to compact, a
 * discord agent with no notice_channel, and a reachy agent (not supported yet).
 */
export async function prepareFallbacks(input: PrepareFallbacksInput): Promise<PreparedFallbacks> {
  const registry = input.registry ?? DEFAULT_PROVIDER_REGISTRY;
  const env = input.env ?? process.env;
  const custodyKeys = input.custodyKeys ?? new Map<string, string>();
  const authPath = join(input.agentDir, "auth.json");
  const sessions: RunSessionConfig[] = [];
  const needsRuntime = input.entries.some((entry) => {
    const row = registry.find(entry.name);
    return row?.auth.kind !== "env";
  });
  const modelRuntime =
    (input.modelRuntime as ModelRuntime | undefined) ??
    (needsRuntime
      ? await ModelRuntime.create({
          authPath,
          modelsPath: join(input.agentDir, "models.json"),
        })
      : undefined);

  for (const [index, entry] of input.entries.entries()) {
    const where = `provider.fallbacks[${index}]`;
    const row = registry.find(entry.name);
    const provider = resolveRuntimeProviderName(entry.name, registry);

    // (a) the credential this entry would authenticate with.
    if (row?.auth.kind === "env") {
      const value = env[row.auth.variable];
      if (value === undefined || value === "") {
        throw refusal(where, `the key ${row.auth.variable} is not set in the environment.`);
      }
      // Custody BEFORE the first session: its cleanup removes the other
      // providers' variables from the environment.
      custodyKeys.set(row.auth.variable, value);
    } else if (row?.auth.kind === "disk" || row?.auth.kind === "login") {
      const stored = readStoredCredential(provider, authPath);
      if (stored === undefined) {
        throw refusal(where, `no stored credential for ${entry.name} in auth.json.`);
      }
      if (stored.type === "api_key" && piConfigValueEnvVarNames(stored.key).length > 0) {
        throw refusal(
          where,
          `the stored key for ${entry.name} is a reference to an environment variable, which the first session removes from the environment.`,
        );
      }
    }

    // (b) the model pi knows, at the address the entry names. An env row is
    // built in memory, so models.json decides nothing for it.
    if (row?.auth.kind !== "env" && modelRuntime !== undefined) {
      const model = modelRuntime.getModel(provider, entry.model);
      if (model === undefined) {
        throw refusal(
          where,
          `pi does not know ${provider}/${entry.model} — run bob models ${input.agent}.`,
        );
      }
      if (entry.baseUrl !== undefined && model.baseUrl !== entry.baseUrl) {
        throw refusal(
          where,
          `${provider}/${entry.model}'s address in models.json is not base_url — run bob models ${input.agent}.`,
        );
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
    } else if (entry.contextWindow - DEFAULT_COMPACTION_RESERVE_TOKENS <= PI_KEEP_RECENT_TOKENS) {
      throw refusal(
        where,
        `a ${entry.contextWindow}-token window leaves no room to compact (needs more than ${DEFAULT_COMPACTION_RESERVE_TOKENS + PI_KEEP_RECENT_TOKENS}).`,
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

    sessions.push(fallbackSessionConfig(input.config, entry, registry));
  }

  return { custodyKeys, sessions };
}

/** The one start-time log line, when every entry passed. */
export function fallbacksLogLine(count: number): string {
  return `[bob] provider.fallbacks: ${count} checked; bob does not switch to them yet`;
}
