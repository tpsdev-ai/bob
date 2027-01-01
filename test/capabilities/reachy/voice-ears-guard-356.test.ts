// bob#356 V2b slice 1b, part 1 — when bob accepts what it heard, and how it
// knows its own words again.
//
// The gate (capture on, a trained and listening ears part, the wait after a new
// connection) is exercised through the real capability; the echo guard's part
// rules through `EchoGuard` itself. `HeardText.contains`, the search behind one
// of them, is compared with a plain search over every substring.
import { describe, expect, it, spyOn } from "bun:test";
import {
  type OrgEventStore,
  orgEventRecordId,
  type PiLike,
  wireReachyCapability,
} from "../../../src/capabilities/reachy/capability.js";
import {
  characters,
  ECHO_CONNECT_LINE_CHARS,
  ECHO_PART_CHARS,
  ECHO_WINDOW_MS,
  EchoGuard,
  editAllowance,
  editDistance,
  editSimilarity,
  estimatedPlaybackMs,
  HeardText,
  normalizeSpeech,
  PLAYBACK_TAIL_MS,
} from "../../../src/capabilities/reachy/echo.js";
import * as policy from "../../../src/capabilities/reachy/policy.js";
import {
  admitAction,
  type OrgEvent,
  type PolicyState,
  type TurnOrigin,
} from "../../../src/capabilities/reachy/policy.js";
import {
  AFTER_CONNECT_MS,
  captureOnHealth,
  TEST_CAPTURE_ON,
  TEST_SIDECAR_VERSION,
  TEST_STT_PIN,
  testClock,
} from "./handshake.js";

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
const noPi: PiLike = { registerTool() {} };

type Health = Record<string, unknown>;

/** A voice-profile capability whose command channel notes the text of each `say`,
 *  capture on and listening by default, on a clock the case moves. */
function world(
  o: {
    capture?: boolean;
    playbackMs?: (text: string) => number;
    echoWindowMs?: number;
    /** Runs inside an admitted voice turn, with that turn's own origin. */
    during?: () => Promise<unknown>;
  } = {},
) {
  const store = new FakeStore();
  const logs: string[] = [];
  const submitted: string[] = [];
  const said: unknown[] = [];
  let memoryCalls = 0;
  const clock = testClock();
  let playbackId: unknown;
  let origin: TurnOrigin = { kind: "run" };
  const state: PolicyState = {
    profile: "voice",
    wakeName: "jarvis",
    enrolment: {},
    mute: false,
    nowMs: () => 1_000,
    roomSpeechOrigins: ["run"],
  };
  const wired = wireReachyCapability({
    pi: noPi,
    commands: {
      async send(command, args) {
        if (command === "say") {
          said.push(args.text);
          playbackId = args.playbackId;
        }
        return null;
      },
    },
    memory: {
      async writePrivate() {
        memoryCalls++;
        throw new Error("no memory write is expected under the voice profile");
      },
    },
    store,
    state,
    sidecarVersion: TEST_SIDECAR_VERSION,
    ...TEST_CAPTURE_ON,
    ...(o.capture === false ? { capture: false } : {}),
    ...(o.playbackMs !== undefined ? { playbackMs: o.playbackMs } : {}),
    ...(o.echoWindowMs !== undefined ? { echoWindowMs: o.echoWindowMs } : {}),
    monotonicMs: clock.now,
    readOrigin: () => origin,
    admitVoiceTurn: async (voice, text) => {
      submitted.push(text);
      origin = voice;
      await o.during?.();
      origin = { kind: "run" };
      return [];
    },
    log: (m) => logs.push(m),
  });
  const transcript = (text: string) =>
    wired.handleLine({ type: "transcript", text, ts: "t", wakeHeard: true });
  const health = (over: Health = {}) => captureOnHealth(wired, state, over);
  /** The sidecar's report for the last line. */
  const report = async (phase: string) =>
    expect(await wired.handleLine({ type: "playback", playbackId, phase })).toEqual({
      kind: "none",
    });
  return {
    wired,
    state,
    store,
    logs,
    submitted,
    said,
    clock,
    transcript,
    /** The gate refuses this transcript: one fixed log line and nothing else. */
    refuses: async (text: string, reason: string) => {
      const [lines, turns, kept] = [logs.length, submitted.length, wired.lastTranscript()];
      const audits = structuredClone(store.all);
      expect(await transcript(text)).toEqual({ kind: "drop" });
      expect(logs.slice(lines)).toEqual([dropLine(reason)]);
      expect(wired.lastTranscript()).toEqual(kept);
      expect(submitted).toHaveLength(turns);
      expect(store.all).toEqual(audits);
      expect(memoryCalls).toBe(0);
    },
    health,
    report,
    speak: (text: string) => wired.speak(text),
    /** Speak a line that plays for as long as estimated; the sidecar reports its start and its
     *  end. Then the tail passes. */
    played: async (text: string) => {
      expect(await wired.speak(text)).toMatchObject({ kind: "admitted" });
      await report("started");
      clock.advance(estimatedPlaybackMs(text));
      await report("ended");
      clock.advance(PLAYBACK_TAIL_MS);
    },
    /** Connect and answer with this health line, then move the clock past the
     *  guard's wait (unless the case drives the clock itself). */
    connect: async (over: Health = {}, wait = true) => {
      await wired.connected();
      const result = await wired.handleLine(health(over));
      if (wait) clock.advance(AFTER_CONNECT_MS + 1);
      return result;
    },
  };
}

