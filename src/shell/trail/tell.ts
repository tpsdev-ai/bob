// tell.ts — what arrived and became no turn (bob#625).
//
// A capability is loaded with `moduleCache: false`, so it has its own copy of every module
// it imports and a variable in record.ts is empty there. A Node diagnostics channel exists
// once per process instead; publishing is synchronous and keeps the AsyncLocalStorage
// context, so the line belongs to the turn that published it. observe.ts listens and records
// the `in.no` line.

import { type Channel, channel } from "node:diagnostics_channel";
import type { TRAIL_IN_NO_WHY, TRAIL_ORGS } from "./record.js";

const CHANNEL = Symbol.for("bob.trail.channel");

/** The process's one `bob:trail` channel, also when a module is loaded twice. */
export function trailChannel(): Channel {
  const store = globalThis as unknown as Record<symbol, Channel | undefined>;
  const known = store[CHANNEL];
  if (known !== undefined) return known;
  const made = channel("bob:trail");
  store[CHANNEL] = made;
  return made;
}

/** Tell the trail that something arrived and became no turn. */
export function notTaken(
  org: (typeof TRAIL_ORGS)[number],
  why: (typeof TRAIL_IN_NO_WHY)[number],
  job?: string,
): void {
  trailChannel().publish({ kind: "in.no", fields: { org, why, job } });
}
