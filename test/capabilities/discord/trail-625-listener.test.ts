// bob#625 step B: the real Discord gateway listener's arrival lines.

import { describe, expect, it } from "bun:test";
import { ChannelType } from "discord.js";
import { DiscordJsClient } from "../../../src/capabilities/discord/discord-js-client.js";
import type { ArrivalInput } from "../../../src/shell/trail/arrivals.js";

const OWNER = "777777777777777777";
const OTHER = "555555555555555555";
const BOT = "999999999999999999";
const GUILD = "100000000000000001";
const CHANNEL = "100000000000000010";
const DM = "100000000000000030";
const DM_2 = "100000000000000031";
const DM_3 = "100000000000000032";

interface Internals {
  guilds: { _add: (data: unknown) => unknown };
  channels: { _add: (data: unknown, guild?: unknown) => unknown };
  actions: { MessageCreate: { handle: (data: unknown) => unknown } };
  rest: { get: (route: string, options?: unknown) => Promise<unknown> };
}

function harness() {
  const arrivals: ArrivalInput[] = [];
  const client = new DiscordJsClient({
    token: "fake-token",
    botUserId: BOT,
    ownerUserId: OWNER,
    recordArrival: (arrival) => {
      arrivals.push(arrival);
      return arrivals.length;
    },
  });
  client.on("message", () => {});
  const inner = (client as unknown as { client: Internals }).client;
  inner.guilds._add({
    id: GUILD,
    name: "Guild One",
    channels: [
      { id: CHANNEL, name: "general", type: ChannelType.GuildText, guild_id: GUILD, position: 0 },
    ],
    roles: [],
  });
  inner.rest = { get: () => Promise.reject(new Error("no answer")) };
  const dispatch = (payload: Record<string, unknown>): void => {
    inner.actions.MessageCreate.handle(payload);
  };
  return { arrivals, dispatch };
}

const dm = (id: string, channelId: string, author: string, extra: object = {}) => ({
  id,
  channel_id: channelId,
  channel_type: ChannelType.DM,
  author: { id: author, username: "person-a" },
  content: "hello",
  mentions: [],
  ...extra,
});

describe("the Discord listener's direct messages", () => {
  it("writes one line for each direct message of somebody else, not only the first", () => {
    const { arrivals, dispatch } = harness();
    dispatch(dm("100000000000000101", DM, OTHER));
    dispatch(dm("100000000000000102", DM_2, OTHER));
    dispatch(dm("100000000000000103", DM_3, OTHER));
    expect(arrivals).toHaveLength(3);
    for (const arrival of arrivals) {
      expect(arrival.org).toBe("discord-dm");
      expect(arrival.state).toBe("dropped");
      expect(arrival.why).toBe("not-allowed");
    }
    expect(arrivals.map((arrival) => arrival.origin?.channelId)).toEqual([DM, DM_2, DM_3]);
  });

  it("writes one line for each owner's message that waited for one failed check", async () => {
    const { arrivals, dispatch } = harness();
    dispatch(dm("100000000000000111", DM, OWNER));
    dispatch(dm("100000000000000112", DM, OWNER, { type: 19 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(arrivals).toHaveLength(2);
    for (const arrival of arrivals) {
      expect(arrival.state).toBe("dropped");
      expect(arrival.why).toBe("not-allowed");
      expect(arrival.origin?.channelId).toBe(DM);
    }
  });

  it("writes none here for a server channel message", () => {
    const { arrivals, dispatch } = harness();
    dispatch({
      id: "100000000000000121",
      channel_id: CHANNEL,
      guild_id: GUILD,
      author: { id: OTHER, username: "person-a" },
      content: "hello",
      mentions: [],
    });
    expect(arrivals).toEqual([]);
  });
});
