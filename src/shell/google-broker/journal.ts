// bob#478: the broker's single-writer journal, `<hostRoot>/google/<agent>/journal/`.
//
// It holds what must survive a restart: the grant epoch, the daily
// counters per UTC date, result receipts awaiting reconciliation and refusal
// receipts queued while the receipt store was down. One process holds
// `writer.lock` (created exclusively); each state change is written to
// `state.json` (a temp file renamed over it) before the journal uses it.

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { PROBE_OPERATIONS } from "./operations.js";
import { type DailyLimits, READ_OPERATIONS } from "./policy.js";
import { ensurePrivateDir, GoogleStoreError, writeFileDurable } from "./store.js";

/** A content-free receipt: operation, counts and broker handles only. */
export interface BrokerReceipt {
  readonly kind: "intent" | "result" | "refusal";
  readonly receiptId: string;
  readonly operation: string;
  readonly status?: string;
  readonly counts?: {
    readonly items: number;
    readonly filtered: number;
    readonly requests: number;
  };
  readonly handles?: readonly string[];
}

interface DailyCounts {
  requests: number;
  items: number;
  decodedBytes: number;
}

interface JournalState {
  version: 2;
  epoch: number;
  // The counts of each UTC date ("YYYY-MM-DD"), for at most MAX_DAILY_DATES dates.
  daily: Record<string, DailyCounts>;
  // The latest date whose counts were dropped ("" for none): no reservation is
  // made for it or an earlier date.
  dailyFloor: string;
  pending: BrokerReceipt[];
  refusals: BrokerReceipt[];
}

/** The most refusal receipts held locally while the store is down. */
export const MAX_QUEUED_REFUSALS = 256;

/** The most UTC dates whose daily counts the journal keeps. */
export const MAX_DAILY_DATES = 31;

const UTC_DATE = /^\d{4}-\d{2}-\d{2}$/;

function freshState(): JournalState {
  return { version: 2, epoch: 1, daily: {}, dailyFloor: "", pending: [], refusals: [] };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isQueues(v: Record<string, unknown>): boolean {
  return (
    Array.isArray(v.pending) &&
    Array.isArray(v.refusals) &&
    v.pending.every((r) => isReceipt(r, "result")) &&
    v.refusals.every((r) => isReceipt(r, "refusal"))
  );
}

function isDailyCounts(value: unknown): value is DailyCounts {
  return (
    isPlainObject(value) &&
    Object.keys(value).sort().join() === "decodedBytes,items,requests" &&
    isCount(value.requests) &&
    isCount(value.items) &&
    isCount(value.decodedBytes)
  );
}

function isState(value: unknown): value is JournalState {
  if (!isPlainObject(value)) return false;
  const v = value;
  const floor = v.dailyFloor;
  if (typeof floor !== "string" || (floor !== "" && !UTC_DATE.test(floor))) return false;
  if (!isPlainObject(v.daily)) return false;
  const dates = Object.entries(v.daily);
  return (
    v.version === 2 &&
    isCount(v.epoch) &&
    dates.length <= MAX_DAILY_DATES &&
    dates.every(([day, counts]) => UTC_DATE.test(day) && day > floor && isDailyCounts(counts)) &&
    isQueues(v)
  );
}

// Version 1 kept the counts of one date; it loads as that date's entry.
function migrateVersion1(value: unknown): JournalState | undefined {
  if (!isPlainObject(value) || value.version !== 1 || !isCount(value.epoch)) return undefined;
  if (!isPlainObject(value.daily) || !isQueues(value)) return undefined;
  const { day, ...counts } = value.daily;
  if (typeof day !== "string" || (day !== "" && !UTC_DATE.test(day))) return undefined;
  if (!isDailyCounts(counts)) return undefined;
  return {
    version: 2,
    epoch: value.epoch,
    daily: day === "" ? {} : { [day]: counts },
    dailyFloor: "",
    pending: value.pending as BrokerReceipt[],
    refusals: value.refusals as BrokerReceipt[],
  };
}

/** Every status a refusal receipt carries: the broker's denial codes (core.ts BrokerDenial). */
export const REFUSAL_STATUSES = Object.freeze([
  "WRITE_ENDPOINT",
  "UNKNOWN_OPERATION",
  "INVALID_PARAMETER",
  "RESERVED_LABEL",
  "INBOX_REQUIRED",
  "QUERY_REFUSED",
  "NO_GRANT",
  "ORIGIN_NOT_ADMITTED",
  "NO_LIVE_ADMISSION",
  "WRONG_PRINCIPAL",
  "WRONG_CHANNEL",
  "POLICY_INVALID",
  "GRANT_STALE",
  "GRANT_EXPIRED",
  "OPERATION_NOT_GRANTED",
  "PROBE_NOT_ADMITTED",
  "SERVICE_MISSING",
  "UNKNOWN_HANDLE",
  "UNKNOWN_LABEL",
  "UNKNOWN_CALENDAR",
  "CALENDAR_REFUSED",
  "HOSTILE_CURSOR",
  "BUDGET_EXHAUSTED",
  "DAILY_LIMIT",
  "RECEIPT_UNAVAILABLE",
  "RECONCILIATION_PENDING",
  "INVALID_REQUEST",
  "SERVICE_UNAVAILABLE",
  "REDIRECT_REFUSED",
  "RESPONSE_TOO_LARGE",
  "MALFORMED_RESPONSE",
  "UPSTREAM_FAILED",
  "DECODE_REFUSED",
] as const);
export type RefusalStatus = (typeof REFUSAL_STATUSES)[number];

const RESULT_KEYS = "counts,handles,kind,operation,receiptId,status";
const REFUSAL_KEYS = "kind,operation,receiptId,status";
const REFUSAL_OPERATIONS: readonly unknown[] = [...READ_OPERATIONS, ...PROBE_OPERATIONS, "unknown"];

// The formats core.ts's newId mints: a prefix and 16 random bytes in base64url.
const RECEIPT_ID = /^r[A-Za-z0-9_-]{22}$/;
const HANDLE = /^[hc][A-Za-z0-9_-]{22}$/;

// Shape validation: a queue entry must have the fields, values and ID formats of
// the receipts the broker writes to that queue.
function isReceipt(value: unknown, kind: "result" | "refusal"): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (r.kind !== kind || typeof r.receiptId !== "string" || !RECEIPT_ID.test(r.receiptId))
    return false;
  const keys = Object.keys(r).sort().join();
  if (kind === "refusal") {
    return (
      keys === REFUSAL_KEYS &&
      REFUSAL_OPERATIONS.includes(r.operation) &&
      (REFUSAL_STATUSES as readonly unknown[]).includes(r.status)
    );
  }
  const c = r.counts as Record<string, unknown> | null;
  return (
    keys === RESULT_KEYS &&
    (READ_OPERATIONS as readonly unknown[]).includes(r.operation) &&
    r.status === "ok" &&
    Array.isArray(r.handles) &&
    r.handles.every((h) => typeof h === "string" && HANDLE.test(h)) &&
    c !== null &&
    typeof c === "object" &&
    !Array.isArray(c) &&
    Object.keys(c).length === 3 &&
    ["filtered", "items", "requests"].every((k) => Object.hasOwn(c, k) && isCount(c[k]))
  );
}

