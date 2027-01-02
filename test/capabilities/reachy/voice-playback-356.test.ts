// bob#356 V2b slice 1b, part 2 — bob waits for the sidecar's playback report.
//
// The wire shape is checked through the real decoder. The playback rules are
// exercised through the real capability on a REAL local UNIX socket, with a
// sidecar stand-in that answers the handshake and writes `playback` lines.
import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type OrgEventStore,
  orgEventRecordId,
  type PiLike,
  type WiredReachy,
  wireReachyCapability,
} from "../../../src/capabilities/reachy/capability.js";
import { UnixSocketReachyClient } from "../../../src/capabilities/reachy/client.js";
import {
  ECHO_WINDOW_MS,
  EchoGuard,
  PLAYBACK_MARGIN_MS,
  SYNTHESIS_ALLOWANCE_MS,
} from "../../../src/capabilities/reachy/echo.js";
import type { OrgEvent, PolicyState } from "../../../src/capabilities/reachy/policy.js";
import { decodeLine, VOICE_PROTOCOL } from "../../../src/capabilities/reachy/wire.js";
import type { TurnOrigin } from "../../../src/shell/turn-origin.js";
import {
  AFTER_CONNECT_MS,
  TEST_CAPTURE_ON,
  TEST_SIDECAR_VERSION,
  TEST_STT_PIN,
  TEST_WAKE_PIN,
  testClock,
} from "./handshake.js";

const scratch: string[] = [];
const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

const UUID = /^play_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("bob#356 V2b — the playback line is strict", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  it("accepts only type, a bob-form playbackId and one of the four phases", () => {
    expect(UUID.test(`play_${id}`)).toBe(true);
    const line = { type: "playback", playbackId: `play_${id}`, phase: "started" };
    expect(decodeLine(line)).toEqual({
      kind: "playback",
      playback: { playbackId: `play_${id}`, phase: "started" },
    });
    for (const bad of [
      { ...line, extra: true },
      { type: "playback", phase: "started" },
      { type: "playback", playbackId: line.playbackId },
      { ...line, playbackId: "play_1" },
      { ...line, playbackId: id },
      { ...line, playbackId: `play_${id}\n` },
      { ...line, playbackId: `play_${id.replace("4333", "433g")}` },
      { ...line, playbackId: `play_${id.replace("8333", "A333")}` },
      { ...line, playbackId: `play_${id.replace("3-4", "-34")}` },
      { ...line, phase: "begun" },
    ]) {
      expect(decodeLine(bad)).toEqual({
        kind: "malformed",
        reason: "playback line failed its schema",
      });
    }
    for (const phase of ["ended", "failed", "cancelled"]) {
      expect(decodeLine({ ...line, phase }).kind).toBe("playback");
    }
  });
});

class FakeStore implements OrgEventStore {
  readonly all: OrgEvent[] = [];
  private readonly byId = new Map<string, OrgEvent>();
  async write(event: OrgEvent): Promise<{ id: string }> {
    const id = orgEventRecordId(event);
    this.byId.set(id, event);
    this.all.push(event);
    return { id };
  }
  async getById(id: string): Promise<OrgEvent | null> {
    return this.byId.get(id) ?? null;
  }
}
async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A sidecar stand-in on a real UNIX socket: it answers `configure` (by default
 *  with a capture-on, trained, listening health line under the `voice`
 *  profile), records every `say`, counts its open connections, and lets a test
 *  write a line to the current one. */
