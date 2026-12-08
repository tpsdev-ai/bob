import { describe, expect, it } from "bun:test";
import { readCron } from "../../src/shell/bob-yaml.js";
import { startCronScheduler, type TimerHandle } from "../../src/shell/cron.js";
import { MAX_TIMER_MS } from "../../src/shell/run-bounds.js";

// Fake timers: capture scheduled callbacks so a test can fire ticks
// deterministically (no real wall-clock wait).
function fakeTimers() {
  const scheduled: Array<{ id: number; cb: () => void; ms: number }> = [];
  let nextId = 0;
  const setTimer = (cb: () => void, ms: number): TimerHandle => {
    const id = ++nextId;
    scheduled.push({ id, cb, ms });
    return id as unknown as TimerHandle;
  };
  const clearTimer = (h: TimerHandle): void => {
    const i = scheduled.findIndex((s) => s.id === (h as unknown as number));
    if (i >= 0) scheduled.splice(i, 1);
  };
  // Fire every currently-scheduled timer once, then let the serial chain settle.
  const tick = async (): Promise<void> => {
    const due = scheduled.splice(0, scheduled.length);
    for (const s of due) s.cb();
    // Flush the scheduler's promise chain (fire → catch → finally reschedule).
    await new Promise((r) => setTimeout(r, 5));
  };
  return { setTimer, clearTimer, scheduled, tick };
}

// Fake timers driven by a simulated clock: each pending timer records the clock
// instant it is due, and runUntil fires them in due order, moving the clock.
// An oversized delay is clamped to 1 ms, as Node's setTimeout does. A ceiling
// timer (exactly MAX_TIMER_MS) can be delivered late by `lateCeilingMs`.
function clockTimers(start: number, opts: { lateCeilingMs?: number } = {}) {
  const clock = { t: start };
  const scheduled: Array<{ id: number; cb: () => void; ms: number; at: number }> = [];
  let nextId = 0;
  let maxMs = 0;
  const setTimer = (cb: () => void, ms: number): TimerHandle => {
    const id = ++nextId;
    maxMs = Math.max(maxMs, ms);
    const effective =
      ms > MAX_TIMER_MS ? 1 : ms === MAX_TIMER_MS ? ms + (opts.lateCeilingMs ?? 0) : ms;
    scheduled.push({ id, cb, ms, at: clock.t + effective });
    return id as unknown as TimerHandle;
  };
  const clearTimer = (h: TimerHandle): void => {
    const i = scheduled.findIndex((s) => s.id === (h as unknown as number));
    if (i >= 0) scheduled.splice(i, 1);
  };
  const settle = async (): Promise<void> => {
    await new Promise((r) => setTimeout(r, 0));
  };
  const runUntil = async (limit: number): Promise<void> => {
    for (;;) {
      let pick = -1;
      for (let i = 0; i < scheduled.length; i++) {
        if (scheduled[i]!.at > limit) continue;
        if (pick < 0 || scheduled[i]!.at < scheduled[pick]!.at) pick = i;
      }
      if (pick < 0) return;
      const [s] = scheduled.splice(pick, 1);
      clock.t = Math.max(clock.t, s!.at);
      s!.cb();
      await settle();
    }
  };
  return { clock, scheduled, setTimer, clearTimer, runUntil, maxMs: () => maxMs };
}

