import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import {
  ChannelType,
  type DMChannel,
  Events,
  GatewayIntentBits,
  MessageType,
  Options,
  Status,
} from "discord.js";
import {
  type PiLike,
  wireDiscordCapability,
} from "../../../src/capabilities/discord/capability.js";
import {
  DiscordJsClient,
  shouldProcessMessage,
} from "../../../src/capabilities/discord/discord-js-client.js";
import type { DiscordMessage } from "../../../src/shell/discord-types.js";
import type { TurnOrigin } from "../../../src/shell/turn-origin.js";
import { DM, HUMAN } from "../../shell/google-fake-478.js";

// Covers construction/interface, the REST-path mapping (the client's `rest`
// manager stubbed at the call boundary), and the gateway MessageCreate mapping
// driven by real discord.js Message objects built from raw payloads with
// seeded guild/role/channel caches — no WebSocket and no network.

describe("DiscordJsClient", () => {
  it("can be constructed with a token", () => {
    const client = new DiscordJsClient({ token: "fake-token", botUserId: "12345" });
    expect(client).toBeDefined();
  });

  it("implements the DiscordClient interface shape", () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "12345" });
    expect(typeof client.on).toBe("function");
    expect(typeof client.connect).toBe("function");
    expect(typeof client.disconnect).toBe("function");
    expect(typeof client.reply).toBe("function");
    expect(typeof client.sendTyping).toBe("function");
  });

  it("registers a message handler without throwing", () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "12345" });
    expect(() => {
      client.on("message", () => {});
    }).not.toThrow();
  });
});

describe("outbound via REST (no gateway / login)", () => {
  interface RestCall {
    method: string;
    route: string;
    options?: { body?: Record<string, unknown>; query?: URLSearchParams };
  }
  // Stub the underlying discord.js client's REST manager (the only thing
  // outbound touches now — no channels.fetch, no login). GET returns raw API
  // messages (snake_case + a mentions ARRAY, as the real REST endpoint does),
  // or `single` when the caller asked for one message.
  function stubRest(client: DiscordJsClient, single?: unknown, postResult?: unknown): RestCall[] {
    const calls: RestCall[] = [];
    const rec =
      (method: string) =>
      async (route: string, options?: RestCall["options"]): Promise<unknown> => {
        calls.push({ method, route, options });
        if (method !== "get") return method === "post" ? postResult : undefined;
        if (single !== undefined) return single;
        return [
          {
            id: "m1",
            channel_id: "chan-1",
            author: { id: "111", username: "alice" },
            content: "hi",
            mentions: [{ id: "999", username: "thebot" }],
          },
          {
            id: "m2",
            channel_id: "chan-1",
            author: { id: "222", username: "bobby" },
            content: "yo",
            mentions: [],
          },
        ];
      };
    // biome-ignore lint/suspicious/noExplicitAny: test stub for a private field
    (client as any).client = { rest: { post: rec("post"), put: rec("put"), get: rec("get") } };
    return calls;
  }

  it("reply POSTs to the channel-messages route with content + reply reference", async () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "999" });
    const calls = stubRest(client);
    await client.reply("chan-1", "hello", { replyTo: "m9" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("post");
    expect(calls[0]?.route).toContain("chan-1");
    expect(calls[0]?.options?.body?.content).toBe("hello");
    expect((calls[0]?.options?.body?.message_reference as { message_id: string })?.message_id).toBe(
      "m9",
    );
  });

  it("reply omits the reference when there's no replyTo", async () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "999" });
    const calls = stubRest(client);
    await client.reply("chan-1", "plain");
    expect(calls[0]?.options?.body?.message_reference).toBeUndefined();
  });

  it("reply resolves with the id of the message it posted", async () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "999" });
    stubRest(client, undefined, { id: "sent-77" });
    const sent = await client.reply("chan-1", "hello");
    expect(sent).toEqual({ messageId: "sent-77" });
  });

  it("react PUTs the own-reaction route with the URL-encoded emoji", async () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "999" });
    const calls = stubRest(client);
    await client.react("chan-1", "m9", "✅");
    expect(calls[0]?.method).toBe("put");
    expect(calls[0]?.route).toContain("chan-1");
    expect(calls[0]?.route).toContain(encodeURIComponent("✅"));
  });

  it("sendTyping POSTs the channel-typing route with no body", async () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "999" });
    const calls = stubRest(client);
    await client.sendTyping("chan-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("post");
    expect(calls[0]?.route).toBe("/channels/chan-1/typing");
    expect(calls[0]?.options).toBeUndefined();
  });

  it("fetchRecent maps raw API messages (snake_case + mentions array → mentionsBot)", async () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "999" });
    stubRest(client);
    const out = await client.fetchRecent("chan-1", 10);
    expect(out.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(out[0]).toEqual({
      id: "m1",
      channelId: "chan-1",
      authorId: "111",
      authorName: "alice",
      content: "hi",
      mentionsBot: true, // botUserId 999 is in m1's mentions
      mentions: {
        botUserId: "999",
        users: { "999": "thebot" },
        roles: {},
        channels: {},
      },
    });
    expect(out[1]?.mentionsBot).toBe(false); // 999 not in m2's mentions
  });

  it("(4) with no resolved bot id, fetchRecent and fetchMessage carry mentions.botUserId null", async () => {
    const raw = {
      id: "m3",
      channel_id: "chan-1",
      author: { id: "111", username: "alice" },
      content: "hi",
      mentions: [{ id: "222", username: "bob", global_name: "Bob Global" }],
    };
    const client = new DiscordJsClient({ token: "fake" });
    stubRest(client, raw);
    const one = await client.fetchMessage("chan-1", "m3");
    expect(one?.mentions.botUserId).toBeNull();
    expect(one?.mentionsBot).toBe(false);

    stubRest(client);
    const recent = await client.fetchRecent("chan-1", 10);
    expect(recent[0]?.mentions.botUserId).toBeNull();
  });
});

// Real discord.js objects inside the DiscordJsClient's own Client: seed a
// guild, its roles and channels into the caches, then dispatch a raw
// MESSAGE_CREATE payload through the MessageCreate action (the same entry the
// gateway uses). This builds a real Message/MessageMentions, with no socket.
const GUILD = "100000000000000001";
const CHANNEL = "100000000000000010";
const NAMED_CHANNEL = "100000000000000011";
const CROSSPOST_CHANNEL = "100000000000000012";
const ROLE = "100000000000000020";
const DM_CHANNEL = "100000000000000030";
const AUTHOR = "100000000000000050";
const NICKED = "100000000000000051";
const GLOBAL = "100000000000000052";
const PLAIN = "100000000000000053";