async function standIn(capture = true, profile = "voice") {
  const dir = mkdtempSync(join(tmpdir(), "rvpb-"));
  scratch.push(dir);
  const path = join(dir, "s.sock");
  const says: Record<string, unknown>[] = [];
  let current: Socket | undefined;
  let open = 0;
  const server = createServer((conn) => {
    current = conn;
    open++;
    conn.on("close", () => open--);
    let buffer = "";
    conn.on("data", (chunk) => {
      buffer += chunk.toString();
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const raw = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (raw.trim() === "") continue;
        const cmd = JSON.parse(raw) as { command?: string; args?: Record<string, unknown> };
        if (cmd.command === "configure") {
          const args = cmd.args ?? {};
          const health: Record<string, unknown> = capture
            ? {
                type: "health",
                protocol: VOICE_PROTOCOL,
                version: TEST_SIDECAR_VERSION,
                profile,
                generation: args.generation,
                wakeName: args.wakeName,
                muted: false,
                ok: true,
                capture: true,
                mode: "trained",
                trainedPhrase: args.wakeName,
                modelHash: TEST_WAKE_PIN,
                ears: { state: "listening", code: null, sttModelHash: TEST_STT_PIN },
              }
            : {
                type: "health",
                protocol: VOICE_PROTOCOL,
                version: TEST_SIDECAR_VERSION,
                profile,
                generation: args.generation,
                wakeName: args.wakeName,
                muted: false,
                ok: true,
                capture: false,
                mode: "off",
                trainedPhrase: null,
                modelHash: null,
                ears: { state: "off", code: null, sttModelHash: null },
              };
          conn.write(`${JSON.stringify(health)}\n`);
        } else if (cmd.command === "say") {
          says.push(cmd.args ?? {});
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, () => resolve()));
  return {
    path,
    says,
    open: () => open,
    write: (line: unknown) => {
      if (current === undefined) throw new Error("no sidecar connection");
      current.write(`${JSON.stringify(line)}\n`);
    },
  };
}

/** What a case changes: by default the `voice` profile with capture on, and the
 *  production waits and estimate. */
interface WorldOptions {
  capture?: boolean;
  profile?: "voice" | "reachy";
  playbackMs?: (text: string) => number;
  synthesisAllowanceMs?: number;
  playbackMarginMs?: number;
}

/** A capability whose sidecar is the stand-in on a real socket, on a clock the
 *  case moves. Inbound lines are handled in arrival order. */
function world(path: string, writeLine: (line: unknown) => void, over: WorldOptions = {}) {
  const store = new FakeStore();
  const tools = new Map<string, Parameters<PiLike["registerTool"]>[0]>();
  const logs: string[] = [];
  const submitted: string[] = [];
  /** Who calls a tool now, and what a voice turn does. */
  const running = { origin: { kind: "run" } as TurnOrigin, turn: async () => {} };
  const clock = testClock();
  const capture = over.capture ?? true;
  const state: PolicyState = {
    profile: over.profile ?? "voice",
    wakeName: "jarvis",
    enrolment: {},
    mute: false,
    nowMs: () => 1_000,
    roomSpeechOrigins: ["run"],
  };
  const client = new UnixSocketReachyClient({ socket: path });
  const seen: unknown[] = [];
  let chain: Promise<unknown> = Promise.resolve();
  let wired!: WiredReachy;
  client.onLine((line) => {
    seen.push(line);
    chain = chain.then(() => wired.handleLine(line));
  });
  wired = wireReachyCapability({
    pi: {
      registerTool(tool) {
        tools.set(tool.name, tool);
      },
    },
    commands: client,
    memory: {
      async writePrivate() {
        throw new Error("no memory write is expected under the voice profile");
      },
    },
    store,
    state,
    sidecarVersion: TEST_SIDECAR_VERSION,
    ...(capture ? TEST_CAPTURE_ON : {}),
    monotonicMs: clock.now,
    ...(over.playbackMs === undefined ? {} : { playbackMs: over.playbackMs }),
    ...(over.synthesisAllowanceMs === undefined
      ? {}
      : { synthesisAllowanceMs: over.synthesisAllowanceMs }),
    ...(over.playbackMarginMs === undefined ? {} : { playbackMarginMs: over.playbackMarginMs }),
    readOrigin: () => running.origin,
    admitVoiceTurn: async (origin, text) => {
      submitted.push(text);
      running.origin = origin;
      await running.turn();
      running.origin = { kind: "run" };
      return [];
    },
    log: (m) => logs.push(m),
  });
  const connect = async (): Promise<void> => {
    await client.connect();
    await wired.connected();
    await until(() => wired.link().phase === "ready", "the handshake");
    clock.advance(AFTER_CONNECT_MS + 1);
  };
  /** The sidecar sends `line`; gives bob's decision about it. */
  const deliver = async (line: unknown): Promise<unknown> => {
    const before = seen.length;
    writeLine(line);
    await until(() => seen.length > before, "the playback line");
    return chain;
  };
  const say = async (text: string): Promise<string> => {
    expect(await wired.speak(text)).toMatchObject({ kind: "admitted" });
    const event = [...store.all].reverse().find((e) => e.kind === "reachy.say");
    const id = event?.targetIds?.find((t) => UUID.test(t));
    if (id === undefined) throw new Error("the say carries no playback id");
    return id;
  };
  /** What the tool tells the model. */
  const tool = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const result = await tools.get(name)?.execute("tc", args as never);
    return result?.content[0]?.text ?? "no such tool";
  };
  const transcript = (text: string) =>
    wired.handleLine({ type: "transcript", text, ts: "t", wakeHeard: true });
  return {
    wired,
    store,
    logs,
    submitted,
    running,
    clock,
    state,
    client,
    connect,
    deliver,
    say,
    tool,
    transcript,
    disconnect: () => {
      client.disconnect();
      wired.disconnected();
    },
  };
}

async function setup(over: WorldOptions = {}) {
  const sidecar = await standIn(over.capture ?? true, over.profile ?? "voice");
  const w = world(sidecar.path, sidecar.write, over);
  await w.connect();
  return { sidecar, w };
}

/** The link closes for want of a report: one log line, one alarm, and the
 *  stand-in sees its connection close. */
async function closes(
  { w, sidecar }: Awaited<ReturnType<typeof setup>>,
  ms = 5_000,
): Promise<void> {
  const alarms = () => w.store.all.filter((e) => e.kind === "reachy.link.refused");
  await until(() => alarms().length > 0, "the alarm", ms);
  await until(() => sidecar.open() === 0, "the connection to close at the stand-in");
  expect(w.wired.link().phase).toBe("disconnected");
  expect(w.logs.filter((line) => line === unconfirmed)).toHaveLength(1);
  expect(alarms().map((e) => e.summary)).toEqual([
    "closed the sidecar link: PLAYBACK_UNCONFIRMED; disconnected",
  ]);
}

/** Notes the timers of more than a second that capability.ts starts from here on, the
 *  timers that it clears, and its refresh() calls. */
function longTimers() {
  const real = globalThis.setTimeout;
  // A client of another file that connects again after a while sets timers in this
  // process too.
  const own = () => new Error().stack?.includes("/reachy/capability.ts") === true;
  const started: { ms: number; timer: ReturnType<typeof setTimeout> }[] = [];
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => {
    const timer = real(run, ms);
    // The helpers of this file ask again every few milliseconds.
    if (ms > 1_000 && own()) started.push({ ms, timer });
    return timer;
  }) as typeof setTimeout);
  const cleared: unknown[] = [];
  const clear = globalThis.clearTimeout;
  const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((timer?: Timer) => {
    if (own()) cleared.push(timer);
    clear(timer);
  }) as typeof clearTimeout);
  const refreshed: unknown[] = [];
  const timers = Object.getPrototypeOf(real(() => {}, 0)) as { refresh: () => unknown };
  const refresh = timers.refresh;
  timers.refresh = function (this: unknown) {
    if (own()) refreshed.push(this);
    return refresh.call(this);
  };
  const restore = () => {
    spy.mockRestore();
    clearSpy.mockRestore();
    timers.refresh = refresh;
  };
  return { started, cleared, refreshed, restore };
}

