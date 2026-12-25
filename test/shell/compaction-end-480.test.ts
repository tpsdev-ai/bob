// bob#480 — a run or a turn that ends at a compaction says why, and goes on when it
// can: the real `runAgent` and the real persistent runtime past the compaction
// threshold, with an OpenAI-compatible fake provider on 127.0.0.1.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wireDiscordCapability } from "../../src/capabilities/discord/capability.js";
import type { DiscordClient, DiscordMessage } from "../../src/shell/discord-types.js";
import { applyModelScaffold } from "../../src/shell/models.js";
import { type PersistentHandle, startPersistent } from "../../src/shell/persistent.js";
import { loadProviderRegistry } from "../../src/shell/provider-registry.js";
import { type RunSession, runAgent, runMailTurnLaunch } from "../../src/shell/run.js";

/** What the provider answers: a status, a text, or one of the named shapes. "full" and
 *  "cut" stop at the length limit, with a text and without one. */
type Shape =
  | number
  | "ok"
  | "drop"
  | "empty"
  | "blank"
  | "reasoning"
  | "overflow"
  | "full"
  | "cut"
  | "tool";
interface Script {
  /** The answer to a summary call. */
  summary: Shape;
  /** The answer to each model call after the first summary call. */
  after: Shape;
  /** Where the context crosses the threshold: between model calls, or at the last answer.
   *  "never": there is no compaction, and each model call gets `after`.
   *  "small": after SMALL small tool calls each model call gets `after`. The part of them
   *  that a compaction keeps stays too long for the model, however often it compacts. */
  at?: "mid" | "end" | "never" | "small";
  /** The last answer before an "end" compaction. */
  answer?: string;
  /** The text of an error status, instead of a short one. */
  error?: string;
  /** The text of each tool call's message, instead of a short one. */
  text?: string;
}

const NAMES = ["agent-a", "agent-b"];
const SUMMARY = "## Goal\nthe work so far";
const OVERFLOW = "This model's maximum context length is 65536 tokens, your messages have 70000.";
const NOTE = "BOB WHAT REMAINS";
// Far above what any case needs: a run without an end stops here and the case fails.
const REQUEST_LIMIT = 40;
const SMALL = 200;