interface ClientInternals {
  guilds: { _add: (data: unknown) => unknown };
  channels: { _add: (data: unknown, guild?: unknown) => unknown };
  actions: { MessageCreate: { handle: (data: unknown) => unknown } };
  rest: { post: (route: string, options?: unknown) => Promise<unknown> };
}

function internals(client: DiscordJsClient): ClientInternals {
  return (client as unknown as { client: ClientInternals }).client;
}

function seedGuild(client: DiscordJsClient): void {
  const inner = internals(client);
  inner.guilds._add({
    id: GUILD,
    name: "Guild One",
    channels: [
      { id: CHANNEL, name: "general", type: ChannelType.GuildText, guild_id: GUILD, position: 0 },
      {
        id: NAMED_CHANNEL,
        name: "announcements",
        type: ChannelType.GuildText,
        guild_id: GUILD,
        position: 1,
      },
    ],
    roles: [
      {
        id: ROLE,
        name: "Mods",
        color: 0,
        position: 1,
        permissions: "0",
        managed: false,
        mentionable: true,
        hoist: false,
      },
    ],
  });
  inner.channels._add({ id: DM_CHANNEL, type: ChannelType.DM });
}

function dispatch(client: DiscordJsClient, payload: Record<string, unknown>): void {
  internals(client).actions.MessageCreate.handle(payload);
}

describe("MessageCreate → mentions mapping (real discord.js Message)", () => {
  it("(1) maps a guild message: nickname > global_name > username, plus role and channel names", () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "999" });
    const received: DiscordMessage[] = [];
    client.on("message", (msg) => received.push(msg));
    seedGuild(client);

    dispatch(client, {
      id: "100000000000000040",
      channel_id: CHANNEL,
      guild_id: GUILD,
      author: { id: AUTHOR, username: "alice" },
      content: `<@999> <@${AUTHOR}> hi <@${NICKED}> <@${GLOBAL}> <@${PLAIN}> <#${NAMED_CHANNEL}> <@&${ROLE}>`,
      mentions: [
        { id: "999", username: "thebot" },
        { id: AUTHOR, username: "alice", global_name: "Alice Global" },
        {
          id: NICKED,
          username: "bob",
          global_name: "Bob Global",
          member: {
            nick: "Bobby",
            roles: [],
            joined_at: "2024-01-01T00:00:00.000Z",
            deaf: false,
            mute: false,
            flags: 0,
          },
        },
        { id: GLOBAL, username: "dave", global_name: "Dave Global" },
        { id: PLAIN, username: "carol", global_name: null },
      ],
      mention_roles: [ROLE],
    });

    expect(received).toHaveLength(1);
    expect(received[0]?.mentionsBot).toBe(true);
    expect(received[0]?.mentions).toEqual({
      botUserId: "999",
      users: {
        "999": "thebot",
        [AUTHOR]: "Alice Global",
        [NICKED]: "Bobby",
        [GLOBAL]: "Dave Global",
        [PLAIN]: "carol",
      },
      roles: { [ROLE]: "Mods" },
      channels: { [NAMED_CHANNEL]: "announcements" },
    });
  });

  it("(a) authorName uses the member display name, else global_name, else username", () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "999" });
    const received: DiscordMessage[] = [];
    client.on("message", (msg) => received.push(msg));
    seedGuild(client);

    const base = { channel_id: CHANNEL, guild_id: GUILD, content: "hi", mentions: [] };
    dispatch(client, {
      ...base,
      id: "100000000000000060",
      author: { id: NICKED, username: "bob", global_name: "Bob Global" },
      member: {
        nick: "Bobby",
        roles: [],
        joined_at: "2024-01-01T00:00:00.000Z",
        deaf: false,
        mute: false,
        flags: 0,
      },
    });
    dispatch(client, {
      ...base,
      id: "100000000000000061",
      author: { id: GLOBAL, username: "dave", global_name: "Dave Global" },
    });
    dispatch(client, {
      ...base,
      id: "100000000000000062",
      author: { id: PLAIN, username: "carol", global_name: null },
    });

    expect(received.map((m) => [m.authorId, m.authorName])).toEqual([
      [NICKED, "Bobby"],
      [GLOBAL, "Dave Global"],
      [PLAIN, "carol"],
    ]);
  });

  it("(5) maps a crossposted announcement channel mention to its name", () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "999" });
    const received: DiscordMessage[] = [];
    client.on("message", (msg) => received.push(msg));
    seedGuild(client);

    dispatch(client, {
      id: "100000000000000043",
      channel_id: CHANNEL,
      guild_id: GUILD,
      author: { id: AUTHOR, username: "alice" },
      content: `<#${CROSSPOST_CHANNEL}>`,
      mentions: [],
      mention_channels: [
        {
          id: CROSSPOST_CHANNEL,
          guild_id: GUILD,
          type: ChannelType.GuildAnnouncement,
          name: "announcements-crosspost",
        },
      ],
    });

    expect(received[0]?.mentions.channels).toEqual({
      [CROSSPOST_CHANNEL]: "announcements-crosspost",
    });
  });

  it("(f) skips a crossposted channel entry whose name is not a string", () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "999" });
    const received: DiscordMessage[] = [];
    client.on("message", (msg) => received.push(msg));
    seedGuild(client);

    dispatch(client, {
      id: "100000000000000045",
      channel_id: CHANNEL,
      guild_id: GUILD,
      author: { id: AUTHOR, username: "alice" },
      content: `<#${CROSSPOST_CHANNEL}>`,
      mentions: [],
      mention_channels: [
        {
          id: CROSSPOST_CHANNEL,
          guild_id: GUILD,
          type: ChannelType.GuildAnnouncement,
          name: null,
        },
      ],
    });

    expect(received[0]?.mentions.channels).toEqual({});
  });

  it("(6) keeps the cached channel's name when a channel is in both mention sources", () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "999" });
    const received: DiscordMessage[] = [];
    client.on("message", (msg) => received.push(msg));
    seedGuild(client);

    dispatch(client, {
      id: "100000000000000044",
      channel_id: CHANNEL,
      guild_id: GUILD,
      author: { id: AUTHOR, username: "alice" },
      content: `<#${NAMED_CHANNEL}>`,
      mentions: [],
      mention_channels: [
        {
          id: NAMED_CHANNEL,
          guild_id: GUILD,
          type: ChannelType.GuildAnnouncement,
          name: "crosspost-name",
        },
      ],
    });

    expect(received[0]?.mentions.channels).toEqual({
      [NAMED_CHANNEL]: "announcements",
    });
  });

  it("(2) maps a DM message (real members is null): global_name, else username", () => {
    const client = new DiscordJsClient({ token: "fake", botUserId: "999" });
    const received: DiscordMessage[] = [];
    client.on("message", (msg) => received.push(msg));
    seedGuild(client);

    expect(() =>
      dispatch(client, {
        id: "100000000000000041",
        channel_id: DM_CHANNEL,
        author: { id: AUTHOR, username: "alice" },
        content: `<@${GLOBAL}> <@${PLAIN}>`,
        mentions: [
          { id: GLOBAL, username: "dave", global_name: "Dave Global" },
          { id: PLAIN, username: "carol", global_name: null },
        ],
      }),
    ).not.toThrow();

    expect(received).toHaveLength(1);
    expect(received[0]?.guildId).toBeUndefined();
    expect(received[0]?.mentionsBot).toBe(false);
    expect(received[0]?.mentions).toEqual({
      botUserId: "999",
      users: { [GLOBAL]: "Dave Global", [PLAIN]: "carol" },
      roles: {},
      channels: {},
    });
  });

  it("(4) with no resolved bot id, the gateway message carries mentions.botUserId null", () => {
    const client = new DiscordJsClient({ token: "fake" });
    const received: DiscordMessage[] = [];
    client.on("message", (msg) => received.push(msg));
    seedGuild(client);

    dispatch(client, {
      id: "100000000000000042",
      channel_id: CHANNEL,
      guild_id: GUILD,
      author: { id: AUTHOR, username: "alice" },
      content: `<@${GLOBAL}> hello`,
      mentions: [{ id: GLOBAL, username: "dave", global_name: "Dave Global" }],
    });

    expect(received[0]?.mentions.botUserId).toBeNull();
    expect(received[0]?.mentionsBot).toBe(false);
  });
});

