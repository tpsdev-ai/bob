// The message lookup the turn binding relies on (bob#227), driven through the
// REAL DiscordJsClient and its real @discordjs/rest manager. Only the transport
// is stubbed: the runtime's global `fetch`, which the client's own REST request
// function (makeDiscordRestRequest) calls. The REST API base is pointed at an
// `.invalid` host as well, so a request can never reach Discord even if the
// stub were bypassed.
//
// DiscordJsClient.fetchMessage's contract:
//   * the lookup asks for the message in the given (bound) channel;
//   * a 404 means "not in this channel" and resolves null;
//   * every other failure (403, a surfaced 429, a 5xx, a transport error) is
//     THROWN, never turned into null.
// And at the capability level, a message the lookup returns from ANOTHER
// channel is refused, exactly like a message that is not found.
import { describe, expect, it, spyOn } from "bun:test";
import { ChannelType, DiscordAPIError, HTTPError, RateLimitError } from "discord.js";
import {
  type PiLike,
  wireDiscordCapability,
} from "../../../src/capabilities/discord/capability.js";
import { cleanContent } from "../../../src/capabilities/discord/clean.js";
import { DiscordJsClient } from "../../../src/capabilities/discord/discord-js-client.js";

const API = "http://discord.invalid/api";
const BOUND_CHANNEL = "111111111111111111";
const OTHER_CHANNEL = "222222222222222222";
const MESSAGE_ID = "333333333333333333";

// The inner discord.js client (and its REST manager) is private. The tests
// reach it to point the client at a non-routable base, as rest-request.test.ts
// and the capability's fixture harness do.
interface ChannelManagers {
  _add: (data: Record<string, unknown>, guild?: unknown) => unknown;
  cache: {
    set: (id: string, channel: { name?: unknown }) => unknown;
  };
}

interface RestInternals {
  client: {
    rest: {
      options: {
        api: string;
        rejectOnRateLimit: ((data: unknown) => boolean) | null;
      };
    };
    channels: ChannelManagers;
    guilds: {
      _add: (data: Record<string, unknown>) => { id: string; channels: ChannelManagers };
    };
  };
}

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | null;
}

// Replace the global fetch for the duration of `run`. `respond` receives the
// 1-based request number and the parsed URL, and returns the response (or
// throws, to model a transport failure).
async function withStubbedFetch<T>(
  respond: (n: number, url: URL, method: string) => Response | Promise<Response>,
  run: (requests: RecordedRequest[]) => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const requests: RecordedRequest[] = [];
  const stub = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    requests.push({
      method,
      path: url.pathname,
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return respond(requests.length, url, method);
  }) as typeof fetch;
  (globalThis as { fetch: typeof fetch }).fetch = stub;
  try {
    return await run(requests);
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = originalFetch;
  }
}