const chunk = (delta: unknown, finish: string | null, usage?: unknown) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }], usage })}\n\n`;
const said = (delta: unknown, tokens: number, finish = "stop") =>
  `${chunk({ role: "assistant", ...(delta as object) }, null)}${chunk({}, finish, { prompt_tokens: tokens, completion_tokens: 5, total_tokens: tokens + 5 })}data: [DONE]\n\n`;
const reading = (
  n: number,
  tokens: number,
  text = "x".repeat(200),
  file: object = { path: `big${n}.txt` },
) => {
  const call = { name: "read", arguments: JSON.stringify(file) };
  const tool_calls = [{ index: 0, id: `t${n}`, type: "function", function: call }];
  return said({ content: text, tool_calls }, tokens, "tool_calls");
};

interface Provider {
  base: string;
  /** "agent" or "summary" for each request, in order. */
  calls: string[];
  /** The bodies of the model calls that are no summary calls. */
  bodies: string[];
  script: Script;
}

const servers: Server[] = [];
const handles: PersistentHandle[] = [];
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-compaction-end-480-"));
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

async function provider(script: Script): Promise<Provider> {
  const own: Provider = { base: "", calls: [], bodies: [], script };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (part) => {
      body += part;
    });
    req.on("end", () => {
      const { summary, after, at = "mid", answer = "the answer", error, text } = own.script;
      const isSummary = body.includes("You are a context summarization assistant");
      const small = at === "small";
      const compacted = at === "never" || small || own.calls.includes("summary");
      own.calls.push(isSummary ? "summary" : "agent");
      if (!isSummary) own.bodies.push(body);
      const size = small && own.bodies.length > SMALL ? 40_000 : Math.round(body.length / 4);
      const reads = small ? SMALL : at === "mid" ? 3 : 2;
      const turn = own.bodies.length;
      let shape: Shape = isSummary ? summary : compacted ? after : "ok";
      let normal = said({ content: isSummary ? SUMMARY : "the answer" }, size);
      if (!isSummary && turn <= reads) {
        if (small) shape = "ok";
        normal = small
          ? reading(turn, size, text, { path: "small.txt", offset: turn, limit: 1 })
          : reading(turn, at === "mid" && turn === reads ? 40_000 : 10_000 * turn, text);
      } else if (!isSummary && !compacted) {
        normal = said({ content: answer }, 40_000);
      }
      if (own.calls.length > REQUEST_LIMIT + (small ? SMALL : 0)) shape = "ok";
      if (typeof shape === "number" || shape === "overflow") {
        const status = shape === "overflow" ? 400 : shape;
        const message = shape === "overflow" ? OVERFLOW : (error ?? `refused with ${status}`);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message } }));
        return;
      }
      if (shape === "drop") {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (shape === "empty") res.end(`${chunk({}, "stop")}data: [DONE]\n\n`);
      else if (shape === "blank") res.end(said({ content: "  " }, size));
      else if (shape === "reasoning") res.end(said({ reasoning_content: "hm" }, size));
      else if (shape === "full") res.end(said({ content: "## Goal" }, size, "length"));
      else if (shape === "cut") res.end(said({ content: "" }, size, "length"));
      else if (shape === "tool") res.end(reading(1, size));
      else res.end(normal);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  own.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return own;
}

/** An agent whose first provider is `list[0]`; the second one is its fallback. */
function scaffold(list: Provider[]) {
  const dir = join(root, "agent-a");
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"), { recursive: true });
  writeFileSync(join(dir, "soul.md"), "You are Testbot.");
  for (const n of [1, 2, 3]) {
    const text = `BIG${n} ${`${"x".repeat(99)}\n`.repeat(450)}`;
    for (const folder of [dir, join(dir, "work")]) writeFileSync(join(folder, `big${n}.txt`), text);
  }
  for (const folder of [dir, join(dir, "work")]) {
    writeFileSync(join(folder, "small.txt"), `${"z".repeat(100)}\n`.repeat(SMALL));
  }
  const rows = list.map(
    ({ base }, index) => `  - id: ${NAMES[index]}
    aliases: []
    runtime: ${NAMES[index]}-runtime
    auth: bob/none
    endpoint: ${base}/v1
    api: openai-completions
    override: {}
    request: { idleTimeoutMs: 1000, totalTimeoutMs: 0, maxRetries: 0 }
    budget: { maxOutputTokens: 4096, reasoning: off }
`,
  );
  writeFileSync(join(root, "providers.yaml"), `version: 1\nproviders:\n${rows.join("")}`);
  const pair = ({ base }: Provider, index: number) => [
    `name: ${NAMES[index]}`,
    "model: m",
    "context_window: 65536",
    `base_url: ${base}/v1`,
  ];
  const own = pair(list[0] as Provider, 0).map((line) => `  ${line}\n`);
  const fallback = list[1] && pair(list[1], 1).join("\n      ");
  writeFileSync(
    join(dir, "bob.yaml"),
    `agent:\n  id: agent-a\n  role: coder\nprovider:\n${own.join("")}${fallback ? `  fallbacks:\n    - ${fallback}\n` : ""}session:\n  compaction_threshold: 0.5\ntools:\n  allow:\n    - read\n`,
  );
  const registry = loadProviderRegistry({ path: join(root, "providers.yaml") });
  applyModelScaffold("agent-a", root, registry);
  return registry;
}

/** What `work` returns, and what bob printed on stderr meanwhile. */
async function printed<T>(work: () => Promise<T>): Promise<[T, string]> {
  let stderr = "";
  const keep = (text: unknown) => {
    stderr += `${text}\n`;
    return true;
  };
  const spies = [
    spyOn(process.stderr, "write").mockImplementation(keep as never),
    spyOn(console, "error").mockImplementation(keep as never),
  ];
  try {
    return [await work(), stderr];
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** One `bob run`: its result, its stderr, and the records of its run log. */
async function run(
  script: Script,
  sessionFactory?: () => Promise<RunSession>,
  expectedFinal?: (text: string) => boolean,
) {
  const model = await provider(script);
  const registry = scaffold([model]);
  const [result, stderr] = await printed(() =>
    runAgent({
      name: "agent-a",
      prompt: "do the work",
      agentsRoot: root,
      registry,
      captureStdout: true,
      ...(sessionFactory ? { sessionFactory } : {}),
      ...(expectedFinal ? { expectedFinal } : {}),
    }),
  );
  const runs = join(root, "agent-a", "runs");
  const file = readdirSync(runs).find((name) => name.endsWith(".jsonl")) ?? "";
  const log = readFileSync(join(runs, file), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
  return { model, result, stderr, done: log.at(-1), log };
}

/** A session whose prompts do what `turns` says, in order. */
function stub(...turns: Array<(send: (event: unknown) => void) => void>) {
  const listeners: Array<(event: unknown) => void> = [];
  const prompts: string[] = [];
  const session = {
    subscribe: (listener: (event: unknown) => void) => {
      listeners.push(listener);
      return () => {};
    },
    prompt: async (text: string) => {
      prompts.push(text);
      turns[prompts.length - 1]?.((event) => {
        for (const listener of listeners) listener(event);
      });
    },
    dispose() {},
  } as unknown as RunSession;
  return { prompts, open: async () => session };
}
const compactionFailed = {
  type: "compaction_end",
  reason: "threshold",
  errorMessage: "no summary",
};
const fails = (message: string) => () => {
  throw new Error(message);
};

// An error text with a password, a home path and more than 300 characters.
const LONG = `no model at http://user:hidden@models.example/v1 or in /Users/person/models\n${"word ".repeat(100)}429`;

