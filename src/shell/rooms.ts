// bob#613: the rooms a turn can come from, in one table. The memory note (`memory-source.ts`),
// Flair's share refusal (`flair/capability.ts`), the Google broker's check for private answers
// (`google-broker/core.ts`), the tool admission gate (`tool-admission.ts`) and the session of a
// turn (`persistent.ts`) read it. A kind added to `TurnOrigin` without a room does not compile.
//
// Types only are imported here: `memory-source.ts` and `tool-admission.ts` read
// this module, so a value import back would be a cycle.

import type { MemoryLabel, MemoryPath, MemoryVia } from "./memory-source.js";

/** Where a turn came from, as the answers below care about it. */
export type Room =
  | "channel"
  | "dm"
  | "mail"
  | "job"
  | "run"
  | "launch"
  | "voice"
  | "talk"
  | "unknown";

/** What each place answers for a room. */
export interface RoomRow {
  /** Two fields of the note beside a memory (`memorySource`, which decides the author itself).
   *  Without a `via` the note has none. */
  readonly via: MemoryVia | undefined;
  readonly label: MemoryLabel;
  /** What Flair's `share: true` is refused with, or undefined when sharing is allowed. */
  readonly shareRefusal: string | undefined;
  /** Whether the Google broker takes a question from this room at all (`isPrivate`). */
  readonly privateAnswers: boolean;
  /** The only tools that the tool admission gate lets through, or undefined when it lets all
   *  through. Other limits, such as the agent's `tools.allow`, are not in this table. */
  readonly tools: readonly string[] | undefined;
  /** The line that tells the model where it is, or undefined when it is not told. */
  readonly told: string | undefined;
}

/** The room of a turn's origin, or of a memory's path. */
export function roomOf(path: MemoryPath | undefined): Room {
  if (!path) return "unknown";
  switch (path.kind) {
    case "discord":
      // Without a server id the message is a direct one (turn-origin.ts).
      return path.guildId !== undefined ? "channel" : "dm";
    case "mail":
      return "mail";
    case "cron":
      return "job";
    case "run":
      return "run";
    case "launch":
      return "launch";
    case "voice":
      return "voice";
    case "talk":
      return "talk";
    default: {
      // A kind of `TurnOrigin` or `MemoryPath` with no room above does not compile here. At run
      // time a kind that bob does not know is treated like no path at all.
      const unroomed: never = path;
      void unroomed;
      return "unknown";
    }
  }
}

/** The tools a voice turn may reach (bob#356 rev 2.1 D1). */
export const VOICE_TOOL_ALLOWLIST: readonly string[] = Object.freeze(["reachy_say"]);

const CANNOT_TELL = "bob cannot tell where this turn came from";

/** Every room has a row: a `Room` left out here does not compile. */
export const ROOMS: Readonly<Record<Room, RoomRow>> = Object.freeze({
  channel: Object.freeze({
    via: "channel",
    label: "office",
    shareRefusal: undefined,
    privateAnswers: false,
    tools: undefined,
    told: "You are in a Discord server channel or thread. Everybody who can read it can read your replies, not only the person who writes to you.",
  }),
  dm: Object.freeze({
    via: "dm",
    label: "office",
    shareRefusal: "this turn came from a Discord message outside a server (a direct message)",
    privateAnswers: false,
    tools: undefined,
    told: "You are in a direct message on Discord, not in a server channel. Its members can read your replies.",
  }),
  mail: Object.freeze({
    via: "mail",
    label: "office",
    shareRefusal: "this turn came from a mail",
    privateAnswers: false,
    tools: undefined,
    told: undefined,
  }),
  job: Object.freeze({
    via: "job",
    label: "office",
    shareRefusal: undefined,
    privateAnswers: false,
    tools: undefined,
    told: undefined,
  }),
  run: Object.freeze({
    via: "run",
    label: "office",
    shareRefusal: undefined,
    privateAnswers: false,
    tools: undefined,
    told: undefined,
  }),
  launch: Object.freeze({
    via: "run",
    label: "office",
    shareRefusal: CANNOT_TELL,
    privateAnswers: false,
    tools: undefined,
    told: undefined,
  }),
  voice: Object.freeze({
    via: "voice",
    label: "private",
    shareRefusal: "this turn came from the microphone",
    privateAnswers: false,
    tools: VOICE_TOOL_ALLOWLIST,
    told: "Somebody in the room spoke to you, and you do not know who. Answer with one call of reachy_say, also when you refuse or do not know: text outside that call is heard by nobody. It is your only tool here, and you can store nothing. Everybody who is near can hear what you say.",
  }),
  talk: Object.freeze({
    via: undefined,
    label: "private",
    shareRefusal: CANNOT_TELL,
    privateAnswers: true,
    tools: undefined,
    told: undefined,
  }),
  unknown: Object.freeze({
    via: undefined,
    label: "private",
    shareRefusal: CANNOT_TELL,
    privateAnswers: false,
    tools: undefined,
    told: undefined,
  }),
});
