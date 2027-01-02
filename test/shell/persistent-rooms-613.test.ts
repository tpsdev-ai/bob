// bob#613 slice 4: the session of a room the agent must be told about gets one line about it as the
// FIRST line of its standing contract, and no other session gets it.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyModelScaffold } from "../../src/shell/models.js";
import { startPersistent } from "../../src/shell/persistent.js";
import { loadProviderRegistry, type ProviderRegistry } from "../../src/shell/provider-registry.js";
import type { RunSession, RunSessionConfig } from "../../src/shell/run.js";
import { contractBlockFor } from "../../src/shell/session.js";

const CHANNEL_TOLD =
  "You are in a Discord server channel or thread. Everybody who can read it can read your replies, not only the person who writes to you.";
const DM_TOLD =
  "You are in a direct message on Discord, not in a server channel. Its members can read your replies.";
const SERVER = { kind: "discord", channelId: "100", guildId: "900" } as const;
const DIRECT = { kind: "discord", channelId: "100" } as const;
const JOB = { kind: "cron", job: "morning" } as const;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-rooms-613-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function scaffoldAgent(name: string): void {
  const dir = join(root, "agent-a");
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"), { recursive: true });
  writeFileSync(
    join(dir, "bob.yaml"),
    [
      "agent:",
      "  id: agent-a",
      `  name: ${name}`,
      "  role: coder",
      "",
      "provider:",
      "  name: anthropic",
      "  model: claude-x",
      "",
      "tools:",
      "  allow:",
      "    - read",
      "",
    ].join("\n"),
  );
}

function fakeSession(): RunSession {
  const listeners: Array<(event: unknown) => void> = [];
  return {
    subscribe(listener: (event: unknown) => void) {
      listeners.push(listener);
      return () => {};
    },
    async prompt() {
      for (const listener of listeners) {
        listener({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
            stopReason: "stop",
          },
        });
      }
    },
    sessionTree: {
      leafId: () => null,
      branch: () => [],
      async navigate() {
        return { cancelled: false };
      },
    },
    dispose() {},
  };
}

/** The contract body of each session the runtime builds: the text between the block's intro
 *  and its footer. */
function keepBodies(): { bodies: string[]; factory: (c: RunSessionConfig) => Promise<RunSession> } {
  const bodies: string[] = [];
  return {
    bodies,
    factory: async (config) => {
      const block = contractBlockFor(config) ?? "";
      bodies.push(block.split("\n\n").slice(1, -1).join("\n\n"));
      return fakeSession();
    },
  };
}

describe("the agent is told in which room it is (#613)", () => {
  it("a server channel and a direct message are told, a job is not, and neither line reaches another session", async () => {
    scaffoldAgent("agent-a");
    const { bodies, factory } = keepBodies();
    const handle = await startPersistent({
      name: "agent-a",
      agentsRoot: root,
      sessionFactory: factory,
      installSignalHandlers: false,
      log: () => {},
    });
    try {
      await handle.admitTurn(SERVER, "one");
      await handle.admitTurn(DIRECT, "two");
      await handle.admitTurn(JOB, "three");
    } finally {
      await handle.shutdown();
    }
    const [resident, ...turns] = bodies;
    expect(resident?.length).toBeGreaterThan(100);
    for (const told of [CHANNEL_TOLD, DM_TOLD]) expect(resident).not.toContain(told);
    // The whole contract, so that no second line gets in. A job's is the resident session's.
    expect(turns).toEqual([`${CHANNEL_TOLD}\n${resident}`, `${DM_TOLD}\n${resident}`, resident]);
  });
});

describe("the line and the contract's cap (#613)", () => {
  it("a name of 5,500 characters leaves the line first, because the cap cuts from the end", async () => {
    scaffoldAgent("a".repeat(5_500));
    const { bodies, factory } = keepBodies();
    const handle = await startPersistent({
      name: "agent-a",
      agentsRoot: root,
      sessionFactory: factory,
      installSignalHandlers: false,
      log: () => {},
    });
    try {
      await handle.admitTurn(SERVER, "one");
    } finally {
      await handle.shutdown();
    }
    const channel = bodies[1] ?? "";
    expect(channel.startsWith(`${CHANNEL_TOLD}\n`)).toBe(true);
    expect(channel.includes("[truncated:")).toBe(true);
  });
});

const REGISTRY_YAML = `version: 1
providers:
  - id: local-primary
    aliases: []
    runtime: local-primary-runtime
    auth: bob/none
    endpoint: http://127.0.0.1:11434/v1
    api: openai-completions
    override: {}
    request: { idleTimeoutMs: 1000, totalTimeoutMs: 0, maxRetries: 0 }
  - id: local-second
    aliases: []
    runtime: local-second-runtime
    auth: bob/none
    endpoint: http://127.0.0.1:11434/v1
    api: openai-completions
    override: {}
    request: { idleTimeoutMs: 1000, totalTimeoutMs: 0, maxRetries: 0 }
`;

/** The agent of the fallback test: a keyless primary and one keyless fallback, both scaffolded by
 *  bob's own model writer. The primary has a refusal due later, so the turn runs on the fallback. */
function scaffoldWithFallback(): ProviderRegistry {
  const dir = join(root, "agent-a");
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"), { recursive: true });
  writeFileSync(
    join(dir, "bob.yaml"),
    [
      "agent:",
      "  id: agent-a",
      "  name: agent-a",
      "  role: coder",
      "",
      "provider:",
      "  name: local-primary",
      "  model: primary-model",
      "  context_window: 65536",
      "  base_url: http://127.0.0.1:11434/v1",
      "  fallbacks:",
      "    - name: local-second",
      "      model: second-model",
      "      context_window: 65536",
      "      base_url: http://127.0.0.1:11434/v1",
      "",
      "tools:",
      "  allow:",
      "    - read",
      "",
    ].join("\n"),
  );
  const path = join(root, "providers.yaml");
  writeFileSync(path, REGISTRY_YAML);
  const registry = loadProviderRegistry({ path });
  applyModelScaffold("agent-a", root, registry);
  const since = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(
    join(dir, "provider-refusal.json"),
    JSON.stringify({
      version: 2,
      refusals: [
        {
          provider: "local-primary-runtime",
          model: "primary-model",
          class: "limit",
          since,
          nextTry: new Date(Date.now() + 3_600_000).toISOString(),
          tries: 1,
        },
      ],
    }),
  );
  return registry;
}

describe("a session on a fallback provider (#613)", () => {
  it("is told where it is, like the primary's", async () => {
    const registry = scaffoldWithFallback();
    const seen: Array<{ borrower: string | undefined; body: string }> = [];
    const handle = await startPersistent({
      name: "agent-a",
      agentsRoot: root,
      registry,
      installSignalHandlers: false,
      log: () => {},
      sessionFactory: async (config) => {
        const block = contractBlockFor(config) ?? "";
        seen.push({
          borrower: config.borrower,
          body: block.split("\n\n").slice(1, -1).join("\n\n"),
        });
        return fakeSession();
      },
    });
    try {
      await handle.admitTurn(SERVER, "one");
      await handle.admitTurn(DIRECT, "two");
    } finally {
      await handle.shutdown();
    }
    const fallback = seen.filter((one) => one.borrower === "fallback").map((one) => one.body);
    const resident = seen.find((one) => one.borrower !== "fallback")?.body;
    expect(resident?.length).toBeGreaterThan(100);
    expect(fallback).toEqual([`${CHANNEL_TOLD}\n${resident}`, `${DM_TOLD}\n${resident}`]);
  });
});