const READS = ["agent", "agent", "agent"];
const hasFiles = (body = "") => body.includes("BIG1") && body.includes("BIG3");

describe("bob run at a compaction (#480)", () => {
  it.each([
    [500, "refused with 500"],
    [429, "refused with 429"],
    ["drop", "Connection error"],
    ["empty", "returned only empty responses"],
    ["blank", "returned an unrecovered empty response"],
    ["reasoning", "returned an unrecovered empty response"],
    ["full", "the summary is incomplete"],
    ["tool", "attempted to call a tool"],
  ] as Array<[Shape, string]>)(
    "goes on with the whole context when the summary call ends in %p, and names the cause",
    async (summary, cause) => {
      const { model, result, stderr } = await run({ summary, after: "ok" });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("the answer");
      expect(model.bodies).toHaveLength(4);
      expect(hasFiles(model.bodies[3])).toBe(true);
      // Nothing was compacted, so no note says that it was.
      expect(model.bodies[3]).not.toContain(NOTE);
      const failed = stderr
        .split("\n")
        .filter((line) => line.includes("context compaction failed"));
      expect(failed.length).toBeGreaterThan(0);
      for (const line of failed) expect(line).toContain(cause);
      expect(stderr).not.toContain("context compacted");
    },
    20_000,
  );

  it.each([
    [500, "refused with 500"],
    [429, "refused with 429"],
    ["drop", "Connection error"],
    ["overflow", "maximum context length"],
  ] as Array<[Shape, string]>)(
    "ends after one more try when the summary call fails and the model calls end in %p",
    async (after, cause) => {
      const { model, result, stderr, done } = await run({ summary: 500, after });
      const failure = ["summary", "agent", "summary"];
      expect(model.calls).toEqual([...READS, ...failure, ...failure]);
      expect(result).toMatchObject({ exitCode: 1, reason: "settled_after_compaction" });
      expect(result.failed).toBe(true);
      expect(done).toMatchObject({ done: true, exitCode: 1, reason: "settled_after_compaction" });
      expect(done.error).toContain(cause);
      const refusing = stderr.split("\n").find((line) => line.includes("REFUSING"));
      expect(refusing).toContain(cause);
    },
    20_000,
  );

  it("after agent_end: a failed compaction is named as the cause of a run without an answer", async () => {
    const { model, result, stderr, done, log } = await run({
      summary: 500,
      after: "blank",
      at: "end",
      answer: " ",
    });
    // The answer, the failed compaction, and one continue turn that compacts first.
    expect(model.calls).toEqual([...READS, "summary", "summary", "agent"]);
    const types = log.map((record) => record.event?.type ?? record.type);
    expect(types.indexOf("compaction_start")).toBeGreaterThan(types.indexOf("agent_end"));
    expect(result.exitCode).toBe(1);
    expect(done.error).toContain("Auto-compaction failed");
    expect(done.error).toContain("refused with 500");
    expect(stderr.split("\n").find((line) => line.includes("REFUSING"))).toContain(done.error);
  }, 20_000);

  it("goes on from the compacted context after a good summary", async () => {
    const { model, result, done } = await run({ summary: "ok", after: "ok" });
    expect(result).toMatchObject({ exitCode: 0, stdout: "the answer" });
    expect(model.calls.slice(0, 5)).toEqual([...READS, "summary", "agent"]);
    expect(model.bodies[3]).toContain("the work so far");
    expect(model.bodies[3]).not.toContain("BIG1");
    expect(model.bodies.some((body) => body.includes(NOTE))).toBe(true);
    expect(done).toEqual({ done: true, exitCode: 0 });
  }, 20_000);

  it("names the empty answer after a good summary", async () => {
    const { result, stderr, done, log } = await run({ summary: "ok", after: "empty" });
    expect(result).toMatchObject({ exitCode: 1, reason: "empty_response" });
    expect(done).toEqual({ done: true, exitCode: 1, reason: "empty_response" });
    expect(log.at(-2).outcome).toMatchObject({ reason: "empty_response", model: "m" });
    expect(stderr).toContain("returned an empty response for model m");
  }, 20_000);

  it("names the provider's error also when there was no compaction", async () => {
    const { result, stderr, done } = await run({ summary: "ok", after: 500, at: "never" });
    expect(result).toMatchObject({ exitCode: 1, reason: "no_final_message", failed: true });
    expect(done.error).toContain("refused with 500");
    expect(stderr.split("\n").find((line) => line.includes("REFUSING"))).toContain(done.error);
  }, 20_000);

  it.each([
    ["overflow", "settled_after_compaction"],
    ["cut", "settled_after_compaction"],
    ["blank", "settled_after_compaction"],
    ["reasoning", "reasoning_only"],
  ] as Array<[Shape, string]>)(
    "ends when each good summary leaves a context that is too long, and the model calls end in %p",
    async (after, reason) => {
      const { model, result } = await run({ summary: "ok", after, at: "small" });
      expect(result).toMatchObject({ exitCode: 1, reason });
      expect(model.calls.length - SMALL).toBeLessThan(10);
      expect(model.calls.filter((call) => call === "summary").length).toBeGreaterThan(1);
    },
    20_000,
  );

  it("re-prompts a reasoning-only answer also after a failed compaction", async () => {
    const { model, result } = await run({ summary: 500, after: "reasoning" });
    expect(result).toMatchObject({ exitCode: 1, reason: "reasoning_only", failed: true });
    expect(model.calls.filter((call) => call === "agent")).toHaveLength(READS.length + 1 + 3);
  }, 20_000);

  it("the continue turn says that the context was compacted only when it was", async () => {
    const compacted = "Context was compacted";
    const failed = await run({ summary: 500, after: "blank" });
    expect(failed.model.bodies.at(-1)).toContain("take the next action");
    expect(failed.model.bodies.at(-1)).not.toContain(compacted);
    const good = await run({ summary: "ok", after: "blank" });
    expect(good.model.bodies.at(-1)).toContain(compacted);
  }, 20_000);

  it.each([
    ["no_final_message", { summary: "ok", after: 500, at: "never" }],
    ["settled_after_compaction", { summary: 500, after: 500 }],
    ["settled_after_compaction", { summary: 500, after: "blank", at: "end", answer: " " }],
  ] as Array<[string, Script]>)(
    "%s: keeps known secrets and home paths out of the cause, on one line that is cut (%j)",
    async (reason, script) => {
      const { result, stderr, done } = await run({ ...script, error: LONG });
      expect(result.reason).toBe(reason as never);
      expectClean(done.error, stderr);
      expect(stderr.split("\n").find((line) => line.includes("REFUSING"))).toContain(done.error);
    },
    20_000,
  );

  it("does the same for the error of a continue turn that was thrown out", async () => {
    const { prompts, open } = stub((send) => send(compactionFailed), fails(LONG));
    const { stderr, done } = await run({ summary: "ok", after: "ok" }, open);
    expect(prompts).toHaveLength(2);
    expect(done.exitCode).toBe(1);
    expectClean(done.error, stderr);
    expect(stderr).toContain(`the continue turn failed — ${done.error}\n`);
  });

  it("does the same for the error a run was thrown out with, and still names a limit", async () => {
    const { open } = stub(fails(LONG));
    const { stderr, done } = await run({ summary: "ok", after: "ok" }, open);
    expect(done.exitCode).toBe(1);
    expectClean(done.error, stderr);
    // The 429 is behind the cut.
    expect(done.error).not.toContain("429");
    expect(stderr).toContain(`PROVIDER RATE-LIMIT/CAP — ${done.error}\n`);
  });

  it("names the compaction's error when the failed answer has none", async () => {
    const message = { role: "assistant", content: [], stopReason: "error" };
    const { open } = stub((send) => {
      send(compactionFailed);
      send({ type: "message_end", message });
    });
    const { done } = await run({ summary: "ok", after: "ok" }, open);
    expect(done).toMatchObject({ exitCode: 1, error: "no summary" });
  });

  it("records no error for a run that ended well", async () => {
    const content = [{ type: "text", text: "the answer" }];
    const { open } = stub(
      (send) => send(compactionFailed),
      (send) => {
        send({ type: "message_end", message: { role: "assistant", content, stopReason: "stop" } });
        throw new Error("the session is gone");
      },
    );
    const { result, done } = await run({ summary: "ok", after: "ok" }, open);
    expect(result).toMatchObject({ exitCode: 0, stdout: "the answer" });
    expect(done).toEqual({ done: true, exitCode: 0 });
  });

  it("an answer of the wrong shape is no failed run because of an earlier failed compaction", async () => {
    const content = [{ type: "text", text: "the answer" }];
    const { open } = stub((send) => {
      send(compactionFailed);
      send({ type: "message_end", message: { role: "assistant", content, stopReason: "stop" } });
    });
    const { result, done } = await run({ summary: "ok", after: "ok" }, open, () => false);
    expect(result).toMatchObject({ exitCode: 1, reason: "final_shape_mismatch" });
    expect(result.failed).toBeUndefined();
    expect(done).toEqual({ done: true, exitCode: 1, reason: "final_shape_mismatch" });
  });

  it("a mail turn without an answer after a failed summary fails, so the mail is tried again", async () => {
    // A mail turn has no file to read, so its own texts fill the context.
    const text = "x".repeat(40_000);
    const model = await provider({ summary: 500, after: "blank", text });
    const registry = scaffold([model]);
    const input = JSON.stringify({ v: 1, sender: "agent-b", messageId: "m-1", body: "hello" });
    let written = "";
    const write = async (text: string) => {
      written += text;
    };
    const mail = { name: "agent-a", agentsRoot: root, registry, input, write };
    const [code, stderr] = await printed(() => runMailTurnLaunch(mail));
    expect(model.calls).toContain("summary");
    expect([code, written]).toEqual([1, ""]);
    expect(stderr).toContain("mail turn FAILED");
  }, 20_000);
});