const LONG_LINE =
  "The meeting is at noon today in the small room on the second floor. Bring the printed agenda, " +
  "the two signed pages and your badge. The door code is on the badge, and the coffee machine is " +
  "in the corner by the window. Tell the people at the front desk that you are expected, and take " +
  "the stairs on the left rather than the lift. If the room is locked, call the office and someone " +
  "will come up with the key within a few minutes of your call. Lunch is at one and we can walk over to the old garden then.";

const dropLine = (text: string) => `reachy: dropped a transcript (${text}); not admitted`;

describe("bob#356 V2b — the playback interlock counts a long line in full", () => {
  it("an addressed transcript unrelated to a 500-character line, 20 s into its estimate, drops, also when the line ended early", async () => {
    expect(LONG_LINE.length).toBe(500);
    expect(estimatedPlaybackMs(LONG_LINE)).toBe(30_600);
    const w = world();
    await w.connect();
    expect(await w.speak(LONG_LINE)).toMatchObject({ kind: "admitted" });
    await w.report("started");
    await w.report("ended");
    w.clock.advance(20_000);
    expect(await w.transcript("jarvis, what is on the calendar")).toEqual({ kind: "none" });
    expect(w.logs).toContain("reachy: dropped a transcript (echo guard: playback); not admitted");
    expect(w.submitted).toEqual([]);
  });

  it("a transcript like the 500-character line, 2 s after it was sent, drops for the playback; its words match too", async () => {
    const w = world();
    await w.connect();
    expect(await w.speak(LONG_LINE)).toMatchObject({ kind: "admitted" });
    await w.report("started");
    await w.report("ended");
    w.clock.advance(2_000);
    expect(await w.transcript(LONG_LINE)).toEqual({ kind: "none" });
    expect(w.logs).toContain("reachy: dropped a transcript (echo guard: playback); not admitted");
    // `check` names the playback first. The words alone would match as well.
    const guard = new EchoGuard();
    guard.record(LONG_LINE, 0);
    expect(guard.playbackActive(2_000)).toBe(true);
    expect(guard.matchesRecentSay(LONG_LINE, 2_000)).toBe(true);
  });
});

