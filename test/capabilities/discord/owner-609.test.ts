// bob#609: which Discord messages are the owner's, from the gateway packet to the memory that
// Flair receives, and which memories the memory tools then show in which turn; bob#612: which
// direct messages get a turn and an answer; bob#613: that no session of an agent on duty reads
// mail or a calendar. Real: the persistent
// runtime, the built extensions, discord.js, its REST manager, pi's tool loop and the turn
// admission. Fake: the gateway login, Discord's REST answers and, on 127.0.0.1, the model and
// Flair.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatWithOptions } from "node:util";
import { ChannelType, Client, Events, MessageReferenceType, MessageType } from "discord.js";
import { serializeMailTurnInput } from "../../../src/capabilities/tps-mail/prompt.js";
import {
  admittedDispatch,
  closeGoogleGrant,
  openGoogleGrant,
} from "../../../src/shell/google-broker/core.js";
import { writeGooglePolicy } from "../../../src/shell/google-broker/policy.js";
import { applyModelScaffold } from "../../../src/shell/models.js";
import {
  defaultPersistentFactory,
  type PersistentHandle,
  startPersistent,
} from "../../../src/shell/persistent.js";
import { PRIVATE_SESSION_TOOLS } from "../../../src/shell/private-composition.js";
import { loadProviderRegistry } from "../../../src/shell/provider-registry.js";
import {
  createPiRunSession,
  type RunSessionConfig,
  runMailTurnLaunch,
} from "../../../src/shell/run.js";
import { auditTrail } from "../../../src/shell/trail/audit.js";
import {
  boundOrigin,
  getSessionOrigin,
  getTurnAdmission,
} from "../../../src/shell/turn-admission.js";
import * as fake from "../../shell/google-fake-478.js";

const AGENT = "agent-a";
const OWNER = "777777777777777777";
const OTHER = "555555555555555555";
const BOT = "999999999999999999";
const GUILD = "100000000000000001";
const CHANNEL = "100000000000000010";
const DM = "100000000000000030";
const DM_2 = "100000000000000031";
const UNLISTED_DM = "100000000000000032";
const GROUP = "100000000000000040";
const GROUP_2 = "100000000000000041";
const THREAD = "100000000000000050";
const WEBHOOK = "600000000000000000";
const API = "/api/v10/channels";
const CHECK = `GET ${API}/${DM}`;
const NAME = "a-name-of-somebody";
const DROPPED =
  "discord: dropped a direct message; bob takes only its owner's own new messages and replies in their one-to-one DM. This client prints this warning only once.";
const UNCONFIRMED =
  "discord: a direct message could not be confirmed as the owner's and was dropped.";
/** What bob asks Discord for in a turn: the typing notice and the answer. */
const answerIn = (id: string) => [`POST ${API}/${id}/typing`, `POST ${API}/${id}/messages`];

let root: string;
let handle: PersistentHandle | undefined;
const cleanups: Array<() => unknown> = [];
/** Requests to Discord that no test names. */
const unexpected: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-609-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const name of [
    "BOB_CAP_FLAIR",
    "BOB_CAP_PRESENCE",
    "BOB_CAP_DISCORD",
    "BOB_PERSISTENT",
    "BOB_STATE_DIR",
  ]) {
    const before = process.env[name];
    cleanups.push(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  process.env.BOB_STATE_DIR = join(root, "state");
});
afterEach(async () => {
  await handle?.shutdown();
  handle = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  expect(unexpected.splice(0)).toEqual([]);
});

const until = async (done: () => boolean, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
};
const chunk = (delta: object, finish: string | null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));

/** The runtime of an agent on duty. Its model calls `seen.calls` once in each turn. `own` is
 *  added to the discord block of its bob.yaml. The role jarvis has `private_memories` on.
 *  `compose` may change what a session is built from. */
