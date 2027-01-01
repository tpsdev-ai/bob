// Test helper (bob#356): bring a wired reachy core to a READY link through the
// real reachy-voice/2 handshake — bob's `configure`, then a matching health line.

import type { ReachyCommands, WiredReachy } from "../../../src/capabilities/reachy/capability.js";
import { VOICE_PROTOCOL } from "../../../src/capabilities/reachy/wire.js";

export const TEST_SIDECAR_VERSION = "test-sidecar-1";
export const TEST_MODEL_HASH = "a".repeat(64);
/** The wake and speech-to-text pins a capture-on test core carries. */
export const TEST_WAKE_PIN = "e".repeat(64);
export const TEST_STT_PIN = "f".repeat(64);
/** The options a capture-on test core passes to `wireReachyCapability`. */
export const TEST_CAPTURE_ON = {
  capture: true,
  wakeModelSha256: TEST_WAKE_PIN,
  sttModelSha256: TEST_STT_PIN,
};
/** The wait after a new connection, from the production values: the estimate
 *  of a 500-character line (600 + 60 * 500) plus the 10 s window. */
export const AFTER_CONNECT_MS = 40_600;

/** The options a capture-on test core passes to `wireReachyCapability`, on the
 *  test's own clock. */
export function captureOnOptions(clock: { now: () => number }): {
  capture: true;
  wakeModelSha256: string;
  sttModelSha256: string;
  monotonicMs: () => number;
} {
  return { ...TEST_CAPTURE_ON, monotonicMs: clock.now };
}

/** A clock a test moves: `advance` moves it past the wait after a new
 *  connection; `now` is the capability's `monotonicMs` seam. */
export function testClock(start = 0): { now: () => number; advance: (ms: number) => void } {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/** A reachy-voice/2 health line for this link (overridable field by field): a
 *  capture-off sidecar, its ears `off` with a null code and STT model hash. */
export function healthLine(
  wired: WiredReachy,
  state: { profile: string; wakeName: string },
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "health",
    protocol: VOICE_PROTOCOL,
    version: TEST_SIDECAR_VERSION,
    profile: state.profile,
    generation: wired.link().generation,
    wakeName: state.wakeName,
    muted: false,
    ok: true,
    capture: false,
    mode: "off",
    trainedPhrase: null,
    modelHash: null,
    ears: { state: "off", code: null, sttModelHash: null },
    ...over,
  };
}

/** Bring the link to READY in the protocol's order: `connected()` sends
 *  `configure` and returns once that write SUCCEEDED; only then is the health
 *  line judged. The `configure` command is removed from a recorder's log, so a
 *  test's command assertions see only what it caused. */
export async function readyLink(
  wired: WiredReachy,
  state: { profile: string; wakeName: string },
  commands?: ReachyCommands & { sent?: unknown[] },
): Promise<void> {
  await wired.connected();
  await wired.handleLine(healthLine(wired, state));
  if (wired.link().phase !== "ready") throw new Error("test handshake did not reach ready");
  if (commands?.sent) commands.sent.length = 0;
}

/** The handshake, awaited (for tests that check what it sends and audits). */
export async function handshake(
  wired: WiredReachy,
  state: { profile: string; wakeName: string },
  over: Record<string, unknown> = {},
) {
  await wired.connected();
  return wired.handleLine(healthLine(wired, state, over));
}

/** A health line for a capture-on sidecar whose ears pass for this wake name:
 *  trained for the name, listening, both model hashes equal to the pins. */
export function captureOnHealth(
  wired: WiredReachy,
  state: { profile: string; wakeName: string },
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return healthLine(wired, state, {
    capture: true,
    mode: "trained",
    trainedPhrase: state.wakeName,
    modelHash: TEST_WAKE_PIN,
    ears: { state: "listening", code: null, sttModelHash: TEST_STT_PIN },
    ...over,
  });
}

/** The ONE way a voice-profile test gets a link that takes transcripts: connect,
 *  answer with a capture-on listening health line, then move the clock past the
 *  wait after the new connection (bob#356 V2b points 3 and 4). `waitMs` is the
 *  guard's own wait when a case replaces its estimate or window. */
export async function readyVoiceLink(
  wired: WiredReachy,
  state: { profile: string; wakeName: string },
  clock: { advance: (ms: number) => void },
  over: Record<string, unknown> = {},
  waitMs: number = AFTER_CONNECT_MS,
): Promise<{ kind: string }> {
  await wired.connected();
  const summary = await wired.handleLine(captureOnHealth(wired, state, over));
  clock.advance(waitMs + 1);
  return summary as { kind: string };
}

/** The value, or a thrown error naming what was missing (instead of `!`). */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`missing: ${what}`);
  return value;
}
