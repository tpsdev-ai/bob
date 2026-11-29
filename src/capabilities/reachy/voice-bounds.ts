// reachy/voice-bounds.ts — admission bounds for voice transcripts (bob#479).
//
// An addressed transcript that passed the echo guard and bob's `addressed`
// recompute takes a RESERVATION here before it is submitted as a voice turn.
// `reserve()` is synchronous, and the capability calls it before its first
// await, so two transcripts handled concurrently cannot both pass the check
// before either reserves (the round-5 acknowledge race).
//
//   * Rate: at most one reservation per VOICE_ADMISSION_INTERVAL_MS. The slot
//     is taken at reservation and never refunded: not when the admission
//     settles, not when it is refused or fails.
//   * Capacity: a reservation is refused while another is pending or two are
//     in flight. A reservation is pending until `start()` passes it, active
//     after that, and gives its capacity back when the admission settles
//     (`settle()`).
//   * TTL: a reservation pending for more than VOICE_PENDING_TTL_MS does not
//     start.
//
// The bounds belong to the capability instance, not to the sidecar link: a
// reconnect neither resets the rate slot nor frees capacity. Durations come
// from the clock the capability passes in (`monotonicMs` by default).

export const VOICE_ADMISSION_INTERVAL_MS = 60_000;
export const VOICE_PENDING_TTL_MS = 5_000;
const MAX_PENDING = 1;
const MAX_IN_FLIGHT = 2;

/** bob's monotonic duration clock, in milliseconds. Not a timestamp: compare
 *  two readings, never store one as a time of day. */
export function monotonicMs(): number {
  return performance.now();
}

/** The fixed codes a voice admission records (logs, refusal reasons). */
export const VOICE_CODES = [
  "VOICE_RATE_LIMITED",
  "VOICE_CAPACITY_FULL",
  "VOICE_MUTED",
  "VOICE_PENDING_EXPIRED",
  "VOICE_LINK_STALE",
  "VOICE_ADMISSION_FAILED",
] as const;
export type VoiceCode = (typeof VOICE_CODES)[number];

export interface VoiceReservation {
  /** The turn is due to start. Returns VOICE_PENDING_EXPIRED, leaving the
   *  reservation as it was, when it waited longer than the TTL or has settled;
   *  otherwise marks it active and returns null. */
  start(): "VOICE_PENDING_EXPIRED" | null;
  /** The admission settled: its capacity comes back. Idempotent. */
  settle(): void;
}

export class VoiceAdmissionBounds {
  private lastReservedAtMs: number | undefined;
  private pending = 0;
  private active = 0;

  constructor(private readonly now: () => number = monotonicMs) {}

  /** Take a reservation now, or return the code it was refused with. */
  reserve(): VoiceReservation | "VOICE_RATE_LIMITED" | "VOICE_CAPACITY_FULL" {
    const at = this.now();
    if (
      this.lastReservedAtMs !== undefined &&
      at - this.lastReservedAtMs < VOICE_ADMISSION_INTERVAL_MS
    )
      return "VOICE_RATE_LIMITED";
    if (this.pending >= MAX_PENDING || this.pending + this.active >= MAX_IN_FLIGHT)
      return "VOICE_CAPACITY_FULL";
    this.lastReservedAtMs = at;
    this.pending++;
    let phase: "pending" | "active" | "settled" = "pending";
    return {
      start: () => {
        if (phase === "active") return null;
        if (phase === "settled" || this.now() - at > VOICE_PENDING_TTL_MS)
          return "VOICE_PENDING_EXPIRED";
        this.pending--;
        this.active++;
        phase = "active";
        return null;
      },
      settle: () => {
        if (phase === "pending") this.pending--;
        else if (phase === "active") this.active--;
        phase = "settled";
      },
    };
  }
}