const droppedByPlayback = "reachy: dropped a transcript (echo guard: playback); not admitted";
const pendingRefusal = "PLAYBACK_PENDING: a say is waiting for its playback";
const unconfirmed = "reachy: playback not confirmed (PLAYBACK_UNCONFIRMED); disconnected";
const refusedPlayback = {
  kind: "refused",
  action: "playback",
  reason: "playback not confirmed: PLAYBACK_UNCONFIRMED",
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("bob#356 V2b — the playback line moves the guard's end", () => {
  it("sends the say first, then started, then a terminal", async () => {
    const { w, sidecar } = await setup({ playbackMs: () => 100 });
    const id = await w.say("the meeting is at noon");
    await until(() => sidecar.says.length === 1, "the say at the sidecar");
    expect(sidecar.says.map((s) => s.playbackId)).toEqual([id]);
    w.clock.advance(40);
    await w.deliver({ type: "playback", playbackId: id, phase: "started" });
    w.clock.advance(360); // 400
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    w.clock.advance(499); // 899: the terminal plus the tail (500) is not over
    expect(await w.transcript("jarvis, what is on the calendar")).toEqual({ kind: "none" });
    expect(w.logs).toContain(droppedByPlayback);
    w.clock.advance(1); // 900
    expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
      kind: "admitted",
    });
  });

  it("the tail comes on top of the estimate too", async () => {
    const { w } = await setup({ playbackMs: () => 1_000 });
    const id = await w.say("the meeting is at noon");
    await w.deliver({ type: "playback", playbackId: id, phase: "started" });
    w.clock.advance(100);
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    w.clock.advance(1_399); // 1,499: the estimate (1,000) plus the tail (500) is not over
    expect(await w.transcript("jarvis, what is on the calendar")).toEqual({ kind: "none" });
    w.clock.advance(1); // 1,500
    expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
      kind: "admitted",
    });
  });

  it("a started 3 s after the send moves the end to that point plus the estimate", async () => {
    const { w } = await setup({ playbackMs: () => 2_000 });
    const id = await w.say("the meeting is at noon");
    w.clock.advance(3_000);
    await w.deliver({ type: "playback", playbackId: id, phase: "started" });
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    w.clock.advance(2_499); // 5,499: the started point, the estimate and the tail are not over
    expect(await w.transcript("jarvis, what is on the calendar")).toEqual({ kind: "none" });
    w.clock.advance(1); // 5,500
    expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
      kind: "admitted",
    });
  });

  it("longer than the estimate: transcripts drop until the terminal and its tail", async () => {
    const { w } = await setup({ playbackMs: () => 1_000 });
    const id = await w.say("the meeting is at noon");
    const ask = () => w.transcript("jarvis, what is on the calendar");
    w.clock.advance(4_000); // the estimate is over, and nothing has started
    expect(await ask()).toEqual({ kind: "none" });
    expect(w.logs.at(-1)).toBe(droppedByPlayback);
    await w.deliver({ type: "playback", playbackId: id, phase: "started" });
    w.clock.advance(4_000); // the started point plus the estimate is over, and no terminal has come
    expect(await ask()).toEqual({ kind: "none" });
    expect(w.logs.at(-1)).toBe(droppedByPlayback);
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    w.clock.advance(499);
    expect(await ask()).toEqual({ kind: "none" });
    w.clock.advance(1);
    expect(await ask()).toMatchObject({ kind: "admitted" });
  });

  it.each(["ended", "failed", "cancelled"])(
    "a %s before started is not a confirmation: the link is refused",
    async (phase) => {
      const both = await setup({ playbackMs: () => 10_000 });
      const playbackId = await both.w.say("the meeting is at noon");
      expect(await both.w.deliver({ type: "playback", playbackId, phase })).toEqual(
        refusedPlayback,
      );
      await closes(both);
    },
  );

  it("by default a say waits 10 s plus 5 s for its started, then the estimate plus 5 s, and holds no process open", async () => {
    expect(SYNTHESIS_ALLOWANCE_MS).toBe(10_000);
    expect(PLAYBACK_MARGIN_MS).toBe(5_000);
    const { w } = await setup();
    const timers = longTimers();
    try {
      const id = await w.say("x".repeat(500));
      expect(timers.started.map(({ ms }) => ms)).toEqual([15_000]);
      expect(timers.started[0]?.timer.hasRef()).toBe(false);
      await w.deliver({ type: "playback", playbackId: id, phase: "started" });
      // 600 ms and 60 ms for each character, plus the margin.
      expect(timers.started.map(({ ms }) => ms)).toEqual([15_000, 35_600]);
      expect(timers.started[1]?.timer.hasRef()).toBe(false);
    } finally {
      timers.restore();
    }
  });

  it("a started at its deadline and a terminal at its own are in time", async () => {
    const { w } = await setup({ playbackMs: () => 2_000 });
    const id = await w.say("the meeting is at noon");
    for (const [ms, phase] of [
      [15_000, "started"],
      [7_000, "ended"],
    ] as const) {
      w.clock.advance(ms);
      expect(await w.deliver({ type: "playback", playbackId: id, phase })).toEqual({
        kind: "none",
      });
    }
    expect(w.wired.link().phase).toBe("ready");
  });

  it.each([
    ["first started", []],
    ["ended", ["started"]],
    ["failed", ["started"]],
    ["cancelled", ["started"]],
    ["second started", ["started"]],
  ])("a late %s closes the link once, before the timer runs", async (name, earlier) => {
    const both = await setup({ playbackMs: () => 2_000 });
    const { w } = both;
    const playbackId = await w.say("the meeting is at noon");
    for (const phase of earlier) {
      w.clock.advance(10_000);
      await w.deliver({ type: "playback", playbackId, phase });
    }
    w.clock.advance(earlier.length === 0 ? 15_001 : 7_001);
    const phase = name.split(" ").at(-1);
    expect(await w.deliver({ type: "playback", playbackId, phase })).toEqual(refusedPlayback);
    await closes(both);
  });

  it.each(["no terminal comes", "the terminal is late"])(
    "malformed reports do not extend the wait: %s, and the link closes",
    async (how) => {
      const both = await setup({ playbackMs: () => 1_000, playbackMarginMs: 500 });
      const { w } = both;
      const playbackId = await w.say("the meeting is at noon");
      await w.deliver({ type: "playback", playbackId, phase: "started" });
      w.clock.advance(1_000);
      const timers = longTimers();
      try {
        for (const wrong of [
          { playbackId, phase: "started" },
          { playbackId: "play_44444444-4444-4444-8444-444444444444", phase: "started" },
          { playbackId, phase: "begun" },
        ]) {
          expect(await w.deliver({ type: "playback", ...wrong })).toMatchObject({
            kind: "malformed",
          });
        }
      } finally {
        timers.restore();
      }
      expect(timers.started).toEqual([]);
      expect(timers.refreshed).toEqual([]);
      expect(timers.cleared).toEqual([]);
      if (how === "the terminal is late") {
        w.clock.advance(501); // 1,501 after the first started
        await w.deliver({ type: "playback", playbackId, phase: "ended" });
      }
      await closes(both, 2_500);
    },
  );

  it("lines that are malformed do not extend the wait for started", async () => {
    const both = await setup({ playbackMs: () => 2_000 });
    const { w } = both;
    const timers = longTimers();
    let started: object;
    try {
      const playbackId = await w.say("the meeting is at noon");
      started = { type: "playback", playbackId, phase: "started" };
      w.clock.advance(14_999);
      for (const wrong of [
        { ...started, playbackId: "play_44444444-4444-4444-8444-444444444444" },
        { ...started, phase: "begun" },
        JSON.stringify(started),
      ]) {
        expect(await w.deliver(wrong)).toMatchObject({ kind: "malformed" });
      }
      // The one timer of the wait runs on as it was set.
      expect(timers.started.map(({ ms }) => ms)).toEqual([15_000]);
      expect(timers.cleared).not.toContain(timers.started[0]?.timer);
      expect(timers.refreshed).toEqual([]);
    } finally {
      timers.restore();
    }
    w.clock.advance(2);
    expect(await w.deliver(started)).toEqual(refusedPlayback);
    await closes(both);
  });

  it("no started in time closes the link: open after the allowance alone, closed after the margin too", async () => {
    const both = await setup({
      playbackMs: () => 60_000,
      synthesisAllowanceMs: 500,
      playbackMarginMs: 500,
    });
    await both.w.say("the meeting is at noon");
    await sleep(750);
    expect(both.w.wired.link().phase).toBe("ready");
    await closes(both, 1_500);
  }, 5_000);

  it("no terminal in time closes the link: open after the estimate alone, closed after the margin too", async () => {
    const both = await setup({ playbackMs: () => 500, playbackMarginMs: 500 });
    const playbackId = await both.w.say("the meeting is at noon");
    await both.w.deliver({ type: "playback", playbackId, phase: "started" });
    await sleep(750);
    expect(both.w.wired.link().phase).toBe("ready");
    await closes(both, 1_500);
  }, 5_000);

  it.each(["before", "after"])(
    "a device mute flip %s started: the line stays guarded to its end, then for the say-match window",
    async (when) => {
      const { w } = await setup({ playbackMs: () => 2_000 });
      const flip = async () => {
        for (const muted of [true, false]) {
          await w.wired.handleLine({ ...(w.wired.link().health as object), muted });
          expect(w.wired.link()).toMatchObject({ phase: "ready", effectiveMuted: muted });
        }
      };
      const id = await w.say("the meeting is at noon");
      if (when === "before") await flip();
      await w.deliver({ type: "playback", playbackId: id, phase: "started" });
      if (when === "after") await flip();
      w.clock.advance(100);
      await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
      w.clock.advance(2_399); // 2,499: the estimate (2,000) plus the tail (500) is not over
      expect(await w.transcript("jarvis, what is on the calendar")).toEqual({ kind: "none" });
      expect(w.logs.at(-1)).toBe(droppedByPlayback);
      w.clock.advance(1 + ECHO_WINDOW_MS);
      expect(await w.transcript("jarvis, the meeting is at noon")).toEqual({ kind: "none" });
      w.clock.advance(1);
      expect(await w.transcript("jarvis, the meeting is at noon")).toMatchObject({
        kind: "admitted",
      });
    },
  );

  it.each(["failed", "cancelled"])(
    "a %s after started ends the line as ended does",
    async (phase) => {
      const { w } = await setup({ playbackMs: () => 100 });
      const id = await w.say("the meeting is at noon");
      await w.deliver({ type: "playback", playbackId: id, phase: "started" });
      w.clock.advance(400);
      expect(await w.deliver({ type: "playback", playbackId: id, phase })).toEqual({
        kind: "none",
      });
      w.clock.advance(499);
      expect(await w.transcript("jarvis, what is on the calendar")).toEqual({ kind: "none" });
      w.clock.advance(1);
      expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
        kind: "admitted",
      });
      expect(await w.wired.speak("the next line")).toMatchObject({ kind: "admitted" });
    },
  );
});

