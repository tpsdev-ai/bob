// Bob capability: flair (memory) — a pi extension.
//
// A Bob capability IS a pi extension: a default-export factory
// `(pi: ExtensionAPI) => Promise<void>`. pi loads this via jiti (no build) when
// Bob adds its path to the resource loader's extension sources. This file is the
// thin adapter: read config (env) → construct the FlairHttpClient (which reads
// the agent's key from the configured FILE PATH) → hand both to the testable
// core (wireFlairCapability). All logic + tests live in capability.ts/client.ts.
//
// SECURITY: the agent's private key is read from a file path (config.keyFile)
// and lives only inside the FlairHttpClient. It is never logged, echoed,
// returned in a tool result, or placed in the session transcript.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MemoryPath } from "../../shell/memory-source.js";
import {
  boundOrigin,
  getSessionOrigin,
  getTurnAdmission,
  isLaunch,
  isMailTurn,
} from "../../shell/turn-admission.js";
import { wireFlairCapability } from "./capability.js";
import { FlairHttpClient } from "./client.js";
import { loadConfigFromEnv } from "./config.js";

// bob#600: the origin a tool call is bound to: the admitted turn it runs inside, or
// the origin the runtime declared for a one-shot session. In a persistent session a
// call outside every admitted turn gets undefined, not `run`. A one-shot mail turn and an
// interactive `bob launch` have no declared origin; each gets its kind alone (bob#604, bob#609).
function originReader(pi: ExtensionAPI): () => MemoryPath | undefined {
  const admission = getTurnAdmission(pi);
  const sessionOrigin = getSessionOrigin(pi);
  let unbound: MemoryPath | undefined;
  if (isLaunch(pi)) unbound = { kind: "launch" };
  if (isMailTurn(pi)) unbound = { kind: "mail" };
  return () =>
    boundOrigin({
      ...(admission ? { admission } : {}),
      ...(sessionOrigin ? { sessionOrigin } : {}),
    }) ?? unbound;
}

export default async function (pi: ExtensionAPI): Promise<void> {
  const config = loadConfigFromEnv();
  const client = new FlairHttpClient({
    url: config.url,
    agentId: config.agentId,
    keyFile: config.keyFile,
  });
  // The real ExtensionAPI satisfies the structural PiLike the core needs.
  // wireFlairCapability registers the tools synchronously — no gateway to open,
  // so (unlike cap-discord) there's nothing to await/connect.
  wireFlairCapability({
    pi: pi as unknown as Parameters<typeof wireFlairCapability>[0]["pi"],
    client,
    ...(config.private_memories === true
      ? { privateMemories: true, agentId: config.agentId, readOrigin: originReader(pi) }
      : {}),
  });
}

export { type PiLike, type WireOptions, wireFlairCapability } from "./capability.js";
export {
  type Durability,
  type FlairBootstrap,
  FlairBootstrapError,
  type FlairBootstrapFailure,
  type FlairBootstrapOptions,
  type FlairClient,
  FlairHttpClient,
  type FlairMemory,
  type FlairSearchHit,
} from "./client.js";
export {
  CONFIG_ENV_VAR,
  CONFIG_SCHEMA,
  type FlairCapabilityConfig,
  loadConfigFromEnv,
} from "./config.js";
export { flairManifest } from "./manifest.js";