describe("bob#356 V2b — say-match also knows the parts of a long line", () => {
  it("after the playback, the last words of the line with the wake name drop", async () => {
    const w = world();
    await w.connect();
    const line =
      "the room is on the second floor and the door code is on your badge, and the coffee is fresh";
    await w.played(line);
    const lastWords = "jarvis, the door code is on your badge, and the coffee is fresh";
    expect(await w.transcript(lastWords)).toEqual({ kind: "none" });
    expect(w.logs).toContain("reachy: dropped a transcript (echo guard: say-match); not admitted");
    expect(w.submitted).toEqual([]);
  });

  it("after the playback, the end of the line with new speech behind it drops", async () => {
    const w = world();
    await w.connect();
    const line =
      "the room is on the second floor and the door code is on your badge, and the coffee is fresh";
    await w.played(line);
    expect(
      await w.transcript(
        "the door code is on your badge, and the coffee is fresh, what time is it",
      ),
    ).toEqual({ kind: "none" });
    expect(w.logs).toContain("reachy: dropped a transcript (echo guard: say-match); not admitted");
  });

  it("a 24-character window with two edits still drops", async () => {
    const w = world();
    await w.connect();
    const line = "put the printed agenda is on the desk before noon and tell me when you are done";
    await w.played(line);
    // The window `the printxd agenda is in` is two edits from the line's
    // `the printed agenda is on`, and the whole transcript is no part of it.
    expect(
      await w.transcript("jarvis, before that the printxd agenda is in the room, what else"),
    ).toEqual({ kind: "none" });
    expect(w.logs).toContain("reachy: dropped a transcript (echo guard: say-match); not admitted");
  });

  it("a few words out of the line drop, also with one misheard letter; 13 characters allow no second one", async () => {
    const line = "the room is on the second floor and the door code is on your badge";
    const guard = new EchoGuard();
    guard.record(line, 0);
    const after = estimatedPlaybackMs(line) + 1;
    // 13 characters, too few for a 24-character part: one edit is allowed.
    expect(guard.check("on your badge", after)).toBe("say-match");
    expect(guard.check("on yoor badge", after)).toBe("say-match");
    expect(guard.check("on yoor bagge", after)).toBeNull();

    const w = world();
    await w.connect();
    const named = "jarvis, the door code is on your badge and the coffee is fresh";
    await w.played(named);
    expect(await w.transcript("jarvis, the door code")).toEqual({ kind: "none" });
    expect(w.logs).toContain("reachy: dropped a transcript (echo guard: say-match); not admitted");
  });

  it("between other letters, 24 characters of the line with two edits match, and 23 of them do not", () => {
    const guard = new EchoGuard();
    guard.record("abcdefghijklmnopqrstuvwxyz0123456789", 0);
    const heard = (part: string) =>
      guard.matchesRecentSay(`${"é".repeat(20)}${part}${"é".repeat(20)}`, 1);
    // From `f` on, with `n` and `v` misheard; what stands around it is not in the line.
    expect(heard("fghijklméopqrstuéwxyz012")).toBe(true);
    expect(heard("fghijklméopqrstuéwxyz01")).toBe(false);
    // The last 24 characters of the line, and the first.
    expect(heard("mnopqrstévwxyz012345é789")).toBe(true);
    expect(heard("abcdefgéijklmnoéqrstuvwx")).toBe(true);
  });

  it("a line of exactly 24 characters matches inside a longer transcript", () => {
    const guard = new EchoGuard();
    guard.record("abcdefghijklmnopqrstuvwx", 0);
    const after = estimatedPlaybackMs("abcdefghijklmnopqrstuvwx") + 1;
    expect(guard.check("jarvis abcdefghijklmnopqrstuvwx please", after)).toBe("say-match");
  });

  it("words from the middle of the line match with one misheard letter, and with two they do not", () => {
    const guard = new EchoGuard();
    const line = "the room is on the second floor and the door code is on your badge";
    guard.record(line, 0);
    const after = estimatedPlaybackMs(line) + 1;
    // 13 characters allow one edit, and the second text needs two.
    expect(guard.check("the doer code", after)).toBe("say-match");
    expect(guard.check("the doer cade", after)).toBeNull();
  });

  it("one character of the line matches; the allowance is that of the transcript; one that the normalization leaves empty matches nothing", () => {
    const line = "see abcdefghij here 7";
    const guard = new EchoGuard();
    guard.record(line, 0);
    const after = estimatedPlaybackMs(line) + 1;
    for (const same of ["a", "7", "abcdefghiX"]) expect(guard.check(same, after)).toBe("say-match");
    // Nine characters allow no edit, and ten allow one.
    for (const other of ["...", "abcdefghX"]) expect(guard.check(other, after)).toBeNull();
  });

  it("the guard's check does not ask for the wait after a new connection", () => {
    const guard = new EchoGuard();
    guard.connected(1_000);
    expect(guard.quietActive(1_001)).toBe(true);
    expect(guard.check("jarvis", 1_001)).toBeNull();
  });

  it("the whole line with as many edits as its own length allows is the line", () => {
    const guard = new EchoGuard();
    guard.record("abcdefghijklmnopqrstuvwxyz0123", 0);
    // 30 characters allow three edits. They stand so that each 24 in a row hold all three.
    // One left out and two misheard; three left out; then a fourth.
    expect(guard.matchesRecentSay("abcdefghiéklmnpqrstévwxyz0123", 1)).toBe(true);
    expect(guard.matchesRecentSay("abcdefghiklmnpqrstvwxyz0123", 1)).toBe(true);
    expect(guard.matchesRecentSay("abcdefghiéklénpqrstévwxyz0123", 1)).toBe(false);
  });

  it("a letter that takes two UTF-16 units is one character: in a part, in the whole line and in similarity; the distance for the wake name counts two", () => {
    // Each letter and digit becomes one Deseret letter.
    const wide = (text: string) =>
      Array.from(text, (character) =>
        String.fromCodePoint(0x10428 + "abcdefghijklmnopqrstuvwxyz0123456789é".indexOf(character)),
      ).join("");
    const part = new EchoGuard();
    part.record(wide("abcdefghijklmnopqrstuvwxyz0123456789"), 0);
    const heard = (text: string) => `${"x".repeat(20)}${wide(text)}${"x".repeat(20)}`;
    expect(part.matchesRecentSay(heard("fghijklméopqrstuéwxyz012"), 1)).toBe(true);
    expect(part.matchesRecentSay(heard("fghijklméopqrstuéwxyz01"), 1)).toBe(false);
    const whole = new EchoGuard();
    whole.record(wide("abcdefghijklmnopqrstuvwxyz0123"), 0);
    expect(whole.matchesRecentSay(wide("abcdefghiéklmnpqrstévwxyz0123"), 1)).toBe(true);
    expect(whole.matchesRecentSay(wide("abcdefghiéklénpqrstévwxyz0123"), 1)).toBe(false);
    expect(editSimilarity(wide("abcdefghij"), wide("abcdefghié"))).toBeCloseTo(0.9, 12);
    expect(editDistance(wide("ab"), wide("a"))).toBe(2);
  });

  it("an addressed question with words of its own is admitted", async () => {
    const w = world();
    await w.connect();
    await w.played(LONG_LINE);
    expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
      kind: "admitted",
      action: "voice",
    });
    expect(w.submitted).toHaveLength(1);
  });
});

