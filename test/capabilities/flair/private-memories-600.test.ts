// bob#600: who can read a memory that the jarvis role saves, from bob.yaml to the request
// Flair receives; bob#604: the source that this request carries. Real: the runtime, the built
// extensions, pi's tool loop and the turn admission. Fake, on 127.0.0.1: the model and Flair.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import flairExtension from "../../../src/capabilities/flair/index.js";
import presenceExtension from "../../../src/capabilities/presence/index.js";
import { serializeMailTurnInput } from "../../../src/capabilities/tps-mail/prompt.js";
import { projectPrivateMemories } from "../../../src/shell/capability-loader.js";
import { runDoctor } from "../../../src/shell/doctor.js";
import { initAgent } from "../../../src/shell/init.js";
import { applyModelScaffold } from "../../../src/shell/models.js";
import { overridesDir } from "../../../src/shell/overrides.js";
import { type PersistentHandle, startPersistent } from "../../../src/shell/persistent.js";
import { adoptAgent } from "../../../src/shell/position-runtime.js";
import { loadProviderRegistry } from "../../../src/shell/provider-registry.js";
import {
  type RunSessionConfig,
  resolveRunConfig,
  runAgent,
  runLaunch,
  runMailTurnLaunch,
} from "../../../src/shell/run.js";
import { runInteractiveSession } from "../../../src/shell/session.js";
import { runtimeEventBus } from "../../../src/shell/turn-admission.js";
import type { TurnOrigin } from "../../../src/shell/turn-origin.js";
import { createBoundAdmission as createTurnAdmission } from "../../shell/bound-admission.js";
import { watchSessionFolders } from "../../shell/session-folder-watch.js";

const AGENT = "agent-a";
const CHANNEL = "111111111111111111";
const GUILD = "222222222222222222";
const ENV = ["BOB_CAP_FLAIR", "BOB_CAP_PRESENCE", "BOB_CAP_REACHY", "BOB_PERSISTENT"] as const;

let root: string;
let server: Server | undefined;
let handle: PersistentHandle | undefined;
let saved: Array<string | undefined>;
let quiet: { mockRestore(): void };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-600-"));
  saved = ENV.map((name) => process.env[name]);
  quiet = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await handle?.shutdown();
  handle = undefined;
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  quiet.mockRestore();
  for (const [i, name] of ENV.entries()) {
    if (saved[i] === undefined) delete process.env[name];
    else process.env[name] = saved[i];
  }
  rmSync(root, { recursive: true, force: true });
});

const chunk = (delta: object, finish: string | null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** An agent of `role` whose model asks for flair_write once per turn, with `office.args`; with
 *  the capability `presence` it also writes a summary of each turn. `own` is added to its flair
 *  block, `fallbacks` to its provider block. */
async function open(role: string, capabilities = ["flair"], own = "", fallbacks = "") {
  const office = {
    args: {} as Record<string, unknown>,
    /** True: the primary provider refuses, and the fallback answers. */
    refuse: false,
    /** The provider that answered each question to a model. */
    providers: [] as string[],
    /** How many user messages each question to the model had. */
    heard: [] as number[],
    /** The bodies of the memory writes Flair received. */
    writes: [] as Array<Record<string, unknown>>,
    /** What flair_write answered the model, in order. */
    answers: [] as string[],
    /** The parameter names of flair_write as the model got them. */
    parameters: [] as string[],
    registry: undefined as never as ReturnType<typeof loadProviderRegistry>,
  };
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (part) => {
      text += part;
    });
    req.on("end", () => {
      const body = text === "" ? {} : JSON.parse(text);
      if (req.method === "PUT") office.writes.push(body);
      const [, provider] = /^\/(v[12])\//.exec(req.url ?? "") ?? [];
      if (provider === undefined) {
        // Flair refuses a `supersedes` that names no row; the agent has one, "old".
        const missing = body.supersedes !== undefined && body.supersedes !== "old";
        res.writeHead(missing ? 409 : 200, { "content-type": "application/json" });
        res.end(JSON.stringify({ context: "" }));
        return;
      }
      if (office.refuse && provider === "v1") {
        const type = "usage_limit_reached";
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type, message: "limit", resets_in_seconds: 9_999 } }));
        return;
      }
      office.providers.push(provider);
      office.parameters = Object.keys(body.tools[0].function.parameters.properties);
      const last = body.messages.at(-1);
      const call = { name: "flair_write", arguments: JSON.stringify(office.args) };
      const calls = [{ index: 0, id: "t1", type: "function", function: call }];
      if (last.role === "tool") office.answers.push(JSON.stringify(last.content));
      else
        office.heard.push(body.messages.filter((m: { role: string }) => m.role === "user").length);
      const done = last.role === "tool";
      const delta = done ? { content: "done" } : { tool_calls: calls };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `${chunk({ role: "assistant", ...delta }, null)}${chunk({}, done ? "stop" : "tool_calls")}data: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const dir = join(root, AGENT);
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent", "sessions"), { recursive: true });
  chmodSync(join(dir, ".pi-agent", "sessions"), 0o755);
  writeFileSync(join(dir, "soul.md"), "You are Testbot.");
  const keyFile = join(root, "agent.key");
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  writeFileSync(
    join(root, "providers.yaml"),
    `version: 1
