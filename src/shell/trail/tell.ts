// tell.ts — what bob's own modules tell the trail (bob#625).
//
// A capability can have its own copy of a module, so a recorder kept in a variable may not be
// there. The copies in one thread share a diagnostics channel, and its listeners have run when
// `publish` returns. observe.ts listens.

import { channel } from "node:diagnostics_channel";
import type { TRAIL_IN_NO_WHY, TRAIL_ORGS } from "./record.js";

/** Kept here for the life of the process: Bun drops a channel that nothing refers to. */
export const trailChannel = channel("bob:trail");
export interface Told {
  kind: string;
  fields?: Record<string, unknown>;
  /** The use of memory that this is told of. */
  use?: object;
  /** The rows of a `mem` message; observe.ts gives each the number of the `mem` line. */
  rows?: readonly Record<string, unknown>[];
}

const tell = (told: Told): void => trailChannel.publish(told);

/** Something arrived and became no turn. */
export function notTaken(
  org: (typeof TRAIL_ORGS)[number],
  why: (typeof TRAIL_IN_NO_WHY)[number],
  job?: string,
): void {
  tell({ kind: "in.no", fields: { org, why, job } });
}

/** A use of memory begins. What is told of it later belongs to the turn that is open now. */
export function memoryUse(): object {
  const use = {};
  tell({ kind: "mem.use", use });
  return use;
}

/** How a use of memory ended, and its rows: a `mem` line, and a `mem.row` for each row. */
export function memoryTold(
  use: object,
  fields: Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
): void {
  tell({ kind: "mem", use, fields, rows });
}

/** How many rows a filter took out: they are private, of another owner, or not for the
 *  conversation that asked. */
export function heldBack(use: object, rows: number): void {
  tell({ kind: "mem.held", use, fields: { rows } });
}
