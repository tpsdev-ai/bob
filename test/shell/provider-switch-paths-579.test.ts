// bob#579 slice 4 — the switch through the real runtime, on the paths
// provider-switch-579.test.ts leaves out: a silent server behind each pi API that
// the start accepts, three providers, pi's own session tree, and what is closed when.
// Two tests call the evidence wrapper alone, with a stand-in for pi's stream function.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { applyModelScaffold } from "../../src/shell/models.js";
import {
  defaultPersistentFactory,
  type PersistentHandle,
  type RunPersistentOptions,
  startPersistent,
} from "../../src/shell/persistent.js";
import {
  PROBE_IDLE_TIMEOUT,
  withProviderRefusalEvidence,
} from "../../src/shell/provider-evidence.js";
import {
  type ProviderRefusedError,
  providerRefusalReply,
} from "../../src/shell/provider-refusal.js";
import { loadProviderRegistry, type ProviderRegistry } from "../../src/shell/provider-registry.js";
import type { RunSession, RunSessionConfig } from "../../src/shell/run.js";
import { auditTrail } from "../../src/shell/trail/audit.js";

const DAY = 24 * 60 * 60 * 1000;
const NAMES = ["agent-a", "agent-b", "agent-c"];

type Reply =
  | "ok"
  | "tool"
  | "never"
  | "afterHeaders"
  | "empty"
  | { lateMs: number }
  | { status: number; resetsInDays?: number; stalls?: boolean; message?: string };

