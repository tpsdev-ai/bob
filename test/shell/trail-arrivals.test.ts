// bob#625 step D: what arrived and became no turn (in.no), one case per caller.
// Each caller is driven through its real code; capabilities, cron and mail tell the trail
// on the diagnostics channel, and the turn admission writes directly to it.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { channel } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType } from "discord.js";
import type { DiscordClient } from "../../src/capabilities/discord/capability.js";
import { wireDiscordCapability } from "../../src/capabilities/discord/capability.js";
import { DiscordJsClient } from "../../src/capabilities/discord/discord-js-client.js";
import type { MemoryWriter, OrgEventStore } from "../../src/capabilities/reachy/capability.js";
import { wireReachyCapability } from "../../src/capabilities/reachy/capability.js";
import type { PolicyState } from "../../src/capabilities/reachy/policy.js";
import { startCronScheduler } from "../../src/shell/cron.js";
import type { DiscordMessage } from "../../src/shell/discord-types.js";
import { MailConsumer } from "../../src/shell/mail-consumer.js";
import { auditTrail } from "../../src/shell/trail/audit.js";
import { openTrail, type TrailRecorder } from "../../src/shell/trail/record.js";
import { notTaken } from "../../src/shell/trail/tell.js";
import { readyLink, TEST_SIDECAR_VERSION } from "../capabilities/reachy/handshake.js";
import {
  keyResolver,
  mailRecord,
  signTestEnvelope,
  type TestKey,
  testKey,
  writeRecord,
} from "../capabilities/tps-mail/helpers.js";
import { createBoundAdmission } from "./bound-admission.js";

const BOOT = "0123456789abcdef";
const CLOCK = Date.UTC(2026, 11, 28, 9, 0, 0);
const MARK = "MARKER-WORD";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-trail-arrivals-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function opened(jobs: readonly string[] = []): TrailRecorder {
  return openTrail({
    agent: "agent-a",
    home,
    boot: BOOT,
    now: () => new Date(CLOCK),
    mono: () => 0,
    jobs,
  });
}

function allLines(): Record<string, unknown>[] {
  return auditTrail("agent-a", home).files.flatMap((file) => file.lines);
}

function lines(): Record<string, unknown>[] {
  return allLines().filter((line) => line.k === "in.no");
}

const line = (n: number, extra: Record<string, unknown>) => ({
  v: 1,
  agent: "agent-a",
  boot: BOOT,
  n,
  t: "2026-12-28T09:00:00.000Z",
  mt: 0,
  k: "in.no",
  h: expect.any(String),
  ...extra,
});

const fileText = (trail: TrailRecorder) => readFileSync(trail.path, "utf8");

