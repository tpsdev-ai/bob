// Config surface for the flair (memory) capability.
//
// SECURITY (Sherlock will scrutinize this file):
//   * The agent's PRIVATE KEY is NEVER inlined in config and NEVER read from an
//     env var. Config carries a *file path* (`keyFile`); the key is read from
//     that file by the client on first use, held in memory, and never logged,
//     echoed, or returned in a tool result / error. See client.ts.
//   * The capability talks ONLY to the configured `url` and signs every request
//     as `agentId` — it cannot act as another agent (the signature is over the
//     agent's own key) and cannot reach a host the config didn't name.
//
// The capability is a self-describing pi extension: it owns its typebox schema
// (CONFIG_SCHEMA) so the package is portable. Bob's blessed catalog mirrors the
// same schema (manifest.ts) to pre-validate the agent's bob.yaml `flair:` block
// before the extension loads. The extension reads its *resolved* config from a
// single env var the Bob loader sets (BOB_CAP_FLAIR, a JSON blob) — config
// (url, id, key PATH) only, never the key itself.

import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

// Env var the Bob loader sets to the JSON-encoded resolved config block. Holds
// config only (url, agentId, key PATH) — never the private key.
export const CONFIG_ENV_VAR = "BOB_CAP_FLAIR";

// typebox schema for the flair capability's config block (the bob.yaml `flair:`
// block, and the JSON the loader passes through CONFIG_ENV_VAR).
export const CONFIG_SCHEMA = Type.Object(
  {
    // Flair base URL the agent's memory lives behind (its local spoke or a hub).
    url: Type.String({
      minLength: 1,
      description: "Flair base URL, e.g. http://127.0.0.1:19926",
    }),
    // This agent's Flair id (the principal every request is signed as). Snake/
    // kebab lowercase — matches the Flair Agent record id.
    agentId: Type.String({
      minLength: 1,
      pattern: "^[a-z0-9-]+$",
      description: "This agent's Flair id (e.g. pulse).",
    }),
    // Path to the agent's Ed25519 private key. FOUR shapes are accepted: the raw
    // 32-byte seed that `flair agent add` writes, base64 of that seed, base64
    // PKCS8 DER, or PEM PKCS8 (what `bob flair-pair` writes). Read as bytes from
    // here on first use; the key is never in config/env/logs.
    keyFile: Type.String({
      minLength: 1,
      description:
        "Path to the agent's Ed25519 private key (raw 32-byte seed, base64 of that seed, base64 PKCS8 DER, or PEM PKCS8). Never inlined.",
    }),
    // bob#254 — the size budget for the session-start bootstrap block the SHELL
    // appends to the system prompt, in ESTIMATED tokens (~4 chars each). It is
    // passed to Flair as maxTokens and enforced by the shell on the block it
    // appends, because Flair's own selection budget does not cover the skill
    // lines it adds. The capability validates the value here; the extension
    // ignores it at runtime. Absent → the shell's default (2000).
    bootstrap_tokens: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          "Size budget, in estimated tokens, for the Flair bootstrap block the shell appends at session start (default 2000).",
      }),
    ),
    // bob#600 — flair_write saves a memory privately unless the call shares it.
    // The shell sets it for a role with `privateMemories` (role.json); bob.yaml
    // may turn it on for one agent, never off against the role
    // (shell/capability-loader.ts). bob#604: it also makes bob note in which kind of
    // turn it wrote a memory of the agent (shell/memory-source.ts); bob#609: that decides
    // which turns the reading tools show it in. Absent or false: flair_write sends no
    // visibility, bob sends no source, and the reading tools leave nothing out by turn.
    private_memories: Type.Optional(
      Type.Boolean({
        description:
          "flair_write saves a memory privately unless the call has share: true, and flair_search, flair_list and flair_get show the agent's own memories by the turn that asks (default: the role's privateMemories).",
      }),
    ),
  },
  { additionalProperties: false },
);

export type FlairCapabilityConfig = Static<typeof CONFIG_SCHEMA>;

// Parse + validate the config from the env var. Throws an actionable error (no
// secrets — this payload holds only a key PATH) when the var is missing or the
// JSON fails the schema. Returns the typed config.
export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): FlairCapabilityConfig {
  const raw = env[CONFIG_ENV_VAR];
  if (!raw || raw.trim() === "") {
    throw new Error(
      `flair capability: ${CONFIG_ENV_VAR} is not set — Bob's loader must provide the resolved config block.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never echo the raw blob (defense in depth — no secret here, but the habit
    // matters).
    throw new Error(`flair capability: ${CONFIG_ENV_VAR} is not valid JSON.`);
  }
  if (!Value.Check(CONFIG_SCHEMA, parsed)) {
    const first = [...Value.Errors(CONFIG_SCHEMA, parsed)][0];
    const where = first?.instancePath ? ` (at ${first.instancePath})` : "";
    throw new Error(
      `flair capability: config is invalid${where}: ${first?.message ?? "schema check failed"}`,
    );
  }
  return parsed as FlairCapabilityConfig;
}