describe("shouldProcessMessage", () => {
  const own = "1472671820091232491"; // the agent's own bot id

  it("skips the agent's own messages (self-loop guard)", () => {
    expect(shouldProcessMessage(own, own)).toBe(false);
  });

  it("processes messages from a human", () => {
    expect(shouldProcessMessage("284437008405757953", own)).toBe(true);
  });

  it("processes messages from OTHER bots/agents (EA must hear hand-offs)", () => {
    expect(shouldProcessMessage("1472818438786383993", own)).toBe(true);
  });

  it("processes everything until our own id resolves (post-READY in practice)", () => {
    expect(shouldProcessMessage(own, undefined)).toBe(true);
  });
});

// The real client and the real capability wiring at the seam that matters:
// Discord's MessageCreate payload builds mentions, wireDiscordCapability
// renders them, and the admitted text is what the agent receives.
describe("real DiscordJsClient → wireDiscordCapability admission", () => {
  const BOT = "999";

  function wireRealClient(channelIds = [CHANNEL]): {
    client: DiscordJsClient;
    admitted: string[];
    origins: TurnOrigin[];
  } {
    const client = new DiscordJsClient({ token: "fake", botUserId: BOT });
    // No gateway login and no REST: outbound calls resolve locally.
    internals(client).rest.post = async () => undefined;
    const admitted: string[] = [];
    const origins: TurnOrigin[] = [];
    const pi: PiLike = { registerTool: () => {}, on: () => {} };
    wireDiscordCapability({
      pi,
      client,
      config: { tokenFile: "/secrets/bot.token", channelIds },
      admitTurn: (origin, content) => {
        origins.push(origin);
        admitted.push(content);
        return Promise.resolve([]);
      },
      log: () => {},
    });
    seedGuild(client);
    return { client, admitted, origins };
  }

  function message(id: string, content: string, mentions: Array<{ id: string; username: string }>) {
    return {
      id,
      channel_id: CHANNEL,
      guild_id: GUILD,
      author: { id: AUTHOR, username: "alice" },
      content,
      mentions,
    };
  }

  it("(i) renders the bot's own mention with its name beside another user", async () => {
    const { client, admitted } = wireRealClient();
    dispatch(
      client,
      message("100000000000000070", "<@111> <@999> what's the plan", [
        { id: "111", username: "AgentA" },
        { id: BOT, username: "Rocky" },
      ]),
    );
    await Promise.resolve();
    expect(admitted).toEqual(["@AgentA @Rocky what's the plan"]);
  });

  it("(ii) removes the bot's own mention when it is the only one", async () => {
    const { client, admitted } = wireRealClient();
    dispatch(
      client,
      message("100000000000000071", "<@999> what's the brief?", [{ id: BOT, username: "Rocky" }]),
    );
    await Promise.resolve();
    expect(admitted).toEqual(["what's the brief?"]);
  });

  it("(iii) makes no admission for a message that is only the bot's mention", async () => {
    const { client, admitted } = wireRealClient();
    dispatch(client, message("100000000000000072", "<@999>", [{ id: BOT, username: "Rocky" }]));
    await Promise.resolve();
    expect(admitted).toEqual([]);
  });

  it("(iv) the turn's origin names the server of a server message, and none for a DM (#600)", async () => {
    const { client, origins } = wireRealClient([CHANNEL, DM_CHANNEL]);
    const mentions = [{ id: BOT, username: "Rocky" }];
    const guild = message("100000000000000073", "<@999> hello", mentions);
    dispatch(client, guild);
    // Discord's payload for a DM has no guild_id.
    const { guild_id: _none, ...dm } = guild;
    dispatch(client, { ...dm, id: "100000000000000074", channel_id: DM_CHANNEL });
    await Promise.resolve();
    expect(origins).toEqual([
      { kind: "discord", channelId: CHANNEL, guildId: GUILD },
      { kind: "discord", channelId: DM_CHANNEL },
    ]);
  });
});

