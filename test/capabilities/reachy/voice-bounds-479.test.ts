// bob#479 — the voice admission bounds, the monotonic echo clock, fixed codes
// on the voice error paths, and `lastTranscript` clearing at settlement.
//
// The capability runs on a recorder channel. Where a case needs the queue and
// the voice session's start, it goes through the REAL turn admission
// (createTurnAdmission) with fake sessions. Bound cases drive the capability's
// monotonic clock seam; the echo clock cases keep the production clocks
// (the default monotonic clock, `state.nowMs` on Date.now).
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
  handleLineDetached,
  type MemoryWriter,
  type OrgEventStore,
  orgEventRecordId,
  type PiLike,
  wireReachyCapability,
} from "../../../src/capabilities/reachy/capability.js";
import {
  ECHO_WINDOW_MS,
  estimatedPlaybackMs,
  PLAYBACK_TAIL_MS,
} from "../../../src/capabilities/reachy/echo.js";
import type { OrgEvent, PolicyState } from "../../../src/capabilities/reachy/policy.js";
import { boundOrigin } from "../../../src/shell/turn-admission.js";
import type { TurnOrigin } from "../../../src/shell/turn-origin.js";
import { createBoundAdmission as createTurnAdmission } from "../../shell/bound-admission.js";
import {
  captureOnHealth,
  must,
  readyVoiceLink,
  TEST_CAPTURE_ON,
  TEST_SIDECAR_VERSION,
  testClock,
} from "./handshake.js";

/** The moved sources of the default clock; each case puts its own back. */
const movedClocks: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const moved of movedClocks.splice(0)) moved.mockRestore();
});

class NoPi implements PiLike {
  registerTool(): void {}
}
class NoMemory implements MemoryWriter {
  async writePrivate(): Promise<{ id: string }> {
    throw new Error("no memory write is expected under the voice profile");
  }
}
/** An OrgEvent store whose writes can be HELD (a slow audit) or fail. */
class HeldStore implements OrgEventStore {
  readonly all: OrgEvent[] = [];
  private readonly byId = new Map<string, OrgEvent>();
  private readonly waiters: Array<() => void> = [];
  held = false;
  failWith: string | undefined;
  waiting = 0;
  async write(event: OrgEvent): Promise<{ id: string }> {
    if (this.held) {
      this.waiting += 1;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      this.waiting -= 1;
    }
    if (this.failWith !== undefined) throw new Error(this.failWith);
    const id = orgEventRecordId(event);
    this.byId.set(id, event);
    this.all.push(event);
    return { id };
  }
  async getById(id: string): Promise<OrgEvent | null> {
    return this.byId.get(id) ?? null;
  }
  release(): void {
    this.held = false;
    for (const resolve of this.waiters.splice(0)) resolve();
  }
}