describe("bob#356 V2b — a report moves the end of its own line alone", () => {
  it("the other line's say-match window ends when it did", () => {
    const guard = new EchoGuard(10, () => 100);
    guard.record("the first line", 0, "play_1");
    guard.record("something else entirely", 0, "play_2");
    guard.playsUntil("play_1", 1_000, 5);
    expect(guard.matchesRecentSay("the first line", 1_015)).toBe(true);
    expect(guard.matchesRecentSay("the first line", 1_016)).toBe(false);
    expect(guard.matchesRecentSay("something else entirely", 110)).toBe(true);
    expect(guard.matchesRecentSay("something else entirely", 111)).toBe(false);
  });
});

describe("bob#356 V2b — a timer that is no longer needed is stopped", () => {
  const short = { playbackMs: () => 60_000, synthesisAllowanceMs: 40, playbackMarginMs: 10 };
  const quiet = async (w: Awaited<ReturnType<typeof setup>>["w"]) => {
    await sleep(150); // past the short wait that was stopped
    expect(w.logs).not.toContain(unconfirmed);
    expect(w.store.all.some((e) => e.kind === "reachy.link.refused")).toBe(false);
  };

  it("started stops the wait for started", async () => {
    const { w } = await setup(short);
    const id = await w.say("the meeting is at noon");
    await w.deliver({ type: "playback", playbackId: id, phase: "started" });
    await quiet(w);
    expect(w.wired.link().phase).toBe("ready");
  });

  it("a terminal stops the wait for the terminal", async () => {
    const { w } = await setup({ playbackMs: () => 40, playbackMarginMs: 10 });
    const id = await w.say("the meeting is at noon");
    await w.deliver({ type: "playback", playbackId: id, phase: "started" });
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    await quiet(w);
    expect(w.wired.link().phase).toBe("ready");
  });

  it("a say whose send fails leaves no timer and no pending say", async () => {
    const { w } = await setup(short);
    const send = spyOn(w.client, "send").mockRejectedValue(new Error("the socket is gone"));
    expect(await w.wired.speak("a line that stays here")).toMatchObject({ kind: "refused" });
    send.mockRestore();
    await quiet(w);
    expect(await w.wired.speak("the next line")).toMatchObject({ kind: "admitted" });
  });

  it("a disconnect takes the pending say and its timer along", async () => {
    const { w } = await setup(short);
    await w.say("the meeting is at noon");
    w.disconnect();
    await quiet(w);
    await w.connect();
    expect(await w.wired.speak("on the new connection")).toMatchObject({ kind: "admitted" });
  });
});

