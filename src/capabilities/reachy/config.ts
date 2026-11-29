// reachy/config.ts — the config surface for the `reachy` capability (spec §3.1).
//
// The extension reads its RESOLVED config from one env var the Bob loader sets
// (BOB_CAP_REACHY, a JSON blob) — config only, never a secret. The capability
// holds no keys OF ITS OWN, but its Flair client's signer reads the agent key
// file (see index.ts) to sign Flair requests, and it talks to the sidecar only
// through the socket. The sidecar runs as its own OS user (bob#356 V1; see
// sidecar/reachy-voice/RUNBOOK.md) — bob never launches it.
//
// bob#356 V1: the device PROFILE and the wake name are BOB-OWNED. The sidecar
// reports both in its `reachy-voice/2` health, and a report that differs from
// this config disconnects and attempts an alarm, retrying that reason after a
// failed write. The wake name comes from the agent's `voice.wakeName`
// (capability-loader.ts projects it here); a `reachy:` block cannot set it.
// bob#356 V2b: so does `capture`, from `voice.capture`, which accepts only
// false in this release (`assertVoiceCaptureOff`).

import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

export const CONFIG_ENV_VAR = "BOB_CAP_REACHY";

/** `voice` registers speaker/status tools; `reachy` also registers look/frame. */
export const PROFILES = ["voice", "reachy"] as const;
export type ReachyProfile = (typeof PROFILES)[number];
export const DEFAULT_PROFILE: ReachyProfile = "voice";

/** The tools each profile registers (bob#356 delta 1): one capability, the
 *  body tools only under `reachy`. The manifest declares the union and this
 *  map; the capability registers exactly the profile's row. */
export const PROFILE_TOOLS: Readonly<Record<ReachyProfile, readonly string[]>> = Object.freeze({
  voice: Object.freeze(["reachy_say", "reachy_state"]),
  reachy: Object.freeze(["reachy_look", "reachy_say", "reachy_state", "reachy_frame"]),
});

/** The default wake name (the class name), used when `voice.wakeName` is unset. */
export const DEFAULT_WAKE_NAME = "jarvis";

/** The SHAPE of a wake name bob will push to the sidecar: lowercase letters, a
 *  single space or hyphen between words, 2–32 characters. The setter-time rules
 *  (2–3 syllables, a word-frequency exclusion, distance from other local agents'
 *  names) belong to `bob onboard` / `bob voice name`, which V1 does not ship. */
export const WAKE_NAME_PATTERN = "^[a-z]+(?:[ -][a-z]+)*$";
export const WAKE_NAME_SCHEMA = Type.String({
  minLength: 2,
  maxLength: 32,
  pattern: WAKE_NAME_PATTERN,
  description: "Wake name, bob-owned (voice.wakeName).",
});

/** One room-publication grant (bob#356 Kern 5): the authenticated turn origins
 *  whose `reachy_say` call may speak in the room without a transcript. Each is
 *  an EXACT origin: `run` (an operator's run), `cron:<job>` or
 *  `discord:<channelId>`. A `voice` origin can never be granted here. */
export const ROOM_SPEECH_GRANT_PATTERN = "^(?:run|cron:[a-z0-9_-]{1,64}|discord:[0-9]{1,20})$";

/** bob#356 V2b: the named refusal for any `voice.capture` other than false. */
export const VOICE_CAPTURE_UNSUPPORTED =
  "VOICE_CAPTURE_UNSUPPORTED: voice.capture accepts only false in this release (capture stays off)";

/** Refuse a `capture` value other than false (absent is false). */
export function assertVoiceCaptureOff(value: unknown): void {
  if (value !== undefined && value !== false) throw new Error(VOICE_CAPTURE_UNSUPPORTED);
}

const SHA256_PIN = Type.String({ pattern: "^[0-9a-f]{64}$" });

