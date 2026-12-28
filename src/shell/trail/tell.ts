// tell.ts — what bob's own modules tell the trail (bob#625).
//
// A capability has its own copy of every module it imports, so a recorder kept in a
// variable is not there. A diagnostics channel is one per process, and a message is heard
// before `publish` returns. observe.ts listens.

import { channel } from "node:diagnostics_channel";
import type { TRAIL_IN_NO_WHY, TRAIL_ORGS } from "./record.js";

/** Kept here for the life of the process: Bun drops a channel that nothing refers to. */
export const trailChannel = channel("bob:trail");
export interface Told {
  kind: string;
  fields: Record<string, unknown>;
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