describe("bob#356 V2b — the end of a connection clears its health, transcript, held line, pending say and voice assertions", () => {
  const forgotten = { deviceMuted: undefined, health: null, ears: null, effectiveMuted: true };
  const ways: Array<[string, string, (w: Awaited<ReturnType<typeof setup>>["w"]) => unknown]> = [
    ["a disconnect", "disconnected", (w) => w.wired.disconnected()],
    [
      "a refused health line",
      "disconnected",
      async (w) => {
        const health = { ...(w.wired.link().health as object), version: "another" };
        const field = "version";
        expect(await w.wired.handleLine(health)).toEqual({
          kind: "refused",
          action: "handshake",
          reason: `handshake failed: ${field}`,
        });
        expect(w.logs).toContain(`reachy: sidecar handshake refused (${field}); disconnected`);
        expect(w.store.all.at(-1)?.summary).toBe(
          `refused the sidecar link: ${field} did not match the ${VOICE_PROTOCOL} handshake; disconnected`,
        );
      },
    ],
    [
      "a new connection without a disconnect",
      "configuring",
      (w) => {
        spyOn(w.client, "send").mockReturnValue(new Promise(() => {}));
        void w.wired.connected();
      },
    ],
  ];
  it.each(ways)("%s: what it said, and the wait for the line", async (_name, phase, end) => {
    const { w } = await setup({ synthesisAllowanceMs: 40, playbackMarginMs: 10 });
    await w.transcript("the calendar is full"); // not addressed: no turn
    expect(w.wired.lastTranscript()).not.toBeNull();
    await w.say("the meeting is at noon");
    await end(w);
    expect(w.wired.link()).toMatchObject({ phase, ...forgotten });
    expect(w.wired.lastTranscript()).toBeNull();
    await sleep(150); // past the wait for started
    expect(w.logs).not.toContain(unconfirmed);
  });

  it("a line that came before the configure command was written", async () => {
    const { w } = await setup();
    const send = spyOn(w.client, "send").mockReturnValue(new Promise(() => {}));
    void w.wired.connected();
    expect(await w.transcript("a line too early")).toEqual({ kind: "none" }); // held
    w.wired.disconnected();
    void w.wired.connected();
    expect(await w.transcript("the first line of this connection")).toEqual({ kind: "none" });
    expect(w.wired.link().phase).toBe("configuring");
    send.mockRestore();
  });

  it("the question that a running voice turn answers: its line is not spoken on the next one", async () => {
    const { w, sidecar } = await setup();
    const spoken: string[] = [];
    w.running.turn = async () => {
      spoken.push((await w.wired.speak("one")).kind);
      w.disconnect();
      await w.connect();
      spoken.push((await w.wired.speak("two")).kind);
    };
    await w.transcript("jarvis, what is on the calendar");
    expect(spoken).toEqual(["admitted", "refused"]);
    expect(sidecar.says.map(({ text }) => text)).toEqual(["one"]);
  });
});

