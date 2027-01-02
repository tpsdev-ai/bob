// bob#234 — each admitted Discord channel, thread and ordinary direct message has a
// conversation of its own, and so has a scheduled job's run.
//
// Real: the persistent runtime from the BUILD (so the runtime and the capabilities pi
// loads share bob's modules, as in production), its own session factory, pi's sessions,
// the discord and presence capabilities, the work capability in one test, and the
// session files. Not real: the model providers (OpenAI-compatible servers on 127.0.0.1
// that keep each request) and Discord's client and Flair's (their methods are replaced).
// `fire` stands in for the scheduler; `tick` calls the callback that the real scheduler
// gave its timer.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { DiscordJsClient } from "../../dist/capabilities/discord/discord-js-client.js";
import { FlairHttpClient } from "../../dist/capabilities/flair/client.js";
import { startCronScheduler } from "../../dist/shell/cron.js";
import { applyModelScaffold } from "../../dist/shell/models.js";
import { defaultPersistentFactory, startPersistent } from "../../dist/shell/persistent.js";
import { ProviderRefusedError } from "../../dist/shell/provider-refusal.js";
import { loadProviderRegistry } from "../../dist/shell/provider-registry.js";
import type { DiscordMessage } from "../../src/shell/discord-types.js";
import type { PersistentHandle, RunPersistentOptions } from "../../src/shell/persistent.js";
import type { RunSession, RunSessionConfig } from "../../src/shell/run.js";
import type { TurnAdmission } from "../../src/shell/turn-admission.js";
import {
  mailRecord,
  signTestEnvelope,
  testKey,
  writeRecord,
} from "../capabilities/tps-mail/helpers.js";
import { watchSessionFolders } from "./session-folder-watch.js";

const CHANNEL = "111";
const OTHER_CHANNEL = "222";
const DM = "333";
// A thread is a channel of its own in Discord, with a channel id and the server's id.
const THREAD = "444";
const GUILD = "77777777777777777";
const NOTICES = "44444444444444444";
const NOTE = "BOB WHAT REMAINS";
const NOT_STARTED = "I can't answer right now. Something went wrong on my side.";
// With this interval no beat of the beacon is due within a test run.
const BEACON_MS = 2_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

type From = "a" | "b" | "c";
interface Ask {
  from: From;
  model: string;
  body: string;
  /** The messages without the system prompt. */
  talk: string;
  system: string;
  tools: string;
  /** The text of the last user message. */
  user: string;
  last: string;
  summary: boolean;
  /** The word of the place whose turn the test started last; "" for a turn without one. */
  word: string;
}
type Answer =
  | string
  | number
  | "silent"
  | "empty" // no text and no output tokens: bob asks again
  | { call: string; args: object; tokens?: number }
  | { text: string; tokens: number };

const servers: Server[] = [];
const handles: PersistentHandle[] = [];
const spies: Array<{ mockRestore(): void }> = [];
let root: string;
let savedTmp: string | undefined;
let asks: Ask[];
let reply: (ask: Ask) => Answer | Promise<Answer>;
let nowMs: number;
let logs: string[];
let runaway: boolean;
let posts: Array<{ channelId: string; text: string }>;
/** Each post and each read: whether the connected client did it, and the text or channel. */
let used: Array<[boolean, string]>;
let connected: object | undefined;
let postFails: boolean;
/** While set, a post waits for it. */
let sending: Promise<void> | undefined;
/** The admitted origin of each call of a session's stream function. */
let origins: string[];
/** The place's word of the turn that the test started last (`sayIn`). */
let expected: string;
/** The requests with the word of another place, checked in afterEach. */
let foreign: string[];
let inbound: (message: DiscordMessage) => void;
let clients: number;
let connects: number;
let beats: Array<Record<string, unknown>>;
let beating: Promise<void> | undefined;
let summaries: Array<{ origin: unknown; turns: number; toolCalls: unknown }>;
let events: string[];
let onBuild: (config: RunSessionConfig) => void;
let onBuilt: (session: RunSession) => void;
let fire: (job: string, prompt: string) => Promise<void>;
let tick: () => void;

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((block) => (block as { text?: string }).text ?? "").join("")
      : "";

const chunk = (delta: unknown, finish: string | null, usage?: unknown) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }], usage })}\n\n`;
const said = (delta: object, tokens: number, finish: string) =>
  `${chunk({ role: "assistant", ...delta }, null)}${chunk({}, finish, { prompt_tokens: tokens, completion_tokens: 5, total_tokens: tokens + 5 })}data: [DONE]\n\n`;

async function provider(from: From): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (part) => {
      body += part;
    });
    req.on("end", async () => {
      const { model, messages, tools } = JSON.parse(body) as {
        model: string;
        messages: Array<{ role: string; content: unknown }>;
        tools?: unknown;
      };
      const isSystem = ({ role }: { role: string }) => role === "system" || role === "developer";
      const talk = messages.filter((message) => !isSystem(message));
      const ask: Ask = {
        from,
        model,
        body,
        talk: JSON.stringify(talk),
        system: JSON.stringify(messages.filter(isSystem)),
        tools: JSON.stringify(tools),
        user: textOf(talk.filter(({ role }) => role === "user").at(-1)?.content),
        last: talk.at(-1)?.role ?? "",
        summary: body.includes("You are a context summarization assistant"),
        word: expected,
      };
      asks.push(ask);
      const others = wordsIn(body).filter((word) => word !== expected);
      if (others.length > 0) foreign.push(`${others.join()} in a turn of ${expected || "none"}`);
      events.push(`ask ${from}`);
      // A run without an end stops here, and afterEach fails its test.
      if (asks.length > 60) runaway = true;
      const answer = runaway ? 400 : await reply(ask);
      if (answer === "silent") return;
      if (typeof answer === "number") {
        res.writeHead(answer, { "content-type": "application/json", "retry-after": "7" });
        res.end(JSON.stringify({ error: { type: "usage_limit_reached", message: "refused" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (answer === "empty") {
        res.end(`${chunk({}, "stop")}data: [DONE]\n\n`);
        return;
      }
      if (typeof answer === "object" && "call" in answer) {
        const call = { name: answer.call, arguments: JSON.stringify(answer.args) };
        const tool_calls = [{ index: 0, id: `t${asks.length}`, type: "function", function: call }];
        res.end(said({ content: "", tool_calls }, answer.tokens ?? 100, "tool_calls"));
      } else {
        const { text, tokens } =
          typeof answer === "string" ? { text: answer, tokens: 100 } : answer;
        res.end(said({ content: text }, tokens, "stop"));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
}

interface Setup {
  /** How many further providers are listed. */
  fallbacks?: 0 | 1 | 2;
  capabilities?: string[];
  tools?: string[];
  /** The `--model` of the running agent. */
  model?: string;
  /** Gives the tps-mail consumer one mail, and this for the key of its sender. */
  mailKey?: () => Promise<null>;
  /** How many conversations are kept, instead of sixteen. */
  limit?: number;
}

async function start(setup: Setup = {}): Promise<PersistentHandle> {
  const names = ["agent-a", "agent-b", "agent-c"];
  const bases = [await provider("a"), await provider("b"), await provider("c")];
  const fallbacks = [1, 2].slice(0, setup.fallbacks ?? 0).map(
    (index) => `    - name: ${names[index]}
      model: model-${names[index]?.at(-1)}
      context_window: 49152
      base_url: ${bases[index]}
`,
  );
  const mail =
    setup.mailKey === undefined
      ? ""
      : `tps-mail:
  inbox: ${join(root, "inbox")}
  senders:
    - agent-d
flair:
  url: http://127.0.0.1:9
  agentId: agent-a
  keyFile: ${join(root, "none.key")}
`;
  if (mail !== "") {
    const fields = { from: "agent-d", to: "agent-a", body: "a mail", messageId: "m1" };
    writeRecord(join(root, "inbox"), "1.json", mailRecord(signTestEnvelope(fields, testKey())));
  }
  const dir = join(root, "agent-a");
  for (const folder of [join(dir, "work"), join(dir, ".pi-agent")])
    mkdirSync(folder, { recursive: true });
  mkdirSync(join(dir, ".pi-agent", "sessions"), { recursive: true });
  chmodSync(join(dir, ".pi-agent", "sessions"), 0o755);
  writeFileSync(join(dir, "soul.md"), "You are Testbot.");
  writeFileSync(join(root, "bot.token"), "synthetic");
  for (const n of [1, 2, 3])
    writeFileSync(join(dir, "work", `big${n}.txt`), `BIG${n} ${`${"x".repeat(99)}\n`.repeat(450)}`);
  const rows = names.map(
    (name, index) => `  - id: ${name}
    aliases: []
    runtime: ${name}-runtime
    auth: bob/none
    endpoint: ${bases[index]}
    api: openai-completions
    override: {}
    request: { idleTimeoutMs: 1000, totalTimeoutMs: 0, maxRetries: 0 }
    budget: { maxOutputTokens: 4096, reasoning: off }
`,
  );
  writeFileSync(join(root, "providers.yaml"), `version: 1\nproviders:\n${rows.join("")}`);
  writeFileSync(
    join(dir, "bob.yaml"),
    `agent:
  id: agent-a
  role: ea
provider:
  name: agent-a
  model: model-a
  context_window: 65536
  max_output_tokens: 2048
  base_url: ${bases[0]}
  models:
    - id: model-x
      context_window: 81920
      max_output_tokens: 3072
${fallbacks.length > 0 ? `  notice_channel: "${NOTICES}"\n  fallbacks:\n${fallbacks.join("")}` : ""}session:
  compaction_threshold: 0.5
tools:
  allowResidentWeb: false
  allow:
    - discord_reply
capabilities:
${(setup.capabilities ?? ["discord", "presence"]).map((name) => `  - ${name}\n`).join("")}cron:
  - name: job-a
    schedule: "0 6 * * *"
    prompt: "a duty"
discord:
  tokenFile: ${join(root, "bot.token")}
  channelIds:
${[CHANNEL, OTHER_CHANNEL, DM, THREAD, NOTICES].map((id) => `    - "${id}"\n`).join("")}presence:
  url: http://127.0.0.1:9
  agentId: agent-a
  keyFile: ${join(root, "none.key")}
  beaconIntervalMs: ${BEACON_MS}