describe("bob#356 V2b — the gate before the echo guard", () => {
  const OFF: Health = {
    ...{ capture: false, mode: "off", trainedPhrase: null, modelHash: null },
    ears: { state: "off", code: null, sttModelHash: null },
  };
  const ears = (state: string, code: string | null = null): Health => ({
    ears: { state, code, sttModelHash: TEST_STT_PIN },
  });
  const noModel: Health = {
    ...{ mode: "off", trainedPhrase: null, modelHash: null },
    ...ears("error", "VOICE_MODEL_UNAVAILABLE"),
  };

  // Each refused transcript has words of its own, so that a log line with any
  // of them would show. The later ones also overlap bob's own line: two come
  // while it plays, and two repeat it afterwards. The gate's line is the only one.
  it.each([
    ["capture off, as the sidecar reports it too", "CAPTURE_OFF", { capture: false }, OFF],
    ["capture off on bob's side alone", "CAPTURE_OFF", { capture: false }, {}],
    ["ears without a trained mode", "EARS_MODE_NOT_TRAINED", {}, noModel],
    ["ears that are off", "EARS_NOT_LISTENING", {}, ears("off")],
    ["ears that are playing", "EARS_NOT_LISTENING", {}, ears("playing")],
    ["ears in error", "EARS_NOT_LISTENING", {}, ears("error", "VOICE_DEVICE_UNAVAILABLE")],
  ])("%s: every transcript drops with %s alone", async (_name, reason, options, over) => {
    const w = world(options);
    await w.connect(over);
    expect(w.wired.link().phase).toBe("ready");
    await w.refuses("jarvis, xylophone on monday", reason);
    await w.refuses("marzipan without the name", reason);
    const line = "the printed agenda is on the desk";
    expect(await w.speak(line)).toMatchObject({ kind: "admitted" });
    await w.refuses("jarvis, a word during the playback", reason);
    await w.refuses("pistachio during the playback", reason);
    w.clock.advance(estimatedPlaybackMs(line) + 1);
    await w.refuses(`jarvis, ${line}`, reason);
    await w.refuses(line, reason);
  });

  it("the echo guard and the wake name's check run only after the gate let a transcript through", async () => {
    const check = spyOn(EchoGuard.prototype, "check");
    const named = spyOn(policy, "afterName");
    try {
      const w = world();
      await w.connect(ears("off"));
      await w.refuses("jarvis, xylophone on monday", "EARS_NOT_LISTENING");
      expect(check).toHaveBeenCalledTimes(0);
      expect(named).toHaveBeenCalledTimes(0);
      await w.wired.handleLine(w.health());
      expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
        kind: "admitted",
      });
      expect(check).toHaveBeenCalledTimes(1);
      expect(named).toHaveBeenCalledTimes(1);
    } finally {
      check.mockRestore();
      named.mockRestore();
    }
  });

  it("after a new connection, one millisecond before the wait ends drops and at its end admits", async () => {
    const w = world();
    await w.connect({}, false);
    await w.refuses("jarvis, xylophone on monday", "CONNECT_GUARD");
    await w.refuses("marzipan without the name", "CONNECT_GUARD");
    await w.speak("the printed agenda is on the desk");
    await w.refuses("jarvis, a word during the playback", "CONNECT_GUARD");
    await w.refuses("pistachio during the playback", "CONNECT_GUARD");
    await w.report("started");
    await w.report("ended");
    w.clock.advance(AFTER_CONNECT_MS - 1);
    await w.refuses("jarvis, xylophone on monday", "CONNECT_GUARD");
    await w.refuses("marzipan without the name", "CONNECT_GUARD");
    w.clock.advance(1);
    expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
      kind: "admitted",
      action: "voice",
    });
  });

  it("each connection starts the wait anew, from its own time", async () => {
    const w = world();
    await w.connect();
    w.clock.advance(1_000_000);
    w.wired.disconnected();
    await w.connect({}, false);
    w.clock.advance(40_599);
    await w.refuses("jarvis, xylophone on monday", "CONNECT_GUARD");
    w.clock.advance(1);
    expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
      kind: "admitted",
    });
  });

  it("the wait covers the longest line of letters that take two units each", async () => {
    // The schema takes 500 characters; `𐐀` is one of them and two UTF-16 units.
    const line = `jarvis ${"𐐀".repeat(493)}`;
    expect(line.length).toBe(993);
    expect(estimatedPlaybackMs(line)).toBe(30_600);
    const w = world();
    await w.connect();
    expect(await w.speak(line)).toMatchObject({ kind: "admitted" });
    expect(await w.speak(`${line}𐐀`)).toMatchObject({ kind: "malformed" });
    w.wired.disconnected();
    await w.connect({}, false);
    w.clock.advance(AFTER_CONNECT_MS - 1);
    await w.refuses(line, "CONNECT_GUARD");
  });

  it("the wait is the guard's own estimate of a 500-character line plus its own window", async () => {
    expect(AFTER_CONNECT_MS).toBe(
      estimatedPlaybackMs("x".repeat(ECHO_CONNECT_LINE_CHARS)) + ECHO_WINDOW_MS,
    );
    // 10 ms a character and a window of 60 s: 65 s, longer than with the defaults.
    const w = world({ playbackMs: (text) => 10 * text.length, echoWindowMs: 60_000 });
    await w.connect({}, false);
    w.clock.advance(64_999);
    await w.refuses("jarvis, xylophone on monday", "CONNECT_GUARD");
    w.clock.advance(1);
    expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
      kind: "admitted",
    });
  });

  it("a refused transcript leaves the last accepted one as it was", async () => {
    const w = world();
    await w.connect();
    // Not addressed: kept, and no turn.
    await w.transcript("what is on the calendar");
    const kept = w.wired.lastTranscript();
    expect(kept).not.toBeNull();
    await w.wired.handleLine(
      w.health({ ears: { state: "playing", code: null, sttModelHash: TEST_STT_PIN } }),
    );
    await w.refuses("jarvis, and on thursday", "EARS_NOT_LISTENING");
    expect(w.wired.lastTranscript()).toEqual(kept);
  });
});