function realClient(protectedChannels = new Set<string>()): DiscordJsClient {
  const client = new DiscordJsClient({ token: "tok", botUserId: "999", protectedChannels });
  (client as unknown as RestInternals).client.rest.options.api = API;
  return client;
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

// A raw Discord API message (snake_case), as GET /channels/:c/messages/:m returns it.
function rawMessage(channelId: string) {
  return {
    id: MESSAGE_ID,
    channel_id: channelId,
    guild_id: "444444444444444444",
    author: { id: "555", username: "alice" },
    content: "hello",
    mentions: [{ id: "999", username: "thebot" }],
  };
}

// Settle a promise into its value or its rejection, so a test can assert on the
// error itself (not only that one was thrown).
async function settle<T>(p: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  try {
    return { value: await p };
  } catch (error) {
    return { error };
  }
}

describe("DiscordJsClient.fetchMessage — through the real REST manager", () => {
  it("(a) asks for the message in the bound channel: GET /channels/<channel>/messages/<message>", async () => {
    await withStubbedFetch(
      () => json(rawMessage(BOUND_CHANNEL), 200),
      async (requests) => {
        const found = await realClient().fetchMessage(BOUND_CHANNEL, MESSAGE_ID);
        expect(requests).toEqual([
          {
            method: "GET",
            path: `/api/v10/channels/${BOUND_CHANNEL}/messages/${MESSAGE_ID}`,
            authorization: "Bot tok",
          },
        ]);
        expect(found).toEqual({
          id: MESSAGE_ID,
          channelId: BOUND_CHANNEL,
          authorId: "555",
          authorName: "alice",
          content: "hello",
          mentionsBot: true,
          mentions: {
            botUserId: "999",
            users: { "999": "thebot" },
            roles: {},
            channels: {},
          },
          guildId: "444444444444444444",
        });
      },
    );
  });

  it("(b) a 404 resolves null (the message is not in this channel)", async () => {
    await withStubbedFetch(
      () => json({ message: "Unknown Message", code: 10008 }, 404),
      async (requests) => {
        expect(await realClient().fetchMessage(BOUND_CHANNEL, MESSAGE_ID)).toBeNull();
        expect(requests).toHaveLength(1);
      },
    );
  });

  it("(c) a 403 is thrown, not reported as not-found", async () => {
    await withStubbedFetch(
      () => json({ message: "Missing Access", code: 50001 }, 403),
      async () => {
        const { value, error } = await settle(realClient().fetchMessage(BOUND_CHANNEL, MESSAGE_ID));
        expect(value).toBeUndefined();
        expect(error).toBeInstanceOf(DiscordAPIError);
        expect((error as DiscordAPIError).status).toBe(403);
      },
    );
  });

  for (const status of [500, 502, 503]) {
    it(`(c) a ${status} is thrown once the REST manager's retries are spent, not reported as not-found`, async () => {
      await withStubbedFetch(
        () => json({ message: "upstream failure" }, status),
        async (requests) => {
          const { value, error } = await settle(
            realClient().fetchMessage(BOUND_CHANNEL, MESSAGE_ID),
          );
          expect(value).toBeUndefined();
          expect(error).toBeInstanceOf(HTTPError);
          expect((error as HTTPError).status).toBe(status);
          // The manager retried before giving up; every attempt asked the same path.
          expect(requests.length).toBeGreaterThan(1);
          for (const r of requests) {
            expect(r.path).toBe(`/api/v10/channels/${BOUND_CHANNEL}/messages/${MESSAGE_ID}`);
          }
        },
      );
    });
  }

  // A 429 does not reach fetchMessage as a failure in the client as constructed:
  // @discordjs/rest waits out Retry-After and asks again. These two pin both
  // halves: a 429 is never read as "absent", and a 429 the manager DOES surface
  // (rejectOnRateLimit) is thrown, not turned into null.
  it("(c) a 429 is retried after Retry-After and resolves with the real answer, never null", async () => {
    await withStubbedFetch(
      (n) =>
        n === 1
          ? json({ message: "You are being rate limited.", retry_after: 0, global: false }, 429, {
              "retry-after": "0",
            })
          : json(rawMessage(BOUND_CHANNEL), 200),
      async (requests) => {
        const found = await realClient().fetchMessage(BOUND_CHANNEL, MESSAGE_ID);
        expect(found?.id).toBe(MESSAGE_ID);
        expect(found?.channelId).toBe(BOUND_CHANNEL);
        expect(requests).toHaveLength(2);
      },
    );
  });

  it("(c) a 429 the REST manager surfaces as an error is thrown, not reported as not-found", async () => {
    await withStubbedFetch(
      () =>
        json({ message: "You are being rate limited.", retry_after: 5, global: false }, 429, {
          "retry-after": "5",
        }),
      async (requests) => {
        const client = realClient();
        (client as unknown as RestInternals).client.rest.options.rejectOnRateLimit = () => true;
        const { value, error } = await settle(client.fetchMessage(BOUND_CHANNEL, MESSAGE_ID));
        expect(value).toBeUndefined();
        expect(error).toBeInstanceOf(RateLimitError);
        expect(requests).toHaveLength(1);
      },
    );
  });

  it("(d) a transport failure is thrown, not reported as not-found", async () => {
    await withStubbedFetch(
      () => {
        throw new TypeError("fetch failed");
      },
      async (requests) => {
        const { value, error } = await settle(realClient().fetchMessage(BOUND_CHANNEL, MESSAGE_ID));
        expect(value).toBeUndefined();
        expect(error).toBeInstanceOf(TypeError);
        expect((error as Error).message).toBe("fetch failed");
        expect(requests).toHaveLength(1);
      },
    );
  });

  it("(d) a connection reset is retried and then thrown, not reported as not-found", async () => {
    await withStubbedFetch(
      () => {
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      },
      async (requests) => {
        const { value, error } = await settle(realClient().fetchMessage(BOUND_CHANNEL, MESSAGE_ID));
        expect(value).toBeUndefined();
        expect((error as { code?: string }).code).toBe("ECONNRESET");
        expect(requests.length).toBeGreaterThan(1);
      },
    );
  });
});

describe("mention display names from the REST payload (real REST manager)", () => {
  const mentions = [
    { id: "777777777777777777", username: "other_user", global_name: "Other Display" },
    { id: "888888888888888888", username: "plain_user", global_name: null },
  ];
  const raw = (id: string) => ({ ...rawMessage(BOUND_CHANNEL), id, mentions });

  it("(3) maps a mentioned user's global_name, else username, for fetchMessage and fetchRecent", async () => {
    await withStubbedFetch(
      (_n, url, method) => {
        expect(method).toBe("GET");
        return url.pathname.endsWith(`/messages/${MESSAGE_ID}`)
          ? json(raw(MESSAGE_ID), 200)
          : json([raw("444444444444444445")], 200);
      },
      async () => {
        const client = realClient();
        const one = await client.fetchMessage(BOUND_CHANNEL, MESSAGE_ID);
        expect(one?.mentions.users).toEqual({
          "777777777777777777": "Other Display",
          "888888888888888888": "plain_user",
        });
        const recent = await client.fetchRecent(BOUND_CHANNEL, 5);
        expect(recent[0]?.mentions.users).toEqual({
          "777777777777777777": "Other Display",
          "888888888888888888": "plain_user",
        });
      },
    );
  });

  it("(b) maps the author's global_name, else username, for fetchMessage and fetchRecent", async () => {
    const withGlobal = {
      ...rawMessage(BOUND_CHANNEL),
      id: MESSAGE_ID,
      author: { id: "555", username: "alice", global_name: "Alice Global" },
      mentions: [],
    };
    const withoutGlobal = {
      ...rawMessage(BOUND_CHANNEL),
      id: "444444444444444445",
      author: { id: "556", username: "carol", global_name: null },
      mentions: [],
    };
    await withStubbedFetch(
      (_n, url) =>
        url.pathname.endsWith(`/messages/${MESSAGE_ID}`)
          ? json(withGlobal, 200)
          : json([withGlobal, withoutGlobal], 200),
      async () => {
        const client = realClient();
        const one = await client.fetchMessage(BOUND_CHANNEL, MESSAGE_ID);
        expect(one?.authorId).toBe("555");
        expect(one?.authorName).toBe("Alice Global");

        const recent = await client.fetchRecent(BOUND_CHANNEL, 5);
        expect(recent.map((m) => [m.authorId, m.authorName])).toEqual([
          ["555", "Alice Global"],
          ["556", "carol"],
        ]);
      },
    );
  });

  it("(c) fills channels from mention_channels and skips an entry without a name", async () => {
    const raw = {
      ...rawMessage(BOUND_CHANNEL),
      content: "<#100000000000000071> <#100000000000000072>",
      mentions: [],
      mention_channels: [
        { id: "100000000000000071", name: "general" },
        { id: "100000000000000072", name: null },
      ],
    };
    await withStubbedFetch(
      (_n, url) =>
        url.pathname.endsWith(`/messages/${MESSAGE_ID}`) ? json(raw, 200) : json([raw], 200),
      async () => {
        const client = realClient();
        const one = await client.fetchMessage(BOUND_CHANNEL, MESSAGE_ID);
        expect(one?.mentions.channels).toEqual({ "100000000000000071": "general" });

        const recent = await client.fetchRecent(BOUND_CHANNEL, 5);
        expect(recent[0]?.mentions.channels).toEqual({ "100000000000000071": "general" });
      },
    );
  });
});

describe("discord_fetch names the author and that author's mention the same (real client)", () => {
  type ToolDef = Parameters<PiLike["registerTool"]>[0];

  it("(d) renders one display name in the fetched line", async () => {
    const raw = {
      ...rawMessage(BOUND_CHANNEL),
      author: { id: "555", username: "alice", global_name: "Alice Global" },
      content: "hi <@555>",
      mentions: [{ id: "555", username: "alice", global_name: "Alice Global" }],
    };
    await withStubbedFetch(
      (_n, _url, method) => (method === "GET" ? json([raw], 200) : json({}, 200)),
      async () => {
        const tools = new Map<string, ToolDef>();
        const pi: PiLike = {
          registerTool: (tool) => tools.set(tool.name, tool),
          on: () => {},
        };
        wireDiscordCapability({
          pi,
          client: realClient(),
          config: {
            tokenFile: "/secrets/bot.token",
            channelIds: [BOUND_CHANNEL],
            dispatchAll: false,
          },
          readOrigin: () => ({ kind: "discord", channelId: BOUND_CHANNEL }),
          log: () => {},
        });
        const tool = tools.get("discord_fetch");
        if (!tool) throw new Error("tool discord_fetch not registered");
        const res = await tool.execute("call-fetch", { channelId: BOUND_CHANNEL, limit: 5 });
        expect(res.content[0].text).toContain(`[${MESSAGE_ID}] "Alice Global": "hi @Alice Global"`);
      },
    );
  });
});

// (e) The capability, wired to the REAL client, during a discord turn bound to
// BOUND_CHANNEL. The lookup answers 200 with a message whose channel_id names
// another channel: the capability must refuse it and send nothing.
describe("the turn binding refuses a looked-up message from another channel (real client)", () => {
  type ToolDef = Parameters<PiLike["registerTool"]>[0];

  function wire(client: DiscordJsClient) {
    const tools = new Map<string, ToolDef>();
    const pi: PiLike = {
      registerTool: (tool) => {
        tools.set(tool.name, tool);
      },
      on: () => {},
    };
    wireDiscordCapability({
      pi,
      client,
      config: {
        tokenFile: "/secrets/bot.token",
        channelIds: [BOUND_CHANNEL, OTHER_CHANNEL],
        dispatchAll: false,
      },
      readOrigin: () => ({ kind: "discord", channelId: BOUND_CHANNEL }),
      log: () => {},
    });
    return (name: string, params: Record<string, unknown>) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`tool ${name} not registered`);
      return tool.execute(`call-${name}`, params);
    };
  }

  const LOOKUP = `/api/v10/channels/${BOUND_CHANNEL}/messages/${MESSAGE_ID}`;
  const refusal = new RegExp(
    `refusing message ${MESSAGE_ID}: it cannot be shown to belong to this turn's channel ${BOUND_CHANNEL}`,
  );

  // Answer the lookup with a message in `lookupChannel`; accept any write.
  const respondWith = (lookupChannel: string) => (_n: number, _url: URL, method: string) =>
    method === "GET" ? json(rawMessage(lookupChannel), 200) : json({}, 200);

  it("discord_reply's replyTo is refused and nothing is posted", async () => {
    await withStubbedFetch(respondWith(OTHER_CHANNEL), async (requests) => {
      const call = wire(realClient());
      await expect(
        call("discord_reply", { channelId: BOUND_CHANNEL, text: "x", replyTo: MESSAGE_ID }),
      ).rejects.toThrow(refusal);
      expect(requests).toEqual([{ method: "GET", path: LOOKUP, authorization: "Bot tok" }]);
    });
  });

  it("discord_react's messageId is refused and no reaction is put", async () => {
    await withStubbedFetch(respondWith(OTHER_CHANNEL), async (requests) => {
      const call = wire(realClient());
      await expect(
        call("discord_react", { channelId: BOUND_CHANNEL, messageId: MESSAGE_ID, emoji: "✅" }),
      ).rejects.toThrow(refusal);
      expect(requests).toEqual([{ method: "GET", path: LOOKUP, authorization: "Bot tok" }]);
    });
  });

  it("control: the same lookup answering with the bound channel lets the reply through", async () => {
    await withStubbedFetch(respondWith(BOUND_CHANNEL), async (requests) => {
      const call = wire(realClient());
      await call("discord_reply", { channelId: BOUND_CHANNEL, text: "x", replyTo: MESSAGE_ID });
      expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        `GET ${LOOKUP}`,
        `POST /api/v10/channels/${BOUND_CHANNEL}/messages`,
      ]);
    });
  });

  it("pinned-mention (bob#478): fetch and the bound reply and reaction checks do not look up a protected channel", async () => {
    const protectedId = "666666666666666666";
    const raw = {
      ...rawMessage(BOUND_CHANNEL),
      content: `<#${protectedId}> <#0${protectedId}> <#${OTHER_CHANNEL}>`,
    };
    await withStubbedFetch(
      (_n, url, method) => {
        if (method === "PUT") return new Response(null, { status: 204 });
        if (method === "POST") return json(raw, 200);
        if (url.pathname.endsWith("/messages")) return json([raw], 200);
        return json(url.pathname === LOOKUP ? raw : { name: "looked-up" }, 200);
      },
      async (requests) => {
        const client = realClient(new Set([protectedId]));
        const { cache } = (client as unknown as RestInternals).client.channels;
        cache.set(protectedId, { name: "cached-name" });
        const cacheGet = spyOn(cache, "get");
        const call = wire(client);
        // The channels asked for since the last call: REST paths, then cache keys.
        const lookups = () => [
          ...requests
            .splice(0)
            .filter((r) => r.method === "GET" && !r.path.includes("/messages"))
            .map((r) => r.path),
          ...cacheGet.mock.calls.splice(0).flat(),
        ];
        const other = [`/api/v10/channels/${OTHER_CHANNEL}`, OTHER_CHANNEL];
        const bound = { channelId: BOUND_CHANNEL };

        const fetched = await call("discord_fetch", bound);
        expect(fetched.content[0].text).toContain("#unknown-channel #unknown-channel #looked-up");
        expect(lookups()).toEqual(other);
        await call("discord_reply", { ...bound, text: "x", replyTo: MESSAGE_ID });
        expect(lookups()).toEqual(other);
        await call("discord_react", { ...bound, messageId: MESSAGE_ID, emoji: "✅" });
        expect(lookups()).toEqual(other);
      },
    );
  });

  it("a lookup that fails (403) refuses with the real error and posts nothing", async () => {
    await withStubbedFetch(
      () => json({ message: "Missing Access", code: 50001 }, 403),
      async (requests) => {
        const call = wire(realClient());
        await expect(
          call("discord_reply", { channelId: BOUND_CHANNEL, text: "x", replyTo: MESSAGE_ID }),
        ).rejects.toThrow(/Missing Access/);
        expect(requests.map((r) => r.method)).toEqual(["GET"]);
      },
    );
  });
});

