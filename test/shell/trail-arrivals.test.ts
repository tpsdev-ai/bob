// bob#625 step B: what arrived and became no turn (in.no), one case per caller.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType } from "discord.js";
import type { DiscordClient } from "../../src/capabilities/discord/capability.js";
import { wireDiscordCapability } from "../../src/capabilities/discord/capability.js";
import { DiscordJsClient } from "../../src/capabilities/discord/discord-js-client.js";
import { startCronScheduler } from "../../src/shell/cron.js";
import type { DiscordMessage } from "../../src/shell/discord-types.js";
import { MailConsumer } from "../../src/shell/mail-consumer.js";
import { auditTrail } from "../../src/shell/trail/audit.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";
import { createTurnAdmission, type TurnAdmission } from "../../src/shell/turn-admission.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-trail-arrivals-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const clock = Date.UTC(2026, 11, 28, 9, 0, 0);
function recorder(jobs: readonly string[] = []): TrailRecorder {
  return new TrailRecorder({
    agent: "agent-a",
    home,
    boot: "0123456789abcdef",
    now: () => new Date(clock),
    mono: () => 0,
    jobs,
  });
}

function admissionFor(trail: TrailRecorder): TurnAdmission {
  return createTurnAdmission({ trail, log: () => {} });
}

function lines(_trail: TrailRecorder) {
  return auditTrail("agent-a", home)
    .files.flatMap((file) => file.lines)
    .filter((line) => line.k === "in.no");
}

const line = (n: number, extra: Record<string, unknown>) => ({
  v: 1,
  agent: "agent-a",
  boot: "0123456789abcdef",
  n,
  t: "2026-12-28T09:00:00.000Z",
  mt: 0,
  k: "in.no",
  h: expect.any(String),
  ...extra,
});

const MARK = "MARKER-WORD";

describe("the Discord listener's drop", () => {
  interface Internals {
    guilds: { _add: (data: unknown) => unknown };
    channels: { _add: (data: unknown, guild?: unknown) => unknown };
    actions: { MessageCreate: { handle: (data: unknown) => unknown } };
    rest: { get: (route: string, options?: unknown) => Promise<unknown> };
  }

  it("writes not-allowed once for a direct message of somebody else", () => {
    const trail = recorder();
    trail.start({ ver: "1.0.0", pid: 1 });
    const admission = admissionFor(trail);
    const client = new DiscordJsClient({
      token: "fake-token",
      botUserId: "999999999999999999",
      ownerUserId: "777777777777777777",
      notTaken: admission.notTaken,
    });
    client.on("message", () => {});
    const inner = (client as unknown as { client: Internals }).client;
    inner.guilds._add({ id: "1", name: "Guild", channels: [], roles: [] });
    inner.rest = { get: () => Promise.reject(new Error("no answer")) };
    inner.actions.MessageCreate.handle({
      id: "100000000000000101",
      channel_id: "100000000000000030",
      channel_type: ChannelType.DM,
      author: { id: "555555555555555555", username: MARK },
      content: MARK,
      mentions: [],
    });
    expect(lines(trail)).toEqual([line(2, { org: "discord-dm", conv: 1, why: "not-allowed" })]);
    expect(readFileSync(trail.path, "utf8")).not.toContain(MARK);
  });
});

class FakeClient implements DiscordClient {
  handler?: (msg: DiscordMessage) => void;
  on(_event: "message", handler: (msg: DiscordMessage) => void): void {
    this.handler = handler;
  }
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async reply(): Promise<unknown> {
    return {};
  }
  async react(): Promise<void> {}
  async fetchRecent(): Promise<DiscordMessage[]> {
    return [];
  }
  async fetchMessage(): Promise<DiscordMessage | null> {
    return null;
  }
  fire(msg: Partial<DiscordMessage>): void {
    this.handler?.({
      id: "1",
      channelId: "100000000000000010",
      authorId: "1",
      authorName: MARK,
      content: "",
      mentionsBot: true,
      mentions: { users: {}, roles: {}, channels: {}, botUserId: "123" },
      ...msg,
    } as DiscordMessage);
  }
}

