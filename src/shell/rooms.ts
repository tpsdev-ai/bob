// bob#613: the rooms a turn can come from, in ONE table.
//
// Four places decide by the kind of place a turn came from: the memory note
// (`memory-source.ts`), Flair's share refusal (`flair/capability.ts`), the
// Google broker's private-answers check (`google-broker/core.ts`) and the tool
// admission gate (`tool-admission.ts`). Each reads this table, so a kind added
// to `TurnOrigin` without a room is a compile error in one place, not a
// question four people have to remember.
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
  /** The note bob writes beside a memory of this room (`memorySource`); undefined when it
   *  writes none. The author depends on the message too and stays in `memorySource`. */
  readonly via: MemoryVia | undefined;
  readonly label: MemoryLabel;
  /** What Flair's `share: true` is refused with, or undefined when sharing is allowed. */
  readonly shareRefusal: string | undefined;
  /** The broker reads a grant only for a room whose answers are private (`bob talk`'s). */
  readonly privateAnswers: boolean;
  /** The tools a turn of this room may reach, or undefined for every tool. */
  readonly tools: readonly string[] | undefined;
  /** The sentence that tells the model where it is, or undefined when it is not told. */
  readonly told: string | undefined;
}

/** The room of a turn's origin, or of a memory's path. */
export function roomOf(path: MemoryPath | undefined): Room {
  if (path === undefined) return "unknown";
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
      // A kind of `TurnOrigin` or `MemoryPath` with no room above is a compile error here.
      const unroomed: never = path;
      void unroomed;
      // At run time a kind this build does not know gets nothing, like no path at all.
      return "unknown";
    }
  }
}

/** The tools a voice turn may reach (bob#356 rev 2.1 D1). */
export const VOICE_TOOL_ALLOWLIST: readonly string[] = Object.freeze(["reachy_say"]);

const CANNOT_TELL = "bob cannot tell where this turn came from";

/**
 * Every room has a row: a `Room` left out here does not compile. Each cell was
 * checked against what the four places answered before this table, and the
 * texts are those answers, to the character.
 */
export const ROOMS: Readonly<Record<Room, RoomRow>> = Object.freeze({
  channel: Object.freeze({
    via: "channel",
    label: "office",
    shareRefusal: undefined,
    privateAnswers: false,
    tools: undefined,
    told: "You are in a Discord server channel or thread. Everybody who can read it reads your answers, not only the person who writes to you.",
  }),
  dm: Object.freeze({
    via: "dm",
    label: "office",
    shareRefusal: "this turn came from a Discord message outside a server (a direct message)",
    privateAnswers: false,
    tools: undefined,
    told: "You are in a direct message on Discord, not in a server channel. Its members read your answers.",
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
    told: "Somebody in the room spoke to you. Everybody in the room hears your answer, and you do not know who spoke.",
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