describe("bob#356 V2b — a voice turn speaks at most 160 characters", () => {
  const voice: TurnOrigin = {
    kind: "voice",
    speakerVerified: false,
    utteranceId: "utt_1",
    correlationId: "corr_1",
  };
  const state: PolicyState = {
    profile: "voice",
    wakeName: "jarvis",
    enrolment: {},
    mute: false,
    nowMs: () => 1_000,
    roomSpeechOrigins: ["run"],
  };
  const caller = { path: "tool" as const, origin: voice, voiceUtterance: { addressed: true } };

  it("160 characters from a voice origin are admitted, 161 are refused with the limit named", () => {
    expect(admitAction("say", { text: "x".repeat(160) }, 1, [], state, caller)).toMatchObject({
      kind: "admitted",
      action: "say",
    });
    const refused = admitAction("say", { text: "x".repeat(161) }, 1, [], state, caller);
    expect(refused.kind).toBe("refused");
    expect((refused as { reason: string }).reason).toContain("160");
    expect((refused as { reason: string }).reason).toContain("shorter");
    // Characters, as the schema counts them: 160 of these are 320 UTF-16 units.
    const wide = (count: number) => ({ text: "𐐀".repeat(count) });
    expect(admitAction("say", wide(160), 1, [], state, caller).kind).toBe("admitted");
    expect(admitAction("say", wide(161), 1, [], state, caller).kind).toBe("refused");
    // Without text there is nothing to count; the next case is the refusal.
    expect(() => admitAction("say", {}, 1, [], state, caller)).not.toThrow();
  });

  it("a say without text is refused by its schema, and nothing is spoken", async () => {
    const w = world();
    await w.connect();
    const proposal = { type: "proposal", action: "say", args: {}, confidence: 1, inputs: [] };
    expect(await w.wired.handleLine(proposal)).toMatchObject({
      kind: "malformed",
      reason: "proposal action 'say' failed its argument schema",
    });
    expect(w.said).toEqual([]);
  });

  it("inside an admitted voice turn a line of 161 characters is refused and one of 160 is spoken", async () => {
    const spoken: Array<{ reason?: string }> = [];
    const w = world({
      during: async () => {
        spoken.push(await w.speak("x".repeat(161)), await w.speak("x".repeat(160)));
      },
    });
    await w.connect();
    await w.transcript("jarvis, what is on the calendar");
    expect(spoken).toMatchObject([{ kind: "refused" }, { kind: "admitted", action: "say" }]);
    expect(spoken[0]?.reason).toContain("160");
    expect(spoken[0]?.reason).toContain("shorter");
    expect(w.said).toEqual(["x".repeat(160)]);
  });

  it("161 characters from an operator's turn are admitted", () => {
    expect(
      admitAction("say", { text: "x".repeat(161) }, 1, [], state, {
        path: "tool",
        origin: { kind: "run" },
      }),
    ).toMatchObject({ kind: "admitted", action: "say" });
  });
});