describe("the Discord capability's drops", () => {
  it("writes no-text for a mention with no text and nothing for a message that does not address bob", () => {
    const trail = recorder();
    trail.start({ ver: "1.0.0", pid: 1 });
    const admission = admissionFor(trail);
    const client = new FakeClient();
    wireDiscordCapability({
      pi: { registerTool() {}, on() {} } as never,
      client,
      config: { tokenFile: "x", channelIds: ["100000000000000010"], dispatchAll: false },
      admitTurn: admission.admitTurn,
      notTaken: admission.notTaken,
      log: () => {},
    });
    client.fire({ content: "<@123>", guildId: "100000000000000002" });
    client.fire({ channelId: "100000000000000019", content: MARK, mentionsBot: false });
    expect(lines(trail)).toEqual([line(2, { org: "discord", conv: 1, why: "no-text" })]);
    expect(readFileSync(trail.path, "utf8")).not.toContain(MARK);
  });

  it("writes stopping for the owner's direct message while bob shuts down", () => {
    const trail = recorder();
    trail.start({ ver: "1.0.0", pid: 1 });
    const admission = admissionFor(trail);
    const client = new FakeClient();
    wireDiscordCapability({
      pi: { registerTool() {}, on() {} } as never,
      client,
      config: { tokenFile: "x", channelIds: ["100000000000000010"], dispatchAll: false },
      admitTurn: admission.admitTurn,
      notTaken: admission.notTaken,
      isClosed: () => true,
      log: () => {},
    });
    client.fire({ content: MARK, ownerDm: true });
    expect(lines(trail)).toEqual([line(2, { org: "discord-dm", conv: 1, why: "stopping" })]);
  });
});

describe("the other callers", () => {
  it("writes the voice drops the reachy capability makes", () => {
    const trail = recorder();
    trail.start({ ver: "1.0.0", pid: 1 });
    const admission = admissionFor(trail);
    const voice = {
      kind: "voice" as const,
      speakerVerified: false,
      utteranceId: "utt_1",
      correlationId: "corr_1",
    };
    admission.notTaken(voice, "not-allowed");
    admission.notTaken(voice, "busy");
    expect(lines(trail)).toEqual([
      line(2, { org: "voice", why: "not-allowed" }),
      line(3, { org: "voice", why: "busy" }),
    ]);
  });

  it("writes malformed for a cron entry whose schedule cannot be read", () => {
    const trail = recorder(["bad_job"]);
    trail.start({ ver: "1.0.0", pid: 1 });
    const admission = admissionFor(trail);
    const scheduler = startCronScheduler({
      entries: [{ name: "bad_job", schedule: "not a schedule", prompt: MARK }],
      fire: async () => {},
      notTaken: (entry, why) => admission.notTaken({ kind: "cron", job: entry.name }, why),
      log: () => {},
    });
    scheduler.stop();
    expect(lines(trail)).toEqual([line(2, { org: "cron", job: "bad_job", why: "malformed" })]);
  });

  it("writes malformed for a mail file that is not JSON, with no line carrying its text", async () => {
    const trail = recorder();
    trail.start({ ver: "1.0.0", pid: 1 });
    const inbox = join(home, "inbox");
    mkdirSync(join(inbox, "new"), { recursive: true });
    writeFileSync(join(inbox, "new", "1.json"), MARK);
    const consumer = new MailConsumer({
      name: "agent-a",
      identity: "agent-a",
      inboxRoot: inbox,
      senders: ["agent-b"],
      resolveKey: async () => undefined,
      lockFile: join(home, "agent-a.lock"),
      statsFile: join(home, "stats.json"),
      notTaken: (why) => trail.record("in.no", { org: "mail", why }),
      log: () => {},
    });
    consumer.start();
    await consumer.poll();
    await consumer.stop();
    expect(lines(trail)).toEqual([line(2, { org: "mail", why: "malformed" })]);
    expect(readFileSync(trail.path, "utf8")).not.toContain(MARK);
  });
});
