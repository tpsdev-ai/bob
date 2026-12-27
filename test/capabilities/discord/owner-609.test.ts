// bob#609: which Discord messages are the owner's, from the gateway packet to the memory that
// Flair receives. Real: the persistent runtime, the built extensions, discord.js, its REST
// manager, pi's tool loop and the turn admission. Fake: the gateway login, Discord's REST
// answers and, on 127.0.0.1, the model and Flair.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatWithOptions } from "node:util";
import { ChannelType, Client, MessageReferenceType, MessageType } from "discord.js";
import { applyModelScaffold } from "../../../src/shell/models.js";
import { type PersistentHandle, startPersistent } from "../../../src/shell/persistent.js";
import { loadProviderRegistry } from "../../../src/shell/provider-registry.js";

const AGENT = "agent-a";
const OWNER = "777777777777777777";
const OTHER = "555555555555555555";
const BOT = "999999999999999999";
const GUILD = "100000000000000001";
const CHANNEL = "100000000000000010";
const DM = "100000000000000030";
const GROUP = "100000000000000033";
const DM_2 = "100000000000000031";
const UNKNOWN_DM = "100000000000000032";
const THREAD = "100000000000000050";
const CHECK = `GET /api/v10/channels/${DM}`;

let root: string;
let handle: PersistentHandle | undefined;
const cleanups: Array<() => unknown> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-609-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["BOB_CAP_FLAIR", "BOB_CAP_PRESENCE", "BOB_CAP_DISCORD", "BOB_PERSISTENT"]) {
    const before = process.env[name];
    cleanups.push(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
});
afterEach(async () => {
  await handle?.shutdown();
  handle = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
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

/** The runtime of an agent on duty. Its model calls flair_write once in each turn. `own` is
 *  added to the discord block of its bob.yaml. The role jarvis has `private_memories` on. */
async function onDuty(own: string, role = "jarvis") {
  const seen = {
    /** Every request that bob made, address, headers and body. */
    requests: [] as string[],
    /** The memories that Flair received: flair_write's, and the summaries of presence. */
    facts: [] as Array<Record<string, string>>,
    summaries: [] as Array<Record<string, string>>,
    /** The bodies of the presence beats. */
    beats: [] as string[],
    /** Of the first request of each turn: its last user text, and all of its user texts. */
    prompts: [] as string[],
    conversations: [] as string[][],
    /** The requests for a channel, in order, and what Discord answers the next ones. */
    checks: [] as string[],
    answers: [] as Array<() => Response | Promise<Response>>,
    replies: 0,
    logs: [] as string[],
  };
  const server: Server = createServer((req, res) => {
    let text = "";
    req.on("data", (part) => {
      text += part;
    });
    req.on("end", () => {
      seen.requests.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)} ${text}`);
      const body = text === "" ? {} : JSON.parse(text);
      if (!req.url?.startsWith("/v1/")) {
        const summary = String(body.content).startsWith('{"kind":"turn-summary"');
        if (req.method === "PUT") (summary ? seen.summaries : seen.facts).push(body);
        else if (req.url?.includes("Presence")) seen.beats.push(text);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ context: "" }));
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
      const args = JSON.stringify({ content: "a fact" });
      const call = { index: 0, id: "t1", type: "function" };
      const calls = [{ ...call, function: { name: "flair_write", arguments: args } }];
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
    const request = `${init?.method} ${pathname}`;
    const headers = JSON.stringify([...new Headers(init?.headers)]);
    seen.requests.push(`${request}${search} ${headers} ${init?.body ?? ""}`);
    if (init?.method === "GET") {
      seen.checks.push(request);
      const answer = seen.answers.shift();
      if (answer === undefined) return Response.json({}, { status: 500 });
      return Promise.race([answer(), aborted.promise]);
    }
    if (pathname.endsWith("/typing")) return new Response(null, { status: 204 });
    seen.replies += 1;
    return Response.json({ id: `${900 + seen.replies}` });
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
  allow:
    - flair_write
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
    - "${UNKNOWN_DM}"
    - "${GROUP}"
    - "${THREAD}"
  dispatchAll: true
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
  });
  // biome-ignore lint/suspicious/noExplicitAny: discord.js's own client, with its internals
  const discord = login.mock.contexts[0] as any;
  discord.user = { id: BOT };
  const channel = { id: CHANNEL, name: "general", type: ChannelType.GuildText, guild_id: GUILD };
  const thread = { ...channel, id: THREAD, type: ChannelType.PublicThread, parent_id: CHANNEL };
  const places = { channels: [channel], threads: [thread] };
  discord.guilds._add({ id: GUILD, name: "Guild One", ...places, roles: [] });
  for (const dm of [DM, DM_2]) discord.channels._add({ id: dm, type: ChannelType.DM });
  discord.channels._add({ id: GROUP, type: ChannelType.GroupDM, name: "group" });

  let id = 200000000000000000n;
  /** Delivers one message as the gateway does; the turn it starts goes on. */
  const deliver = (over: object = {}) => {
    const author = { id: OWNER, username: "person", bot: false };
    const plain = { type: MessageType.Default, content: "remember this", author };
    const place = { channel_id: CHANNEL, guild_id: GUILD };
    // As on the wire: an undefined field is absent.
    const packet = JSON.stringify({ id: String(id++), ...place, ...plain, ...over });
    discord.actions.MessageCreate.handle(JSON.parse(packet));
  };
  /** Until `count` turns have answered in Discord and both of their memories are stored. */
  const answered = async (count: number) => {
    await until(() => Math.min(seen.replies, seen.facts.length, seen.summaries.length) >= count);
    expect([seen.replies, seen.facts.length, seen.summaries.length]).toEqual([count, count, count]);
  };
  /** One message and its turn: the path and the author's class in the sources it stored. */
  const say = async (over: object = {}) => {
    deliver(over);
    await answered(seen.replies + 1);
    const [fact, summary] = [seen.facts, seen.summaries].map((rows) => rows.at(-1)?.source);
    expect(summary).toBe(fact as string);
    const { via, author, label } = JSON.parse(fact as string);
    expect(label).toBe("office");
    return `${via} ${author}`;
  };
  return { seen, deliver, answered, say };
}

const OWNED = `  ownerUserId: "${OWNER}"\n`;
const inDm = { channel_id: DM, guild_id: undefined };
const person = (over: object) => ({ author: { id: OWNER, username: "person", ...over } });
const channelAs = (over: object = {}) => {
  const recipients = [{ id: OWNER, username: "person" }];
  return () => Response.json({ id: DM, type: ChannelType.DM, recipients, ...over });
};
const reference = { channel_id: CHANNEL, guild_id: GUILD, message_id: "5" };

describe("whose message it was (#609)", () => {
  it("in a server channel: the owner's new message and reply; nobody else's, and nothing that only carries the owner's id", async () => {
    const { seen, say } = await onDuty(OWNED);
    expect(await say()).toBe("channel owner");
    expect(await say({ channel_id: THREAD })).toBe("channel owner");
    expect(await say(person({ id: OTHER }))).toBe("channel unknown");
    expect(await say(person({ bot: true }))).toBe("channel unknown");
    expect(await say({ webhook_id: "6" })).toBe("channel unknown");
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

  it("in a direct message: the owner's once Discord says that it is the owner's DM with the bot; a refusal or a failure is asked again with the next message", async () => {
    const { seen, deliver, say } = await onDuty(OWNED);
    expect(await say({ ...inDm, ...person({ id: OTHER }) })).toBe("dm unknown");
    expect(seen.checks).toEqual([]);
    const failed = () => Response.json({ message: "synthetic", code: 0 }, { status: 403 });
    for (const answer of [
      channelAs({ type: ChannelType.GroupDM }),
      channelAs({ recipients: [{ id: OTHER }] }),
      channelAs({ recipients: [{ id: OWNER }, { id: OTHER }] }),
      failed,
    ]) {
      seen.answers.push(answer);
      expect(await say(inDm)).toBe("dm unknown");
    }
    expect(seen.checks).toEqual([CHECK, CHECK, CHECK, CHECK]);
    seen.answers.push(channelAs());
    expect(await say(inDm)).toBe("dm owner");
    expect(await say(inDm)).toBe("dm owner");
    expect(await say({ ...inDm, ...person({ id: OTHER }) })).toBe("dm unknown");
    expect(await say({ ...inDm, webhook_id: "6" })).toBe("dm unknown");
    expect(seen.checks).toHaveLength(5);
    // A confirmed channel says nothing about another one.
    seen.answers.push(failed);
    expect(await say({ ...inDm, channel_id: DM_2 })).toBe("dm unknown");
    expect(seen.checks.slice(5)).toEqual([`GET /api/v10/channels/${DM_2}`]);

    // discord.js drops a message of a direct message channel that it does not know.
    const unknown = { channel_id: UNKNOWN_DM, channel_type: ChannelType.DM };
    deliver({ ...inDm, ...unknown, content: "lost" });
    expect(await say()).toBe("channel owner");
    expect(seen.prompts).not.toContain("lost");
    expect(seen.checks).toHaveLength(6);
  }, 60_000);

  it("in a group, bob does not ask Discord: the author is unknown, and the messages of its people stay in their order", async () => {
    const { seen, deliver, answered } = await onDuty(OWNED);
    seen.answers.push(() => new Promise<Response>(() => {}));
    const inGroup = { ...inDm, channel_id: GROUP };
    deliver({ ...inGroup, content: "first" });
    deliver({ ...inGroup, ...person({ id: OTHER }), content: "second" });
    await answered(2);
    expect(seen.prompts).toEqual(["first", "second"]);
    expect(seen.checks).toEqual([]);
    const authors = seen.facts.map((body) => JSON.parse(body.source as string).author);
    expect(authors).toEqual(["unknown", "unknown"]);
  }, 60_000);

  it("while the owner's direct message waits for its check, the turn of a server channel reaches the model", async () => {
    const { seen, deliver, answered } = await onDuty(OWNED);
    const check = Promise.withResolvers<Response>();
    seen.answers.push(() => check.promise);
    deliver({ ...inDm, content: "first" });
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

  it("without private_memories: the owner's direct message is checked too, and Flair gets no source", async () => {
    const { seen, deliver, answered } = await onDuty(OWNED, "ea");
    seen.answers.push(channelAs());
    deliver(inDm);
    await answered(1);
    deliver();
    await answered(2);
    expect(seen.checks).toEqual([CHECK]);
    for (const body of [...seen.facts, ...seen.summaries])
      expect(body).not.toHaveProperty("source");
  }, 60_000);

  // discord.js waits out a rate limit by itself, and no signal ends that wait.
  const limit = { status: 429, headers: { "retry-after": "3" } };
  it.each<[string, () => Response | Promise<Response>]>([
    ["does not answer", () => new Promise<never>(() => {})],
    ["limits the rate for three seconds", () => Response.json({ retry_after: 3 }, limit)],
  ])(
    "Discord %s: the turns wait two seconds together, stay in order and run with an unknown author; a later message asks again",
    async (_name, answer) => {
      const { seen, deliver, answered, say } = await onDuty(OWNED);
      seen.answers.push(answer);
      const started = Date.now();
      deliver({ ...inDm, content: "first" });
      deliver({ ...inDm, content: "second" });
      await until(() => seen.prompts.length > 0);
      const waited = Date.now() - started;
      expect(waited).toBeGreaterThan(1_900);
      expect(waited).toBeLessThan(2_900);
      await answered(2);
      expect(seen.prompts).toEqual(["first", "second"]);
      expect(seen.checks).toEqual([CHECK]);
      const unknown = '{"v":1,"via":"dm","author":"unknown","label":"office"}';
      expect(seen.facts.map((body) => body.source)).toEqual([unknown, unknown]);
      await until(() => Date.now() - started > 3_300);
      seen.answers.push(channelAs());
      expect(await say(inDm)).toBe("dm owner");
    },
    60_000,
  );

  it("no person's id is in a request, log line, memory or session file, however the check ends; the owner's mark is in the source alone, not in the summary's JSON content or the presence beat's label", async () => {
    const { seen, say } = await onDuty(OWNED);
    seen.answers.push(
      channelAs({ type: ChannelType.GroupDM }),
      () => Response.json({ message: "synthetic", code: 0 }, { status: 403 }),
      () => new Promise<never>(() => {}),
      channelAs(),
    );
    const said = [];
    for (const place of [{}, inDm])
      for (const turn of [person({ id: OTHER }), {}]) said.push(await say({ ...place, ...turn }));
    for (let i = 0; i < 3; i++) said.push(await say(inDm));
    expect(seen.checks).toEqual([CHECK, CHECK, CHECK, CHECK]);
    const inChannel = ["channel unknown", "channel owner"];
    expect(said).toEqual([...inChannel, ...Array(4).fill("dm unknown"), "dm owner"]);
    await until(() => seen.beats.length >= 14);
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
    expect(origins).toEqual([guild, guild, ...Array(5).fill(dm)]);
    const busy = (id: string) =>
      seen.beats.filter((beat) => beat.includes(`"currentTask":"discord ${id}"`));
    expect(new Set(busy(CHANNEL)).size).toBe(1);
    expect(new Set(busy(DM)).size).toBe(1);
  }, 60_000);

  it("an ownerUserId with another character than a digit refuses the start, naming the field", async () => {
    await expect(onDuty('  ownerUserId: "77x77"\n')).rejects.toThrow("/ownerUserId");
  }, 60_000);

  it("without ownerUserId the author of an ordinary Discord turn is unknown, and bob does not ask Discord", async () => {
    const { seen, say } = await onDuty("");
    expect(await say()).toBe("channel unknown");
    expect(await say({ channel_id: THREAD })).toBe("channel unknown");
    expect(await say(inDm)).toBe("dm unknown");
    expect(seen.checks).toEqual([]);
  }, 60_000);
});