describe("bob#356 V2b — one line at a time on a capture-on link", () => {
  it("refuses a second say with PLAYBACK_PENDING, and allows it after the terminal", async () => {
    const { w, sidecar } = await setup({ playbackMs: () => 10_000 });
    const id = await w.say("the first line");
    const second = await w.wired.speak("the second line");
    expect(second).toMatchObject({ kind: "refused", action: "say" });
    expect(second.kind === "refused" ? second.reason : "").toContain(pendingRefusal);
    // Refused before a second say is on record.
    expect(w.store.all.map((e) => e.kind)).toEqual(["reachy.say", "reachy.refused"]);
    await until(() => sidecar.says.length === 1, "the first say at the sidecar");
    await w.deliver({ type: "playback", playbackId: id, phase: "started" });
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    expect(await w.wired.speak("the second line")).toMatchObject({ kind: "admitted" });
    await until(() => sidecar.says.length === 2, "the second say at the sidecar");
  });

  it("two says at the same moment: one goes out and the other is refused", async () => {
    const { w, sidecar } = await setup({ playbackMs: () => 10_000 });
    const [a, b] = await Promise.all([w.wired.speak("one line"), w.wired.speak("another line")]);
    const kinds = [a.kind, b.kind].sort();
    expect(kinds).toEqual(["admitted", "refused"]);
    expect([a, b].find((r) => r.kind === "refused")).toMatchObject({ reason: pendingRefusal });
    await until(() => sidecar.says.length === 1, "the one say at the sidecar");
  });

  it("a body action goes out while a say is pending, and its failed send leaves the say pending", async () => {
    const { w } = await setup({ profile: "reachy", playbackMs: () => 10_000 });
    const look = () => {
      w.state.lastAcknowledgeAtMs = -Infinity; // one body action in a minute; not the rule here
      return w.tool("reachy_look", { yaw: 10, pitch: 0 });
    };
    const [said, looked] = await Promise.all([w.wired.speak("one line"), look()]);
    expect(said).toMatchObject({ kind: "admitted" });
    expect(looked).not.toContain("refused");
    expect(await look()).not.toContain("refused");
    const send = spyOn(w.client, "send").mockRejectedValue(new Error("the socket is gone"));
    expect(await look()).toBe("refused: sidecar send failed");
    send.mockRestore();
    expect(await w.wired.speak("another line")).toMatchObject({ reason: pendingRefusal });
    const ask = { action: "ask", args: { text: "shall I?" }, confidence: 1, inputs: [] };
    expect(await w.deliver({ type: "proposal", ...ask })).toEqual({
      kind: "refused",
      action: "ask",
      reason: pendingRefusal,
    });
  });

  it("an id that is not pending, and a second started in time, are malformed and move nothing", async () => {
    const { w } = await setup({ playbackMs: () => 1_000 });
    const another = async (phase: string) => {
      const playbackId = "play_44444444-4444-4444-8444-444444444444";
      expect(await w.deliver({ type: "playback", playbackId, phase })).toEqual({
        kind: "malformed",
        reason: "a playback line for an id that is not pending",
      });
      expect(w.wired.link().phase).toBe("ready");
    };
    await another("started"); // while no line is pending
    const id = await w.say("the meeting is at noon");
    await another("ended"); // before this line's started
    await w.deliver({ type: "playback", playbackId: id, phase: "started" });
    w.clock.advance(500);
    await another("ended"); // and after it
    await w.deliver({ type: "playback", playbackId: id, phase: "started" });
    expect(w.logs).toContain("reachy: dropped malformed input: a second started for a pending say");
    // Lines that fail the schema: an id of another form, a fifth phase, a field too many or
    // too few, and a JSON string that holds the right line.
    for (const wrong of [
      { playbackId: "play_1", phase: "ended" },
      { playbackId: id, phase: "begun" },
      { playbackId: id, phase: "ended", extra: true },
      { playbackId: id },
      { phase: "ended" },
    ]) {
      expect(await w.deliver({ type: "playback", ...wrong })).toMatchObject({ kind: "malformed" });
    }
    const quoted = JSON.stringify({ type: "playback", playbackId: id, phase: "ended" });
    expect(await w.deliver(quoted)).toEqual({ kind: "malformed", reason: "not a JSON object" });
    expect(w.wired.link().phase).toBe("ready");
    // The line is still pending, and its end is where the first started put it.
    expect(await w.wired.speak("another line")).toMatchObject({ reason: pendingRefusal });
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    w.clock.advance(999); // 1,499 after the started
    expect(await w.transcript("jarvis, what is on the calendar")).toEqual({ kind: "none" });
    w.clock.advance(1);
    expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
      kind: "admitted",
    });
  });

  it("bob's mute does not swallow the started and the ended of a line in flight", async () => {
    const { w } = await setup({ playbackMs: () => 1_000 });
    const id = await w.say("a long line");
    w.state.mute = true;
    for (const phase of ["started", "ended"]) {
      expect(await w.transcript("jarvis, what is on the calendar")).toEqual({ kind: "drop" });
      expect(await w.deliver({ type: "playback", playbackId: id, phase })).toEqual({
        kind: "none",
      });
    }
    w.state.mute = false;
    expect(w.wired.link().phase).toBe("ready");
    expect(await w.wired.speak("after the line")).toMatchObject({ kind: "admitted" });
  });

  it("the sidecar's mute does not swallow the started and the ended of a line in flight", async () => {
    const { w } = await setup({ playbackMs: () => 1_000 });
    const id = await w.say("a long line");
    const muted = (on: boolean) =>
      w.wired.handleLine({ ...(w.wired.link().health as object), muted: on });
    await muted(true);
    expect(w.wired.link().effectiveMuted).toBe(true);
    for (const phase of ["started", "ended"]) {
      expect(await w.deliver({ type: "playback", playbackId: id, phase })).toEqual({
        kind: "none",
      });
    }
    await muted(false);
    expect(w.wired.link().phase).toBe("ready");
    expect(await w.wired.speak("after the line")).toMatchObject({ kind: "admitted" });
  });
});

