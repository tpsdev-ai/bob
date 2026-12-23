// bob#579 slice 4 — the switch, through the real persistent runtime (the real
// session factory, the real turn admission) with local servers as providers.
// Fakes only for Discord's REST and the clock.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyModelScaffold } from "../../src/shell/models.js";
import { type PersistentHandle, startPersistent } from "../../src/shell/persistent.js";
import { ProviderRefusedError } from "../../src/shell/provider-refusal.js";
import {
  loadProviderRegistry,
  PROVIDER_RECORDS,
  type ProviderRegistry,
} from "../../src/shell/provider-registry.js";

const PRIMARY = "agent-a";
const SECOND = "agent-b";
const PRIMARY_MODEL = "model-a";
const SECOND_MODEL = "model-b";
const CONTEXT_WINDOW = 65_536;
const RESET_SECONDS = Math.floor(Date.now() / 1000) + 341_361;

const LIMIT_BODY = JSON.stringify({
  error: {
    type: "usage_limit_reached",
    message: "The usage limit has been reached",
    plan_type: "example-plan",
    resets_at: RESET_SECONDS,
    resets_in_seconds: 341361,
  },
});

type Mode = "ok" | "limit" | "down" | "other" | "silent";

interface Seen {
  body: string;
  at: number;
}

const servers: Server[] = [];
const handles: PersistentHandle[] = [];
let root: string;
let nowMs: number;

function registryFor(a: string, b: string): ProviderRegistry {
  const path = join(root, "providers.yaml");
  writeFileSync(
    path,
    `version: 1
providers:
  - id: agent-a
    aliases: []
    runtime: agent-a-runtime
    auth: bob/none
    endpoint: ${a}
    api: openai-completions
    override: {}
    request: { idleTimeoutMs: 1000, totalTimeoutMs: 0, maxRetries: 0 }
    budget: { maxOutputTokens: 4096, reasoning: off }
  - id: agent-b
    aliases: []
    runtime: agent-b-runtime
    auth: bob/none
    endpoint: ${b}
    api: openai-completions
    override: {}
    request: { idleTimeoutMs: 1000, totalTimeoutMs: 0, maxRetries: 0 }
    budget: { maxOutputTokens: 4096, reasoning: off }
`,
  );
  return loadProviderRegistry({ path });
}

function answerBody(text: string): string {
  const chunk = (delta: unknown, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 0,
      model: "fixture",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  return `${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
}

async function serve(modes: { current: () => Mode }, seen: Seen[]): Promise<string> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      seen.push({ body, at: Date.now() });
      const mode = modes.current();
      if (mode === "silent") return; // accept and never answer: the idle timeout ends it
      if (mode === "limit") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(LIMIT_BODY);
        return;
      }
      if (mode === "down") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (mode === "other") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "invalid_request" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(answerBody(mode === "ok" ? "the answer" : ""));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return `http://127.0.0.1:${port}/v1`;
}

function writeAgent(primaryBase: string, secondBase: string): void {
  const dir = join(root, PRIMARY);
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"), { recursive: true });
  writeFileSync(join(dir, "soul.md"), "You are Testbot.");
  writeFileSync(
    join(dir, "bob.yaml"),
    `agent:
  id: ${PRIMARY}
  role: coder
provider:
  name: ${PRIMARY}
  model: ${PRIMARY_MODEL}
  context_window: ${CONTEXT_WINDOW}
  base_url: ${primaryBase}
  fallbacks:
    - name: ${SECOND}
      model: ${SECOND_MODEL}
      context_window: ${CONTEXT_WINDOW}
      base_url: ${secondBase}
tools:
  allow:
    - read
`,
  );
}

async function start(
  primary: { current: () => Mode },
  second: { current: () => Mode },
): Promise<{ handle: PersistentHandle; primarySeen: Seen[]; secondSeen: Seen[]; logs: string[] }> {
  const primarySeen: Seen[] = [];
  const secondSeen: Seen[] = [];
  const primaryBase = await serve(primary, primarySeen);
  const secondBase = await serve(second, secondSeen);
  writeAgent(primaryBase, secondBase);
  const registry = registryFor(primaryBase, secondBase);
  applyModelScaffold(PRIMARY, root, registry);
  const logs: string[] = [];
  const handle = await startPersistent({
    name: PRIMARY,
    agentsRoot: root,
    registry,
    log: (m) => logs.push(m),
    providerNow: () => new Date(nowMs),
  });
  handles.push(handle);
  return { handle, primarySeen, secondSeen, logs };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-switch-579-"));
  nowMs = Date.now();
});
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.shutdown();
  while (servers.length > 0) {
    const server = servers.pop();
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
  rmSync(root, { recursive: true, force: true });
});

// The text a request body carried in its last user message.
function lastUser(body: string): string {
  const parsed = JSON.parse(body) as {
    messages: Array<{ role: string; content: unknown }>;
  };
  const user = [...parsed.messages].reverse().find((m) => m.role === "user");
  const content = user?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        typeof block === "object" && block !== null && "text" in block
          ? String((block as { text?: unknown }).text ?? "")
          : "",
      )
      .join("");
  }
  return JSON.stringify(content);
}

