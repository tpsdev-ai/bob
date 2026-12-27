// bob#604: in which kind of turn bob wrote a memory, as code knows it at the write. The value
// goes as a JSON string into Flair's Memory `source` field, and only for an agent whose
// `flair.private_memories` is on. It is a note of bob's own about the write, not proof: whoever
// can write as the agent can put any text there.
//
// `memorySource` is the one place that classifies a path. flair_write and presence pass the
// turn's origin; the record of a pull request passes `run`, and reachy passes `voice`. No tool
// argument, prompt or replaced row is read.

import type { TurnOrigin } from "./turn-origin.js";

const VIAS = ["channel", "dm", "mail", "job", "run", "voice"] as const;
const AUTHORS = ["owner", "self", "unknown"] as const;
const LABELS = ["office", "private"] as const;

export type MemoryVia = (typeof VIAS)[number];
export type MemoryAuthor = (typeof AUTHORS)[number];
export type MemoryLabel = (typeof LABELS)[number];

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
 * `author` is `self` for a job and a run. Of the people bob only knows the owner: the one whose
 * direct message the Google policy pins (no agent memory is written there today), and the one
 * `discord.ownerUserId` names (bob#609). Everybody else is `unknown`.
 */
export function memorySource(path: MemoryPath | undefined): MemorySource {
  switch (path?.kind) {
    case "run":
    case "launch": // bob#609
      return { v: 1, via: "run", author: "self", label: "office" };
    case "cron":
      return { v: 1, via: "job", author: "self", label: "office" };
    case "discord": {
      // Without a server id the message is a direct one (turn-origin.ts).
      const via = path.guildId !== undefined ? "channel" : "dm";
      return { v: 1, via, author: path.owner === true ? "owner" : "unknown", label: "office" };
    }
    case "mail":
      return { v: 1, via: "mail", author: "unknown", label: "office" };
    case "discord-dm":
      return { v: 1, via: "dm", author: "owner", label: "private" };
    case "voice":
      return { v: 1, via: "voice", author: "unknown", label: "private" };
    default:
      return { v: 1, author: "unknown", label: "private" };
  }
}

/** The text of Flair's `source` field for a memory written on `path`. */
export function memorySourceField(path: MemoryPath | undefined): string {
  return encodeMemorySource(memorySource(path));
}

export function encodeMemorySource({ v, via, author, label }: MemorySource): string {
  return JSON.stringify({ v, via, author, label });
}

/** The longest text `decodeMemorySource` parses. */
export const MEMORY_SOURCE_MAX_CHARS = 128;

/**
 * Reads a `source` field back. Undefined for everything but a text that
 * `encodeMemorySource` writes: another version, an unknown value, a missing or an extra key,
 * other spacing, a longer text, no JSON. A source without `via` counts only with the label
 * `private`.
 */
export function decodeMemorySource(field: unknown): MemorySource | undefined {
  if (typeof field !== "string" || field.length > MEMORY_SOURCE_MAX_CHARS) return undefined;
  let parsed: Record<string, unknown> | null;
  try {
    parsed = JSON.parse(field);
  } catch {
    return undefined;
  }
  const via = VIAS.find((value) => value === parsed?.via);
  const author = AUTHORS.find((value) => value === parsed?.author);
  const label = LABELS.find((value) => value === parsed?.label);
  if (author === undefined || label === undefined) return undefined;
  if (via === undefined && label !== "private") return undefined;
  const source: MemorySource = { v: 1, via, author, label };
  // The comparison refuses what the lookups above do not see.
  return encodeMemorySource(source) === field ? source : undefined;
}