async function onDuty(
  own: string,
  role = "jarvis",
  dispatchAll = true,
  compose: (config: RunSessionConfig) => void = () => {},
) {
  const seen = {
    /** Every request that bob made, address, headers and body. */
    requests: [] as string[],
    /** The memories that Flair received: flair_write's, and the summaries of presence. */
    facts: [] as Array<Record<string, string>>,
    summaries: [] as Array<Record<string, string>>,
    /** The memories in Flair, newest first, and the tools that the model calls. */
    rows: [] as Array<Record<string, unknown>>,
    calls: [["flair_write", { content: "a fact" }]] as Array<[string, object]>,
    /** Of each turn: the last model request body and its tool answers. */
    results: [] as string[][],
    asked: [] as string[],
    /** The bodies of the presence beats. */
    beats: [] as string[],
    /** Of the first request of each turn: its last user text, and all of its user texts. */
    prompts: [] as string[],
    conversations: [] as string[][],
    /** What Flair waits for before it answers the write of a presence summary. */
    store: undefined as Promise<void> | undefined,
    /** What the model waits for before it answers. */
    model: undefined as Promise<void> | undefined,
    /** All requests to Discord, in order. */
    discord: [] as string[],
    /** The requests for a channel among them, and what Discord answers the next ones. */
    checks: [] as string[],
    answers: [] as Array<() => Response | Promise<Response>>,
    /** The messages that bob posted. */
    posts: [] as object[],
    logs: [] as string[],
  };
  const server: Server = createServer((req, res) => {
    let text = "";
    req.on("data", (part) => {
      text += part;
    });
    req.on("end", async () => {
      seen.requests.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)} ${text}`);
      const body = text === "" ? {} : JSON.parse(text);
      if (!req.url?.startsWith("/v1/")) {
        const summary = String(body.content).startsWith('{"kind":"turn-summary"');
        if (req.method === "PUT") (summary ? seen.summaries : seen.facts).push(body);
        if (summary) await seen.store;
        else if (req.url?.includes("Presence")) seen.beats.push(text);
        const [, id = ""] = /^\/Memory\/([^?]*)/.exec(req.url ?? "") ?? [];
        const own = seen.rows.filter(({ agentId }) => agentId === AGENT);
        // This non-admin agent cannot read another agent's private memory.
        const readable = seen.rows.filter(
          (row) => row.agentId === AGENT || row.visibility !== "private",
        );
        let answer: unknown = { context: "" };
        if (req.url === "/SemanticSearch") {
          const hits = readable.slice(0, body.limit);
          answer = { results: hits.map((row) => ({ _score: 0.5, ...row })) };
        }
        if (req.method === "GET") answer = id === "" ? own : readable.find((row) => row.id === id);
        res.writeHead(answer === undefined ? 404 : 200, { "content-type": "application/json" });
        res.end(JSON.stringify(answer ?? {}));
        return;
      }
      const last = body.messages.at(-1);
      const done = last.role === "tool";
      const people = body.messages.filter(({ role }: { role: string }) => role === "user");
      const words = people.map(({ content }: typeof last) => content[0]?.text ?? content);
      if (!done) {
        seen.prompts.push(words.at(-1));
        seen.conversations.push(words);
      }
      await seen.model;
      const calls = seen.calls.map(([name, args], index) => {
        const call = { index, id: `t${index}`, type: "function" };
        return { ...call, function: { name, arguments: JSON.stringify(args) } };
      });
      if (done) {
        const answers = body.messages.slice(-calls.length);
        seen.results.push(answers.map(({ content }: typeof last) => content[0]?.text ?? content));
        seen.asked.push(text);
      }
      const delta = done ? { content: "done" } : { tool_calls: calls };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `${chunk({ role: "assistant", ...delta }, null)}${chunk({}, done ? "stop" : "tool_calls")}data: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  // Discord's REST answers; every other address goes out as it is.
  const realFetch = globalThis.fetch;
  cleanups.push(() => {
    globalThis.fetch = realFetch;
  });
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const { hostname, pathname, search } = new URL(url instanceof Request ? url.url : String(url));
    if (hostname !== "discord.com") return realFetch(url, init);
    // As the real one: an aborted signal sends nothing, and ends a request that waits.
    const aborted = Promise.withResolvers<never>();
    aborted.promise.catch(() => {});
    init?.signal?.throwIfAborted();
    init?.signal?.addEventListener("abort", () => aborted.reject(init.signal?.reason));
    const request = `${init?.method} ${pathname}${search}`;
    const headers = JSON.stringify([...new Headers(init?.headers)]);
    seen.requests.push(`${request} ${headers} ${init?.body ?? ""}`);
    seen.discord.push(request);
    if (/^GET \/api\/v10\/channels\/\d+$/.test(request)) {
      seen.checks.push(request);
      const answer = seen.answers.shift();
      if (answer !== undefined) return Promise.race([answer(), aborted.promise]);
    }
    if (/^POST \/api\/v10\/channels\/\d+\/typing$/.test(request))
      return new Response(null, { status: 204 });
    if (/^POST \/api\/v10\/channels\/\d+\/messages$/.test(request)) {
      const body = JSON.parse(String(init?.body));
      const id = `${900 + seen.posts.push(body)}`;
      const author = { id: BOT, username: "bot", bot: true };
      const message = { id, channel_id: pathname.split("/")[4], type: 0, author };
      return Response.json({ ...message, content: body.content });
    }
    unexpected.push(request);
    return Response.json({ message: "synthetic", code: 0 }, { status: 404 });
  }) as unknown as typeof fetch;

  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const spy = spyOn(console, level).mockImplementation((...args: unknown[]) => {
      seen.logs.push(formatWithOptions({ depth: null }, ...args));
    });
    cleanups.push(() => spy.mockRestore());
  }
  const login = spyOn(Client.prototype, "login").mockResolvedValue("");
  cleanups.push(() => login.mockRestore());

  const dir = join(root, AGENT);
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"), { recursive: true });
  writeFileSync(join(dir, "soul.md"), "You are Testbot.");
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8" });
  writeFileSync(join(root, "agent.key"), pem, { mode: 0o600 });
  writeFileSync(join(root, "bot.token"), "not-a-real-token\n");
  writeFileSync(
    join(root, "providers.yaml"),
    `version: 1
providers:
  - id: model-a
    aliases: []
    runtime: model-a-runtime
    auth: bob/none
    endpoint: ${base}/v1
    api: openai-completions
    override: {}
    request: { idleTimeoutMs: 5000, totalTimeoutMs: 0, maxRetries: 0 }
    budget: { maxOutputTokens: 4096, reasoning: off }
`,
  );
  const flair = `  url: ${base}\n  agentId: ${AGENT}\n  keyFile: ${join(root, "agent.key")}\n`;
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
tools:
  allowResidentWeb: false
  allow:
    - flair_write
    - flair_search
    - flair_list
    - flair_get
capabilities: [flair, presence, discord]
flair:
${flair}presence:
${flair}  beaconIntervalMs: 2000000000
discord:
  tokenFile: ${join(root, "bot.token")}
  channelIds:
    - "${CHANNEL}"
    - "${DM}"
    - "${DM_2}"
    - "${GROUP}"
    - "${GROUP_2}"
    - "${THREAD}"
  dispatchAll: ${dispatchAll}