export class GrantJournal {
  readonly #dir: string;
  #state: JournalState;
  #writable = true;
  #lockReleased = false;
  // Set when a state write failed: what is on disk is then uncertain (the file
  // may already be replaced), so no further write may proceed from memory.
  #failed = false;
  readonly #writeState: (path: string, data: string) => void;

  private constructor(dir: string, state: JournalState, writeState = writeFileDurable) {
    this.#dir = dir;
    this.#state = state;
    this.#writeState = writeState;
  }

  /** Take the writer lock and load the state. Refuses while another writer holds it. */
  static open(
    dir: string,
    io: {
      writeLockOwner?: (fd: number) => void;
      writeState?: (path: string, data: string) => void;
      // The O_NOFOLLOW flag to open state.json with (test seam; 0 is a platform without it).
      noFollow?: number;
    } = {},
  ): GrantJournal {
    ensurePrivateDir(dir);
    const lock = join(dir, "writer.lock");
    let fd: number;
    try {
      fd = openSync(
        lock,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
        0o600,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        throw new GoogleStoreError(
          `bob: another writer holds the Google journal (${lock}); if no bob process for this agent is running, remove that file`,
        );
      }
      throw err;
    }
    try {
      (io.writeLockOwner ?? ((d: number) => writeFileSync(d, `${process.pid}\n`)))(fd);
    } catch (err) {
      // A lock this open could not initialise is removed, so a later open can proceed.
      closeSync(fd);
      unlinkSync(lock);
      throw err;
    }
    closeSync(fd);
    let state: JournalState;
    try {
      state = GrantJournal.#load(
        join(dir, "state.json"),
        io.noFollow ?? fsConstants.O_NOFOLLOW ?? 0,
      );
    } catch (err) {
      unlinkSync(lock);
      throw err;
    }
    return new GrantJournal(dir, state, io.writeState);
  }

  static #load(path: string, noFollow: number): JournalState {
    // One open; the check and the read use that one descriptor. Only an absent
    // entry is fresh state. Where the platform has O_NOFOLLOW, every symlink and
    // any other non-regular file refuses. Without it the flag is 0 (as in
    // confined-read.ts): a symlink to a regular file is followed, a dangling
    // symlink still refuses (an ENOENT open with an existing entry), and any
    // other non-regular file refuses.
    const notRegular = `bob: the Google journal state at ${path} is not a regular file; refusing`;
    const unreadable = `bob: the Google journal state at ${path} is unreadable; refusing`;
    let fd: number;
    try {
      fd = openSync(path, fsConstants.O_RDONLY | noFollow | (fsConstants.O_NONBLOCK ?? 0));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        try {
          lstatSync(path);
        } catch (gone) {
          if ((gone as NodeJS.ErrnoException)?.code === "ENOENT") return freshState();
          throw new GoogleStoreError(unreadable);
        }
        throw new GoogleStoreError(notRegular);
      }
      throw new GoogleStoreError(code === "ELOOP" ? notRegular : unreadable);
    }
    let raw: string;
    try {
      if (!fstatSync(fd).isFile()) throw new GoogleStoreError(notRegular);
      raw = readFileSync(fd, "utf8");
    } catch (err) {
      throw err instanceof GoogleStoreError ? err : new GoogleStoreError(unreadable);
    } finally {
      closeSync(fd);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new GoogleStoreError(`bob: the Google journal state at ${path} is not JSON; refusing`);
    }
    if (isState(parsed)) return parsed;
    const migrated = migrateVersion1(parsed);
    if (migrated !== undefined) return migrated;
    throw new GoogleStoreError(`bob: the Google journal state at ${path} is malformed; refusing`);
  }

  #commit(next: JournalState): void {
    if (!this.#writable) throw new GoogleStoreError("bob: the Google journal is closed");
    if (this.#failed) {
      throw new GoogleStoreError(
        "bob: a Google journal write failed; reopen the journal before it takes another write",
      );
    }
    try {
      this.#writeState(join(this.#dir, "state.json"), `${JSON.stringify(next)}\n`);
    } catch (err) {
      this.#failed = true;
      throw err;
    }
    this.#state = next;
  }

  // A date's counts; undefined for a date at or before the floor, whose counts were dropped.
  #counts(day: string): DailyCounts | undefined {
    if (!UTC_DATE.test(day)) throw new GoogleStoreError(`bob: "${day}" is not a UTC date`);
    const { daily, dailyFloor } = this.#state;
    if (dailyFloor !== "" && day <= dailyFloor) return undefined;
    return Object.hasOwn(daily, day) ? daily[day] : { requests: 0, items: 0, decodedBytes: 0 };
  }

  // Commit a date's new counts, dropping the oldest dates past MAX_DAILY_DATES.
  // False, with nothing written, when that drops this date itself.
  #commitCounts(day: string, counts: DailyCounts): boolean {
    const daily = { ...this.#state.daily, [day]: counts };
    const dates = Object.keys(daily).sort();
    let dailyFloor = this.#state.dailyFloor;
    for (const dropped of dates.slice(0, Math.max(0, dates.length - MAX_DAILY_DATES))) {
      delete daily[dropped];
      dailyFloor = dropped;
    }
    if (!Object.hasOwn(daily, day)) return false;
    this.#commit({ ...this.#state, daily, dailyFloor });
    return true;
  }

  get epoch(): number {
    return this.#state.epoch;
  }

  get pending(): readonly BrokerReceipt[] {
    return this.#state.pending;
  }

  get refusals(): readonly BrokerReceipt[] {
    return this.#state.refusals;
  }

  /** A UTC date's counts; undefined when they were dropped, and no reservation is made for that date. */
  daily(day: string): Readonly<DailyCounts & { day: string }> | undefined {
    const counts = this.#counts(day);
    return counts === undefined ? undefined : { day, ...counts };
  }

  /** Reserve one request against the daily limit. False when it would exceed it. */
  reserveRequest(day: string, limits: DailyLimits): boolean {
    const today = this.#counts(day);
    if (today === undefined || today.requests + 1 > limits.requests) return false;
    return this.#commitCounts(day, { ...today, requests: today.requests + 1 });
  }

  /**
   * Count processed items, including filtered items, and decoded bytes. False
   * when either would exceed its limit.
   */
  addUsage(day: string, items: number, decodedBytes: number, limits: DailyLimits): boolean {
    const today = this.#counts(day);
    if (today === undefined) return false;
    if (today.items + items > limits.items) return false;
    if (today.decodedBytes + decodedBytes > limits.decodedBytes) return false;
    return this.#commitCounts(day, {
      ...today,
      items: today.items + items,
      decodedBytes: today.decodedBytes + decodedBytes,
    });
  }

  bumpEpoch(): number {
    const epoch = this.#state.epoch + 1;
    this.#commit({ ...this.#state, epoch });
    return epoch;
  }

  addPending(receipt: BrokerReceipt): void {
    this.#commit({ ...this.#state, pending: [...this.#state.pending, receipt] });
  }

  clearPending(receiptId: string): void {
    this.#commit({
      ...this.#state,
      pending: this.#state.pending.filter((r) => r.receiptId !== receiptId),
    });
  }

  queueRefusal(receipt: BrokerReceipt): void {
    const refusals = [...this.#state.refusals, receipt].slice(-MAX_QUEUED_REFUSALS);
    this.#commit({ ...this.#state, refusals });
  }

  dropRefusal(receiptId: string): void {
    this.#commit({
      ...this.#state,
      refusals: this.#state.refusals.filter((r) => r.receiptId !== receiptId),
    });
  }

  /**
   * Refuse further writes and release the writer lock. A release that throws
   * leaves the lock held, and a later close tries it again.
   */
  close(): void {
    this.#writable = false;
    if (this.#lockReleased) return;
    try {
      unlinkSync(join(this.#dir, "writer.lock"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    this.#lockReleased = true;
  }
}
