// bob#225 (item 2) — repeated checkpoints after a compaction.
//
// The mid-run compaction check (installMidRunCompaction, bob#214) queues a
// checkpoint when, after a turn that ended in tool calls, pi's projected context
// size is over pi's compaction threshold. If a compaction SUCCEEDS but
// the context is still over the threshold, the next such tool turn is over it
// again; without a bound, each of those turns would queue another checkpoint
// (and pi would compact again after each one).
//
// The rule tested here: after a checkpoint, the check does not checkpoint again
// for the same threshold until it re-arms, and only a VALID reading (a finite
// token count above zero) at or below the threshold re-arms it: a tool turn's
// projected size, or a successful compaction's `estimatedTokensAfter`. A tool
// turn whose projected size is invalid (here pi's `calculateContextTokens` of an
// all-zero, non-finite or negative usage) neither re-arms nor checkpoints. A
// successful compaction with no valid estimate, or an estimate above the
// threshold, keeps the check suppressed. These tests drive the hook directly
// with a fake session and SYNTHETIC compaction_end events; they do not run pi's
// compaction.

import { describe, expect, it } from "bun:test";
import { calculateContextTokens } from "@earendil-works/pi-coding-agent";
import {
  installMidRunCompaction,
  type MidRunCompactionSession,
  type NextTurnContext,
} from "../../src/shell/model-budget.js";

const WINDOW = 100_000;
const RESERVE = 50_000; // threshold = window - reserve = 50_000
const THRESHOLD = WINDOW - RESERVE;

type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
};

function usage(tokens: number): Usage {
  return { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens };
}

const TOOL_TURN: NextTurnContext = { message: { stopReason: "toolUse" }, toolResults: [{}] };

// Usage pi's compaction code treats as carrying no valid data (all-zero), and
// usage whose context size is not a finite count above zero.
const INVALID_USAGE: ReadonlyArray<[string, Usage]> = [
  ["all-zero", usage(0)],
  ["NaN", { input: Number.NaN, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: Number.NaN }],
  [
    "Infinity",
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: Number.POSITIVE_INFINITY },
  ],
  ["negative", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: -5 }],
];

