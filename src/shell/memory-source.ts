// bob#604: in which kind of turn bob wrote a memory, as code knows it at the write. The value
// goes as a JSON string into Flair's Memory `source` field, and only for an agent whose
// `flair.private_memories` is on. It is a note of bob's own about the write, not proof: whoever
// can write as the agent can put any text there.
//
// `memorySource` is the one place that classifies a path. flair_write and presence pass the
// turn's origin; the record of a pull request passes `run`, and reachy passes `voice`. No tool
// argument, prompt or replaced row is read.

import { ROOMS, roomOf } from "./rooms.js";
import type { TurnOrigin } from "./turn-origin.js";

export type MemoryVia = "channel" | "dm" | "mail" | "job" | "run" | "voice";
export type MemoryAuthor = "owner" | "self" | "unknown";
export type MemoryLabel = "office" | "private";

export interface MemorySource {
  readonly v: 1;
  /** Left out when code does not know the path. The label is then `private`. */
  readonly via?: MemoryVia;
  readonly author: MemoryAuthor;
  readonly label: MemoryLabel;
}

/** A turn's origin, or the kind alone: `mail` for a one-shot mail turn and `launch` for an
 *  interactive `bob launch`, which have no origin, and `voice` for every record of reachy, also
 *  one written inside another turn. */
export type MemoryPath = TurnOrigin | { readonly kind: "mail" | "launch" | "voice" };

/**
 * The source of a memory written on `path`. A kind without a case here, and no path at all,
 * get the label `private`.
 *
 * `author` is `self` for a job and a run. Of the people bob only knows the owner, whom
 * `discord.ownerUserId` names (bob#609). Everybody else is `unknown`.
 */
export function memorySource(path: MemoryPath | undefined): MemorySource {
  const room = ROOMS[roomOf(path)];
  return {
    v: 1,
    ...(room.via !== undefined ? { via: room.via } : {}),
    author: memoryAuthor(path),
    label: room.label,
  };
}

/** Who wrote the memory, as far as bob knows: `self` for a job and a run (and the record of a
 *  launch), the owner when `discord.ownerUserId` says so, `unknown` otherwise. The table
 *  of rooms does not decide this: a server channel can have the owner's message or another's. */
function memoryAuthor(path: MemoryPath | undefined): MemoryAuthor {
  switch (path?.kind) {
    case "run":
    case "launch": // bob#609
    case "cron":
      return "self";
    case "discord":
      return path.owner === true ? "owner" : "unknown";
    default:
      return "unknown";
  }
}

/** The text of Flair's `source` field for a memory written on `path`. */
export function memorySourceField(path: MemoryPath | undefined): string {
  return encodeMemorySource(memorySource(path));
}

export function encodeMemorySource({ v, via, author, label }: MemorySource): string {
  return JSON.stringify({ v, via, author, label });
}

// One path of each kind that `memorySource` tells apart.
const PATHS: readonly (MemoryPath | undefined)[] = [
  { kind: "run" },
  { kind: "cron", job: "" },
  { kind: "discord", channelId: "", guildId: "" },
  { kind: "discord", channelId: "", guildId: "", owner: true },
  { kind: "discord", channelId: "" },
  { kind: "discord", channelId: "", owner: true },
  { kind: "mail" },
  { kind: "voice" },
  undefined,
];
const WRITTEN = new Map(
  PATHS.map((path) => [memorySourceField(path), memorySource(path)] as const),
);

/** Reads a `source` field back. Undefined for everything but what `memorySourceField` gives. */
export function decodeMemorySource(field: unknown): MemorySource | undefined {
  return typeof field === "string" ? WRITTEN.get(field) : undefined;
}

/** The fields of a memory, as Flair returns them, that say which turn may see it. */
export interface MemoryRow {
  readonly agentId?: unknown;
  readonly visibility?: unknown;
  readonly source?: unknown;
}

// Another agent's only when both ids are there and differ.
const isOwn = (agentId: string | undefined, row: MemoryRow): boolean =>
  agentId === undefined || typeof row.agentId !== "string" || row.agentId === agentId;

/**
 * bob#609: whether the memory tools of `agentId` may show `row` in a turn of `origin`. The
 * owner's own direct message sees more than every other turn. A row of another agent always
 * passes: Flair returned it.
 */
export function mayShowMemory(
  origin: MemoryPath | undefined,
  agentId: string | undefined,
  row: MemoryRow,
): boolean {
  if (!isOwn(agentId, row)) return true;
  const { via, author } = memorySource(origin);
  const ownerAsks = via === "dm" && author === "owner";
  if (row.source === undefined || row.source === null)
    return ownerAsks || row.visibility === "shared";
  const source = decodeMemorySource(row.source);
  switch (source?.via) {
    case "channel":
    case "job":
    case "run":
      return true;
    case "dm":
      return ownerAsks && source.author === "owner";
    default: // a mail, the room, and what bob cannot tell
      return ownerAsks;
  }
}

/** Where a memory of `agentId` came from, in words for the model; undefined when the note does
 *  not say. */
export function memoryFrom(agentId: string | undefined, row: MemoryRow): string | undefined {
  const source = isOwn(agentId, row) ? decodeMemorySource(row.source) : undefined;
  switch (source?.via) {
    case "dm":
      return source.author === "owner" ? "the owner, in a direct message" : undefined;
    case "channel":
    case "mail":
    case "job":
    case "run":
      return `a ${source.via}`;
    case "voice":
      return "the microphone";
    default:
      return undefined;
  }
}