describe("startCronScheduler", () => {
  const NOW = 1_700_000_000_000; // fixed ms

  it("schedules an entry, fires it on tick, then reschedules the next run", async () => {
    const fired: string[] = [];
    const t = fakeTimers();
    const h = startCronScheduler({
      entries: [{ name: "brief", schedule: "0 9 * * *", prompt: "compose the brief" }],
      fire: async (e) => {
        fired.push(e.name);
      },
      now: () => NOW,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      log: () => {},
    });

    expect(t.scheduled).toHaveLength(1); // one pending timer for the entry
    expect(t.scheduled[0]?.ms).toBeGreaterThan(0); // some future delay

    await t.tick();
    expect(fired).toEqual(["brief"]); // fired exactly once
    expect(t.scheduled).toHaveLength(1); // and rescheduled the next run

    h.stop();
    expect(t.scheduled).toHaveLength(0); // stop cancels pending timers
  });

  it("skips an entry with an invalid cron expression (never schedules it)", () => {
    const t = fakeTimers();
    const h = startCronScheduler({
      entries: [{ name: "bad", schedule: "not a cron expr", prompt: "x" }],
      fire: async () => {
        throw new Error("must not fire a bad-schedule entry");
      },
      now: () => NOW,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      log: () => {},
    });
    expect(t.scheduled).toHaveLength(0);
    h.stop();
  });

  it("a valid entry still schedules even if a sibling has a bad schedule", () => {
    const t = fakeTimers();
    const h = startCronScheduler({
      entries: [
        { name: "bad", schedule: "@@@", prompt: "x" },
        { name: "good", schedule: "*/5 * * * *", prompt: "y" },
      ],
      fire: async () => {},
      now: () => NOW,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      log: () => {},
    });
    expect(t.scheduled).toHaveLength(1); // only the good one
    h.stop();
  });

  it("a monthly entry fires once per month across a simulated 3 months, with no timer above MAX_TIMER_MS", async () => {
    const start = Date.parse("2026-12-08T00:00:00Z");
    const t = clockTimers(start);
    const fired: string[] = [];
    const h = startCronScheduler({
      entries: [{ name: "monthly", schedule: "0 9 1 * *", prompt: "p" }],
      fire: async (e) => {
        fired.push(e.name);
      },
      now: () => t.clock.t,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      log: () => {},
    });

    await t.runUntil(start + 92 * 24 * 60 * 60 * 1000); // Dec 8 → Mar 10
    expect(fired).toEqual(["monthly", "monthly", "monthly"]);
    expect(t.maxMs()).toBeLessThanOrEqual(MAX_TIMER_MS);
    h.stop();
  });

  it("a dated entry fires once and not again across a simulated 11 months", async () => {
    // Local-time start, so the entry is in the future under every TZ the file
    // runs with (the schedule itself is interpreted in local time).
    const start = new Date(2026, 11, 1, 0, 0, 0).getTime(); // Dec 1 2026, local
    const t = clockTimers(start);
    const fired: string[] = [];
    const h = startCronScheduler({
      entries: [{ name: "dated", schedule: "28 1 8 12 *", prompt: "p" }],
      fire: async (e) => {
        fired.push(e.name);
      },
      now: () => t.clock.t,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      log: () => {},
    });

    await t.runUntil(start + 334 * 24 * 60 * 60 * 1000); // 11 months
    expect(fired).toEqual(["dated"]);
    h.stop();
  });

  it("fires a dated entry exactly once when a ceiling wake lands past its target", async () => {
    const target = new Date(2027, 5, 1, 9, 0, 0).getTime(); // "0 9 1 6 *", local time
    const start = target - MAX_TIMER_MS - 1; // the first delay is MAX_TIMER_MS + 1 ms
    const t = clockTimers(start, { lateCeilingMs: 2 });
    const firedAt: number[] = [];
    const h = startCronScheduler({
      entries: [{ name: "dated", schedule: "0 9 1 6 *", prompt: "p" }],
      fire: async () => {
        firedAt.push(t.clock.t);
      },
      now: () => t.clock.t,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      log: () => {},
    });

    await t.runUntil(target + 5_000);
    // The wake lands 1 ms past the target; the clamped fire runs 1000 ms later.
    expect(firedAt).toEqual([target + 1 + 1_000]);
    h.stop();
  });

  it("does not fire early when the next occurrence is beyond MAX_TIMER_MS (real timers)", async () => {
    const fired: string[] = [];
    const h = startCronScheduler({
      entries: [{ name: "dated", schedule: "0 9 1 6 *", prompt: "p" }],
      fire: async (e) => {
        fired.push(e.name);
      },
      now: () => Date.parse("2026-01-01T00:00:00Z"),
      log: () => {},
    });
    try {
      await new Promise((r) => setTimeout(r, 50));
      expect(fired).toEqual([]);
    } finally {
      h.stop();
    }
  });

  it("prepends the clock instant and job name to the prompt, then the prompt unchanged", async () => {
    const start = Date.parse("2031-05-04T00:00:00Z");
    const t = clockTimers(start);
    let firedAt = 0;
    let prompt = "";
    const h = startCronScheduler({
      entries: [{ name: "brief", schedule: "0 9 * * *", prompt: "compose the brief" }],
      fire: async (e) => {
        firedAt = t.clock.t;
        prompt = e.prompt;
      },
      now: () => t.clock.t,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      log: () => {},
    });

    await t.runUntil(start + 2 * 24 * 60 * 60 * 1000);
    const firedDate = new Date(firedAt);
    const expected = `Scheduled job brief, fired ${firedDate.toISOString()} (${firedDate.toLocaleString(undefined, { timeZoneName: "short" })}, ${Intl.DateTimeFormat().resolvedOptions().timeZone}).`;
    expect(prompt.split("\n")[0]).toBe(expected);
    expect(prompt).toBe(`${expected}\n\ncompose the brief`);
    h.stop();
  });

  it("a fire error doesn't stop future runs (reschedules anyway)", async () => {
    let calls = 0;
    const t = fakeTimers();
    const h = startCronScheduler({
      entries: [{ name: "flaky", schedule: "* * * * *", prompt: "p" }],
      fire: async () => {
        calls++;
        throw new Error("transient");
      },
      now: () => NOW,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      log: () => {},
    });
    await t.tick();
    expect(calls).toBe(1);
    expect(t.scheduled).toHaveLength(1); // rescheduled despite the throw
    h.stop();
  });
});

describe("readCron", () => {
  it("parses a block-sequence of cron maps", () => {
    const yaml = [
      "agent:",
      "  id: pulse",
      "cron:",
      "  - name: daily_intel",
      '    schedule: "0 16 * * *"',
      '    prompt: "Run the daily intel check."',
      "  - name: weekly",
      '    schedule: "0 9 * * 5"',
      '    prompt: "Weekly sweep."',
      "channels:",
      "  tps_mail:",
      "    inbox: ~/x",
    ].join("\n");
    const entries = readCron(yaml);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      name: "daily_intel",
      schedule: "0 16 * * *",
      prompt: "Run the daily intel check.",
    });
    expect(entries[1]?.name).toBe("weekly");
  });

  it("returns [] when there is no cron block", () => {
    expect(readCron("agent:\n  id: pulse\n")).toEqual([]);
  });

  it("ignores comments + blank lines inside the block", () => {
    const yaml = [
      "cron:",
      "  # a comment",
      "",
      "  - name: x",
      "    schedule: '* * * * *'",
      "    prompt: 'go'",
    ].join("\n");
    const entries = readCron(yaml);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.name).toBe("x");
  });
});
