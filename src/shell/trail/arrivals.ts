// arrivals.ts — the ONE function a capability calls to say that something
// arrived and what bob did with it (bob#625, step B).
//
// A capability never imports the recorder: it gets this function from the turn
// admission (the way it already gets bob's services) or from its own options.
// The fields are the recorder's fixed ones; nothing here keeps a message, a
// user id or a sender address.

import type { TurnOrigin } from "../turn-origin.js";
import type {
  TRAIL_ARRIVAL_STATES,
  TRAIL_ARRIVAL_WHY,
  TRAIL_ORGS,
  TrailRecorder,
} from "./record.js";

export type ArrivalOrg = (typeof TRAIL_ORGS)[number];
export type ArrivalState = (typeof TRAIL_ARRIVAL_STATES)[number];
export type ArrivalWhy = (typeof TRAIL_ARRIVAL_WHY)[number];

export interface ArrivalInput {
  org: ArrivalOrg;
  state: ArrivalState;
  /** Only when the arrival was not taken. */
  why?: ArrivalWhy;
  /** The origin, when the arrival names one; its conversation and job follow. */
  origin?: TurnOrigin;
}

export type ArrivalRecorder = (arrival: ArrivalInput) => number | undefined;

/**
 * Bind the recorder to one trail. `conversation` numbers a conversation the
 * same way the turn lines do; without it (the mail consumer, another process)
 * no conversation number is written.
 */
export function createArrivalRecorder(
  trail: TrailRecorder,
  conversation?: (origin: TurnOrigin) => number,
): ArrivalRecorder {
  return ({ org, state, why, origin }) => {
    const conv =
      conversation !== undefined && origin?.kind === "discord" ? conversation(origin) : undefined;
    const job = origin?.kind === "cron" ? origin.job : undefined;
    return trail.record("in", {
      org,
      conv,
      job,
      state,
      ...(state === "taken" || why === undefined ? {} : { why }),
    });
  };
}