${own}`,
  );
  const registry = loadProviderRegistry({ path: join(root, "providers.yaml") });
  applyModelScaffold(AGENT, root, registry);
  handle = await startPersistent({
    name: AGENT,
    agentsRoot: root,
    hostRoot: join(root, "host"),
    registry,
    log: (line) => seen.logs.push(line),
    sessionFactory: (config) => {
      compose(config);
      return defaultPersistentFactory(registry)(config);
    },
  });
  // biome-ignore lint/suspicious/noExplicitAny: discord.js's own client, with its internals
  const discord = login.mock.contexts[0] as any;
  discord.user = { id: BOT };
  const channel = { id: CHANNEL, name: "general", type: ChannelType.GuildText, guild_id: GUILD };
  const thread = { ...channel, id: THREAD, type: ChannelType.PublicThread, parent_id: CHANNEL };
  const places = { channels: [channel], threads: [thread] };
  discord.guilds._add({ id: GUILD, name: "Guild One", ...places, roles: [] });
  discord.emit(Events.ClientReady, discord);

  let id = 200000000000000000n;
  /** Delivers one message as the gateway does; the turn it starts goes on. */
  const deliver = (over: object = {}) => {
    const author = { id: OWNER, username: NAME, bot: false };
    const plain = { type: MessageType.Default, content: "remember this", author };
    const place = { channel_id: CHANNEL, guild_id: GUILD };
    // As on the wire: an undefined field is absent.
    const packet = JSON.stringify({ id: String(id++), ...place, ...plain, ...over });
    discord.actions.MessageCreate.handle(JSON.parse(packet));
  };
  /** Until `count` turns have answered in Discord and both of their memories are stored. */
  const answered = async (count: number) => {
    await until(
      () => Math.min(seen.posts.length, seen.facts.length, seen.summaries.length) >= count,
    );
    expect([seen.posts.length, seen.facts.length, seen.summaries.length]).toEqual([
      count,
      count,
      count,
    ]);
  };
  /** One message and its turn: the path and the author's class in the sources it stored. */
  const say = async (over: object = {}) => {
    deliver(over);
    await answered(seen.posts.length + 1);
    const [fact, summary] = [seen.facts, seen.summaries].map((rows) => rows.at(-1)?.source);
    expect(summary).toBe(fact as string);
    const { via, author, label } = JSON.parse(fact as string);
    expect(label).toBe("office");
    return `${via} ${author}`;
  };
  return { seen, discord, deliver, answered, say, registry };
}

const OWNED = `  ownerUserId: "${OWNER}"\n`;
const inDm = { channel_id: DM, guild_id: undefined, channel_type: ChannelType.DM };
const person = (over: object) => ({ author: { id: OWNER, username: NAME, ...over } });
const channelAs = (over: object = {}) => {
  const recipients = [{ id: OWNER, username: NAME }];
  return () => Response.json({ id: DM, type: ChannelType.DM, recipients, ...over });
};
const REPLY = { type: MessageType.Reply, message_reference: { channel_id: DM, message_id: "5" } };
const FORMS = [{}, REPLY];
/** The ids of people and direct message channels, and how the ids of messages begin. */
const IDS = [OWNER, OTHER, WEBHOOK, DM, DM_2, UNLISTED_DM, GROUP, GROUP_2, "2000000000000000"];
/** No log line has a name, the text of a dropped message or one of these ids. */
const expectNoTrace = (logs: string[]) => {
  for (const trace of [NAME, "a secret", ...IDS]) expect(logs.join("\n")).not.toContain(trace);
};
const inGroup = { ...inDm, channel_id: GROUP, channel_type: ChannelType.GroupDM };
const reference = { channel_id: CHANNEL, guild_id: GUILD, message_id: "5" };

describe("whose message it was (#609)", () => {
  it("in a server channel: the owner's new message and reply; nobody else's, and nothing that only carries the owner's id", async () => {
    const { seen, say } = await onDuty(OWNED);
    expect(await say()).toBe("channel owner");
    expect(await say({ channel_id: THREAD })).toBe("channel owner");
    expect(await say(person({ id: OTHER }))).toBe("channel unknown");
    expect(await say(person({ bot: true }))).toBe("channel unknown");
    expect(await say({ webhook_id: WEBHOOK })).toBe("channel unknown");
    const forward = { ...reference, type: MessageReferenceType.Forward };
    expect(await say({ message_reference: forward })).toBe("channel unknown");
    expect(await say({ type: MessageType.ThreadStarterMessage })).toBe("channel unknown");

    // A reply is the owner's own text; bob puts nothing of the message that it answers into the prompt.
    const quoted = { id: "5", channel_id: CHANNEL, content: "words of another", type: 0 };
    const reply = {
      type: MessageType.Reply,
      content: "yes, do that",
      message_reference: { ...reference, type: MessageReferenceType.Default },
      referenced_message: { ...quoted, author: { id: OTHER, username: "another" } },
    };
    expect(await say({ ...reply, channel_id: THREAD })).toBe("channel owner");
    expect(await say(reply)).toBe("channel owner");
    expect(seen.prompts.at(-1)).toBe("yes, do that");
    expect(seen.requests.join("\n")).not.toContain("words of another");
    // No question to Discord for a server channel.
    expect(seen.checks).toEqual([]);
  }, 60_000);

  it("in a server channel: messages that arrive together keep their order in one conversation, whoever wrote them", async () => {
    const { seen, deliver, answered } = await onDuty(OWNED);
    deliver({ content: "first" });
    deliver({ ...person({ id: OTHER }), content: "second" });
    deliver({ content: "third" });
    await answered(3);
    const [first, second, third] = ["first", "second", "third"];
    expect(seen.conversations).toEqual([[first], [first, second], [first, second, third]]);
    const authors = seen.facts.map((body) => JSON.parse(body.source as string).author);
    expect(authors).toEqual(["owner", "unknown", "owner"]);
  }, 60_000);

  it.each([
    ["new message", true, {}],
    ["new message", false, {}],
    ["reply", true, REPLY],
    ["reply", false, REPLY],
  ])(
    "the owner's %s without a mention in a direct message channel that discord.js has not cached, dispatchAll %p: typing and an answer, once Discord says that only the owner and the bot are in it (#612)",
    async (_name, dispatchAll, form) => {
      const { seen, discord, deliver, say } = await onDuty(OWNED, "jarvis", dispatchAll);
      expect(discord.channels.cache.has(DM)).toBe(false);
      seen.answers.push(channelAs());
      const id = "300000000000000001";
      expect(await say({ ...inDm, ...form, id })).toBe("dm owner");
      expect(seen.discord).toEqual([CHECK, ...answerIn(DM)]);
      expect(seen.posts).toMatchObject([{ content: "done" }]);
      expect(seen.posts[0]).not.toHaveProperty("message_reference");
      // Without text there is no turn. The channel is not checked again.
      deliver({ ...inDm, ...form, content: "", attachments: [{ id: "1" }] });
      expect(await say({ ...inDm, ...form })).toBe("dm owner");
      expect(seen.discord).toEqual([CHECK, ...answerIn(DM), ...answerIn(DM)]);
    },
    60_000,
  );

  it("all other direct messages: no turn, no typing, no answer; the log lines about them have no name, id or text (#612)", async () => {
    const { seen, deliver, say } = await onDuty(OWNED);
    const started = seen.logs.length;
    // The bot's own messages come back through the gateway: no line about them.
    deliver({ ...inDm, ...person({ id: BOT, bot: true }), content: "a secret" });
    expect(seen.logs.slice(started)).toEqual([]);
    const others = [
      person({ id: OTHER }),
      { ...person({ id: OTHER }), ...REPLY },
      person({ bot: true }),
      { webhook_id: WEBHOOK },
      { message_reference: { ...reference, type: MessageReferenceType.Forward } },
      { type: MessageType.ChannelPinnedMessage },
    ];
    for (const over of others) deliver({ ...inDm, ...over, content: "a secret" });
    expect(seen.logs.slice(started)).toEqual([DROPPED]);
    // A request that one of them started would be out by then.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen.discord).toEqual([]);

    // Discord names a group, another channel or other people, or refuses: a line each time, and a
    // new question. The packet of each message says that it is a one-to-one DM.
    const failed = () => Response.json({ message: "synthetic", code: 0 }, { status: 403 });
    const asked: string[] = [];
    for (const answer of [
      channelAs({ type: ChannelType.GroupDM }),
      channelAs({ id: DM_2 }),
      channelAs({ recipients: [{ id: OTHER }] }),
      channelAs({ recipients: [{ id: OWNER }, { id: OTHER }] }),
      failed,
    ])
      for (const form of FORMS) {
        const before = seen.logs.length;
        seen.answers.push(answer);
        deliver({ ...inDm, ...form, content: "a secret" });
        await until(() => seen.logs.length > before);
        expect(seen.logs.slice(before)).toEqual([UNCONFIRMED]);
        asked.push(CHECK);
      }
    seen.answers.push(channelAs({ recipients: [{ id: OWNER }, { id: BOT }] }));
    expect(await say(inDm)).toBe("dm owner");
    asked.push(CHECK, ...answerIn(DM));
    expect(seen.discord).toEqual(asked);

    // A confirmed channel says nothing about another author or another channel.
    for (const over of others) deliver({ ...inDm, ...over, content: "a secret" });
    seen.answers.push(failed);
    deliver({ ...inDm, channel_id: DM_2, content: "a secret" });
    await until(() => seen.logs.filter((line) => line === UNCONFIRMED).length > 10);
    expect(await say()).toBe("channel owner");
    expect(seen.discord).toEqual([...asked, `GET ${API}/${DM_2}`, ...answerIn(CHANNEL)]);
    expect(seen.prompts).toEqual(["remember this", "remember this"]);
    await handle?.shutdown();
    const lines = seen.logs.filter((line) => line.includes("direct message"));
    expect(lines).toEqual([DROPPED, ...Array(11).fill(UNCONFIRMED)]);
    expectNoTrace(seen.logs);
  }, 60_000);

  for (const all of [true, false])
    it(`the trail has a turn, a reason or nothing for each of these messages, as it should (#625, dispatchAll ${all})`, async () => {
      const { seen, deliver, say } = await onDuty(OWNED, "jarvis", all);
      const trail = () =>
        auditTrail(AGENT)
          .files.flatMap(({ lines }) => lines)
          .filter(({ k }) => k === "turn" || k === "in.no")
          .map(({ k, org, why }) => (k === "turn" ? `turn ${org}` : `${org} ${why}`));
      const rows: string[] = [];
      const expectNext = async (...next: string[]) => {
        rows.push(...next);
        await until(() => trail().length >= rows.length);
        // Some time for one too many.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(trail()).toEqual(rows);
      };
      const mention = { mentions: [{ id: BOT, username: "bot" }] };
      const own = person({ id: BOT, bot: true });

      // The owner's direct messages need no mention.
      seen.answers.push(channelAs());
      await say(inDm);
      await expectNext("turn discord-dm");
      await say({ ...inDm, ...REPLY });
      await expectNext("turn discord-dm");
      deliver({ ...inDm, content: " " });
      await expectNext("discord-dm no-text");
      deliver({ ...inDm, ...person({ id: OTHER }) });
      await expectNext("discord-dm not-allowed");
      deliver({ ...inDm, ...own });
      await expectNext();
      // One in a channel that is not on the list, and one whose check fails.
      seen.answers.push(channelAs({ id: UNLISTED_DM }));
      deliver({ ...inDm, channel_id: UNLISTED_DM });
      await expectNext("discord-dm not-allowed");
      seen.answers.push(channelAs({ id: DM }));
      deliver({ ...inDm, channel_id: DM_2 });
      await expectNext("discord-dm not-allowed");

      // In a server bob answers a mention, and the others when dispatchAll is on.
      await say({ content: `<@${BOT}> hello`, ...mention });
      await expectNext("turn discord");
      deliver({ content: `<@${BOT}>`, ...mention });
      await expectNext("discord no-text");
      if (all) await say();
      else deliver();
      await expectNext(...(all ? ["turn discord"] : []));
      deliver({ content: "" });
      await expectNext(...(all ? ["discord no-text"] : []));
      deliver({ content: `<@${BOT}> hello`, ...own, ...mention });
      await expectNext();

      // The check of the owner's message ends after bob has begun to stop.
      const check = Promise.withResolvers<void>();
      const asked = seen.checks.length;
      seen.answers.push(async () => {
        await check.promise;
        return channelAs({ id: DM_2 })();
      });
      deliver({ ...inDm, channel_id: DM_2 });
      await until(() => seen.checks.length > asked);
      const down = handle?.shutdown();
      check.resolve();
      await down;
      await expectNext("discord-dm stopping");
    }, 60_000);

  it("in the trail a summary whose write Flair confirms after its turn belongs to that turn (#625)", async () => {
    const { seen, deliver, answered } = await onDuty(OWNED);
    const lines = () => auditTrail(AGENT).files.flatMap((file) => file.lines);
    const turns = () => lines().filter(({ k }) => k === "turn");
    const ends = () => lines().filter(({ k }) => k === "turn.end");
    const store = Promise.withResolvers<void>();
    seen.store = store.promise;
    try {
      deliver();
      await answered(1);
      await until(() => ends().length === 1);
      deliver();
      await until(() => turns().length === 2);
    } finally {
      store.resolve();
    }
    await answered(2);
    const { id } = seen.summaries[0];
    const row = () => lines().find((line) => line.k === "mem.row" && line.id === id);
    await until(() => row() !== undefined);
    const [first, second] = turns();
    const use = lines().find(({ n }) => n === row()?.step);
    expect([use?.op, use?.res, use?.turn, row()?.turn]).toEqual(["write", "ok", first.n, first.n]);
    expect(use?.n).toBeGreaterThan(second.n as number);
  }, 60_000);

  it("in a group with ownerUserId: no turn, no typing and no answer, whoever wrote it, and bob does not ask Discord (#612)", async () => {
    const { seen, discord, deliver, say } = await onDuty(OWNED);
    // discord.js has cached one group and not the other.
    discord.channels._add({ id: GROUP, type: ChannelType.GroupDM, name: "group" });
    expect(discord.channels.cache.has(GROUP_2)).toBe(false);
    for (const channel_id of [GROUP, GROUP_2])
      for (const author of [{}, person({ id: OTHER })])
        for (const form of FORMS)
          deliver({ ...inGroup, channel_id, ...author, ...form, content: "a secret" });
    expect(await say()).toBe("channel owner");
    expect(seen.prompts).toEqual(["remember this"]);
    expect(seen.discord).toEqual(answerIn(CHANNEL));
    expect(seen.logs.filter((line) => line.includes("direct message"))).toEqual([DROPPED]);
    expectNoTrace(seen.logs);
  }, 60_000);

  it.each([
    ["with a name", "group"],
    ["without a name", null],
  ])(
    "in a group %s without ownerUserId, bob does not ask Discord: the author is unknown, and new messages and replies stay in their order",
    async (_label, name) => {
      const { seen, discord, deliver, answered } = await onDuty("");
      discord.channels._add({ id: GROUP, type: ChannelType.GroupDM, name });
      const reply = { ...REPLY, message_reference: { channel_id: GROUP, message_id: "5" } };
      const other = person({ id: OTHER });
      deliver({ ...inGroup, content: "first" });
      deliver({ ...inGroup, ...other, content: "second" });
      deliver({ ...inGroup, ...reply, content: "third" });
      deliver({ ...inGroup, ...other, ...reply, content: "fourth" });
      await answered(4);
      expect(seen.prompts).toEqual(["first", "second", "third", "fourth"]);
      expect(seen.checks).toEqual([]);
      expect(seen.discord.toSorted()).toEqual(Array(4).fill(answerIn(GROUP)).flat().toSorted());
      const authors = seen.facts.map((body) => JSON.parse(body.source as string).author);
      expect(authors).toEqual(Array(4).fill("unknown"));
    },
    60_000,
  );

  it("while the owner's direct message waits for its check, the turn of a server channel reaches the model, and a forward does not overtake it", async () => {
    const { seen, deliver, answered } = await onDuty(OWNED);
    const check = Promise.withResolvers<Response>();
    seen.answers.push(() => check.promise);
    deliver({ ...inDm, content: "first" });
    const forward = { ...reference, type: MessageReferenceType.Forward };
    deliver({ ...inDm, message_reference: forward, content: "a forward" });
    await until(() => seen.checks.length > 0);
    deliver({ content: "second" });
    await until(() => seen.prompts.length > 0);
    // Discord has not answered yet.
    expect(seen.prompts).toEqual(["second"]);
    check.resolve(channelAs()());
    await answered(2);
    expect(seen.prompts).toEqual(["second", "first"]);
    const sources = seen.facts.map((body) => JSON.parse(body.source as string));
    expect(sources.map(({ via, author }) => `${via} ${author}`)).toEqual([
      "channel owner",
      "dm owner",
    ]);
  }, 60_000);

  it("without private_memories: the owner's direct message is checked too, a refused one gets nothing, a confirmed one a turn and an answer; Flair gets no source", async () => {
    const { seen, deliver, answered } = await onDuty(OWNED, "ea");
    seen.answers.push(channelAs({ recipients: [{ id: OTHER }] }), channelAs());
    deliver({ ...inDm, content: "refused" });
    await until(() => seen.logs.includes(UNCONFIRMED));
    deliver({ ...inDm, content: "confirmed" });
    await answered(1);
    deliver();
    await answered(2);
    expect(seen.discord).toEqual([CHECK, CHECK, ...answerIn(DM), ...answerIn(CHANNEL)]);
    expect(seen.prompts).toEqual(["confirmed", "remember this"]);
    for (const body of [...seen.facts, ...seen.summaries])
      expect(body).not.toHaveProperty("source");
  }, 60_000);

  it("the owner and another person share the history of a channel; the owner's direct messages have one of their own, which is in no file (#234)", async () => {
    const { seen, say } = await onDuty(OWNED);
    seen.answers.push(channelAs());
    const said = [];
    for (const over of [
      { content: "public one" },
      { ...inDm, content: "secret one" },
      { ...person({ id: OTHER }), content: "public two" },
      { content: "public three" },
      { ...inDm, content: "secret two" },
    ])
      said.push(await say(over));
    const [owner, dm] = ["channel owner", "dm owner"];
    expect(said).toEqual([owner, dm, "channel unknown", owner, dm]);
    expect(seen.conversations).toEqual([
      ["public one"],
      ["secret one"],
      ["public one", "public two"],
      ["public one", "public two", "public three"],
      ["secret one", "secret two"],
    ]);
    await handle?.shutdown();
    // Every file of the agent and its host.
    const kept = files(root).map((file) => readFileSync(file, "utf8"));
    expect(kept.filter((text) => text.includes("public three"))).toHaveLength(1);
    expect(kept.filter((text) => /secret (one|two)/.test(text))).toEqual([]);
  }, 60_000);

  it.each([true, false])(
    "dispatchAll %p: the owner's confirmed direct message in a channel that channelIds does not list gets no turn, no typing and no answer; without dispatchAll neither does a server message without a mention (#612)",
    async (dispatchAll) => {
      const { seen, deliver, say } = await onDuty(OWNED, "jarvis", dispatchAll);
      seen.answers.push(channelAs({ id: UNLISTED_DM }), channelAs());
      if (!dispatchAll) deliver({ content: "hello, channel" });
      for (const form of FORMS)
        deliver({ ...inDm, ...form, channel_id: UNLISTED_DM, content: "a secret" });
      await until(() => seen.checks.length > 0);
      expect(await say({ ...inDm, content: "hello" })).toBe("dm owner");
      expect(seen.prompts).toEqual(["hello"]);
      expect(seen.discord).toEqual([`GET ${API}/${UNLISTED_DM}`, CHECK, ...answerIn(DM)]);
      expectNoTrace(seen.logs);
    },
    60_000,
  );

  // discord.js waits out a rate limit by itself, and no signal ends that wait.
  const limit = { status: 429, headers: { "retry-after": "3" } };
  it.each<[string, () => Response | Promise<Response>]>([
    ["does not answer", () => new Promise<never>(() => {})],
    ["limits the rate for three seconds", () => Response.json({ retry_after: 3 }, limit)],
  ])(
    "Discord %s: the direct messages that wait are dropped after about two seconds, with one line; the next ones ask again and keep their order (#612)",
    async (_name, answer) => {
      const { seen, deliver, answered, say } = await onDuty(OWNED);
      seen.answers.push(answer);
      const started = Date.now();
      deliver({ ...inDm, content: "a secret" });
      deliver({ ...inDm, ...REPLY, content: "a secret" });
      // A server channel does not wait for it.
      expect(await say()).toBe("channel owner");
      expect(Date.now() - started).toBeLessThan(1_500);
      const about = () => seen.logs.filter((line) => line.includes("direct message"));
      await until(() => about().length > 0);
      const waited = Date.now() - started;
      expect(waited).toBeGreaterThan(1_900);
      expect(waited).toBeLessThan(2_900);
      await until(() => Date.now() - started > 3_300);
      expect(seen.discord).toEqual([CHECK, ...answerIn(CHANNEL)]);
      seen.answers.push(channelAs());
      deliver({ ...inDm, ...REPLY, content: "third" });
      deliver({ ...inDm, content: "fourth" });
      await answered(3);
      expect(seen.prompts).toEqual(["remember this", "third", "fourth"]);
      expect(about()).toEqual([UNCONFIRMED]);
      expectNoTrace(seen.logs);
      expect(seen.checks).toEqual([CHECK, CHECK]);
      const owner = '{"v":1,"via":"dm","author":"owner","label":"office"}';
      expect(seen.facts.slice(1).map((body) => body.source)).toEqual([owner, owner]);
    },
    60_000,
  );

  it.each([
    ["begun", true],
    ["begun", false],
    ["ended", true],
    ["ended", false],
  ])(
    "a new direct message and a reply whose check ends after a shutdown has %s, dispatchAll %p: no turn, no typing, no answer, no unhandled rejection; the log lines have no name, id or text (#612)",
    async (when, dispatchAll) => {
      const unhandled: unknown[] = [];
      const note = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", note);
      cleanups.push(() => process.off("unhandledRejection", note));
      const check = Promise.withResolvers<Response>();
      const model = Promise.withResolvers<void>();
      const { seen, deliver } = await onDuty(OWNED, "jarvis", dispatchAll);
      seen.answers.push(() => check.promise);
      seen.model = model.promise;
      for (const form of FORMS) deliver({ ...inDm, ...form, content: "a secret" });
      // The shutdown waits for the end of this turn.
      deliver({ content: "in a channel", mentions: [{ id: BOT, username: "bot" }] });
      await until(() => seen.checks.length > 0 && seen.prompts.length > 0);
      let ended = false;
      const shutdown = handle?.shutdown().then(() => {
        ended = true;
      });
      if (when === "ended") {
        model.resolve();
        await shutdown;
      }
      check.resolve(channelAs()());
      const over = "discord: a direct message was not answered: bob is shutting down.";
      await until(() => seen.logs.filter((line) => line.includes(over)).length > 1);
      expect(ended).toBe(when === "ended");
      model.resolve();
      await shutdown;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(seen.discord.filter((request) => request.includes(DM))).toEqual([CHECK]);
      expect(seen.prompts).toEqual(["in a channel"]);
      expect(seen.logs.filter((line) => line.includes("direct message"))).toEqual([over, over]);
      expectNoTrace(seen.logs);
      expect(unhandled).toEqual([]);
    },
    60_000,
  );

  it("no person's id is in a request, log line, memory or session file, however the check ends; the owner's mark is in the source alone, not in the summary's JSON content or the presence beat's label", async () => {
    const { seen, deliver, say } = await onDuty(OWNED);
    seen.answers.push(
      channelAs({ type: ChannelType.GroupDM }),
      () => Response.json({ message: "synthetic", code: 0 }, { status: 403 }),
      () => new Promise<never>(() => {}),
      channelAs(),
    );
    deliver({ ...inDm, ...person({ id: OTHER }) });
    for (let i = 1; i <= 3; i++) {
      deliver(inDm);
      await until(() => seen.logs.filter((line) => line === UNCONFIRMED).length === i);
    }
    const said = [];
    for (const turn of [{}, person({ id: OTHER }), inDm]) said.push(await say(turn));
    expect(said).toEqual(["channel owner", "channel unknown", "dm owner"]);
    expect(seen.checks).toEqual([CHECK, CHECK, CHECK, CHECK]);
    await until(() => seen.beats.length >= 6);
    await handle?.shutdown();

    // One file: both people's conversation in the channel. A direct message leaves none.
    const sessions = files(join(root, AGENT, ".pi-agent", "sessions"));
    expect(sessions).toHaveLength(1);
    const places = {
      requests: seen.requests.join("\n"),
      logs: seen.logs.join("\n"),
      sessions: sessions.map((file) => readFileSync(file, "utf8")).join("\n"),
    };
    // The search finds what is there.
    expect(places.requests).toContain(CHANNEL);
    expect(places.logs).toContain("persistent session up");
    expect(places.sessions).toContain("remember this");
    for (const [place, text] of Object.entries(places))
      for (const id of [OWNER, OTHER]) expect(text, place).not.toContain(id);

    // The mark is in the source of the memories, and nowhere in these texts.
    for (const text of [...seen.summaries.map(({ content }) => content), ...seen.beats])
      expect(text).not.toContain("owner");
    const origins = seen.summaries.map(({ content }) => /"origin":(\{.*?\})/.exec(content)?.[1]);
    const guild = `{"kind":"discord","channelId":"${CHANNEL}","guildId":"${GUILD}"}`;
    const dm = `{"kind":"discord","channelId":"${DM}"}`;
    expect(origins).toEqual([guild, guild, dm]);
    const busy = (id: string) =>
      seen.beats.filter((beat) => beat.includes(`"currentTask":"discord ${id}"`));
    expect(new Set(busy(CHANNEL)).size).toBe(1);
    expect(new Set(busy(DM)).size).toBe(1);
  }, 60_000);

  it("an ownerUserId with another character than a digit refuses the start, naming the field", async () => {
    await expect(onDuty('  ownerUserId: "77x77"\n')).rejects.toThrow("/ownerUserId");
  }, 60_000);

  it("without ownerUserId the author of an ordinary Discord turn is unknown; a message of a direct message channel that discord.js has not cached does not arrive, and bob neither asks Discord nor says so", async () => {
    const { seen, discord, deliver, say } = await onDuty("");
    deliver({ ...inDm, content: "lost" });
    expect(await say()).toBe("channel unknown");
    expect(await say({ channel_id: THREAD })).toBe("channel unknown");
    expect(seen.prompts).toEqual(["remember this", "remember this"]);
    expect(seen.requests.join("\n")).not.toContain(DM);
    // One that it has cached arrives.
    discord.channels._add({ id: DM_2, type: ChannelType.DM });
    expect(await say({ ...inDm, channel_id: DM_2 })).toBe("dm unknown");
    expect(seen.checks).toEqual([]);
    expect(seen.logs.join("\n")).not.toContain("direct message");
    // The trail does not say either that one did not arrive (#625).
    const trail = auditTrail(AGENT).files.flatMap(({ lines }) => lines.map(({ k }) => k));
    expect(trail.filter((k) => k === "turn" || k === "in.no")).toEqual(["turn", "turn", "turn"]);
  }, 60_000);
});