describe("the Discord client's drops", () => {
  interface Internals {
    guilds: { _add: (data: unknown) => unknown };
    actions: { MessageCreate: { handle: (data: unknown) => unknown } };
    rest: { get: (route: string, options?: unknown) => Promise<unknown> };
  }

  function client(trail: TrailRecorder, rest: () => Promise<unknown>) {
    void trail;
    const c = new DiscordJsClient({
      token: "fake-token",
      botUserId: "999999999999999999",
      ownerUserId: "777777777777777777",
    });
    c.on("message", () => {});
    const inner = (c as unknown as { client: Internals }).client;
    inner.guilds._add({ id: "1", name: "Guild", channels: [], roles: [] });
    inner.rest = { get: rest };
    return inner;
  }

  const dm = (over: Record<string, unknown>) => ({
    id: "100000000000000101",
    channel_id: "100000000000000030",
    channel_type: ChannelType.DM,
    author: { id: "555555555555555555", username: MARK },
    content: MARK,
    mentions: [],
    ...over,
  });

  it("writes not-allowed for a direct message that is not the owner's, and for one its check did not confirm", async () => {
    const trail = opened();
    // The first DM is not the owner's: dropped without a REST check.
    const inner = client(trail, () => Promise.reject(new Error("no answer")));
    inner.actions.MessageCreate.handle(dm({}));
    // One more has a line too, though bob's console tells of the first only.
    inner.actions.MessageCreate.handle(dm({ id: "100000000000000103" }));
    // The last is the owner's by author and type, but the channel check fails.
    inner.actions.MessageCreate.handle(
      dm({ id: "100000000000000102", author: { id: "777777777777777777", username: MARK } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lines()).toEqual([
      line(2, { org: "discord-dm", why: "not-allowed" }),
      line(3, { org: "discord-dm", why: "not-allowed" }),
      line(4, { org: "discord-dm", why: "not-allowed" }),
    ]);
    const text = fileText(trail);
    expect(text).not.toContain(MARK);
    expect(text).not.toContain("555555555555555555");
    expect(text).not.toContain("100000000000000030");
  }, 10_000);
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
  const wire = (
    client: FakeClient,
    opts: { isClosed?: () => boolean; admitTurn?: () => Promise<unknown[]> } = {},
  ) =>
    wireDiscordCapability({
      pi: { registerTool() {}, on() {} } as never,
      client,
      config: { tokenFile: "x", channelIds: ["100000000000000010"], dispatchAll: false },
      isClosed: opts.isClosed,
      admitTurn: opts.admitTurn,
      log: () => {},
    });

  it("writes no-text for a message to bob without text, and nothing for a message that does not address bob", () => {
    const trail = opened();
    const client = new FakeClient();
    let turns = 0;
    wire(client, {
      admitTurn: async () => {
        turns += 1;
        return [];
      },
    });
    client.fire({ content: "<@123>", guildId: "100000000000000002" });
    client.fire({
      channelId: "100000000000000019",
      guildId: "100000000000000002",
      content: MARK,
      mentionsBot: true,
    });
    client.fire({ guildId: "100000000000000002", content: MARK, mentionsBot: false });
    expect(lines()).toEqual([line(2, { org: "discord", why: "no-text" })]);
    expect(turns).toBe(0);
    expect(fileText(trail)).not.toContain(MARK);
  });

  it("writes not-allowed for a direct message in a channel that is not on the list", () => {
    const trail = opened();
    const client = new FakeClient();
    let turns = 0;
    wire(client, {
      admitTurn: async () => {
        turns += 1;
        return [];
      },
    });
    client.fire({ channelId: "100000000000000019", content: MARK });
    expect(lines()).toEqual([line(2, { org: "discord-dm", why: "not-allowed" })]);
    expect(turns).toBe(0);
    expect(fileText(trail)).not.toContain(MARK);
  });

  it("writes no-text for an owner's direct message with empty content", () => {
    opened();
    const client = new FakeClient();
    let turns = 0;
    wire(client, {
      admitTurn: async () => {
        turns += 1;
        return [];
      },
    });
    client.fire({ content: "", ownerDm: true, mentionsBot: false });
    expect(lines()).toEqual([line(2, { org: "discord-dm", why: "no-text" })]);
    expect(turns).toBe(0);
  });

  it("writes stopping for the owner's direct message while bob shuts down", () => {
    const trail = opened();
    const client = new FakeClient();
    wire(client, { isClosed: () => true });
    client.fire({ content: MARK, ownerDm: true });
    expect(lines()).toEqual([line(2, { org: "discord-dm", why: "stopping" })]);
    expect(fileText(trail)).not.toContain(MARK);
  });
});

class NoPi {
  registerTool(): void {}
}
class NoMemory implements MemoryWriter {
  async writePrivate(): Promise<{ id: string }> {
    throw new Error("no memory write is expected under the voice profile");
  }
}
class NoStore implements OrgEventStore {
  async write(): Promise<{ id: string }> {
    throw new Error("no audit write is expected here");
  }
  async getById(): Promise<null> {
    return null;
  }
}

/** The reachy core on a ready link; `admitVoiceTurn` absent is the core with no voice admission. */
async function reachy(admitVoiceTurn?: () => Promise<unknown[]>) {
  const state: PolicyState = {
    profile: "voice",
    wakeName: "jarvis",
    enrolment: {},
    mute: false,
    nowMs: () => CLOCK,
    roomSpeechOrigins: [],
  };
  const wired = wireReachyCapability({
    pi: new NoPi(),
    commands: {
      async send() {
        return null;
      },
    },
    memory: new NoMemory(),
    store: new NoStore(),
    state,
    sidecarVersion: TEST_SIDECAR_VERSION,
    monotonicMs: () => 0,
    ...(admitVoiceTurn !== undefined ? { admitVoiceTurn } : {}),
    log: () => {},
  });
  await readyLink(wired, state);
  return wired;
}

const transcript = (text: string) => ({
  type: "transcript",
  text,
  ts: "2026-12-28T09:00:00.000Z",
  wakeHeard: true,
});

describe("the reachy capability's drops", () => {
  it("writes not-allowed when this core has no voice admission", async () => {
    const trail = opened();
    const wired = await reachy();
    expect(await wired.handleLine(transcript(`jarvis, ${MARK}`))).toEqual({ kind: "none" });
    expect(lines()).toEqual([line(2, { org: "voice", why: "not-allowed" })]);
    expect(fileText(trail)).not.toContain(MARK);
  }, 10_000);

  it("writes busy for a transcript over the admission bounds", async () => {
    const trail = opened();
    const wired = await reachy(async () => []);
    expect(await wired.handleLine(transcript(`jarvis, ${MARK}`))).toEqual({
      kind: "admitted",
      action: "voice",
    });
    expect(await wired.handleLine(transcript(`jarvis, again ${MARK}`))).toEqual({ kind: "drop" });
    expect(lines()).toEqual([line(2, { org: "voice", why: "busy" })]);
    expect(fileText(trail)).not.toContain(MARK);
  }, 10_000);

  it("writes nothing for a transcript that does not address bob", async () => {
    const trail = opened();
    let turns = 0;
    const wired = await reachy(async () => {
      turns += 1;
      return [];
    });
    const heard = transcript(`what time is it, ${MARK}`);
    expect(await wired.handleLine(heard)).toEqual({ kind: "none" });
    expect(turns).toBe(0);
    expect(lines()).toEqual([]);
    expect(fileText(trail)).not.toContain(MARK);
  }, 10_000);
});

describe("cron and mail", () => {
  it("writes malformed for a cron entry whose schedule cannot be read", () => {
    const trail = opened(["nightly"]);
    const scheduler = startCronScheduler({
      entries: [{ name: "nightly", schedule: "not a schedule", prompt: MARK }],
      fire: async () => {},
      log: () => {},
    });
    scheduler.stop();
    expect(lines()).toEqual([line(2, { org: "cron", job: "nightly", why: "malformed" })]);
    expect(fileText(trail)).not.toContain(MARK);
  });

  it("writes stopping for a job that waits behind another one when the scheduler stops", async () => {
    opened(["nightly", "weekly"]);
    const due: (() => void)[] = [];
    let end = (): void => {};
    const fired: string[] = [];
    const scheduler = startCronScheduler({
      entries: ["nightly", "weekly"].map((name) => ({ name, schedule: "* * * * *", prompt: MARK })),
      fire: ({ name }) => {
        fired.push(name);
        return new Promise<void>((resolve) => {
          end = resolve;
        });
      },
      log: () => {},
      setTimer: (run) => {
        due.push(run);
        return 0 as never;
      },
      clearTimer: () => {},
    });
    for (const run of due.slice()) run();
    await new Promise((resolve) => setTimeout(resolve, 5));
    scheduler.stop();
    end();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fired).toEqual(["nightly"]);
    expect(lines()).toEqual([line(2, { org: "cron", job: "weekly", why: "stopping" })]);
  });

  it("keeps an arrival out of the turn that is open when it comes", async () => {
    const trail = opened();
    const a = createBoundAdmission({
      trail,
      log: () => {},
      ownSession: async () => ({
        session: {
          subscribe: () => () => {},
          prompt: async () => {
            trail.record("turn", { org: "run" });
            notTaken("mail", "malformed");
          },
          dispose: () => {},
        },
        close: () => {},
      }),
    });
    a.start();
    await a.admitTurn({ kind: "discord", channelId: "1", guildId: "2" }, "hi");
    const [first, inside] = allLines().filter((l) => l.k === "turn");
    // A line of the turn's own work names it; the arrival does not.
    expect(inside.turn).toBe(first.n);
    expect(lines()).toEqual([line(4, { org: "mail", why: "malformed" })]);
  });

  function mailConsumer(
    inbox: string,
    keys: Record<string, TestKey>,
    opts: { now?: () => number; retryBaseMs?: number } = {},
  ) {
    return new MailConsumer({
      name: "agent-a",
      identity: "agent-a",
      inboxRoot: inbox,
      senders: ["flint"],
      resolveKey: keyResolver(keys),
      lockFile: join(home, "agent-a.lock"),
      statsFile: join(home, "stats.json"),
      now: () => CLOCK,
      log: () => {},
      runTurn: async () => ({ kind: "final", text: "ok" }),
      sendReply: async () => ({ ok: true }),
      ...opts,
    });
  }

  it("writes not-allowed for a refused mail, malformed for a held one and duplicate for a re-delivery", async () => {
    const trail = opened();
    const inbox = join(home, "inbox");
    const flint: TestKey = testKey();
    const mallory: TestKey = testKey();
    const consumer = mailConsumer(inbox, { flint, mallory });

    // 1. Refused: a sender outside the allow-list.
    const env = signTestEnvelope(
      { from: "mallory", to: "agent-a", body: MARK, messageId: "id-refused" },
      mallory,
    );
    writeRecord(inbox, "1.json", mailRecord(env));
    // 2. Held: a replied/ marker that is not a marker bob wrote.
    const held = signTestEnvelope(
      { from: "flint", to: "agent-a", body: MARK, messageId: "id-held" },
      flint,
    );
    writeRecord(inbox, "2.json", mailRecord(held));
    mkdirSync(join(inbox, "replied"), { recursive: true });
    writeFileSync(join(inbox, "replied", "id-held"), "not a marker\n");
    // 3. A mail that is answered, then delivered again.
    const once = signTestEnvelope(
      { from: "flint", to: "agent-a", body: MARK, messageId: "id-once" },
      flint,
    );
    const record = mailRecord(once);
    writeRecord(inbox, "3.json", record);

    consumer.start();
    await consumer.poll();
    writeRecord(inbox, "3.json", record);
    await consumer.poll();
    await consumer.stop();

    expect(consumer.stats.refused["sender-not-allowed"]).toBe(1);
    expect(consumer.stats.held["marker-malformed"]).toBe(1);
    expect(consumer.stats.duplicates).toBe(1);
    expect(lines()).toEqual([
      line(2, { org: "mail", why: "not-allowed" }),
      line(3, { org: "mail", why: "malformed" }),
      line(4, { org: "mail", why: "duplicate" }),
    ]);
    const text = fileText(trail);
    expect(text).not.toContain(MARK);
    expect(text).not.toContain("id-once");
    expect(text).not.toContain("mallory");
  }, 15_000);

  it("writes malformed for non-json mail and duplicate for an id collision", async () => {
    const trail = opened();
    const inbox = join(home, "inbox");
    const flint = testKey();
    const consumer = mailConsumer(inbox, { flint });
    const first = signTestEnvelope(
      { from: "flint", to: "agent-a", body: "first", messageId: "id-collide" },
      flint,
    );
    const second = signTestEnvelope(
      { from: "flint", to: "agent-a", body: `second ${MARK}`, messageId: "id-collide" },
      flint,
    );
    writeRecord(inbox, "1.json", mailRecord(first));
    writeRecord(inbox, "2.json", mailRecord(second));
    writeFileSync(join(inbox, "new", "3.json"), "not json{");

    consumer.start();
    await consumer.poll();
    await consumer.stop();

    expect(consumer.stats.refused["id-collision"]).toBe(1);
    expect(consumer.stats.refused.malformed).toBe(1);
    expect(lines()).toEqual([
      line(2, { org: "mail", why: "duplicate" }),
      line(3, { org: "mail", why: "malformed" }),
    ]);
    const text = fileText(trail);
    expect(text).not.toContain(MARK);
    expect(text).not.toContain("id-collide");
  }, 15_000);

  const blocked = [
    { folder: "refused", from: "mallory", why: "not-allowed" },
    { folder: "held", from: "flint", why: "malformed" },
    { folder: "cur", from: "flint", why: "duplicate" },
  ];
  for (const { folder, from, why } of blocked)
    it(`writes no line for a mail that cannot leave the inbox while a file blocks ${folder}/, then ${why}`, async () => {
      const trail = opened();
      const inbox = join(home, "inbox");
      const keys = { flint: testKey(), mallory: testKey() };
      let now = CLOCK;
      const consumer = mailConsumer(inbox, keys, { now: () => now, retryBaseMs: 1000 });
      const mail = { from, to: "agent-a", body: MARK, messageId: "id-blocked" };
      const record = mailRecord(signTestEnvelope(mail, keys[from as keyof typeof keys]));
      consumer.start();
      if (why === "duplicate") {
        writeRecord(inbox, "1.json", record);
        await consumer.poll();
        expect(consumer.stats.replied).toBe(1);
      }
      if (why === "malformed") {
        mkdirSync(join(inbox, "replied"), { recursive: true });
        writeFileSync(join(inbox, "replied", "id-blocked"), "not a marker\n");
      }
      rmSync(join(inbox, folder), { recursive: true, force: true });
      writeFileSync(join(inbox, folder), "not a folder");
      writeRecord(inbox, "1.json", record);

      await consumer.poll();
      expect(lines()).toEqual([]);

      now += 1000;
      await consumer.poll();
      expect(lines()).toEqual([]);

      rmSync(join(inbox, folder));
      mkdirSync(join(inbox, folder), { recursive: true });
      now += 2000;
      await consumer.poll();
      await consumer.stop();

      expect(lines()).toEqual([line(2, { org: "mail", why })]);
      expect(fileText(trail)).not.toContain(MARK);
    }, 15_000);
});

describe("the turn admission", () => {
  function admission(trail: TrailRecorder, prompt: () => Promise<void> = async () => {}) {
    const a = createBoundAdmission({ trail, log: () => {} });
    a.bind({ subscribe: () => () => {}, prompt });
    return a;
  }

  it("writes busy when the preflight gives a reason, with the turn line's org and conversation", async () => {
    const trail = opened();
    const a = admission(trail);
    try {
      await expect(
        a.admitTurn({ kind: "discord", channelId: "1", guildId: "2" }, "muted", {
          beforeStart: () => "muted",
        }),
      ).rejects.toThrow("not admitted: muted");
    } finally {
      a.close();
      await a.drain();
    }
    expect(lines()).toEqual([line(2, { org: "discord", conv: 1, why: "busy" })]);
  }, 10_000);

  it("writes stopping before the queue, with the turn line's org and conversation", async () => {
    const trail = opened();
    const a = admission(trail);
    a.close();
    await expect(a.admitTurn({ kind: "discord", channelId: "3" }, "late")).rejects.toThrow(
      "admission is closed",
    );
    await a.drain();
    expect(lines()).toEqual([line(2, { org: "discord-dm", conv: 1, why: "stopping" })]);
  }, 10_000);

  it("writes stopping after waiting in the queue, with the turn line's conversation", async () => {
    const trail = opened();
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const a = admission(trail, async () => {
      entered();
      await barrier;
    });
    const first = a.admitTurn({ kind: "discord", channelId: "10", guildId: "20" }, "first");
    await started;
    const queued = a.admitTurn({ kind: "discord", channelId: "11", guildId: "20" }, "next");
    // While it waits it has no line; only the turn before it has one.
    expect(allLines().flatMap((l) => (l.conv === undefined ? [] : [[l.k, l.conv]]))).toEqual([
      ["turn", 1],
    ]);
    a.close();
    release();
    await first;
    await expect(queued).rejects.toThrow("admission is closed");
    await a.drain();
    expect(lines()).toEqual([line(4, { org: "discord", conv: 2, why: "stopping" })]);
  }, 10_000);

  it("writes stopping for a turn that waits for a free conversation when the admission closes", async () => {
    const trail = opened();
    const session = { subscribe: () => () => {}, prompt: async () => {}, dispose: () => {} };
    const a = createBoundAdmission({
      trail,
      log: () => {},
      maxConversations: 1,
      ownSession: async () => ({ session, close: () => {} }),
    });
    a.start();
    let sent = (): void => {};
    const replied = new Promise<void>((resolve) => {
      sent = resolve;
    });
    // The reply of the first turn is still on its way, so its conversation is not free.
    await a.admitTurn({ kind: "discord", channelId: "1", guildId: "2" }, "hi", {
      beforeStart: () => null,
      replied,
    });
    // Not `expect(…).rejects`: Bun waits in it, and the admission would never close.
    const waiting = a.admitTurn({ kind: "discord", channelId: "3", guildId: "2" }, "hi").then(
      () => "admitted",
      (err: Error) => err.message,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    a.close();
    expect(await waiting).toBe("bob: turn admission is closed");
    sent();
    await a.drain();
    expect(lines()).toEqual([line(4, { org: "discord", conv: 2, why: "stopping" })]);
    expect(allLines().map((l) => l.k)).toEqual(["start", "turn", "turn.end", "in.no"]);
  }, 10_000);

  it("writes stopping when admission closes inside voiceSession", async () => {
    const trail = opened();
    const a = createBoundAdmission({
      trail,
      log: () => {},
      voiceSession: async () => {
        a.close();
        return { subscribe: () => () => {}, prompt: async () => {}, dispose: () => {} };
      },
    });
    a.start();
    await expect(
      a.admitTurn(
        { kind: "voice", speakerVerified: false, utteranceId: "u1", correlationId: "c1" },
        "hi",
      ),
    ).rejects.toThrow(/^bob: turn admission is closed$/);
    await a.drain();
    expect(lines()).toEqual([line(2, { org: "voice", why: "stopping" })]);
    expect(allLines().filter((l) => l.k === "turn" || l.k === "turn.end")).toEqual([]);
  }, 10_000);

  it("writes stopping when admission closes inside preflight.beforeStart", async () => {
    const trail = opened();
    const a = admission(trail);
    await expect(
      a.admitTurn({ kind: "discord", channelId: "1", guildId: "2" }, "hi", {
        beforeStart: () => {
          a.close();
          return null;
        },
      }),
    ).rejects.toThrow(/^bob: turn admission is closed$/);
    await a.drain();
    expect(lines()).toEqual([line(2, { org: "discord", conv: 1, why: "stopping" })]);
    expect(allLines().filter((l) => l.k === "turn" || l.k === "turn.end")).toEqual([]);
  }, 10_000);

  it("writes failed and rethrows the same error when voiceSession throws", async () => {
    const trail = opened();
    const boom = new Error("session failed");
    const a = createBoundAdmission({
      trail,
      log: () => {},
      voiceSession: async () => {
        throw boom;
      },
    });
    a.start();
    let caught: unknown;
    try {
      await a.admitTurn(
        { kind: "voice", speakerVerified: false, utteranceId: "u1", correlationId: "c1" },
        "hi",
      );
    } catch (err) {
      caught = err;
    } finally {
      a.close();
      await a.drain();
    }
    expect(caught).toBe(boom);
    expect(lines()).toEqual([line(2, { org: "voice", why: "failed" })]);
    expect(allLines().filter((l) => l.k === "turn" || l.k === "turn.end")).toEqual([]);
  }, 10_000);

  it("writes failed when no ownSession is configured", async () => {
    const trail = opened();
    const a = createBoundAdmission({ trail, log: () => {}, ownSession: undefined });
    a.start();
    try {
      await expect(
        a.admitTurn({ kind: "discord", channelId: "1", guildId: "2" }, "hi"),
      ).rejects.toThrow(
        "bob: a conversation needs a session of its own, and this runtime configured none",
      );
    } finally {
      a.close();
      await a.drain();
    }
    expect(lines()).toEqual([line(2, { org: "discord", conv: 1, why: "failed" })]);
    expect(allLines().filter((l) => l.k === "turn" || l.k === "turn.end")).toEqual([]);
  }, 10_000);

  it("writes turn and turn.end with no in.no for an admitted turn", async () => {
    const trail = opened();
    let emit: ((event: never) => void) | undefined;
    const a = createBoundAdmission({ trail, log: () => {} });
    a.bind({
      subscribe: (listener) => {
        emit = listener as (event: never) => void;
        return () => {
          emit = undefined;
        };
      },
      prompt: async () => {
        emit?.({
          type: "agent_end",
          messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }],
        } as never);
      },
      dispose: () => {},
    });
    try {
      await a.admitTurn({ kind: "discord", channelId: "1", guildId: "2" }, "hi");
    } finally {
      a.close();
      await a.drain();
    }
    expect(lines()).toEqual([]);
    expect(allLines().slice(1)).toEqual([
      line(2, { k: "turn", org: "discord", conv: 1 }),
      line(3, { k: "turn.end", turn: 2, org: "discord", conv: 1, res: "ok" }),
    ]);
  }, 10_000);
});

