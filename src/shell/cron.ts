// Scheduled work for the PERSISTENT runtime — `cron:` in bob.yaml.
//
// Bob's persistent runtime (`bob run <name>`) can run prompts on a schedule: the
// bob.yaml `cron:` entries { name, schedule (cron expr), prompt }. Each run gets a new
// session for each provider that it asks (bob#234, persistent.ts `ownSession`). This is
// how an agent does proactive work (e.g. Pulse's daily intel brief) without a second
// process.
//
// CONCURRENCY: the scheduler serializes its callbacks. The persistent runtime's
// admission additionally serializes cron with every other inbound turn source.
//
// TESTABILITY: croner only computes the next fire time; the clock + timers + the
// fire callback are all injected, so tests drive ticks deterministically with no
// real wall-clock wait and no LLM.

import { Cron } from "croner";
import type { CronEntry } from "./index.js";
import { ProviderRefusedError } from "./provider-refusal.js";
import { MAX_TIMER_MS } from "./run-bounds.js";
import type { ArrivalRecorder } from "./trail/arrivals.js";

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface CronSchedulerDeps {
  // The agent's cron entries (from bob.yaml `cron:`).
  entries: CronEntry[];
  // What to do when an entry fires. Production calls bob's admitTurn with the
  // job's origin and prompt. Serialized here — never concurrent with itself.
  // The second argument is the `in` line's number, when the runtime records one.
  fire: (entry: CronEntry, arrival?: number) => Promise<void>;
  // Logger seam. Defaults to console.error.
  log?: (msg: string) => void;
  // Clock seam (ms since epoch). Defaults to Date.now.
  now?: () => number;
  // Timer seams. Default to setTimeout/clearTimeout. Tests inject fakes to fire
  // ticks deterministically.
  setTimer?: (cb: () => void, ms: number) => TimerHandle;
  clearTimer?: (h: TimerHandle) => void;
  // bob#625 step B: where an arrival is recorded (absent in a one-shot run).
  recordArrival?: ArrivalRecorder;
}

export interface CronSchedulerHandle {
  // Cancel all pending timers. Idempotent. The persistent runtime calls this on
  // shutdown so a pending tick can't fire into a disposed session.
  stop(): void;
}

// Cron's smallest unit is 1 minute; clamp the computed delay so a slightly-past
// or clock-skewed nextRun can't busy-loop with a 0ms timer.
const MIN_DELAY_MS = 1_000;

// Start scheduling the entries. Returns a handle whose stop() cancels everything.
// Each entry self-reschedules after firing (compute next → set a timer). An entry
// with an invalid cron expression is logged + skipped (it never fires) rather
// than taking down the whole scheduler.
export function startCronScheduler(deps: CronSchedulerDeps): CronSchedulerHandle {
  const log = deps.log ?? ((m: string) => console.error(m));
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h));

  let stopped = false;
  const timers = new Set<TimerHandle>();
  // Single promise chain — serializes all fires so two entries (or a re-entrant
  // tick) never run concurrently.
  let chain: Promise<void> = Promise.resolve();

  // Arm one timer for `target` (ms since epoch). A timer longer than
  // MAX_TIMER_MS would overflow and fire at once, so wait the ceiling out and
  // re-arm for the SAME target — never recompute from croner here, or a wake
  // that lands after `target` would skip the occurrence. A late wake arms the
  // fire timer with Math.max(MIN_DELAY_MS, remaining), which fires that
  // occurrence once; the .finally below then reschedules from croner.
  const armFor = (entry: CronEntry, cron: Cron, target: number): void => {
    if (stopped) return;
    const remaining = target - now();
    if (remaining > MAX_TIMER_MS) {
      const handle = setTimer(() => {
        timers.delete(handle);
        armFor(entry, cron, target);
      }, MAX_TIMER_MS);
      timers.add(handle);
      return;
    }
    const handle = setTimer(
      () => {
        timers.delete(handle);
        if (stopped) return;
        // Enqueue the fire on the serial chain, then reschedule the NEXT run.
        chain = chain
          .then(() => (stopped ? undefined : fireOne(entry)))
          .catch((err) => {
            // bob#579: the admission logged the one line for a refused turn.
            if (err instanceof ProviderRefusedError) return;
            const reason = err instanceof Error ? err.message : "cron fire failed";
            log(`cron: ${entry.name} fire error: ${reason}`);
          })
          .finally(() => scheduleNext(entry, cron));
      },
      Math.max(MIN_DELAY_MS, remaining),
    );
    timers.add(handle);
  };

  const scheduleNext = (entry: CronEntry, cron: Cron): void => {
    if (stopped) return;
    const next = cron.nextRun(new Date(now()));
    if (!next) {
      log(`cron: ${entry.name} has no future run — not rescheduling`);
      return;
    }
    armFor(entry, cron, next.getTime());
  };

  const fireOne = async (entry: CronEntry): Promise<void> => {
    log(`cron: firing ${entry.name}`);
    const firedAt = new Date(now());
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const local = firedAt.toLocaleString(undefined, { timeZoneName: "short" });
    const firedLine = `Scheduled job ${entry.name}, fired ${firedAt.toISOString()} (${local}, ${zone}).`;
    const arrival = deps.recordArrival?.({
      org: "cron",
      state: "taken",
      origin: { kind: "cron", job: entry.name },
    });
    await (arrival !== undefined
      ? deps.fire({ ...entry, prompt: `${firedLine}\n\n${entry.prompt}` }, arrival)
      : deps.fire({ ...entry, prompt: `${firedLine}\n\n${entry.prompt}` }));
  };

  for (const entry of deps.entries) {
    let cron: Cron;
    try {
      cron = new Cron(entry.schedule);
    } catch (err) {
      const reason = err instanceof Error ? err.message : "invalid cron expression";
      log(`cron: skipping ${entry.name} — bad schedule "${entry.schedule}": ${reason}`);
      deps.recordArrival?.({
        org: "cron",
        state: "dropped",
        why: "malformed",
        origin: { kind: "cron", job: entry.name },
      });
      continue;
    }
    scheduleNext(entry, cron);
  }

  return {
    stop(): void {
      stopped = true;
      for (const h of timers) clearTimer(h);
      timers.clear();
    },
  };
}
