// bob#579 slice 4 — the switch. A test that starts an agent runs the real
// persistent runtime (the real session factory, the real turn admission) with a
// test clock and local servers as providers; only OpenRouter's answer comes from a
// stand-in fetch. The others run the real admission with stand-ins for the sessions
// and, where a turn can switch, for the provider service.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_RESPONSE_EXHAUSTED } from "../../src/shell/empty-response-marker.js";
import { applyModelScaffold } from "../../src/shell/models.js";
import {
  defaultPersistentFactory,
  type PersistentHandle,
  startPersistent,
} from "../../src/shell/persistent.js";
import {
  markProviderRefusal,
  ProviderRefusedError,
  providerRefusalReply,
} from "../../src/shell/provider-refusal.js";
import { loadProviderRegistry, type ProviderRegistry } from "../../src/shell/provider-registry.js";
import type { RunSession, RunSessionConfig } from "../../src/shell/run.js";
import { auditTrail, formatReport } from "../../src/shell/trail/audit.js";
import { createBoundAdmission as createTurnAdmission } from "./bound-admission.js";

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

type Mode = "ok" | "limit" | "down" | "other" | "silent" | "toolThenLimit";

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
  let calls = 0;
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      seen.push({ body, at: Date.now() });
      calls += 1;
      const mode = modes.current();
      if (mode === "silent") return; // accept and never answer: the idle timeout ends it
      if (mode === "toolThenLimit") {
        if (calls === 1) {
          // Two read calls, so a tool starts under this turn before the refusal.
          const chunk = (delta: unknown, finish: string | null) =>
            `data: ${JSON.stringify({
              id: "chatcmpl-tool",
              object: "chat.completion.chunk",
              created: 0,
              model: "fixture",
              choices: [{ index: 0, delta, finish_reason: finish }],
            })}\n\n`;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `${chunk(
              {
                role: "assistant",
                tool_calls: ["soul.md", "bob.yaml"].map((path, index) => ({
                  index,
                  id: `call_${index}`,
                  type: "function",
                  function: { name: "read", arguments: JSON.stringify({ path }) },
                })),
              },
              null,
            )}${chunk({}, "tool_calls")}data: [DONE]\n\n`,
          );
          return;
        }
        res.writeHead(429, { "content-type": "application/json" });
        res.end(LIMIT_BODY);
        return;
      }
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
  change?: object,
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
    ...(change !== undefined
      ? {
          sessionFactory: async (config: RunSessionConfig) =>
            Object.assign(await defaultPersistentFactory(registry)(config), change),
        }
      : {}),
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