/** `error` is one cut line, and neither it nor `stderr` has the secret or the path. */
function expectClean(error: string, stderr: string): void {
  expect(error).toContain("no model at ");
  expect(error.length).toBeLessThanOrEqual(300);
  expect(error).not.toContain("\n");
  for (const text of [error, stderr]) {
    expect(text).not.toContain("hidden");
    expect(text).not.toContain("/Users/person");
  }
}

const NOT_ANSWERING = "I can't answer right now: my model provider is not answering.";
const LIMIT = "I can't answer right now: my model provider's usage limit is reached.";
const FAILED = "I can't answer right now: the request to my model provider failed.";

/** The persistent runtime, and one person who writes to it in a channel. */
async function channel(list: Provider[]) {
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const registry = scaffold(list);
  const handle = await startPersistent({ name: "agent-a", agentsRoot: root, registry, log });
  handles.push(handle);
  const replies: string[] = [];
  let hear: (message: DiscordMessage) => void = () => {};
  let turn: Promise<unknown> = Promise.resolve();
  const client = {
    on: (_event: "message", handler: typeof hear) => {
      hear = handler;
    },
    sendTyping: async () => {},
    reply: async (_channel: string, text: string) => {
      replies.push(text);
      return {};
    },
  } as unknown as DiscordClient;
  wireDiscordCapability({
    pi: { registerTool: () => {}, on: () => {} },
    client,
    config: { tokenFile: join(root, "none"), channelIds: ["1"], dispatchAll: true },
    admitTurn: (origin, text, preflight) => {
      const admitted = handle.admitTurn(origin, text, preflight);
      turn = admitted.catch(() => {});
      return admitted;
    },
    log,
  });
  const write = async (content: string) => {
    const message = { id: "m", channelId: "1", authorId: "2", authorName: "person", content };
    const mentions = { botUserId: null, users: {}, roles: {}, channels: {} };
    hear({ ...message, mentionsBot: true, mentions });
    await turn;
    // The reply follows the turn's end within the same handler.
    await new Promise<void>((resolve) => setImmediate(resolve));
    return replies.splice(0);
  };
  return { write, logs };
}