describe("bob#356 V2b — a capture-off link keeps none of it", () => {
  it("two says at once both go out, no timer closes the link, a stray line changes nothing", async () => {
    const { w, sidecar } = await setup({
      capture: false,
      playbackMs: () => 60_000,
      synthesisAllowanceMs: 20,
      playbackMarginMs: 20,
    });
    const [a, b] = await Promise.all([w.wired.speak("one line"), w.wired.speak("another line")]);
    expect(a.kind).toBe("admitted");
    expect(b.kind).toBe("admitted");
    expect(await w.wired.speak("a third line")).toMatchObject({ kind: "admitted" });
    await until(() => sidecar.says.length === 3, "the three says at the sidecar");
    await sleep(150); // past the allowance and the margin
    expect(w.wired.link().phase).toBe("ready");
    const stray = { type: "playback", playbackId: "play_55555555-5555-4555-8555-555555555555" };
    expect(await w.deliver({ ...stray, phase: "started" })).toEqual({ kind: "drop" });
    expect(w.logs).toContain("reachy: dropped a playback line (capture is off); no change");
    expect(w.store.all.every((e) => e.kind === "reachy.say")).toBe(true);
    expect(w.wired.link().phase).toBe("ready");
  }, 5_000);

  it("Hey Jarvis. alone is still addressed under the reachy profile", async () => {
    const { w } = await setup({ capture: false, profile: "reachy" });
    expect(await w.transcript("Hey Jarvis.")).toMatchObject({
      kind: "ephemeral",
      acknowledged: true,
    });
  });
});
