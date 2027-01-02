// reachy/wire.ts — the ONE wire shape for the sidecar's inbound JSON lines, and
// its validation. Decoding happens HERE, before policy: a line that does not match
// the schema is MALFORMED, not thrown into the handler. The socket client skips
// blank lines (spaces and tabs). On a ready link with bob's mute and the sidecar-reported
// mute both off, the caller logs the reason for a malformed NON-health line
// delivered to the decoder and attempts a `reachy.malformed` audit (the write can
// fail); a malformed health line (`protocol` set) fails the link instead
// (`reachy.link.refused`). A line dropped by either mute, or one that arrives
// before the handshake, gets neither that audit attempt nor that log line. The
// reasons name fields or a fixed label, not a value from the line.
//
// Line shape (spec §3.2) — one JSON object per line, `type` plus the payload at
// the top level:
//   {"type":"transcript","text":…,"ts":…,"wakeHeard":bool,"speakerId"?:id}
//     (bob#356 V2a: text, timing and speakerId are BOUNDED; the text is ONE line,
//     so a CR or LF is malformed; the failure reason names each failed field,
//     including speakerId)
//   {"type":"proposal","action":…,"args":{…},"confidence":num,"inputs":[id]}
//   {"type":"presence","count":n,"known":[id]}
//   {"type":"playback","playbackId":"play_…","phase":"started|ended|failed|cancelled"}
//     (bob#356 V2b: the sidecar's report for a `say` bob sent on this
//     connection; strict, no other field)
//   {"type":"health","protocol":"reachy-voice/2",…}   (bob#356, below)
//
// bob#356 — the `reachy-voice/2` handshake. On every connection bob first
// sends ONE control command, `configure`, carrying the protocol, bob's profile,
// bob's wake name, a fresh configuration generation and bob's `voice.capture`.
// The sidecar answers with a strict health line that must repeat the profile,
// wake name and generation exactly and carry the exact version bob pins
// (`config.sidecarVersion`). Until that health line is accepted, the
// connection carries control/status traffic only: bob sends no action.
//
// bob#356 V2b — health is judged in TWO parts. The MOUTH check
// (`checkMouthHealth`) refuses the link: a failure disconnects and attempts an
// alarm, retrying that reason after a failed write. The EARS check
// (`checkEarsHealth`) refuses capture only: the capability drops transcripts
// and the mouth continues.

import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { ReachyProfile } from "./config.js";
import { isValidProposal, type PolicyState, type Proposal, type Transcript } from "./policy.js";

/** The wire protocol bob speaks. A sidecar on any other protocol (`reachy-voice/1`
 *  included) is refused. */
export const VOICE_PROTOCOL = "reachy-voice/2";

/** The sidecar's wake-detection mode, as it ASSERTS it (bob#356 NEW-9: the mode
 *  gates no authority; bob's own name compare stays the gate). Each mode fixes
 *  what the trained-artifact fields may say (`checkEarsHealth`):
 *   - `off`: no ears at all — no capture, no wake model, no speech-to-text
 *     (V1). No trained artifact is reported: both fields null.
 *   - `gate-only`: the name gate on transcripts while a model TRAINS (V2). It
 *     carries no matching trained artifact: one for this name means training
 *     is done, and an always-transcribing gate must not outlive it.
 *   - `trained`: a trained wake model for this exact name (V2): the phrase is
 *     the wake name and the model hash is present. */
export const WAKE_MODES = ["off", "gate-only", "trained"] as const;
export type WakeMode = (typeof WAKE_MODES)[number];

/** bob#356 V2b: the ears states a sidecar reports in `ears.state`. */
export const EARS_STATES = ["off", "listening", "playing", "error"] as const;
export type EarsState = (typeof EARS_STATES)[number];

/** bob#356 V2b: the fixed codes `ears.code` may carry; `error` iff a code. */
export const EARS_CODES = [
  "VOICE_DEVICE_UNAVAILABLE",
  "VOICE_MIC_PERMISSION_REQUIRED",
  "VOICE_CAPTURE_INCONCLUSIVE",
  "VOICE_WAKE_MODEL_MISMATCH",
  "VOICE_MODEL_UNAVAILABLE",
  "VOICE_PLAYBACK_UNCERTAIN",
  "VOICE_MUTE_UNREADABLE",
] as const;
export type EarsCode = (typeof EARS_CODES)[number];

