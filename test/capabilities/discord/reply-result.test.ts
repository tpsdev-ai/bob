import { describe, expect, it } from "bun:test";
import { Client } from "discord.js";
import {
  type PiLike,
  wireDiscordCapability,
} from "../../../src/capabilities/discord/capability.js";
import { DiscordJsClient } from "../../../src/capabilities/discord/discord-js-client.js";

const CHANNEL = "111111111111111111";
const QUOTED = "333333333333333333";

function realClient() {
  const client = new DiscordJsClient({ token: "tok", botUserId: "999" });
  const inner = (client as unknown as { client: Client }).client;
  expect(inner).toBeInstanceOf(Client);
  inner.rest.options.api = "http://discord.invalid/api";
  return client;
}

function replyTool(client: DiscordJsClient) {
  type ToolDef = Parameters<PiLike["registerTool"]>[0];
  const tools = new Map<string, ToolDef>();
  wireDiscordCapability({
    pi: { registerTool: (tool) => tools.set(tool.name, tool), on: () => {} },
    client,
    config: { tokenFile: "/secrets/bot.token", channelIds: [CHANNEL], dispatchAll: false },
    readOrigin: () => ({ kind: "discord", channelId: CHANNEL }),
    log: () => {},
  });
  const tool = tools.get("discord_reply");
  if (!tool) throw new Error("discord_reply not registered");
  return (params: Record<string, unknown>) => tool.execute("call-reply", params);
}

async function withTransport(
  responses: unknown[],
  run: (posts: Array<Record<string, unknown>>) => Promise<void>,
) {
  const originalFetch = globalThis.fetch;
  const posts: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.hostname).toBe("discord.invalid");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bot tok");
    if (init?.method === "GET") {
      expect(url.pathname).toBe(`/api/v10/channels/${CHANNEL}/messages/${QUOTED}`);
      return Response.json({
        id: QUOTED,
        channel_id: CHANNEL,
        author: { id: "555", username: "alice" },
        content: "quoted",
        mentions: [],
      });
    }
    expect(init?.method).toBe("POST");
    expect(url.pathname).toBe(`/api/v10/channels/${CHANNEL}/messages`);
    const response = responses[posts.length];
    posts.push(JSON.parse(String(init?.body)));
    return response === undefined ? new Response(null, { status: 204 }) : Response.json(response);
  }) as typeof fetch;
  try {
    await run(posts);
    expect(posts).toHaveLength(responses.length);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe("discord_reply results through the real REST manager", () => {
  it("reports successive response ids for a post, quote-reply and trimmed message", async () => {
    await withTransport(
      [{ id: "987654321" }, { id: "987654322" }, { id: "987654323" }],
      async (posts) => {
        const reply = replyTool(realClient());
        const first = await reply({ channelId: CHANNEL, text: "first" });
        expect(first.content).toEqual([
          { type: "text", text: `posted to ${CHANNEL} as message 987654321` },
        ]);
        expect(first.details).toEqual({ channelId: CHANNEL, messageId: "987654321" });
        const quoted = await reply({ channelId: CHANNEL, text: "quoted", replyTo: QUOTED });
        expect(quoted.content).toEqual([
          { type: "text", text: `posted to ${CHANNEL} as message 987654322` },
        ]);
        expect(quoted.details).toEqual({ channelId: CHANNEL, messageId: "987654322" });
        const trimmed = await reply({ channelId: CHANNEL, text: "x".repeat(2000) });
        expect(trimmed.content).toEqual([
          { type: "text", text: `posted to ${CHANNEL} as message 987654323` },
        ]);
        expect(trimmed.details).toEqual({ channelId: CHANNEL, messageId: "987654323" });
        expect(posts).toEqual([
          { content: "first" },
          {
            content: "quoted",
            message_reference: { message_id: QUOTED, fail_if_not_exists: false },
          },
          { content: `${"x".repeat(1900)}…` },
        ]);
      },
    );
  });

  it.each([undefined, {}, { id: 123 }])(
    "reports an unavailable id for response %j",
    async (body) => {
      await withTransport([body, body], async () => {
        const client = realClient();
        expect(await client.reply(CHANNEL, "direct")).toEqual({ messageId: undefined });
        const result = await replyTool(client)({ channelId: CHANNEL, text: "tool" });
        expect(result.content).toEqual([
          { type: "text", text: `posted to ${CHANNEL}; message id unavailable` },
        ]);
        expect(result.details).toEqual({ channelId: CHANNEL });
      });
    },
  );

  it("treats an empty id as unavailable in the client and tool", async () => {
    await withTransport([{ id: "" }, { id: "" }], async () => {
      const client = realClient();
      expect(await client.reply(CHANNEL, "direct")).toEqual({ messageId: undefined });
      const result = await replyTool(client)({ channelId: CHANNEL, text: "tool" });
      expect(result.content).toEqual([
        { type: "text", text: `posted to ${CHANNEL}; message id unavailable` },
      ]);
      expect(result.details).toEqual({ channelId: CHANNEL });
      const emptyClient = Object.assign(realClient(), { reply: async () => ({ messageId: "" }) });
      const emptyResult = await replyTool(emptyClient)({ channelId: CHANNEL, text: "tool" });
      expect(emptyResult.content).toEqual([
        { type: "text", text: `posted to ${CHANNEL}; message id unavailable` },
      ]);
      expect(emptyResult.details).toEqual({ channelId: CHANNEL });
    });
  });
});