describe("a refused turn runs on the next listed provider (#579 slice 4)", () => {
  it("limit: the second provider answers, and the primary's context never held the refused prompt", async () => {
    const primary = { current: (): Mode => "ok" };
    const second = { current: (): Mode => "ok" };
    const { handle, primarySeen, secondSeen, logs } = await start(primary, second);
    try {
      // An earlier conversation the primary must keep.
      await handle.admitTurn({ kind: "cron", job: "a" }, "earlier question");
      primary.current = () => "limit";
      const messages = await handle.admitTurn({ kind: "cron", job: "b" }, "do the thing");
      const last = messages.at(-1) as { content?: Array<{ text?: string }> };
      expect(JSON.stringify(last)).toContain("the answer");
      // The same text reached the second provider once.
      expect(secondSeen).toHaveLength(1);
      expect(lastUser(secondSeen[0]?.body ?? "")).toBe("do the thing");
      // A log line names the change.
      expect(
        logs.some((m) =>
          m.includes(
            "turn runs on agent-b-runtime/model-b (agent-a-runtime/model-a refused: limit)",
          ),
        ),
      ).toBe(true);

      // After the reset, exactly one request reaches the primary; the refused
      // prompt and its error are gone, the earlier exchange remains.
      nowMs += 24 * 60 * 60 * 1000 + 60_000;
      primary.current = () => "ok";
      const before = primarySeen.length;
      await handle.admitTurn({ kind: "cron", job: "c" }, "after the reset");
      expect(primarySeen.length).toBe(before + 1);
      const body = primarySeen.at(-1)?.body ?? "";
      expect(body).toContain("earlier question");
      expect(body).not.toContain("do the thing");
      expect(body).not.toContain("usage limit");
    } finally {
      await handle.shutdown();
    }
  }, 30_000);

  it("an empty resident session is left empty again before the second provider runs", async () => {
    const primary = { current: (): Mode => "limit" };
    const second = { current: (): Mode => "ok" };
    const { handle, primarySeen } = await start(primary, second);
    try {
      await handle.admitTurn({ kind: "cron", job: "a" }, "do the thing");
      nowMs += 24 * 60 * 60 * 1000 + 60_000;
      primary.current = () => "ok";
      const before = primarySeen.length;
      await handle.admitTurn({ kind: "cron", job: "b" }, "after the reset");
      expect(primarySeen.length).toBe(before + 1);
      const body = primarySeen.at(-1)?.body ?? "";
      expect(body).not.toContain("do the thing");
      expect(body).not.toContain("usage limit");
      expect(lastUser(body)).toBe("after the reset");
    } finally {
      await handle.shutdown();
    }
  }, 30_000);

  it("both refuse: each provider got one prompt, and the all-refused state is written once", async () => {
    const primary = { current: (): Mode => "limit" };
    const second = { current: (): Mode => "down" };
    const { handle, primarySeen, secondSeen } = await start(primary, second);
    try {
      const err = await handle
        .admitTurn({ kind: "cron", job: "a" }, "do the thing")
        .catch((reason: unknown) => reason);
      expect(err).toBeInstanceOf(ProviderRefusedError);
      // The LAST refusal is the turn's.
      expect((err as ProviderRefusedError).class).toBe("down");
      expect(primarySeen).toHaveLength(1);
      expect(secondSeen).toHaveLength(1);
      const stored = JSON.parse(
        await Bun.file(join(root, PRIMARY, "provider-refusal.json")).text(),
      ) as { refusals: unknown[]; everyRefused?: string };
      expect(stored.refusals).toHaveLength(2);
      expect(stored.everyRefused).toBe(new Date(nowMs).toISOString());
    } finally {
      await handle.shutdown();
    }
  }, 30_000);

  it("a class other than limit, payment or down does not switch", async () => {
    const primary = { current: (): Mode => "other" };
    const second = { current: (): Mode => "ok" };
    const { handle, secondSeen } = await start(primary, second);
    try {
      const err = await handle
        .admitTurn({ kind: "cron", job: "a" }, "do the thing")
        .catch((reason: unknown) => reason);
      expect(err).toBeInstanceOf(ProviderRefusedError);
      expect((err as ProviderRefusedError).class).toBe("other");
      expect(secondSeen).toHaveLength(0);
    } finally {
      await handle.shutdown();
    }
  }, 30_000);

  it("an agent with no fallbacks keeps the one-provider path", async () => {
    const primary = { current: (): Mode => "limit" };
    const second = { current: (): Mode => "ok" };
    const primarySeen: Seen[] = [];
    const primaryBase = await serve(primary, primarySeen);
    const secondBase = await serve(second, []);
    const dir = join(root, PRIMARY);
    mkdirSync(join(dir, "work"), { recursive: true });
    mkdirSync(join(dir, ".pi-agent"), { recursive: true });
    writeFileSync(
      join(dir, "bob.yaml"),
      `agent:\n  id: ${PRIMARY}\n  role: coder\nprovider:\n  name: ${PRIMARY}\n  model: ${PRIMARY_MODEL}\n  context_window: ${CONTEXT_WINDOW}\n  base_url: ${primaryBase}\ntools:\n  allow:\n    - read\n`,
    );
    const registry = registryFor(primaryBase, secondBase);
    applyModelScaffold(PRIMARY, root, registry);
    const logs: string[] = [];
    const handle = await startPersistent({
      name: PRIMARY,
      agentsRoot: root,
      registry,
      log: (m) => logs.push(m),
      providerNow: () => new Date(nowMs),
    });
    handles.push(handle);
    try {
      const err = await handle
        .admitTurn({ kind: "cron", job: "a" }, "do the thing")
        .catch((reason: unknown) => reason);
      expect(err).toBeInstanceOf(ProviderRefusedError);
      expect(primarySeen).toHaveLength(1);
      expect(logs.filter((m) => m.includes("turn runs on"))).toHaveLength(0);
    } finally {
      await handle.shutdown();
    }
  }, 30_000);
});