const SHA256_PATTERN = "^[0-9a-f]{64}$";

const TRANSCRIPT_LINE = Type.Object(
  {
    type: Type.Literal("transcript"),
    // The transcript is untrusted text from the room: bounded, ONE line.
    text: Type.String({ minLength: 1, maxLength: 4096, pattern: "^[^\\r\\n]+$" }),
    // Timing is carried, not trusted: a bounded opaque timestamp string.
    ts: Type.String({ minLength: 1, maxLength: 64 }),
    wakeHeard: Type.Boolean(),
    speakerId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  },
  // A trust boundary is STRICT: an unknown field is malformed (round 3 item 4).
  { additionalProperties: false },
);
const PRESENCE_LINE = Type.Object(
  {
    type: Type.Literal("presence"),
    count: Type.Integer(),
    known: Type.Array(Type.String()),
  },
  // Strict outer envelope: an unknown field is malformed (round 4 item 3).
  { additionalProperties: false },
);
// The proposal envelope is strict too. `args` is deliberately open — the policy
// owns the per-action argument shape (`isValidProposal`), not the wire.
const PROPOSAL_LINE = Type.Object(
  {
    type: Type.Literal("proposal"),
    action: Type.String(),
    args: Type.Unknown(),
    confidence: Type.Number(),
    inputs: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);
// bob#356 V2b: the EARS fields and their strict schema, the second of the two.
// Their values are judged by `checkEarsHealth`, never by the mouth.
const EARS_OBJECT = Type.Object(
  {
    state: Type.Union([
      Type.Literal("off"),
      Type.Literal("listening"),
      Type.Literal("playing"),
      Type.Literal("error"),
    ]),
    code: Type.Union([
      Type.Literal("VOICE_DEVICE_UNAVAILABLE"),
      Type.Literal("VOICE_MIC_PERMISSION_REQUIRED"),
      Type.Literal("VOICE_CAPTURE_INCONCLUSIVE"),
      Type.Literal("VOICE_WAKE_MODEL_MISMATCH"),
      Type.Literal("VOICE_MODEL_UNAVAILABLE"),
      Type.Literal("VOICE_PLAYBACK_UNCERTAIN"),
      Type.Literal("VOICE_MUTE_UNREADABLE"),
      Type.Null(),
    ]),
    // The sha256 of the installed speech-to-text model; null with capture off.
    sttModelHash: Type.Union([Type.String({ pattern: SHA256_PATTERN }), Type.Null()]),
  },
  { additionalProperties: false },
);
const EARS_FIELDS = {
  // The capture the sidecar reports. bob's configured `voice.capture` decides
  // capture on or off; this value is compared only to raise an ears refusal.
  capture: Type.Boolean(),
  mode: Type.Union([Type.Literal("off"), Type.Literal("gate-only"), Type.Literal("trained")]),
  // The name the installed wake model was trained for, and that model's
  // sha256 — null when there is none.
  trainedPhrase: Type.Union([Type.String({ minLength: 1, maxLength: 32 }), Type.Null()]),
  modelHash: Type.Union([Type.String({ pattern: SHA256_PATTERN }), Type.Null()]),
  ears: EARS_OBJECT,
};
export const EARS_HEALTH = Type.Object(EARS_FIELDS, { additionalProperties: false });
export type EarsHealth = Static<typeof EARS_HEALTH>;
type EarsKey = keyof typeof EARS_FIELDS;
const EARS_KEYS = Object.keys(EARS_FIELDS) as EarsKey[];

// bob#356: the strict `reachy-voice/2` health line: the ENVELOPE and the MOUTH
// schema. Its top-level keys are the union of the mouth keys, the ears keys and
// the OPTIONAL `replayEnd` (the stub's end-of-replay marker); any other key is
// malformed. Every mouth field is REQUIRED on every health line, ears
// transitions included (a legacy `{type:"health",ok:true}` is malformed), and
// every mouth string and number is bounded. `ok` is the MOUTH's status. The
// ears keys are optional here: a missing or malformed ears value fails the
// ears check, not the envelope.
export const HEALTH_LINE = Type.Object(
  {
    type: Type.Literal("health"),
    protocol: Type.Literal(VOICE_PROTOCOL),
    version: Type.String({ minLength: 1, maxLength: 64 }),
    profile: Type.Union([Type.Literal("voice"), Type.Literal("reachy")]),
    // The configuration generation bob pushed on THIS connection.
    generation: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    wakeName: Type.String({ minLength: 1, maxLength: 32 }),
    // The mute the sidecar REPORTS. The mouth-only sidecar does not read the
    // hardware switch: it reports its operator's `--device-mute` setting.
    muted: Type.Boolean(),
    ok: Type.Boolean(),
    replayEnd: Type.Optional(Type.Boolean()),
    capture: Type.Optional(Type.Unknown()),
    mode: Type.Optional(Type.Unknown()),
    trainedPhrase: Type.Optional(Type.Unknown()),
    modelHash: Type.Optional(Type.Unknown()),
    ears: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);
export type SidecarHealth = Static<typeof HEALTH_LINE>;

export type DecodedLine =
  | { kind: "transcript"; transcript: Transcript }
  | { kind: "proposal"; proposal: Proposal }
  | { kind: "presence"; presence: { count: number; known: string[] } }
  | { kind: "playback"; playback: { playbackId: string; phase: PlaybackPhase } }
  | { kind: "health"; health: SidecarHealth }
  // `protocol: true` marks a health line that failed the strict schema: a
  // handshake failure (disconnect and an attempted alarm), not a per-line audit.
  | { kind: "malformed"; reason: string; protocol?: true };

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** The field NAMES a transcript line failed, for a bounded, content-free reason. */
function transcriptFieldFailures(obj: Record<string, unknown>): string[] {
  const bad: string[] = [];
  if (typeof obj.text !== "string" || obj.text.length < 1 || obj.text.length > 4096) {
    bad.push("text");
  } else if (/[\r\n]/.test(obj.text)) {
    bad.push("text");
  }
  if (typeof obj.ts !== "string" || obj.ts.length < 1 || obj.ts.length > 64) bad.push("ts");
  if (typeof obj.wakeHeard !== "boolean") bad.push("wakeHeard");
  if (obj.speakerId !== undefined) {
    const id = obj.speakerId;
    if (typeof id !== "string" || id.length < 1 || id.length > 128) bad.push("speakerId");
  }
  const known = new Set(["type", "text", "ts", "wakeHeard", "speakerId"]);
  if (Object.keys(obj).some((key) => !known.has(key))) bad.push("unknown field");
  // The type literal itself is checked before this runs; keep a nonempty reason.
  return bad.length > 0 ? bad : ["type"];
}

/** What the socket client hands the decoder for a line over the 64 KiB bound,
 *  in place of the line's content. A wire line is parsed JSON or a raw string,
 *  so it does not equal this symbol. */
export const OVERSIZED_LINE: unique symbol = Symbol("reachy.oversized-line");

/** The fixed reason for a line whose `type` is missing or not one bob knows. */
export const UNRECOGNISED_LINE_REASON =
  "unrecognised line type (not transcript, proposal, presence, playback or health)";

/** The phases a playback line may carry (bob#356 V2b). The sidecar tries to
 *  send them for a say with a valid id while its link stays capture-on:
 *  `started` (the speaker tells the loop right before it tries the first
 *  write; the line goes out when the loop gets to it), and then one `ended`,
 *  `failed` or `cancelled`. A line can fail after `started` without having
 *  sounded; one that fails before it gets its `failed` alone. The sidecar does
 *  not send `cancelled` yet. */
export const PLAYBACK_PHASES = ["started", "ended", "failed", "cancelled"] as const;
export type PlaybackPhase = (typeof PLAYBACK_PHASES)[number];

/** The id form bob issues for a `say` (`play_` and a UUID). A playback line
 *  whose id is any other shape is malformed. */
export const PLAYBACK_ID_PATTERN =
  "^play_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

const PLAYBACK_LINE = Type.Object(
  {
    type: Type.Literal("playback"),
    playbackId: Type.String({ pattern: PLAYBACK_ID_PATTERN }),
    phase: Type.Union([
      Type.Literal("started"),
      Type.Literal("ended"),
      Type.Literal("failed"),
      Type.Literal("cancelled"),
    ]),
  },
  // The line carries nothing else: an extra field is malformed.
  { additionalProperties: false },
);

/** Decode one line (a raw string or an already-parsed object) into a DecodedLine. */
export function decodeLine(raw: unknown): DecodedLine {
  if (raw === OVERSIZED_LINE) return { kind: "malformed", reason: "line exceeds the 64 KiB bound" };
  const line = typeof raw === "string" ? safeJson(raw) : raw;
  if (line === null || typeof line !== "object")
    return { kind: "malformed", reason: "not a JSON object" };
  const obj = line as Record<string, unknown>;
  const type = obj.type;
  if (type === "transcript" && Value.Check(TRANSCRIPT_LINE, obj)) {
    return {
      kind: "transcript",
      transcript: {
        text: obj.text as string,
        ts: obj.ts as string,
        wakeHeard: obj.wakeHeard as boolean,
        speakerId: (obj.speakerId as string | undefined) ?? undefined,
      },
    };
  }
  if (type === "transcript") {
    // Name each field that failed, not the room's text.
    return {
      kind: "malformed",
      reason: `transcript line failed its schema (${transcriptFieldFailures(obj).join(", ")})`,
    };
  }
  if (type === "proposal" && Value.Check(PROPOSAL_LINE, obj)) {
    const proposal = {
      action: obj.action,
      args: obj.args,
      confidence: obj.confidence,
      inputs: obj.inputs,
    };
    if (isValidProposal(proposal)) return { kind: "proposal", proposal: proposal as Proposal };
    return {
      kind: "malformed",
      reason: "proposal failed the typed schema (prose or out-of-enum action)",
    };
  }
  if (type === "presence" && Value.Check(PRESENCE_LINE, obj)) {
    return {
      kind: "presence",
      presence: { count: obj.count as number, known: obj.known as string[] },
    };
  }
  if (type === "playback" && Value.Check(PLAYBACK_LINE, obj)) {
    return {
      kind: "playback",
      playback: { playbackId: obj.playbackId as string, phase: obj.phase as PlaybackPhase },
    };
  }
  if (type === "health") {
    if (Value.Check(HEALTH_LINE, obj)) return { kind: "health", health: obj as SidecarHealth };
    // Content-free: name the protocol failure, never echo the sidecar's values.
    return {
      kind: "malformed",
      reason: `health line is not ${VOICE_PROTOCOL} (a missing, unknown or out-of-bounds field)`,
      protocol: true,
    };
  }
  // Content-free: a known type that failed its schema is named by that type;
  // another `type`, or none, gets the fixed reason, and no value from the line is copied
  // into the reason, the log or the audit.
  if (type === "proposal" || type === "presence" || type === "playback")
    return { kind: "malformed", reason: `${type} line failed its schema` };
  return { kind: "malformed", reason: UNRECOGNISED_LINE_REASON };
}

/** What bob expects the sidecar to repeat on this connection. */
export interface HandshakeExpectation {
  version: string;
  profile: ReachyProfile;
  wakeName: string;
  generation: number;
  /** bob's configured `voice.capture` (bob#356 V2b). It decides capture on or
   *  off; the sidecar's reported `capture` is compared with it. */
  capture: boolean;
  /** The model pins (`reachy.wakeModelSha256`, `reachy.sttModelSha256`),
   *  compared only when `capture` is on. */
  wakeModelSha256?: string;
  sttModelSha256?: string;
}

/** The control command bob sends first on every connection (bob#356). */
export function configureArgs(expect: HandshakeExpectation): Record<string, unknown> {
  return {
    protocol: VOICE_PROTOCOL,
    profile: expect.profile,
    wakeName: expect.wakeName,
    generation: expect.generation,
    capture: expect.capture,
  };
}

/**
 * The MOUTH check (a link refusal): compare a decoded health line with what bob
 * pushed. Returns the NAMES of the fields that do not match (never the
 * sidecar's values, so the alarm stays bounded and content-free); an empty
 * list is a match. Version, profile, wake name and generation must equal bob's
 * EXACTLY (the sidecar can neither downgrade nor upgrade the profile), and `ok`
 * must be true.
 */
export function checkMouthHealth(health: SidecarHealth, expect: HandshakeExpectation): string[] {
  const bad: string[] = [];
  if (health.version !== expect.version) bad.push("version");
  if (health.profile !== expect.profile) bad.push("profile");
  if (health.wakeName !== expect.wakeName) bad.push("wakeName");
  if (health.generation !== expect.generation) bad.push("generation");
  if (health.ok !== true) bad.push("ok");
  return bad;
}

/** One failed ears field: the field's name and a fixed rule label. */
export interface EarsFailure {
  field: string;
  rule: string;
}

/** The bounded, content-free label of an ears failure. */
export function earsFailureLabel(failure: EarsFailure): string {
  return `${failure.field} (${failure.rule})`;
}

/**
 * The EARS check (a capture refusal, never a link refusal). Returns each failed
 * ears field with a fixed rule label (never the sidecar's values); an empty
 * list passes. Each ears field must match its strict schema; when one does not,
 * the schema failures are returned alone. Then:
 *   - the reported `capture` equals bob's configured `capture`;
 *   - `ears.state` is `error` iff `ears.code` is set;
 *   - the trained artifact is a PAIR: phrase and hash are both null or both
 *     set; `off` reports no artifact; `gate-only` reports no artifact for THIS
 *     name; `trained` reports exactly this name's artifact (see WAKE_MODES);
 *   - capture off: `ears.state` is `off` and `ears.sttModelHash` is null, and
 *     no pin is compared;
 *   - capture on: `gate-only` fails, `off` needs a code, `ears.sttModelHash`
 *     is set and equals `sttModelSha256`, and a `trained` model's hash equals
 *     `wakeModelSha256`. An unset pin fails the comparison.
 */
export function checkEarsHealth(
  health: SidecarHealth,
  expect: HandshakeExpectation,
): EarsFailure[] {
  const line = health as Record<string, unknown>;
  const malformed = EARS_KEYS.filter((key) => !Value.Check(EARS_FIELDS[key], line[key]));
  if (malformed.length > 0)
    return malformed.map((field) => ({ field, rule: "missing or malformed" }));
  const ears = line as unknown as EarsHealth;
  const bad: EarsFailure[] = [];
  if (ears.capture !== expect.capture) {
    bad.push({ field: "capture", rule: "differs from bob's voice.capture" });
  }
  if ((ears.ears.state === "error") !== (ears.ears.code !== null)) {
    bad.push({ field: "ears.code", rule: "error iff a code" });
  }
  if ((ears.trainedPhrase === null) !== (ears.modelHash === null)) {
    bad.push({ field: "trainedPhrase", rule: "pair with modelHash" });
  } else if (ears.mode === "off") {
    if (ears.trainedPhrase !== null) bad.push({ field: "trainedPhrase", rule: "mode off" });
  } else if (ears.mode === "gate-only") {
    if (ears.trainedPhrase === expect.wakeName) {
      bad.push({ field: "trainedPhrase", rule: "mode gate-only" });
    }
  } else {
    if (ears.trainedPhrase !== expect.wakeName)
      bad.push({ field: "trainedPhrase", rule: "mode trained" });
    if (ears.modelHash === null) bad.push({ field: "modelHash", rule: "mode trained" });
  }
  if (!expect.capture) {
    if (ears.ears.state !== "off")
      bad.push({ field: "ears.state", rule: "not off with capture off" });
    if (ears.ears.sttModelHash !== null) {
      bad.push({ field: "ears.sttModelHash", rule: "set with capture off" });
    }
    return bad;
  }
  if (ears.mode === "gate-only") bad.push({ field: "mode", rule: "gate-only with capture on" });
  if (ears.mode === "off" && ears.ears.code === null) {
    bad.push({ field: "mode", rule: "off without a code with capture on" });
  }
  if (ears.ears.sttModelHash === null) {
    bad.push({ field: "ears.sttModelHash", rule: "null with capture on" });
  } else if (ears.ears.sttModelHash !== expect.sttModelSha256) {
    bad.push({ field: "ears.sttModelHash", rule: "differs from the sttModelSha256 pin" });
  }
  if (
    ears.mode === "trained" &&
    ears.modelHash !== null &&
    ears.modelHash !== expect.wakeModelSha256
  ) {
    bad.push({ field: "modelHash", rule: "differs from the wakeModelSha256 pin" });
  }
  return bad;
}

export { type PolicyState, Type };