export const CONFIG_SCHEMA = Type.Object(
  {
    // Path to the sidecar's UNIX socket.
    socket: Type.String({ minLength: 1, description: "UNIX socket the sidecar listens on." }),
    // Exact pin of the sidecar's version: `health.version` must equal it.
    sidecarVersion: Type.String({ minLength: 1, description: "Exact sidecar version pin." }),
    // bob#356: the device profile. Omitted means `voice`; any other value is
    // refused by this schema whenever bob loads the capability (resolution
    // and extension load). A capability the override layer disables is not
    // loaded, so its block is not validated.
    profile: Type.Optional(
      Type.Union([Type.Literal("voice"), Type.Literal("reachy")], {
        description: "Device profile: voice (speaker/status tools) or reachy (also look/frame).",
      }),
    ),
    // The wake name — bob-owned, projected from `voice.wakeName`. A string
    // compare in bob, never the sidecar's flag.
    wakeName: Type.Optional(WAKE_NAME_SCHEMA),
    // bob#356 V2b: bob-owned, projected from `voice.capture`; only false.
    capture: Type.Optional(Type.Literal(false)),
    // bob#356 V2b: the wake and speech-to-text model pins (sha256), compared
    // with the sidecar's `modelHash` and `ears.sttModelHash` only when capture
    // is on.
    wakeModelSha256: Type.Optional(SHA256_PIN),
    sttModelSha256: Type.Optional(SHA256_PIN),
    // Bob's own mute: no sidecar connection, no transcripts, no proposals, no
    // speech. The sidecar-reported mute is ORed with it.
    mute: Type.Optional(Type.Boolean({ description: "Bob mute: drop every event." })),
    // bob#356: which authenticated turn origins may speak in the room through
    // `reachy_say` without a transcript. Empty by default: no tool-path speech
    // until an operator grants it.
    roomSpeechOrigins: Type.Optional(
      Type.Array(Type.String({ pattern: ROOM_SPEECH_GRANT_PATTERN }), {
        maxItems: 64,
        description:
          "V1 speech origins: run, cron:<job>, discord:<id>. Mail speech is V2; V1 mail has no bound origin.",
      }),
    ),
    // BOB-OWNED enrolment: speakerId → memberId; defaults to empty.
    // The V1 sidecar emits no transcripts.
    enrolledSpeakers: Type.Optional(
      Type.Record(Type.String(), Type.String(), {
        description:
          "BOB-owned speakerId → memberId map; defaults to empty. The V1 sidecar emits no transcripts.",
      }),
    ),
  },
  { additionalProperties: false },
);

export type ReachyCapabilityConfigInput = Static<typeof CONFIG_SCHEMA>;

/** The config with every default applied: what the capability runs on. */
export interface ReachyCapabilityConfig {
  socket: string;
  sidecarVersion: string;
  profile: ReachyProfile;
  wakeName: string;
  capture: false;
  wakeModelSha256?: string;
  sttModelSha256?: string;
  mute: boolean;
  roomSpeechOrigins: string[];
  enrolledSpeakers: Record<string, string>;
}

export function assertV1SpeechOrigins(config: unknown): void {
  if (config === null || typeof config !== "object") return;
  const origins = (config as Record<string, unknown>).roomSpeechOrigins;
  if (
    Array.isArray(origins) &&
    origins.some((v) => typeof v === "string" && v.startsWith("mail:"))
  ) {
    throw new Error(
      "REACHY_V1_MAIL_SPEECH_UNSUPPORTED: mail speech is V2; V1 mail has no bound origin",
    );
  }
}

/** Validate a config block and apply the defaults. Throws, naming the field. */
export function parseConfig(parsed: unknown): ReachyCapabilityConfig {
  assertV1SpeechOrigins(parsed);
  if (parsed !== null && typeof parsed === "object") {
    assertVoiceCaptureOff((parsed as Record<string, unknown>).capture);
  }
  if (!Value.Check(CONFIG_SCHEMA, parsed)) {
    const first = [...Value.Errors(CONFIG_SCHEMA, parsed)][0];
    const where = first?.instancePath ? ` (at ${first.instancePath})` : "";
    throw new Error(
      `reachy capability: config is invalid${where}: ${first?.message ?? "schema check failed"}`,
    );
  }
  const c = parsed as ReachyCapabilityConfigInput;
  return {
    socket: c.socket,
    sidecarVersion: c.sidecarVersion,
    profile: c.profile ?? DEFAULT_PROFILE,
    wakeName: c.wakeName ?? DEFAULT_WAKE_NAME,
    capture: false,
    ...(c.wakeModelSha256 !== undefined ? { wakeModelSha256: c.wakeModelSha256 } : {}),
    ...(c.sttModelSha256 !== undefined ? { sttModelSha256: c.sttModelSha256 } : {}),
    mute: c.mute ?? false,
    roomSpeechOrigins: [...(c.roomSpeechOrigins ?? [])],
    enrolledSpeakers: { ...(c.enrolledSpeakers ?? {}) },
  };
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ReachyCapabilityConfig {
  const raw = env[CONFIG_ENV_VAR];
  if (!raw || raw.trim() === "") {
    throw new Error(
      `reachy capability: ${CONFIG_ENV_VAR} is not set — Bob's loader must provide the resolved config block.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`reachy capability: ${CONFIG_ENV_VAR} is not valid JSON.`);
  }
  return parseConfig(parsed);
}