${mail}`,
  );
  const registry = loadProviderRegistry({ path: join(root, "providers.yaml") });
  applyModelScaffold("agent-a", root, registry);
  if (setup.model !== undefined) {
    // The scaffold leaves out the primary's other models.
    const path = join(dir, ".pi-agent", "models.json");
    const known = JSON.parse(readFileSync(path, "utf8"));
    const { models } = known.providers["agent-a-runtime"];
    models.push({ ...models[0], id: setup.model, name: setup.model });
    writeFileSync(path, JSON.stringify(known));
  }
  const real = defaultPersistentFactory(registry);
  const handle = (await startPersistent({
    name: "agent-a",
    agentsRoot: root,
    hostRoot: join(root, "host"),
    registry,
    ...(setup.model !== undefined ? { model: setup.model } : {}),
    log: (line: string) => logs.push(line),
    providerNow: () => new Date(nowMs),
    mailHome: root,
    ...(setup.limit === undefined ? {} : { maxConversations: setup.limit }),
    ...(setup.mailKey === undefined ? {} : { mailConsumer: { resolveKey: setup.mailKey } }),
    cronSchedulerFactory: ((deps: Parameters<typeof startCronScheduler>[0]) => {
      fire = (name, prompt) => {
        expected = "";
        return deps.fire({ name, schedule: "0 6 * * *", prompt });
      };
      const setTimer = (run: () => void) => {
        tick = run;
        return 0 as never;
      };
      return startCronScheduler({ ...deps, setTimer, clearTimer: () => {} });
    }) as unknown as RunPersistentOptions["cronSchedulerFactory"],
    sessionFactory: async (config: RunSessionConfig) => {
      if (config.persistent === true) {
        // No role allows this mix; the other sessions are built from the same config.
        config.tools = setup.tools ?? ["read", "discord_reply", "discord_react"];
        config.excludeTools = [];
      }
      onBuild(config);
      const session: RunSession = await real(config);
      const { agent } = session as unknown as {
        agent: { streamFunction(...args: unknown[]): unknown };
      };
      const [send, own] = [agent.streamFunction, origins];
      agent.streamFunction = (...args) => {
        own.push(config.turnAdmission?.readAdmittedOrigin()?.kind ?? "none");
        return send(...args);
      };
      const kind = config.borrower ?? "resident";
      events.push(`build ${kind}`);
      const dispose = session.dispose.bind(session);
      session.dispose = () => {
        events.push(`dispose ${kind}`);
        dispose();
      };
      onBuilt(session);
      return session;
    },
  })) as unknown as PersistentHandle;
  handles.push(handle);
  return handle;
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Somebody writes to the bot, in a server channel or a DM; resolves with the bot's answer
 *  there. `word` is what `sayIn` expects in the turn's requests. */
async function say(channelId: string, text: string, word = ""): Promise<string> {
  const before = posts.length;
  expected = word;
  const answer = () => posts.slice(before).find((post) => post.channelId === channelId);
  inbound({
    id: String(1000 + before),
    channelId,
    ...(channelId === DM ? {} : { guildId: GUILD }),
    authorId: "9",
    authorName: "Person",
    content: `<@1> ${text}`,
    mentions: { botUserId: "1", users: {}, roles: {}, channels: {} },
    mentionsBot: true,
  });
  await until(() => answer() !== undefined, `an answer to ${text}`);
  return answer()?.text ?? "";
}

const sessionFiles = (): string[] =>
  (readdirSync(join(root, "agent-a", ".pi-agent"), { recursive: true }) as string[])
    .filter((name) => name.startsWith("sessions") && name.endsWith(".jsonl"))
    .map((name) => readFileSync(join(root, "agent-a", ".pi-agent", name), "utf8"));

const count = (text: string, part: string) => text.split(part).length - 1;
/** The requests whose last user message has this text. */
const askedWith = (text: string) => asks.filter(({ user }) => user.includes(text));
const only = <T>(list: T[]): T => {
  expect(list).toHaveLength(1);
  return list[0] as T;
};
/** After a tool result the model ends the turn; POST:<text> posts, else `text` answers. */
const posting =
  (text = "fine", channelId = CHANNEL) =>
  ({ user, last }: Ask): Answer => {
    const [, wanted] = user.split("POST:");
    return wanted !== undefined && last === "user"
      ? { call: "discord_reply", args: { channelId, text: wanted } }
      : text;
  };
const inServer = (channelId: string) => ({ kind: "discord", channelId, guildId: GUILD }) as const;

// What somebody says in a place, and what the model answers there, has the place's word.
const WORDS: Record<string, string> = {
  [CHANNEL]: "word-one",
  [OTHER_CHANNEL]: "word-two",
  [DM]: "word-dm",
  [THREAD]: "word-thread",
};
const PLACES = [CHANNEL, DM, THREAD, OTHER_CHANNEL];
const wordsIn = (text: string) => Object.values(WORDS).filter((word) => text.includes(word));
const echo = ({ user }: Ask) => `answered ${wordsIn(user).join()}`;
const sayIn = (place: string, text: string) => say(place, `${WORDS[place]} ${text}`, WORDS[place]);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-jobs-234-"));
  // The work capability keeps a command's output there until the process ends.
  savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = root;
  nowMs = Date.now();
  [asks, posts, beats, summaries, events] = [[], [], [], [], []];
  [logs, used, connected] = [[], [], undefined];
  [clients, connects, postFails, runaway] = [0, 0, false, false];
  [sending, origins] = [undefined, []];
  [expected, foreign] = ["", []];
  beating = undefined;
  reply = () => "fine";
  onBuild = () => {};
  onBuilt = () => {};
  const replace = (target: object, name: string, work: unknown) =>
    spies.push(spyOn(target as never, name as never).mockImplementation(work as never));
  const discord = DiscordJsClient.prototype;
  const handlers = new Map<object, typeof inbound>();
  replace(discord, "on", function (this: object, _event: string, handler: typeof inbound) {
    clients += 1;
    handlers.set(this, handler);
  });
  replace(discord, "connect", async function (this: object) {
    connects += 1;
    connected = this;
    inbound = handlers.get(this) as typeof inbound;
  });
  replace(discord, "disconnect", async () => {});
  replace(discord, "sendTyping", async () => {});
  replace(discord, "react", async () => {});
  replace(discord, "reply", async function (this: object, channelId: string, text: string) {
    used.push([this === connected, text]);
    if (postFails) throw new Error("rest failed");
    await sending;
    posts.push({ channelId, text });
    return { messageId: `m${posts.length}` };
  });
  replace(discord, "fetchRecent", async function (this: object, channelId: string) {
    used.push([this === connected, channelId]);
    const mentions = { botUserId: "1", users: {}, roles: {}, channels: {} };
    const author = { authorId: "9", authorName: "Person" };
    return [{ id: "7", channelId, ...author, content: "read-text", mentions, mentionsBot: false }];
  });
  replace(FlairHttpClient.prototype, "presenceBeat", async (beat: Record<string, unknown>) => {
    beats.push(beat);
    await beating;
  });
  replace(FlairHttpClient.prototype, "write", async (content: string) => {
    summaries.push(JSON.parse(content));
    return { id: "s" };
  });
});
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.shutdown();
  while (spies.length > 0) spies.pop()?.mockRestore();
  while (servers.length > 0) {
    const server = servers.pop();
    server?.closeAllConnections();
    server?.close();
  }
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  rmSync(root, { recursive: true, force: true });
  expect(runaway).toBe(false);
  expect(origins.filter((kind) => kind !== "discord" && kind !== "cron")).toEqual([]);
  expect(foreign).toEqual([]);
});

describe("what a channel, a thread and a DM are sent (#234)", () => {
  it.each([
    ["on the primary", "a"],
    ["on a fallback provider", "b"],
  ])(
    "their own words and answers, and nothing that was said in another place, %s",
    async (_where, from) => {
      await start({ fallbacks: 1 });
      reply = (ask) => (ask.from === from ? echo(ask) : 429);
      if (from === "b") {
        await say(CHANNEL, "warm-up"); // the primary refuses here, and gets none of the turns below
        asks.length = 0;
      }
      for (const round of ["first", "second"])
        for (const place of PLACES)
          expect(await sayIn(place, round)).toBe(`answered ${WORDS[place]}`);
      expect(asks.map((ask) => ask.from)).toEqual(Array(8).fill(from));
      for (const [n, { body, talk }] of asks.entries()) {
        const word = WORDS[PLACES[n % 4] as string] as string;
        expect(wordsIn(body)).toEqual([word]);
        expect(count(talk, word)).toBe(n < 4 ? 1 : 3);
      }
    },
    30_000,
  );

  it("the same while the primary goes and comes back, with refused questions, a refused probe and an empty answer", async () => {
    await start({ fallbacks: 1 });
    let [down, blank] = [false, false];
    reply = (ask) => {
      if (ask.from === "a" && down) return 429;
      if (!blank) return echo(ask);
      blank = false;
      return "empty";
    };
    const round = async (text: string, places: string[]) => {
      for (const place of places) await sayIn(place, text);
      return asks.splice(0).map((ask) => {
        // Each request, the refused, the repeated and the moved one, has its own place's word.
        expect(wordsIn(ask.user)).toEqual([ask.word]);
        expect(wordsIn(ask.body)).toEqual([ask.word]);
        return ask;
      });
    };
    const three = [CHANNEL, OTHER_CHANNEL, DM];
    blank = true;
    expect(await round("first", three)).toHaveLength(4);
    down = true;
    const second = await round("second", three);
    expect(second.map(({ from }) => from)).toEqual(["a", "b", "b", "b"]);
    nowMs += 2 * DAY_MS;
    const third = await round("third", [OTHER_CHANNEL, CHANNEL]);
    expect(third.map(({ from }) => from)).toEqual(["a", "b", "b"]);
    for (const { from, talk } of third) expect(talk.includes("second")).toBe(from === "b");
    // One session on the fallback for each place, and the primary's answer closes them all.
    expect(count(events.join(), "build fallback")).toBe(3);
    expect(events).not.toContain("dispose fallback");
    down = false;
    nowMs += 4 * DAY_MS;
    const fourth = await round("fourth", three);
    expect(fourth.map(({ from }) => from)).toEqual(["a", "a", "a"]);
    expect(count(events.join(), "dispose fallback")).toBe(3);
    // Each refused question was taken back in its own session, and the first round is there.
    for (const { talk } of fourth) {
      expect(talk).toContain("first");
      for (const text of ["second", "third"]) expect(talk).not.toContain(text);
    }
  }, 30_000);

  it("a session that cannot be built on the primary fails that turn, and counts against no provider", async () => {
    const lines = spyOn(console, "error");
    spies.push(lines);
    await start({ fallbacks: 1 });
    onBuild = () => {
      throw new Error("bob: no such file");
    };
    expect(await say(CHANNEL, "first")).toBe(NOT_STARTED);
    const reason = "the session for this conversation could not be built: no such file";
    const logged = () => lines.mock.calls.flat().map(String);
    await until(() => logged().some((line) => line.includes(reason)), "the reason in the log");
    expect(asks).toEqual([]);
    onBuild = () => {};
    expect(await say(CHANNEL, "second")).toBe("fine");
    expect(asks.map(({ from }) => from)).toEqual(["a"]);
    // The DM's conversation goes on with the fallback, until the primary is due again and its
    // session cannot be built: bob.yaml does not parse.
    reply = ({ from }) => (from === "a" ? 429 : "from the fallback");
    await say(CHANNEL, "third");
    expect(await say(DM, "fourth")).toBe("from the fallback");
    const refusals = () => logs.filter((line) => line.includes("provider refused")).length;
    const [asked, refused] = [asks.length, refusals()];
    nowMs += 2 * DAY_MS;
    writeFileSync(join(root, "agent-a", "bob.yaml"), "provider: [");
    expect(await say(DM, "fifth")).toBe(NOT_STARTED);
    expect([asks.length, refusals()]).toEqual([asked, refused]);
  }, 30_000);

  it("the words of the channel that was admitted: its id is read once, and one that changes after that opens no other conversation", async () => {
    const handle = await start();
    reply = echo;
    await sayIn(CHANNEL, "first");
    let reads = 0;
    const origin = {
      kind: "discord" as const,
      guildId: GUILD,
      get channelId() {
        reads += 1;
        return reads === 1 ? OTHER_CHANNEL : CHANNEL;
      },
    };
    expected = WORDS[OTHER_CHANNEL] as string;
    await handle.admitTurn(origin, `${expected} second`);
    expect(only(askedWith("second")).talk).not.toContain("first");
    await sayIn(CHANNEL, "third");
    const { talk } = only(askedWith("third"));
    expect(talk).toContain("first");
    expect(talk).not.toContain("second");
    expect(reads).toBe(1);
  }, 30_000);
});

describe("which conversations are kept (#234)", () => {
  const built = () => count(events.join(), "build primary");
  const closed = () => count(events.join(), "dispose primary");

  it("sixteen; with no turn waiting the one idle longest goes, and starts without its history when somebody writes there again", async () => {
    const handle = await start();
    reply = ({ user }) => `REPLY-TO ${user}`;
    const turn = (n: number, text: string) => handle.admitTurn(inServer(String(9000 + n)), text);
    for (let n = 0; n < 16; n += 1) await turn(n, `first-${n}.`);
    await turn(0, "second-0.");
    expect([built(), closed()]).toEqual([16, 0]);
    await turn(16, "first-16.");
    expect([built(), closed()]).toEqual([17, 1]);
    await turn(0, "third-0.");
    expect(only(askedWith("third-0.")).talk).toContain("first-0.");
    expect(closed()).toBe(1);
    await turn(1, "second-1.");
    expect(only(askedWith("second-1.")).talk).not.toContain("first-1.");
    expect([built(), closed()]).toEqual([18, 2]);
  }, 30_000);

  /** Two conversations are kept, of CHANNEL and of OTHER_CHANNEL, and a turn runs in the
   *  second one until `go`. */
  const twoKept = async () => {
    const handle = await start({ limit: 2 });
    const answer = Promise.withResolvers<Answer>();
    reply = ({ user }) => (user.includes("slow") ? answer.promise : "fine");
    await handle.admitTurn(inServer(CHANNEL), "first-one");
    await handle.admitTurn(inServer(OTHER_CHANNEL), "first-two");
    const slow = handle.admitTurn(inServer(OTHER_CHANNEL), "slow");
    await until(() => asks.length === 3, "the slow turn");
    return { handle, slow, go: () => answer.resolve("fine") };
  };

  it("not the one that a queued turn is for, while another is idle", async () => {
    const { handle, slow, go } = await twoKept();
    // CHANNEL's is idle longest when the thread's turn comes, and has one more turn to run.
    const turns = [
      slow,
      handle.admitTurn(inServer(CHANNEL), "between-one"),
      handle.admitTurn(inServer(OTHER_CHANNEL), "between-two"),
      handle.admitTurn(inServer(THREAD), "thread"),
      handle.admitTurn(inServer(CHANNEL), "second-one"),
    ];
    go();
    await Promise.all(turns);
    expect(only(askedWith("second-one")).talk).toContain("first-one");
    expect(closed()).toBe(1);
    await handle.admitTurn(inServer(OTHER_CHANNEL), "second-two");
    expect(only(askedWith("second-two")).talk).not.toContain("first-two");
  }, 30_000);

  it("when queued turns are for all of them, the one idle longest goes, no turn is stuck, and the order stays", async () => {
    const { handle, slow, go } = await twoKept();
    const turns = [
      slow,
      handle.admitTurn(inServer(THREAD), "thread"),
      handle.admitTurn(inServer(CHANNEL), "second-one"),
      handle.admitTurn(inServer(OTHER_CHANNEL), "second-two"),
    ];
    go();
    await Promise.all(turns);
    expect(asks.slice(3).map(({ user }) => user)).toEqual(["thread", "second-one", "second-two"]);
    expect(only(askedWith("second-one")).talk).not.toContain("first-one");
    expect(only(askedWith("second-two")).talk).toContain("first-two");
    expect(built() - closed()).toBe(2);
  }, 30_000);

  it.each([false, true])(
    "both conversations keep their history when the providers refuse for a while (a third place writes in that time: %p)",
    async (third) => {
      let down = false;
      reply = () => (down ? 429 : "fine");
      await start({ fallbacks: 1, limit: 2 });
      await say(CHANNEL, "AMBER remember this");
      await say(OTHER_CHANNEL, "BRICK remember this");
      down = true;
      await say(CHANNEL, "now limited"); // both providers refuse and are marked
      if (third) await say(THREAD, "hello from a third place");
      down = false;
      nowMs += 40 * DAY_MS;
      await say(OTHER_CHANNEL, "what did I say (other)");
      const other = askedWith("what did I say (other)")[0]?.talk ?? "";
      await say(CHANNEL, "what did I say (first)");
      const first = askedWith("what did I say (first)")[0]?.talk ?? "";
      expect([other.includes("BRICK"), first.includes("AMBER")]).toEqual([true, true]);
    },
    30_000,
  );

  it("a conversation whose session could not be built goes first: the next new place then pushes nobody else out", async () => {
    const handle = await start({ limit: 2 });
    await handle.admitTurn(inServer(CHANNEL), "first-one");
    onBuild = () => {
      throw new Error("no");
    };
    await expect(handle.admitTurn(inServer(THREAD), "thread")).rejects.toThrow(
      "could not be built",
    );
    onBuild = () => {};
    await handle.admitTurn(inServer(DM), "later-dm");
    expect(closed()).toBe(0);
    await handle.admitTurn(inServer(CHANNEL), "second-one");
    expect(only(askedWith("second-one")).talk).toContain("first-one");
  }, 30_000);

  it("a turn that no provider can take leaves no place waiting for it, so the one kept longest is the one that goes", async () => {
    await start({ fallbacks: 1, limit: 2 });
    await say(CHANNEL, "AMBER remember this");
    await say(OTHER_CHANNEL, "BRICK remember this");
    // Both providers refuse and are marked; a job run takes no place of its own.
    reply = () => 429;
    await fire("job-a", "job-refused").catch(() => {});
    // A turn for the first place is not sent, and waits nowhere after that.
    const notSent = await say(CHANNEL, "now limited");
    expect(notSent).toContain("I can't answer right now");
    expect(askedWith("now limited")).toEqual([]);
    // Both providers' next try comes.
    nowMs += 40 * DAY_MS;
    reply = () => "fine";
    await say(THREAD, "hello from a thread");
    await say(OTHER_CHANNEL, "what did I say (other)");
    const other = askedWith("what did I say (other)")[0]?.talk ?? "";
    await say(CHANNEL, "what did I say (first)");
    const first = askedWith("what did I say (first)")[0]?.talk ?? "";
    expect([other.includes("BRICK"), first.includes("AMBER")]).toEqual([true, false]);
  }, 30_000);

  it("a turn that no provider can take is not sent when a provider could take it a moment later; the next turn is", async () => {
    const handle = await start({ fallbacks: 1 });
    // Both providers refuse and are marked.
    reply = () => 429;
    await fire("job-a", "job-refused").catch(() => {});
    reply = () => "fine";
    const before = events.length;
    const notSent = await handle
      .admitTurn(inServer(CHANNEL), "now limited", {
        beforeStart: () => {
          nowMs += 40 * DAY_MS; // Both providers' next try comes.
          return null;
        },
      })
      .catch((err: unknown) => err);
    expect(notSent).toBeInstanceOf(ProviderRefusedError);
    expect(events.slice(before)).toEqual([]); // no session built, no provider asked
    await handle.admitTurn(inServer(CHANNEL), "asked again");
    expect(askedWith("asked again")).toHaveLength(1);
  }, 30_000);

  it("the agent stops only after the reply to a turn that no provider can take is out", async () => {
    const handle = await start({ fallbacks: 1 });
    // Both providers refuse and are marked.
    reply = () => 429;
    await fire("job-a", "job-refused").catch(() => {});
    const held = Promise.withResolvers<void>();
    sending = held.promise;
    const notSent = say(CHANNEL, "now limited");
    const answering = ([, text]: [boolean, string]) => text.startsWith("I can't answer right now");
    await until(() => used.some(answering), "the reply");
    let stopped = false;
    const shutdown = handle.shutdown().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stopped).toBe(false);
    held.resolve();
    await shutdown;
    expect(posts.at(-1)?.text).toStartWith("I can't answer right now");
    await notSent;
    expect(askedWith("now limited")).toEqual([]);
  }, 30_000);

  it("a turn that waits gets the place of one whose session could not be built, once that one's reply is out", async () => {
    const handle = await start({ limit: 1 });
    const held = Promise.withResolvers<void>();
    sending = held.promise;
    onBuild = () => {
      throw new Error("no");
    };
    const failed = say(CHANNEL, "first-one");
    await until(() => used.length === 1, "the reply that says the session could not be built");
    // The place has no session to keep, and its reply still holds the one place.
    onBuild = () => {};
    sending = undefined;
    const waiting = handle.admitTurn(inServer(OTHER_CHANNEL), "later");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(askedWith("later")).toEqual([]);
    held.resolve();
    expect(await failed).toContain("Something went wrong on my side");
    await waiting;
    expect(only(askedWith("later")).talk).toContain("later");
  }, 30_000);

  it("with the limit reached and all busy, a waiting turn still gets its place after a turn that was not sent", async () => {
    const handle = await start({ fallbacks: 1, limit: 1 });
    const held = Promise.withResolvers<void>();
    sending = held.promise;
    const first = say(CHANNEL, "first-one");
    await until(() => used.length === 1, "the first reply");
    // Both providers refuse and are marked; a job run needs no conversation of its own.
    reply = () => 429;
    await fire("job-a", "job-refused").catch(() => {});
    reply = () => "fine";
    let unsent: string | undefined;
    void handle.admitTurn(inServer(DM), "unsent").catch((err: Error) => {
      unsent = err.message;
    });
    await until(() => unsent !== undefined, "the turn that is not sent");
    expect(unsent).toContain("refused");
    // Both providers' next try comes, so the turn after it has one to ask.
    nowMs += 40 * DAY_MS;
    const waiting = handle.admitTurn(inServer(THREAD), "later-thread");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(askedWith("later-thread")).toEqual([]);
    held.resolve();
    await Promise.all([first, waiting]);
    expect(only(askedWith("later-thread")).talk).toContain("later-thread");
  }, 30_000);

  it("not one whose reply is still going out: the next turn waits for it, and those after that turn wait too", async () => {
    await start({ limit: 1 });
    const held = Promise.withResolvers<void>();
    sending = held.promise;
    const first = say(CHANNEL, "first");
    await until(() => used.length === 1, "the reply");
    sending = undefined;
    // A later reply of the same conversation goes out before it.
    await say(CHANNEL, "second");
    const later = [say(OTHER_CHANNEL, "third"), say(DM, "fourth")];
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([asks.length, closed()]).toEqual([2, 0]);
    held.resolve();
    await Promise.all([first, ...later]);
    const order = asks.map(({ user }) => user.split(" ").at(-1));
    expect(order).toEqual(["first", "second", "third", "fourth"]);
    expect(events.slice(1)).toEqual([
      ...["build primary", "ask a", "ask a", "dispose primary"],
      ...["build primary", "ask a", "dispose primary"],
      ...["build primary", "ask a"],
    ]);
  }, 30_000);

  it("goes with its session on a fallback provider", async () => {
    await start({ fallbacks: 1, limit: 1 });
    reply = ({ from }) => (from === "a" ? 429 : "fine");
    await say(CHANNEL, "first");
    await say(DM, "second");
    expect(events.filter((event) => !event.startsWith("ask")).slice(1)).toEqual([
      "build primary",
      "build fallback",
      "dispose primary",
      "dispose fallback",
      "build fallback",
    ]);
  }, 30_000);

  it("not one whose stopped prompt still runs", async () => {
    const handle = await start({ limit: 1 });
    const held = Promise.withResolvers<void>();
    reply = ({ user }) =>
      user.includes("first") ? { call: "read", args: { path: "bob.yaml" } } : "fine";
    onBuilt = (session) => {
      const prompt = session.prompt.bind(session);
      session.prompt = (text, options) => prompt(text, options).finally(() => held.promise);
    };
    await expect(handle.admitTurn(inServer(CHANNEL), "first")).rejects.toThrow("tool call");
    onBuilt = () => {};
    const next = handle.admitTurn(inServer(OTHER_CHANNEL), "second");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([askedWith("second"), closed()]).toEqual([[], 0]);
    held.resolve();
    await next;
    expect(events.slice(-3)).toEqual(["dispose primary", "build primary", "ask a"]);
  }, 30_000);

  it("a shutdown lets the running turn end and its reply go out, refuses the turn that waits for room, and closes the resident session last", async () => {
    const handle = await start({ limit: 1 });
    const held = Promise.withResolvers<void>();
    sending = held.promise;
    const first = say(CHANNEL, "first");
    await until(() => used.length === 1, "the reply");
    const refused = [OTHER_CHANNEL, DM].map((channelId) =>
      handle.admitTurn(inServer(channelId), "next").catch((err: Error) => err.message),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const shutdown = handle.shutdown().then(() => events.push("shut down"));
    expect(await Promise.all(refused)).toEqual(Array(2).fill("bob: turn admission is closed"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.slice(1)).toEqual(["build primary", "ask a"]);
    held.resolve();
    expect(await first).toBe("fine");
    await shutdown;
    expect(events.slice(3)).toEqual(["dispose primary", "dispose resident", "shut down"]);
  }, 30_000);

  it("a shutdown waits for the reply of a refused turn too", async () => {
    const handle = await start();
    reply = () => 429;
    const held = Promise.withResolvers<void>();
    sending = held.promise;
    const refused = say(CHANNEL, "a question");
    await until(() => used.length === 1, "the reply");
    const shutdown = handle.shutdown().then(() => events.push("shut down"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.slice(1)).toEqual(["build primary", "ask a"]);
    held.resolve();
    await shutdown;
    expect(posts).toHaveLength(1);
    expect(await refused).toContain("I can't answer right now");
    expect(events.slice(3)).toEqual(["dispose primary", "dispose resident", "shut down"]);
  }, 30_000);

  it("a server channel's in one file each, a DM's in none; after a restart the files are still there, and no conversation has its history", async () => {
    const folders = watchSessionFolders();
    spies.push(folders.spy);
    await start({ fallbacks: 1 });
    let down = false;
    reply = (ask) => (ask.from === "a" && down ? 429 : echo(ask));
    for (const place of PLACES) await sayIn(place, "first");
    for (const place of PLACES) await sayIn(place, "second");
    down = true;
    for (const place of PLACES) await sayIn(place, "third");
    const before = sessionFiles();
    expect(before.map(wordsIn).sort()).toEqual([["word-one"], ["word-thread"], ["word-two"]]);
    // Closed before pi is given it, for each of these sessions.
    const closed = [join(root, "agent-a", ".pi-agent", "sessions"), 0o700];
    expect(folders.given.length).toBeGreaterThanOrEqual(3);
    for (const given of folders.given) expect(given).toEqual(closed);
    await handles.pop()?.shutdown();
    // Four on the primary and four on the fallback, then the resident one.
    expect(events.slice(-9).sort()).toEqual([
      ...Array(4).fill("dispose fallback"),
      ...Array(4).fill("dispose primary"),
      "dispose resident",
    ]);
    expect(events.at(-1)).toBe("dispose resident");
    down = false;
    nowMs += 2 * DAY_MS;
    asks.length = 0;
    await start();
    for (const place of PLACES) await sayIn(place, "later");
    for (const { talk } of asks)
      for (const text of ["first", "second", "third"]) expect(talk).not.toContain(text);
    for (const file of before) expect(sessionFiles()).toContain(file);
    expect(sessionFiles()).toHaveLength(6);
  }, 30_000);
});

describe("what a scheduled job is sent (#234)", () => {
  const sentence = ({ user }: Ask) => `REPLY-TO ${user.split(" ").at(-1)}`;
  for (const [where, from] of [
    ["on the primary", "a"],
    ["on a fallback provider", "b"],
  ] as const) {
    const begin = async () => {
      await start({ fallbacks: 1 });
      reply = (ask) => (ask.from === from ? sentence(ask) : 429);
      // For the fallback: the primary refuses first, and gets none of the turns below.
      if (from === "b") await say(CHANNEL, "warm-up");
      asks.length = 0;
    };

    it(`nothing that was said in a channel or a DM, ${where}`, async () => {
      await begin();
      await say(CHANNEL, "channel-text");
      await say(DM, "dm-text");
      await fire("job-a", "prompt-one");
      const { talk } = only(askedWith("prompt-one"));
      for (const text of ["channel-text", "dm-text", "REPLY-TO"]) expect(talk).not.toContain(text);
      await say(CHANNEL, "later-text");
      const later = only(askedWith("later-text")).talk;
      expect(later).toContain("channel-text");
      expect(later).not.toContain("prompt-one");
      expect(asks.map((ask) => ask.from)).toEqual([from, from, from, from]);
    }, 30_000);

    it(`nothing of an earlier job or an earlier run, ${where}`, async () => {
      await begin();
      await fire("job-a", "prompt-one");
      await fire("job-b", "prompt-two");
      await fire("job-a", "prompt-three");
      const [, second, third] = asks.map(({ talk }) => talk);
      for (const text of ["prompt-one", "REPLY-TO"]) expect(second).not.toContain(text);
      for (const text of ["prompt-one", "prompt-two", "REPLY-TO"])
        expect(third).not.toContain(text);
      expect(asks.map((ask) => ask.from)).toEqual([from, from, from]);
    }, 30_000);
  }

  it("a channel turn's instructions without the line about the channel, and the same tools", async () => {
    await start();
    await say(CHANNEL, "channel-text");
    await fire("job-a", "prompt-one");
    const [channel, job] = asks;
    expect(job?.tools).toContain("discord_reply");
    expect(job?.tools).toBe(channel?.tools as string);
    expect(job?.system).toContain("You are Testbot.");
    expect(job?.system).toContain("a duty");
    // bob#613: the channel session is told where it is, in the first line of its contract; the
    // job's contract is the same text without that line.
    const channelSystem = channel?.system as string;
    const told =
      "You are in a Discord server channel or thread. Everybody who can read it can read your replies, not only the person who writes to you.";
    expect(channelSystem).toContain(told);
    // `system` is JSON that this file makes of the messages, so the line ends with an escaped newline.
    expect(job?.system).toBe(channelSystem.replace(`${told}\\n`, ""));
  }, 30_000);

  it("the running agent's model, `--model` included, and on a fallback that provider's", async () => {
    await start({ fallbacks: 1, model: "model-x" });
    reply = (ask) => (ask.from === "a" && ask.user.includes("prompt-two") ? 429 : "fine");
    await fire("job-a", "prompt-one");
    await fire("job-a", "prompt-two");
    expect(asks.map(({ model }) => model)).toEqual(["model-x", "model-x", "model-b"]);
    await handles.pop()?.shutdown();
    asks.length = 0;
    await start();
    await fire("job-a", "prompt-three");
    expect(only(asks).model).toBe("model-a");
  }, 30_000);

  it("the window, the compaction reserve and the output cap of its model: the primary's, a `--model`'s, a fallback's", async () => {
    for (const [setup, own] of [
      [{}, [65_536, 32_768, 2_048]],
      [{ model: "model-x" }, [81_920, 40_960, 3_072]],
    ] as const) {
      await start({ fallbacks: 1, ...setup });
      const limits: number[][] = [];
      onBuilt = (session) => {
        const { model, settingsManager } = session as unknown as {
          model: { contextWindow: number };
          settingsManager: { getCompactionSettings(): { reserveTokens: number } };
        };
        limits.push([model.contextWindow, settingsManager.getCompactionSettings().reserveTokens]);
      };
      reply = ({ from }) => (from === "a" ? 429 : "fine");
      asks.length = 0;
      await fire("job-a", "prompt-one");
      const caps = asks.map(({ body }) => JSON.parse(body).max_tokens);
      expect(limits.map((limit, n) => [...limit, caps[n]])).toEqual([own, [49_152, 24_576, 4_096]]);
      await handles.pop()?.shutdown();
      onBuilt = () => {};
      nowMs += 2 * DAY_MS;
    }
  }, 30_000);

  it("a new session for each provider that a run asks, closed with the run", async () => {
    await start({ fallbacks: 1 });
    reply = (ask) => (ask.from === "a" ? 429 : sentence(ask));
    await fire("job-a", "prompt-one");
    await say(CHANNEL, "channel-text");
    await fire("job-b", "prompt-two");
    expect(askedWith("prompt-one").map(({ from }) => from)).toEqual(["a", "b"]);
    expect(events.filter((event) => !event.startsWith("ask"))).toEqual([
      "build resident",
      "build primary",
      "build fallback", // job-a's
      "dispose primary",
      "dispose fallback",
      "build fallback", // the channel's, which is kept
      "build fallback", // job-b's
      "dispose fallback",
    ]);
  }, 30_000);
});

describe("what a job posted into a channel (#234)", () => {
  const heading = "Posted by your scheduled job job-a in Discord channel 111 at ";

  it("reaches that channel's conversation once, as a quoted note with the job's name, without a model call", async () => {
    await start();
    reply = posting();
    await say(CHANNEL, "before-text");
    await fire("job-a", 'POST:the "daily" brief\nis here');
    expect(asks).toHaveLength(3); // the channel's turn, and the job's two calls
    await say(CHANNEL, "what did you mean?");
    const question = only(askedWith("what did you mean?")).talk;
    const messages = JSON.parse(question) as Array<{ role: string; content: unknown }>;
    expect(messages.map(({ role }) => role)).toEqual(["user", "assistant", "user", "user"]);
    const note = textOf(messages[2]?.content);
    expect(note).toContain(heading);
    expect(note).toContain('quoted: "the \\"daily\\" brief\\nis here"');
    expect(note).not.toContain("\n");
    expect(count(question, "POST:")).toBe(0);
    // It stays one note in the conversation.
    await say(CHANNEL, "and now?");
    expect(count(only(askedWith("and now?")).talk, heading)).toBe(1);
    // The next run of the job does not see it.
    await fire("job-a", "again");
    expect(only(askedWith("again")).talk).not.toContain("daily");
  }, 30_000);

  it("names the channel that the post went to, and the time of the post, not of the next turn", async () => {
    await start();
    reply = ({ last }) =>
      last === "user"
        ? { call: "discord_reply", args: { channelId: OTHER_CHANNEL, text: "the-brief" } }
        : "fine";
    // The post is held on its way out, so that the job's start is before `sent`.
    const held = Promise.withResolvers<void>();
    sending = held.promise;
    const run = fire("job-a", "write it");
    await until(() => used.some(([, text]) => text === "the-brief"), "the post");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const sent = Date.now();
    held.resolve();
    await run;
    const after = Date.now();
    expect(posts).toEqual([{ channelId: OTHER_CHANNEL, text: "the-brief" }]);
    reply = () => "fine";
    await new Promise((resolve) => setTimeout(resolve, 5));
    await say(OTHER_CHANNEL, "what was that?");
    const { talk } = only(askedWith("what was that?"));
    const [, channelId, at] = talk.match(/ in Discord channel (\d+) at (\S+Z)/) ?? [];
    expect(channelId).toBe(OTHER_CHANNEL);
    const time = Date.parse(at ?? "");
    expect(time).toBeGreaterThanOrEqual(sent);
    expect(time).toBeLessThanOrEqual(after);
  }, 30_000);

  it.each([
    ["on the primary", "a"],
    ["on a fallback provider", "b"],
  ])(
    "is in no request of another channel, a thread or a DM, %s: a summary and a repeated question included",
    async (_where, from) => {
      await start({ fallbacks: 1 });
      reply = (ask) => (ask.from === from ? posting()(ask) : 429);
      await say(OTHER_CHANNEL, "before-text");
      await fire("job-a", "POST:brief");
      asks.length = 0;
      let blank = true;
      reply = (ask) => {
        if (ask.from !== from) return 429;
        if (ask.summary) return "## Goal\nthe work so far";
        if (ask.user.includes("again") && blank) {
          blank = false;
          return "empty";
        }
        const reads = count(ask.talk, "BIG");
        return ask.user.includes("compact-me") && reads < 3
          ? {
              call: "read",
              args: { path: `big${reads + 1}.txt` },
              tokens: reads === 2 ? 40_000 : 9,
            }
          : "fine";
      };
      await say(OTHER_CHANNEL, "again");
      await say(DM, "compact-me");
      await say(THREAD, "a question");
      for (const { body } of asks)
        for (const text of ["brief", "Posted by your scheduled job"])
          expect(body).not.toContain(text);
      expect(asks.some(({ summary }) => summary)).toBe(true);
      expect(askedWith("again")).toHaveLength(2);
      expect(asks.every((ask) => ask.from === from)).toBe(true);
      // This conversation is opened after the post, and has it.
      await say(CHANNEL, "what was it?");
      expect(count(only(askedWith("what was it?")).talk, heading)).toBe(1);
    },
    30_000,
  );

  it("into a DM is in that DM alone, and is there again when the conversation starts anew", async () => {
    await start({ limit: 1 });
    reply = posting("fine", DM);
    await fire("job-a", "POST:brief");
    for (const [place, notes] of [
      [CHANNEL, 0],
      [DM, 1],
      [CHANNEL, 0],
      [DM, 1],
    ] as const) {
      asks.length = 0;
      await say(place, "a question");
      expect(count(only(asks).body, "in Discord channel 333 at")).toBe(notes);
      expect(count(only(asks).talk, "a question")).toBe(1);
    }
  }, 30_000);

  it("adds nothing for a job that posts nothing, only reacts, or whose post failed, nor for a channel turn's own post", async () => {
    await start();
    await fire("job-a", "quiet");
    reply = ({ last }) =>
      last === "user"
        ? { call: "discord_react", args: { channelId: CHANNEL, messageId: "5", emoji: "ok" } }
        : "fine";
    await fire("job-a", "reacting");
    postFails = true;
    reply = posting();
    await fire("job-a", "POST:lost");
    expect(askedWith("POST:lost").at(-1)?.talk).toContain("rest failed");
    postFails = false;
    await say(CHANNEL, "POST:own");
    reply = () => "fine";
    await say(CHANNEL, "a question");
    const { talk } = only(askedWith("a question"));
    expect(talk).not.toContain("Posted by your scheduled job");
    expect(talk).not.toContain("lost");
  }, 30_000);

  it("is in no request of a later job, on the primary or on a fallback", async () => {
    await start({ fallbacks: 1 });
    let refuse = false;
    reply = (ask) => (ask.from === "a" && refuse ? 429 : posting()(ask));
    await fire("job-a", "POST:brief");
    asks.length = 0;
    await fire("job-b", "prompt-two");
    refuse = true;
    await fire("job-b", "prompt-three");
    expect(asks.map(({ from }) => from)).toEqual(["a", "a", "b"]);
    for (const { body } of asks) {
      expect(body).not.toContain("brief");
      expect(body).not.toContain("Posted by your scheduled job");
    }
    await say(CHANNEL, "a question");
    expect(count(askedWith("a question").at(-1)?.talk ?? "", heading)).toBe(1);
  }, 30_000);

  it("waits for the turn that is running, and stands before the next question", async () => {
    await start();
    const answer = Promise.withResolvers<Answer>();
    reply = (ask) => (ask.user.includes("slow") ? answer.promise : posting()(ask));
    const slow = say(CHANNEL, "slow");
    await until(() => asks.length === 1, "the channel's turn");
    const job = fire("job-a", "POST:brief");
    const question = say(CHANNEL, "a question");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asks).toHaveLength(1);
    answer.resolve("fine");
    await Promise.all([slow, job, question]);
    await until(() => asks.length === 4, "the question");
    const { talk } = only(askedWith("a question"));
    expect(count(talk, heading)).toBe(1);
    expect(talk.indexOf(heading)).toBeLessThan(talk.indexOf("a question"));
    expect(asks.map(({ user }) => user.split(" ").at(-1))).toEqual([
      "slow",
      "POST:brief",
      "POST:brief",
      "question",
    ]);
  }, 30_000);

  it("reaches each session of the channel that answers: the fallback's during an outage, the primary's after it", async () => {
    await start({ fallbacks: 1 });
    let down = true;
    reply = (ask) => (ask.from === "a" && down ? 429 : posting()(ask));
    await say(CHANNEL, "first");
    await fire("job-a", "POST:brief");
    await say(CHANNEL, "second");
    const second = only(askedWith("second"));
    expect(second.from).toBe("b");
    expect(count(second.talk, heading)).toBe(1);
    await say(CHANNEL, "third");
    expect(count(only(askedWith("third")).talk, heading)).toBe(1);
    down = false;
    nowMs += 2 * DAY_MS;
    await say(CHANNEL, "fourth");
    const fourth = only(askedWith("fourth"));
    expect(fourth.from).toBe("a");
    expect(count(fourth.talk, heading)).toBe(1);
    // A refused question is taken back, the note before it is not.
    await fire("job-b", "POST:brief");
    down = true;
    await say(CHANNEL, "fifth");
    expect(askedWith("fifth").map(({ from }) => from)).toEqual(["a", "b"]);
    down = false;
    nowMs += 2 * DAY_MS;
    await say(CHANNEL, "sixth");
    const sixth = only(askedWith("sixth"));
    expect(sixth.from).toBe("a");
    expect(count(sixth.talk, "scheduled job job-b")).toBe(1);
    expect(sixth.talk).not.toContain("fifth");
  }, 30_000);

  it("can be the first thing in a conversation: a question that the primary refuses still moves", async () => {
    await start({ fallbacks: 1 });
    let down = false;
    reply = (ask) => (ask.from === "a" && down ? 429 : posting()(ask));
    await fire("job-a", "POST:brief");
    down = true;
    await say(CHANNEL, "first");
    const [refused, moved] = askedWith("first");
    expect([refused?.from, moved?.from]).toEqual(["a", "b"]);
    expect(count(moved?.talk ?? "", heading)).toBe(1);
    down = false;
    nowMs += 2 * DAY_MS;
    await say(CHANNEL, "second");
    const second = only(askedWith("second"));
    expect(second.from).toBe("a");
    expect(count(second.talk, heading)).toBe(1);
    expect(second.talk).not.toContain("first");
  }, 30_000);

  it("is quoted as it was sent, when discord_reply shortened it", async () => {
    await start();
    reply = posting();
    await fire("job-a", `POST:${"x".repeat(1_950)}`);
    await say(CHANNEL, "a question");
    const { talk } = only(askedWith("a question"));
    expect(talk).toContain(`${"x".repeat(1_900)}…`);
    expect(talk).not.toContain("x".repeat(1_901));
  }, 30_000);

  it("is gone after a restart when it was still waiting; the run's file stays as it is", async () => {
    await start();
    reply = posting();
    await fire("job-a", "POST:brief");
    await handles.pop()?.shutdown();
    const file = only(sessionFiles().filter((text) => text.includes("POST:brief")));
    asks.length = 0;
    await start();
    await say(CHANNEL, "a question");
    const { talk } = only(asks);
    for (const text of [heading, "brief"]) expect(talk).not.toContain(text);
    expect(sessionFiles().filter((text) => text.includes("POST:brief"))).toEqual([file]);
  }, 30_000);
});

describe("a run that ends badly (#234)", () => {
  it("a session that cannot be built fails that run, and nothing runs in a channel's conversation", async () => {
    await start({ fallbacks: 1 });
    onBuild = (config) => {
      if (config.borrower !== undefined) throw new TypeError("http://user:hidden@models.example");
    };
    const failed = await fire("job-a", "prompt-one").catch((err: Error) => err.message);
    expect(failed).toBe("bob: the session for this run of the job could not be built: TypeError");
    onBuild = () => {
      throw new Error("bob: no such file");
    };
    await expect(fire("job-a", "prompt-one")).rejects.toThrow("could not be built: no such file");
    expect(asks).toEqual([]);
    onBuild = () => {};
    // It says nothing about the provider: the next turn asks the primary.
    await say(CHANNEL, "channel-text");
    await fire("job-a", "prompt-two");
    expect(asks.map(({ from }) => from)).toEqual(["a", "a"]);
    expect(only(askedWith("channel-text")).talk).not.toContain("prompt-one");
  }, 30_000);

  it.each([
    ["refuses during the run", 1],
    ["is down already", 0],
  ])(
    "a session that cannot be built on a fallback fails the run too, and counts against no provider (the primary %s)",
    async (_when, requests) => {
      await start({ fallbacks: 2 });
      reply = (ask) => (ask.from === "a" ? 429 : "fine");
      if (requests === 0) await say(CHANNEL, "warm-up");
      asks.length = 0;
      const attempts: string[] = [];
      onBuild = ({ model }) => {
        attempts.push(model);
        if (model === "model-b") throw new Error("bob: no such file");
      };
      tick();
      const errors = () => logs.filter((line) => line.includes("fire error"));
      await until(() => errors().length > 0, "the fire error");
      expect(errors()).toEqual([
        "cron: job-a fire error: bob: the session for this run of the job could not be built: no such file",
      ]);
      expect(asks.map(({ from }) => from)).toEqual(Array(requests).fill("a"));
      expect(attempts).toEqual([...Array(requests).fill("model-a"), "model-b"]);
      expect(count(events.join(), "dispose primary")).toBe(requests);
      expect(logs.filter((line) => line.includes("refused: agent-b"))).toEqual([]);
      asks.length = 0;
      onBuild = () => {};
      expect(await say(CHANNEL, "channel-text")).toBe("fine");
      expect(asks.map(({ from }) => from)).toEqual(["b"]);
    },
    30_000,
  );

  it.each([
    ["TypeError", Object.assign(new TypeError("t"), { code: "http://user:hidden@models.example" })],
    ["EACCES", Object.assign(new Error("t"), { code: "EACCES" })],
    ["no reason given", Object.assign(new Error("t"), { name: "two\nlines" })],
  ])(
    "a failed build is reported with one short identifier, or with no reason: %s",
    async (reason, error) => {
      await start();
      onBuild = () => {
        throw error;
      };
      const failed = await fire("job-a", "prompt-one").catch((err: Error) => err.message);
      expect(failed).toBe(`bob: the session for this run of the job could not be built: ${reason}`);
    },
    30_000,
  );

  it.each([
    ["timed out", (): Answer => "silent", "refused model-a: down"],
    ["was stopped", (): Answer => ({ call: "read", args: { path: "bob.yaml" } }), "tool call"],
  ])(
    "a run that %s closes its session, and the next job runs",
    async (_name, bad, reason) => {
      await start();
      reply = (ask) => (ask.user.includes("prompt-one") ? bad() : "fine");
      const failure = await fire("job-a", "prompt-one").catch((err: Error) => err.message);
      expect(failure).toContain(reason);
      expect(events.at(-1)).toBe("dispose primary");
      await fire("job-b", "prompt-two");
      expect(only(askedWith("prompt-two")).talk).not.toContain("prompt-one");
      expect(count(events.join(), "build primary")).toBe(2);
      expect(count(events.join(), "dispose primary")).toBe(2);
    },
    30_000,
  );
});

describe("the order of turns (#234)", () => {
  it("two jobs due at the same time run one after the other, each session closed before the next is built", async () => {
    await start();
    await Promise.all([fire("job-a", "prompt-one"), fire("job-b", "prompt-two")]);
    expect(events).toEqual([
      "build resident",
      "build primary",
      "ask a",
      "dispose primary",
      "build primary",
      "ask a",
      "dispose primary",
    ]);
  }, 30_000);

  it("a shutdown during a job lets the run end, closes its session and then the resident one", async () => {
    const handle = await start();
    const answer = Promise.withResolvers<Answer>();
    reply = () => answer.promise;
    const run = fire("job-a", "prompt-one");
    const queued = fire("job-b", "prompt-two").catch((err: Error) => err.message);
    await until(() => asks.length === 1, "the job's request");
    const shutdown = handle.shutdown();
    answer.resolve("fine");
    await Promise.all([run, shutdown]);
    expect(await queued).toContain("closed");
    expect(events.slice(1)).toEqual([
      "build primary",
      "ask a",
      "dispose primary",
      "dispose resident",
    ]);
  }, 30_000);

  it.each([
    [0, "works"],
    [1, "works"],
    [0, "fails"],
    [1, "fails"],
  ])(
    "a shutdown while a job's session is built sends no prompt and closes any session it built (fallbacks listed: %p, the build %s)",
    async (fallbacks, build) => {
      const handle = await start({ fallbacks });
      let shutdown: Promise<void> | undefined;
      onBuild = () => {
        shutdown = handle.shutdown();
        if (build === "fails") throw new Error("no");
      };
      await expect(fire("job-a", "prompt-one")).rejects.toThrow("bob: turn admission is closed");
      await shutdown;
      expect(asks).toEqual([]);
      expect(events.filter((event) => event.startsWith("dispose"))).toEqual(
        build === "works" ? ["dispose primary", "dispose resident"] : ["dispose resident"],
      );
    },
    30_000,
  );

  it.each([
    [0, "works"],
    [1, "works"],
    [0, "fails"],
    [1, "fails"],
  ])(
    "a message whose session is built while the agent stops asks no provider and gets no reply (fallbacks listed: %p, the build %s)",
    async (fallbacks, build) => {
      const handle = await start({ fallbacks });
      let shutdown: Promise<void> | undefined;
      onBuild = () => {
        shutdown = handle.shutdown();
        if (build === "fails") throw new Error("no");
      };
      inbound({
        id: "5000",
        channelId: CHANNEL,
        guildId: GUILD,
        authorId: "9",
        authorName: "Person",
        content: "<@1> hello",
        mentions: { botUserId: "1", users: {}, roles: {}, channels: {} },
        mentionsBot: true,
      });
      await until(() => shutdown !== undefined, "shutdown");
      await shutdown;
      expect(asks).toEqual([]);
      expect(posts).toEqual([]); // nothing was asked of a provider, so nothing to report about one
    },
    30_000,
  );

  it.each([
    [0, "first"],
    [1, "first"],
    [1, "second"],
  ])(
    "a stop while a job's post is noted for the conversation sends the question to no further provider (fallbacks listed: %p, on the %s provider)",
    async (fallbacks, on) => {
      const handle = await start({ fallbacks: fallbacks as 0 | 1 });
      reply = posting();
      await fire("job-a", "POST:brief");
      reply = () => 429;
      let [built, shutdown] = [0, undefined as Promise<void> | undefined];
      onBuilt = (session) => {
        built += 1;
        if (on === "second" && built === 1) return; // its note is added, then its provider refuses
        const add = session.addNote?.bind(session);
        session.addNote = async (note) => {
          await add?.(note);
          shutdown = handle.shutdown();
          await new Promise((resolve) => setTimeout(resolve, 5));
        };
      };
      const ended = await handle
        .admitTurn(inServer(CHANNEL), "a question")
        .catch((err: unknown) => err);
      expect(shutdown).toBeDefined();
      await shutdown;
      const asked = askedWith("a question").map(({ from }) => from);
      if (on === "first") {
        expect((ended as Error).message).toBe("bob: turn admission is closed");
        expect(asked).toEqual([]);
      } else {
        const { class: cls, provider } = ended as ProviderRefusedError;
        expect([cls, provider]).toEqual(["limit", "agent-a-runtime"]);
        expect(asked).toEqual(["a"]);
      }
    },
    30_000,
  );

  it.each(["works", "fails"])(
    "a job that the first provider refused, and whose next session is built as the agent stops, ends with that refusal (the build %s)",
    async (build) => {
      const handle = await start({ fallbacks: 1 });
      reply = () => 429;
      let [builds, shutdown] = [0, undefined as Promise<void> | undefined];
      onBuild = () => {
        builds += 1;
        if (builds < 2) return;
        shutdown = handle.shutdown();
        if (build === "fails") throw new Error("no");
      };
      const ended = await fire("job-a", "prompt-one").catch((err: unknown) => err);
      await shutdown;
      expect(builds).toBe(2);
      expect(ended).toBeInstanceOf(ProviderRefusedError);
      const { class: cls, provider, model, status } = ended as ProviderRefusedError;
      expect([cls, provider, model, status]).toEqual(["limit", "agent-a-runtime", "model-a", 429]);
      expect(asks.map(({ from }) => from)).toEqual(["a"]);
    },
    30_000,
  );

  it("a stopped run that goes on after the grace time does not hold the queue; a shutdown waits for it and closes its session", async () => {
    const handle = await start();
    const held = Promise.withResolvers<void>();
    reply = () => ({ call: "read", args: { path: "bob.yaml" } });
    onBuilt = (session) => {
      const prompt = session.prompt.bind(session);
      session.prompt = async (text, options) => {
        await prompt(text, options);
        await held.promise;
      };
    };
    await expect(fire("job-a", "prompt-one")).rejects.toThrow("tool call");
    [reply, onBuilt] = [() => "fine", () => {}];
    expect(await say(CHANNEL, "channel-text")).toBe("fine");
    expect(events).not.toContain("dispose primary");
    const shutdown = handle.shutdown().then(() => events.push("shut down"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.at(-1)).toBe("ask a");
    held.resolve();
    await shutdown;
    expect(events.slice(-4)).toEqual([
      "dispose primary",
      "dispose primary",
      "dispose resident",
      "shut down",
    ]);
  }, 30_000);
});

describe("a compaction (#234)", () => {
  /** Lists when a job's prompt has settled, and queues its note `ms` later than bob does.
   *  `ended` waits for that note. It writes to this test's own list: a note can outlast
   *  the test. */
  const queueing = (ms = 0) => {
    const [own, notes] = [events, [] as Array<Promise<void>>];
    onBuilt = (session) => {
      const prompt = session.prompt.bind(session);
      const steer = session.steer?.bind(session);
      session.prompt = (text, options) =>
        prompt(text, options).finally(() => own.push("prompt settled"));
      session.steer = (text) => {
        const queue = async () => {
          if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
          await steer?.(text);
          if (text.includes(NOTE)) own.push("note queued");
        };
        const note = queue();
        notes.push(note);
        return note;
      };
    };
    return { ended: () => Promise.all(notes) };
  };
  /** Reads three big files, crossing the threshold with the third, then answers. `at`
   *  "end" reads two and crosses it with a blank answer. */
  const compacting =
    (at: "mid" | "end", over = 40_000) =>
    (ask: Ask): Answer => {
      if (ask.summary) return "## Goal\nthe work so far";
      if (ask.talk.includes(NOTE)) return "after the note";
      if (!ask.talk.includes("compact-me")) return "fine";
      const reads = count(ask.talk, "BIG");
      if (reads < (at === "mid" ? 3 : 2))
        return {
          call: "read",
          args: { path: `big${reads + 1}.txt` },
          tokens: reads === 2 ? over : 1_000,
        };
      return at === "end" ? { text: " ", tokens: over } : "the end";
    };

  it("in the middle of a job: its note is in a later request of the same prompt, and in no other session", async () => {
    await start();
    reply = compacting("mid");
    await say(CHANNEL, "channel-text");
    queueing();
    await fire("job-a", "compact-me");
    const during = asks.slice(1);
    expect(during.some(({ summary }) => summary)).toBe(true);
    expect(during.at(-1)?.talk).toContain(NOTE);
    expect(events.slice(-3)).toEqual(["ask a", "prompt settled", "dispose primary"]);
    await say(CHANNEL, "later-text");
    await fire("job-b", "prompt-two");
    const after = asks.slice(1 + during.length);
    expect(after).toHaveLength(2);
    for (const { talk } of after) expect(talk).not.toContain(NOTE);
    expect(after[0]?.talk).toContain("channel-text");
    for (const { talk } of during) expect(talk).not.toContain("channel-text");
  }, 30_000);

  it.each([
    ["its note is in the job's request", "## Goal\nthe work so far"],
    ["a failed summary is logged", 400],
  ] as const)(
    "in a job on a fallback provider, over that provider's threshold and under the primary's: %s; the conversation that is kept there stays apart",
    async (_what, summary) => {
      await start({ fallbacks: 1 });
      const answers = compacting("end", 28_000);
      reply = (ask) => (ask.from === "a" ? 429 : ask.summary ? summary : answers(ask));
      await say(CHANNEL, "channel-text");
      [asks.length, logs.length] = [0, 0];
      const failure = await fire("job-a", "compact-me").catch((err: Error) => err.message);
      const during = asks.splice(0);
      expect(during.map(({ from, summary }) => [from, summary])).toEqual([
        ...Array(3).fill(["b", false]),
        ["b", true],
        ...(summary === 400 ? [] : [["b", false]]),
      ]);
      expect(during.at(-1)?.talk.includes(NOTE)).toBe(summary !== 400);
      for (const { body } of during) expect(body).not.toContain("channel-text");
      const failed = logs.filter((line) => line.includes("context compaction failed"));
      if (summary === 400) {
        expect(failure).toContain("empty response");
        expect(only(failed)).toContain("refused");
      } else expect([failure, failed]).toEqual([undefined, []]);
      await say(CHANNEL, "later-text");
      const { from, body } = only(asks);
      expect(from).toBe("b");
      expect(body).toContain("channel-text");
      for (const text of ["compact-me", NOTE]) expect(body).not.toContain(text);
    },
    30_000,
  );

  it("after a blank last answer of a job: the note's request is inside the job's prompt, and what it does is the job's", async () => {
    let admission: TurnAdmission | undefined;
    onBuild = (config) => {
      admission = config.turnAdmission;
    };
    await start();
    queueing();
    const wrapped = onBuilt;
    const calls: unknown[] = [];
    onBuilt = (session) => {
      wrapped(session);
      session.subscribe((event) => {
        if (event.type !== "tool_execution_start" || !events.includes("note queued")) return;
        const token = admission?.activeAdmission() !== undefined;
        calls.push([event.toolName, admission?.readAdmittedOrigin(), token]);
      });
    };
    // The note's request posts, and then repeats one call.
    reply = (ask) => {
      if (ask.summary || !ask.talk.includes(NOTE)) return compacting("end")(ask);
      return posts.length === 0
        ? { call: "discord_reply", args: { channelId: CHANNEL, text: "late brief" } }
        : { call: "read", args: { path: "bob.yaml" } };
    };
    await expect(fire("job-a", "compact-me")).rejects.toThrow("tool call");
    const origin = { kind: "cron", job: "job-a" };
    expect(calls).toEqual([
      ["discord_reply", origin, true],
      ...Array(4).fill(["read", origin, true]),
    ]);
    expect(events.slice(events.indexOf("note queued"))).toEqual([
      "note queued",
      ...Array(5).fill("ask a"),
      "prompt settled",
      "dispose primary",
    ]);
    reply = () => "fine";
    await say(CHANNEL, "a question");
    expect(count(only(askedWith("a question")).talk, "late brief")).toBe(1);
  }, 30_000);

  it("after a blank last answer of a job: a note that is late starts no request, and the run fails for the blank answer", async () => {
    await start();
    const notes = queueing(100);
    reply = compacting("end");
    await expect(fire("job-a", "compact-me")).rejects.toThrow("empty response");
    expect(events.slice(-2)).toEqual(["prompt settled", "dispose primary"]);
    await notes.ended();
    expect(events.at(-1)).toBe("note queued");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asks.map(({ summary }) => summary)).toEqual([false, false, false, true]);
  }, 30_000);

  it("in a job that is then stopped for repeating a call: a note that is late starts no request", async () => {
    await start();
    const notes = queueing(300);
    // The same file four times; the threshold is crossed with the third.
    reply = (ask) => {
      if (ask.summary) return "## Goal\nthe work so far";
      const tokens = asks.length === 3 ? 40_000 : 1_000;
      return { call: "read", args: { path: "big1.txt" }, tokens };
    };
    await expect(fire("job-a", "compact-me")).rejects.toThrow("tool call");
    expect(events.at(-1)).toBe("dispose primary");
    const before = asks.map(({ summary }) => summary);
    expect(before).toEqual([false, false, false, true, false]);
    await notes.ended();
    expect(events.at(-1)).toBe("note queued");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asks).toHaveLength(before.length);
  }, 30_000);

  it.each(["a job", "a channel turn"])(
    "in %s that a shutdown waits for, while a mail is still read: no note",
    async (turn) => {
      const mail = Promise.withResolvers<null>();
      let reading = false;
      const handle = await start({
        capabilities: ["discord", "presence", "tps-mail"],
        mailKey: () => {
          reading = true;
          return mail.promise;
        },
      });
      void handle.mailConsumer?.poll();
      await until(() => reading, "the mail");
      const last = Promise.withResolvers<void>();
      reply = async (ask) => {
        const answer = compacting("end")(ask);
        if (typeof answer === "object" && "text" in answer) await last.promise;
        return answer;
      };
      const run =
        turn === "a job"
          ? fire("job-a", "compact-me")
          : handle.admitTurn({ kind: "discord", channelId: CHANNEL, guildId: GUILD }, "compact-me");
      const ended = run.catch(() => {});
      await until(() => asks.length === 3, "the last request");
      const shutdown = handle.shutdown();
      last.resolve();
      await ended;
      await new Promise((resolve) => setTimeout(resolve, 50));
      mail.resolve(null);
      await shutdown;
      expect(asks.map(({ summary }) => summary)).toEqual([false, false, false, true]);
      expect(events.at(-1)).toBe("dispose resident");
    },
    30_000,
  );

  it("in one conversation: neither its summary nor its note has another one's words, nor does another one get them", async () => {
    await start();
    const answers = compacting("mid");
    reply = (ask) => (ask.talk.includes("compact-me") ? answers(ask) : echo(ask));
    for (const place of PLACES) await sayIn(place, "first");
    for (const place of PLACES) {
      asks.length = 0;
      await sayIn(place, "compact-me");
      expect(asks.some(({ summary }) => summary)).toBe(true);
      expect(asks.at(-1)?.talk).toContain(NOTE);
      for (const { body } of asks) expect(wordsIn(body)).toEqual([WORDS[place] as string]);
      const next = PLACES[PLACES.indexOf(place) + 1];
      if (next === undefined) continue;
      await sayIn(next, "between");
      for (const text of [NOTE, "the work so far"]) expect(asks.at(-1)?.body).not.toContain(text);
      expect(wordsIn(asks.at(-1)?.body ?? "")).toEqual([WORDS[next] as string]);
    }
  }, 30_000);

  // Steering queues the note and starts no request. The test injects the delay before it is
  // queued (`queueing`). In the same channel turn two starts once the note is in the queue,
  // and drops it; a note that is still on its way at that moment is not covered.
  it.each([
    ["in the same channel, that starts after it is queued", CHANNEL],
    ["in another channel, for which the first conversation goes", OTHER_CHANNEL],
  ])(
    "at the end of a channel turn: a note that is queued late starts no request, and a turn %s, does not have it",
    async (_where, next) => {
      const handle = await start({ limit: 1 });
      const notes = queueing(100);
      reply = compacting("end");
      await expect(handle.admitTurn(inServer(CHANNEL), "compact-me")).rejects.toThrow(
        "empty response",
      );
      if (next === CHANNEL) await notes.ended();
      else await handle.admitTurn(inServer(next), "turn-two");
      await notes.ended();
      expect(events).toContain("note queued");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(asks.slice(0, 4).map(({ summary }) => summary)).toEqual([false, false, false, true]);
      if (next === CHANNEL) {
        expect(asks).toHaveLength(4);
        reply = () => "fine";
        await handle.admitTurn(inServer(next), "turn-two");
      }
      expect(asks).toHaveLength(5);
      expect(only(askedWith("turn-two")).body).not.toContain(NOTE);
      await handle.admitTurn(inServer(next), "turn-three");
      expect(asks).toHaveLength(6);
      expect(asks.at(-1)?.body).not.toContain(NOTE);
    },
    30_000,
  );

  it("in a channel turn after one that got only empty answers: its note is sent", async () => {
    const handle = await start();
    reply = () => "empty";
    await expect(handle.admitTurn(inServer(CHANNEL), "first")).rejects.toThrow("empty response");
    reply = compacting("mid");
    await handle.admitTurn(inServer(CHANNEL), "compact-me");
    expect(asks.at(-1)?.talk).toContain(NOTE);
  }, 30_000);

  it("in a channel turn: its note is in that prompt, and in no later job", async () => {
    await start();
    reply = compacting("mid");
    await say(CHANNEL, "compact-me");
    expect(asks.at(-1)?.talk).toContain(NOTE);
    await fire("job-a", "prompt-one");
    expect(only(askedWith("prompt-one")).talk).not.toContain(NOTE);
  }, 30_000);
});

describe("pi's cache refresh (#234)", () => {
  // This reads the setting. It waits for no refresh, and builds no voice session.
  it('has pi\'s mode "streaming" in the resident session and in those of conversations and jobs', async () => {
    const built: Array<[string, AgentSession]> = [];
    onBuilt = (session) => {
      built.push([events.at(-1) ?? "", session as unknown as AgentSession]);
    };
    await start({ fallbacks: 1 });
    await say(CHANNEL, "channel-text");
    await say(DM, "dm-text");
    await fire("job-a", "prompt-one");
    reply = ({ from }) => (from === "a" ? 429 : "fine");
    await say(CHANNEL, "second");
    await fire("job-a", "prompt-two");
    const mode = ({ settingsManager }: AgentSession) => settingsManager.getCacheWarmingMode();
    expect(built.map(([kind, session]) => [kind, mode(session)])).toEqual(
      ["resident", ...Array(3).fill("primary"), ...Array(2).fill("fallback")].map((kind) => [
        `build ${kind}`,
        "streaming",
      ]),
    );
  }, 30_000);
});

describe("what one runtime has once (#234)", () => {
  it("one beacon and one Discord client; each of two simple runs on the primary writes one summary", async () => {
    const intervals = spyOn(globalThis, "setInterval");
    spies.push(intervals);
    await start();
    reply = posting();
    await fire("job-a", "POST:brief");
    await fire("job-b", "prompt-two");
    await until(() => beats.length >= 4, "the idle beats");
    expect(intervals.mock.calls.filter(([, ms]) => ms === BEACON_MS)).toHaveLength(1);
    expect([clients, connects]).toEqual([1, 1]);
    expect(summaries.map(({ origin, turns, toolCalls }) => ({ origin, turns, toolCalls }))).toEqual(
      [
        { origin: { kind: "cron", job: "job-a" }, turns: 2, toolCalls: { discord_reply: 1 } },
        { origin: { kind: "cron", job: "job-b" }, turns: 1, toolCalls: {} },
      ],
    );
    expect(beats.map(({ activity, currentTask }) => [activity, currentTask])).toEqual([
      ["coding", "cron job-a"],
      ["idle", null],
      ["coding", "cron job-b"],
      ["idle", null],
    ]);
  }, 30_000);

  it("the same for channels, a thread and a DM, whose turns on the primary each write one summary", async () => {
    const [intervals, cleared] = [
      spyOn(globalThis, "setInterval"),
      spyOn(globalThis, "clearInterval"),
    ];
    spies.push(intervals, cleared);
    const handle = await start({ fallbacks: 1 });
    let down = false;
    reply = ({ from }) => (from === "a" && down ? 429 : "fine");
    for (const place of [...PLACES, CHANNEL]) await say(place, "a question");
    await until(() => beats.length >= 10, "the idle beats");
    const origin = (channelId: string) =>
      channelId === DM ? { kind: "discord", channelId } : inServer(channelId);
    expect(summaries.map((summary) => summary.origin)).toEqual([...PLACES, CHANNEL].map(origin));
    expect(beats.map(({ activity }) => activity)).toEqual(Array(5).fill(["coding", "idle"]).flat());
    // On a fallback nothing is reported: this turn's refused prompt was the primary's.
    down = true;
    await say(CHANNEL, "a question");
    const reported = summaries.length;
    await say(DM, "a question");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summaries).toHaveLength(reported);
    const beacon = intervals.mock.calls.findIndex(([, ms]) => ms === BEACON_MS);
    expect(intervals.mock.calls.filter(([, ms]) => ms === BEACON_MS)).toHaveLength(1);
    expect([clients, connects]).toEqual([1, 1]);
    const timer = intervals.mock.results[beacon]?.value;
    expect(cleared.mock.calls.flat()).not.toContain(timer);
    await handle.shutdown();
    expect(cleared.mock.calls.flat()).toContain(timer);
  }, 30_000);

  /** A job that the loop breaker stopped, and whose prompt goes on past the grace time
   *  until `end` is called. */
  const stoppedJob = async () => {
    const held = Promise.withResolvers<void>();
    // pi's own run ends when its last listener has.
    onBuilt = (session) =>
      (session as unknown as AgentSession).agent.subscribe(async (event) => {
        if (event.type === "agent_end") await held.promise;
      });
    reply = () => ({ call: "read", args: { path: "bob.yaml" } });
    await expect(fire("job-a", "prompt-one")).rejects.toThrow("tool call");
    [reply, onBuilt] = [() => "fine", () => {}];
    return { end: held.resolve };
  };

  it("the agent is idle once none of the primary's sessions for channels, DMs and jobs is at work: not while a stopped job still runs", async () => {
    await start();
    const { end } = await stoppedJob();
    await say(CHANNEL, "channel-text");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(beats.map(({ activity }) => activity)).toEqual(["coding", "coding"]);
    end();
    await until(() => beats.length === 3, "the idle beat");
    expect(beats.at(-1)).toEqual({ activity: "idle", currentTask: null });
  }, 30_000);

  it("the agent stays busy to the end of a channel turn during which a stopped job's prompt ends", async () => {
    await start();
    const { end } = await stoppedJob();
    const answer = Promise.withResolvers<Answer>();
    reply = () => answer.promise;
    const turn = say(CHANNEL, "channel-text");
    await until(() => askedWith("channel-text").length === 1, "the channel's request");
    expect(events).not.toContain("dispose primary");
    end();
    await until(() => events.includes("dispose primary"), "the end of the job's prompt");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(beats.map(({ activity }) => activity)).toEqual(["coding", "coding"]);
    answer.resolve("fine");
    expect(await turn).toBe("fine");
    await until(() => beats.length === 3, "the idle beat");
    expect(beats.at(-1)).toEqual({ activity: "idle", currentTask: null });
  }, 30_000);

  it("a job's beats wait for a channel turn's beat that is still being sent", async () => {
    await start();
    const [held, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<Answer>()];
    beating = held.promise;
    await say(CHANNEL, "channel-text");
    reply = () => answer.promise;
    const job = fire("job-a", "prompt-one");
    await until(() => asks.length === 2, "the job's request");
    const tasks = () => beats.map(({ activity, currentTask }) => [activity, currentTask]);
    expect(tasks()).toEqual([["coding", expect.stringContaining("discord")]]);
    held.resolve();
    await until(() => beats.length === 2, "the job's beat");
    answer.resolve("fine");
    await job;
    await until(() => beats.length === 3, "the idle beat");
    expect(tasks().slice(1)).toEqual([
      ["coding", "cron job-a"],
      ["idle", null],
    ]);
  }, 30_000);

  it("a job on a fallback reads Discord with the agent's client, logs its provider's 429 and reports no turn", async () => {
    const lines = spyOn(console, "error");
    spies.push(lines);
    await start({ fallbacks: 1, tools: ["discord_fetch"] });
    let refuse = "a";
    reply = ({ from, last }) => {
      if (refuse.includes(from)) return 429;
      return last === "user" ? { call: "discord_fetch", args: { channelId: CHANNEL } } : "fine";
    };
    await say(CHANNEL, "warm-up");
    const settled = () => beats.at(-1)?.activity === "idle";
    await until(settled, "the idle beat");
    for (const list of [asks, beats, summaries, used]) list.length = 0;
    await fire("job-a", "prompt-one");
    expect(asks.map(({ from }) => from)).toEqual(["b", "b"]);
    expect(asks.at(-1)?.talk).toContain("read-text");
    expect(used).toEqual([[true, CHANNEL]]);
    refuse = "ab";
    lines.mockClear();
    await fire("job-a", "prompt-two").catch(() => {});
    expect(lines.mock.calls.flat().filter((line) => String(line).includes("429"))).toEqual([
      "discord: provider returned 429 (retry-after: 7s)",
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([beats, summaries]).toEqual([[], []]);
  }, 30_000);

  it("a fallback session that is kept does not replace what the jobs use", async () => {
    await start({ fallbacks: 1 });
    let down = true;
    reply = (ask) => (ask.from === "a" && down ? 429 : posting()(ask));
    await say(CHANNEL, "outage-text");
    down = false;
    nowMs += 2 * DAY_MS;
    await fire("job-a", "POST:brief");
    expect(events).toContain("build fallback");
    expect(used.filter(([, text]) => text === "brief")).toEqual([[true, "brief"]]);
  }, 30_000);

  it("a job's session loses the admission's and the compaction observer's subscriptions with its run", async () => {
    let [listeners, most] = [0, 0];
    const handle = await start();
    onBuilt = (session) => {
      const subscribe = session.subscribe.bind(session);
      session.subscribe = (listener) => {
        listeners += 1;
        most = Math.max(most, listeners);
        const end = subscribe(listener);
        return () => {
          listeners -= 1;
          end();
        };
      };
    };
    await fire("job-a", "prompt-one");
    expect([most, listeners]).toEqual([2, 0]);
    await handle.shutdown();
    expect(listeners).toBe(0);
  }, 30_000);

  it("the provider notices still go out once, by the resident session's client", async () => {
    await start({ fallbacks: 1 });
    let down = false;
    reply = ({ from }) => (from === "a" && down ? 429 : "fine");
    await fire("job-a", "prompt-one");
    down = true;
    await fire("job-a", "prompt-two");
    await until(() => posts.length > 0, "the notice");
    expect(posts.map(({ channelId }) => channelId)).toEqual([NOTICES]);
    expect(clients).toBe(1);
  }, 30_000);

  it("a session file for each provider that a run asked, next to the channel's, and none for a channel's fallback session", async () => {
    await start({ fallbacks: 1 });
    await say(CHANNEL, "channel-text");
    await fire("job-a", "prompt-one");
    await fire("job-a", "prompt-two");
    const holding = (text: string) => sessionFiles().filter((file) => file.includes(text)).length;
    expect(sessionFiles()).toHaveLength(3);
    expect(["channel-text", "prompt-one", "prompt-two"].map(holding)).toEqual([1, 1, 1]);
    reply = ({ from }) => (from === "a" ? 429 : "from the fallback");
    await say(CHANNEL, "outage-text"); // the primary's refused prompt, then the fallback's
    expect(sessionFiles()).toHaveLength(3);
    await fire("job-a", "prompt-three");
    expect(sessionFiles()).toHaveLength(4);
    expect(holding("from the fallback")).toBe(1);
    // A run that the primary refuses leaves one there too.
    nowMs += 2 * DAY_MS;
    await fire("job-a", "prompt-four");
    expect(sessionFiles()).toHaveLength(6);
    expect(holding("prompt-four")).toBe(2);
  }, 30_000);

  it("a command that a job left running is still there for a later turn", async () => {
    await start({ capabilities: ["discord", "work"], tools: ["run", "run_status"] });
    // `cat` waits there until the test opens the pipe.
    const pipe = join(root, "pipe");
    execFileSync("mkfifo", [pipe]);
    const opened = () => {
      try {
        closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
        return true;
      } catch {
        return false;
      }
    };
    reply = ({ user, last }) => {
      if (last !== "user") return "fine";
      return user.includes("start-it")
        ? { call: "run", args: { command: `cat ${pipe}`, background: true } }
        : { call: "run_status", args: {} };
    };
    try {
      await fire("job-a", "start-it");
      await say(CHANNEL, "is it running?");
      expect(askedWith("is it running?").at(-1)?.talk).toContain("owns 1 job:\\n  run-1: running");
    } finally {
      await until(opened, "the command");
    }
  }, 30_000);
});