// The check runs through the real REST manager, over a fake `fetch`.
describe("the pinned private DM (bob#478)", () => {
  const realFetch = globalThis.fetch;
  // Requests that no test names.
  const unexpected: string[] = [];
  afterEach(() => {
    globalThis.fetch = realFetch;
    mock.restore();
    expect(unexpected.splice(0)).toEqual([]);
  });
  const BOT = "999999999999999999";
  const OTHER = "555555555555555555";
  const GROUP = "100000000000000040";
  const API = "/api/v10/channels";
  const REACTION = `${API}/${DM}/messages/5/reactions/${encodeURIComponent("✅")}/@me`;
  const UNAVAILABLE = "discord: private DM unavailable. Check the configured DM and reconnect.";
  const NOW = Date.parse("2026-01-01T00:00:00Z");
  const human = { id: HUMAN, username: "human", bot: false };
  const typed = { channel_type: ChannelType.DM };
  const channelOf = (ids: string[], over: object = {}) => {
    return { id: DM, type: ChannelType.DM, recipients: ids.map((id) => ({ id })), ...over };
  };
  const found = () => Response.json(channelOf([HUMAN]));
  const until = async (done: () => boolean) => {
    const deadline = Date.now() + 5_000;
    while (!done() && Date.now() < deadline) await new Promise((next) => setImmediate(next));
  };

  function open(answer: () => Response | Promise<Response> = found, over: object = {}) {
    const requests: string[] = [];
    // bob#601: Discord answers a posted message with that message, or with an error.
    const posted: Array<Record<string, unknown>> = [];
    const discord = { status: 200, messages: 0 };
    const created = ({ content, nonce, flags }: Record<string, unknown>) => ({
      ...{ id: `${900 + ++discord.messages}`, channel_id: DM, type: 0, content, nonce, flags },
      ...{ author: { id: BOT, username: "bot", bot: true }, timestamp: "2026-01-01T00:00:00Z" },
      ...{ edited_timestamp: null, tts: false, mention_everyone: false, pinned: false },
      ...{ mentions: [], mention_roles: [], attachments: [], embeds: [], components: [] },
    });
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const request = `${init?.method} ${new URL(String(url)).pathname}`;
      requests.push(request);
      if (request === `GET ${API}/${DM}`) return answer();
      if (request === `PUT ${REACTION}`) return new Response(null, { status: 204 });
      if (request !== `POST ${API}/${DM}/messages`) {
        unexpected.push(request);
        return Response.json({ message: "synthetic", code: 0 }, { status: 404 });
      }
      const body = JSON.parse(String(init.body));
      posted.push(body);
      const { status } = discord;
      if (status !== 200) return Response.json({ message: "synthetic", code: 0 }, { status });
      return Response.json(created(body));
    }) as unknown as typeof fetch;
    const served: string[] = [];
    const ordinary: string[] = [];
    const admit = async (text: string) => void served.push(text);
    // bob#601: whether the grant is current, how often that was asked, and the clock.
    const grant = { current: (): boolean => false, asked: 0 };
    const answersNow = () => {
      grant.asked += 1;
      return grant.current();
    };
    const clock = { now: NOW };
    const now = () => clock.now;
    const privateDm = { channelId: DM, principalId: HUMAN, admit, answersNow };
    // Unless `over` says otherwise, the configured bot id is not the authenticated one.
    const options = { token: "fake", botUserId: AUTHOR, privateDm, now, ...over };
    const client = new DiscordJsClient(options);
    client.on("message", (m) => ordinary.push(m.fromOwner ? `owner: ${m.content}` : m.content));
    // biome-ignore lint/suspicious/noExplicitAny: the wrapped discord.js client
    const inner = (client as any).client;
    inner.user = { id: BOT };
    const settle = async () => {
      do await new Promise((resolve) => setImmediate(resolve));
      while ((client as unknown as { dmCheckRunning: boolean }).dmCheckRunning);
    };
    const on = (event: Events, ...args: unknown[]) => {
      inner.emit(event, ...args);
      return settle();
    };
    const send = (content: unknown, over: object = {}) => {
      const raw = { id: "1", channel_id: DM, type: 0, author: human, content };
      // As on the wire: an undefined field is absent.
      const packet = JSON.parse(JSON.stringify({ ...raw, ...over }));
      return inner.actions.MessageCreate.handle(packet).message;
    };
    const seen = { requests, posted, discord, served, ordinary, grant, clock };
    return { client, inner, channels: inner.channels, ...seen, on, send };
  }

  it("verify-once: drops messages until a check succeeds, starts one check at a time, and none after a success", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const last = Promise.withResolvers<Response>();
    const answers = [
      async () => Response.json({ message: "synthetic" }, { status: 404 }),
      async () => Promise.reject(new Error("synthetic detail")),
      () => last.promise,
    ];
    const t = open(() => answers[t.requests.length - 1]?.() ?? found());
    expect(t.inner.options.intents.has(GatewayIntentBits.DirectMessages)).toBe(true);
    for (const event of [Events.ShardReady, Events.ShardResume]) {
      await t.on(event);
      t.send("unverified", typed);
    }
    const checked = t.on(Events.ShardReady);
    t.on(Events.ShardResume);
    t.send("while checking", typed);
    last.resolve(found());
    await checked;
    t.send("verified");
    for (const event of [Events.ShardReconnecting, Events.ShardResume, Events.ShardDisconnect])
      await t.on(event, 0, 0);
    t.send("reconnecting");
    await t.on(Events.ShardReady);
    t.send("reconnected");
    expect(t.served).toEqual(["verified", "reconnecting", "reconnected"]);
    expect(t.requests).toEqual(Array(3).fill(`GET /api/v10/channels/${DM}`));
    expect(log.mock.calls).toEqual([[UNAVAILABLE]]);
  });

  it("fresh-channel: the fetched id, type and recipients decide, whatever was cached", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    for (const [raw, admitted] of [
      [channelOf([HUMAN]), true],
      [channelOf([HUMAN, BOT]), true],
      [channelOf([BOT, HUMAN]), true],
      [channelOf([HUMAN, HUMAN]), false],
      [channelOf([HUMAN, OTHER]), false],
      [channelOf([HUMAN, AUTHOR]), false],
      [channelOf([HUMAN, BOT, OTHER]), false],
      [channelOf([BOT]), false],
      [channelOf([`${HUMAN},${BOT}`]), false],
      [channelOf([], { recipients: undefined }), false],
      [channelOf([HUMAN], { id: OTHER }), false],
      [channelOf([HUMAN], { type: ChannelType.GroupDM }), false],
      [null, false],
    ] as const) {
      const t = open(() => Response.json(raw));
      t.channels._add(channelOf([admitted ? OTHER : HUMAN]));
      await t.on(Events.ShardReady);
      t.send("hi");
      expect(t.served, JSON.stringify(raw)).toEqual(admitted ? ["hi"] : []);
      expect(log.mock.calls.splice(0)).toEqual(admitted ? [] : [[UNAVAILABLE]]);
    }
  });

  it("own-principal: a grant that names this bot as the human verifies no DM", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const t = open(() => Response.json(channelOf([HUMAN, OTHER])));
    t.inner.user = { id: HUMAN };
    await t.on(Events.ShardReady);
    await t.on(Events.ShardResume);
    expect(t.requests).toHaveLength(2);
    expect(log.mock.calls).toEqual([[UNAVAILABLE]]);
  });

  it("another-author: a refused message does not keep the human's next one out", async () => {
    const t = open();
    await t.on(Events.ShardReady);
    const other = { ...human, id: OTHER };
    t.send("another author", { ...typed, author: other });
    expect(t.channels.cache.get(DM).recipientIds).toEqual([HUMAN]);
    t.send("after it");
    t.channels.cache.clear();
    t.send("another author, channel not cached", { ...typed, author: other });
    t.send("after both");
    expect(t.served).toEqual(["after it", "after both"]);
    expect(t.requests).toHaveLength(1);
  });

  it("dm-cache: keeps no message of the one-to-one DM, and a typed message is admitted after eviction", async () => {
    const t = open();
    await t.on(Events.ShardReady);
    t.send("typeless");
    t.send("own reply", { author: { ...human, id: BOT, bot: true } });
    expect(t.channels.cache.get(DM).messages.cache.size).toBe(0);
    t.channels.cache.clear();
    t.send("typed", typed);
    expect(t.served).toEqual(["typeless", "typed"]);
  });

  it("private-route: with the DM unverified, a guild message keeps its path; the DM, another DM and an uncached guild channel do not reach it", async () => {
    spyOn(console, "error").mockImplementation(() => {});
    const t = open(() => Response.json(channelOf([OTHER])));
    seedGuild(t.client);
    await t.on(Events.ShardReady);
    t.send("private");
    t.send("guild", { channel_id: CHANNEL, guild_id: GUILD });
    t.send("uncached", { channel_id: OTHER, guild_id: GUILD, channel_type: 0 });
    t.send("another DM", { ...typed, channel_id: OTHER });
    expect(t.ordinary).toEqual(["guild"]);
  });

  // bob#612: `ownerUserId` without a Google policy, and with one.
  const OWNED = { privateDm: undefined, ownerUserId: HUMAN, botUserId: BOT };
  const inGroup = { channel_id: GROUP, channel_type: ChannelType.GroupDM };
  const asReply = { type: MessageType.Reply, message_reference: { message_id: "5" } };

  it("owner-dm: with ownerUserId, the owner's DM arrives from a channel that is not cached; messages of uncached server channels do not", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const t = open(found, OWNED);
    seedGuild(t.client);
    t.send("uncached", { channel_id: OTHER, guild_id: GUILD, channel_type: ChannelType.GuildText });
    const thread = { channel_id: `${OTHER}1`, channel_type: ChannelType.PublicThread };
    t.send("uncached thread", { ...thread, guild_id: GUILD });
    t.send("guild", { channel_id: CHANNEL, guild_id: GUILD });
    // Without channel_type, discord.js does not deliver it.
    t.send("mine, typeless");
    expect(t.channels.cache.has(DM)).toBe(false);
    t.send("mine", typed);
    await until(() => t.ordinary.length > 1);
    expect(t.ordinary).toEqual(["owner: guild", "owner: mine"]);
    expect(t.requests).toEqual([`GET ${API}/${DM}`]);
    // The bot's own messages come back through the gateway: no line about them.
    t.send("own answer", { ...typed, author: { ...human, id: BOT, bot: true } });
    expect(log.mock.calls).toEqual([]);
    // bob listens to the same events as without the setting.
    const plain = new DiscordJsClient({ token: "fake" });
    expect(t.inner.eventNames()).toEqual(internals(plain).eventNames());
  });

  it.each([
    ["ownerUserId", OWNED, 1],
    ["a private DM", {}, 0],
    ["both", { ownerUserId: HUMAN }, 0],
  ])(
    "owner-dm: with %s discord.js keeps no message of a DM or a group",
    async (_name, over, lines) => {
      const log = spyOn(console, "error").mockImplementation(() => {});
      const t = open(found, over);
      for (const author of [human, { ...human, id: OTHER }])
        for (const place of [typed, inGroup]) t.send("hi", { ...place, author });
      const kept = [DM, GROUP].map((id) => t.channels.cache.get(id).messages.cache.size);
      expect(kept).toEqual([0, 0]);
      // With ownerUserId alone, the first message that is dropped has a line.
      expect(log.mock.calls).toHaveLength(lines);
    },
  );

  it.each([
    ["alone", {}, "guild"],
    ["and ownerUserId", { ownerUserId: HUMAN }, "owner: guild"],
  ])(
    "owner-dm: with a private DM %s that one keeps its path, checked once; of the rest only a server channel's messages go on",
    async (_name, over, guild) => {
      const t = open(found, over);
      seedGuild(t.client);
      await t.on(Events.ShardReady);
      t.send("private");
      const cached = [
        { id: `${OTHER}1`, type: ChannelType.DM },
        { id: `${OTHER}2`, type: ChannelType.GroupDM, name: "group" },
        { id: `${OTHER}3`, type: ChannelType.GroupDM, name: null },
      ];
      for (const channel of cached) t.channels._add(channel);
      const places = cached.map(({ id }) => ({ channel_id: id }));
      for (const place of [...places, { ...typed, channel_id: OTHER }, inGroup])
        for (const author of [human, { ...human, id: OTHER }])
          for (const form of [{}, asReply]) t.send("no", { ...place, ...form, author });
      const inGuild = { channel_id: CHANNEL, guild_id: GUILD };
      t.send("guild", inGuild);
      t.send("another person", { ...inGuild, id: "2", author: { ...human, id: OTHER } });
      await t.on(Events.ShardResume);
      expect(t.served).toEqual(["private"]);
      expect(t.ordinary).toEqual([guild, "another person"]);
      expect(t.requests).toEqual([`GET ${API}/${DM}`]);
    },
  );

  it("owner-dm: a reply and a reaction go to a DM that was never cached", async () => {
    const t = open(found, OWNED);
    expect(await t.client.reply(DM, "yes", { replyTo: "5" })).toEqual({ messageId: "901" });
    await t.client.react(DM, "5", "✅");
    expect(t.requests).toEqual([`POST ${API}/${DM}/messages`, `PUT ${REACTION}`]);
    expect(t.posted).toMatchObject([{ content: "yes", message_reference: { message_id: "5" } }]);
    expect(t.channels.cache.size).toBe(0);
  });

  it("no-policy: with neither, the client keeps discord.js's partials and its cache of the messages of DMs and groups", () => {
    const t = new DiscordJsClient({ token: "fake" });
    const received: string[] = [];
    t.on("message", (m) => received.push(m.content));
    seedGuild(t);
    const { channels } = internals(t);
    channels._add({ id: GROUP, type: ChannelType.GroupDM, name: "group" });
    const raw = { id: "1", type: 0, author: human, content: "ordinary" };
    dispatch(t, { ...raw, channel_id: DM_CHANNEL });
    dispatch(t, { ...raw, channel_id: GROUP });
    dispatch(t, { ...raw, channel_id: DM, ...typed });
    expect(received).toEqual(["ordinary", "ordinary"]);
    expect(t).toMatchObject({ client: { options: { partials: [] } } });
    const maxSize = Options.DefaultMakeCacheSettings.MessageManager;
    const { cache } = channels as unknown as { cache: Map<string, DMChannel> };
    for (const id of [DM_CHANNEL, GROUP])
      expect(cache.get(id)?.messages.cache).toMatchObject({ size: 1, maxSize });
  });

  const recipients = (ids?: string[]) => (dm: DMChannel) => {
    dm.recipientIds = ids as string[];
  };
  const asGroup = ({ client: { channels } }: DMChannel) => {
    channels.cache.delete(DM);
    (channels as unknown as ClientInternals["channels"])._add({ id: DM, type: 3, name: "group" });
  };
  const reference = { type: 1, channel_id: OTHER };
  const attachments = [{ id: "1" }];
  type Verdict = "admit" | "form" | "nothing";
  const rows: Array<[string, Verdict, object, ((dm: DMChannel) => void)?]> = [
    ["exact-human: the human and this bot", "admit", {}, recipients([HUMAN, BOT])],
    ["exact-human: this bot and the human", "admit", {}, recipients([BOT, HUMAN])],
    ["exact-human: a duplicate", "nothing", {}, recipients([HUMAN, HUMAN])],
    ["exact-human: another second id", "nothing", {}, recipients([HUMAN, OTHER])],
    ["exact-human: a third id", "nothing", {}, recipients([HUMAN, BOT, OTHER])],
    ["exact-human: no recipients", "nothing", {}, recipients()],
    ["exact-human: a group", "nothing", {}, asGroup],
    [
      "exact-human: another author, the channel's own id",
      "nothing",
      { author: { ...human, id: DM } },
    ],
    ["exact-human: no author", "nothing", { author: undefined }],
    ["exact-human: a bot author", "nothing", { author: { ...human, bot: true } }],
    ["exact-human: a webhook", "nothing", { webhook_id: OTHER }],
    ["exact-human: a guild", "nothing", { guild_id: GUILD }],
    ["exact-human: another DM", "nothing", { ...typed, channel_id: OTHER }],
    ["original-only: unchanged text", "admit", { content: `> quoted\n <@${OTHER}> **a**\n` }],
    ["original-only: text with an attachment", "admit", { attachments }],
    ["original-only: an attachment alone", "form", { content: "", attachments }],
    ["original-only: whitespace", "form", { content: " \n" }],
    ["original-only: no content", "nothing", { content: undefined }],
    ["original-only: an edit time", "form", { edited_timestamp: "2026-01-01T00:00:00Z" }],
    ["original-only: a reply", "form", { type: MessageType.Reply }],
    ["original-only: a forward", "form", { message_reference: reference }],
    ["original-only: another type", "form", { type: MessageType.ChannelPinnedMessage }],
    ["original-only: no type", "nothing", { type: undefined }],
  ];
  // bob#601: a form is refused, and the client asks once whether it may say so.
  for (const [name, verdict, over, arrange] of rows) {
    it(`${name}: ${verdict}`, async () => {
      const t = open();
      await t.on(Events.ShardReady);
      arrange?.(t.channels.cache.get(DM));
      const { content } = { content: "hi", ...over };
      t.send(content, over);
      expect(t.served).toEqual(verdict === "admit" ? [content as string] : []);
      expect(t.grant.asked).toBe(verdict === "form" ? 1 : 0);
      expect(t.ordinary).toEqual([]);
    });
  }

  it("original-only: a changed message is not admitted again", async () => {
    const t = open();
    await t.on(Events.ShardReady);
    const message = t.send("first");
    const edited_timestamp = "2026-01-01T00:00:00Z";
    const before = message._update({ content: "changed", edited_timestamp });
    expect([before.content, message.content]).toEqual(["first", "changed"]);
    await t.on(Events.MessageUpdate, before, message);
    expect(t.served).toEqual(["first"]);
  });

  // bob#601: The create and update objects in this group go through discord.js's gateway
  // dispatch. Shard readiness and the null packet are emitted directly.
  describe("a message that is refused for its form gets one fixed line (bob#601)", () => {
    const LINE = {
      content:
        "I only read new messages with text here, not replies, forwards or edits. Please send your question as a new message.",
      nonce: expect.stringMatching(/^[0-9a-f]{25}$/),
      enforce_nonce: true,
      allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
      flags: 4,
    };
    const REFUSED = "discord: a message in the private DM was refused for its form;";
    const SENT = [`${REFUSED} the line that says so was sent.`];
    const FAILED = [`${REFUSED} sending the line that says so failed.`];
    const CHECK = `GET /api/v10/channels/${DM}`;
    const POST = `POST /api/v10/channels/${DM}/messages`;
    const MINUTE = 60_000;
    const of = (type: number) => ({ type, channel_id: DM, message_id: "7" });
    const reply = { type: MessageType.Reply, message_reference: of(0) };
    const forward = { content: "", message_reference: of(1) };
    const at = (ms: number) => ({ edited_timestamp: new Date(NOW + ms).toISOString() });
    const sticker = { id: "2", name: "synthetic-sticker", format_type: 1 };
    const forms: Array<[string, object]> = [
      ["a reply", reply],
      ["a forward", { ...forward, message_snapshots: [{ message: { content: "synthetic" } }] }],
      ["an edited text", at(1)],
      ["an attachment alone", { content: "", attachments: [{ id: "1", filename: "a.png" }] }],
      ["a sticker alone", { content: "", sticker_items: [sticker] }],
      ["another type", { type: MessageType.ChannelPinnedMessage, content: "" }],
    ];

    async function live(answer?: () => Response | Promise<Response>) {
      const t = open(answer);
      const log = spyOn(console, "error").mockImplementation(() => {});
      t.grant.current = () => true;
      const gateway = new EventEmitter();
      Object.assign(t.inner.ws, { _ws: gateway, status: Status.Ready });
      t.inner.ws.attachEvents();
      const shard = { status: Status.Ready };
      t.inner.ws.shards.set(0, shard);
      await t.on(Events.ShardReady);
      const event = (type: string, over: object) => {
        const raw = { id: "1", channel_id: DM, type: 0, author: human, content: "synthetic words" };
        const d = JSON.parse(JSON.stringify({ ...raw, ...typed, ...over }));
        gateway.emit("dispatch", { data: { op: 0, s: 1, t: type, d }, shardId: 0 });
      };
      const create = (over: object = {}) => event("MESSAGE_CREATE", over);
      const update = (over: object = {}) => event("MESSAGE_UPDATE", over);
      // What was posted and logged since the last call. The tests that expect a line and
      // the tests that expect none wait equally long.
      const outcome = async () => {
        for (let turn = 0; turn < 50; turn += 1) await new Promise((next) => setImmediate(next));
        return [t.posted.splice(0), log.mock.calls.splice(0)];
      };
      return { ...t, log, shard, create, update, outcome };
    }

    for (const [name, over] of forms) {
      it(`${name} from the human: one line, not admitted, and a good message right after it is`, async () => {
        const t = await live();
        t.create(over);
        t.create({ content: "a good one" });
        expect(await t.outcome()).toEqual([[LINE], [SENT]]);
        expect(t.requests).toEqual([CHECK, POST]);
        expect([t.served, t.ordinary]).toEqual([["a good one"], []]);
      });
    }

    it("the same forms from anyone else, a bot, a webhook or a guild: nothing", async () => {
      const t = await live();
      for (const [name, over] of forms) {
        for (const who of [
          { author: { ...human, id: OTHER } },
          { author: { ...human, bot: true } },
          { author: { ...human, id: BOT, bot: true } },
          { webhook_id: OTHER },
          { guild_id: GUILD },
          { channel_id: OTHER },
        ]) {
          t.create({ ...over, ...who });
          expect(await t.outcome(), `${name} ${JSON.stringify(who)}`).toEqual([[], []]);
        }
      }
      t.create(reply);
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
      expect([t.served, t.ordinary]).toEqual([[], []]);
    });

    it("the same forms in a DM that is not verified, or that holds a third person: nothing", async () => {
      const unverified = await live(() => Response.json(channelOf([HUMAN, OTHER])));
      expect(await unverified.outcome()).toEqual([[], [[UNAVAILABLE]]]);
      const third = await live();
      for (const [name, over] of forms) {
        unverified.create(over);
        expect(await unverified.outcome(), name).toEqual([[], []]);
        for (const ids of [[HUMAN, OTHER], [HUMAN, BOT, OTHER], [OTHER]]) {
          third.channels.cache.get(DM).recipientIds = ids;
          third.create(over);
          expect(await third.outcome(), `${name} ${ids}`).toEqual([[], []]);
        }
      }
      third.create(reply);
      expect(await third.outcome()).toEqual([[LINE], [SENT]]);
    });

    it("the same forms while the grant is not current, or cannot be read: nothing", async () => {
      const t = await live();
      const unreadable = () => {
        throw new Error("synthetic detail");
      };
      for (const current of [() => false, unreadable]) {
        t.grant.current = current;
        for (const [name, over] of forms) {
          t.create(over);
          expect(await t.outcome(), name).toEqual([[], []]);
        }
      }
      t.grant.current = () => true;
      t.create(reply);
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
    });

    it("at most one line in a minute, counted from the last one that was tried", async () => {
      const t = await live();
      t.create(reply);
      t.create(forward);
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
      t.clock.now += MINUTE - 1;
      t.create(reply);
      expect(await t.outcome()).toEqual([[], []]);
      t.clock.now += 1;
      t.create(reply);
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
      t.clock.now += MINUTE - 1;
      t.create(reply);
      expect(await t.outcome()).toEqual([[], []]);
    });

    it("a send that fails, or an attempt without a connection, is logged, not repeated and not thrown, and counts for the minute", async () => {
      const t = await live();
      t.discord.status = 500;
      t.create(reply);
      t.create({ content: "a good one" });
      expect(await t.outcome()).toEqual([[LINE], [FAILED]]);
      expect(t.served).toEqual(["a good one"]);
      t.discord.status = 200;
      t.create(reply);
      expect(await t.outcome()).toEqual([[], []]);
      t.clock.now += MINUTE;
      // Without a connection the private link posts nothing.
      t.shard.status = Status.Connecting;
      t.create(reply);
      expect(await t.outcome()).toEqual([[], [FAILED]]);
      t.shard.status = Status.Ready;
      t.clock.now += MINUTE - 1;
      t.create(reply);
      expect(await t.outcome()).toEqual([[], []]);
      t.clock.now += 1;
      t.create(reply);
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
    });

    it("a message and an edit share the minute", async () => {
      const t = await live();
      t.create(reply);
      t.update(at(1));
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
      t.clock.now += MINUTE;
      t.update(at(2));
      t.create(reply);
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
    });

    it("nothing of the refused message is in the line or in any log", async () => {
      const t = await live();
      const others = (["log", "warn", "info", "debug"] as const).map((level) =>
        spyOn(console, level).mockImplementation(() => {}),
      );
      const author = { ...human, username: "synthetic-name", global_name: "Synthetic Name" };
      // With `enforce_nonce`, a recent nonce of the same author returns the earlier message.
      const nonces = new Set<unknown>();
      const edit: [string, object] = ["an edit", at(2)];
      for (const [name, over] of [...forms, edit]) {
        const event = name === "an edit" ? t.update : t.create;
        event({ id: "424242424242", author, ...over });
        const [posted, logged] = await t.outcome();
        nonces.add((posted?.[0] as { nonce?: unknown } | undefined)?.nonce);
        const said = JSON.stringify([posted, logged]);
        expect(said).toContain(REFUSED);
        for (const part of ["424242424242", HUMAN, DM, "ynthetic", "a.png"])
          expect(said).not.toContain(part);
        t.clock.now += MINUTE;
      }
      expect(nonces.size).toBe(forms.length + 1);
      expect(others.map((spy) => spy.mock.calls)).toEqual([[], [], [], []]);
    });

    it("an edit by the human: a new edit time gets the line, at most one a minute, and is never admitted", async () => {
      const t = await live();
      const updates: unknown[] = [];
      t.inner.on(Events.MessageUpdate, (m: unknown) => updates.push(m));
      t.create({ content: "https://example.com" });
      const silent = async (over: object, why: string) => {
        t.update(over);
        expect(await t.outcome(), why).toEqual([[], []]);
      };
      await silent({ embeds: [{ type: "link" }] }, "a link preview");
      await silent({ edited_timestamp: null, ...reply }, "a link preview in a reply");
      await silent({ ...at(-1), pinned: true }, "a pin of a message edited before the check");
      await silent(at(0), "an edit at the time of the check");
      t.update(at(5));
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
      await silent(at(10), "a second edit in the same minute");
      t.clock.now += MINUTE;
      await silent({ ...at(10), embeds: [{ type: "link" }] }, "a link preview after an edit");
      await silent({ ...at(5), pinned: true }, "a pin after an edit");
      t.update(at(MINUTE));
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
      expect([t.served, t.ordinary]).toEqual([["https://example.com"], []]);
      expect(updates).toEqual([]); // discord.js itself reports none of them
    });

    it("an edit by anyone else, elsewhere or without a verified DM: nothing, and it moves no edit time; without a current grant it counts, silently", async () => {
      const unverified = await live(() => Response.json(channelOf([HUMAN, OTHER])));
      expect(await unverified.outcome()).toEqual([[], [[UNAVAILABLE]]]);
      unverified.update(at(1));
      expect(await unverified.outcome()).toEqual([[], []]);
      const t = await live();
      t.channels._add(channelOf([HUMAN], { id: OTHER }));
      for (const who of [
        { author: { ...human, id: OTHER } },
        { author: { ...human, bot: true } },
        { webhook_id: OTHER },
        { guild_id: GUILD },
        { channel_id: OTHER },
      ]) {
        t.update({ ...at(10), ...who });
        expect(await t.outcome(), JSON.stringify(who)).toEqual([[], []]);
      }
      t.grant.current = () => false;
      t.update(at(3));
      expect(await t.outcome()).toEqual([[], []]);
      t.grant.current = () => true;
      t.update({ ...at(3), pinned: true });
      expect(await t.outcome()).toEqual([[], []]);
      t.update(at(4));
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
    });

    it("an edited message that arrives as a new one counts its edit time, also inside the minute", async () => {
      const once = await live();
      once.create(at(5));
      expect(await once.outcome()).toEqual([[LINE], [SENT]]);
      once.clock.now += MINUTE;
      once.update({ ...at(5), pinned: true });
      expect(await once.outcome()).toEqual([[], []]);
      once.update(at(6));
      expect(await once.outcome()).toEqual([[LINE], [SENT]]);
      const t = await live();
      const silent = async (over: object) => {
        t.clock.now += MINUTE;
        t.update({ ...over, embeds: [{ type: "link" }] });
        t.update({ ...over, pinned: true });
        expect(await t.outcome()).toEqual([[], []]);
      };
      t.create(at(5));
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
      t.create(at(6));
      expect(await t.outcome()).toEqual([[], []]);
      await silent(at(5));
      await silent(at(6));
      t.update(at(7));
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
    });

    it("an update without a usable author, type, text or edit time: nothing, no exception, and a valid edit after it counts", async () => {
      const t = await live();
      const malformed: object[] = [
        { author: undefined },
        { author: null },
        { author: "x" },
        { author: { ...human, id: undefined } },
        { author: { ...human, bot: null } },
        { author: { ...human, bot: "false" } },
        { type: undefined },
        { type: "0" },
        { content: undefined },
        { content: null },
        { content: 7 },
        { edited_timestamp: undefined },
        { edited_timestamp: { toString: null } },
        { edited_timestamp: [at(MINUTE).edited_timestamp] },
        { edited_timestamp: NOW + MINUTE },
        { edited_timestamp: "synthetic" },
      ];
      expect(() => t.inner.ws.emit("MESSAGE_UPDATE", null, 0)).not.toThrow();
      for (const [n, over] of malformed.entries()) {
        const why = `${n} ${JSON.stringify(over)}`;
        expect(() => t.update({ ...at(n + 1), ...over }), why).not.toThrow();
        expect(await t.outcome(), why).toEqual([[], []]);
        t.update(at(n + 1));
        expect(await t.outcome(), why).toEqual([[LINE], [SENT]]);
        t.clock.now += MINUTE;
      }
    });

    it("an edit is judged from the packet: it changes no cache of discord.js and needs none", async () => {
      const t = await live();
      seedGuild(t.client);
      const guild = { channel_id: CHANNEL, guild_id: GUILD, channel_type: 0 };
      t.create({ ...guild, id: "77", content: "newer text" });
      const cached = () => t.channels.cache.get(CHANNEL).messages.cache.get("77")?.content;
      const recipients = () => t.channels.cache.get(DM).recipientIds;
      expect(cached()).toBe("newer text");
      // The human edits a reply to a forward of that guild message, as it was before.
      const message_reference = { type: 1, channel_id: CHANNEL, guild_id: GUILD, message_id: "77" };
      const message_snapshots = [{ message: { type: 0, content: "older text" } }];
      const forwarded = { id: "7", channel_id: DM, type: 0, author: human, content: "" };
      const referenced_message = { ...forwarded, message_reference, message_snapshots };
      t.update({ ...at(1), ...reply, referenced_message });
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
      expect([cached(), recipients()]).toEqual(["newer text", [HUMAN]]);
      t.clock.now += MINUTE;
      t.update({ ...at(2), embeds: null, author: { ...human, bot: true } });
      expect(await t.outcome()).toEqual([[], []]);
      expect([t.inner.users.cache.get(HUMAN).bot, recipients()]).toEqual([false, [HUMAN]]);
      const author = { id: HUMAN, username: "human" }; // Discord may leave out a false `bot`
      t.create({ content: "a good one", author });
      expect(t.served).toEqual(["a good one"]);
      t.channels.cache.delete(DM);
      expect(() => t.update({ ...at(2), embeds: null, author })).not.toThrow();
      expect(await t.outcome()).toEqual([[LINE], [SENT]]);
    });

    it("without a private DM the client listens to no update", () => {
      const listeners = (client: DiscordJsClient) =>
        // biome-ignore lint/suspicious/noExplicitAny: the wrapped discord.js client
        (client as any).client.ws.listenerCount("MESSAGE_UPDATE");
      expect(listeners(new DiscordJsClient({ token: "fake" }))).toBe(0);
      expect(listeners(open().client)).toBe(1);
    });
  });
});
