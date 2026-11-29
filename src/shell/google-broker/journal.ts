// bob#478: the broker's single-writer journal, `<hostRoot>/google/<agent>/journal/`.
//
// It holds what must survive a restart: the grant epoch, the durable daily
// counters, result receipts awaiting reconciliation and refusal receipts queued
// while the receipt store was down. One process holds `writer.lock` (created
// exclusively); every change is written by fsync-and-rename before it is used.

import {
  closeSync,
  constants as fsConstants,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DailyLimits } from "./policy.js";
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

interface JournalState {
  version: 1;
  epoch: number;
  daily: { day: string; requests: number; items: number; decodedBytes: number };
  pending: BrokerReceipt[];
  refusals: BrokerReceipt[];
}

/** The most refusal receipts held locally while the store is down. */
export const MAX_QUEUED_REFUSALS = 256;

function freshState(): JournalState {
  return {
    version: 1,
    epoch: 1,
    daily: { day: "", requests: 0, items: 0, decodedBytes: 0 },
    pending: [],
    refusals: [],
  };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isState(value: unknown): value is JournalState {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const daily = v.daily as Record<string, unknown> | undefined;
  return (
    v.version === 1 &&
    isCount(v.epoch) &&
    daily !== null &&
    typeof daily === "object" &&
    typeof daily.day === "string" &&
    isCount(daily.requests) &&
    isCount(daily.items) &&
    isCount(daily.decodedBytes) &&
    Array.isArray(v.pending) &&
    Array.isArray(v.refusals) &&
    v.pending.every((r) => isReceipt(r, "result")) &&
    v.refusals.every((r) => isReceipt(r, "refusal"))
  );
}

const RECEIPT_KEYS = ["kind", "receiptId", "operation", "status", "counts", "handles"];

// The exact BrokerReceipt schema, with the kind its queue holds; any other field refuses.
function isReceipt(value: unknown, kind: "result" | "refusal"): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (Object.keys(r).some((key) => !RECEIPT_KEYS.includes(key))) return false;
  if (r.kind !== kind || typeof r.receiptId !== "string" || typeof r.operation !== "string")
    return false;
  if (r.status !== undefined && typeof r.status !== "string") return false;
  if (
    r.handles !== undefined &&
    !(Array.isArray(r.handles) && r.handles.every((h) => typeof h === "string"))
  )
    return false;
  if (r.counts === undefined) return true;
  const c = r.counts as Record<string, unknown> | null;
  return (
    c !== null &&
    typeof c === "object" &&
    Object.keys(c).sort().join() === "filtered,items,requests" &&
    Object.values(c).every(isCount)
  );
}

export class GrantJournal {
  readonly #dir: string;
  #state: JournalState;
  #open = true;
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
      state = GrantJournal.#load(join(dir, "state.json"));
    } catch (err) {
      unlinkSync(lock);
      throw err;
    }
    return new GrantJournal(dir, state, io.writeState);
  }

  static #load(path: string): JournalState {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return freshState();
      throw new GoogleStoreError(
        `bob: the Google journal state at ${path} is unreadable; refusing`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new GoogleStoreError(`bob: the Google journal state at ${path} is not JSON; refusing`);
    }
    if (!isState(parsed)) {
      throw new GoogleStoreError(`bob: the Google journal state at ${path} is malformed; refusing`);
    }
    return parsed;
  }

  #commit(next: JournalState): void {
    if (!this.#open) throw new GoogleStoreError("bob: the Google journal is closed");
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

  #today(day: string): JournalState["daily"] {
    return this.#state.daily.day === day
      ? this.#state.daily
      : { day, requests: 0, items: 0, decodedBytes: 0 };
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

  daily(day: string): Readonly<JournalState["daily"]> {
    return { ...this.#today(day) };
  }

  /** Reserve one request against the daily limit, durably. False when it would exceed it. */
  reserveRequest(day: string, limits: DailyLimits): boolean {
    const today = this.#today(day);
    if (today.requests + 1 > limits.requests) return false;
    this.#commit({ ...this.#state, daily: { ...today, requests: today.requests + 1 } });
    return true;
  }

  /** Count kept items and decoded bytes, durably. False when either would exceed its limit. */
  addUsage(day: string, items: number, decodedBytes: number, limits: DailyLimits): boolean {
    const today = this.#today(day);
    if (today.items + items > limits.items) return false;
    if (today.decodedBytes + decodedBytes > limits.decodedBytes) return false;
    this.#commit({
      ...this.#state,
      daily: {
        ...today,
        items: today.items + items,
        decodedBytes: today.decodedBytes + decodedBytes,
      },
    });
    return true;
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

  /** Release the writer lock. */
  close(): void {
    if (!this.#open) return;
    this.#open = false;
    try {
      unlinkSync(join(this.#dir, "writer.lock"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
  }
}