function harness() {
  const steers: string[] = [];
  // The compaction reserve pi's settings report, changeable mid-test (a live
  // threshold change: threshold = window - reserve).
  let reserveTokens = RESERVE;
  const logs: string[] = [];
  const listeners = new Set<(event: never) => void>();
  // The projected context size pi reports for the next turn.
  let projected: number | null = null;
  // Whether pi's hook completes a compaction for a checkpoint decision.
  let compacts = true;
  // Whether pi's hook throws after a checkpoint decision, before any compaction.
  let throws = false;
  let decisionsSeen = 0;
  // pi's hook, run after the check: a checkpoint decision on this turn stands
  // for a compaction that succeeds here.
  const previous = () => {
    const decided = logs.filter((m) => m.endsWith("compacting between model calls")).length;
    if (decided > decisionsSeen) {
      decisionsSeen = decided;
      if (throws) throw new Error("pi's hook failed");
      if (compacts) {
        for (const l of listeners)
          (l as (e: unknown) => void)({ type: "compaction_end", result: {} });
      }
    }
    return { prepared: true };
  };
  const session = {
    agent: { prepareNextTurnWithContext: previous } as MidRunCompactionSession["agent"],
    settingsManager: {
      getCompactionSettings: () => ({
        enabled: true,
        reserveTokens,
        keepRecentTokens: 20_000,
      }),
    },
    model: { contextWindow: WINDOW, provider: "provider-a", id: "model-a" },
    getContextUsage: () => ({ tokens: projected }),
    steer: async (text: string) => {
      steers.push(text);
    },
    subscribe: (listener: (event: never) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } satisfies MidRunCompactionSession;
  installMidRunCompaction(session, { log: (m) => logs.push(m) });
  const turn = async (u: Usage) => {
    const hook = session.agent.prepareNextTurnWithContext;
    if (hook === undefined) throw new Error("installMidRunCompaction installed no hook");
    projected = calculateContextTokens(u);
    const before = steers.length;
    await hook(TOOL_TURN, undefined);
    // true: the hook queued a checkpoint.
    return steers.length > before;
  };
  return {
    session,
    steers,
    logs,
    // A turn that ended in tool calls, with a projected size of `tokens`.
    stop: async (tokens: number) => await turn(usage(tokens)),
    // A turn that ended in tool calls, with the projected size of usage `u`.
    turn,
    setReserve: (tokens: number) => {
      reserveTokens = tokens;
    },
    // Whether pi's hook compacts after a checkpoint decision.
    setCompacts: (value: boolean) => {
      compacts = value;
    },
    // Whether pi's hook throws after a checkpoint decision.
    setThrows: (value: boolean) => {
      throws = value;
    },
    // A SYNTHETIC compaction_end: success (true) or failure (false). pi's own
    // success path always supplies `estimatedTokensAfter`; a success built here
    // WITHOUT one exercises the missing-estimate handling, not current pi.
    compactionEnd: (ok: boolean, estimatedTokensAfter?: unknown) => {
      const result = estimatedTokensAfter === undefined ? {} : { estimatedTokensAfter };
      for (const l of listeners)
        (l as (e: unknown) => void)({ type: "compaction_end", ...(ok ? { result } : {}) });
    },
  };
}

describe("bob#225 item 2 — repeated checkpoints after a successful compaction are bounded", () => {
  it("after a checkpoint and a synthetic successful compaction with no estimate, over-threshold tool turns do not checkpoint again until one is at or below the threshold", async () => {
    const { steers, stop, compactionEnd } = harness();

    // Over the threshold → one checkpoint (queued so pi continues after its compaction).
    expect(await stop(60_000)).toBe(true);
    expect(steers.length).toBe(1);

    // A synthetic successful compaction_end with no estimate (pi's success path
    // supplies one; this covers a result without it); the following tool turns
    // are still over the threshold.
    compactionEnd(true);

    // Each of these over-threshold tool turns: NO further checkpoint.
    for (const tokens of [60_001, 61_000, 62_000, 70_000, 90_000]) {
      expect(await stop(tokens)).toBe(false);
    }
    expect(steers.length).toBe(1);

    // A tool turn at or below the threshold re-arms the check; the next tool
    // turn over it checkpoints again.
    expect(await stop(THRESHOLD)).toBe(false);
    expect(await stop(THRESHOLD + 1)).toBe(true);
    expect(steers.length).toBe(2);
  });

  it("logs the suppression once across repeated over-threshold tool turns", async () => {
    const { logs, stop, compactionEnd } = harness();
    await stop(60_000);
    compactionEnd(true);
    await stop(60_001);
    await stop(62_000);
    await stop(70_000);
    expect(
      logs.filter((m) => /not checkpointing again for this threshold until/.test(m)).length,
    ).toBe(1);
  });

  it("does not checkpoint at the threshold, only over it (pi's shouldCompact is a strict comparison)", async () => {
    const { steers, stop } = harness();
    expect(await stop(THRESHOLD)).toBe(false);
    expect(steers.length).toBe(0);
    expect(await stop(THRESHOLD + 1)).toBe(true);
    expect(steers.length).toBe(1);
  });

  it("a compaction that does NOT complete keeps checkpoints off (unchanged); a success ends that failed-compaction state while the latch may still suppress checkpoints", async () => {
    const { steers, stop, compactionEnd, setCompacts } = harness();
    // pi declines the compaction: the checkpoint note is dropped.
    setCompacts(false);
    expect(await stop(60_000)).toBe(false);
    expect(steers.length).toBe(0);
    // The next turn arrives with no compaction_end: pi declined.
    expect(await stop(61_000)).toBe(false);
    // Even after the context drops and crosses again, a declined compaction stays off.
    expect(await stop(40_000)).toBe(false);
    expect(await stop(60_000)).toBe(false);
    expect(steers.length).toBe(0);
    // A synthetic successful compaction (no estimate) ends the suppressed
    // state; the checkpoint already fired for this threshold still holds.
    compactionEnd(true);
    setCompacts(true);
    expect(await stop(60_000)).toBe(false); // already checkpointed for this threshold; no estimate
    expect(await stop(40_000)).toBe(false); // a tool turn at or below → re-arm
    expect(await stop(60_000)).toBe(true);
    expect(steers.length).toBe(1);
  });

  it("a successful compaction estimated at or below the threshold re-arms the check: the next over-threshold tool turn checkpoints", async () => {
    const { steers, stop, compactionEnd } = harness();
    expect(await stop(60_000)).toBe(true);
    expect(steers.length).toBe(1);

    // pi's estimate of the compacted context is BELOW the threshold.
    compactionEnd(true, 40_000);
    expect(await stop(60_000)).toBe(true);
    expect(steers.length).toBe(2);

    // An estimate exactly AT the threshold re-arms too (at or below).
    compactionEnd(true, THRESHOLD);
    expect(await stop(60_000)).toBe(true);
    expect(steers.length).toBe(3);
  });

  it("a successful compaction estimated above the threshold keeps the check suppressed: the next over-threshold tool turn does not checkpoint", async () => {
    const { steers, logs, stop, compactionEnd } = harness();
    expect(await stop(60_000)).toBe(true);
    expect(steers.length).toBe(1);

    compactionEnd(true, THRESHOLD + 1);
    expect(await stop(60_000)).toBe(false);
    expect(await stop(70_000)).toBe(false);
    expect(steers.length).toBe(1);
    expect(
      logs.filter((m) => /not checkpointing again for this threshold until/.test(m)).length,
    ).toBe(1);
  });

  it("a successful compaction whose estimate is not a valid token count keeps the check suppressed", async () => {
    for (const estimate of [Number.NaN, Number.POSITIVE_INFINITY, -1, "40000", null]) {
      const { steers, stop, compactionEnd } = harness();
      expect(await stop(60_000)).toBe(true);
      compactionEnd(true, estimate);
      expect(await stop(60_000), `estimate ${String(estimate)}`).toBe(false);
      expect(steers.length).toBe(1);
    }
  });

  it("a checkpoint at a changed threshold starts a new cycle: its later suppression is logged too", async () => {
    const { steers, logs, stop, compactionEnd, setReserve } = harness();
    const suppressionLogs = () =>
      logs.filter((m) => /not checkpointing again for this threshold until/.test(m));

    // Cycle 1, threshold 50_000: a checkpoint, a compaction estimated above the
    // threshold, then repeated over-threshold turns: one suppression log.
    expect(await stop(60_000)).toBe(true);
    compactionEnd(true, THRESHOLD + 1);
    expect(await stop(60_000)).toBe(false);
    expect(await stop(61_000)).toBe(false);
    expect(suppressionLogs().length).toBe(1);

    // The threshold changes live (reserve 40_000: threshold 60_000). A tool turn
    // over the NEW threshold checkpoints without the old one re-arming.
    setReserve(40_000);
    expect(await stop(70_000)).toBe(true);
    expect(steers.length).toBe(2);

    // Cycle 2: a compaction estimated above the new threshold, then repeated
    // over-threshold turns: this cycle's suppression is logged as well.
    compactionEnd(true, 60_001);
    expect(await stop(70_000)).toBe(false);
    expect(await stop(71_000)).toBe(false);
    expect(steers.length).toBe(2);
    expect(suppressionLogs().length).toBe(2);
    expect(suppressionLogs()[1]).toContain("(60000 of 100000)");
  });

  for (const [label, invalid] of INVALID_USAGE) {
    it(`invalid (${label}) tool-turn usage after a compaction estimated above the threshold does not re-arm the check`, async () => {
      const { steers, stop, turn, compactionEnd } = harness();
      expect(await stop(60_000)).toBe(true);
      compactionEnd(true, THRESHOLD + 1);

      // Invalid usage between the compaction and the next over-threshold turn.
      expect(await turn(invalid)).toBe(false);
      expect(await stop(60_000)).toBe(false);
      expect(steers.length).toBe(1);

      // Control: VALID usage at or below the threshold does re-arm it.
      expect(await stop(40_000)).toBe(false);
      expect(await stop(60_000)).toBe(true);
      expect(steers.length).toBe(2);
    });

    it(`invalid (${label}) tool-turn usage never checkpoints, even when the check is armed`, async () => {
      const { steers, stop, turn } = harness();
      expect(await turn(invalid)).toBe(false);
      expect(steers.length).toBe(0);
      // The check is still armed: a valid over-threshold turn checkpoints.
      expect(await stop(60_000)).toBe(true);
      expect(steers.length).toBe(1);
    });
  }
});

// A checkpoint note is queued by its own hook's compaction_end, and never
// outlives that hook (bob#505).
describe("bob#505 — a checkpoint note belongs to the hook that decided it", () => {
  it("a later over-threshold turn whose hook does not compact drops its note, and no stale note is steered later", async () => {
    const { steers, stop, compactionEnd, setCompacts } = harness();
    expect(await stop(60_000)).toBe(true);
    expect(steers.length).toBe(1);

    // A successful compaction estimated at or below the threshold re-arms the
    // check, so the next over-threshold turn decides a checkpoint of its own.
    compactionEnd(true, 40_000);
    setCompacts(false);
    expect(await stop(60_000)).toBe(false);
    expect(steers.length).toBe(1);

    // A later successful compaction, outside any hook, does not steer the
    // dropped note.
    compactionEnd(true, 40_000);
    expect(steers.length).toBe(1);
  });

  it("an over-threshold turn whose hook throws drops its note, and a later compaction_end steers nothing", async () => {
    const { steers, stop, compactionEnd, setThrows } = harness();
    setThrows(true);
    await expect(stop(60_000)).rejects.toThrow("pi's hook failed");
    expect(steers.length).toBe(0);

    // A successful compaction, outside any hook, does not steer the note the
    // throwing hook decided.
    compactionEnd(true, 40_000);
    expect(steers.length).toBe(0);
  });

  it("a compaction_end with a result outside any hook while no note is pending steers nothing", () => {
    const { steers, compactionEnd } = harness();
    compactionEnd(true, 40_000);
    expect(steers.length).toBe(0);
  });
});

// installMidRunCompaction's fail-safe: when the check throws, or the
// checkpoint steer cannot be queued, pi's previous hook still runs.
describe("bob#505 — a failed checkpoint check still runs pi's previous hook", () => {
  function failing(failure: "usage" | "steer") {
    const calls: string[] = [];
    const received: unknown[][] = [];
    const listeners = new Set<(event: never) => void>();
    const result = { prepared: "previous-result" };
    const session = {
      agent: {
        prepareNextTurnWithContext: (...args: unknown[]) => {
          calls.push("previous");
          received.push(args);
          // pi's hook completes the compaction a checkpoint decision asked for.
          for (const l of listeners)
            (l as (e: unknown) => void)({ type: "compaction_end", result: {} });
          return result;
        },
      } as MidRunCompactionSession["agent"],
      settingsManager: {
        getCompactionSettings: () => ({
          enabled: true,
          reserveTokens: RESERVE,
          keepRecentTokens: 20_000,
        }),
      },
      model: { contextWindow: WINDOW, provider: "provider-a", id: "model-a" },
      getContextUsage: () => {
        calls.push("getContextUsage");
        if (failure === "usage") throw new Error("usage unavailable");
        // Over the threshold, so the checkpoint is attempted.
        return { tokens: THRESHOLD + 10_000 };
      },
      steer: async (_text: string) => {
        calls.push("steer");
        throw new Error("steer rejected");
      },
      subscribe: (listener: (event: never) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } satisfies MidRunCompactionSession;
    installMidRunCompaction(session, { log: () => {} });
    return { session, calls, received, result };
  }

  it.each([
    ["getContextUsage() throws", "usage", ["getContextUsage", "previous"]],
    ["steer() rejects over the threshold", "steer", ["getContextUsage", "previous", "steer"]],
  ] as const)(
    "%s: the previous hook runs once with the original turn and signal, and its result is returned",
    async (_label, failure, order) => {
      const { session, calls, received, result } = failing(failure);
      const hook = session.agent.prepareNextTurnWithContext;
      if (hook === undefined) throw new Error("installMidRunCompaction installed no hook");
      const turn: NextTurnContext = { message: { stopReason: "toolUse" }, toolResults: [{}] };
      const signal = new AbortController().signal;

      const returned = await hook(turn, signal);

      expect(calls).toEqual([...order]);
      expect(received.length).toBe(1);
      expect(received[0]?.length).toBe(2);
      expect(received[0]?.[0]).toBe(turn);
      expect(received[0]?.[1]).toBe(signal);
      expect(returned).toBe(result);
    },
  );
});