describe("the channel itself", () => {
  it("reaches the trail from a second copy of the module, and writes nothing when `fields` is null or undefined", async () => {
    const trail = opened();
    const tell = new URL("../../src/shell/trail/tell.ts", import.meta.url).pathname;
    const copy = (await import(`${tell}?capability=1`)) as { notTaken: typeof notTaken };
    expect(copy.notTaken).not.toBe(notTaken);
    copy.notTaken("voice", "not-allowed");
    expect(lines()).toEqual([line(2, { org: "voice", why: "not-allowed" })]);
    const bus = channel("bob:trail");
    for (const fields of [null, undefined]) bus.publish({ kind: "in.no", fields });
    bus.publish({ kind: "in.no", fields: { org: MARK, why: "other" } });
    bus.publish({ kind: "in.no", fields: { org: "voice", why: MARK } });
    bus.publish({ kind: "in.no", fields: { org: "cron", why: "other", job: MARK } });
    bus.publish({ kind: "in.no", fields: { org: "discord", why: "other", conv: MARK } });
    bus.publish({ kind: "in.no", fields: { org: "voice", why: "other", extra: MARK } });
    expect(lines()).toEqual([
      line(2, { org: "voice", why: "not-allowed" }),
      line(3, { org: "other", why: "other" }),
      line(4, { org: "voice", why: "other" }),
      line(5, { org: "cron", job: "unlisted", why: "other" }),
      line(6, { org: "discord", conv: "other", why: "other" }),
      line(7, { org: "voice", why: "other" }),
    ]);
    expect(fileText(trail)).not.toContain(MARK);
  });

  it("writes nothing for a field that cannot be read, and leaves no hole", () => {
    opened();
    const fields = {
      get org(): string {
        throw new Error(MARK);
      },
    };
    const bus = channel("bob:trail");
    bus.publish({ kind: "in.no", fields });
    bus.publish({ kind: "mem", fields: { op: "search" }, rows: [{ id: "m-1" }, fields] });
    notTaken("voice", "not-allowed");
    expect(lines()).toEqual([line(2, { org: "voice", why: "not-allowed" })]);
    expect(auditTrail("agent-a", home).findings).toEqual([]);
  });

  it("writes nothing for another kind on the channel", () => {
    const trail = opened();
    channel("bob:trail").publish({ kind: "stop", fields: { rc: 0 } });
    expect(lines()).toEqual([]);
    const text = fileText(trail);
    expect(text.split("\n").filter((row) => row !== "")).toHaveLength(1);
    expect(text).not.toContain('"k":"stop"');
  });
});