describe("fetched channel mentions resolve through cache and REST (real REST manager)", () => {
  const LOOKED_UP_CHANNEL = "100000000000000080";
  const CACHED_CHANNEL_ID = "100000000000000081";
  const DENIED_CHANNEL = "100000000000000082";
  const MISSING_CHANNEL = "100000000000000083";
  const SHARED_CHANNEL = "100000000000000084";
  const PARTIAL_CHANNEL = "100000000000000085";
  const PAYLOAD_CHANNEL = "100000000000000086";

  // The bare channel route `GET /channels/:id`; message routes carry more
  // segments and so do not match.
  function channelLookupId(path: string): string | undefined {
    const match = path.match(/^\/api\/v10\/channels\/(\d+)$/);
    return match?.[1];
  }

  it("(a) names an ordinary fetched <#id> channel from a REST lookup", async () => {
    const raw = {
      ...rawMessage(BOUND_CHANNEL),
      content: `<#${LOOKED_UP_CHANNEL}>`,
      mentions: [],
    };
    await withStubbedFetch(
      (_n, url) => {
        if (channelLookupId(url.pathname) === LOOKED_UP_CHANNEL) {
          return json({ id: LOOKED_UP_CHANNEL, name: "looked-up" }, 200);
        }
        return url.pathname.endsWith(`/messages/${MESSAGE_ID}`) ? json(raw, 200) : json([raw], 200);
      },
      async () => {
        const client = realClient();
        const one = await client.fetchMessage(BOUND_CHANNEL, MESSAGE_ID);
        if (!one) throw new Error("fetchMessage returned null");
        expect(one.mentions.channels).toEqual({ [LOOKED_UP_CHANNEL]: "looked-up" });
        expect(cleanContent(one.content, one.mentions)).toContain("#looked-up");

        const recent = await client.fetchRecent(BOUND_CHANNEL, 5);
        expect(recent[0]?.mentions.channels).toEqual({ [LOOKED_UP_CHANNEL]: "looked-up" });
      },
    );
  });

  it("(b) names a cached channel without a REST channel request", async () => {
    const raw = {
      ...rawMessage(BOUND_CHANNEL),
      content: `<#${CACHED_CHANNEL_ID}>`,
      mentions: [],
    };
    await withStubbedFetch(
      (_n, url) =>
        url.pathname.endsWith(`/messages/${MESSAGE_ID}`) ? json(raw, 200) : json([], 200),
      async (requests) => {
        const client = realClient();
        const internals = (client as unknown as RestInternals).client;
        // A real discord.js guild text channel, seeded through the channel and
        // guild managers' own _add path.
        const guild = internals.guilds._add({ id: "444444444444444410", name: "test-guild" });
        internals.channels._add(
          {
            id: CACHED_CHANNEL_ID,
            type: ChannelType.GuildText,
            name: "cached-name",
            guild_id: guild.id,
          },
          guild,
        );
        const one = await client.fetchMessage(BOUND_CHANNEL, MESSAGE_ID);
        expect(one?.mentions.channels).toEqual({ [CACHED_CHANNEL_ID]: "cached-name" });
        expect(requests.map((r) => r.path)).toEqual([
          `/api/v10/channels/${BOUND_CHANNEL}/messages/${MESSAGE_ID}`,
        ]);
      },
    );
  });

  it("(c) a 403 and a 404 lookup leave the placeholder and the fetch returns every message", async () => {
    const denied = {
      ...rawMessage(BOUND_CHANNEL),
      id: "444444444444444401",
      content: `<#${DENIED_CHANNEL}>`,
      mentions: [],
    };
    const missing = {
      ...rawMessage(BOUND_CHANNEL),
      id: "444444444444444402",
      content: `<#${MISSING_CHANNEL}>`,
      mentions: [],
    };
    await withStubbedFetch(
      (_n, url) => {
        const id = channelLookupId(url.pathname);
        if (id === DENIED_CHANNEL) return json({ message: "Missing Access", code: 50001 }, 403);
        if (id === MISSING_CHANNEL) return json({ message: "Unknown Channel", code: 10003 }, 404);
        return json([denied, missing], 200);
      },
      async () => {
        const recent = await realClient().fetchRecent(BOUND_CHANNEL, 5);
        const first = recent[0];
        const second = recent[1];
        if (!first || !second) throw new Error("fetchRecent returned fewer messages");
        expect(recent.map((m) => m.id)).toEqual([denied.id, missing.id]);
        expect(first.mentions.channels).toEqual({});
        expect(second.mentions.channels).toEqual({});
        expect(cleanContent(denied.content, first.mentions)).toContain("#unknown-channel");
        expect(cleanContent(missing.content, second.mentions)).toContain("#unknown-channel");
      },
    );
  });

  it("(d) two messages mentioning the same channel cause one lookup", async () => {
    const first = {
      ...rawMessage(BOUND_CHANNEL),
      id: "444444444444444403",
      content: `<#${SHARED_CHANNEL}>`,
      mentions: [],
    };
    const second = {
      ...rawMessage(BOUND_CHANNEL),
      id: "444444444444444404",
      content: `<#${SHARED_CHANNEL}>`,
      mentions: [],
    };
    await withStubbedFetch(
      (_n, url) =>
        channelLookupId(url.pathname) === SHARED_CHANNEL
          ? json({ id: SHARED_CHANNEL, name: "shared" }, 200)
          : json([first, second], 200),
      async (requests) => {
        const recent = await realClient().fetchRecent(BOUND_CHANNEL, 5);
        expect(requests.filter((r) => channelLookupId(r.path) === SHARED_CHANNEL)).toHaveLength(1);
        expect(recent.map((m) => m.mentions.channels)).toEqual([
          { [SHARED_CHANNEL]: "shared" },
          { [SHARED_CHANNEL]: "shared" },
        ]);
      },
    );
  });

  it("(e) 11 distinct unnamed channels cause exactly 10 lookups", async () => {
    const ids = Array.from({ length: 11 }, (_unused, i) => `1000000000000030${i}`);
    const raw = {
      ...rawMessage(BOUND_CHANNEL),
      content: ids.map((id) => `<#${id}>`).join(" "),
      mentions: [],
    };
    await withStubbedFetch(
      (_n, url) => {
        const id = channelLookupId(url.pathname);
        return id === undefined ? json(raw, 200) : json({ id, name: `name-${id}` }, 200);
      },
      async (requests) => {
        const one = await realClient().fetchMessage(BOUND_CHANNEL, MESSAGE_ID);
        expect(requests.filter((r) => channelLookupId(r.path) !== undefined)).toHaveLength(10);
        expect(Object.keys(one?.mentions.channels ?? {})).toHaveLength(10);
        expect(one?.mentions.channels[ids[10] as string]).toBeUndefined();
      },
    );
  });

  it("(h) looks up several channels at the same time", async () => {
    const ids = ["100000000000000401", "100000000000000402", "100000000000000403"];
    const raw = {
      ...rawMessage(BOUND_CHANNEL),
      content: ids.map((id) => `<#${id}>`).join(" "),
      mentions: [],
    };
    // No lookup is answered before all three have been asked for.
    let asked = 0;
    let release = () => {};
    const allAsked = new Promise<void>((resolve) => {
      release = resolve;
    });
    await withStubbedFetch(
      async (_n, url) => {
        const id = channelLookupId(url.pathname);
        if (id === undefined) return json(raw, 200);
        asked += 1;
        if (asked === ids.length) release();
        await allAsked;
        return json({ id, name: `name-${id}` }, 200);
      },
      async () => {
        const one = await realClient().fetchMessage(BOUND_CHANNEL, MESSAGE_ID);
        expect(one?.mentions.channels).toEqual(
          Object.fromEntries(ids.map((id) => [id, `name-${id}`])),
        );
      },
    );
  }, 2_000);

  it("(i) a failed lookup, and a channel without a name, leave the placeholder in a single fetched message; the others are named", async () => {
    const unnamed = "100000000000000404";
    const raw = {
      ...rawMessage(BOUND_CHANNEL),
      content: `<#${DENIED_CHANNEL}> <#${unnamed}> <#${LOOKED_UP_CHANNEL}>`,
      mentions: [],
    };
    await withStubbedFetch(
      (_n, url) => {
        const id = channelLookupId(url.pathname);
        if (id === DENIED_CHANNEL) return json({ message: "Missing Access", code: 50001 }, 403);
        if (id === unnamed) return json({ id, name: null }, 200);
        if (id === LOOKED_UP_CHANNEL) return json({ id, name: "looked-up" }, 200);
        return json(raw, 200);
      },
      async () => {
        const one = await realClient().fetchMessage(BOUND_CHANNEL, MESSAGE_ID);
        if (!one) throw new Error("fetchMessage returned null");
        expect(one.mentions.channels).toEqual({ [LOOKED_UP_CHANNEL]: "looked-up" });
        expect(cleanContent(one.content, one.mentions)).toBe(
          "#unknown-channel #unknown-channel #looked-up",
        );
      },
    );
  });

  it("(f) a cached channel without a string name still gets the REST lookup's name", async () => {
    const raw = {
      ...rawMessage(BOUND_CHANNEL),
      content: `<#${PARTIAL_CHANNEL}>`,
      mentions: [],
    };
    await withStubbedFetch(
      (_n, url) =>
        channelLookupId(url.pathname) === PARTIAL_CHANNEL
          ? json({ id: PARTIAL_CHANNEL, name: "rest-name" }, 200)
          : json([raw], 200),
      async (requests) => {
        const client = realClient();
        // A real PartialGroupDMChannel carries no name; it must not satisfy the
        // cache check, so the lookup runs and supplies one.
        (client as unknown as RestInternals).client.channels._add({
          id: PARTIAL_CHANNEL,
          type: ChannelType.GroupDM,
          name: null,
        });
        const recent = await client.fetchRecent(BOUND_CHANNEL, 5);
        expect(recent[0]?.mentions.channels).toEqual({ [PARTIAL_CHANNEL]: "rest-name" });
        expect(requests.map((r) => r.path)).toContain(`/api/v10/channels/${PARTIAL_CHANNEL}`);
      },
    );
  });

  it("(g) a payload-named channel keeps its name while another message's lookup fills the same id", async () => {
    const first = {
      ...rawMessage(BOUND_CHANNEL),
      id: "444444444444444405",
      content: `<#${PAYLOAD_CHANNEL}>`,
      mentions: [],
      mention_channels: [{ id: PAYLOAD_CHANNEL, name: "payload-name" }],
    };
    const second = {
      ...rawMessage(BOUND_CHANNEL),
      id: "444444444444444406",
      content: `<#${PAYLOAD_CHANNEL}>`,
      mentions: [],
    };
    await withStubbedFetch(
      (_n, url) =>
        channelLookupId(url.pathname) === PAYLOAD_CHANNEL
          ? json({ id: PAYLOAD_CHANNEL, name: "lookup-name" }, 200)
          : json([first, second], 200),
      async () => {
        const recent = await realClient().fetchRecent(BOUND_CHANNEL, 5);
        expect(recent.map((m) => m.mentions.channels)).toEqual([
          { [PAYLOAD_CHANNEL]: "payload-name" },
          { [PAYLOAD_CHANNEL]: "lookup-name" },
        ]);
      },
    );
  });

  it("(h) a channel named by its own mention_channels sends no channel request", async () => {
    const raw = {
      ...rawMessage(BOUND_CHANNEL),
      content: `<#${PAYLOAD_CHANNEL}>`,
      mentions: [],
      mention_channels: [{ id: PAYLOAD_CHANNEL, name: "payload-name" }],
    };
    await withStubbedFetch(
      (_n, url) =>
        channelLookupId(url.pathname) === PAYLOAD_CHANNEL
          ? json({ id: PAYLOAD_CHANNEL, name: "should-not-be-fetched" }, 200)
          : json([raw], 200),
      async (requests) => {
        const recent = await realClient().fetchRecent(BOUND_CHANNEL, 5);
        expect(recent[0]?.mentions.channels).toEqual({ [PAYLOAD_CHANNEL]: "payload-name" });
        expect(requests.filter((r) => channelLookupId(r.path) !== undefined)).toHaveLength(0);
      },
    );
  });
});
