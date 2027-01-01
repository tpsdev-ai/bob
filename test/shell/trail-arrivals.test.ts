// bob#625 step D: what arrived and became no turn (in.no), in the callers that tell of it.
// Each is driven through its real code; capabilities, cron and mail tell the trail
// on the diagnostics channel, and the turn admission writes directly to it.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, MessageType } from "discord.js";
import type { DiscordClient } from "../../src/capabilities/discord/capability.js";
import { wireDiscordCapability } from "../../src/capabilities/discord/capability.js";
import { DiscordJsClient } from "../../src/capabilities/discord/discord-js-client.js";
import type { MemoryWriter, OrgEventStore } from "../../src/capabilities/reachy/capability.js";
import { wireReachyCapability } from "../../src/capabilities/reachy/capability.js";
import type { PolicyState } from "../../src/capabilities/reachy/policy.js";
import { VOICE_ADMISSION_INTERVAL_MS } from "../../src/capabilities/reachy/voice-bounds.js";
import { startCronScheduler } from "../../src/shell/cron.js";
import type { DiscordMessage } from "../../src/shell/discord-types.js";
import { launcherTurnRunner, MailConsumer } from "../../src/shell/mail-consumer.js";
import { auditTrail } from "../../src/shell/trail/audit.js";
import { openTrail, type TrailRecorder } from "../../src/shell/trail/record.js";
import { notTaken } from "../../src/shell/trail/tell.js";
import {
  readyVoiceLink,
  TEST_CAPTURE_ON,
  TEST_SIDECAR_VERSION,
  testClock,
} from "../capabilities/reachy/handshake.js";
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
/** What a turn that comes too late is refused with: a plain error, as it was without the trail. */
const CLOSED = ["bob: turn admission is closed", "a plain error"];
const refusalOf = (turn: Promise<unknown>) =>
  turn.then(
    () => "a turn",
    (err: Error) => [
      err.message,
      Object.getPrototypeOf(err) === Error.prototype ? "a plain error" : "another class",
    ],
  );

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

  function client(rest: () => Promise<unknown>) {
    const taken: DiscordMessage[] = [];
    const c = new DiscordJsClient({
      token: "fake-token",
      botUserId: "999999999999999999",
      ownerUserId: "777777777777777777",
    });
    c.on("message", (msg) => taken.push(msg));
    const inner = (c as unknown as { client: Internals }).client;
    inner.guilds._add({ id: "1", name: "Guild", channels: [], roles: [] });
    inner.rest = { get: rest };
    return { send: (data: unknown) => inner.actions.MessageCreate.handle(data), taken };
  }

  const dm = (over: Record<string, unknown>) => ({
    id: "100000000000000101",
    channel_id: "100000000000000030",
    channel_type: ChannelType.DM,
    type: MessageType.Default,
    author: { id: "555555555555555555", username: MARK },
    content: MARK,
    mentions: [],
    ...over,
  });

  it("writes not-allowed for a direct message that is not the owner's, and for one its check did not confirm", async () => {
    const trail = opened();
    let answer = (): void => {};
    let checks = 0;
    const { send, taken } = client(() => {
      checks += 1;
      return new Promise((_resolve, reject) => {
        answer = () => reject(new Error("no answer"));
      });
    });
    // Not the owner's: dropped without a question to Discord. The second has a line too,
    // though bob's console tells of the first only.
    send(dm({}));
    send(dm({ id: "100000000000000103" }));
    const two = [2, 3].map((n) => line(n, { org: "discord-dm", why: "not-allowed" }));
    expect(lines()).toEqual(two);
    expect(checks).toBe(0);
    // The owner's, but Discord does not say that this is their one-to-one channel.
    send(dm({ id: "100000000000000102", author: { id: "777777777777777777", username: MARK } }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(checks).toBe(1);
    expect(lines()).toEqual(two);
    answer();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(lines()).toEqual([...two, line(4, { org: "discord-dm", why: "not-allowed" })]);
    expect(taken).toEqual([]);
    const text = fileText(trail);
    expect(text).not.toContain(MARK);
    expect(text).not.toContain("555555555555555555");
    expect(text).not.toContain("100000000000000030");
  }, 10_000);

  it("writes nothing for a message of a server channel that its client does not know", () => {
    opened();
    const { send, taken } = client(() => Promise.reject(new Error("no answer")));
    const place = { channel_id: "100000000000000031", channel_type: ChannelType.GuildText };
    send(dm({ ...place, guild_id: "1" }));
    expect(taken).toEqual([]);
    expect(lines()).toEqual([]);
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
    // Also the owner's own.
    const own = { fromOwner: true, ownerDm: true };
    client.fire({ channelId: "100000000000000019", content: MARK, ...own });
    expect(lines()).toEqual([
      line(2, { org: "discord-dm", why: "not-allowed" }),
      line(3, { org: "discord-dm", why: "not-allowed" }),
    ]);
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
    client.fire({ content: "", fromOwner: true, ownerDm: true, mentionsBot: false });
    expect(lines()).toEqual([line(2, { org: "discord-dm", why: "no-text" })]);
    expect(turns).toBe(0);
  });

  it("writes stopping for the owner's direct message while bob shuts down", () => {
    const trail = opened();
    const client = new FakeClient();
    wire(client, { isClosed: () => true });
    client.fire({ content: MARK, fromOwner: true, ownerDm: true });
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
    throw new Error("the event store cannot be reached");
  }
  async getById(): Promise<null> {
    return null;
  }
}

type AdmitTurn = ReturnType<typeof createBoundAdmission>["admitTurn"];

/** The reachy core on a ready link; `admitVoiceTurn` absent is the core with no voice admission.
 *  `clock.ms` is its monotonic clock, and `logs` has its log lines. */
async function reachy(admitVoiceTurn?: AdmitTurn) {
  const clock = testClock();
  const logs: string[] = [];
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
    ...TEST_CAPTURE_ON,
    monotonicMs: clock.now,
    ...(admitVoiceTurn !== undefined ? { admitVoiceTurn } : {}),
    log: (text) => logs.push(text),
  });
  await readyVoiceLink(wired, state, clock);
  return Object.assign(wired, { state, clock, logs });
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

  it("writes busy once for a transcript that waits while the robot is muted, and nothing for one heard muted", async () => {
    const trail = opened();
    const session = { subscribe: () => () => {}, prompt: async () => {}, dispose: () => {} };
    const a = createBoundAdmission({ trail, log: () => {}, voiceSession: async () => session });
    const wired = await reachy(a.admitTurn);
    // It waits until the admission starts.
    const heard = wired.handleLine(transcript(`jarvis, ${MARK}`));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(lines()).toEqual([]);
    wired.state.mute = true;
    a.start();
    expect(await heard).toEqual({ kind: "drop" });
    expect(lines()).toEqual([line(2, { org: "voice", why: "busy" })]);
    expect(await wired.handleLine(transcript(`jarvis, ${MARK}`))).toEqual({ kind: "drop" });
    expect(lines()).toHaveLength(1);
    a.close();
    await a.drain();
    expect(fileText(trail)).not.toContain(MARK);
  }, 10_000);

  it("writes busy for a transcript that comes while another one is still at work", async () => {
    opened();
    let end = (): void => {};
    const wired = await reachy(
      () =>
        new Promise<unknown[]>((resolve) => {
          end = () => resolve([]);
        }),
    );
    const first = wired.handleLine(transcript("jarvis, one"));
    // Late enough for the rate limit.
    wired.clock.advance(VOICE_ADMISSION_INTERVAL_MS);
    expect(await wired.handleLine(transcript("jarvis, two"))).toEqual({ kind: "drop" });
    expect(wired.logs.join()).toContain("VOICE_CAPACITY_FULL");
    expect(lines()).toEqual([line(2, { org: "voice", why: "busy" })]);
    end();
    await first;
    expect(lines()).toHaveLength(1);
  }, 10_000);

  it("writes busy for a transcript that comes too soon after another one", async () => {
    const trail = opened();
    const wired = await reachy(async () => []);
    expect(await wired.handleLine(transcript(`jarvis, ${MARK}`))).toEqual({
      kind: "admitted",
      action: "voice",
    });
    expect(await wired.handleLine(transcript(`jarvis, again ${MARK}`))).toEqual({ kind: "drop" });
    expect(wired.logs.join()).toContain("VOICE_RATE_LIMITED");
    expect(lines()).toEqual([line(2, { org: "voice", why: "busy" })]);
    expect(fileText(trail)).not.toContain(MARK);
  }, 10_000);

  it("writes no in.no for a transcript that becomes a turn or that comes without a link, and failed without a voice session", async () => {
    const trail = opened();
    let hear = (_event: unknown): void => {};
    const session = {
      subscribe: (listener: (event: unknown) => void) => {
        hear = listener;
        return () => {};
      },
      prompt: async () => {
        const content = [{ type: "text", text: "ok" }];
        hear({ type: "agent_end", messages: [{ role: "assistant", content }] });
      },
      dispose: () => {},
    };
    for (const opts of [{ voiceSession: async () => session }, {}]) {
      const a = createBoundAdmission({ trail, log: () => {}, ...opts });
      a.start();
      const wired = await reachy(a.admitTurn);
      await wired.handleLine(transcript(`jarvis, ${MARK}`));
      wired.clock.advance(VOICE_ADMISSION_INTERVAL_MS);
      wired.disconnected();
      expect(wired.state.mute).toBe(false);
      await wired.handleLine(transcript(`jarvis, ${MARK}`));
      a.close();
      await a.drain();
    }
    expect(allLines().map(({ k, org, res, why }) => [k, org, res, why])).toEqual([
      ["start", undefined, undefined, undefined],
      ["turn", "voice", undefined, undefined],
      ["turn.end", "voice", "ok", undefined],
      ["in.no", "voice", undefined, "failed"],
    ]);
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
  it("writes malformed for a cron entry whose schedule cannot be read, and nothing for one whose time is over", () => {
    const trail = opened(["over", "nightly"]);
    const scheduler = startCronScheduler({
      entries: [
        { name: "over", schedule: "2020-01-01T00:00:00", prompt: MARK },
        { name: "nightly", schedule: "not a schedule", prompt: MARK },
      ],
      fire: async () => {},
      log: () => {},
    });
    scheduler.stop();
    expect(lines()).toEqual([line(2, { org: "cron", job: "nightly", why: "malformed" })]);
    expect(fileText(trail)).not.toContain(MARK);
  });

  it("writes stopping, as the scheduler stops, for each job that waits behind another one", async () => {
    const names = ["nightly", "weekly", "monthly"];
    opened(names);
    const due: (() => void)[] = [];
    let end = (): void => {};
    const fired: string[] = [];
    const scheduler = startCronScheduler({
      entries: names.map((name) => ({ name, schedule: "* * * * *", prompt: MARK })),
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
    expect(lines()).toEqual([]);
    scheduler.stop();
    // The first one still runs: the process can end before it does.
    const waiting = [
      line(2, { org: "cron", job: "weekly", why: "stopping" }),
      line(3, { org: "cron", job: "monthly", why: "stopping" }),
    ];
    expect(lines()).toEqual(waiting);
    scheduler.stop();
    end();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fired).toEqual(["nightly"]);
    expect(lines()).toEqual(waiting);
  });

  it("fires a job as often as it is due, also when one entry stands there twice", async () => {
    opened(["nightly"]);
    const due: (() => void)[] = [];
    let fired = 0;
    const entry = { name: "nightly", schedule: "* * * * *", prompt: MARK };
    const scheduler = startCronScheduler({
      entries: [entry, entry],
      fire: async () => {
        fired += 1;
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
    expect([fired, lines()]).toEqual([2, []]);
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
    opts: Partial<ConstructorParameters<typeof MailConsumer>[0]> = {},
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
    it(`writes ${why} only once a mail has left the inbox for ${folder}/`, async () => {
      const trail = opened();
      const inbox = join(home, "inbox");
      const keys = { flint: testKey(), mallory: testKey() };
      let now = CLOCK;
      const consumer = mailConsumer(inbox, keys, { now: () => now, retryBaseMs: 1000 });
      const mail = { from, to: "agent-a", body: MARK, messageId: "id-blocked" };
      const record = mailRecord(signTestEnvelope(mail, keys[from as keyof typeof keys]));
      consumer.start();
      if (why === "duplicate") {
        writeRecord(inbox, "0.json", record);
        await consumer.poll();
        expect(consumer.stats.replied).toBe(1);
      }
      if (why === "malformed") {
        mkdirSync(join(inbox, "replied"), { recursive: true });
        writeFileSync(join(inbox, "replied", "id-blocked"), "not a marker\n");
      }
      // A folder stands where the file has to go, so only the move itself fails.
      const target = join(inbox, folder, "1.json");
      mkdirSync(target, { recursive: true });
      writeRecord(inbox, "1.json", record);

      for (const wait of [0, 1000]) {
        now += wait;
        await consumer.poll();
        expect(existsSync(join(inbox, "new", "1.json"))).toBe(true);
        expect(lines()).toEqual([]);
      }

      rmSync(target, { recursive: true });
      now += 2000;
      await consumer.poll();
      await consumer.stop();

      expect(existsSync(target)).toBe(true);
      expect(lines()).toEqual([line(2, { org: "mail", why })]);
      expect(fileText(trail)).not.toContain(MARK);
    }, 15_000);

  it("writes the line of a refused mail also when the note beside it cannot be written", async () => {
    opened();
    const inbox = join(home, "inbox");
    const keys = { flint: testKey(), mallory: testKey() };
    const consumer = mailConsumer(inbox, keys);
    const mail = { from: "mallory", to: "agent-a", body: MARK };
    mkdirSync(join(inbox, "refused", "1.json.reason"), { recursive: true });
    writeRecord(inbox, "1.json", mailRecord(signTestEnvelope(mail, keys.mallory)));
    consumer.start();
    await consumer.poll();
    await consumer.poll();
    await consumer.stop();
    expect(lines()).toEqual([line(2, { org: "mail", why: "not-allowed" })]);
  }, 15_000);

  it("writes not-allowed for a wrong signature and a wrong recipient, and nothing while no key can be had", async () => {
    opened();
    const inbox = join(home, "inbox");
    const flint = testKey();
    let keys: ReturnType<typeof keyResolver> = keyResolver({ flint });
    let now = CLOCK;
    const consumer = mailConsumer(
      inbox,
      {},
      { resolveKey: (agent) => keys(agent), now: () => now, retryBaseMs: 1000 },
    );
    const mail = (to: string, messageId: string, key: TestKey) =>
      mailRecord(signTestEnvelope({ from: "flint", to, body: MARK, messageId }, key));
    writeRecord(inbox, "1.json", mail("agent-a", "id-1", testKey()));
    writeRecord(inbox, "2.json", mail("agent-b", "id-2", flint));
    consumer.start();
    await consumer.poll();
    const refused = [2, 3].map((n) => line(n, { org: "mail", why: "not-allowed" }));
    expect(lines()).toEqual(refused);
    keys = (async () => {
      throw new Error("no answer");
    }) as never;
    writeRecord(inbox, "3.json", mail("agent-a", "id-3", flint));
    await consumer.poll();
    expect(consumer.stats.verifyUnavailable).toBe(1);
    expect(lines()).toEqual(refused);
    keys = keyResolver({ flint });
    now += 1000;
    await consumer.poll();
    await consumer.stop();
    expect(consumer.stats.replied).toBe(1);
    expect(lines()).toEqual(refused);
  }, 15_000);

  it("writes nothing for a mail about which nothing is decided when bob stops", async () => {
    const trail = opened();
    const inbox = join(home, "inbox");
    const flint = testKey();
    const resolveKey = (async () => {
      throw new Error("no answer");
    }) as never;
    const consumer = mailConsumer(inbox, { flint }, { resolveKey });
    const mail = { from: "flint", to: "agent-a", body: MARK, messageId: "id-open" };
    writeRecord(inbox, "1.json", mailRecord(signTestEnvelope(mail, flint)));
    consumer.start();
    await consumer.poll();
    expect(consumer.stats.verifyUnavailable).toBe(1);
    await consumer.stop();
    trail.stop(0);
    expect(existsSync(join(inbox, "new", "1.json"))).toBe(true);
    expect(allLines().map(({ k }) => k)).toEqual(["start", "stop"]);
  }, 15_000);

  for (const outcome of [{ kind: "final", text: "ok" }, { kind: "silent" }] as const)
    it(`writes nothing for a mail whose turn ended (${outcome.kind}) and that leaves the inbox later`, async () => {
      opened();
      const inbox = join(home, "inbox");
      const flint = testKey();
      let now = CLOCK;
      let turns = 0;
      const consumer = mailConsumer(
        inbox,
        { flint },
        {
          now: () => now,
          retryBaseMs: 1000,
          runTurn: async () => {
            turns += 1;
            return outcome;
          },
        },
      );
      const mail = { from: "flint", to: "agent-a", body: MARK, messageId: "id-later" };
      const record = mailRecord(signTestEnvelope(mail, flint));
      const target = join(inbox, "cur", "1.json");
      mkdirSync(target, { recursive: true });
      writeRecord(inbox, "1.json", record);
      consumer.start();
      await consumer.poll();
      expect(existsSync(join(inbox, "new", "1.json"))).toBe(true);
      rmSync(target, { recursive: true });
      now += 1000;
      await consumer.poll();
      expect(existsSync(target)).toBe(true);
      expect([turns, lines()]).toEqual([1, []]);
      // The same name again is another delivery, which has no turn.
      rmSync(target);
      writeRecord(inbox, "1.json", record);
      await consumer.poll();
      await consumer.stop();
      expect([turns, lines()]).toEqual([1, [line(2, { org: "mail", why: "duplicate" })]]);
    }, 15_000);

  for (const how of [
    "is taken out by hand and delivered again",
    "waits in the inbox for the next run",
  ] as const)
    it(`writes duplicate when a mail had its turn and ${how}`, async () => {
      opened();
      const inbox = join(home, "inbox");
      const flint = testKey();
      let turns = 0;
      const start = () => {
        const consumer = mailConsumer(
          inbox,
          { flint },
          {
            runTurn: async () => {
              turns += 1;
              return { kind: "silent" };
            },
          },
        );
        consumer.start();
        return consumer;
      };
      const mail = { from: "flint", to: "agent-a", body: MARK, messageId: "id-again" };
      const record = mailRecord(signTestEnvelope(mail, flint));
      const target = join(inbox, "cur", "1.json");
      mkdirSync(target, { recursive: true });
      writeRecord(inbox, "1.json", record);
      let consumer = start();
      await consumer.poll();
      expect(existsSync(join(inbox, "new", "1.json"))).toBe(true);
      rmSync(target, { recursive: true });
      if (how === "waits in the inbox for the next run") {
        await consumer.stop();
        consumer = start();
      } else {
        rmSync(join(inbox, "new", "1.json"));
        await consumer.poll();
        writeRecord(inbox, "1.json", record);
      }
      expect(lines()).toEqual([]);
      await consumer.poll();
      await consumer.stop();
      expect(existsSync(target)).toBe(true);
      expect([turns, lines()]).toEqual([1, [line(2, { org: "mail", why: "duplicate" })]]);
    }, 15_000);

  // A program that is not there, one that may not run, one that cannot be started, one that fails.
  for (const [name, ran] of [
    ["none", false],
    ["plain", false],
    ["plain/none", false],
    ["fails", true],
  ] as const)
    for (const then of ["refused", "duplicate"] as const)
      it(`writes ${ran ? "nothing" : then === "refused" ? "not-allowed" : then} for a mail whose launcher (${name}) ${ran ? "ran" : "did not run"} and that is ${then} then`, async () => {
        opened();
        const inbox = join(home, "inbox");
        const keys = { flint: testKey() };
        writeFileSync(join(home, "plain"), "", { mode: 0o600 });
        writeFileSync(join(home, "fails"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
        const launch = launcherTurnRunner({ launcherPath: join(home, name) });
        let now = CLOCK;
        let tries = 0;
        let told: string[] = [];
        const consumer = mailConsumer(inbox, keys, {
          now: () => now,
          retryBaseMs: 1000,
          runTurn: async (input, signal) => {
            if (tries++ > 0) return { kind: "silent" };
            const outcome = await launch(input, signal);
            told = Object.keys(outcome);
            return outcome;
          },
        });
        const mail = { from: "flint", to: "agent-a", body: MARK, messageId: "id-launch" };
        const record = mailRecord(signTestEnvelope(mail, keys.flint));
        writeRecord(inbox, "1.json", record);
        consumer.start();
        await consumer.poll();
        expect(existsSync(join(inbox, "new", "1.json"))).toBe(true);
        expect([tries, consumer.stats.dispatchFailed, lines()]).toEqual([1, 1, []]);
        // For the one that cannot be started, `spawn` itself throws.
        const answer = name === "plain/none" ? [] : ["kind", "reason", "detail"];
        expect(told).toEqual(answer);
        if (then === "refused") keys.flint = testKey();
        else {
          // Another delivery of it has a turn that ends.
          writeRecord(inbox, "2.json", record);
          await consumer.poll();
          expect(existsSync(join(inbox, "cur", "2.json"))).toBe(true);
        }
        now += 1000;
        await consumer.poll();
        await consumer.stop();
        const folder = then === "refused" ? "refused" : "cur";
        expect(existsSync(join(inbox, folder, "1.json"))).toBe(true);
        const why = then === "refused" ? "not-allowed" : "duplicate";
        expect(lines()).toEqual(ran ? [] : [line(lines()[0]?.n as number, { org: "mail", why })]);
      }, 15_000);

  it("a launch that fails answers with a kind, a reason and a detail, and nothing beside them, when nobody listens", () => {
    // In a process of its own, because here the trail listens.
    const source = `
      import { spawn } from "node:child_process";
      import { channel } from "node:diagnostics_channel";
      import { launcherTurnRunner } from ${JSON.stringify(join(import.meta.dir, "../../src/shell/mail-consumer.ts"))};
      const heard = [channel("bob:trail").hasSubscribers];
      const launches = [];
      for (const launcherPath of JSON.parse(process.env.LAUNCHERS)) {
        const { message } = await new Promise((resolve) => spawn(launcherPath).on("error", resolve));
        const input = { sender: "flint", messageId: "id-1", body: "hi" };
        const outcome = await launcherTurnRunner({ launcherPath })(input, new AbortController().signal);
        launches.push({ keys: Reflect.ownKeys(outcome), outcome, message });
      }
      heard.push(channel("bob:trail").hasSubscribers);
      console.log(JSON.stringify({ heard, launches }));`;
    const paths = [join(home, "none"), join(home, "plain")];
    writeFileSync(paths[1], "", { mode: 0o600 });
    const env = { ...process.env, LAUNCHERS: JSON.stringify(paths) };
    const { stdout } = spawnSync(process.execPath, ["-e", source], { env, encoding: "utf8" });
    const { heard, launches } = JSON.parse(stdout);
    expect(heard).toEqual([false, false]);
    expect(launches).toEqual(
      ["launcher-missing", "exit"].map((reason, i) => {
        const { message } = launches[i];
        const outcome = { kind: "failed", reason, detail: `${paths[i]}: ${message}` };
        return { keys: ["kind", "reason", "detail"], outcome, message };
      }),
    );
    expect(launches[0].message).toContain("ENOENT");
    expect(launches[1].message).toContain("EACCES");
  }, 15_000);

  it("writes nothing for a mail whose program ran once, also when the launcher is gone at the next try", async () => {
    opened();
    const inbox = join(home, "inbox");
    const keys = { flint: testKey() };
    const launcherPath = join(home, "fails");
    writeFileSync(launcherPath, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    let now = CLOCK;
    const consumer = mailConsumer(inbox, keys, {
      now: () => now,
      retryBaseMs: 1000,
      runTurn: launcherTurnRunner({ launcherPath }),
    });
    const mail = { from: "flint", to: "agent-a", body: MARK, messageId: "id-gone" };
    writeRecord(inbox, "1.json", mailRecord(signTestEnvelope(mail, keys.flint)));
    consumer.start();
    await consumer.poll();
    rmSync(launcherPath);
    now += 1000;
    await consumer.poll();
    expect(consumer.stats.dispatchFailed).toBe(2);
    keys.flint = testKey();
    now += 2000;
    await consumer.poll();
    await consumer.stop();
    expect(existsSync(join(inbox, "refused", "1.json"))).toBe(true);
    expect(lines()).toEqual([]);
  }, 15_000);

  for (const late of ["reply", "marker"] as const)
    it(`writes duplicate for the second delivery that ends a first one whose ${late} failed`, async () => {
      opened();
      const inbox = join(home, "inbox");
      const flint = testKey();
      let now = CLOCK;
      let fails = 1;
      const failing = (what: string) => what === late && fails-- > 0;
      const consumer = mailConsumer(
        inbox,
        { flint },
        {
          now: () => now,
          retryBaseMs: 1000,
          sendReply: async () =>
            failing("reply") ? { ok: false, reason: "exit", detail: "no" } : { ok: true },
          writeMarkerFile: (path, content) => {
            if (failing("marker")) throw new Error("no room");
            writeFileSync(path, content);
          },
        },
      );
      const mail = { from: "flint", to: "agent-a", body: MARK, messageId: "id-twice" };
      const record = mailRecord(signTestEnvelope(mail, flint));
      writeRecord(inbox, "1.json", record);
      consumer.start();
      await consumer.poll();
      writeRecord(inbox, "2.json", record);
      // The first one still waits for its next try.
      await consumer.poll();
      expect(existsSync(join(inbox, "cur", "2.json"))).toBe(true);
      expect(existsSync(join(inbox, "new", "1.json"))).toBe(true);
      const second = [line(2, { org: "mail", why: "duplicate" })];
      expect(lines()).toEqual(second);
      now += 1000;
      await consumer.poll();
      await consumer.stop();
      expect(existsSync(join(inbox, "cur", "1.json"))).toBe(true);
      expect(lines()).toEqual(second);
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
    expect(await refusalOf(a.admitTurn({ kind: "discord", channelId: "3" }, "late"))).toEqual(
      CLOSED,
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
    expect(await refusalOf(queued)).toEqual(CLOSED);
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
    const waiting = refusalOf(a.admitTurn({ kind: "discord", channelId: "3", guildId: "2" }, "hi"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    a.close();
    expect(await waiting).toEqual(CLOSED);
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
    expect(
      await refusalOf(
        a.admitTurn(
          { kind: "voice", speakerVerified: false, utteranceId: "u1", correlationId: "c1" },
          "hi",
        ),
      ),
    ).toEqual(CLOSED);
    await a.drain();
    expect(lines()).toEqual([line(2, { org: "voice", why: "stopping" })]);
    expect(allLines().filter((l) => l.k === "turn" || l.k === "turn.end")).toEqual([]);
  }, 10_000);

  for (const recorded of [true, false])
    it(`refuses with the plain error a job whose session is built while the admission closes (recorded: ${recorded})`, async () => {
      const trail = recorded ? opened(["nightly"]) : undefined;
      let prompts = 0;
      const prompt = async () => {
        prompts += 1;
      };
      const session = { subscribe: () => () => {}, prompt, dispose: () => {} };
      const a = createBoundAdmission({
        ...(trail && { trail }),
        log: () => {},
        ownSession: async () => {
          a.close();
          return { session, close: () => {} };
        },
      });
      a.start();
      const job = { kind: "cron", job: "nightly" } as const;
      expect(await refusalOf(a.admitTurn(job, "hi"))).toEqual(CLOSED);
      // And one that comes when it is closed already.
      expect(await refusalOf(a.admitTurn(job, "hi"))).toEqual(CLOSED);
      await a.drain();
      expect(prompts).toBe(0);
      if (recorded)
        expect(allLines().map(({ k, res, why }) => [k, res, why])).toEqual([
          ["start", undefined, undefined],
          ["turn", undefined, undefined],
          ["turn.end", "failed", undefined],
          ["in.no", undefined, "stopping"],
        ]);
    }, 10_000);

  it("writes stopping when admission closes inside preflight.beforeStart", async () => {
    const trail = opened();
    const a = admission(trail);
    expect(
      await refusalOf(
        a.admitTurn({ kind: "discord", channelId: "1", guildId: "2" }, "hi", {
          beforeStart: () => {
            a.close();
            return null;
          },
        }),
      ),
    ).toEqual(CLOSED);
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

  it("writes failed when voiceSession throws after the admission has closed", async () => {
    const trail = opened();
    const boom = new Error("session failed");
    let fail = (): void => {};
    const a = createBoundAdmission({
      trail,
      log: () => {},
      voiceSession: () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(boom);
        }),
    });
    a.start();
    const origin = { kind: "voice", speakerVerified: false, utteranceId: "u1" } as const;
    const caught = a.admitTurn({ ...origin, correlationId: "c1" }, "hi").then(
      () => "admitted",
      (err: unknown) => err,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    a.close();
    fail();
    expect(await caught).toBe(boom);
    await a.drain();
    expect(lines()).toEqual([line(2, { org: "voice", why: "failed" })]);
  }, 10_000);

  it("names the job that comes too late when it is one of the agent's, and no turn that is open", async () => {
    const trail = opened(["nightly"]);
    const a = admission(trail);
    a.close();
    const other = { n: trail.record("turn", { org: "run" }) };
    await trail.runInTurn(other, async () => {
      for (const job of ["nightly", "somebodys-job"])
        await expect(a.admitTurn({ kind: "cron", job }, "late")).rejects.toThrow("is closed");
      const direct = { kind: "discord", channelId: "3", owner: true } as const;
      await expect(a.admitTurn(direct, "late")).rejects.toThrow("is closed");
    });
    await a.drain();
    expect(lines()).toEqual([
      line(3, { org: "cron", job: "nightly", why: "stopping" }),
      line(4, { org: "cron", job: "unlisted", why: "stopping" }),
      line(5, { org: "discord-dm", conv: 1, why: "stopping" }),
    ]);
    expect(fileText(trail)).not.toContain("somebodys-job");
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

  it("takes no other kind from the channel, also none that the recorder writes itself", () => {
    const trail = opened();
    const before = fileText(trail);
    for (const kind of ["stop", "turn", "tool", "model", "start", "gap", "nothing"]) {
      channel("bob:trail").publish({ kind, fields: { org: "run", rc: 0, name: "read" } });
      expect(fileText(trail)).toBe(before);
    }
  });
});