const chunk = (delta: unknown, finish: string | null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const CALL = { name: "read", arguments: '{"path":"soul.md"}' };
const TOOL = `${chunk({ role: "assistant", tool_calls: [{ index: 0, id: "t", type: "function", function: CALL }] }, null)}${chunk({}, "tool_calls")}data: [DONE]\n\n`;
const ANSWER = `${chunk({ role: "assistant", content: "the answer" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;

interface Provider {
  base: string;
  posts: number;
  // The last request's body.
  body: string;
  upgrades: number;
  reply: () => Reply;
}

const servers: Server[] = [];
const handles: PersistentHandle[] = [];
let root: string;
let nowMs: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-switch-paths-579-"));
  nowMs = Date.now();
});
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.shutdown();
  while (servers.length > 0) {
    const server = servers.pop();
    server?.closeAllConnections();
    server?.close();
  }
  rmSync(root, { recursive: true, force: true });
});

async function provider(reply: () => Reply): Promise<Provider> {
  const own: Provider = { base: "", posts: 0, body: "", upgrades: 0, reply };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (part) => {
      body += part;
    });
    req.on("end", () => {
      own.posts += 1;
      own.body = body;
      const next = own.reply();
      if (next === "never") return;
      if (typeof next === "object" && "lateMs" in next) {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(ANSWER);
        }, next.lateMs);
        return;
      }
      if (typeof next === "object") {
        const resets_at = Math.floor((Date.now() + (next.resetsInDays ?? 0) * DAY) / 1000);
        res.writeHead(next.status, { "content-type": "application/json" });
        if (next.stalls) {
          res.write("{");
          return;
        }
        const { message } = next;
        res.end(
          JSON.stringify({ error: next.resetsInDays === undefined ? { message } : { resets_at } }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (next === "afterHeaders") {
        res.write(": open\n\n");
        return;
      }
      if (next === "tool") res.end(TOOL);
      else res.end(next === "empty" ? `${chunk({}, "stop")}data: [DONE]\n\n` : ANSWER);
    });
  });
  // A WebSocket is accepted at the TCP level and never answered.
  server.on("upgrade", () => {
    own.upgrades += 1;
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  own.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return own;
}

interface Start {
  primary?: { name: string; model: string; models: unknown };
  // The rows' request policy: its retries, or no policy at all.
  maxRetries?: number | "no policy";
  // A provider whose next try has come (a turn on it is a probe), and one not due yet.
  due?: string;
  waiting?: string;
  factory?: (registry: ProviderRegistry) => RunPersistentOptions["sessionFactory"];
  logs?: string[];
}

/** The agent: `list[0]` is its primary, the others are its fallbacks, keyless rows by default. */
async function start(list: Provider[], opts: Start = {}): Promise<PersistentHandle> {
  const dir = join(root, "agent-a");
  const files = join(dir, ".pi-agent");
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(files, { recursive: true });
  writeFileSync(join(dir, "soul.md"), "You are Testbot.");
  const rows = list.map(
    ({ base }, index) => `  - id: ${NAMES[index]}
    aliases: []
    runtime: ${NAMES[index]}-runtime
    auth: bob/none
    endpoint: ${base}/v1
    api: openai-completions
    override: {}
${opts.maxRetries === "no policy" ? "" : `    request: { idleTimeoutMs: ${index === 0 ? 1_000 : 2_000}, totalTimeoutMs: 0, maxRetries: ${opts.maxRetries ?? 0} }\n`}    budget: { maxOutputTokens: 4096, reasoning: off }
`,
  );
  writeFileSync(join(root, "providers.yaml"), `version: 1\nproviders:\n${rows.join("")}`);
  const entries = list
    .slice(1)
    .map(
      ({ base }, index) =>
        `    - name: ${NAMES[index + 1]}\n      model: m\n      context_window: 65536\n      base_url: ${base}/v1\n`,
    );
  const own = opts.primary;
  writeFileSync(
    join(dir, "bob.yaml"),
    `agent:\n  id: agent-a\n  role: coder\nprovider:\n  name: ${own?.name ?? "agent-a"}\n  model: ${own?.model ?? "m"}\n  context_window: 65536\n${own ? "" : `  base_url: ${list[0]?.base}/v1\n`}  fallbacks:\n${entries.join("")}tools:\n  allow:\n    - read\n`,
  );
  if (own)
    writeFileSync(
      join(files, "models.json"),
      JSON.stringify({ providers: { [own.name]: own.models } }),
    );
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "account-a" } };
  const login = { access: `x.${btoa(JSON.stringify(claims))}.x`, refresh: "fixture" };
  const key = { type: "api_key", key: "sk-fixture" };
  writeFileSync(
    join(files, "auth.json"),
    JSON.stringify({
      openai: key,
      anthropic: key,
      google: key,
      mistral: key,
      custom: key,
      "openai-codex": {
        type: "oauth",
        ...login,
        expires: Date.now() + DAY,
        accountId: "account-a",
      },
    }),
    { mode: 0o600 },
  );
  const row = (pair: string, minutes: number) => {
    const at = new Date(nowMs + minutes * 60_000).toISOString();
    const [name, model] = pair.split("/");
    return { provider: name, model, class: "limit", since: at, nextTry: at, tries: 1 };
  };
  const refusals = [
    ...(opts.waiting ? [row(opts.waiting, 60)] : []),
    ...(opts.due ? [row(opts.due, -1)] : []),
  ];
  if (refusals.length > 0)
    writeFileSync(join(dir, "provider-refusal.json"), JSON.stringify({ version: 2, refusals }));
  const registry = loadProviderRegistry({ path: join(root, "providers.yaml") });
  applyModelScaffold("agent-a", root, registry);
  const sessionFactory = opts.factory?.(registry);
  const handle = await startPersistent({
    name: "agent-a",
    agentsRoot: root,
    registry,
    log: (line) => opts.logs?.push(line),
    providerNow: () => new Date(nowMs),
    providerProbeMs: 500,
    ...(sessionFactory ? { sessionFactory } : {}),
  });
  handles.push(handle);
  return handle;
}

const ask = (handle: PersistentHandle, text = "do the thing") =>
  handle.admitTurn({ kind: "discord", channelId: "100" }, text);
const refused = (handle: PersistentHandle) =>
  ask(handle).then(
    () => undefined,
    (reason: unknown) => reason as ProviderRefusedError,
  );
// The sessions a start built, with the config that each one was built from.
type Built = Array<{ config: RunSessionConfig; session: RunSession }>;
const recording = (built: Built) => (registry: ProviderRegistry) => {
  const real = defaultPersistentFactory(registry);
  return async (config: RunSessionConfig) => {
    const session = await real(config);
    built.push({ config, session });
    return session;
  };
};
// bob#234: the conversation's session on the primary.
const conversationOf = (built: Built) =>
  built.find(({ config }) => config.borrower === "primary")?.session as RunSession;
const recorded = () =>
  JSON.parse(readFileSync(join(root, "agent-a", "provider-refusal.json"), "utf8")).refusals;

describe("a probe (#579 slice 4)", () => {
  const model = {
    id: "gpt-x",
    name: "fixture",
    api: "openai-completions",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 65_536,
    maxTokens: 4_096,
  };
  const other = (api: string, id: string) => (base: string) => ({
    baseUrl: base,
    api,
    models: [{ ...model, id, name: id, api }],
  });
  const primaries = [
    ["openai-codex", "gpt-5.6-sol", (base: string) => ({ baseUrl: base })],
    ["anthropic", "claude-sonnet-4-6", (base: string) => ({ baseUrl: base })],
    [
      "openai",
      "gpt-x",
      (base: string) => ({ baseUrl: `${base}/v1`, api: model.api, models: [model] }),
    ],
    // The other APIs that provider-fallbacks.ts lists as ones a probe can limit.
    ["google", "gemini-x", other("google-generative-ai", "gemini-x")],
    ["mistral", "mistral-x", other("mistral-conversations", "mistral-x")],
    ["custom", "responses", other("openai-responses", "responses")],
    ["custom", "azure", other("azure-openai-responses", "azure")],
    ["custom", "messages", other("pi-messages", "messages")],
  ] as const;
  for (const [name, id, models] of primaries) {
    for (const [answer, reply] of [
      ["no answer", "never"],
      ["silence after the headers", "afterHeaders"],
      ["a 503", { status: 503 }],
    ] as const) {
      it(`${name}/${id}, ${answer}: one request, the class down, and the fallback answers`, async () => {
        const first = await provider(() => reply);
        const second = await provider(() => "ok");
        const handle = await start([first, second], {
          primary: { name, model: id, models: models(first.base) },
          due: `${name}/${id}`,
        });
        expect(JSON.stringify((await ask(handle)).at(-1))).toContain("the answer");
        expect([first.posts, first.upgrades, second.posts]).toEqual([1, 0, 1]);
        expect(recorded()).toMatchObject([{ provider: name, class: "down", tries: 2 }]);
      }, 10_000);
    }
  }

  it("keeps the class of a refusal whose body never ends", async () => {
    const [name, id, models] = primaries[0];
    for (const [status, cls] of [
      [429, "limit"],
      [402, "payment"],
    ] as const) {
      const list = [await provider(() => ({ status, stalls: true })), await provider(() => "ok")];
      const primary = { name, model: id, models: models(list[0]?.base ?? "") };
      const handle = await start(list, { primary, due: `${name}/${id}` });
      expect(JSON.stringify((await ask(handle)).at(-1))).toContain("the answer");
      expect(list.map((one) => one.posts)).toEqual([1, 1]);
      expect(recorded()).toMatchObject([{ provider: name, class: cls, tries: 2 }]);
      await handle.shutdown();
    }
  }, 10_000);

  it("has the limit and is one request on a provider with an environment key too", async () => {
    const [saved, realFetch] = [process.env.OPENROUTER_API_KEY, globalThis.fetch];
    let base = "";
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      const address = url instanceof Request ? url.url : String(url);
      return realFetch(address.startsWith("https://openrouter.ai/") ? base : url, init);
    }) as typeof globalThis.fetch;
    try {
      for (const [reply, cls] of [
        ["never", "down"],
        ["afterHeaders", "down"],
        [{ status: 503 }, "down"],
        [{ status: 429, stalls: true }, "limit"],
        [{ status: 402, stalls: true }, "payment"],
      ] as const) {
        process.env.OPENROUTER_API_KEY = "sk-or-fixture";
        const list = [await provider(() => reply), await provider(() => "ok")];
        base = list[0]?.base ?? "";
        const primary = { name: "openrouter", model: "model-a", models: undefined };
        const handle = await start(list, { primary, due: "openrouter/model-a" });
        expect(JSON.stringify((await ask(handle)).at(-1))).toContain("the answer");
        expect(list.map((one) => one.posts)).toEqual([1, 1]);
        expect(recorded()).toMatchObject([{ provider: "openrouter", class: cls, tries: 2 }]);
        await handle.shutdown();
        rmSync(join(root, "agent-a"), { recursive: true });
      }
    } finally {
      globalThis.fetch = realFetch;
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = saved;
    }
  }, 10_000);

  it("alone has the limit: any other request may take longer", async () => {
    const list = [await provider(() => ({ lateMs: 800 })), await provider(() => "ok")];
    const [name, id, models] = primaries[2];
    const primary = { name, model: id, models: models(list[0]?.base ?? "") };
    const handle = await start(list, { primary });
    expect(JSON.stringify((await ask(handle)).at(-1))).toContain("the answer");
    expect(list.map((one) => one.posts)).toEqual([1, 0]);
  }, 10_000);

  it("asks again after an empty answer, as any turn does", async () => {
    let calls = 0;
    const list = [
      await provider(() => {
        calls += 1;
        return calls === 1 ? "empty" : "ok";
      }),
      await provider(() => "ok"),
    ];
    const handle = await start(list, { due: "agent-a-runtime/m" });
    expect(JSON.stringify((await ask(handle)).at(-1))).toContain("the answer");
    expect(list.map((one) => one.posts)).toEqual([2, 0]);
  }, 10_000);

  it("that ends without an answer or a refusal gets a new next try: the next turn goes to the fallback", async () => {
    for (const [reply, posts] of [
      [{ status: 400 }, 1],
      ["empty", 4],
    ] as const) {
      nowMs = Date.now();
      let answers = false;
      const list = [await provider(() => (answers ? "ok" : reply)), await provider(() => "ok")];
      const logs: string[] = [];
      const handle = await start(list, { due: "agent-a-runtime/m", logs });
      expect(await ask(handle).catch(() => "failed")).toBe("failed");
      expect(list.map((one) => one.posts)).toEqual([posts, 0]);
      const nextTry = new Date(nowMs + 15 * 60_000).toISOString();
      expect(recorded()).toMatchObject([{ class: "limit", nextTry, tries: 2 }]);
      expect(logs).toContain(
        `[bob] provider agent-a-runtime/m did not answer its probe; next try ${nextTry}`,
      );
      expect(JSON.stringify((await ask(handle)).at(-1))).toContain("the answer");
      expect(list.map((one) => one.posts)).toEqual([posts, 1]);
      // At its next try the primary answers, and has the turns again.
      answers = true;
      nowMs += 15 * 60_000;
      await ask(handle);
      await ask(handle);
      expect(list.map((one) => one.posts)).toEqual([posts + 2, 1]);
      // Outside a probe, such an end changes no next try.
      answers = false;
      expect(await ask(handle).catch(() => "failed")).toBe("failed");
      expect(list.map((one) => one.posts)).toEqual([2 * posts + 2, 1]);
      expect(logs.filter((line) => line.includes("did not answer its probe"))).toHaveLength(1);
      expect(logs.filter((line) => line.includes("callback failed"))).toEqual([]);
      await handle.shutdown();
      rmSync(join(root, "agent-a"), { recursive: true });
    }
  }, 20_000);

  it("that ends in an overflow or an abort keeps the turn's result; only the overflow gets a new next try", async () => {
    const message = "maximum context length is 100 tokens. However, your messages resulted in 200";
    for (const [reply, stopReason, tries, posts] of [
      [{ status: 400, message }, "error", 2, [1, 1]],
      ["never", "aborted", 1, [2, 0]],
    ] as const) {
      let answers = false;
      const list = [await provider(() => (answers ? "ok" : reply)), await provider(() => "ok")];
      const built: Built = [];
      const handle = await start(list, { due: "agent-a-runtime/m", factory: recording(built) });
      const turn = ask(handle);
      while (list[0]?.posts === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      if (reply === "never") await conversationOf(built).abort?.();
      expect((await turn).at(-1)).toMatchObject({ stopReason });
      expect(recorded()).toMatchObject([{ class: "limit", tries }]);
      answers = true;
      expect(JSON.stringify((await ask(handle)).at(-1))).toContain("the answer");
      expect(list.map((one) => one.posts)).toEqual([...posts]);
      await handle.shutdown();
      rmSync(join(root, "agent-a"), { recursive: true });
    }
  }, 10_000);

  it("ends by bob's limit, never by the adapter's own timer, which leaves no evidence; any other request keeps it", async () => {
    // Under Node an equal timer of the adapter fires first; Bun hides that.
    let adapterMs = 0;
    const inner = (_model: unknown, _context: unknown, options: { timeoutMs: number }) => {
      adapterMs = options.timeoutMs;
      throw new Error("seen");
    };
    const wrapped = withProviderRefusalEvidence(inner as never, { isAdmitted: () => true });
    const sent = async (options: object) => {
      await Promise.resolve(wrapped({} as never, {} as never, options as never)).catch(() => {});
      return adapterMs;
    };
    expect(await sent({ timeoutMs: 500, [PROBE_IDLE_TIMEOUT]: 500 })).toBeGreaterThan(DAY);
    expect(await sent({ timeoutMs: 500 })).toBe(500);
  });

  it("sends through the fetch the caller gave, as any other request does", async () => {
    const inner = (_model: unknown, _context: unknown, options: { fetch: typeof fetch }) =>
      options.fetch("https://provider-a.example/v1");
    const wrapped = withProviderRefusalEvidence(inner as never, { isAdmitted: () => true });
    let sent = 0;
    const fetch = async () => {
      sent += 1;
      return new Response("{}");
    };
    for (const probe of [{}, { [PROBE_IDLE_TIMEOUT]: 500 }]) {
      await wrapped({} as never, {} as never, { fetch, ...probe } as never);
    }
    expect(sent).toBe(2);
  });

  it("is one request although the provider's row allows retries, which any other turn has", async () => {
    for (const [due, posts] of [
      [{ due: "agent-a-runtime/m" }, [1, 1]],
      [{}, [3, 1]],
    ] as const) {
      const list = [await provider(() => ({ status: 503 })), await provider(() => "ok")];
      const handle = await start(list, { maxRetries: 2, ...due });
      await ask(handle);
      expect(list.map((one) => one.posts)).toEqual([...posts]);
      await handle.shutdown();
      rmSync(join(root, "agent-a"), { recursive: true });
    }
  }, 10_000);
});

describe("a probe's limit (#579 slice 4)", () => {
  it("ends a silent request where the row has no policy", async () => {
    const list = [await provider(() => "never"), await provider(() => "ok")];
    const handle = await start(list, { maxRetries: "no policy", due: "agent-a-runtime/m" });
    await ask(handle);
    expect(list.map((one) => one.posts)).toEqual([1, 1]);
    expect(recorded()).toMatchObject([{ class: "down", tries: 2 }]);
  }, 5_000);

  // The primary's row allows one second and the fallback's two; a provider
  // without such a row has half a second here.
  it("is the row's own, for the primary and for a fallback", async () => {
    for (const [due, waiting, lateMs, posts] of [
      ["agent-a-runtime/m", undefined, 600, [1, 0]],
      ["agent-b-runtime/m", "agent-a-runtime/m", 1_100, [0, 1]],
    ] as const) {
      const list = [await provider(() => ({ lateMs })), await provider(() => ({ lateMs }))];
      const handle = await start(list, { due, ...(waiting ? { waiting } : {}) });
      expect(JSON.stringify((await ask(handle)).at(-1))).toContain("the answer");
      expect(list.map((one) => one.posts)).toEqual([...posts]);
      await handle.shutdown();
    }
  }, 10_000);
});

describe("the next provider (#579 slice 4)", () => {
  it("a payment refusal switches", async () => {
    const first = await provider(() => ({ status: 402 }));
    const second = await provider(() => "ok");
    await ask(await start([first, second]));
    expect(second.posts).toBe(1);
    expect(recorded()).toMatchObject([{ class: "payment" }]);
  }, 10_000);

  it("a provider that is due again during the turn does not hide the third", async () => {
    const first = await provider(() => ({ status: 503 }));
    const second = await provider(() => {
      nowMs += 2 * 60_000; // the first provider's next try is one minute after its refusal
      return { status: 503 };
    });
    const third = await provider(() => "ok");
    const handle = await start([first, second, third]);
    expect(JSON.stringify((await ask(handle)).at(-1))).toContain("the answer");
    expect([first.posts, second.posts, third.posts]).toEqual([1, 1, 1]);
  }, 10_000);

  it("while none can answer, the reply names the reset the provider gave, not the next try", async () => {
    const first = await provider(() => ({ status: 429, resetsInDays: 4 }));
    const second = await provider(() => ({ status: 429 }));
    const handle = await start([first, second]);
    await refused(handle);
    // bob#625: a turn is in the trail once it is admitted, also when nobody can take it.
    const lines = () => auditTrail("agent-a").files.flatMap((file) => file.lines);
    const before = lines();
    await refused(handle);
    const [turn, end, ...more] = lines().slice(before.length);
    expect(turn).toMatchObject({ k: "turn", org: "discord-dm", conv: 1 });
    expect(end).toMatchObject({ k: "turn.end", turn: turn.n, conv: 1, res: "limit" });
    expect(more).toEqual([]);
    expect([first.posts, second.posts]).toEqual([1, 1]);
    // The second provider's next try comes first; it named no reset.
    expect(providerRefusalReply((await refused(handle)) as ProviderRefusedError)).toBe(
      "I can't answer right now: my model provider's usage limit is reached.",
    );
    second.reply = () => ({ status: 429, resetsInDays: 5 });
    nowMs += 2 * 60_000;
    await refused(handle);
    const err = await refused(handle);
    expect(err?.provider).toBe("agent-a-runtime");
    expect(Math.abs(Number(err?.resetsAt) - (Date.now() + 4 * DAY))).toBeLessThan(60_000);
    expect([first.posts, second.posts]).toEqual([1, 2]);
  }, 10_000);
});

describe("pi's own session tree (#579 slice 4)", () => {
  interface Manager {
    getLeafId(): string;
    getBranch(): Array<{ id: string }>;
    appendCustomEntry(type: string, data: unknown): string;
    appendCustomMessageEntry(type: string, content: string, display: boolean): string;
    appendCompaction(summary: string, firstKept: string, tokensBefore: number): string;
  }
  const managerOf = (built: Built) =>
    (conversationOf(built) as unknown as { sessionManager: Manager }).sessionManager;

  for (const [entry, append] of [
    ["message", (m: Manager) => m.appendCustomMessageEntry("note", "a note", true)],
    ["entry", (m: Manager) => m.appendCustomEntry("note", {})],
  ] as const) {
    it(`a session that ends in a custom ${entry} is restored to it`, async () => {
      const first = await provider(() => "ok");
      const second = await provider(() => "ok");
      const built: Built = [];
      const handle = await start([first, second], { factory: recording(built) });
      await ask(handle, "earlier");
      first.reply = () => ({ status: 503 });
      const leaf = append(managerOf(built));
      await ask(handle);
      expect(managerOf(built).getLeafId()).toBe(leaf);
      expect(second.posts).toBe(1);
    }, 10_000);
  }

  it("a compaction after the refused prompt fails the turn", async () => {
    const first = await provider(() => "ok");
    const second = await provider(() => "ok");
    const built: Built = [];
    const handle = await start([first, second], { factory: recording(built) });
    await ask(handle, "earlier");
    first.reply = () => ({ status: 503 });
    const manager = managerOf(built);
    const session = conversationOf(built);
    const prompt = session.prompt.bind(session);
    session.prompt = async (text, options) => {
      await prompt(text, options);
      manager.appendCompaction("summary", manager.getBranch()[0]?.id ?? "", 10);
    };
    expect((await refused(handle))?.class).toBe("down");
    expect(second.posts).toBe(0);
  }, 10_000);
});

describe("a stopped prompt that still runs in a fallback's session (#579 slice 4)", () => {
  // pi's own session and its own idle state: pi's run ends when its last listener has.
  for (const what of [
    "the next turn there",
    "a shutdown",
    "a shutdown after the primary's return",
  ]) {
    it(`holds up ${what}`, async () => {
      const events: string[] = [];
      let end = () => {};
      const held = new Promise<void>((resolve) => {
        end = resolve;
      });
      const factory = (registry: ProviderRegistry) => {
        const real = defaultPersistentFactory(registry);
        return async (config: RunSessionConfig) => {
          const session = await real(config);
          if (config.borrower !== "fallback") return session;
          (session as unknown as AgentSession).agent.subscribe(async (event) => {
            if (event.type === "agent_end") await held;
          });
          const dispose = session.dispose.bind(session);
          session.dispose = () => {
            events.push("closed");
            dispose();
          };
          return session;
        };
      };
      const first = await provider(() => "ok");
      const second = await provider(() => "tool");
      const handle = await start([first, second], { factory, waiting: "agent-a-runtime/m" });
      expect((await refused(handle))?.name).toBe("ToolLoopError");
      second.reply = () => "ok";
      const { posts } = second;
      if (what.includes("return")) {
        nowMs += 61 * 60_000;
        await ask(handle);
        expect(first.posts).toBe(1);
      }
      const next = what.includes("turn there") ? ask(handle) : handle.shutdown();
      const done = next.then(() => events.push("done"));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect([second.posts, events]).toEqual([posts, []]);
      end();
      await done;
      if (what.includes("turn there")) {
        expect(JSON.stringify((await next)?.at(-1))).toContain("the answer");
        expect(second.posts).toBe(posts + 1);
      } else expect(events).toEqual(["closed", "done"]);
    }, 10_000);
  }
});

describe("what a fallback is sent (#579 slice 4)", () => {
  it("the agent's instructions and its context from Flair, but not the chat so far", async () => {
    const first = await provider(() => "ok");
    const second = await provider(() => "ok");
    const factory = (registry: ProviderRegistry) => {
      const real = defaultPersistentFactory(registry);
      return (config: RunSessionConfig) => {
        // As the start leaves it in the main session's config.
        if (config.persistent === true) config.flairBootstrap = "the context from Flair";
        return real(config);
      };
    };
    const handle = await start([first, second], { factory });
    await ask(handle, "an earlier message");
    first.reply = () => ({ status: 503 });
    await ask(handle);
    expect(first.body).toContain("an earlier message");
    expect(second.body).not.toContain("an earlier message");
    for (const part of [
      "You are Testbot.",
      "BOB STANDING CONTRACT",
      "the context from Flair",
      "do the thing",
    ]) {
      expect(second.body).toContain(part);
    }
  }, 10_000);
});

describe("a fallback's session is closed (#579 slice 4)", () => {
  function watched(
    disposed: string[],
    fail: () => boolean = () => false,
    stuck?: string,
    failing?: string,
  ) {
    return (registry: ProviderRegistry) => {
      const real = defaultPersistentFactory(registry);
      return async (config: RunSessionConfig) => {
        if (config.provider === failing && fail()) throw new Error("no session");
        const session = await real(config);
        const dispose = session.dispose.bind(session);
        const subscribe = session.subscribe.bind(session);
        if (config.borrower === "fallback")
          session.subscribe = (listener) => {
            const stop = subscribe(listener);
            return () => {
              disposed.push(`${config.provider} no longer observed`);
              stop();
            };
          };
        session.dispose = () => {
          disposed.push(config.borrower === undefined ? "resident" : config.provider);
          dispose();
          if (config.provider === stuck) throw new Error("stuck");
        };
        return session;
      };
    };
  }

  it("when the primary answers again, and at shutdown", async () => {
    const disposed: string[] = [];
    const first = await provider(() => ({ status: 503 }));
    const second = await provider(() => "ok");
    const handle = await start([first, second], { factory: watched(disposed) });
    await ask(handle);
    // The resident session's extensions read this flag again on a reload.
    expect(process.env.BOB_PERSISTENT).toBe("1");
    expect(disposed).toEqual([]);
    nowMs += 2 * 60_000;
    expect(recorded()).toHaveLength(1);
    first.reply = () => "ok";
    await ask(handle);
    expect(recorded).toThrow("ENOENT"); // no refusal, no file
    // Observed twice: by the admission and for its compactions.
    const unobserved = "agent-b-runtime no longer observed";
    expect(disposed.splice(0)).toEqual([unobserved, unobserved, "agent-b-runtime"]);
    first.reply = () => ({ status: 503 });
    await ask(handle);
    await handle.shutdown();
    expect(disposed).toContain(unobserved);
    expect(disposed.filter((line) => line !== unobserved)).toEqual([
      "agent-a-runtime",
      "agent-b-runtime",
      "resident",
    ]);
  }, 20_000);

  it("each one is closed at shutdown, also when another cannot be", async () => {
    const disposed: string[] = [];
    const logs: string[] = [];
    const down = () => ({ status: 503 });
    const list = [await provider(down), await provider(down), await provider(() => "ok")];
    const factory = watched(disposed, undefined, "agent-b-runtime");
    const handle = await start(list, { factory, logs });
    await ask(handle);
    await handle.shutdown();
    expect(disposed.filter((line) => !line.includes(" "))).toEqual([
      "agent-a-runtime",
      "agent-b-runtime",
      "agent-c-runtime",
      "resident",
    ]);
    expect(logs).toContain("[bob] could not close a session: stuck");
  }, 10_000);

  it("one that cannot be built is passed over like one that is down, until its next try", async () => {
    let broken = true;
    const first = await provider(() => ({ status: 429, resetsInDays: 4 }));
    const second = await provider(() => "ok");
    const third = await provider(() => "ok");
    const factory = watched([], () => broken, undefined, "agent-b-runtime");
    const handle = await start([first, second, third], { factory });
    const asked = () => [first, second, third].map(({ posts }) => posts);
    expect(JSON.stringify((await ask(handle)).at(-1))).toContain("the answer");
    expect(asked()).toEqual([1, 0, 1]);
    expect(recorded().map((row: { class: string }) => row.class)).toEqual(["limit", "down"]);
    broken = false;
    await ask(handle);
    expect(asked()).toEqual([1, 0, 2]);
    nowMs += 2 * 60_000;
    await ask(handle);
    expect(asked()).toEqual([1, 1, 2]);
    expect(recorded()).toHaveLength(1);
    await handle.shutdown();
  }, 10_000);

  it("one that cannot be built is logged with bob's own reason, and nothing from the file", async () => {
    const logs: string[] = [];
    const list = [await provider(() => "ok"), await provider(() => "ok")];
    const handle = await start(list, { logs });
    await ask(handle);
    (list[0] as Provider).reply = () => ({ status: 503 });
    const models = join(root, "agent-a", ".pi-agent", "models.json");
    writeFileSync(models, '{ "apiKey": "sk-fixture" http://user:pw@host');
    expect(await refused(handle)).toBeDefined();
    expect(logs).toContain(
      `[bob] the session for provider agent-b-runtime/m could not be built: refusing to start a session — bob cannot prove ${models} carries no reserved provider entry (could not parse it).`,
    );
    expect(logs.join("\n")).not.toMatch(/sk-fixture|user:pw/);
  }, 10_000);

  it("a models.json that is not JSON fails a new conversation on the primary before any model request, also with a model that pi knows without the file", async () => {
    const list = [await provider(() => "ok"), await provider(() => "ok")];
    const models = join(root, "agent-a", ".pi-agent", "models.json");
    let broken = false;
    let sent = 0;
    const factory = (registry: ProviderRegistry) => {
      const real = defaultPersistentFactory(registry);
      return async (config: RunSessionConfig) => {
        const session = await real(config);
        // Without the file, the model's address is the vendor's: nothing goes out there.
        if (broken)
          (session as unknown as AgentSession).agent.streamFunction = () => {
            sent += 1;
            throw new Error("a request");
          };
        return session;
      };
    };
    const own = {
      id: "gpt-4o",
      name: "fixture",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 65_536,
      maxTokens: 4_096,
    };
    const entry = { baseUrl: `${list[0]?.base}/v1`, api: "openai-completions", models: [own] };
    const primary = { name: "openai", model: own.id, models: entry };
    const handle = await start(list, { primary, factory });
    const posts = () => list.map((one) => one.posts);
    const inNew = () => handle.admitTurn({ kind: "discord", channelId: "200" }, "do the thing");
    await ask(handle);
    const whole = readFileSync(models, "utf8");
    writeFileSync(models, "{");
    broken = true;
    await expect(inNew()).rejects.toThrow(
      `bob: the session for this conversation could not be built: refusing to start a session — bob cannot prove ${models} carries no reserved provider entry (could not parse it).`,
    );
    expect(sent).toBe(0);
    expect(posts()).toEqual([1, 0]);
    // The conversation that has its session goes on.
    await ask(handle);
    expect(posts()).toEqual([2, 0]);
    expect(recorded).toThrow("ENOENT"); // no refusal, no file
    writeFileSync(models, whole);
    broken = false;
    expect(JSON.stringify((await inNew()).at(-1))).toContain("the answer");
    expect(posts()).toEqual([3, 0]);
  }, 10_000);
});