describe("which memories the memory tools show (#609)", () => {
  it("the same memories, asked with flair_search, flair_list and flair_get: by the owner in a direct message, by the owner and by another person in a channel, and by a job", async () => {
    const { seen, deliver, say } = await onDuty(OWNED);
    seen.answers.push(channelAs());
    const job = () => handle?.admitTurn({ kind: "cron", job: "brief" }, "go on");
    // Three turns write a memory and a summary each.
    const write = (content: string) => {
      seen.calls = [["flair_write", { content }]];
    };
    write("said in a channel");
    expect(await say()).toBe("channel owner");
    write("told in confidence");
    expect(await say(inDm)).toBe("dm owner");
    write("done in a job");
    await job();
    await until(() => seen.summaries.length > 2);
    // What turns of other kinds wrote, and three memories of another agent.
    const note = (via: string, author: string, label = "office") =>
      JSON.stringify({ v: 1, via, author, label });
    const row = (id: string, content: string, source?: string, over: object = {}) => ({
      ...{ id, agentId: AGENT, visibility: "private", content, source, ...over },
    });
    const theirs = (visibility?: string) => ({ agentId: "agent-b", visibility });
    seen.rows = [
      ...[...seen.facts, ...seen.summaries],
      row("id-mail", "came by mail", note("mail", "unknown")),
      row("id-room", "heard in the room", note("voice", "unknown", "private")),
      row("id-person", "told by another person", note("dm", "unknown")),
      row("id-unmarked", "old and private"),
      row("id-shared", "old and shared", undefined, { visibility: "shared" }),
      row("id-theirs", "of another agent", note("dm", "owner"), theirs("shared")),
      row("id-theirs-old", "old, of another agent", undefined, theirs()),
      row("id-theirs-private", "private to another agent", undefined, theirs("private")),
    ].map((one, i) => ({ ...one, createdAt: new Date(1_800_000_000_000 - i).toISOString() }));

    const ids = [...seen.rows.map(({ id }) => String(id)), "id-of-nothing"];
    // flair_list cuts a text after 200 code points.
    const short = (text: unknown) => String(text).slice(0, 150);
    type Memory = [id: string, from: string | undefined, text: string];
    /** One turn, in which the model calls the tools: the last model request body and its tool
     *  answers. */
    const ask = async (turn: () => unknown, calls: Array<[string, object]>) => {
      seen.calls = calls;
      const { length } = seen.results;
      const ended = seen.summaries.length + 1;
      await turn();
      await until(() => seen.summaries.length >= ended);
      const lengths = [seen.results.length, seen.asked.length, seen.summaries.length];
      expect(lengths).toEqual([length + 1, length + 1, ended]);
      return { answers: seen.results[length] ?? [], request: seen.asked[length] ?? "" };
    };
    const found = (lines: string[], shape: RegExp): Memory[] =>
      lines.map((line) => {
        const [, id = line, from, text] = shape.exec(line) ?? [];
        return [id, from, short(text)];
      });
    /** The memories in the answers of flair_search and flair_list. */
    const both = ([search = "", list = ""]: string[]) => {
      expect(list).toEndWith("\nmore: false");
      const lines = list.split("\n").slice(0, -1);
      return [
        found(search.split("\n"), /^\[0\.500\] \S+ (\S+?)(?: \(from: (.*?)\))?: (.*)$/),
        found(lines, /^(\S+) \S+ \S+(?: \(from: (.*?)\))? (.*)$/),
      ];
    };

    const [channelTurn, ownerTurn, jobTurn] = seen.summaries.map(({ content }) => short(content));
    const byOwner = "the owner, in a direct message";
    /** Per id: where from and what, and in which turns it is shown. */
    const expected: Array<[string | undefined, string, "every" | "owner's" | "none"]> = [
      ["a channel", "said in a channel", "every"],
      [byOwner, "told in confidence", "owner's"],
      ["a job", "done in a job", "every"],
      ["a channel", channelTurn ?? "", "every"],
      [byOwner, ownerTurn ?? "", "owner's"],
      ["a job", jobTurn ?? "", "every"],
      ["a mail", "came by mail", "owner's"],
      ["the microphone", "heard in the room", "owner's"],
      [undefined, "told by another person", "none"],
      [undefined, "old and private", "owner's"],
      [undefined, "old and shared", "every"],
      [undefined, "of another agent", "every"],
      [undefined, "old, of another agent", "every"],
      [undefined, "private to another agent", "none"],
      [undefined, "", "none"],
    ];
    const shownIn = (turns: string[]) =>
      expected.map(([from, text, where], i): Memory | undefined =>
        turns.includes(where) ? [ids[i] ?? "", from, text] : undefined,
      );
    const search: [string, object] = ["flair_search", { query: "what do you know", limit: 10 }];
    const list: [string, object] = ["flair_list", { limit: 50 }];
    const gets = ids.map((id): [string, object] => ["flair_get", { id }]);
    const check = (answers: string[], memories: Array<Memory | undefined>) => {
      const shown = memories.filter((one) => one !== undefined);
      const own = shown.filter(([id]) => !id.startsWith("id-theirs"));
      expect(both(answers)).toEqual([shown.slice(0, 10), own]);
    };

    const office: Array<() => unknown> = [
      () => deliver(),
      () => deliver(person({ id: OTHER })),
      job,
    ];
    // First without flair_get, whose calls name the ids.
    const memories = shownIn(["every"]);
    for (const turn of office) {
      const { answers, request } = await ask(turn, [search, list]);
      check(answers, memories);
      for (const [i, id] of ids.entries())
        if (memories[i] === undefined) expect(request).not.toContain(id);
      for (const text of ["told in confidence", "came by mail", "another person", DM])
        expect(request).not.toContain(text);
    }
    for (const [turn, all] of [
      [() => deliver(inDm), shownIn(["every", "owner's"])] as const,
      ...office.map((turn) => [turn, memories] as const),
    ]) {
      const { answers } = await ask(turn, [search, list, ...gets]);
      check(answers, all);
      const records = answers.slice(2).map((record, i) => {
        if (record === "(not found)") return undefined;
        const { id, from, content } = JSON.parse(record);
        expect(id).toBe(ids[i]);
        return [id, from, short(content)];
      });
      expect(records).toEqual(all);
    }
  }, 60_000);
});

