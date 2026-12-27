// bob#478: the broker's single-writer journal, `<hostRoot>/google/<agent>/journal/`.
//
// It holds what must survive a restart: the grant epoch, the daily
// counters per UTC date, result receipts awaiting reconciliation and refusal
// receipts queued while the receipt store was down. One process holds
// `writer.lock` (on macOS the kernel's lock on it, which ends with the process;
// elsewhere the file, created exclusively); each state change is written to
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

const UTC_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * The one date check: a calendar date written "YYYY-MM-DD". 2028-02-29 is one;
 * 2026-02-29, 2026-02-30 and 2026-99-99 are not.
 */
function isUtcDate(value: string): boolean {
  const m = UTC_DATE.exec(value);
  if (m === null) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return day <= (month === 2 && leap ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0));
}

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

// Why a version 2 state is refused; undefined when it loads.
function version2Problem(v: Record<string, unknown>): string | undefined {
  const floor = v.dailyFloor;
  if (typeof floor !== "string" || (floor !== "" && !isUtcDate(floor))) {
    return 'its dailyFloor is neither "" nor a calendar date';
  }
  if (!isPlainObject(v.daily)) return "its daily counts are not an object";
  const dates = Object.entries(v.daily);
  if (dates.length > MAX_DAILY_DATES) return `it holds more than ${MAX_DAILY_DATES} dates`;
  for (const [day, counts] of dates) {
    if (!isUtcDate(day)) return "a daily counts key is not a calendar date";
    if (day <= floor) return "a daily counts date is at or before its dailyFloor";
    if (!isDailyCounts(counts)) return "a date's counts are malformed";
  }
  if (!isCount(v.epoch)) return "its epoch is not a count";
  if (!isQueues(v)) return "its pending or refusal queue is malformed";
  return undefined;
}

// Version 1 kept the counts of one date; it loads as that date's entry. Its
// fresh state is day "" with zero counts, so "" loads as no entry only when
// every count is zero: counts with no date are refused, never dropped.
function migrateVersion1(v: Record<string, unknown>): JournalState | string {
  if (!isCount(v.epoch)) return "its epoch is not a count";
  if (!isQueues(v)) return "its pending or refusal queue is malformed";
  if (!isPlainObject(v.daily)) return "its daily counts are not an object";
  const { day, ...counts } = v.daily;
  if (!isDailyCounts(counts)) return "its daily counts are malformed";
  if (day === "") {
    if (counts.requests !== 0 || counts.items !== 0 || counts.decodedBytes !== 0) {
      return 'its version 1 counts are not zero but have no date ("")';
    }
  } else if (typeof day !== "string" || !isUtcDate(day)) {
    return "its version 1 day is not a calendar date";
  }
  return {
    version: 2,
    epoch: v.epoch,
    daily: day === "" ? {} : { [day]: counts },
    dailyFloor: "",
    pending: v.pending as BrokerReceipt[],
    refusals: v.refusals as BrokerReceipt[],
  };
}

// A parsed state as version 2, or why it is refused.
function loadState(value: unknown): JournalState | string {
  if (!isPlainObject(value)) return "it is not an object";
  if (value.version === 2) return version2Problem(value) ?? (value as unknown as JournalState);
  if (value.version === 1) return migrateVersion1(value);
  return "its version is neither 1 nor 2";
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
  "GRANT_REVOKED",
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

const KERNEL_LOCK = process.platform === "darwin";

/**
 * macOS: opens the file with the kernel's exclusive lock; EAGAIN while another open has it. The
 * lock ends when this descriptor closes, at the latest with the process; no child inherits it.
 */
export function openLocked(path: string): number {
  const { O_CREAT, O_RDWR, O_NOFOLLOW, O_NONBLOCK } = fsConstants;
  const O_EXLOCK = 0x20;
  return openSync(path, O_CREAT | O_RDWR | O_NOFOLLOW | O_NONBLOCK | O_EXLOCK, 0o600);
}

export class GrantJournal {
  readonly #dir: string;
  #state: JournalState;
  #writable = true;
  #lockReleased = false;
  // Set by every state-file write that throws. A failure before the rename
  // leaves the file as it was; one after it (the directory sync) leaves the
  // file replaced while memory holds the old state. The error does not say
  // which, so the state on disk is uncertain: every further write is refused
  // until a reopen reads it.
  #failed = false;
  readonly #release: () => void;
  readonly #writeState: (path: string, data: string) => void;

  private constructor(
    dir: string,
    state: JournalState,
    release: () => void,
    writeState = writeFileDurable,
  ) {
    this.#dir = dir;
    this.#state = state;
    this.#release = release;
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
    const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW } = fsConstants;
    const held = `bob: another writer holds the Google journal (${lock})`;
    const taken = new GoogleStoreError(
      `${held}; if no bob process for this agent is running, remove that file`,
    );
    let fd: number;
    try {
      fd = KERNEL_LOCK
        ? openLocked(lock)
        : openSync(lock, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      // The kernel's lock: its process is alive, and without the file a second one would get in.
      if (code === "EAGAIN") {
        throw new GoogleStoreError(`${held}: end the other bob process of this agent`);
      }
      throw code === "EEXIST" ? taken : err;
    }
    try {
      // An older bob wrote its process id into the file, and there the file was the lock.
      if (KERNEL_LOCK && fstatSync(fd).size > 0) {
        throw new GoogleStoreError(
          `bob: the lock file of the Google journal is not empty (${lock}), as an older bob leaves it; end every bob process of this agent, then remove that file`,
        );
      }
      if (!KERNEL_LOCK) {
        (io.writeLockOwner ?? ((d: number) => writeFileSync(d, `${process.pid}\n`)))(fd);
      }
    } catch (err) {
      // A lock this open could not initialise is removed, so a later open can proceed.
      closeSync(fd);
      if (!KERNEL_LOCK) unlinkSync(lock);
      throw err;
    }
    if (!KERNEL_LOCK) closeSync(fd);
    const release = () => (KERNEL_LOCK ? closeSync(fd) : unlinkSync(lock));
    let state: JournalState;
    try {
      state = GrantJournal.#load(
        join(dir, "state.json"),
        io.noFollow ?? fsConstants.O_NOFOLLOW ?? 0,
      );
    } catch (err) {
      release();
      throw err;
    }
    return new GrantJournal(dir, state, release, io.writeState);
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
    const loaded = loadState(parsed);
    if (typeof loaded !== "string") return loaded;
    throw new GoogleStoreError(
      `bob: the Google journal state at ${path} is malformed; refusing (${loaded})`,
    );
  }

  #commit(next: JournalState): void {
    if (!this.#writable) throw new GoogleStoreError("bob: the Google journal is closed");
    if (this.#failed) {
      throw new GoogleStoreError(
        "bob: a Google journal write failed, so its state on disk is uncertain; close the grant and reopen the journal before it takes another write",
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
    if (!isUtcDate(day)) throw new GoogleStoreError(`bob: "${day}" is not a UTC calendar date`);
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
      this.#release();
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    this.#lockReleased = true;
  }
}
