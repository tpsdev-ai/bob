// reachy/echo.ts — the ECHO GUARD (bob#356 V2a, gate 5 / design §9).
//
// A sidecar that transcribes the room could transcribe what its speaker plays.
// The shipped sidecar sends no transcripts (V2b adds that producer); V2a's
// transcripts come from tests. bob keeps a text heuristic as a backstop:
//
//   * PLAYBACK INTERLOCK: a transcript that arrives during a recorded line's
//     playback window is dropped. The window starts at the line's estimated
//     playback end, and on a capture-on link the sidecar's `started` moves it
//     to the LATER of the estimate and `started` plus the estimate, and its
//     terminal (`ended`, `failed`, `cancelled`) then adds `PLAYBACK_TAIL_MS`.
//     The estimate comes from the line's text (`estimatedPlaybackMs`, with no
//     upper cap).
//   * SAY-MATCH: a transcript that closely matches a line recorded for an
//     attempted `say` (recorded BEFORE the send, which can fail) is dropped
//     for `windowMs` after that line's playback end (the later point above).
//     A transcript of a line the device is still playing therefore drops
//     until the sidecar confirms the end plus the tail.
//     Normalization is NFKC, lowercase, punctuation and whitespace folded to
//     single spaces. A line matches when the WHOLE line matches, when the
//     whole transcript is a PART of the line, or when the transcript CONTAINS
//     a PART of the line, each within the same length-based edit allowance,
//     `floor((1 - 0.9) * length + 1e-9)` edits. A part of a line of 24 or more
//     characters is 24 characters in a row; a shorter line (8 to 23) counts as
//     one part, and a line under 8 characters has none. An empty transcript
//     does not match.
//   * A new connection has no playback history: from `connected()` on,
//     transcripts drop for the estimate of a 500-character line plus the
//     window, so a fresh guard does not accept the tail of something already
//     playing.
//
// This heuristic does not certify AEC. Under the `voice` profile it is a
// deterministic drop, applied before a transcript is retained or submitted for
// admission, and it is deliberately conservative: genuine barge-in during the
// estimated playback is dropped too.

/** The say-match window after a recorded line's playback end. */
export const ECHO_WINDOW_MS = 10_000;
/** bob#356 V2b: the tail after a terminal `playback` phase before the line's
 *  playback ends. */
export const PLAYBACK_TAIL_MS = 500;
/** bob#356 V2b: how long a sent `say` may take to reach `started`. A default
 *  the qualification on the device replaces; `opts.synthesisAllowanceMs` is the
 *  test seam. */
export const SYNTHESIS_ALLOWANCE_MS = 10_000;
/** bob#356 V2b: the time after a line's estimated playback end in which its
 *  terminal `playback` phase must arrive; past it bob closes the link. */
export const PLAYBACK_MARGIN_MS = 5_000;
/** Similarity at or above which a transcript counts as a recorded line. */
export const ECHO_SIMILARITY = 0.9;
/** The length of the part of a long line that say-match looks for. */
export const ECHO_PART_CHARS = 24;
/** The length of the line the wait after a new connection estimates. */
export const ECHO_CONNECT_LINE_CHARS = 500;
/** The shortest line that counts as a part of itself when it is under
 *  `ECHO_PART_CHARS` long. */
export const ECHO_SHORT_PART_MIN = 8;

