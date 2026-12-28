// bob#625 step B: arrivals from the Discord listener and the cron scheduler.

import { describe, expect, it } from "bun:test";
import { wireDiscordCapability } from "../../src/capabilities/discord/capability.js";
import { startCronScheduler } from "../../src/shell/cron.js";
import type { DiscordMessage } from "../../src/shell/discord-types.js";
import type { ArrivalInput } from "../../src/shell/trail/arrivals.js";

function discord(opts: { dispatchAll?: boolean } = {}) {
  const arrivals: ArrivalInput[] = [];
  let inbound!: (msg: DiscordMessage) => void;
  const client = {
    on(_event: "message", handler: (msg: DiscordMessage) => void) {
      inbound = handler;
    },
    async reply() {
      return {};
    },
    async react() {},
    async fetchRecent() {
      return [];
    },
    async fetchMessage() {
      return null;
    },
    async sendTyping() {},
    async connect() {},
    async disconnect() {},
  };
  let seenArrival: number | undefined;
  const wired = wireDiscordCapability({
    pi: { registerTool() {}, on() {} },
    client,
    config: {
      tokenFile: "/nonexistent/token",
      channelIds: ["100"],
      ...(opts.dispatchAll === true ? { dispatchAll: true } : {}),
    },
    admitTurn: async (_origin, _text, preflight) => {
      seenArrival = preflight?.arrival;
      return [];
    },
    recordArrival: (arrival) => {
      arrivals.push(arrival);
      return arrivals.length;
    },
    typingIntervalMs: 100_000,
  });
  void wired;
  return { arrivals, send: (msg: DiscordMessage) => inbound(msg), seen: () => seenArrival };
}

function message(overrides: Partial<DiscordMessage> = {}): DiscordMessage {
  return {
    id: "1",
    channelId: "100",
    authorId: "7",
    authorName: "person-a",
    content: "hello",
    mentionsBot: true,
    mentions: [],
    guildId: "200",
    ...overrides,
  };
}

describe("the Discord listener's arrivals", () => {
  it("writes a dropped line for a message that is not addressed", () => {
    const d = discord();
    d.send(message({ mentionsBot: false }));
    expect(d.arrivals).toHaveLength(1);
    expect(d.arrivals[0]?.state).toBe("dropped");
    expect(d.arrivals[0]?.why).toBe("not-addressed");
  });

  it("writes a dropped line for a message with no text, and none for another channel", () => {
    const d = discord();
    d.send(message({ content: "   " }));
    d.send(message({ channelId: "999" }));
    expect(d.arrivals).toHaveLength(1);
    expect(d.arrivals[0]?.why).toBe("no-text");
  });

  it("records a taken arrival and hands its number to the turn", async () => {
    const d = discord();
    d.send(message());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(d.arrivals).toHaveLength(1);
    expect(d.arrivals[0]?.state).toBe("taken");
    expect(d.seen()).toBe(1);
  });
});

describe("the cron scheduler's arrivals", () => {
  it("writes a dropped line for a schedule it cannot read", () => {
    const arrivals: ArrivalInput[] = [];
    const handle = startCronScheduler({
      entries: [{ name: "brief", schedule: "not a cron", prompt: "p" }],
      fire: async () => {},
      recordArrival: (arrival) => {
        arrivals.push(arrival);
        return arrivals.length;
      },
      log: () => {},
    });
    handle.stop();
    expect(arrivals).toHaveLength(1);
    expect(arrivals[0]?.why).toBe("malformed");
    expect(arrivals[0]?.origin).toEqual({ kind: "cron", job: "brief" });
  });

  it("records a taken arrival and hands its number to the fire", async () => {
    const arrivals: ArrivalInput[] = [];
    const timers: Array<() => void> = [];
    let seen: number | undefined;
    const handle = startCronScheduler({
      entries: [{ name: "brief", schedule: "* * * * *", prompt: "p" }],
      fire: async (_entry, arrival) => {
        seen = arrival;
      },
      recordArrival: (arrival) => {
        arrivals.push(arrival);
        return arrivals.length;
      },
      setTimer: (cb) => {
        timers.push(cb);
        return 1 as never;
      },
      clearTimer: () => {},
      log: () => {},
    });
    timers[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    handle.stop();
    expect(arrivals[0]?.state).toBe("taken");
    expect(seen).toBe(1);
  });
});