describe("a persistent turn at a compaction (#480)", () => {
  it.each([
    [500, 500, "mid", NOT_ANSWERING],
    [429, 429, "mid", LIMIT],
    ["drop", "drop", "mid", NOT_ANSWERING],
    ["empty", "empty", "mid", FAILED],
    [500, "blank", "mid", FAILED],
    [500, "overflow", "mid", FAILED],
    ["ok", "empty", "mid", FAILED],
    ["ok", "reasoning", "mid", FAILED],
    ["ok", "overflow", "mid", FAILED],
    ["ok", "overflow", "small", FAILED],
    ["ok", "cut", "small", FAILED],
    ["ok", "blank", "small", FAILED],
    ["ok", "reasoning", "small", FAILED],
  ] as Array<[Shape, Shape, "mid" | "small", string]>)(
    "summary %p, then %p (%s): the person is told once, and the next turn works",
    async (summary, after, at, told) => {
      const model = await provider({ summary, after, at });
      const { write, logs } = await channel([model]);
      expect(await write("do the work")).toEqual([told]);
      const further = model.calls.length - (at === "small" ? SMALL : 0);
      expect(further).toBeLessThan(at === "small" ? 10 : 20);
      if (summary !== "ok") {
        expect(logs.some((line) => line.startsWith("bob: context compaction failed"))).toBe(true);
      }
      expect(logs.some((line) => line.includes("context overflow"))).toBe(after === "overflow");
      // A refusal has its own log line already.
      const unanswered = ["empty", "blank", "reasoning", "cut"].includes(String(after));
      expect(logs.some((line) => line.includes("turn/reply failed"))).toBe(unanswered);
      model.script = { summary: "ok", after: "ok" };
      expect(await write("and now?")).toEqual(["the answer"]);
    },
    20_000,
  );

  it("answers with the whole context when only the summary call fails", async () => {
    const model = await provider({ summary: 500, after: "ok" });
    const { write } = await channel([model]);
    expect(await write("do the work")).toEqual(["the answer"]);
    expect(await write("and now?")).toEqual(["the answer"]);
    expect(hasFiles(model.bodies.at(-1))).toBe(true);
    expect(model.bodies.some((body) => body.includes(NOTE))).toBe(false);
  }, 20_000);

  it("runs a turn on the fallback when the summary before it and its own request fail", async () => {
    const model = await provider({ summary: 500, after: 500, at: "end" });
    const other = await provider({ summary: "ok", after: "ok", at: "end", answer: "from b" });
    const { write } = await channel([model, other]);
    expect(await write("do the work")).toEqual(["the answer"]);
    expect(other.calls).toEqual([]);
    expect(await write("and now?")).toEqual(["from b"]);
    expect(model.calls).toEqual([...READS, "summary", "summary", "agent", "summary"]);
  }, 20_000);
});