describe("bob#356 V2b — a short line is a part of itself only from 8 characters", () => {
  it("a line of 8 to 23 characters inside a longer transcript drops", () => {
    const guard = new EchoGuard();
    const line = "meeting at noon"; // 15 characters
    expect(line.length).toBeGreaterThanOrEqual(8);
    expect(line.length).toBeLessThan(ECHO_PART_CHARS);
    guard.record(line, 0);
    expect(guard.matchesRecentSay("jarvis, the meeting at noon was moved", 1)).toBe(true);
    expect(guard.matchesRecentSay("jarvis, meeting at noon", 1)).toBe(true);
    // 15 characters may differ in one: a misheard letter is still the line.
    expect(guard.matchesRecentSay("jarvis, the meating at noon was moved", 1)).toBe(true);
    expect(guard.matchesRecentSay("jarvis, the meating at moon was moved", 1)).toBe(false);
  });

  it("the shortest and the longest line that count as one part", () => {
    for (const [line, transcript] of [
      ["by three", "jarvis, come by three then"],
      ["bring the agenda at two", "jarvis, did you bring the agenda at two or not"],
    ] as const) {
      const guard = new EchoGuard();
      guard.record(line, 0);
      expect(guard.matchesRecentSay(transcript, 1)).toBe(true);
    }
    expect("by three").toHaveLength(8);
    expect("bring the agenda at two").toHaveLength(ECHO_PART_CHARS - 1);
  });

  it("a line of 7 characters inside a longer transcript does not match", () => {
    const guard = new EchoGuard();
    const line = "no noon";
    expect(line.length).toBe(7);
    guard.record(line, 0);
    expect(guard.matchesRecentSay("jarvis, no noon is not a time", 1)).toBe(false);
  });
});

