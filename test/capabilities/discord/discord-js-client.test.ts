import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { ChannelType, type DMChannel, Options } from "discord.js";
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
describe("the owner's direct messages (#612)", () => {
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
  const DM = "222222222222222222";
  const HUMAN = "111111111111111111";
  const API = "/api/v10/channels";
  const REACTION = `${API}/${DM}/messages/5/reactions/${encodeURIComponent("✅")}/@me`;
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

  function open(answer: () => Response | Promise<Response> = found) {
    const requests: string[] = [];
    const posted: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const request = `${init?.method} ${new URL(String(url)).pathname}`;
      requests.push(request);
      if (request === `GET ${API}/${DM}`) return answer();
      if (request === `PUT ${REACTION}`) return new Response(null, { status: 204 });
      if (request !== `POST ${API}/${DM}/messages`) {
        unexpected.push(request);
        return Response.json({ message: "synthetic", code: 0 }, { status: 404 });
      }
      posted.push(JSON.parse(String(init.body)));
      return Response.json({ id: "901" });
    }) as unknown as typeof fetch;
    const received: string[] = [];
    const client = new DiscordJsClient({ token: "fake", ownerUserId: HUMAN, botUserId: BOT });
    client.on("message", (m) => received.push(m.fromOwner ? `owner: ${m.content}` : m.content));
    // biome-ignore lint/suspicious/noExplicitAny: the wrapped discord.js client
    const inner = (client as any).client;
    inner.user = { id: BOT };
    const send = (content: unknown, over: object = {}) => {
      const raw = { id: "1", channel_id: DM, type: 0, author: human, content };
      // As on the wire: an undefined field is absent.
      const packet = JSON.parse(JSON.stringify({ ...raw, ...over }));
      return inner.actions.MessageCreate.handle(packet).message;
    };
    return { client, inner, channels: inner.channels, requests, posted, received, send };
  }

  it("owner-dm: the channel's id, type and recipients as Discord has them decide, whatever was cached", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    for (const [raw, confirmed, bot] of [
      [channelOf([HUMAN]), true],
      [channelOf([HUMAN, BOT]), true],
      [channelOf([BOT, HUMAN]), true],
      [channelOf([HUMAN, HUMAN]), false],
      [channelOf([HUMAN, OTHER]), false],
      [channelOf([HUMAN, BOT, OTHER]), false],
      [channelOf([BOT]), false],
      [channelOf([`${HUMAN},${BOT}`]), false],
      [channelOf([], { recipients: undefined }), false],
      [channelOf([HUMAN], { id: OTHER }), false],
      [channelOf([HUMAN], { type: ChannelType.GroupDM }), false],
      [null, false],
      // The setting names the bot itself.
      [channelOf([HUMAN, OTHER]), false, HUMAN],
    ] as Array<[object | null, boolean, string?]>) {
      const t = open(() => Response.json(raw));
      if (bot !== undefined) t.inner.user = { id: bot };
      t.channels._add(channelOf([confirmed ? OTHER : HUMAN]));
      t.send("hi");
      await until(() => t.received.length + log.mock.calls.length > 0);
      expect(t.received, JSON.stringify(raw)).toEqual(confirmed ? ["owner: hi"] : []);
      expect(log.mock.calls.splice(0)).toEqual(
        confirmed
          ? []
          : [["discord: a direct message could not be confirmed as the owner's and was dropped."]],
      );
    }
  });

  const inGroup = { channel_id: GROUP, channel_type: ChannelType.GroupDM };

  it("owner-dm: with ownerUserId, the owner's DM arrives from a channel that is not cached; messages of uncached server channels do not", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const t = open();
    seedGuild(t.client);
    t.send("uncached", { channel_id: OTHER, guild_id: GUILD, channel_type: ChannelType.GuildText });
    const thread = { channel_id: `${OTHER}1`, channel_type: ChannelType.PublicThread };
    t.send("uncached thread", { ...thread, guild_id: GUILD });
    t.send("guild", { channel_id: CHANNEL, guild_id: GUILD });
    // Without channel_type, discord.js does not deliver it.
    t.send("mine, typeless");
    expect(t.channels.cache.has(DM)).toBe(false);
    t.send("mine", typed);
    await until(() => t.received.length > 1);
    expect(t.received).toEqual(["owner: guild", "owner: mine"]);
    expect(t.requests).toEqual([`GET ${API}/${DM}`]);
    // The bot's own messages come back through the gateway: no line about them.
    t.send("own answer", { ...typed, author: { ...human, id: BOT, bot: true } });
    expect(log.mock.calls).toEqual([]);
    // bob listens to the same events as without the setting.
    const plain = new DiscordJsClient({ token: "fake" });
    expect(t.inner.eventNames()).toEqual(internals(plain).eventNames());
  });

  it("owner-dm: with ownerUserId discord.js keeps no message of a DM or a group", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const t = open();
    for (const author of [human, { ...human, id: OTHER }])
      for (const place of [typed, inGroup]) t.send("hi", { ...place, author });
    const kept = [DM, GROUP].map((id) => t.channels.cache.get(id).messages.cache.size);
    expect(kept).toEqual([0, 0]);
    // The first message that is dropped has a line.
    expect(log.mock.calls).toHaveLength(1);
  });

  it("owner-dm: a reply and a reaction go to a DM that was never cached", async () => {
    const t = open();
    expect(await t.client.reply(DM, "yes", { replyTo: "5" })).toEqual({ messageId: "901" });
    await t.client.react(DM, "5", "✅");
    expect(t.requests).toEqual([`POST ${API}/${DM}/messages`, `PUT ${REACTION}`]);
    expect(t.posted).toMatchObject([{ content: "yes", message_reference: { message_id: "5" } }]);
    expect(t.channels.cache.size).toBe(0);
  });

  it("no-owner: without ownerUserId the client keeps discord.js's partials and its cache of the messages of DMs and groups", () => {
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
});
