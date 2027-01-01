// reachy/policy.ts — the POLICY core (pure, testable, no pi/pi-socket/network).
//
// Design spec §3.3: the sidecar is an UNTRUSTED PROPOSER; bob holds AUTHORITY.
// Everything the sidecar emits is input, never a decision. This module is the
// decision: given a transcript/proposal and bob-owned state (the wake name and
// the enrolment), it returns either "do nothing" or an ADMITTED action with the
// OrgEvent that must be recorded for it.
//
// v1 fail-closed rules (spec §4, this slice S3):
//   * `speakerVerified` requires speakerId ∈ bob's OWN enrolment (defaults
//     to empty). The V1 sidecar emits no transcripts.
//   * A memory is written ONLY when addressed AND speakerVerified — visibility
//     `private`, author `jarvis`, speakerId in metadata. Non-member speech is
//     EPHEMERAL (no write, never recallable).
//     bob#356 V2a: under `voice` this path is not reached. An eligible
//     addressed transcript there is submitted for admission as a voice turn, and
//     a voice transcript is not eligible for a memory write, including by the sidecar's
//     speakerId, because speaker authentication does not exist until V3. The
//     rule above governs the `reachy` body profile.
//   * Memory-backed speech is OFF outright (a `say` whose inputs reference a
//     memory is refused); `answer` is OFF in v1.
//   * `mute` drops every event — no transcripts, no proposals, no frames, no
//     OrgEvents.
//
// bob#356 V1 (rev 2.1, "mouth first"):
//   * Under `voice`, valid body proposals on ready, unmuted links refuse.
//   * Speech is split BY CALLER, and no caller inherits earlier speech. A
//     tool-path `say` from an authenticated turn needs no transcript, only that
//     turn's room-publication grant (`roomSpeechOrigins`). A voice-origin call
//     needs its own current addressed utterance (V2; none exists in V1), and a
//     sidecar proposal never speaks before enrolment. The global last
//     transcript is no authority for speech.