/** A plain search over every substring of `text`, with the exact distance. */
function plainPart(part: string, text: string, limit: number): boolean {
  for (let start = 0; start <= text.length; start++) {
    for (let end = start; end <= text.length; end++) {
      if (editDistance(part, text.slice(start, end)) <= limit) return true;
    }
  }
  return false;
}

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("bob#356 V2b — the part search agrees with a plain search", () => {
  const contains = (text: string, part: string, limit: number) =>
    new HeardText(characters(text)).contains(characters(part), limit);

  it("a few hundred random short pairs get the same answer", () => {
    const random = seeded(356_101);
    const alphabet = "abcde fghij";
    const pick = (below: number) => Math.floor(random() * below);
    const make = (length: number) =>
      Array.from({ length }, () => alphabet.charAt(pick(alphabet.length))).join("");
    const answers = { same: 0, other: 0 };
    for (let i = 0; i < 400; i++) {
      const part = make(1 + pick(31)); // up to the longest part a search takes
      const limit = editAllowance(part.length);
      let text = make(pick(60));
      if (i % 2 === 0) {
        // The part itself with up to four characters changed, added or left out.
        const units = part.split("");
        for (let edits = pick(5); edits > 0; edits--) {
          units.splice(pick(units.length + 1), pick(2), make(pick(2)));
        }
        text = make(pick(12)) + units.join("") + make(pick(12));
      }
      const expected = plainPart(part, text, limit);
      answers[expected ? "same" : "other"] += 1;
      expect(contains(text, part, limit)).toBe(expected);
    }
    // Both answers came up often enough to mean something.
    expect(answers.same).toBeGreaterThan(50);
    expect(answers.other).toBeGreaterThan(50);
  });

  it("the search stops at the first match and reads each character at most once", () => {
    const heard = new HeardText(characters("abcdefg"));
    const inside = heard as unknown as { codes: Int32Array };
    const read: number[] = [];
    inside.codes = new Proxy(inside.codes, {
      get(codes, key) {
        if (typeof key === "string" && /^\d+$/.test(key)) read.push(Number(key));
        return Reflect.get(codes, key, codes);
      },
    });
    expect(heard.contains(characters("bc"), 0)).toBe(true);
    expect(read.splice(0)).toEqual([0, 1, 2]);
    expect(heard.contains(characters("bx"), 0)).toBe(false);
    expect(read).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("a part of 31 characters or fewer that is no longer than the limit is in every text", () => {
    for (const text of ["", "xyz"]) {
      expect(contains(text, "", 0)).toBe(true);
      expect(contains(text, "ab", 2)).toBe(true);
      expect(contains(text, "abc", 2)).toBe(false);
    }
  });

  it("a part longer than a search can hold is refused, whatever the limit", () => {
    for (const limit of [3, 32]) {
      expect(() => contains("x".repeat(40), "x".repeat(32), limit)).toThrow("31");
    }
  });

  it("a letter of two UTF-16 units is one edit", () => {
    const guard = new EchoGuard();
    guard.record("over here jarvis abcd𐐀fghij now", 0);
    // 17 characters allow one edit, and `e` stands for `𐐀`.
    expect(guard.matchesRecentSay("jarvis abcdefghij", 1)).toBe(true);
  });

  it("lines and a transcript that repeat the same words take well under a second", () => {
    const random = seeded(356_102);
    const word = (length: number) =>
      Array.from({ length }, () => String.fromCharCode(97 + Math.floor(random() * 26))).join("");
    /** One long word again and again, with other letters between. */
    const repeated = (length: number, between: number) => {
      let text = "";
      while (text.length < length) text += `appointment ${word(between)} `;
      return `${text.slice(0, length - 1)}x`;
    };
    const lines = Array.from({ length: 5 }, () => repeated(500, 7));
    const transcript = repeated(4_096, 3);
    for (const line of lines) expect(normalizeSpeech(line)).toHaveLength(500);
    expect(normalizeSpeech(transcript)).toHaveLength(4_096);
    const guard = new EchoGuard();
    for (const line of lines) guard.record(line, 0);
    // Past the estimated playback (600 + 60 * 500), inside the say-match window.
    const started = performance.now();
    expect(guard.check(transcript, 30_601)).toBeNull();
    // About 30 ms on a laptop. A search that compares around every place where a
    // piece of the line occurs took 33 s here, so the bound leaves a slow runner room.
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