providers:
${["a/v1", "b/v2"]
  .map((pair) => pair.split("/"))
  .map(
    ([id, path]) => `  - id: model-${id}
    aliases: []
    runtime: model-${id}-runtime
    auth: bob/none
    endpoint: ${base}/${path}
    api: openai-completions
    override: {}
    request: { idleTimeoutMs: 5000, totalTimeoutMs: 0, maxRetries: 0 }
    budget: { maxOutputTokens: 4096, reasoning: off }
`,
  )
  .join("")}`,
  );
  // With this interval no beat of the beacon is due within a test run.
  const beacon = "  beaconIntervalMs: 2000000000\n";
  writeFileSync(
    join(dir, "bob.yaml"),
    `agent:
  id: ${AGENT}
  role: ${role}
provider:
  name: model-a
  model: m
  context_window: 65536
  base_url: ${base}/v1
${fallbacks.replace("BASE", base)}tools:
  allow:
    - ${capabilities.includes("flair") ? "flair_write" : "read"}
capabilities: [${capabilities.join(", ")}]
${capabilities.map((name) => `${name}:\n  url: ${base}\n  agentId: ${AGENT}\n  keyFile: ${keyFile}\n${name === "flair" ? own : beacon}`).join("")}`,
  );
  office.registry = loadProviderRegistry({ path: join(root, "providers.yaml") });
  applyModelScaffold(AGENT, root, office.registry);
  return office;
}

const visibilities = (office: { writes: Array<Record<string, unknown>> }) =>
  office.writes.map((body) => body.visibility);

describe("who can read a memory of the jarvis role (#600)", () => {
  it("the persistent runtime: private by default, shared from a server channel and a scheduled job, refused from a direct message", async () => {
    const office = await open("jarvis");
    handle = await startPersistent({
      name: AGENT,
      agentsRoot: root,
      hostRoot: join(root, "host"),
      registry: office.registry,
      log: () => {},
    });
    const turn = async (origin: TurnOrigin, args: Record<string, unknown>) => {
      office.args = { content: "a fact", durability: "persistent", ...args };
      await handle?.admitTurn(origin, "remember this");
      return office.answers.at(-1);
    };
    const guild: TurnOrigin = { kind: "discord", channelId: CHANNEL, guildId: GUILD };
    const dm: TurnOrigin = { kind: "discord", channelId: CHANNEL };
    const cron: TurnOrigin = { kind: "cron", job: "brief" };

    expect(await turn(guild, {})).toContain("(private)");
    expect(await turn(guild, { share: true })).toContain("(shared with the office)");
    expect(await turn(cron, { share: true })).toContain("(shared with the office)");
    expect(visibilities(office)).toEqual(["private", "shared", "shared"]);

    expect(await turn(dm, { share: true })).toContain("direct message");
    // A mail has its turn in a process of its own; this runtime refuses one.
    await expect(turn({ kind: "mail", from: "agent-b" }, { share: true })).rejects.toThrow(
      "a mail turn has no conversation of its own",
    );
    expect(office.writes).toHaveLength(3);
    expect(await turn(dm, {})).toContain("(private)");
    expect(visibilities(office)).toEqual(["private", "shared", "shared", "private"]);
    expect(office.parameters).toEqual(["content", "durability", "supersedes", "share"]);
  }, 60_000);

  it("one-shot: `bob run` may share; a session without a declared origin may not", async () => {
    const office = await open("jarvis");
    office.args = { content: "a fact", share: true };
    const run = (declared: object) =>
      runAgent({
        name: AGENT,
        prompt: "remember this",
        agentsRoot: root,
        hostRoot: join(root, "host"),
        registry: office.registry,
        captureStdout: true,
        ...declared,
      });
    await run({ sessionOrigin: { kind: "run" } });
    expect(office.answers.at(-1)).toContain("(shared with the office)");
    await run({});
    expect(office.answers.at(-1)).toContain("cannot tell where this turn came from");
    expect(visibilities(office)).toEqual(["shared"]);
  }, 60_000);

  it("the extension in a persistent session: a call outside every admitted turn may not share", async () => {
    const office = await open("jarvis");
    const url = `http://127.0.0.1:${((server as Server).address() as { port: number }).port}`;
    const keyFile = join(root, "agent.key");
    process.env.BOB_CAP_FLAIR = JSON.stringify({
      ...{ url, agentId: AGENT, keyFile },
      private_memories: true,
    });
    type Tool = { name: string; execute(id: string, args: object): Promise<unknown> };
    const tools = new Map<string, Tool>();
    const admission = createTurnAdmission({ log: () => {} });
    const events = runtimeEventBus({ admission });
    await flairExtension({ events, registerTool: (t: Tool) => tools.set(t.name, t) } as never);
    const share = async () =>
      tools.get("flair_write")?.execute("t1", { content: "a fact", share: true });

    await expect(share()).rejects.toThrow("cannot tell where this turn came from");
    let listener: ((event: object) => void) | undefined;
    admission.bind({
      subscribe(next: (event: object) => void) {
        listener = next;
        return () => {};
      },
      async waitForIdle() {},
      async prompt() {
        await share();
        const content = [{ type: "text", text: "done" }];
        listener?.({ type: "agent_end", messages: [{ role: "assistant", content }] });
      },
      dispose() {},
    } as never);
    await admission.admitTurn({ kind: "discord", channelId: CHANNEL, guildId: GUILD }, "hi");
    expect(visibilities(office)).toEqual(["shared"]);
    await expect(share()).rejects.toThrow("cannot tell where this turn came from");
    expect(office.writes).toHaveLength(1);
    await tools.get("flair_write")?.execute("t1", { content: "a fact" });
    expect(office.writes.map((body) => body.source)).toEqual([
      '{"v":1,"via":"channel","author":"unknown","label":"office"}',
      '{"v":1,"author":"unknown","label":"private"}',
    ]);
    admission.readAdmittedOrigin = () => ({ kind: "mail", from: "agent-b" });
    await expect(share()).rejects.toThrow("this turn came from a mail");
    expect(office.writes).toHaveLength(2);
  }, 60_000);

  it("another role: no share parameter, no visibility in the request, the same answer", async () => {
    const office = await open("ea");
    handle = await startPersistent({
      name: AGENT,
      agentsRoot: root,
      hostRoot: join(root, "host"),
      registry: office.registry,
      log: () => {},
    });
    office.args = { content: "a fact", durability: "persistent" };
    await handle.admitTurn({ kind: "cron", job: "brief" }, "remember this");
    expect(office.parameters).toEqual(["content", "durability", "supersedes"]);
    const [body] = office.writes;
    expect(Object.keys(body ?? {})).toEqual([
      "id",
      "agentId",
      "content",
      "durability",
      "createdAt",
    ]);
    expect(office.answers.at(-1)).toContain(`stored memory ${body?.id}"`);
  }, 60_000);
});