import { randomBytes, randomUUID } from "node:crypto";
import { type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

export type ProposalAction =
  | "ignore"
  | "look"
  | "acknowledge"
  | "frame"
  | "answer"
  | "think"
  | "ask"
  | "say";

/** The typed proposal schema (spec §3.3): constrained decoding, NEVER prose. A
 *  prose-only proposal (a free-text field, no action) fails this schema. */
export const PROPOSAL_SCHEMA = Type.Object(
  {
    action: Type.Union([
      Type.Literal("ignore"),
      Type.Literal("look"),
      Type.Literal("acknowledge"),
      Type.Literal("frame"),
      Type.Literal("answer"),
      Type.Literal("think"),
      Type.Literal("ask"),
      Type.Literal("say"),
    ]),
    args: Type.Record(Type.String(), Type.Unknown()),
    confidence: Type.Number({ minimum: 0, maximum: 1 }),
    inputs: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

/** True when `p` is a valid typed proposal (never prose). */
export function isValidProposal(p: unknown): boolean {
  return Value.Check(PROPOSAL_SCHEMA, p);
}

/**
 * Per-action ARGUMENT schemas (spec §3.3, round 6 item 2). The proposal's `args`
 * is untrusted sidecar input, so it is validated BY ACTION before anything is
 * admitted: `look` takes TYPED, BOUNDED numbers (a string yaw — or an unbounded
 * one like 1e100 — is malformed, not admitted), and every schema is
 * `additionalProperties: false` so an extra field is dropped. In v1 NO speech
 * action carries a memory input — and `ask` IS speech (the speech gate on
 * `inputs` lives in `admitAction`).
 *
 * BOUNDS (round 7 item 3): spec §3.3 names no range for `look_at{yaw,pitch}`, so
 * these are the v1 bounds — yaw in [-180, 180], pitch in [-90, 90]. A speech line is ONE line (no CR/LF) at most 500 chars; a line from a voice origin is at most `VOICE_SPEECH_MAX_CHARS`, so the model can say it shorter.
 */
const SPEECH_TEXT = Type.String({ minLength: 1, maxLength: 500, pattern: "^[^\\r\\n]*$" });
/** The bound on one spoken line from a voice origin (bob#356 V2b). */
export const VOICE_SPEECH_MAX_CHARS = 160;
export const ACTION_ARG_SCHEMAS: Record<ProposalAction, TSchema> = {
  ignore: Type.Object({}, { additionalProperties: false }),
  look: Type.Object(
    {
      yaw: Type.Number({ minimum: -180, maximum: 180 }),
      pitch: Type.Number({ minimum: -90, maximum: 90 }),
    },
    { additionalProperties: false },
  ),
  acknowledge: Type.Object({}, { additionalProperties: false }),
  frame: Type.Object({}, { additionalProperties: false }),
  answer: Type.Object({ text: SPEECH_TEXT }, { additionalProperties: false }),
  think: Type.Object({}, { additionalProperties: false }),
  ask: Type.Object({ text: SPEECH_TEXT }, { additionalProperties: false }),
  say: Type.Object({ text: SPEECH_TEXT }, { additionalProperties: false }),
};

/** True when `args` matches the schema for `action` (an extra field is rejected). */
export function isValidActionArgs(action: ProposalAction, args: unknown): boolean {
  const schema = ACTION_ARG_SCHEMAS[action];
  return schema !== undefined && Value.Check(schema, args);
}

export interface Proposal {
  action: ProposalAction;
  args: Record<string, unknown>;
  confidence: number;
  // The ids of the inputs the proposal was derived from (audit trail).
  inputs: string[];
}

export interface Transcript {
  text: string;
  ts: string;
  // The sidecar's OWN flag — a hint only. bob recomputes `addressed` and never
  // trusts this for authority (spec §3.2/§3.3).
  wakeHeard: boolean;
  speakerId?: string;
}

export interface PolicyState {
  // bob#356: the bob-owned device profile. Body actions exist only under
  // `reachy`.
  profile: ReachyProfile;
  // SSR "jarvis" — a string compare in bob, never the sidecar's flag.
  wakeName: string;
  // speakerId → memberId; defaults to empty.
  enrolment: Record<string, string>;
  mute: boolean;
  // Rate-limit state for an unverified speaker's acknowledge (one per minute).
  nowMs: () => number;
  lastAcknowledgeAtMs?: number;
  // bob#356: the room-publication grants (`run`, `cron:<job>`,
  // `discord:<channelId>`) a tool-path `say` is checked
  // against. Empty: no turn may speak in the room.
  roomSpeechOrigins: readonly string[];
}

/** WHO is asking for an action (bob#356 Kern 5). The capability builds this
 *  from runtime state, never from the call's arguments: a tool call carries its
 *  admitted turn's origin, a sidecar proposal carries the transcript policy
 *  reads (for the body's rate limit only — never for speech). */
export type Caller =
  // `origin` undefined: the call is bound to no admitted turn and no
  // runtime-declared session origin (shell/turn-admission.ts `boundOrigin`).
  // `voiceUtterance` is supplied by the capability, from its record of the
  // addressed transcript that opened this voice turn (keyed by the origin's
  // correlationId). It is not read from the call's arguments.
  | { path: "tool"; origin: TurnOrigin | undefined; voiceUtterance?: { addressed: boolean } }
  | { path: "proposal"; transcript: Transcript | null };

/** The body actions (bob#356 delta 1): present only under the `reachy` profile. */
export const BODY_ACTIONS: ReadonlySet<ProposalAction> = new Set(["look", "frame", "acknowledge"]);

/** The room-publication grant string an origin needs, or null when no grant
 *  can name it (a voice origin can never be granted room speech by config). */
export function roomSpeechGrant(origin: TurnOrigin): string | null {
  switch (origin.kind) {
    case "run":
      return "run";
    case "cron":
      return `cron:${origin.job}`;
    case "discord":
      return `discord:${origin.channelId}`;
    default:
      return null;
  }
}

/** The speech gate's caller rule (bob#356 rev 2.1). Returns the refusal reason,
 *  or null when this caller may speak. Readiness, mute, the one-line bound, the
 *  no-memory rule and the audit-before-send are checked around it. */
export function speechCallerRefusal(caller: Caller, state: PolicyState): string | null {
  if (caller.path === "proposal") {
    return "a sidecar proposal cannot speak: free-form proposal speech is off before enrolment";
  }
  const { origin } = caller;
  if (origin === undefined) {
    return "this call is bound to no admitted turn and no runtime-declared run, so it has no origin to grant";
  }
  if (origin.kind === "voice") {
    if (caller.voiceUtterance?.addressed === true) return null;
    return "a voice-origin call needs its own current addressed utterance from this turn";
  }
  const grant = roomSpeechGrant(origin);
  if (grant === null || !state.roomSpeechOrigins.includes(grant)) {
    return `this ${origin.kind} turn has no room-publication grant (reachy roomSpeechOrigins)`;
  }
  return null;
}

import type { TurnOrigin } from "../../shell/turn-origin.js";
import type { OrgEventRecord } from "../observatory/snapshot.js";
import type { ReachyProfile } from "./config.js";
import { characters, editDistance, normalizeSpeech } from "./echo.js";
/** The reachy audit event IS the record the rest of bob emits (observatory). */
export type OrgEvent = OrgEventRecord;

export interface MemoryWrite {
  content: string;
  visibility: "private";
  authorId: string;
  metadata: { speakerId: string };
}

export type Decision =
  | { kind: "drop" }
  | { kind: "none" }
  | { kind: "admitted"; action: string; orgEvent: OrgEvent }
  | { kind: "refused"; action: string; reason: string };

/** The runs of characters that belong to words, each with its end in `text`. A
 *  character belongs when its NFKC form has a letter, a digit or a mark, so a
 *  letter in a circle counts as `normalizeSpeech` counts it. */
function wordRuns(text: string): Array<{ run: string; end: number }> {
  const runs: Array<{ run: string; end: number }> = [];
  let at = 0;
  let run = "";
  for (const character of text) {
    if (/[\p{L}\p{N}\p{M}]/u.test(character.normalize("NFKC"))) {
      run += character;
    } else if (run !== "") {
      runs.push({ run, end: at });
      run = "";
    }
    at += character.length;
  }
  if (run !== "") runs.push({ run, end: at });
  return runs;
}

/** The original text after the wake name, or null when no window matches.
 *
 *  The match runs on the normalized words (the same NFKC, lowercase and
 *  punctuation folding as the echo guard): among all windows of `wakeName`'s
 *  word count within the length-based edit allowance, the one with the fewest
 *  edits, and of those the earliest. The cut is made on the ORIGINAL text at
 *  the end of the window's last original word, skipping the punctuation and
 *  spaces directly after the name; the text keeps its capitals and
 *  punctuation. An empty string means the name was found but nothing follows
 *  it. A normalized word index is not a character offset (`don't` becomes two
 *  normalized words, and NFKC can change lengths), so each normalized word is
 *  mapped back to the original word run it came from. */
export function afterName(text: string, wakeName: string): string | null {
  const name = normalizeSpeech(wakeName).split(" ").filter(Boolean);
  if (name.length === 0) return null;
  const phrase = name.join(" ");
  // The bound, by the normalized phrase's length: 1 edit for four characters or
  // fewer, 2 up to eight, 3 beyond that. It accepts "dervis" for jarvis (two
  // edits) and rejects "travis" (three edits from a six-letter name).
  const maxEdits = phrase.length <= 4 ? 1 : phrase.length <= 8 ? 2 : 3;

  const words: string[] = [];
  // For each normalized word, where its original word run ends in `text`.
  const ends: number[] = [];
  for (const { run, end } of wordRuns(text)) {
    for (const word of normalizeSpeech(run).split(" ").filter(Boolean)) {
      words.push(word);
      ends.push(end);
    }
  }

  let cut: number | undefined;
  let fewest = maxEdits + 1;
  for (let end = name.length; end <= words.length; end++) {
    const edits = editDistance(words.slice(end - name.length, end).join(" "), phrase);
    // Fewer edits wins; on a tie the earliest window stays.
    if (edits < fewest) {
      fewest = edits;
      cut = ends[end - 1];
    }
  }
  if (cut === undefined) return null;
  return text.slice(cut).replace(/^[^\p{L}\p{N}]+/u, "");
}

/** True when a transcript is addressed to the wake name: `afterName` found a
 *  window (an empty rest is still addressed; the voice branch checks it). */
export function addressed(text: string, wakeName: string): boolean {
  return afterName(text, wakeName) !== null;
}

/** `speakerVerified` = speakerId maps to an enrolled member in BOB's enrolment. */
export function speakerVerified(
  speakerId: string | undefined,
  enrolment: Record<string, string>,
): boolean {
  if (!speakerId) return false;
  return Object.hasOwn(enrolment, speakerId);
}

export const ACKNOWLEDGE_MIN_INTERVAL_MS = 60_000;

function orgEvent(
  kind: string,
  summary: string,
  proposal: Proposal,
  state: PolicyState,
  refId?: string,
): OrgEvent {
  const tsMs = state.nowMs();
  return {
    // A UUID, never a time + short suffix: OrgEvent ids must be unique across
    // processes, not just within one (round 4).
    id: `evt_${kind}_${randomUUID()}`,
    kind,
    authorId: "jarvis",
    // The record shape carries no free metadata: the inputs' ids go in targetIds
    // and the proposal's confidence is stated in the summary.
    summary: `${summary} (confidence ${proposal.confidence})`,
    refId,
    targetIds: proposal.inputs,
    createdAt: new Date(tsMs).toISOString(),
    nonce: randomBytes(8).toString("hex"),
    tsMs,
  };
}

/**
 * Decide what to do with a transcript. Returns:
 *   - drop: muted (no event);
 *   - none: not addressed;
 *   - memory: addressed AND verified → a private memory write + its OrgEvent;
 *   - ephemeral: addressed but NOT verified → no write, at most one acknowledge
 *     per minute for that speaker.
 */
export function decideTranscript(
  transcript: Transcript,
  state: PolicyState,
):
  | { kind: "drop" }
  | { kind: "none" }
  | { kind: "memory"; write: MemoryWrite; orgEvent: OrgEvent }
  | { kind: "ephemeral"; orgEvent?: OrgEvent } {
  if (state.mute) return { kind: "drop" };
  if (!addressed(transcript.text, state.wakeName)) return { kind: "none" };

  const verified = speakerVerified(transcript.speakerId, state.enrolment);
  if (verified && transcript.speakerId) {
    const write: MemoryWrite = {
      content: transcript.text,
      visibility: "private",
      authorId: "jarvis",
      metadata: { speakerId: transcript.speakerId },
    };
    return {
      kind: "memory",
      write,
      orgEvent: orgEvent(
        // INTENT, not outcome: the write has not happened yet. A second,
        // correlated event records written/failed (round 5 item 3).
        "reachy.memory.attempt",
        `attempting a private memory write from a verified speaker ${transcript.speakerId}`,
        {
          action: "think",
          args: {},
          confidence: 1,
          inputs: transcript.speakerId ? [transcript.speakerId] : [],
        },
        state,
      ),
    };
  }

  // Addressed but not verified: EPHEMERAL. At most one acknowledge per minute.
  const last = state.lastAcknowledgeAtMs ?? -Infinity;
  if (state.nowMs() - last < ACKNOWLEDGE_MIN_INTERVAL_MS) {
    return { kind: "ephemeral" };
  }
  return {
    kind: "ephemeral",
    orgEvent: orgEvent(
      "reachy.acknowledge",
      "acknowledged an unverified speaker (ephemeral, no memory)",
      { action: "acknowledge", args: {}, confidence: 1, inputs: [] },
      state,
    ),
  };
}

/**
 * Admit ONE action against the policy — the SAME path a proposal and a tool call
 * take (round 2, item 3), told apart by `caller` (bob#356). `answer` and
 * memory-backed speech are OFF in v1 (fail closed); `think` injects no turn;
 * body actions exist only under the `reachy` profile, and `look`/`acknowledge`/
 * `frame` are rate-limited for an unverified speaker — ADMITTING one advances
 * the rate limit, so the next within the minute refuses; speech is admitted only
 * for a caller `speechCallerRefusal` allows. Every admitted action returns
 * exactly one OrgEvent. Readiness and the sidecar-reported mute are the capability's
 * (capability.ts) — this function sees bob's own mute only.
 */
export function admitAction(
  action: ProposalAction,
  args: Record<string, unknown>,
  confidence: number,
  inputs: string[],
  state: PolicyState,
  caller: Caller,
): Decision {
  if (state.mute) return { kind: "drop" };
  // The body's rate limit reads the PROPOSAL's transcript. A tool call has no
  // speaker, so it is rate-limited like an unverified one.
  const transcript = caller.path === "proposal" ? caller.transcript : null;
  const verified = transcript ? speakerVerified(transcript.speakerId, state.enrolment) : false;
  const proposal: Proposal = { action, args, confidence, inputs };

  // v1: NO speech action accepts a memory reference — and `ask` IS speech (round 6
  // item 2), so an `ask` proposal carrying a memory input is refused, never sent
  // as a `say`.
  const isSpeech = action === "say" || action === "ask";
  if (action === "answer" || (isSpeech && inputs.length > 0)) {
    return { kind: "refused", action, reason: "memory-backed speech is off in v1 (fail closed)" };
  }
  if (action === "think") return { kind: "refused", action, reason: "think injects no turn in S3" };
  if (action === "ignore") return { kind: "none" };
  if (BODY_ACTIONS.has(action) && state.profile !== "reachy") {
    return {
      kind: "refused",
      action,
      reason: `body actions are absent under the ${state.profile} profile`,
    };
  }
  if (isSpeech) {
    const refusal = speechCallerRefusal(caller, state);
    if (refusal !== null) return { kind: "refused", action, reason: refusal };
    // bob#356 V2b: of the lines that the schema takes (500 characters at most),
    // a voice turn speaks only a short one; the reason names the limit so the
    // model can say the same thing shorter. No other caller has this limit.
    const text = typeof args.text === "string" ? args.text : "";
    if (
      caller.path === "tool" &&
      caller.origin?.kind === "voice" &&
      characters(text).length > VOICE_SPEECH_MAX_CHARS
    ) {
      return {
        kind: "refused",
        action,
        reason: `a voice turn speaks at most ${VOICE_SPEECH_MAX_CHARS} characters; say it shorter`,
      };
    }
  }
  if (
    action === "look" ||
    action === "acknowledge" ||
    action === "frame" ||
    action === "say" ||
    action === "ask"
  ) {
    if (!verified && (action === "look" || action === "acknowledge" || action === "frame")) {
      const last = state.lastAcknowledgeAtMs ?? -Infinity;
      if (state.nowMs() - last < ACKNOWLEDGE_MIN_INTERVAL_MS) {
        return {
          kind: "refused",
          action,
          reason: "unverified speaker, already acknowledged within the minute",
        };
      }
      state.lastAcknowledgeAtMs = state.nowMs();
    }
    const kind =
      action === "look"
        ? "reachy.look"
        : action === "acknowledge"
          ? "reachy.acknowledge"
          : action === "frame"
            ? "reachy.frame"
            : action === "say"
              ? "reachy.say"
              : "reachy.ask";
    return {
      kind: "admitted",
      action,
      orgEvent: orgEvent(kind, `admitted ${action}`, proposal, state),
    };
  }
  return { kind: "none" };
}

/** Decide a proposal — a thin wrapper over `admitAction`, which the tools also use. */
export function decideProposal(
  proposal: Proposal,
  state: PolicyState,
  transcript: Transcript | null,
): Decision {
  return admitAction(proposal.action, proposal.args, proposal.confidence, proposal.inputs, state, {
    path: "proposal",
    transcript,
  });
}