// A turn on the shared conversation. A scheduled job's run has a session of its own
// (bob#234), so what this file says about the shared one is proved with channel turns.
const CHANNEL = { kind: "discord", channelId: "100", guildId: "900" } as const;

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
  it("limit: the second provider answers, and the primary's context no longer holds the refused prompt", async () => {
    const primary = { current: (): Mode => "ok" };
    const second = { current: (): Mode => "ok" };
    const { handle, primarySeen, secondSeen, logs } = await start(primary, second);
    try {
      // An earlier conversation the primary must keep.
      await handle.admitTurn(CHANNEL, "earlier question");
      primary.current = () => "limit";
      const messages = await handle.admitTurn(CHANNEL, "do the thing");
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
      // The trail has both requests in the one turn.
      const lines = auditTrail("agent-a").files.at(-1)?.lines ?? [];
      const turn = lines.filter((line) => line.k === "turn").at(-1)?.n;
      const ends = lines.filter((line) => line.k === "model.end" && line.turn === turn);
      expect(ends.map((line) => [line.prov, line.model, line.res])).toEqual([
        ["agent-a-runtime", "model-a", "limit"],
        ["agent-b-runtime", "model-b", "ok"],
      ]);
      // bob#625: and the settings of the session that the turn opened on the second provider.
      const settings = lines.filter((line) => String(line.k).startsWith("set"));
      const sets = settings.filter((line) => line.k === "set");
      expect(
        settings.map((l) => [
          l.k,
          l.role,
          l.prov,
          l.model,
          l.caps,
          l.tools,
          l.name,
          l.step,
          l.turn,
        ]),
      ).toEqual([
        ["set", "coder", "agent-a-runtime", "model-a", 0, 1, undefined, undefined, undefined],
        [
          "set.tool",
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          "read",
          sets[0]?.n,
          undefined,
        ],
        ["set", "coder", "agent-b-runtime", "model-b", 0, 1, undefined, undefined, turn],
        [
          "set.tool",
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          "read",
          sets[1]?.n,
          turn,
        ],
      ]);
      const report = formatReport(auditTrail("agent-a")).filter((m) => m.includes(" session: "));
      expect(report.map((m) => m.slice(m.indexOf("session:")))).toEqual([
        "session: role coder, model agent-a-runtime model-a, tools read",
        "session: role coder, model agent-b-runtime model-b, tools read",
      ]);

      // After the reset, exactly one request reaches the primary; the refused
      // prompt and its error are gone, the earlier exchange remains.
      nowMs += 24 * 60 * 60 * 1000 + 60_000;
      primary.current = () => "ok";
      const before = primarySeen.length;
      await handle.admitTurn(CHANNEL, "after the reset");
      expect(primarySeen.length).toBe(before + 1);
      const body = primarySeen.at(-1)?.body ?? "";
      expect(body).toContain("earlier question");
      expect(body).not.toContain("do the thing");
      expect(body).not.toContain("usage limit");
    } finally {
      await handle.shutdown();
    }
  }, 30_000);

  it("limit: the second provider answers a job in a session of its own, and the next job starts from nothing on the primary", async () => {
    const primary = { current: (): Mode => "ok" };
    const second = { current: (): Mode => "ok" };
    const { handle, primarySeen, secondSeen, logs } = await start(primary, second);
    try {
      await handle.admitTurn(CHANNEL, "earlier question");
      primary.current = () => "limit";
      const messages = await handle.admitTurn({ kind: "cron", job: "b" }, "do the thing");
      expect(JSON.stringify(messages.at(-1))).toContain("the answer");
      expect(secondSeen).toHaveLength(1);
      expect(lastUser(secondSeen[0]?.body ?? "")).toBe("do the thing");
      expect(secondSeen[0]?.body).not.toContain("earlier question");
      expect(logs.filter((m) => m.startsWith("[bob] turn runs on"))).toEqual([
        "[bob] turn runs on agent-b-runtime/model-b (agent-a-runtime/model-a refused: limit)",
      ]);

      nowMs += 24 * 60 * 60 * 1000 + 60_000;
      primary.current = () => "ok";
      const before = primarySeen.length;
      await handle.admitTurn({ kind: "cron", job: "c" }, "after the reset");
      expect(primarySeen.length).toBe(before + 1);
      const body = primarySeen.at(-1)?.body ?? "";
      expect(lastUser(body)).toBe("after the reset");
      for (const old of ["earlier question", "do the thing", "usage limit"])
        expect(body).not.toContain(old);
    } finally {
      await handle.shutdown();
    }
  }, 30_000);

  it("an empty resident session is left empty again before the second provider runs", async () => {
    const primary = { current: (): Mode => "limit" };
    const second = { current: (): Mode => "ok" };
    const { handle, primarySeen } = await start(primary, second);
    try {
      await handle.admitTurn(CHANNEL, "do the thing");
      nowMs += 24 * 60 * 60 * 1000 + 60_000;
      primary.current = () => "ok";
      const before = primarySeen.length;
      await handle.admitTurn(CHANNEL, "after the reset");
      expect(primarySeen.length).toBe(before + 1);
      const body = primarySeen.at(-1)?.body ?? "";
      expect(body).not.toContain("do the thing");
      expect(body).not.toContain("usage limit");
      expect(lastUser(body)).toBe("after the reset");
    } finally {
      await handle.shutdown();
    }
  }, 30_000);

  it("both refuse: each provider got one prompt, and the file says since when none can answer", async () => {
    const primary = { current: (): Mode => "limit" };
    const second = { current: (): Mode => "down" };
    const { handle, primarySeen, secondSeen } = await start(primary, second);
    try {
      const err = await handle
        .admitTurn(CHANNEL, "do the thing")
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

  it("a provider whose next try comes during the turn is not asked again in it", async () => {
    const primary = { current: (): Mode => "down" };
    const second = {
      current: (): Mode => {
        nowMs += 2 * 60_000; // the primary's next try is one minute after its refusal
        return "down";
      },
    };
    const { handle, primarySeen, secondSeen } = await start(primary, second);
    try {
      const turn = handle.admitTurn(CHANNEL, "do the thing");
      await expect(turn).rejects.toBeInstanceOf(ProviderRefusedError);
      expect(primarySeen).toHaveLength(1);
      expect(secondSeen).toHaveLength(1);
    } finally {
      await handle.shutdown();
    }
  }, 30_000);

  it("while no provider can take a turn, no request goes out and the error is the one of the next try", async () => {
    const primary = { current: (): Mode => "limit" };
    const second = { current: (): Mode => "down" };
    const { handle, primarySeen, secondSeen, logs } = await start(primary, second);
    try {
      const turn = () =>
        handle.admitTurn(CHANNEL, "do the thing").catch((reason: unknown) => reason);
      await turn();
      const err = (await turn()) as ProviderRefusedError;
      expect(err).toBeInstanceOf(ProviderRefusedError);
      // The second provider's next try is in a minute, the primary's in a day.
      expect(`${err.provider}/${err.model} ${err.class}`).toBe("agent-b-runtime/model-b down");
      expect(err.resetsAt).toBeUndefined(); // the next try is not a reset time
      expect(logs.at(-1)).toBe(
        `[bob] turn not sent: no model provider can take it; next try ${new Date(nowMs + 60_000).toISOString()}`,
      );
      expect(primarySeen).toHaveLength(1);
      expect(secondSeen).toHaveLength(1);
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
        .admitTurn(CHANNEL, "do the thing")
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
        .admitTurn(CHANNEL, "do the thing")
        .catch((reason: unknown) => reason);
      expect(err).toBeInstanceOf(ProviderRefusedError);
      expect(primarySeen).toHaveLength(1);
      expect(logs.filter((m) => m.includes("turn runs on"))).toHaveLength(0);
    } finally {
      await handle.shutdown();
    }
  }, 30_000);

  it("a fallback with an env key gets the key that left the environment at the start", async () => {
    const primaryBase = await serve({ current: () => "limit" }, []);
    writeAgent(primaryBase, "http://127.0.0.1:9/v1");
    const yaml = join(root, PRIMARY, "bob.yaml");
    const listed = `    - name: ${SECOND}\n      model: ${SECOND_MODEL}\n      context_window: ${CONTEXT_WINDOW}\n      base_url: http://127.0.0.1:9/v1\n`;
    const text = readFileSync(yaml, "utf8");
    expect(text).toContain(listed);
    writeFileSync(
      yaml,
      text.replace(
        listed,
        `    - name: openrouter\n      model: vendor/model-b\n      context_window: ${CONTEXT_WINDOW}\n`,
      ),
    );
    const registry = registryFor(primaryBase, primaryBase);
    applyModelScaffold(PRIMARY, root, registry);
    const key = "sk-or-switch-579";
    const saved = process.env.OPENROUTER_API_KEY;
    const realFetch = globalThis.fetch;
    const asked: Array<string | null> = [];
    process.env.OPENROUTER_API_KEY = key;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const address = url instanceof Request ? url.url : String(url);
      if (!address.startsWith("https://openrouter.ai/")) return realFetch(url, init);
      asked.push(new Headers(init?.headers).get("authorization"));
      return new Response(answerBody("the answer"), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof globalThis.fetch;
    try {
      const handle = await startPersistent({
        name: PRIMARY,
        agentsRoot: root,
        registry,
        log: () => {},
        providerNow: () => new Date(nowMs),
      });
      handles.push(handle);
      expect(process.env.OPENROUTER_API_KEY).toBeUndefined();
      const messages = await handle.admitTurn(CHANNEL, "do the thing");
      expect(JSON.stringify(messages.at(-1))).toContain("the answer");
      expect(asked).toEqual([`Bearer ${key}`]);
      expect(process.env.OPENROUTER_API_KEY).toBeUndefined();
    } finally {
      globalThis.fetch = realFetch;
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = saved;
    }
  }, 30_000);

  const PRIVATE = { provenance: { reasons: ["google-read"] } };
  it.each([
    ["names the tool", undefined, "read"],
    ["names the tool of a private session", PRIVATE, "read"],
    [
      "does not hold a name that is no tool of a private session",
      { ...PRIVATE, getActiveToolNames: () => ["bash"] },
      "(a name that is no tool of this private session)",
    ],
  ])(
    "work that already started stops the switch, and the reply %s",
    async (_what, change, name) => {
      const primary = { current: (): Mode => "toolThenLimit" };
      const second = { current: (): Mode => "ok" };
      const { handle, secondSeen, logs } = await start(primary, second, change);
      try {
        const err = await handle
          .admitTurn(CHANNEL, "do the thing")
          .catch((reason: unknown) => reason);
        expect(err).toBeInstanceOf(ProviderRefusedError);
        const refused = err as ProviderRefusedError;
        expect(refused.toolsStarted).toEqual([name]);
        expect(providerRefusalReply(refused)).toContain(
          `Before that I had already started: ${name}.`,
        );
        expect(secondSeen).toHaveLength(0);
        expect(logs.some((m) => m.includes(`: ${name} already started`))).toBe(true);
      } finally {
        await handle.shutdown();
      }
    },
    30_000,
  );

  it("before the next try the primary is not asked; after it, one probe, and a silent server is outrun by the second provider", async () => {
    const primary = { current: (): Mode => "limit" };
    const second = { current: (): Mode => "ok" };
    const { handle, primarySeen, secondSeen } = await start(primary, second);
    try {
      await handle.admitTurn(CHANNEL, "first");
      const afterRefusal = primarySeen.length;
      // Same instant: the primary's next try is a day away.
      await handle.admitTurn(CHANNEL, "second");
      expect(primarySeen.length).toBe(afterRefusal);
      expect(secondSeen).toHaveLength(2);

      // Past the next try, the primary gets ONE probe. It never answers (the
      // row's 1s idle timeout ends it), and the second provider answers.
      nowMs += 24 * 60 * 60 * 1000 + 60_000;
      primary.current = () => "silent";
      const beforeProbe = primarySeen.length;
      const messages = await handle.admitTurn(CHANNEL, "third").catch((reason: unknown) => reason);
      expect(Array.isArray(messages)).toBe(true);
      expect(primarySeen.length).toBe(beforeProbe + 1);
      expect(secondSeen).toHaveLength(3);
    } finally {
      await handle.shutdown();
    }
  }, 30_000);

  it("two channel turns in one episode share the fallback session, and the primary's answer disposes it", async () => {
    const primary = { current: (): Mode => "limit" };
    const second = { current: (): Mode => "ok" };
    const { handle, secondSeen } = await start(primary, second);
    try {
      await handle.admitTurn(CHANNEL, "first question");
      await handle.admitTurn(CHANNEL, "second question");
      // The second request on the fallback carries the first exchange.
      expect(secondSeen).toHaveLength(2);
      expect(secondSeen[1]?.body).toContain("first question");
      expect(secondSeen[1]?.body).toContain("the answer");
      expect(lastUser(secondSeen[1]?.body ?? "")).toBe("second question");

      // The primary answers again: the episode ends and the fallback session is
      // disposed. A later refusal builds a FRESH one, without the old exchange.
      nowMs += 24 * 60 * 60 * 1000 + 60_000;
      primary.current = () => "ok";
      await handle.admitTurn(CHANNEL, "primary is back");
      primary.current = () => "limit";
      nowMs += 24 * 60 * 60 * 1000 + 60_000;
      await handle.admitTurn(CHANNEL, "after the fallback was gone");
      expect(secondSeen.at(-1)?.body).not.toContain("first question");
      expect(lastUser(secondSeen.at(-1)?.body ?? "")).toBe("after the fallback was gone");
    } finally {
      await handle.shutdown();
    }
  }, 30_000);

  it("two jobs in one episode each get a session of their own on the fallback, and leave the shared one alone", async () => {
    const primary = { current: (): Mode => "limit" };
    const second = { current: (): Mode => "ok" };
    const { handle, secondSeen } = await start(primary, second);
    try {
      await handle.admitTurn(CHANNEL, "first question");
      await handle.admitTurn({ kind: "cron", job: "a" }, "first job");
      await handle.admitTurn({ kind: "cron", job: "b" }, "second job");
      await handle.admitTurn(CHANNEL, "second question");
      expect(secondSeen.map(({ body }) => lastUser(body))).toEqual([
        "first question",
        "first job",
        "second job",
        "second question",
      ]);
      const [, firstJob = "", secondJob = "", channel = ""] = secondSeen.map(({ body }) => body);
      for (const body of [firstJob, secondJob]) {
        expect(body).not.toContain("first question");
        expect(body).not.toContain("the answer");
      }
      expect(secondJob).not.toContain("first job");
      expect(channel).toContain("first question");
      expect(channel).not.toContain("job");
    } finally {
      await handle.shutdown();
    }
  }, 30_000);
});

// Shapes and failures of the way back, through the real admission with a fake
// session and a fake provider service. provider-switch-paths-579.test.ts has
// pi's own tree.
interface TreeEntry {
  id: string;
  type: string;
  parentId?: string | null;
  message?: { role?: string };
}

function treeSession(
  entries: TreeEntry[],
  refused: boolean | (() => boolean),
  log: string[],
  postRefusal?: { branch: TreeEntry[]; leaf: string },
): RunSession {
  const error = {
    role: "assistant",
    stopReason: "error",
    content: [],
  };
  markProviderRefusal(error, { class: "limit", provider: "agent-a", model: "model-a" });
  const listeners = new Set<(event: unknown) => void>();
  const emit = (event: unknown) => {
    for (const listener of listeners) listener(event);
  };
  let leaf = entries.at(-1)?.id ?? null;
  let branch = [...entries];
  return {
    subscribe(listener: (event: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt() {
      log.push("prompt");
      if (typeof refused === "function" ? refused() : refused) {
        if (postRefusal !== undefined) {
          branch = postRefusal.branch;
          leaf = postRefusal.leaf;
        } else {
          branch = [
            ...branch,
            { id: "u-refused", type: "message", parentId: leaf, message: { role: "user" } },
            {
              id: "e-refused",
              type: "message",
              parentId: "u-refused",
              message: { role: "assistant" },
            },
          ];
          leaf = "e-refused";
        }
        emit({ type: "agent_end", messages: [error] });
        return;
      }
      leaf = "answer";
      emit({
        type: "agent_end",
        messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }],
      });
    },
    sessionTree: {
      leafId: () => leaf,
      branch: () => branch,
      async navigate(targetId: string) {
        // pi's parent rule: a user message or a custom message goes to its parent.
        const entry = branch.find((candidate) => candidate.id === targetId);
        const toParent = entry?.type === "custom_message" || entry?.message?.role === "user";
        const at = branch.findIndex((candidate) => candidate.id === targetId);
        if (toParent) {
          leaf = branch[at]?.parentId ?? null;
          branch = branch.slice(0, at);
        } else {
          leaf = targetId;
          branch = branch.slice(0, at + 1);
        }
        return { cancelled: false };
      },
    },
    dispose() {},
  };
}

function fakeProviders(sessions: RunSession[]) {
  return {
    choose: (tried?: ReadonlySet<number>) =>
      tried?.has(1) ? undefined : { index: tried === undefined ? 0 : 1, probe: false },
    earliestTry: () => undefined,
    turnRefused: (_index: number, _err: ProviderRefusedError): void => {},
    probeEnded: () => {},
    turnAnswered: () => {},
    session: async (index: number) => sessions[index] as RunSession,
    names: ["agent-a/model-a", "agent-b/model-b"],
  };
}

describe("the way back and a probe, with a fake session (#579 slice 4)", () => {
  it("a session whose last entry is a custom message is restored through its child", async () => {
    const log: string[] = [];
    const resident = treeSession(
      [
        { id: "u1", type: "message", message: { role: "user" } },
        { id: "a1", type: "message", message: { role: "assistant" } },
        { id: "c1", type: "custom_message", parentId: "a1" },
      ],
      true,
      log,
    );
    const fallback = treeSession([], false, log);
    const admission = createTurnAdmission({
      log: () => {},
      providers: fakeProviders([resident, fallback]),
    });
    admission.bind(resident);
    try {
      const messages = await admission.admitTurn(CHANNEL, "do the thing");
      expect(messages).toHaveLength(1);
      expect(resident.sessionTree?.leafId()).toBe("c1");
      expect(resident.sessionTree?.branch().map((entry) => entry.id)).toEqual(["u1", "a1", "c1"]);
    } finally {
      admission.close();
      await admission.drain();
    }
  }, 20_000);

  it("a compaction after the remembered entry fails the turn and never repeats it", async () => {
    const log: string[] = [];
    const resident = treeSession(
      [{ id: "u1", type: "message", message: { role: "user" } }],
      true,
      log,
      {
        leaf: "compact",
        branch: [
          { id: "u1", type: "message", parentId: null, message: { role: "user" } },
          { id: "u-refused", type: "message", parentId: "u1", message: { role: "user" } },
          { id: "e-refused", type: "message", parentId: "u-refused" },
          { id: "compact", type: "compaction", parentId: "e-refused" },
        ],
      },
    );
    const fallback = treeSession([], false, log);
    const admission = createTurnAdmission({
      log: () => {},
      providers: fakeProviders([resident, fallback]),
    });
    admission.bind(resident);
    try {
      const err = await admission
        .admitTurn(CHANNEL, "do the thing")
        .catch((reason: unknown) => reason);
      expect(err).toBeInstanceOf(ProviderRefusedError);
      expect((err as ProviderRefusedError).class).toBe("limit");
      // Only the resident's one prompt ran.
      expect(log).toEqual(["prompt"]);
    } finally {
      admission.close();
      await admission.drain();
    }
  }, 20_000);

  it("a move that is cancelled, throws, ends elsewhere or has lost its entry fails the turn and never repeats it", async () => {
    const entry: TreeEntry = { id: "a1", type: "message", message: { role: "assistant" } };
    const thrown = async () => {
      throw new Error("Entry a1 not found");
    };
    const note: TreeEntry = { id: "n1", type: "custom_message" };
    const compacted: TreeEntry[] = [
      { id: "u1", type: "message", message: { role: "user" }, parentId: null },
      { id: "compact", type: "compaction", parentId: "u1" },
    ];
    type Change = Partial<NonNullable<RunSession["sessionTree"]>>;
    const changes: Array<[Change, string, TreeEntry[]?]> = [
      [{ navigate: async () => ({ cancelled: true }) }, "an extension cancelled the move"],
      [
        { navigate: async () => ({ cancelled: false }) },
        "the session did not land on the remembered entry",
      ],
      [{ navigate: thrown }, "Entry a1 not found"],
      [{ branch: () => [] }, "the remembered entry is no longer on the branch"],
      [{ branch: () => [] }, "the prompt has no root entry", []],
      [{ branch: () => compacted }, "a compaction came in between", []],
      [{ branch: () => [note] }, "the remembered entry has no child to move through", [note]],
    ];
    for (const [change, reason, entries = [entry]] of changes) {
      const log: string[] = [];
      const lines: string[] = [];
      const resident = treeSession(entries, true, log);
      Object.assign(resident.sessionTree as object, change);
      const admission = createTurnAdmission({
        log: (line) => lines.push(line),
        providers: fakeProviders([resident, treeSession([], false, log)]),
      });
      admission.bind(resident);
      try {
        const turn = admission.admitTurn(CHANNEL, "do the thing");
        await expect(turn).rejects.toBeInstanceOf(ProviderRefusedError);
        expect(log).toEqual(["prompt"]);
        expect(lines.at(-1)).toBe(
          `[bob] turn not sent: could not move the refused prompt back: ${reason}`,
        );
      } finally {
        admission.close();
        await admission.drain();
      }
    }
  }, 20_000);

  it("a probe's prompt runs between the start and the end of the session's probe, or not at all", async () => {
    for (const [refused, probed, rowMs, expected] of [
      [false, true, 5_000, ["probe 5000", "prompt", "restored"]],
      [true, true, 5_000, ["probe 5000", "prompt", "restored"]],
      [false, true, undefined, ["probe 120000", "prompt", "restored"]],
      [false, false, 5_000, []],
    ] as const) {
      const log: string[] = [];
      const resident = treeSession([], refused, log);
      const beginProbe = (ms: number) => {
        log.push(`probe ${ms}`);
        return () => log.push("restored");
      };
      if (probed) Object.assign(resident, { beginProbe });
      let calls = 0;
      const admission = createTurnAdmission({
        log: () => {},
        providers: {
          ...fakeProviders([resident]),
          choose: () => (calls++ === 0 ? { index: 0, probe: true } : undefined),
          probeTimeoutMs: () => rowMs,
        },
      });
      admission.bind(resident);
      try {
        const turn = admission.admitTurn(CHANNEL, "do the thing");
        if (refused || !probed) await expect(turn).rejects.toBeInstanceOf(ProviderRefusedError);
        else expect(await turn).toHaveLength(1);
        expect(log).toEqual([...expected]);
      } finally {
        admission.close();
        await admission.drain();
      }
    }
  }, 20_000);
});

describe("an ending that is no refusal (#579 slice 4)", () => {
  const ended = (stopReason: string, extra: object = {}) => ({
    role: "assistant",
    stopReason,
    content: [],
    ...extra,
  });
  const overflow = ended("error");
  markProviderRefusal(overflow, { class: "other", provider: "a", model: "m", overflow: true });
  const exhausted = { provider: "a", model: "m", retries: 3 };
  // The last value: whether such an end of a probe gives its provider a new next try.
  const cases: Array<[string, unknown, string | undefined, boolean]> = [
    ["an overflow", overflow, undefined, true],
    ["an abort", ended("aborted"), undefined, false],
    [
      "an exhausted empty response",
      ended("error", { [EMPTY_RESPONSE_EXHAUSTED]: exhausted }),
      "EmptyResponseExhaustedError",
      true,
    ],
    ["no assistant message", { role: "user", content: [] }, undefined, true],
    ["a stopped loop", undefined, "ToolLoopError", false],
  ];
  for (const [name, message, error, later] of cases) {
    it(`${name} does not switch; as the end of a probe it ${later ? "delays" : "does not delay"} the next one`, async () => {
      let listener: ((event: unknown) => void) | undefined;
      const resident = {
        ...treeSession([], false, []),
        subscribe(next: (event: unknown) => void) {
          listener = next;
          return () => {};
        },
        async prompt() {
          if (message !== undefined) listener?.({ type: "agent_end", messages: [message] });
          else
            for (let i = 0; i < 2; i += 1)
              listener?.({ type: "tool_execution_start", toolName: "read", args: { path: "x" } });
        },
        abort: async () => {},
        beginProbe: () => () => {},
      } as unknown as RunSession;
      const second: string[] = [];
      let probe = false;
      const probesEnded: number[] = [];
      const admission = createTurnAdmission({
        log: () => {},
        toolLoopLimit: 2,
        providers: {
          ...fakeProviders([resident, treeSession([], false, second)]),
          choose: (tried?: ReadonlySet<number>) =>
            tried?.has(1)
              ? undefined
              : tried === undefined
                ? { index: 0, probe }
                : { index: 1, probe: false },
          probeEnded: (index) => probesEnded.push(index),
        },
      });
      admission.bind(resident);
      try {
        for (probe of [false, true]) {
          const result = await admission
            .admitTurn(CHANNEL, "do the thing")
            .catch((reason: unknown) => (reason as Error).name);
          if (error === undefined) expect(result).toEqual([message]);
          else expect(result).toBe(error);
          expect(second).toEqual([]);
          expect(probesEnded).toEqual(probe && later ? [0] : []);
        }
      } finally {
        admission.close();
        await admission.drain();
      }
    }, 20_000);
  }
});

describe("shutdown during a switch (#579 slice 4)", () => {
  for (const wait of ["ends", "fails"] as const) {
    it(`a fallback's session is disposed after the wait for its running prompt ${wait}`, async () => {
      const log: string[] = [];
      const kept = [treeSession([], true, []), treeSession([], false, [])];
      const fallback = kept[1] as RunSession;
      fallback.dispose = () => {
        log.push("disposed");
      };
      writeAgent("http://127.0.0.1:9/v1", "http://127.0.0.1:9/v1");
      const registry = registryFor("http://127.0.0.1:9/v1", "http://127.0.0.1:9/v1");
      applyModelScaffold(PRIMARY, root, registry);
      const handle = await startPersistent({
        name: PRIMARY,
        agentsRoot: root,
        registry,
        sessionFactory: async () => kept.shift() as RunSession,
        log: () => {},
      });
      handles.push(handle);
      await handle.admitTurn(CHANNEL, "do the thing");
      fallback.waitForIdle = async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        log.push("idle");
        if (wait === "fails") throw new Error("no idle state");
      };
      await handle.shutdown();
      expect(log).toEqual(["idle", "disposed"]);
    });
  }

  it("a shutdown waits for a fallback's session that the primary's answer is closing", async () => {
    let down = true;
    const primary = treeSession([], () => down, []);
    primary.beginProbe = () => () => {};
    const fallback = treeSession([], false, []);
    const kept = [primary, fallback];
    let disposed = false;
    fallback.dispose = () => {
      disposed = true;
    };
    writeAgent("http://127.0.0.1:9/v1", "http://127.0.0.1:9/v1");
    const registry = registryFor("http://127.0.0.1:9/v1", "http://127.0.0.1:9/v1");
    applyModelScaffold(PRIMARY, root, registry);
    const handle = await startPersistent({
      name: PRIMARY,
      agentsRoot: root,
      registry,
      sessionFactory: async () => kept.shift() as RunSession,
      log: () => {},
      providerNow: () => new Date(nowMs),
    });
    handles.push(handle);
    await handle.admitTurn(CHANNEL, "do the thing");
    fallback.waitForIdle = () => new Promise((resolve) => setTimeout(resolve, 20));
    down = false;
    nowMs += 24 * 60 * 60 * 1000 + 60_000;
    await handle.admitTurn(CHANNEL, "the primary is back");
    expect(disposed).toBe(false);
    await handle.shutdown();
    expect(disposed).toBe(true);
  });

  it("a shutdown during an attempt starts no further attempt and ends the queue", async () => {
    const primary = { current: (): Mode => "silent" };
    const second = { current: (): Mode => "ok" };
    const { handle, secondSeen, logs } = await start(primary, second);
    const turn = handle.admitTurn(CHANNEL, "do the thing").catch((reason: unknown) => reason);
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    await handle.shutdown();
    const err = await turn;
    expect(err).toBeInstanceOf(ProviderRefusedError);
    // The timeout ended the attempt; the closed admission allowed no second one.
    expect(secondSeen).toHaveLength(0);
    expect(logs.filter((m) => m.startsWith("[bob] turn runs on"))).toEqual([]);
  }, 20_000);
});

// bob#579 slice 4 fixes: a voice turn never switches and is observed once; a
// stop during a session build or the move back sends no prompt. Fake sessions,
// the real admission.
const VOICE_ORIGIN = {
  kind: "voice" as const,
  speakerVerified: false,
  utteranceId: "u1",
  correlationId: "c1",
};

function residentStub(): RunSession & { prompts: number } {
  const session = {
    prompts: 0,
    subscribe() {
      return () => {};
    },
    async prompt() {
      session.prompts += 1;
    },
    dispose() {},
  };
  return session;
}

function scriptedVoice(script: {
  toolStarts?: number;
  answer?: string;
  refusal?: ProviderRefusalClass;
}): RunSession & { prompts: number; subscriptions: number; unsubscribes: number } {
  let listener: ((event: unknown) => void) | undefined;
  const session = {
    prompts: 0,
    subscriptions: 0,
    unsubscribes: 0,
    subscribe(next: (event: unknown) => void) {
      session.subscriptions += 1;
      listener = next;
      return () => {
        session.unsubscribes += 1;
      };
    },
    async prompt() {
      session.prompts += 1;
      for (let i = 0; i < (script.toolStarts ?? 0); i += 1) {
        listener?.({ type: "tool_execution_start", toolName: "reachy_say", args: { text: "hi" } });
      }
      if (script.refusal !== undefined) {
        const message = { role: "assistant", stopReason: "error", content: [] };
        markProviderRefusal(message, {
          class: script.refusal,
          provider: "agent-a",
          model: "model-a",
        });
        listener?.({ type: "message_end", message });
        listener?.({ type: "agent_end", messages: [message] });
        return;
      }
      listener?.({
        type: "agent_end",
        messages: [{ role: "assistant", content: [{ type: "text", text: script.answer ?? "ok" }] }],
      });
    },
    dispose() {},
  };
  return session;
}

describe("a voice turn (#579 slice 4)", () => {
  it("is observed once: three tool starts under a limit of four do not break the loop", async () => {
    const voice = scriptedVoice({ toolStarts: 3 });
    const admission = createTurnAdmission({
      log: () => {},
      toolLoopLimit: 4,
      voiceSession: async () => voice,
    });
    admission.bind(residentStub());
    try {
      const result = await admission.admitTurn(VOICE_ORIGIN, "hi").catch((err: unknown) => err);
      expect(Array.isArray(result)).toBe(true);
    } finally {
      admission.close();
      await admission.drain();
    }
    expect(voice.subscriptions).toBe(1);
    expect(voice.unsubscribes).toBe(1);
  }, 20_000);

  it("asks no provider service, and its answer is not reported as a listed provider's", async () => {
    const voice = scriptedVoice({ answer: "done" });
    const calls = { choose: 0, answered: [] as number[], refused: [] as number[], sessions: 0 };
    const fallback = residentStub();
    const admission = createTurnAdmission({
      log: () => {},
      voiceSession: async () => voice,
      providers: {
        choose: () => {
          calls.choose += 1;
          return { index: 1, probe: false };
        },
        earliestTry: () => undefined,
        turnRefused: (index) => calls.refused.push(index),
        probeEnded: () => {},
        turnAnswered: (index) => calls.answered.push(index),
        session: async () => {
          calls.sessions += 1;
          return fallback;
        },
        names: ["agent-a/model-a", "agent-b/model-b"],
      },
    });
    admission.bind(residentStub());
    try {
      const messages = await admission.admitTurn(VOICE_ORIGIN, "hi");
      expect(messages).toHaveLength(1);
    } finally {
      admission.close();
      await admission.drain();
    }
    expect(calls).toEqual({ choose: 0, answered: [], refused: [], sessions: 0 });
  }, 20_000);

  it("does not report a refusal as a listed provider's, keeps its tool names off the reply, and starts nothing else", async () => {
    const voice = scriptedVoice({ toolStarts: 1, refusal: "limit" });
    const calls = { choose: 0, answered: 0, refused: [] as number[], sessions: 0 };
    const fallback = residentStub();
    const admission = createTurnAdmission({
      log: () => {},
      voiceSession: async () => voice,
      providers: {
        choose: () => {
          calls.choose += 1;
          return { index: 1, probe: false };
        },
        earliestTry: () => undefined,
        turnRefused: (index) => calls.refused.push(index),
        probeEnded: () => {},
        turnAnswered: () => {
          calls.answered += 1;
        },
        session: async () => {
          calls.sessions += 1;
          return fallback;
        },
        names: ["agent-a/model-a", "agent-b/model-b"],
      },
    });
    admission.bind(residentStub());
    try {
      const err = (await admission
        .admitTurn(VOICE_ORIGIN, "hi")
        .catch((reason: unknown) => reason)) as ProviderRefusedError;
      expect(err).toBeInstanceOf(ProviderRefusedError);
      expect(err.class).toBe("limit");
      expect(err.toolsStarted).toBeUndefined();
      expect(providerRefusalReply(err)).not.toContain("Before that");
    } finally {
      admission.close();
      await admission.drain();
    }
    expect(calls).toEqual({ choose: 0, answered: 0, refused: [], sessions: 0 });
    expect(fallback.prompts).toBe(0);
  }, 20_000);
});

describe("a stop during the switch (#579 slice 4)", () => {
  function switchService(session: (index: number) => Promise<RunSession>) {
    return {
      choose: (tried?: ReadonlySet<number>) =>
        tried?.has(1) ? undefined : { index: tried === undefined ? 0 : 1, probe: false },
      earliestTry: () => undefined,
      turnRefused: () => {},
      probeEnded: () => {},
      turnAnswered: () => {},
      session,
      names: ["agent-a/model-a", "agent-b/model-b"],
    };
  }

  it.each(["during a session build", "between a session build and the prompt"])(
    "%s, after a refusal: no prompt, and the refusal is the reason",
    async (when) => {
      const resident = treeSession(
        [{ id: "u1", type: "message", message: { role: "user" } }],
        true,
        [],
      );
      const fallback = residentStub();
      const tree = {
        leafId: () => null,
        branch: () => [],
        async navigate() {
          return { cancelled: false };
        },
      };
      // The turn reads the tree when the build has ended and before it sends the prompt.
      Object.defineProperty(fallback, "sessionTree", {
        get: () => {
          admission.close();
          return tree;
        },
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const built: string[] = [];
      const admission = createTurnAdmission({
        log: () => {},
        providers: switchService(async () => {
          built.push("build");
          await gate;
          return fallback;
        }),
      });
      admission.bind(resident);
      try {
        const turn = admission
          .admitTurn(CHANNEL, "do the thing")
          .catch((reason: unknown) => reason);
        // Let the refused primary settle and the build start.
        for (let i = 0; i < 50 && built.length === 0; i += 1)
          await new Promise((r) => setTimeout(r, 2));
        expect(built).toEqual(["build"]);
        if (when === "during a session build") admission.close();
        release();
        const err = await turn;
        expect(err).toBeInstanceOf(ProviderRefusedError);
        const { class: cls, provider, model } = err as ProviderRefusedError;
        expect([cls, provider, model]).toEqual(["limit", "agent-a", "model-a"]);
      } finally {
        admission.close();
        await admission.drain();
      }
      expect(fallback.prompts).toBe(0);
    },
    20_000,
  );

  it.each([
    "while the first session is built",
    "as the first session's build fails",
    "between that build and the prompt",
  ])(
    "%s, before any refusal: the turn ends as closed, not as a refusal",
    async (when) => {
      const own = residentStub(); // It keeps no session tree, which would end the turn as not sent.
      if (when === "between that build and the prompt")
        Object.defineProperty(own, "sessionTree", {
          get: () => {
            admission.close();
            return { leafId: () => null, branch: () => [], navigate: async () => ({}) };
          },
        });
      const admission = createTurnAdmission({
        log: () => {},
        providers: switchService(async () => residentStub()),
        ownSession: async () => {
          if (when !== "between that build and the prompt") admission.close();
          if (when === "as the first session's build fails") throw new Error("no");
          return { session: own, close: () => {} };
        },
      });
      admission.bind(residentStub());
      await expect(admission.admitTurn(CHANNEL, "do the thing")).rejects.toThrow(
        "turn admission is closed",
      );
      await admission.drain();
      expect(own.prompts).toBe(0);
    },
    20_000,
  );

  it("during the move back: the next provider gets no prompt", async () => {
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let navigated: string | undefined;
    const resident = treeSession(
      [{ id: "u1", type: "message", message: { role: "user" } }],
      true,
      log,
    );
    const tree = resident.sessionTree as NonNullable<RunSession["sessionTree"]>;
    resident.sessionTree = {
      leafId: () => tree.leafId(),
      branch: () => tree.branch(),
      async navigate(targetId: string) {
        navigated = targetId;
        await gate;
        return tree.navigate(targetId);
      },
    };
    const fallback = residentStub();
    const admission = createTurnAdmission({
      log: (m) => log.push(m),
      providers: switchService(async () => fallback),
    });
    admission.bind(resident);
    try {
      const turn = admission.admitTurn(CHANNEL, "do the thing").catch((reason: unknown) => reason);
      for (let i = 0; i < 100 && navigated === undefined; i += 1)
        await new Promise((r) => setTimeout(r, 2));
      expect(navigated).toBeDefined();
      admission.close();
      release();
      const err = await turn;
      expect(err).toBeInstanceOf(ProviderRefusedError);
    } finally {
      admission.close();
      await admission.drain();
    }
    expect(fallback.prompts).toBe(0);
    expect(log.filter((m) => m.startsWith("[bob] turn runs on"))).toEqual([]);
  }, 20_000);
});

function refusingSession(): RunSession & { prompts: number } {
  let listener: ((event: unknown) => void) | undefined;
  const session = {
    prompts: 0,
    subscribe(next: (event: unknown) => void) {
      listener = next;
      return () => {};
    },
    async prompt() {
      session.prompts += 1;
      const message = { role: "assistant", stopReason: "error", content: [] };
      markProviderRefusal(message, { class: "limit", provider: "agent-a", model: "model-a" });
      listener?.({ type: "message_end", message });
      listener?.({ type: "agent_end", messages: [message] });
    },
    dispose() {},
  };
  return session;
}

describe("one turn over two sessions (#579 slice 4)", () => {
  // Not again after it was tried: a loop that gets no session from it then ends.
  const onlyFallback = (tried?: ReadonlySet<number>) =>
    tried?.has(1) ? undefined : { index: 1, probe: false };
  const admit = async (
    providers: Partial<ReturnType<typeof fakeProviders>>,
    resident: RunSession,
    logs: string[] = [],
  ) => {
    const admission = createTurnAdmission({
      log: (m) => logs.push(m),
      providers: { ...fakeProviders([resident]), ...providers },
    });
    admission.bind(resident);
    const turn = () =>
      admission.admitTurn(CHANNEL, "do the thing").catch((reason: unknown) => reason);
    return { admission, turn };
  };

  it("logs each refusal and the change between them", async () => {
    const logs: string[] = [];
    const sessions = [treeSession([], true, []), treeSession([], true, [])];
    const { turn } = await admit(fakeProviders(sessions), sessions[0] as RunSession, logs);
    expect(await turn()).toBeInstanceOf(ProviderRefusedError);
    // Both fake sessions end with the same marked message.
    const failed = "[bob] turn failed: agent-a/model-a limit";
    expect(logs).toHaveLength(3);
    expect(logs[0]).toBe(failed);
    expect(logs[1]).toBe("[bob] turn runs on agent-b/model-b (agent-a/model-a refused: limit)");
    expect(logs[2]).toBe(failed);
  });

  it("moves the refused prompt back when its session is idle", async () => {
    const log: string[] = [];
    const kept = treeSession([], true, log);
    const tree = kept.sessionTree as NonNullable<RunSession["sessionTree"]>;
    const navigate = tree.navigate.bind(tree);
    kept.waitForIdle = async () => {
      log.push("idle");
    };
    tree.navigate = (target) => {
      log.push(`move ${target}`);
      return navigate(target);
    };
    const { turn } = await admit(fakeProviders([kept, treeSession([], false, log)]), kept);
    expect(await turn()).toHaveLength(1);
    expect(log).toEqual(["idle", "prompt", "idle", "move u-refused", "prompt"]);
    expect(tree.leafId()).toBeNull();
  });

  it("returns no message of the refused attempt when the second one ends without any", async () => {
    const mute = { ...treeSession([], false, []), prompt: async () => {} } as RunSession;
    const sessions = [treeSession([], true, []), mute];
    const { turn } = await admit(fakeProviders(sessions), sessions[0] as RunSession);
    expect(await turn()).toEqual([]);
  });

  it("observes a fallback's session once for all its turns, until it is released", async () => {
    const fallback = treeSession([], false, []);
    const subscribe = fallback.subscribe.bind(fallback);
    let observers = 0;
    fallback.subscribe = (listener) => {
      observers += 1;
      const stop = subscribe(listener);
      return () => {
        observers -= 1;
        stop();
      };
    };
    const { admission, turn } = await admit(
      { choose: onlyFallback, session: async () => fallback },
      treeSession([], false, []),
    );
    for (const _ of [1, 2]) expect(await turn()).toHaveLength(1);
    expect(observers).toBe(1);
    admission.releaseSession(fallback);
    expect(observers).toBe(0);
    expect(await turn()).toHaveLength(1);
    expect(observers).toBe(1);
  });

  for (const stop of [false, true]) {
    it(`waits for a fallback's session that is still busy${stop ? "; a stop meanwhile sends it nothing" : ""}`, async () => {
      const log: string[] = [];
      const fallback = treeSession([], false, log);
      const { admission, turn } = await admit(
        { choose: onlyFallback, session: async () => fallback },
        treeSession([], false, []),
      );
      fallback.waitForIdle = async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        log.push("idle");
        if (stop) admission.close();
      };
      const result = await turn();
      expect(log).toEqual(stop ? ["idle"] : ["idle", "prompt"]);
      if (stop) expect((result as Error).message).toBe("bob: turn admission is closed");
    });
  }

  it("a fallback chosen first whose session cannot be built as the agent stops: the turn ends as closed, and the fallback is not marked", async () => {
    const refused: number[] = [];
    let close = (): void => {};
    const { admission, turn } = await admit(
      {
        choose: onlyFallback,
        session: async () => {
          close();
          throw new Error("no");
        },
        turnRefused: (index: number) => void refused.push(index),
      },
      treeSession([], false, []),
    );
    close = () => admission.close();
    expect(((await turn()) as Error).message).toBe("bob: turn admission is closed");
    expect(refused).toEqual([]);
  });

  for (const last of [false, true]) {
    it(`a fallback whose stopped prompt does not end within 30 s counts as down${last ? "; the turn fails and the next one runs" : ", and the next one takes the turn"}`, async () => {
      const log: string[] = [];
      const logs: string[] = [];
      const downs: Array<[number, string]> = [];
      const primary = treeSession([], false, log);
      const stuck = { ...treeSession([], false, []), prompt: async () => log.push("stuck") };
      stuck.waitForIdle = () => new Promise(() => {});
      let first = true;
      const { turn } = await admit(
        {
          choose: (tried?: ReadonlySet<number>) => {
            if (tried === undefined && !first) return { index: 0, probe: false };
            first = false;
            if (tried === undefined) return { index: 1, probe: false };
            return last || tried.has(2) ? undefined : { index: 2, probe: false };
          },
          session: async (index: number) =>
            (index === 1 ? stuck : treeSession([], false, log)) as RunSession,
          turnRefused: (index: number, err: ProviderRefusedError) => {
            downs.push([index, err.class]);
          },
          names: ["agent-a/model-a", "agent-b/model-b", "agent-c/model-c"],
        },
        primary,
        logs,
      );
      const real = globalThis.setTimeout;
      const waits: Array<number | undefined> = [];
      const clock = spyOn(globalThis, "setTimeout").mockImplementation(((
        run: () => void,
        ms?: number,
      ) => {
        waits.push(ms);
        return real(run, ms === 30_000 ? 0 : ms);
      }) as typeof setTimeout);
      try {
        const result = await turn();
        expect(waits).toContain(30_000);
        expect(downs).toEqual([[1, "down"]]);
        expect(logs[0]).toBe(
          "[bob] the session for provider agent-b/model-b still runs a stopped prompt after 30000ms",
        );
        if (last) expect((result as ProviderRefusedError).class).toBe("down");
        else expect(result).toHaveLength(1);
        expect(log).toEqual(last ? [] : ["prompt"]);
        expect(await turn()).toHaveLength(1);
        expect(log).toEqual(last ? ["prompt"] : ["prompt", "prompt"]);
      } finally {
        clock.mockRestore();
      }
    });
  }

  for (const last of [false, true]) {
    it(`a fallback whose session cannot be built counts as down${last ? "; with no provider left the turn fails with the refusal before it" : ", and the next one takes the turn"}`, async () => {
      const log: string[] = [];
      const logs: string[] = [];
      const refused: Array<[number, string, string, string]> = [];
      const third = treeSession([], false, log);
      const { turn } = await admit(
        {
          choose: (tried?: ReadonlySet<number>) => {
            const index = [0, 1, ...(last ? [] : [2])].find((i) => !tried?.has(i));
            return index === undefined ? undefined : { index, probe: index === 1 };
          },
          session: async (index: number) =>
            index === 2 ? third : Promise.reject(new Error("the address is http://user:pw@host")),
          turnRefused: (index: number, err: ProviderRefusedError) => {
            refused.push([index, err.class, err.provider, err.model]);
          },
          names: ["agent-a/model-a", "agent-b/family/m", "agent-c/model-c"],
        },
        treeSession([], true, log),
        logs,
      );
      const result = await turn();
      expect(refused.map(([index, cls]) => [index, cls])).toEqual([
        [0, "limit"],
        [1, "down"],
      ]);
      expect(refused[1]?.slice(2)).toEqual(["agent-b", "family/m"]);
      expect(logs).toContain("[bob] the session for provider agent-b/family/m could not be built");
      expect(logs.join("\n")).not.toContain("user:pw");
      if (last) {
        expect((result as ProviderRefusedError).class).toBe("limit");
        expect(log).toEqual(["prompt"]);
      } else {
        expect(result).toHaveLength(1);
        expect(logs.at(-1)).toBe(
          "[bob] turn runs on agent-c/model-c (agent-b/family/m refused: down)",
        );
      }
    });
  }

  it("logs the first line of bob's own reason why a fallback's session cannot be built", async () => {
    const logs: string[] = [];
    const reasons = [
      new Error("bob: X is not set. Remedy: export X.\nmore"),
      new Error("no: bob: http://user:pw@host"),
      "bob: not an Error",
    ];
    const { turn } = await admit(
      {
        choose: (tried?: ReadonlySet<number>) =>
          tried?.has(3) ? undefined : { index: (tried?.size ?? 0) + 1, probe: false },
        session: async (index: number) => Promise.reject(reasons[index - 1]),
        names: ["agent-a/model-a", "agent-b/model-b", "agent-c/model-c", "agent-d/model-d"],
      },
      treeSession([], false, []),
      logs,
    );
    await turn();
    expect(logs.filter((line) => line.includes("could not be built"))).toEqual([
      "[bob] the session for provider agent-b/model-b could not be built: X is not set. Remedy: export X.",
      "[bob] the session for provider agent-c/model-c could not be built",
      "[bob] the session for provider agent-d/model-d could not be built",
    ]);
  });

  it("fails with the fallback's own outage when no provider before it refused in this turn, and logs it", async () => {
    const logs: string[] = [];
    const { turn } = await admit(
      {
        choose: (tried?: ReadonlySet<number>) =>
          tried === undefined ? { index: 1, probe: false } : undefined,
        session: async () => Promise.reject(new Error("no session")),
        names: ["agent-a/model-a", "agent-b/family/m"],
      },
      treeSession([], false, []),
      logs,
    );
    const { class: cls, provider, model } = (await turn()) as ProviderRefusedError;
    expect([cls, provider, model]).toEqual(["down", "agent-b", "family/m"]);
    // The cron scheduler logs nothing for such an error: this line says that the turn failed.
    expect(logs.at(-1)).toBe("[bob] turn failed: agent-b/family/m down");
  });

  it("ends after one attempt per provider when the choice names a provider again", async () => {
    for (const built of [false, true]) {
      const logs: string[] = [];
      const sent: string[] = [];
      let choices = 0;
      const { turn } = await admit(
        {
          choose: () => {
            choices += 1;
            if (choices > 10) throw new Error("the loop does not end");
            return { index: choices === 1 ? 0 : 1, probe: false };
          },
          session: async () => {
            if (!built) throw new Error("no session");
            return treeSession([], true, sent);
          },
          names: ["agent-a/model-a", "agent-b/model-b", "agent-c/model-c"],
        },
        treeSession([], true, sent),
        logs,
      );
      // The error is the last refusal a provider gave in this turn.
      expect(((await turn()) as ProviderRefusedError).class).toBe("limit");
      expect(sent).toEqual(built ? ["prompt", "prompt", "prompt"] : ["prompt"]);
      expect(logs).toContain("[bob] turn not sent: as many attempts as providers in this turn");
      expect(choices).toBe(4);
    }
  });

  it("ends with an outage when the choice names a provider again whose session cannot be built, and none refused before", async () => {
    const logs: string[] = [];
    let choices = 0;
    const { turn } = await admit(
      {
        choose: () => {
          choices += 1;
          if (choices > 10) throw new Error("the loop does not end");
          return { index: 1, probe: false };
        },
        session: async () => Promise.reject(new Error("no session")),
        names: ["agent-a/model-a", "agent-b/model-b"],
      },
      treeSession([], false, []),
      logs,
    );
    const { class: cls, provider, model } = (await turn()) as ProviderRefusedError;
    expect([cls, provider, model]).toEqual(["down", "agent-b", "model-b"]);
    expect(logs).toContain("[bob] turn not sent: as many attempts as providers in this turn");
  });

  it("a stop while a fallback's session fails to build asks no other provider and keeps the refusal before it", async () => {
    const log: string[] = [];
    const refused: number[] = [];
    const sent = await admit(
      {
        choose: (tried?: ReadonlySet<number>) =>
          tried?.has(2) ? undefined : { index: tried?.size ?? 0, probe: false },
        session: async (index: number) => {
          if (index === 2) return treeSession([], false, log);
          sent.admission.close();
          throw new Error("no session");
        },
        turnRefused: (index: number) => void refused.push(index),
        names: ["agent-a/model-a", "agent-b/model-b", "agent-c/model-c"],
      },
      treeSession([], true, log),
    );
    const { class: cls, provider, model } = (await sent.turn()) as ProviderRefusedError;
    expect([cls, provider, model]).toEqual(["limit", "agent-a", "model-a"]);
    expect(log).toEqual(["prompt"]);
    expect(refused).toEqual([0]);
  });

  it("names the fallback a turn could not be sent to while the primary is not due", async () => {
    const log: string[] = [];
    const { sessionTree: _tree, ...treeless } = treeSession([], false, log);
    for (const [session, probe, said] of [
      [treeless, false, "the session for agent-b/family/m keeps no session tree"],
      [treeSession([], false, log), true, "the session for agent-b/family/m cannot be probed"],
    ] as Array<[RunSession, boolean, string]>) {
      const logs: string[] = [];
      const { turn } = await admit(
        {
          choose: (tried?: ReadonlySet<number>) =>
            tried?.has(1) ? undefined : { index: 1, probe },
          session: async () => session,
          names: ["agent-a/model-a", "agent-b/family/m"],
        },
        treeSession([], false, log),
        logs,
      );
      const { class: cls, provider, model } = (await turn()) as ProviderRefusedError;
      expect([cls, provider, model]).toEqual(["other", "agent-b", "family/m"]);
      expect(logs).toEqual([`[bob] turn not sent: ${said}`]);
    }
    expect(log).toEqual([]);
  });
});

describe("the refusal's order and the replied set (#579 slice 4)", () => {
  it("writes the log line before it calls the episode callback", async () => {
    const logs: string[] = [];
    let loggedBeforeCallback: boolean | undefined;
    const admission = createTurnAdmission({
      log: (m) => logs.push(m),
      onProviderRefused: () => {
        loggedBeforeCallback = logs.some((m) => m.startsWith("[bob] turn failed:"));
      },
    });
    admission.bind(refusingSession());
    try {
      await admission.admitTurn(CHANNEL, "go").catch((reason: unknown) => reason);
    } finally {
      admission.close();
      await admission.drain();
    }
    expect(loggedBeforeCallback).toBe(true);
  }, 20_000);

  it("holds a replied token weakly: the admission does not keep it alive", async () => {
    const admission = createTurnAdmission({ log: () => {} });
    admission.bind(residentStub());
    const reference = (() => {
      const token = {};
      admission.markReplied(token as never);
      expect(admission.hasReplied(token as never)).toBe(true);
      return new WeakRef(token);
    })();
    try {
      admission.close();
      await admission.drain();
    } finally {
      admission.close();
    }
    for (let i = 0; i < 5 && reference.deref() !== undefined; i += 1) {
      Bun.gc(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(reference.deref()).toBeUndefined();
  }, 20_000);
});