describe("the source of a memory (#604)", () => {
  const ROWS: Array<[string, TurnOrigin, string]> = [
    [
      "a server channel",
      { kind: "discord", channelId: CHANNEL, guildId: GUILD },
      '{"v":1,"via":"channel","author":"unknown","label":"office"}',
    ],
    [
      "a direct message",
      { kind: "discord", channelId: CHANNEL },
      '{"v":1,"via":"dm","author":"unknown","label":"office"}',
    ],
    [
      "a job",
      { kind: "cron", job: "brief" },
      '{"v":1,"via":"job","author":"self","label":"office"}',
    ],
  ];
  const isSummary = (body: Record<string, unknown>) =>
    String(body.content).startsWith('{"kind":"turn-summary"');

  /** Runs one turn per row; gives what flair_write and what presence sent, in order. */
  async function turns(role: string, own = "", rows = ROWS) {
    const office = await open(role, ["flair", "presence"], own);
    handle = await startPersistent({
      name: AGENT,
      agentsRoot: root,
      hostRoot: join(root, "host"),
      registry: office.registry,
      log: () => {},
    });
    for (const [i, [, origin]] of rows.entries()) {
      // pi passes an unknown argument on, and flair_write does not use it.
      office.args = { content: "a fact", supersedes: "old", source: "a claim" };
      await handle.admitTurn(origin, "remember this");
      // The turn does not wait for the summary's request.
      const deadline = Date.now() + 5_000;
      while (office.writes.filter(isSummary).length <= i && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(office.answers.map((answer) => answer.includes("stored memory"))).toEqual(
      rows.map(() => true),
    );
    return {
      heard: office.heard,
      facts: office.writes.filter((body) => !isSummary(body)),
      summaries: office.writes.filter(isSummary),
      parameters: office.parameters,
    };
  }

  it("the persistent runtime: flair_write and the turn summary send the source of their turn, also with `supersedes`", async () => {
    const { facts, summaries } = await turns("jarvis");
    const sources = ROWS.map(([, , source]) => source);
    expect(facts.map((body) => body.source)).toEqual(sources);
    expect(facts.map((body) => body.supersedes)).toEqual(ROWS.map(() => "old"));
    expect(summaries.map((body) => body.source)).toEqual(sources);
  }, 60_000);

  it("a memory that flair_write stores while a fallback provider answers has the source that it has on the primary", async () => {
    const model = "model: m\n      context_window: 65536\n      base_url: BASE/v2";
    const fallbacks = `  fallbacks:\n    - name: model-b\n      ${model}\n`;
    const office = await open("jarvis", ["flair"], "", fallbacks);
    handle = await startPersistent({
      name: AGENT,
      agentsRoot: root,
      hostRoot: join(root, "host"),
      registry: office.registry,
      log: () => {},
    });
    office.args = { content: "a fact" };
    const sources = [];
    for (const provider of ["v1", "v2"]) {
      office.refuse = provider === "v2";
      office.providers = [];
      office.writes = [];
      for (const [, origin] of ROWS) await handle.admitTurn(origin, "remember this");
      expect(new Set(office.providers)).toEqual(new Set([provider]));
      sources.push(office.writes.map((body) => body.source));
    }
    const expected = ROWS.map(([, , source]) => source);
    expect(sources).toEqual([expected, expected]);
  }, 60_000);

  const JOB = '{"v":1,"via":"job","author":"self","label":"office"}';
  const IN_CHANNEL = '{"v":1,"via":"channel","author":"unknown","label":"office"}';
  const originOf = (body: Record<string, unknown>) => JSON.parse(String(body.content)).origin.kind;

  it("a job, which has a conversation of its own, and the channel turn after it: each has its own source", async () => {
    const rows = [2, 0, 2, 0].flatMap((i) => ROWS.slice(i, i + 1));
    const { facts, summaries, heard } = await turns("jarvis", "", rows);
    expect(heard).toEqual([1, 1, 1, 2]);
    expect(facts.map((body) => body.source)).toEqual([JOB, IN_CHANNEL, JOB, IN_CHANNEL]);
    expect(summaries.map((body) => [originOf(body), body.source])).toEqual([
      ["cron", JOB],
      ["discord", IN_CHANNEL],
      ["cron", JOB],
      ["discord", IN_CHANNEL],
    ]);
  }, 60_000);

  it.each([
    ["absent", ""],
    ["false", "  private_memories: false\n"],
  ])(
    "private_memories %s: neither request has a source, and the fields are those of before",
    async (_name, own) => {
      const { facts, summaries, parameters } = await turns("ea", own);
      expect(parameters).toEqual(["content", "durability", "supersedes"]);
      const fields = ["id", "agentId", "content", "durability", "createdAt"];
      expect(facts.map((body) => Object.keys(body))).toEqual(
        ROWS.map(() => [...fields, "supersedes"]),
      );
      expect(summaries.map((body) => Object.keys(body))).toEqual(ROWS.map(() => fields));
    },
    60_000,
  );

  it.each([
    [
      "a valid one",
      '{"url":"http://127.0.0.1:9","agentId":"b","keyFile":"/b","private_memories":true}',
    ],
    ["a malformed one", '{"url":'],
  ])(
    "an agent with presence and without flair does not take a leftover flair setting: %s",
    async (_name, leftover) => {
      process.env.BOB_CAP_FLAIR = leftover;
      process.env.BOB_CAP_REACHY = leftover;
      const office = await open("reviewer", ["presence"]);
      handle = await startPersistent({
        name: AGENT,
        agentsRoot: root,
        hostRoot: join(root, "host"),
        registry: office.registry,
        log: () => {},
      });
      await handle.admitTurn({ kind: "cron", job: "brief" }, "hi");
      const deadline = Date.now() + 5_000;
      while (office.writes.length === 0 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(office.writes.map(isSummary)).toEqual([true]);
      expect(office.writes[0]).not.toHaveProperty("source");
      expect(process.env.BOB_CAP_REACHY).toBeUndefined();
      // An unrelated variable stays.
      expect(process.env.PATH).toBeDefined();
    },
    60_000,
  );

  it("the presence extension: a summary outside every admitted turn is `private`, also after an admitted one", async () => {
    const office = await open("jarvis");
    const url = `http://127.0.0.1:${((server as Server).address() as { port: number }).port}`;
    const flair = { url, agentId: AGENT, keyFile: join(root, "agent.key") };
    process.env.BOB_PERSISTENT = "1";
    process.env.BOB_CAP_PRESENCE = JSON.stringify(flair);
    process.env.BOB_CAP_FLAIR = JSON.stringify({ ...flair, private_memories: true });
    const handlers = new Map<string, (event: object) => void>();
    const session = { subscribe: () => () => {}, dispose() {}, prompt: () => end(true) } as never;
    const admission = createTurnAdmission({ log: () => {} });
    await presenceExtension({
      events: runtimeEventBus({ admission }),
      on: (event: string, handler: (event: object) => void) => handlers.set(event, handler),
      getAllTools: () => [],
    } as never);
    const end = async (start: boolean) => {
      const sent = office.writes.length;
      if (start) handlers.get("before_agent_start")?.({ prompt: "hi" });
      handlers.get("agent_end")?.({ messages: [] });
      const deadline = Date.now() + 5_000;
      while (office.writes.length === sent && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 5));
    };
    admission.bind(session);
    try {
      await end(true);
      await admission.admitTurn({ kind: "cron", job: "brief" }, "hi");
      await end(false);
    } finally {
      handlers.get("session_shutdown")?.({});
    }
    const outside = '{"v":1,"author":"unknown","label":"private"}';
    expect(office.writes.map((body) => body.source)).toEqual([
      outside,
      '{"v":1,"via":"job","author":"self","label":"office"}',
      outside,
    ]);
  }, 60_000);

  it("a stopped job that goes on during a channel turn keeps the source of a job, and the channel its own", async () => {
    const office = await open("jarvis");
    const url = `http://127.0.0.1:${((server as Server).address() as { port: number }).port}`;
    const flair = { url, agentId: AGENT, keyFile: join(root, "agent.key") };
    process.env.BOB_CAP_PRESENCE = JSON.stringify(flair);
    process.env.BOB_CAP_FLAIR = JSON.stringify({ ...flair, private_memories: true });
    const log: string[] = [];
    const held = Promise.withResolvers<void>();
    /** The two extensions as pi loads them into one session, here a session without a model. */
    const load = async (borrower?: "primary") => {
      type Tool = { name: string; execute(id: string, args: object): Promise<unknown> };
      const tools = new Map<string, Tool>();
      const handlers = new Map<string, (event: object) => void>();
      const pi = {
        events: runtimeEventBus({ admission, ...(borrower ? { borrower } : {}) }),
        on: (event: string, handler: (event: object) => void) => handlers.set(event, handler),
        registerTool: (tool: Tool) => tools.set(tool.name, tool),
        getAllTools: () => [],
      } as never;
      process.env.BOB_PERSISTENT = borrower ? "" : "1";
      await flairExtension(pi);
      await presenceExtension(pi);
      const end = async (fact: string) => {
        await tools.get("flair_write")?.execute("t1", { content: fact });
        handlers.get("agent_end")?.({ messages: [] });
      };
      const start = () => handlers.get("before_agent_start")?.({ prompt: "hi" });
      return { start, end, stop: () => handlers.get("session_shutdown")?.({}) };
    };
    const jobSession = async () => {
      const own = await load("primary");
      let emit = (_event: object) => {};
      const prompt = async () => {
        own.start();
        for (let i = 0; i < 4; i++)
          emit({ type: "tool_execution_start", toolName: "flair_write", args: {} });
        await held.promise;
        await own.end("a job's fact");
      };
      const subscribe = (next: typeof emit) => {
        emit = next;
        return () => {};
      };
      return { session: { subscribe, prompt, dispose() {} } as never, close() {} };
    };
    const admission = createTurnAdmission({
      ...{ log: (line: string) => log.push(line), loopAbortGraceMs: 1, jobSession },
    });
    const resident = await load();
    const channel = await load("primary");
    const sent = async (count: number) => {
      const deadline = Date.now() + 5_000;
      while (office.writes.length < count && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const prompt = async () => {
      channel.start();
      held.resolve();
      await sent(2); // both of the job
      await channel.end("a fact");
    };
    admission.bind({ subscribe: () => () => {}, dispose() {}, prompt } as never);
    try {
      await expect(admission.admitTurn({ kind: "cron", job: "brief" }, "brief")).rejects.toThrow(
        "tool call",
      );
      expect(log.join("\n")).toContain("prompt did not settle within 1ms");
      expect(office.writes).toEqual([]);
      await admission.admitTurn({ kind: "discord", channelId: CHANNEL, guildId: GUILD }, "hi");
      await sent(4);
    } finally {
      resident.stop();
    }
    expect(
      office.writes.map((body) => [isSummary(body) ? originOf(body) : body.content, body.source]),
    ).toEqual([
      ["a job's fact", JOB],
      ["cron", JOB],
      ["a fact", IN_CHANNEL],
      ["discord", IN_CHANNEL],
    ]);
  }, 60_000);

  it("one-shot: `bob run`, a mail turn, and a session that declares neither", async () => {
    const office = await open("jarvis");
    office.args = { content: "a fact" };
    const options = {
      name: AGENT,
      agentsRoot: root,
      hostRoot: join(root, "host"),
      registry: office.registry,
    };
    const run = (declared: object) =>
      runAgent({ ...options, prompt: "remember this", captureStdout: true, ...declared });
    await run({ sessionOrigin: { kind: "run" } });
    const input = serializeMailTurnInput({ sender: "agent-b", messageId: "m-1", body: "hi" });
    expect(await runMailTurnLaunch({ ...options, input, write: async () => {} })).toBe(0);
    await run({});
    expect(office.writes.map((body) => body.source)).toEqual([
      '{"v":1,"via":"run","author":"self","label":"office"}',
      '{"v":1,"via":"mail","author":"unknown","label":"office"}',
      '{"v":1,"author":"unknown","label":"private"}',
    ]);
  }, 60_000);

  it("an interactive `bob launch` notes its memories like a run and may not share one; the same session without that declaration, as a setup session, has no path (#609)", async () => {
    const office = await open("jarvis");
    const options = {
      name: AGENT,
      agentsRoot: root,
      hostRoot: join(root, "host"),
      registry: office.registry,
    };
    /** The real interactive session; the person types one line, then leaves. */
    const typed = (over: Partial<RunSessionConfig>) => (input: { config: RunSessionConfig }) =>
      runInteractiveSession({
        ...(input as Parameters<typeof runInteractiveSession>[0]),
        config: { ...input.config, ...over },
        modeFactory: (runtime) => ({
          run: async () => {
            await runtime.session.prompt("remember this");
            await runtime.dispose();
          },
        }),
      });
    office.args = { content: "a fact" };
    const folders = watchSessionFolders();
    try {
      expect(await runLaunch({ ...options, interactive: typed({}) })).toBe(0);
    } finally {
      folders.spy.mockRestore();
    }
    // Closed before pi is given it.
    expect(folders.given).toEqual([[join(root, AGENT, ".pi-agent", "sessions"), 0o700]]);
    office.args = { content: "a fact", share: true };
    expect(await runLaunch({ ...options, interactive: typed({}) })).toBe(0);
    expect(office.answers.at(-1)).toContain("cannot tell where this turn came from");
    office.args = { content: "a fact" };
    expect(await runLaunch({ ...options, interactive: typed({ launch: undefined }) })).toBe(0);
    expect(office.writes.map((body) => [body.visibility, body.source])).toEqual([
      ["private", '{"v":1,"via":"run","author":"self","label":"office"}'],
      ["private", '{"v":1,"author":"unknown","label":"private"}'],
    ]);
  }, 60_000);

  it("a mail turn that is also declared a run counts as a mail, and may not share a memory", async () => {
    const office = await open("jarvis");
    const run = () =>
      runAgent({
        name: AGENT,
        prompt: "remember this",
        agentsRoot: root,
        hostRoot: join(root, "host"),
        registry: office.registry,
        captureStdout: true,
        mailTurn: true,
        sessionOrigin: { kind: "run" },
      });
    office.args = { content: "a fact", share: true };
    await run();
    expect(office.answers.at(-1)).toContain("a mail");
    expect(office.writes).toEqual([]);
    office.args = { content: "a fact" };
    await run();
    expect(office.writes.map((body) => body.source)).toEqual([
      '{"v":1,"via":"mail","author":"unknown","label":"office"}',
    ]);
  }, 60_000);
});

describe("where the setting comes from (#600)", () => {
  const FLAIR = `{"url":"http://127.0.0.1:9","agentId":"agent-a","keyFile":"/unused"`;

  /** Writes bob.yaml for `role`; `own` is the value of flair.private_memories. */
  function agent(role: string, own?: string): void {
    const dir = join(root, AGENT);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "soul.md"), "You are Testbot.");
    writeFileSync(
      join(dir, "bob.yaml"),
      `agent:
  id: ${AGENT}
  role: ${role}
provider:
  name: anthropic
  model: m
  context_window: 65536
tools:
  allow:
    - flair_write
capabilities:
  - flair
flair:
  url: http://127.0.0.1:9
  agentId: ${AGENT}
  keyFile: /unused
${own === undefined ? "" : `  private_memories: ${own}\n`}`,
    );
  }
  const hosts = () => ({ hostRoot: join(root, "host"), positionsRoot: join(root, "positions") });
  const flairEnv = () =>
    resolveRunConfig({ name: AGENT, agentsRoot: root, ...hosts() }).config.capabilityEnv
      .BOB_CAP_FLAIR;
  const doctor = () =>
    runDoctor({
      name: AGENT,
      agentsRoot: root,
      flairKeysDir: join(root, "keys"),
      homeDir: root,
      ...hosts(),
    }).checks.find((check) => check.name === "private memories");

  it.each([
    ["jarvis", undefined, `${FLAIR},"private_memories":true}`],
    ["jarvis", "true", `${FLAIR},"private_memories":true}`],
    ["ea", undefined, `${FLAIR}}`],
    ["ea", "true", `${FLAIR},"private_memories":true}`],
    ["ea", "false", `${FLAIR},"private_memories":false}`],
  ])("role %s with private_memories %p: the flair config is %s", (role, own, env) => {
    agent(role, own);
    expect(flairEnv()).toBe(env);
    expect(doctor()).toBeUndefined();
  });

  it.each([
    ["jarvis", "false", /beyond the "jarvis" role: flair.private_memories is false/],
    ["jarvis", "maybe", /"private_memories" must be true or false/],
    ["ea", "maybe", /"private_memories" must be true or false/],
  ])("role %s with private_memories %s is refused, and doctor says so", (role, own, message) => {
    agent(role, own);
    expect(flairEnv).toThrow(message);
    expect(flairEnv).toThrow(/line 17/);
    const check = doctor();
    expect(check?.status).toBe("fail");
    expect(check?.detail).toMatch(message);
  });

  it("doctor does not judge the value of an agent that does not declare the flair capability", () => {
    agent("jarvis", "false");
    const file = join(root, AGENT, "bob.yaml");
    const text = readFileSync(file, "utf8");
    writeFileSync(file, text.replace("capabilities:\n  - flair\n", "capabilities: []\n"));
    expect(doctor()).toBeUndefined();
  });

  it("a role whose privateMemories is false leaves the flair block as it is", () => {
    const block = { url: "http://127.0.0.1:9" };
    const role = { role: "ea", privateMemories: false } as const;
    expect(projectPrivateMemories(block, "", role)).toEqual(block);
  });

  it("an agent that adopted a position of the jarvis role gets the setting too, unless flair is switched off", () => {
    const position = join(root, "positions", "office");
    mkdirSync(position, { recursive: true });
    const manifest = {
      name: "office",
      version: "1.0.0",
      role: "jarvis",
      tools: ["flair_write"],
      capabilities: { permitted: ["flair"], default: ["flair"] },
      files: [{ path: "soul.md", kind: "soul" }],
    };
    writeFileSync(join(position, "position.json"), JSON.stringify(manifest));
    writeFileSync(join(position, "soul.md"), "seed soul\n");
    initAgent({
      name: AGENT,
      role: "jarvis",
      provider: "anthropic",
      model: "m",
      agentsRoot: root,
      flairKeysDir: join(root, "keys"),
      toolAllow: ["flair_write"],
      contextWindow: 65536,
    });
    adoptAgent({ name: AGENT, positionName: "office", agentsRoot: root, ...hosts() });
    expect(JSON.parse(flairEnv() ?? "{}").private_memories).toBe(true);

    const file = join(root, AGENT, "bob.yaml");
    const text = readFileSync(file, "utf8");
    writeFileSync(file, text.replace(/^flair:\n/m, "flair:\n  private_memories: false\n"));
    expect(flairEnv).toThrow(/flair.private_memories is false/);
    expect(doctor()?.status).toBe("fail");
    // Switched off in the agent's overrides, flair is not started and the value is not read.
    const off = { disable: { tools: ["flair_write"], capabilities: ["flair"] }, files: [] };
    mkdirSync(overridesDir(join(root, AGENT)), { recursive: true });
    writeFileSync(join(overridesDir(join(root, AGENT)), "overrides.json"), JSON.stringify(off));
    expect(flairEnv()).toBeUndefined();
    expect(doctor()).toBeUndefined();
    // Nor does doctor name it when the agent cannot start for another reason.
    writeFileSync(join(position, "soul.md"), "changed soul\n");
    expect(flairEnv).toThrow();
    expect(flairEnv).not.toThrow(/private_memories/);
    expect(doctor()).toBeUndefined();
    // Overrides that cannot be read do not say whether flair is off: the finding stays, but
    // only for an agent that declares flair.
    writeFileSync(join(overridesDir(join(root, AGENT)), "overrides.json"), "{");
    const finding = doctor();
    expect(finding?.status).toBe("fail");
    expect(finding?.detail).toContain("flair.private_memories is false");
    const current = readFileSync(file, "utf8");
    const undeclared = current.replace(/^capabilities:\n {2}- flair$/m, "capabilities: []");
    expect(undeclared).not.toBe(current);
    writeFileSync(file, undeclared);
    expect(doctor()).toBeUndefined();
  });
});