async function waitFor(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const ADMITTED = { kind: "admitted", action: "voice" };
const line = (text: string, ts = "2026-01-01T00:00:00.000Z") => ({
  type: "transcript",
  text,
  ts,
  wakeHeard: true,
});

type AdmitVoice = (
  origin: TurnOrigin,
  text: string,
  preflight?: { beforeStart?: () => string | null },
) => Promise<unknown[]>;

/** A voice-profile capability on a recorder channel, its voice turns admitted
 *  through the real turn admission. */
function world(
  o: {
    clock?: () => number;
    store?: HeldStore;
    readOrigin?: () => TurnOrigin | undefined;
    roomSpeechOrigins?: string[];
    residentPrompt?: () => Promise<void>;
    voicePrompt?: (text: string) => Promise<void>;
    admitVoiceTurn?: AdmitVoice;
    sendFailsWith?: string;
  } = {},
) {
  const store = o.store ?? new HeldStore();
  const logs: string[] = [];
  const voicePrompts: string[] = [];
  const sent: string[] = [];
  let submissions = 0;
  let wall = Date.now();
  // bob#356 V2b: how far `ready` has moved the clock past the guard's wait after
  // a connection. A case with a clock of its own gets it on top of that one; the
  // others keep the capability's default clock, whose source is moved instead.
  const clock = testClock();
  if (o.clock === undefined) {
    const real = performance.now.bind(performance);
    movedClocks.push(spyOn(performance, "now").mockImplementation(() => real() + clock.now()));
  }
  const admission = createTurnAdmission({
    log: () => {},
    voiceSession: async () => ({
      subscribe: () => () => {},
      dispose() {},
      async prompt(text: string) {
        voicePrompts.push(text);
        await o.voicePrompt?.(text);
      },
    }),
  });
  admission.bind({
    subscribe: () => () => {},
    dispose() {},
    async prompt() {
      await o.residentPrompt?.();
    },
  });
  const state: PolicyState = {
    profile: "voice",
    wakeName: "jarvis",
    enrolment: {},
    mute: false,
    nowMs: o.clock === undefined ? () => Date.now() : () => wall,
    roomSpeechOrigins: o.roomSpeechOrigins ?? [],
  };
  const admit: AdmitVoice = o.admitVoiceTurn ?? admission.admitTurn;
  let playbackId: unknown;
  const wired = wireReachyCapability({
    pi: new NoPi(),
    commands: {
      async send(command, args) {
        if (command === "say" && o.sendFailsWith !== undefined) throw new Error(o.sendFailsWith);
        if (command === "say") playbackId = args.playbackId;
        sent.push(command);
        return null;
      },
    },
    memory: new NoMemory(),
    store,
    state,
    sidecarVersion: TEST_SIDECAR_VERSION,
    ...TEST_CAPTURE_ON,
    readOrigin: o.readOrigin ?? (() => boundOrigin({ admission })),
    admitVoiceTurn: (origin, text, preflight) => {
      submissions += 1;
      return admit(origin, text, preflight);
    },
    ...(o.clock !== undefined ? { monotonicMs: () => must(o.clock, "clock")() + clock.now() } : {}),
    log: (m) => logs.push(m),
  });
  return {
    wired,
    state,
    store,
    admission,
    logs,
    voicePrompts,
    sent,
    submissions: () => submissions,
    /** Move the wall clock (the audit timestamp clock) only. */
    jumpWall: (ms: number) => {
      wall += ms;
    },
    /** Move the monotonic clock only. */
    advance: clock.advance,
    /** The sidecar's report for the last line. */
    report: (phase: string) => wired.handleLine({ type: "playback", playbackId, phase }),
    ready: () => readyVoiceLink(wired, state, clock),
    captureOnHealth: () => captureOnHealth(wired, state),
  };
}

const rateLimited = "reachy: dropped an addressed transcript (VOICE_RATE_LIMITED); not admitted";
const capacityFull = "reachy: dropped an addressed transcript (VOICE_CAPACITY_FULL); not admitted";

describe("bob#479 — voice admission bounds, reserved before any await", () => {
  it("two transcripts during a slow audit admit one", async () => {
    // A resident channel turn is inside its say's audit, which the store holds.
    // Two addressed transcripts arrive in the same tick: the first reserves
    // and is queued behind that turn; the second is dropped on arrival.
    const store = new HeldStore();
    const w = world({
      clock: () => 0,
      store,
      roomSpeechOrigins: ["discord:100"],
      residentPrompt: async () => {
        await w.wired.speak("the meeting starts in five minutes");
      },
    });
    await w.ready();
    store.held = true;
    const resident = w.admission.admitTurn({ kind: "discord", channelId: "100" }, "remind");
    await waitFor(() => store.waiting === 1, "the say's audit to be in flight");
    const first = w.wired.handleLine(line("jarvis, what time is it"));
    const second = w.wired.handleLine(line("jarvis, turn it up"));
    expect(w.submissions()).toBe(1);
    expect(await second).toEqual({ kind: "drop" });
    expect(w.logs).toContain(rateLimited);
    store.release();
    await resident;
    expect(await first).toEqual(ADMITTED);
    expect(w.voicePrompts).toEqual(["what time is it"]);
    expect(w.submissions()).toBe(1);
  }, 10_000);

  it("one admission per minute: settlement does not refund the slot, and neither a reconnect nor a wall-clock jump replenishes it", async () => {
    let mono = 0;
    const w = world({ clock: () => mono });
    await w.ready();
    expect(await w.wired.handleLine(line("jarvis, first"))).toEqual(ADMITTED);
    mono += 10_000;
    expect(await w.wired.handleLine(line("jarvis, second"))).toEqual({ kind: "drop" });
    expect(w.wired.lastTranscript()).toBeNull();
    expect(w.store.all).toEqual([]);
    w.wired.disconnected();
    await w.ready();
    w.jumpWall(86_400_000);
    expect(await w.wired.handleLine(line("jarvis, third"))).toEqual({ kind: "drop" });
    mono += 19_400; // past the minute since the first reservation
    expect(await w.wired.handleLine(line("jarvis, fourth"))).toEqual(ADMITTED);
    expect(w.voicePrompts).toEqual(["first", "fourth"]);
    expect(w.logs.filter((m) => m === rateLimited)).toHaveLength(2);
  }, 10_000);

  it("one active and one pending: a third is dropped, a reconnect frees nothing, and capacity comes back on settlement", async () => {
    let mono = 0;
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const w = world({
      clock: () => mono,
      voicePrompt: async (text) => {
        if (text === "first") await firstHeld;
      },
    });
    await w.ready();
    const first = w.wired.handleLine(line("jarvis, first"));
    await waitFor(() => w.voicePrompts.length === 1, "the first voice turn to start");
    mono += 60_000;
    const second = w.wired.handleLine(line("jarvis, second")); // pending behind the first
    expect(w.submissions()).toBe(2);
    w.wired.disconnected();
    await w.ready();
    mono += 60_000;
    expect(await w.wired.handleLine(line("jarvis, third"))).toEqual({ kind: "drop" });
    expect(w.logs).toContain(capacityFull);
    expect(w.submissions()).toBe(2);
    expect(w.store.all).toEqual([]);
    releaseFirst();
    expect(await first).toEqual(ADMITTED);
    // The second waited 60 s, past the pending TTL: it never starts.
    expect(await second).toEqual({
      kind: "refused",
      action: "voice",
      reason: "VOICE_PENDING_EXPIRED",
    });
    expect(w.voicePrompts).toEqual(["first"]);
    expect(await w.wired.handleLine(line("jarvis, fourth"))).toEqual(ADMITTED);
    expect(w.voicePrompts).toEqual(["first", "fourth"]);
    expect(w.store.all.map((e) => e.summary)).toEqual(["refused voice: VOICE_PENDING_EXPIRED"]);
  }, 10_000);

  it("one pending and none active: a second transcript is dropped", async () => {
    let mono = 0;
    let releaseResident!: () => void;
    const residentHeld = new Promise<void>((resolve) => {
      releaseResident = resolve;
    });
    const w = world({ clock: () => mono, residentPrompt: () => residentHeld });
    await w.ready();
    const holding = w.admission.admitTurn({ kind: "discord", channelId: "100" }, "hold");
    const first = w.wired.handleLine(line("jarvis, first")); // pending behind the resident turn
    mono += 60_000;
    const second = w.wired.handleLine(line("jarvis, second"));
    expect(w.submissions()).toBe(1);
    expect(w.logs).toContain(capacityFull);
    expect(await second).toEqual({ kind: "drop" });
    expect(w.store.all).toEqual([]);
    releaseResident();
    await holding;
    await first;
  }, 10_000);

  async function queuedFor(waitedMs: number) {
    let mono = 0;
    let releaseResident!: () => void;
    const residentHeld = new Promise<void>((resolve) => {
      releaseResident = resolve;
    });
    const w = world({ clock: () => mono, residentPrompt: () => residentHeld });
    await w.ready();
    const holding = w.admission.admitTurn({ kind: "discord", channelId: "100" }, "hold");
    const queued = w.wired.handleLine(line("jarvis, are you there"));
    mono += waitedMs;
    releaseResident();
    await holding;
    return { w, result: await queued };
  }

  it("a pending admission expires after 5 s, refused with a fixed code", async () => {
    const { w, result } = await queuedFor(5_001);
    expect(result).toEqual({ kind: "refused", action: "voice", reason: "VOICE_PENDING_EXPIRED" });
    expect(w.voicePrompts).toEqual([]);
    expect(w.store.all.map((e) => e.summary)).toEqual(["refused voice: VOICE_PENDING_EXPIRED"]);
    // The refusal kept its rate slot.
    expect(await w.wired.handleLine(line("jarvis, are you there now"))).toEqual({ kind: "drop" });
    expect(w.logs).toContain(rateLimited);
  }, 10_000);

  it("a pending admission that waited 5 s still starts", async () => {
    const { w, result } = await queuedFor(5_000);
    expect(result).toEqual(ADMITTED);
    expect(w.voicePrompts).toEqual(["are you there"]);
  }, 10_000);

  it("a pending admission that is both expired and muted is dropped, with no refusal audit", async () => {
    let mono = 0;
    let releaseResident!: () => void;
    const residentHeld = new Promise<void>((resolve) => {
      releaseResident = resolve;
    });
    const w = world({ clock: () => mono, residentPrompt: () => residentHeld });
    await w.ready();
    const holding = w.admission.admitTurn({ kind: "discord", channelId: "100" }, "hold");
    const queued = w.wired.handleLine(line("jarvis, are you there"));
    mono += 5_001;
    w.state.mute = true;
    releaseResident();
    await holding;
    expect(await queued).toEqual({ kind: "drop" });
    expect(w.logs).toContain("reachy: voice turn not admitted (VOICE_MUTED)");
    expect(w.store.all.filter((e) => e.kind === "reachy.refused")).toEqual([]);
    expect(w.voicePrompts).toEqual([]);
  }, 10_000);
});

describe("bob#479 — the echo window runs on bob's monotonic clock", () => {
  // The say carries the wake name, so a transcript of it is addressed: once its
  // playback is over, only say-match stands between it and a voice turn.
  const SAID = "jarvis here, the meeting starts in five minutes";
  const sayMatch = "reachy: dropped a transcript (echo guard: say-match); not admitted";
  async function spoke() {
    const w = world({ readOrigin: () => ({ kind: "run" }), roomSpeechOrigins: ["run"] });
    await w.ready();
    expect(await w.wired.speak(SAID)).toEqual({ kind: "admitted", action: "say" });
    for (const phase of ["started", "ended"]) {
      expect(await w.report(phase)).toEqual({ kind: "none" });
    }
    w.advance(estimatedPlaybackMs(SAID) + PLAYBACK_TAIL_MS + 1);
    return w;
  }

  it("a wall-clock jump does not move the echo window", async () => {
    const w = await spoke();
    const at = Date.now();
    const jump = spyOn(Date, "now").mockImplementation(() => at + 3_600_000);
    try {
      expect(await w.wired.handleLine(line(SAID))).toEqual({ kind: "none" });
    } finally {
      jump.mockRestore();
    }
    expect(w.logs.at(-1)).toBe(sayMatch);
    expect(w.submissions()).toBe(0);
    w.advance(ECHO_WINDOW_MS);
    expect(await w.wired.handleLine(line(SAID))).toEqual(ADMITTED);
  }, 10_000);

  it("a spoofed `ts` does not move the echo window", async () => {
    const w = await spoke();
    for (const ts of ["1970-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"]) {
      expect(await w.wired.handleLine(line(SAID, ts))).toEqual({ kind: "none" });
      expect(w.logs.at(-1)).toBe(sayMatch);
    }
    expect(w.submissions()).toBe(0);
    w.advance(ECHO_WINDOW_MS);
    expect(await w.wired.handleLine(line(SAID, "1970-01-01T00:00:00.000Z"))).toEqual(ADMITTED);
  }, 10_000);
});

describe("bob#479 — voice error paths record fixed codes, never error text", () => {
  const SENTINEL = "sentinel-error-text-4f1c";

  it("a failed voice admission persists and logs VOICE_ADMISSION_FAILED", async () => {
    const w = world({
      clock: () => 0,
      admitVoiceTurn: async () => {
        throw new Error(SENTINEL);
      },
    });
    await w.ready();
    expect(await w.wired.handleLine(line("jarvis, what time is it"))).toEqual({
      kind: "refused",
      action: "voice",
      reason: "VOICE_ADMISSION_FAILED",
    });
    const refused = w.store.all.filter((e) => e.kind === "reachy.refused");
    expect(refused.map((e) => e.summary)).toEqual(["refused voice: VOICE_ADMISSION_FAILED"]);
    expect(w.logs).toContain("reachy: voice turn not admitted (VOICE_ADMISSION_FAILED)");
    expect(JSON.stringify(w.store.all)).not.toContain(SENTINEL);
    expect(w.logs.join("\n")).not.toContain(SENTINEL);
    // The failed admission kept its rate slot.
    expect(await w.wired.handleLine(line("jarvis, what time is it now"))).toEqual({ kind: "drop" });
    expect(w.logs).toContain(rateLimited);
  }, 10_000);

  it("a failed refusal audit logs a fixed code, not the store's error", async () => {
    const store = new HeldStore();
    const w = world({
      clock: () => 0,
      store,
      admitVoiceTurn: async () => {
        throw new Error("the voice session could not start");
      },
    });
    await w.ready();
    store.failWith = SENTINEL;
    expect(await w.wired.handleLine(line("jarvis, what time is it"))).toEqual({
      kind: "refused",
      action: "voice",
      reason: "VOICE_ADMISSION_FAILED",
    });
    expect(w.logs.some((m) => m.endsWith("(AUDIT_WRITE_FAILED)"))).toBe(true);
    expect(w.logs.join("\n")).not.toContain(SENTINEL);
  }, 10_000);

  it("a failed say send is refused and logged without the send error", async () => {
    const w = world({
      readOrigin: () => ({ kind: "run" }),
      roomSpeechOrigins: ["run"],
      sendFailsWith: SENTINEL,
    });
    await w.ready();
    expect(await w.wired.speak("hello")).toEqual({
      kind: "refused",
      action: "say",
      reason: "sidecar send failed",
    });
    expect(JSON.stringify(w.store.all)).not.toContain(SENTINEL);
    expect(w.logs.join("\n")).not.toContain(SENTINEL);
  }, 10_000);

  it("a rejected line handler is logged with LINE_HANDLER_FAILED", async () => {
    const logs: string[] = [];
    handleLineDetached(
      {
        handleLine: async () => {
          throw new Error(SENTINEL);
        },
      },
      line("jarvis"),
      (m) => logs.push(m),
    );
    await waitFor(() => logs.length > 0, "the handler's log line");
    expect(logs).toEqual(["reachy: line handler failed (LINE_HANDLER_FAILED)"]);
  }, 10_000);
});

describe("bob#479 — lastTranscript clears when the voice admission settles", () => {
  it("is null after an admitted voice turn settles", async () => {
    const w = world({ clock: () => 0 });
    await w.ready();
    expect(await w.wired.handleLine(line("jarvis, what time is it"))).toEqual(ADMITTED);
    expect(w.wired.lastTranscript()).toBeNull();
  }, 10_000);

  it("is the whole transcript, the name included, while the voice turn runs", async () => {
    let during: string | undefined;
    const w = world({
      clock: () => 0,
      voicePrompt: async () => {
        during = w.wired.lastTranscript()?.text;
      },
    });
    await w.ready();
    expect(await w.wired.handleLine(line("jarvis, what time is it"))).toEqual(ADMITTED);
    expect(during).toBe("jarvis, what time is it");
  }, 10_000);

  it("is null after a refused voice admission settles", async () => {
    const w = world({
      clock: () => 0,
      admitVoiceTurn: async () => {
        throw new Error("the voice turn failed");
      },
    });
    await w.ready();
    expect((await w.wired.handleLine(line("jarvis, what time is it"))).kind).toBe("refused");
    expect(w.wired.lastTranscript()).toBeNull();
  }, 10_000);
});