/** NFKC + lowercase, punctuation folded to spaces, whitespace collapsed. */
export function normalizeSpeech(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = new Array<number>(b.length + 1);
    current[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      const insertion = (current[j - 1] ?? 0) + 1;
      const deletion = (previous[j] ?? 0) + 1;
      current[j] = Math.min(substitution, insertion, deletion);
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

export function editDistance(a: string, b: string): number {
  return levenshtein(a, b);
}

/** 1 for identical strings (two empty strings included); 0 when the length gap
 *  alone exceeds `editAllowance` of the longer length, because no such pair can
 *  match (the walk is skipped); otherwise `1 - distance / max`. */
export function editSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const max = Math.max(a.length, b.length);
  if (max === 0) return 1;
  // A length gap larger than the edit allowance does not match: skip the walk.
  if (Math.abs(a.length - b.length) > editAllowance(max)) return 0;
  return 1 - levenshtein(a, b) / max;
}

/**
 * The fixed number of edits a normalized line may contain and still count as
 * a recorded line: `floor((1 - ECHO_SIMILARITY) * length)`.
 *
 * The epsilon keeps the exact boundary in float64: `1 - 0.9` is
 * 0.09999999999999998, so for a 10-character line the product is
 * 0.9999999999999998 and a plain floor would allow ZERO edits, rejecting a
 * transcript one edit away, at similarity 0.9, which must match.
 */
export function editAllowance(length: number, threshold: number = ECHO_SIMILARITY): number {
  return Math.floor((1 - threshold) * length + 1e-9);
}

/** The smallest edit distance between `pattern` and any substring of `text`
 *  (the characters before the substring are free; the ones after it are not
 *  charged either, because the answer is the smallest value on the last row). */
export function substringDistance(pattern: string, text: string): number {
  let previous = new Array<number>(text.length + 1).fill(0);
  for (let i = 1; i <= pattern.length; i++) {
    const current = new Array<number>(text.length + 1);
    current[0] = i;
    for (let j = 1; j <= text.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (pattern[i - 1] === text[j - 1] ? 0 : 1);
      const insertion = (current[j - 1] ?? 0) + 1;
      const deletion = (previous[j] ?? 0) + 1;
      current[j] = Math.min(substitution, insertion, deletion);
    }
    previous = current;
  }
  return previous.reduce((min, value) => (value < min ? value : min), Infinity);
}

/** The longest part `HeardText.contains` can look for: one bit per character. */
const MAX_PART_CHARS = 31;

/** A heard text, prepared for many searches.
 *
 *  `contains` takes one step per character of the text, whatever the text says
 *  (Myers' bit-parallel edit distance, with a free start and end), so a line
 *  and a transcript that repeat the same words cost no more than others. */
export class HeardText {
  private readonly ids = new Map<string, number>();
  private readonly codes: Int32Array;

  constructor(text: string) {
    this.codes = new Int32Array(text.length);
    for (let j = 0; j < text.length; j++) {
      const unit = text.charAt(j);
      const id = this.ids.get(unit) ?? this.ids.size + 1;
      this.ids.set(unit, id);
      this.codes[j] = id;
    }
  }

  /** True when some substring of the text is within `limit` edits of `part`. */
  contains(part: string, limit: number): boolean {
    if (part.length <= limit) return true;
    if (part.length > MAX_PART_CHARS) {
      throw new RangeError(`a part has at most ${MAX_PART_CHARS} characters`);
    }
    const codes = this.codes;
    const masks = new Int32Array(this.ids.size + 1);
    for (let i = 0; i < part.length; i++) {
      const id = this.ids.get(part.charAt(i));
      if (id !== undefined) masks[id] = (masks[id] ?? 0) | (1 << i);
    }
    // One bit per character of the part: where the column of distances rises
    // (`up`) and falls (`down`) from one row to the next.
    let up = -1;
    let down = 0;
    let distance = part.length;
    const last = 1 << (part.length - 1);
    for (let j = 0; j < codes.length; j++) {
      const same = (masks[codes[j] ?? 0] ?? 0) | down;
      const diagonal = (((same & up) + up) ^ up) | same;
      let right = down | ~(diagonal | up);
      let left = up & diagonal;
      if (right & last) distance++;
      else if (left & last) {
        distance--;
        if (distance <= limit) return true;
      }
      right <<= 1;
      left <<= 1;
      up = left | ~(diagonal | right);
      down = right & diagonal;
    }
    return false;
  }
}

/** True when the whole transcript is a PART of the line: some substring of
 *  the line is within an allowance of the transcript's own length. */
function transcriptIsPartOfLine(transcript: string, line: string): boolean {
  const allowance = editAllowance(transcript.length);
  // A substring of the line can be no longer than the line: a length gap the
  // allowance cannot cover never matches.
  if (transcript.length > line.length + allowance) return false;
  return substringDistance(transcript, line) <= allowance;
}

/** True when the transcript CONTAINS a part of the line: a 24-character
 *  window of the line, or the whole line when it is 8 to 23 characters. */
function transcriptContainsLinePart(transcript: HeardText, line: string): boolean {
  if (line.length >= ECHO_PART_CHARS) {
    const limit = editAllowance(ECHO_PART_CHARS);
    for (let i = 0; i + ECHO_PART_CHARS <= line.length; i++) {
      if (transcript.contains(line.slice(i, i + ECHO_PART_CHARS), limit)) return true;
    }
    return false;
  }
  if (line.length >= ECHO_SHORT_PART_MIN) {
    return transcript.contains(line, editAllowance(line.length));
  }
  return false;
}

/** The estimated playback window of a line: no upper cap, so a long line is
 *  estimated at its own length rather than at a fixed bound. */
export function estimatedPlaybackMs(text: string): number {
  return Math.max(1_000, 600 + 60 * text.length);
}

interface Spoken {
  /** The bob-issued playback id, when the caller has one. */
  id?: string;
  normalized: string;
  atMs: number;
  playbackUntilMs: number;
}

export type EchoReason = "playback" | "say-match";

/** The guard's state. One instance per capability; the capability clears it on
 *  a refused link, a disconnect, a new connection and a device mute flip. */
export class EchoGuard {
  private readonly spoken: Spoken[] = [];
  // The wait after a new connection: transcripts drop until this time.
  private quietUntilMs = -Infinity;

  constructor(
    private readonly windowMs: number = ECHO_WINDOW_MS,
    private readonly playbackMs: (text: string) => number = estimatedPlaybackMs,
  ) {}

  /** Record the text of an attempted say or ask, before it is sent (the send
   *  can still fail; the record stands either way). `id` is the bob-issued
   *  playback id, so a terminal `playback` line can move the line's end. */
  record(text: string, nowMs: number, id?: string): void {
    this.spoken.push({
      ...(id !== undefined ? { id } : {}),
      normalized: normalizeSpeech(text),
      atMs: nowMs,
      playbackUntilMs: nowMs + this.playbackMs(text),
    });
    // Drop expired lines from the front (oldest first) on each record. This is
    // a time bound, not a count cap: a later line does not drop an earlier one
    // inside its window, and an expired line behind an unexpired older one stays until that one
    // expires and a later record prunes both.
    this.prune(nowMs);
  }

  /** Playback interlock: some recorded text is still inside its playback
   *  window (see `confirmPlayback`). */
  playbackActive(nowMs: number): boolean {
    return this.spoken.some((s) => nowMs < s.playbackUntilMs);
  }

  /** bob#356 V2b: the sidecar reported `started` for this id at `atMs`. The
   *  line's playback ends at the LATER of what the guard had and `atMs` plus
   *  its estimate, so a late start keeps the guard. Returns false when no
   *  recorded line carries this id. */
  confirmStarted(id: string, atMs: number, playbackMs: number): boolean {
    const line = this.spoken.find((s) => s.id === id);
    if (line === undefined) return false;
    const until = atMs + playbackMs;
    if (until > line.playbackUntilMs) line.playbackUntilMs = until;
    return true;
  }

  /** bob#356 V2b: a terminal `playback` phase for this id arrived at `atMs`.
   *  The line's playback ends at the LATER of what the guard had and `atMs`,
   *  plus `tailMs`: the tail comes on top of the estimate too. Returns false
   *  when no recorded line carries this id. */
  confirmPlayback(id: string, atMs: number, tailMs: number = PLAYBACK_TAIL_MS): boolean {
    const line = this.spoken.find((s) => s.id === id);
    if (line === undefined) return false;
    const until = Math.max(line.playbackUntilMs, atMs) + tailMs;
    if (until > line.playbackUntilMs) line.playbackUntilMs = until;
    return true;
  }

  /** Say-match: the transcript matches text recorded for an attempted say. The window
   *  starts at that line's playback end (see `confirmPlayback`), so a long line
   *  keeps its window for as long as its playback lasts. */
  matchesRecentSay(text: string, nowMs: number): boolean {
    const normalized = normalizeSpeech(text);
    if (normalized.length === 0) return false;
    const heard = new HeardText(normalized);
    return this.spoken.some((s) => {
      if (s.normalized.length === 0) return false;
      if (nowMs > s.playbackUntilMs + this.windowMs) return false;
      // The whole line, then the two part rules. A length gap larger than the
      // allowance skips the edit walk over the whole line.
      const allowance = editAllowance(Math.max(normalized.length, s.normalized.length));
      if (
        Math.abs(normalized.length - s.normalized.length) <= allowance &&
        editDistance(normalized, s.normalized) <= allowance
      ) {
        return true;
      }
      return (
        transcriptIsPartOfLine(normalized, s.normalized) ||
        transcriptContainsLinePart(heard, s.normalized)
      );
    });
  }

  /** The drop reason for a transcript that matches the guard, or null. */
  check(text: string, nowMs: number): EchoReason | null {
    if (this.playbackActive(nowMs)) return "playback";
    if (this.matchesRecentSay(text, nowMs)) return "say-match";
    return null;
  }

  /** A new connection: forget the recorded lines and accept nothing for the
   *  estimate of a 500-character line plus the window. A fresh guard cannot
   *  know what was already playing, so the wait covers a line in flight. It is
   *  computed from this guard's own estimate and window, so test values count. */
  connected(nowMs: number): void {
    this.clear();
    this.quietUntilMs =
      nowMs + this.playbackMs("x".repeat(ECHO_CONNECT_LINE_CHARS)) + this.windowMs;
  }

  /** True until the wait after the last new connection has passed. */
  quietActive(nowMs: number): boolean {
    return nowMs < this.quietUntilMs;
  }

  /** How many recorded lines the guard holds (for tests). */
  get size(): number {
    return this.spoken.length;
  }

  /** Forget the recorded lines (mute flip, disconnect, new connection). */
  clear(): void {
    this.spoken.length = 0;
  }

  private prune(nowMs: number): void {
    while (this.spoken.length > 0) {
      const oldest = this.spoken[0];
      if (oldest === undefined || nowMs <= oldest.playbackUntilMs + this.windowMs) return;
      this.spoken.shift();
    }
  }
}