describe("mail and calendars in the sessions of an agent on duty (#613)", () => {
  it("with an active Google grant and a private_answers block: the owner's direct message, a server channel, a job and a mail turn have no tool for them, and the broker refuses a read from each of these turns", async () => {
    const granted = fake.basePolicy();
    const hostRoot = join(root, "host");
    writeGooglePolicy(hostRoot, granted);
    const { services, seen: google } = fake.fakeGoogle(() => ({ json: { items: [] } }));
    type Admission = Parameters<typeof admittedDispatch>[0];
    /** The broker's answer to a read that the grant allows. */
    const read = async (admission: Admission) => {
      const receipts = fake.memoryReceipts("receipts-a").store;
      const grant = openGoogleGrant({ hostRoot, agent: AGENT, services, receipts });
      const answer = await admittedDispatch(admission, grant, fake.eventsListOp("calendar2"));
      closeGoogleGrant(grant);
      return answer;
    };
    // An extension in each session reads with all that bob gives a session: its admission, or
    // the origin that was declared for it.
    const answers: unknown[] = [];
    const hooks = globalThis as unknown as Record<string, unknown>;
    cleanups.push(() => delete hooks.bob613);
    hooks.bob613 = (pi: Parameters<typeof getTurnAdmission>[0] & { on(...a: unknown[]): void }) =>
      pi.on("agent_start", async () => {
        const [admission, sessionOrigin] = [getTurnAdmission(pi), getSessionOrigin(pi)];
        const token = {};
        const declared = {
          readAdmittedOrigin: () => boundOrigin({ sessionOrigin }),
          activeAdmission: () => token,
        };
        answers.push([admission?.readAdmittedOrigin()?.kind, await read(admission ?? declared)]);
      });
    const probe = join(root, "probe.js");
    writeFileSync(probe, "export default (pi) => globalThis.bob613(pi);\n");
    const compose = (config: RunSessionConfig) => {
      config.extensionSources.push(probe);
      config.capabilityBySource = { ...config.capabilityBySource, [probe]: "probe" };
    };

    const answersBlock = `${OWNED}private_answers:
  model: local-a
  context_window: 16384
  time_zone: America/Chicago
  calendars:
    family: ${fake.SHARED_CALENDAR}
  receipts_identity: receipts-a
`;
    const { seen, say, registry } = await onDuty(answersBlock, "jarvis", true, compose);
    const asked = PRIVATE_SESSION_TOOLS["google-read"];
    seen.calls = [
      ["flair_write", { content: "a fact" }],
      ...asked.map((n): [string, object] => [n, {}]),
    ];
    seen.answers.push(channelAs());
    expect(await say(inDm)).toBe("dm owner");
    expect(await say()).toBe("channel owner");
    await handle?.admitTurn({ kind: "cron", job: "brief" }, "go on");
    const input = serializeMailTurnInput({ sender: "agent-b", messageId: "m1", body: "a mail" });
    const code = await runMailTurnLaunch({
      ...{ name: AGENT, input, agentsRoot: root, hostRoot, registry },
      write: async () => {},
      sessionFactory: (config) => {
        compose(config);
        return createPiRunSession(config, undefined, registry);
      },
    });
    expect([code, seen.asked.length]).toEqual([0, 4]);

    const refused = { status: "denied", code: "ORIGIN_NOT_ADMITTED" };
    expect(answers).toEqual([
      ["discord", refused],
      ["discord", refused],
      ["cron", refused],
      [undefined, refused],
    ]);
    const memory = ["flair_get", "flair_list", "flair_search", "flair_write"];
    const offered = seen.asked.map((body) =>
      JSON.parse(body)
        .tools.map((tool: { function: { name: string } }) => tool.function.name)
        .sort(),
    );
    const inMail = memory.filter((name) => name !== "flair_list");
    expect(offered).toEqual([memory, memory, memory, inMail]);
    for (const [, ...results] of seen.results)
      expect(results).toEqual(asked.map((name) => `Tool ${name} not found`));
    for (const value of [fake.ACCOUNT, fake.SHARED_CALENDAR])
      expect(seen.requests.join("\n")).not.toContain(value);
    expect(google).toEqual([]);
    // The same read in a talk goes to Google, only with a live admission.
    const talk = fake.admissionDouble(fake.talkOrigin());
    expect(await read(talk.admission)).toMatchObject({
      status: "ok",
    });
    talk.live.token = undefined;
    expect(await read(talk.admission)).toEqual({
      status: "denied",
      code: "NO_LIVE_ADMISSION",
    });
    expect(google).toHaveLength(1);
  }, 60_000);
});
