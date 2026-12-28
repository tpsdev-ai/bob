// bob#478: the read broker's core. `admittedDispatch(admission, grant, operation)`
// is the caller-facing path to a Google read. It takes no origin from its
// caller: the origin is the admission's bound one, it must be a question
// in `bob talk`, and the admission token must be live. Before transport, each
// request and retry re-reads the policy and re-checks the bound origin, the
// live token, the grant, expiry, the operation, its parameters and the budgets;
// the first request does so again after the intent receipt, and a retry writes
// no other. After transport and before
// content is published it re-checks the origin, the token and the grant;
// publication also needs the final policy's operation, fields, labels and
// calendar. The caller gets a status code, bounded counts and broker-minted
// handles; content stays broker-held for a later stage's renderer.

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AdmissionToken, TurnAdmission } from "../turn-admission.js";
import type { TurnOrigin } from "../turn-origin.js";
import { clearCachedTokens } from "./credentials.js";
import { DecodeRefusal, decodeMessagePayload } from "./decoder.js";
import {
  authorizeAndDispatch,
  type BrokerServices,
  type DispatchOutcome,
  type ProviderRequest,
  serviceFor,
} from "./dispatch.js";
import { type BrokerReceipt, GrantJournal, type RefusalStatus } from "./journal.js";
import {
  type BrokerOperation,
  type ClassifiedOperation,
  classifyOperation,
  METADATA_HEADERS,
  type OperationDenial,
  parseInstant,
} from "./operations.js";
import {
  calendarEntryProblem,
  calendarForAlias,
  effectiveTaskLimits,
  type GooglePolicy,
  googlePolicyDir,
  grantIsCurrent,
  labelIdForAlias,
  readGooglePolicy,
  type TaskLimits,
} from "./policy.js";

/**
 * Where receipts go: an injected store that declares an identity other than
 * the agent's. A receipt can be delivered more than once (a `receiptId` may
 * reach the store again), and a queued one is written only by a later write or
 * a reconciliation. When a journal clear fails before its rename after the store
 * accepted a receipt, the entry stays in `state.json` and a later replay or
 * reconciliation, including one from a replacement grant, writes it again. A
 * store must tolerate a repeated (kind, `receiptId`), which names the same
 * record each time. An intent and its result share a `receiptId` but differ in
 * kind, so they are two records. This interface does not deduplicate.
 */
export interface BrokerReceiptStore {
  readonly identity: string;
  /**
   * Write one receipt. A (kind, `receiptId`) may arrive again, after a
   * journal clear fails. The Flair-backed store skips it only after an earlier
   * write completed in the same instance; overlapping calls or a new instance
   * may send another PUT.
   */
  write(receipt: BrokerReceipt): Promise<void>;
}

/** What the broker holds behind a handle. Never returned by admittedDispatch. */
export type HeldContent =
  | {
      readonly kind: "message";
      readonly headers: Readonly<Record<string, string>>;
      readonly text: string;
      readonly parts: readonly { filename: string; mimeType: string; size: number }[];
      readonly cut?: true;
    }
  | { readonly kind: "thread"; readonly members: readonly HeldContent[] }
  | {
      readonly kind: "event";
      readonly fields: Readonly<Record<string, string>>;
      /** In a list: the event has a permitted description, which only a detail read keeps. */
      readonly described?: true;
    };

export type BrokerDenial =
  | OperationDenial
  | "NO_GRANT"
  | "ORIGIN_NOT_ADMITTED"
  | "NO_LIVE_ADMISSION"
  | "POLICY_INVALID"
  | "GRANT_STALE"
  | "GRANT_REVOKED"
  | "GRANT_EXPIRED"
  | "OPERATION_NOT_GRANTED"
  | "PROBE_NOT_ADMITTED"
  | "SERVICE_MISSING"
  | "UNKNOWN_HANDLE"
  | "UNKNOWN_LABEL"
  | "UNKNOWN_CALENDAR"
  | "CALENDAR_REFUSED"
  | "HOSTILE_CURSOR"
  | "BUDGET_EXHAUSTED"
  | "DAILY_LIMIT"
  | "RECEIPT_UNAVAILABLE"
  | "RECONCILIATION_PENDING"
  | "INVALID_REQUEST"
  | "SERVICE_UNAVAILABLE"
  | "REDIRECT_REFUSED"
  | "RESPONSE_TOO_LARGE"
  | "MALFORMED_RESPONSE"
  | "UPSTREAM_FAILED"
  | "DECODE_REFUSED";

// The journal accepts exactly these codes as refusal statuses (a type error otherwise).
const DENIALS_MATCH: [BrokerDenial] extends [RefusalStatus]
  ? [RefusalStatus] extends [BrokerDenial]
    ? true
    : never
  : never = true;
void DENIALS_MATCH;

export interface BrokerCounts {
  readonly items: number;
  readonly filtered: number;
  readonly requests: number;
  readonly pages: number;
}

export type BrokerResult =
  | {
      readonly status: "ok";
      readonly counts: BrokerCounts;
      readonly handles: readonly string[];
      readonly cursor?: string;
    }
  | { readonly status: "denied"; readonly code: BrokerDenial };

/** Attempts per operation: the first request and at most one retry. */
export const MAX_ATTEMPTS = 2;

type Admission = Pick<TurnAdmission, "readAdmittedOrigin" | "activeAdmission">;

/** Calendar reads have their own pages and items; the other counters are shared. */
interface TaskUsage {
  pages: number;
  items: number;
  calendarPages: number;
  calendarItems: number;
  requests: number;
  decodedBytes: number;
}

interface HandleRecord {
  readonly kind: "message" | "thread" | "event";
  readonly providerId: string;
  readonly calendar?: string;
  /** A message's thread, once a read of the message named it. */
  readonly threadId?: string;
  readonly token: AdmissionToken;
  readonly revision: number;
  readonly account: string;
}

interface CursorRecord {
  readonly name: ClassifiedOperation["name"];
  readonly paramsKey: string;
  readonly account: string;
  readonly revision: number;
  readonly token: AdmissionToken;
  readonly usage: TaskUsage;
  readonly pageToken: string;
  readonly calendarId?: string;
  // A Gmail list's resolved label IDs (labelKey), compared on each continuation.
  readonly labelKey?: string;
  consumed: boolean;
}

/** The policy and admission token one turn opened with. */
export interface GrantTurn {
  readonly policy: GooglePolicy;
  readonly token: AdmissionToken;
  /** Called when the broker or the token's reader finds that `policy` does not hold. */
  readonly lost?: () => void;
}

interface GrantState {
  readonly hostRoot: string;
  readonly agent: string;
  readonly services: BrokerServices;
  readonly receipts: BrokerReceiptStore;
  readonly now: () => Date;
  readonly journal: GrantJournal;
  readonly revision: number;
  readonly account: string;
  readonly epoch: number;
  readonly turn: GrantTurn | undefined;
  readonly held: Map<string, HeldContent>;
  readonly handles: Map<string, HandleRecord>;
  readonly cursors: Map<string, CursorRecord>;
  readonly usage: WeakMap<AdmissionToken, TaskUsage>;
  // The latest observation of each handle; only that observation publishes content.
  readonly observed: Map<string, number>;
  observations: number;
  // Provider message ids: the latest observation that found each one filtered,
  // and the ids each handle's held content carries.
  readonly filteredAt: Map<string, number>;
  readonly heldIds: Map<string, readonly string[]>;
  // The observation that published each handle's held content.
  readonly heldAt: Map<string, number>;
  // Reads between admittedDispatch's entry and return, and a running
  // reconciliation; the journal closes after the last.
  inFlight: number;
  // One refusal drain at a time, so concurrent drains do not replay a refusal twice;
  // a refusal whose journal drop then fails can be replayed again.
  draining: boolean;
  // The running reconciliation, which a concurrent call shares.
  reconciling: Promise<{ remaining: number }> | undefined;
  closed: boolean;
}

/** An opened grant. Opaque: its state is held by the broker. */
export interface GoogleGrant {
  readonly agent: string;
}

const grants = new WeakMap<GoogleGrant, GrantState>();

export class GoogleGrantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleGrantError";
  }
}

/** Open an agent's grant: read its policy and take its journal's writer lock. */
export function openGoogleGrant(opts: {
  hostRoot: string;
  agent: string;
  services: BrokerServices;
  receipts: BrokerReceiptStore;
  now?: () => Date;
  /** The broker-held content store (test seam; default a private map). */
  held?: Map<string, HeldContent>;
  /** Bind the grant to one turn: `recheck` refuses another token and a policy that differs. */
  turn?: GrantTurn;
}): GoogleGrant {
  const { turn } = opts;
  const { now } = opts;
  if (turn && !grantIsCurrent(opts.hostRoot, turn.policy, now && (() => now().getTime()))) {
    turn.lost?.();
    throw new GoogleGrantError("bob: the Google grant has changed or ended");
  }
  const policy = turn?.policy ?? readGooglePolicy(opts.hostRoot, opts.agent);
  if (policy === undefined) {
    throw new GoogleGrantError(`bob: agent "${opts.agent}" has no Google policy`);
  }
  if (policy.status !== "active") {
    throw new GoogleGrantError(
      policy.status === "revoking"
        ? `bob: agent "${opts.agent}"'s Google grant is revoking; finish it with bob google revoke`
        : `bob: agent "${opts.agent}"'s Google grant is ${policy.status}; run bob google setup to grant it again`,
    );
  }
  if (
    typeof opts.receipts?.identity !== "string" ||
    opts.receipts.identity === "" ||
    opts.receipts.identity === opts.agent
  ) {
    throw new GoogleGrantError(
      "bob: the Google receipt store must declare an identity other than the agent's",
    );
  }
  const journal = GrantJournal.open(join(googlePolicyDir(opts.hostRoot, opts.agent), "journal"));
  const grant: GoogleGrant = Object.freeze({ agent: opts.agent });
  grants.set(grant, {
    hostRoot: opts.hostRoot,
    agent: opts.agent,
    services: { ...opts.services },
    receipts: opts.receipts,
    now: opts.now ?? (() => new Date()),
    journal,
    revision: policy.revision,
    account: policy.account,
    epoch: journal.epoch,
    turn: opts.turn === undefined ? undefined : { ...opts.turn },
    held: opts.held ?? new Map(),
    handles: new Map(),
    cursors: new Map(),
    usage: new WeakMap(),
    observed: new Map(),
    observations: 0,
    filteredAt: new Map(),
    heldIds: new Map(),
    heldAt: new Map(),
    inFlight: 0,
    draining: false,
    reconciling: undefined,
    closed: false,
  });
  return grant;
}

/**
 * Forget every handle and held content, and release the journal lock once the
 * reads and reconciliation in flight have settled. A release that failed is
 * tried again by closing the grant again.
 */
export function closeGoogleGrant(grant: GoogleGrant): void {
  const state = grants.get(grant);
  if (state === undefined) return;
  if (!state.closed) {
    state.closed = true;
    state.held.clear();
    state.handles.clear();
    state.cursors.clear();
    state.observed.clear();
    state.filteredAt.clear();
    state.heldIds.clear();
    state.heldAt.clear();
  }
  if (state.inFlight === 0) state.journal.close();
}

// The last read or reconciliation of a closed grant releases the journal lock.
// A release that throws leaves the lock held; closing the grant again retries it.
function settle(state: GrantState): void {
  state.inFlight -= 1;
  if (!state.closed || state.inFlight > 0) return;
  try {
    state.journal.close();
  } catch {
    // the lock stays held until a later closeGoogleGrant releases it
  }
}

/**
 * The content the broker published for a handle, when the handle was issued
 * under `token` and its latest observation is the one that published.
 */
export function heldContent(
  grant: GoogleGrant,
  handle: string,
  token: AdmissionToken,
): HeldContent | undefined {
  const state = grants.get(grant);
  if (state === undefined || state.closed) return undefined;
  const record = state.handles.get(handle);
  if (record === undefined || record.token !== token) return undefined;
  if (state.observed.get(handle) !== state.heldAt.get(handle)) return undefined;
  return state.held.get(handle);
}

/**
 * A new handle, under `token`, for the thread of a message handle whose read
 * named one. Undefined for another handle, and for one issued under another token.
 */
export function threadHandleFor(
  grant: GoogleGrant,
  handle: string,
  token: AdmissionToken,
): string | undefined {
  const state = grants.get(grant);
  if (state === undefined || state.closed) return undefined;
  const message = state.handles.get(handle);
  if (message?.threadId === undefined || message.token !== token) return undefined;
  const thread = { ...message, kind: "thread", threadId: undefined } as const;
  const minted = newId("h");
  state.handles.set(minted, { ...thread, providerId: message.threadId });
  return minted;
}

/**
 * Bump the grant epoch (revocation's mechanism): every request decided under
 * the old epoch is refused when it rechecks, including after a pending
 * transport call returns. It also clears this process's cached access tokens
 * for the agent.
 */
export async function bumpGrantEpoch(grant: GoogleGrant): Promise<void> {
  const state = grants.get(grant);
  if (state === undefined || state.closed) throw new GoogleGrantError("bob: no open grant");
  clearCachedTokens(state.agent);
  state.journal.bumpEpoch();
}

const newId = (prefix: string): string => `${prefix}${randomBytes(16).toString("base64url")}`;

// A filtered result removes a handle's held content only when an older read
// published it: a newer read's copy stays.
function dropHeldBefore(state: GrantState, handle: string, observation: number): void {
  if ((state.heldAt.get(handle) ?? 0) < observation) state.held.delete(handle);
}
const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

async function writeReceipt(state: GrantState, receipt: BrokerReceipt): Promise<boolean> {
  try {
    await state.receipts.write(receipt);
  } catch {
    return false;
  }
  // The store is up: send what queued while it was down. One drain at a time.
  if (state.draining) return true;
  state.draining = true;
  try {
    for (const queued of [...state.journal.refusals]) {
      try {
        await state.receipts.write(queued);
      } catch {
        break;
      }
      // A failed clear stops the replay. A failure before the rename leaves the
      // original state file, and the entry queued in it; a failure after it
      // leaves the disk state uncertain, so the journal refuses writes until
      // reopened. Either way the write that started the replay has still
      // succeeded.
      try {
        state.journal.dropRefusal(queued.receiptId);
      } catch {
        break;
      }
    }
  } finally {
    state.draining = false;
  }
  return true;
}

/**
 * Write each result receipt that failed, from the journal; no read is
 * repeated. One reconciliation runs per grant at a time: a call made while the
 * grant is still open shares a running one, and a call after the grant is
 * closed is refused. It holds the journal open like a read in flight. A
 * receipt write started before the close may finish after it; once the grant
 * is closed, no further pending receipt write is started.
 */
export async function reconcileReceipts(grant: GoogleGrant): Promise<{ remaining: number }> {
  const state = grants.get(grant);
  if (state === undefined || state.closed) throw new GoogleGrantError("bob: no open grant");
  if (state.reconciling !== undefined) return state.reconciling;
  // A concurrent call only joins this one, so this call clears the slot.
  state.reconciling = reconcile(state);
  try {
    return await state.reconciling;
  } finally {
    state.reconciling = undefined;
  }
}

async function reconcile(state: GrantState): Promise<{ remaining: number }> {
  state.inFlight += 1;
  try {
    for (const pending of [...state.journal.pending]) {
      if (state.closed) break;
      if (!(await writeReceipt(state, pending))) break;
      state.journal.clearPending(pending.receiptId);
    }
    return { remaining: state.journal.pending.length };
  } finally {
    settle(state);
  }
}

/** bob#613: only `bob talk` asks. No turn of a running agent has this origin (turn-origin.ts). */
const isPrivate = (origin: TurnOrigin | undefined): boolean => origin?.kind === "talk";

type Check = { ok: true; policy: GooglePolicy } | { ok: false; code: BrokerDenial };

// The bound origin, the live token, then the policy as it is on disk now.
function recheck(state: GrantState, admission: Admission, token: AdmissionToken): Check {
  if (state.closed) return { ok: false, code: "NO_GRANT" };
  if (!isPrivate(admission.readAdmittedOrigin())) return { ok: false, code: "ORIGIN_NOT_ADMITTED" };
  if (admission.activeAdmission() !== token) return { ok: false, code: "NO_LIVE_ADMISSION" };
  if (state.turn !== undefined && token !== state.turn.token) {
    return { ok: false, code: "NO_LIVE_ADMISSION" };
  }
  const check = checkPolicy(state);
  if (!check.ok) state.turn?.lost?.();
  return check;
}

function checkPolicy(state: GrantState): Check {
  let policy: GooglePolicy | undefined;
  try {
    policy = readGooglePolicy(state.hostRoot, state.agent);
  } catch {
    return { ok: false, code: "POLICY_INVALID" };
  }
  if (policy === undefined) return { ok: false, code: "NO_GRANT" };
  // Revocation's disable: any status but active refuses, at any revision.
  if (policy.status !== "active") return { ok: false, code: "GRANT_REVOKED" };
  if (policy.revision !== state.revision || policy.account !== state.account) {
    return { ok: false, code: "GRANT_STALE" };
  }
  if (state.journal.epoch !== state.epoch) return { ok: false, code: "GRANT_STALE" };
  if (!(Date.parse(policy.expiresAt) > state.now().getTime())) {
    return { ok: false, code: "GRANT_EXPIRED" };
  }
  if (state.turn !== undefined && !isDeepStrictEqual(policy, state.turn.policy)) {
    return { ok: false, code: "GRANT_STALE" };
  }
  return { ok: true, policy };
}

/** Whether `recheck` passes now for this grant and the live admission. */
export function grantHolds(admission: Admission, grant: GoogleGrant): boolean {
  const state = grants.get(grant);
  if (state === undefined) return false;
  try {
    const token = admission.activeAdmission();
    return token !== undefined && recheck(state, admission, token).ok;
  } catch {
    return false;
  }
}

const PROVIDER_ID = /^[A-Za-z0-9_-]{1,256}$/;
// Calendar event ids run to 1024 characters.
const EVENT_ID = /^[A-Za-z0-9_-]{1,1024}$/;

function paramsKey(op: ClassifiedOperation): string {
  if (op.class !== "read") return "";
  if (op.name === "messages.list" || op.name === "threads.list") {
    const { cursor: _c, ...rest } = op.params;
    return JSON.stringify({ ...rest, labelIds: [...rest.labelIds].sort() });
  }
  if (op.name === "events.list") {
    const { cursor: _c, ...rest } = op.params;
    return JSON.stringify({ calendar: op.calendar, ...rest });
  }
  return "";
}

type Resolution =
  | { ok: true; request: ProviderRequest; pages: number; calendarId?: string; labelKey?: string }
  | { ok: false; code: BrokerDenial };

/** The counters, and the limits of the same names, that an operation is held to. */
function countersOf(name: string) {
  return name.startsWith("events.")
    ? ({ pages: "calendarPages", items: "calendarItems" } as const)
    : ({ pages: "pages", items: "items" } as const);
}

/** A Gmail list's label aliases resolved under `policy`, as one normalized key. */
function labelKey(policy: GooglePolicy, aliases: readonly string[]): string | undefined {
  const ids: string[] = [];
  for (const alias of aliases) {
    const id = labelIdForAlias(policy, alias);
    if (id === undefined) return undefined;
    ids.push(id);
  }
  return JSON.stringify(ids.sort());
}

// Map aliases and handles to the provider IDs the grant stores, from the fresh policy.
function resolve(
  state: GrantState,
  policy: GooglePolicy,
  op: Extract<ClassifiedOperation, { class: "read" }>,
  token: AdmissionToken,
  limits: TaskLimits,
  usage: TaskUsage,
  cursor: CursorRecord | undefined,
): Resolution {
  const counter = countersOf(op.name).items;
  const remaining = limits[counter] - usage[counter];
  switch (op.name) {
    case "messages.list":
    case "threads.list": {
      const labelIds: string[] = [];
      for (const alias of op.params.labelIds) {
        const id = labelIdForAlias(policy, alias);
        if (id === undefined) return { ok: false, code: "UNKNOWN_LABEL" };
        labelIds.push(id);
      }
      if (op.params.q !== undefined && op.params.q.length > limits.queryChars)
        return { ok: false, code: "QUERY_REFUSED" };
      if (remaining <= 0) return { ok: false, code: "BUDGET_EXHAUSTED" };
      const max = Math.min(op.params.maxResults ?? limits.items, remaining);
      const query: [string, string][] = [];
      if (op.params.q !== undefined) query.push(["q", op.params.q]);
      query.push(["maxResults", String(max)]);
      for (const id of labelIds) query.push(["labelIds", id]);
      query.push(["includeSpamTrash", "false"]);
      if (cursor !== undefined) query.push(["pageToken", cursor.pageToken]);
      const path = `/gmail/v1/users/me/${op.name === "messages.list" ? "messages" : "threads"}`;
      return {
        ok: true,
        request: { name: op.name, path, query },
        pages: 1,
        labelKey: labelKey(policy, op.params.labelIds),
      };
    }
    case "messages.get":
    case "threads.get": {
      const record = state.handles.get(op.handle);
      const kind = op.name === "messages.get" ? "message" : "thread";
      if (
        record === undefined ||
        record.kind !== kind ||
        record.token !== token ||
        record.revision !== state.revision ||
        record.account !== state.account
      ) {
        return { ok: false, code: "UNKNOWN_HANDLE" };
      }
      if (remaining <= 0) return { ok: false, code: "BUDGET_EXHAUSTED" };
      const query: [string, string][] = [["format", op.params.format]];
      if (op.params.format === "metadata") {
        for (const h of METADATA_HEADERS) query.push(["metadataHeaders", h]);
      }
      const path = `/gmail/v1/users/me/${kind === "message" ? "messages" : "threads"}/${record.providerId}`;
      return { ok: true, request: { name: op.name, path, query }, pages: 0 };
    }
    case "events.list":
    case "events.get": {
      const entry = calendarForAlias(policy, op.calendar);
      if (entry === undefined) return { ok: false, code: "UNKNOWN_CALENDAR" };
      if (calendarEntryProblem(entry) !== undefined) return { ok: false, code: "CALENDAR_REFUSED" };
      const calPath = `/calendar/v3/calendars/${encodeURIComponent(entry.id)}/events`;
      if (remaining <= 0) return { ok: false, code: "BUDGET_EXHAUSTED" };
      if (op.name === "events.get") {
        const record = state.handles.get(op.handle);
        if (
          record === undefined ||
          record.kind !== "event" ||
          record.calendar !== entry.id ||
          record.token !== token ||
          record.revision !== state.revision ||
          record.account !== state.account
        ) {
          return { ok: false, code: "UNKNOWN_HANDLE" };
        }
        return {
          ok: true,
          request: { name: op.name, path: `${calPath}/${record.providerId}`, query: [] },
          pages: 0,
          calendarId: entry.id,
        };
      }
      const window =
        (parseInstant(op.params.timeMax) ?? 0) - (parseInstant(op.params.timeMin) ?? 0);
      if (!(window > 0) || window > limits.windowDays * 86_400_000)
        return { ok: false, code: "INVALID_PARAMETER" };
      const max = Math.min(op.params.maxResults ?? limits.calendarItems, remaining);
      const query: [string, string][] = [
        ["timeMin", op.params.timeMin],
        ["timeMax", op.params.timeMax],
        ["singleEvents", "true"],
        ["orderBy", "startTime"],
        ["maxResults", String(max)],
      ];
      if (cursor !== undefined) query.push(["pageToken", cursor.pageToken]);
      return {
        ok: true,
        request: { name: op.name, path: calPath, query },
        pages: 1,
        calendarId: entry.id,
      };
    }
  }
}

const KEEP_FILTER_OUT = ["SPAM", "TRASH", "DRAFT", "CHAT"];

/**
 * Round 7's per-message predicate: a message's content is kept only when its
 * own labels hold INBOX, one of the grant's labels or SENT (the account's own
 * replies), and none of SPAM, TRASH, DRAFT, CHAT. Missing labels keep nothing.
 */
export function messageKeepable(labelIds: unknown, policy: GooglePolicy): boolean {
  if (!Array.isArray(labelIds) || !labelIds.every((l) => typeof l === "string")) return false;
  if (labelIds.some((l) => KEEP_FILTER_OUT.includes(l))) return false;
  const granted = new Set(policy.labels.map((l) => l.id));
  return labelIds.some((l) => l === "INBOX" || l === "SENT" || granted.has(l));
}

const HEADER_FIELD: Readonly<Record<string, string>> = {
  From: "from",
  To: "to",
  Subject: "subject",
  Date: "date",
};
const EVENT_FIELDS = ["summary", "start", "end", "location", "description"] as const;
const EVENT_TEXT_FIELDS = ["summary", "location", "description"] as const;
const EVENT_TIME_PARTS = ["date", "dateTime", "timeZone"] as const;

/**
 * An event field's published text: a text field only when it is a string, a
 * time only its string `date`, `dateTime` and `timeZone` parts.
 */
function projectEventField(field: string, raw: unknown): string | undefined {
  if ((EVENT_TEXT_FIELDS as readonly string[]).includes(field)) {
    return typeof raw === "string" ? raw : undefined;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const kept: Record<string, string> = {};
  for (const part of EVENT_TIME_PARTS) {
    const value = (raw as Record<string, unknown>)[part];
    if (typeof value === "string") kept[part] = value;
  }
  return JSON.stringify(kept);
}

interface Processed {
  ok: true;
  minted: Array<[string, HandleRecord, HeldContent | undefined]>;
  items: number;
  filtered: number;
  decodedBytes: number;
  // The largest single item's decoded bytes (checked against itemBytes).
  largestItem?: number;
  nextPageToken?: string;
  keptIds?: string[];
  filteredIds?: string[];
}

type ProcessOutcome = Processed | { ok: false; code: BrokerDenial };

function decodeMember(
  message: Record<string, unknown>,
  policy: GooglePolicy,
  format: "metadata" | "full",
  limits: TaskLimits,
  remainingBytes: number,
): { kept: HeldContent | undefined; bytes: number } {
  if (!messageKeepable(message.labelIds, policy)) return { kept: undefined, bytes: 0 };
  const keepHeaders = METADATA_HEADERS.filter((h) =>
    policy.fields.includes(HEADER_FIELD[h] as GooglePolicy["fields"][number]),
  );
  const decoded = decodeMessagePayload(
    message.payload,
    { itemBytes: limits.itemBytes, remainingBytes },
    keepHeaders,
    format,
    policy.fields.includes("body"),
  );
  const { headers, text, parts, cut } = decoded;
  return {
    kept: { kind: "message", headers, text, parts, ...(cut ? { cut } : {}) },
    bytes: decoded.decodedBytes,
  };
}

function processResult(
  state: GrantState,
  policy: GooglePolicy,
  op: Extract<ClassifiedOperation, { class: "read" }>,
  json: unknown,
  token: AdmissionToken,
  limits: TaskLimits,
  usage: TaskUsage,
  maxItems: number,
  observation: number,
): ProcessOutcome {
  const record = (json ?? {}) as Record<string, unknown>;
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    return { ok: false, code: "MALFORMED_RESPONSE" };
  }
  const base = { token, revision: state.revision, account: state.account };
  const next =
    typeof record.nextPageToken === "string" && record.nextPageToken !== ""
      ? { nextPageToken: record.nextPageToken }
      : {};
  const remainingBytes = limits.decodedBytes - usage.decodedBytes;
  try {
    switch (op.name) {
      case "messages.list":
      case "threads.list": {
        const key = op.name === "messages.list" ? "messages" : "threads";
        const list = record[key] ?? [];
        if (!Array.isArray(list) || list.length > maxItems)
          return { ok: false, code: "MALFORMED_RESPONSE" };
        const minted: Processed["minted"] = [];
        for (const entry of list) {
          const id = (entry as { id?: unknown })?.id;
          if (typeof id !== "string" || !PROVIDER_ID.test(id))
            return { ok: false, code: "MALFORMED_RESPONSE" };
          minted.push([
            newId("h"),
            { kind: key === "messages" ? "message" : "thread", providerId: id, ...base },
            undefined,
          ]);
        }
        return { ok: true, minted, items: list.length, filtered: 0, decodedBytes: 0, ...next };
      }
      case "messages.get": {
        // The response must be the resource the handle is bound to.
        if (record.id !== state.handles.get(op.handle)?.providerId)
          return { ok: false, code: "MALFORMED_RESPONSE" };
        const { kept, bytes } = decodeMember(
          record,
          policy,
          op.params.format,
          limits,
          remainingBytes,
        );
        const handleRecord = state.handles.get(op.handle) as HandleRecord;
        const { threadId } = record;
        const named = typeof threadId === "string" && PROVIDER_ID.test(threadId);
        const read = named ? { ...handleRecord, threadId } : handleRecord;
        return {
          ok: true,
          minted: kept === undefined ? [] : [[op.handle, read, kept]],
          items: 1,
          filtered: kept === undefined ? 1 : 0,
          decodedBytes: bytes,
          largestItem: bytes,
          keptIds: kept === undefined ? [] : [handleRecord.providerId],
          filteredIds: kept === undefined ? [handleRecord.providerId] : [],
        };
      }
      case "threads.get": {
        if (record.id !== state.handles.get(op.handle)?.providerId)
          return { ok: false, code: "MALFORMED_RESPONSE" };
        const members = record.messages;
        if (!Array.isArray(members)) return { ok: false, code: "MALFORMED_RESPONSE" };
        // A member now filtered drops the held thread and every held copy of that
        // member, and marks it filtered at this observation, even if this read then refuses.
        for (const m of members) {
          const seen = m as { id?: unknown; labelIds?: unknown } | null;
          if (messageKeepable(seen?.labelIds, policy)) continue;
          dropHeldBefore(state, op.handle, observation);
          const id = seen?.id;
          if (typeof id !== "string") continue;
          if ((state.filteredAt.get(id) ?? 0) < observation) state.filteredAt.set(id, observation);
          for (const [held, ids] of state.heldIds)
            if (ids.includes(id)) dropHeldBefore(state, held, observation);
        }
        // Every member counts against the budget, kept or not.
        if (usage.items + members.length > limits.items)
          return { ok: false, code: "BUDGET_EXHAUSTED" };
        const kept: HeldContent[] = [];
        const keptIds: string[] = [];
        const filteredIds: string[] = [];
        let filtered = 0;
        let bytes = 0;
        let largest = 0;
        for (const member of members) {
          if (member === null || typeof member !== "object")
            return { ok: false, code: "MALFORMED_RESPONSE" };
          const memberId = (member as { id?: unknown }).id;
          if (typeof memberId !== "string") return { ok: false, code: "MALFORMED_RESPONSE" };
          const one = decodeMember(
            member as Record<string, unknown>,
            policy,
            op.params.format,
            limits,
            remainingBytes - bytes,
          );
          if (one.kept === undefined) {
            filtered += 1;
            filteredIds.push(memberId);
          } else {
            kept.push(one.kept);
            keptIds.push(memberId);
          }
          bytes += one.bytes;
          largest = Math.max(largest, one.bytes);
        }
        const handleRecord = state.handles.get(op.handle) as HandleRecord;
        return {
          ok: true,
          minted: [[op.handle, handleRecord, { kind: "thread", members: kept }]],
          items: members.length,
          filtered,
          decodedBytes: bytes,
          largestItem: largest,
          keptIds,
          filteredIds,
        };
      }
      case "events.list":
      case "events.get": {
        if (op.name === "events.get" && record.id !== state.handles.get(op.handle)?.providerId)
          return { ok: false, code: "MALFORMED_RESPONSE" };
        const list = op.name === "events.list" ? (record.items ?? []) : [record];
        if (!Array.isArray(list) || list.length > maxItems)
          return { ok: false, code: "MALFORMED_RESPONSE" };
        const entry = calendarForAlias(policy, op.calendar);
        if (entry === undefined) return { ok: false, code: "UNKNOWN_CALENDAR" };
        const minted: Processed["minted"] = [];
        let bytes = 0;
        let largest = 0;
        for (const item of list) {
          const id = (item as { id?: unknown })?.id;
          if (typeof id !== "string" || !EVENT_ID.test(id))
            return { ok: false, code: "MALFORMED_RESPONSE" };
          const fields: Record<string, string> = {};
          let described = false;
          let itemBytes = 0;
          for (const field of EVENT_FIELDS) {
            if (!policy.fields.includes(field)) continue;
            const value = projectEventField(field, (item as Record<string, unknown>)[field]);
            // A list keeps no description, only that there is one; a detail read keeps a permitted
            // one that fits the limits.
            if (field === "description" && op.name === "events.list") {
              described = value !== undefined && value.trim() !== "";
              continue;
            }
            if (value === undefined) continue;
            itemBytes += Buffer.byteLength(value, "utf8");
            fields[field] = value;
          }
          if (itemBytes > limits.itemBytes) return { ok: false, code: "DECODE_REFUSED" };
          if (bytes + itemBytes > remainingBytes) return { ok: false, code: "BUDGET_EXHAUSTED" };
          bytes += itemBytes;
          largest = Math.max(largest, itemBytes);
          const handle = op.name === "events.get" ? op.handle : newId("h");
          const handleRecord =
            op.name === "events.get"
              ? (state.handles.get(op.handle) as HandleRecord)
              : { kind: "event" as const, providerId: id, calendar: entry.id, ...base };
          const held = { kind: "event" as const, fields, ...(described && { described }) };
          minted.push([handle, handleRecord, held]);
        }
        return {
          ok: true,
          minted,
          items: list.length,
          filtered: 0,
          decodedBytes: bytes,
          largestItem: largest,
          ...next,
        };
      }
    }
  } catch (err) {
    if (err instanceof DecodeRefusal)
      return {
        ok: false,
        code: err.code === "BUDGET_EXHAUSTED" ? "BUDGET_EXHAUSTED" : "DECODE_REFUSED",
      };
    throw err;
  }
}

function operationName(operation: unknown): string {
  const c = classifyOperation(operation);
  return c.ok ? c.op.name : "unknown";
}

async function refuse(
  state: GrantState,
  operation: unknown,
  code: BrokerDenial,
): Promise<BrokerResult> {
  const receipt: BrokerReceipt = {
    kind: "refusal",
    receiptId: newId("r"),
    operation: operationName(operation),
    status: code,
  };
  if (!(await writeReceipt(state, receipt))) {
    try {
      state.journal.queueRefusal(receipt);
    } catch {
      // the refusal stands; a failed journal write loses its receipt
    }
  }
  return { status: "denied", code };
}

/**
 * The caller-facing path to a Google read. Returns a status code, bounded
 * counts and broker-minted handles; never content, provider IDs or a page token.
 */
export async function admittedDispatch(
  admission: Admission,
  grant: GoogleGrant,
  operation: BrokerOperation,
): Promise<BrokerResult> {
  const state = grants.get(grant);
  if (state === undefined || state.closed) return { status: "denied", code: "NO_GRANT" };
  state.inFlight += 1;
  try {
    let outcome: BrokerResult;
    try {
      outcome = await dispatchAdmitted(state, admission, operation);
    } catch {
      outcome = { status: "denied", code: "UPSTREAM_FAILED" };
    }
    if (outcome.status === "denied") return await refuse(state, operation, outcome.code);
    return outcome;
  } finally {
    settle(state);
  }
}

async function dispatchAdmitted(
  state: GrantState,
  admission: Admission,
  operation: BrokerOperation,
): Promise<BrokerResult> {
  const denied = (code: BrokerDenial): BrokerResult => ({ status: "denied", code });
  if (!isPrivate(admission.readAdmittedOrigin())) return denied("ORIGIN_NOT_ADMITTED");
  const token = admission.activeAdmission();
  if (token === undefined) return denied("NO_LIVE_ADMISSION");
  const first = recheck(state, admission, token);
  if (!first.ok) return denied(first.code);
  if (state.journal.pending.length > 0) return denied("RECONCILIATION_PENDING");
  const classified = classifyOperation(operation);
  if (!classified.ok) return denied(classified.code);
  const op = classified.op;
  if (op.class === "probe") return denied("PROBE_NOT_ADMITTED");
  const counters = countersOf(op.name);
  if (typeof state.services[serviceFor(op.name)] !== "function") return denied("SERVICE_MISSING");
  let usage = state.usage.get(token);
  if (usage === undefined) {
    usage = {
      pages: 0,
      items: 0,
      calendarPages: 0,
      calendarItems: 0,
      requests: 0,
      decodedBytes: 0,
    };
    state.usage.set(token, usage);
  }
  // A cursor continues ONE earlier list: same operation and parameters, account,
  // revision, admission and budget. It is consumed before any await.
  const cursorHandle =
    op.name === "messages.list" || op.name === "threads.list" || op.name === "events.list"
      ? op.params.cursor
      : undefined;
  let cursor: CursorRecord | undefined;
  if (cursorHandle !== undefined) {
    cursor = state.cursors.get(cursorHandle);
    if (
      cursor === undefined ||
      cursor.consumed ||
      cursor.name !== op.name ||
      cursor.paramsKey !== paramsKey(op) ||
      cursor.account !== state.account ||
      cursor.revision !== state.revision ||
      cursor.token !== token ||
      cursor.usage !== usage
    ) {
      return denied("HOSTILE_CURSOR");
    }
    cursor.consumed = true;
  }

  const receiptId = newId("r");
  // Observation order is the order reads begin, so a read whose transport
  // returns late is still the older observation.
  const observation = ++state.observations;
  const newer = (seen: number | undefined) => seen === undefined || seen < observation;
  let intentWritten = false;
  let outcome: DispatchOutcome | undefined;
  let resolved: Extract<Resolution, { ok: true }> | undefined;
  let policy = first.policy;
  let limits = effectiveTaskLimits(policy);
  type Prepared =
    | {
        ok: true;
        policy: GooglePolicy;
        limits: TaskLimits;
        resolution: Extract<Resolution, { ok: true }>;
      }
    | { ok: false; code: BrokerDenial };
  // The checks every request and retry passes, from the policy as it is now.
  const prepare = (attempt: number): Prepared => {
    const now = recheck(state, admission, token);
    if (!now.ok) return now;
    if (!now.policy.operations.includes(op.name))
      return { ok: false, code: "OPERATION_NOT_GRANTED" };
    if (state.journal.pending.length > 0) return { ok: false, code: "RECONCILIATION_PENDING" };
    const nowLimits = effectiveTaskLimits(now.policy);
    const resolution = resolve(state, now.policy, op, token, nowLimits, usage, cursor);
    if (!resolution.ok) return resolution;
    if (
      cursor !== undefined &&
      (cursor.calendarId !== resolution.calendarId || cursor.labelKey !== resolution.labelKey)
    )
      return { ok: false, code: "HOSTILE_CURSOR" };
    if (attempt === 1 && usage[counters.pages] + resolution.pages > nowLimits[counters.pages])
      return { ok: false, code: "BUDGET_EXHAUSTED" };
    if (usage.requests + 1 > nowLimits.requests) return { ok: false, code: "BUDGET_EXHAUSTED" };
    const today = state.journal.daily(utcDay(state.now()));
    if (today === undefined || today.requests + 1 > now.policy.limits.daily.requests)
      return { ok: false, code: "DAILY_LIMIT" };
    return { ok: true, policy: now.policy, limits: nowLimits, resolution };
  };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    let ready = prepare(attempt);
    if (!ready.ok) return denied(ready.code);
    if (!intentWritten) {
      const intent: BrokerReceipt = { kind: "intent", receiptId, operation: op.name };
      if (!(await writeReceipt(state, intent))) {
        if (cursor !== undefined) cursor.consumed = false;
        return denied("RECEIPT_UNAVAILABLE");
      }
      intentWritten = true;
      // The intent receipt was awaited: check again, immediately before transport.
      ready = prepare(attempt);
      if (!ready.ok) return denied(ready.code);
    }
    policy = ready.policy;
    resolved = ready.resolution;
    // Charged only for a request that goes to transport, a retry included.
    if (!state.journal.reserveRequest(utcDay(state.now()), policy.limits.daily))
      return denied("DAILY_LIMIT");
    usage.requests += 1;
    if (attempt === 1) usage[counters.pages] += resolved.pages;
    outcome = await authorizeAndDispatch(state.services, resolved.request);
    if (outcome.kind === "denied" && outcome.code === "GRANT_STALE") state.turn?.lost?.();
    // Recheck after the await: a revision or epoch bump while the call was
    // pending discards its result.
    const settled = recheck(state, admission, token);
    if (!settled.ok) return denied(settled.code);
    policy = settled.policy;
    limits = effectiveTaskLimits(policy);
    if (outcome.kind === "failed" && outcome.retryable && attempt < MAX_ATTEMPTS) continue;
    break;
  }
  if (outcome === undefined || resolved === undefined) return denied("UPSTREAM_FAILED");
  if (outcome.kind === "denied") return denied(outcome.code);
  if (outcome.kind === "failed") return denied("UPSTREAM_FAILED");
  const maxItems = Number(resolved.request.query.find(([k]) => k === "maxResults")?.[1] ?? 1);
  // The response belongs to the calendar the request named, not to a remapped alias.
  if (
    (op.name === "events.list" || op.name === "events.get") &&
    calendarForAlias(policy, op.calendar)?.id !== resolved.calendarId
  )
    return denied("GRANT_STALE");
  // A get observes its handle before its response is processed.
  if (op.name === "messages.get" || op.name === "threads.get" || op.name === "events.get") {
    if (newer(state.observed.get(op.handle))) state.observed.set(op.handle, observation);
  }
  const processed = processResult(
    state,
    policy,
    op,
    outcome.json,
    token,
    limits,
    usage,
    maxItems,
    observation,
  );
  if (!processed.ok) return denied(processed.code);
  // Record this observation on each handle it mints, unless a read that began later already did.
  for (const [handle] of processed.minted) {
    if (newer(state.observed.get(handle))) state.observed.set(handle, observation);
  }
  // A message or thread read that finds a message filtered keeps no earlier
  // held content for that handle, whether or not this read's receipt is then written.
  if ((op.name === "messages.get" || op.name === "threads.get") && processed.filtered > 0) {
    dropHeldBefore(state, op.handle, observation);
  }
  // And every other held copy of a message this read found filtered, whichever handle holds it.
  for (const id of processed.filteredIds ?? []) {
    if (newer(state.filteredAt.get(id))) state.filteredAt.set(id, observation);
    for (const [held, ids] of state.heldIds)
      if (ids.includes(id)) dropHeldBefore(state, held, observation);
  }
  if (usage[counters.items] + processed.items > limits[counters.items])
    return denied("BUDGET_EXHAUSTED");
  if (usage.decodedBytes + processed.decodedBytes > limits.decodedBytes)
    return denied("BUDGET_EXHAUSTED");
  if (
    !state.journal.addUsage(
      utcDay(state.now()),
      processed.items,
      processed.decodedBytes,
      policy.limits.daily,
    )
  ) {
    return denied("DAILY_LIMIT");
  }
  usage[counters.items] += processed.items;
  usage.decodedBytes += processed.decodedBytes;
  let nextCursor: string | undefined;
  if (
    processed.nextPageToken !== undefined &&
    (op.name === "messages.list" || op.name === "threads.list" || op.name === "events.list")
  ) {
    nextCursor = newId("c");
  }
  const handles = processed.minted.map(([h]) => h);
  const counts: BrokerCounts = {
    items: processed.items,
    filtered: processed.filtered,
    requests: usage.requests,
    pages: usage[counters.pages],
  };
  const result: BrokerReceipt = {
    kind: "result",
    receiptId,
    operation: op.name,
    status: "ok",
    counts: { items: counts.items, filtered: counts.filtered, requests: counts.requests },
    handles: nextCursor === undefined ? handles : [...handles, nextCursor],
  };
  if (!(await writeReceipt(state, result))) {
    // Nothing from this read is used until its result is reconciled; the read
    // is not repeated.
    try {
      state.journal.addPending(result);
    } catch {
      return denied("RECEIPT_UNAVAILABLE");
    }
    return denied("RECONCILIATION_PENDING");
  }
  const final = recheck(state, admission, token);
  if (!final.ok) return denied(final.code);
  // The content was staged under `policy`: a field or label the final policy no longer grants refuses it.
  if (
    policy.fields.some((f) => !final.policy.fields.includes(f)) ||
    policy.labels.some((l) => !final.policy.labels.some((m) => m.id === l.id))
  )
    return denied("GRANT_STALE");
  // The final policy must still grant the operation and, for an event read, name the same live calendar.
  if (!final.policy.operations.includes(op.name)) return denied("OPERATION_NOT_GRANTED");
  if (op.name === "events.list" || op.name === "events.get") {
    const entry = calendarForAlias(final.policy, op.calendar);
    if (
      entry?.id !== resolved.calendarId ||
      entry === undefined ||
      calendarEntryProblem(entry) !== undefined
    )
      return denied("GRANT_STALE");
  }
  // A Gmail list publishes only under the label IDs it was dispatched with.
  if (
    (op.name === "messages.list" || op.name === "threads.list") &&
    labelKey(final.policy, op.params.labelIds) !== resolved.labelKey
  )
    return denied("GRANT_STALE");
  // And the final policy's limits: a read past a narrowed task or daily limit,
  // item size, query length or event window publishes nothing.
  const finalLimits = effectiveTaskLimits(final.policy);
  if (
    usage[counters.items] > finalLimits[counters.items] ||
    usage.decodedBytes > finalLimits.decodedBytes ||
    usage.requests > finalLimits.requests ||
    usage[counters.pages] > finalLimits[counters.pages]
  )
    return denied("BUDGET_EXHAUSTED");
  if ((processed.largestItem ?? 0) > finalLimits.itemBytes) return denied("DECODE_REFUSED");
  const today = state.journal.daily(utcDay(state.now()));
  const daily = final.policy.limits.daily;
  if (
    today === undefined ||
    today.requests > daily.requests ||
    today.items > daily.items ||
    today.decodedBytes > daily.decodedBytes
  )
    return denied("DAILY_LIMIT");
  if (
    (op.name === "messages.list" || op.name === "threads.list") &&
    op.params.q !== undefined &&
    op.params.q.length > finalLimits.queryChars
  )
    return denied("QUERY_REFUSED");
  if (
    op.name === "events.list" &&
    (parseInstant(op.params.timeMax) ?? 0) - (parseInstant(op.params.timeMin) ?? 0) >
      finalLimits.windowDays * 86_400_000
  )
    return denied("INVALID_PARAMETER");
  const keptIds = processed.keptIds ?? [];
  for (const [handle, record, content] of processed.minted) {
    state.handles.set(handle, record);
    // A later observation of this handle, or a later filtered observation of a
    // message it carries, governs its content.
    if (
      content !== undefined &&
      state.observed.get(handle) === observation &&
      keptIds.every((id) => (state.filteredAt.get(id) ?? 0) < observation)
    ) {
      state.held.set(handle, content);
      state.heldIds.set(handle, keptIds);
      state.heldAt.set(handle, observation);
    }
  }
  if (nextCursor !== undefined && processed.nextPageToken !== undefined) {
    state.cursors.set(nextCursor, {
      name: op.name,
      paramsKey: paramsKey(op),
      account: state.account,
      revision: state.revision,
      token,
      usage,
      pageToken: processed.nextPageToken,
      ...(resolved.calendarId !== undefined ? { calendarId: resolved.calendarId } : {}),
      ...(resolved.labelKey !== undefined ? { labelKey: resolved.labelKey } : {}),
      consumed: false,
    });
  }
  return {
    status: "ok",
    counts,
    handles,
    ...(nextCursor !== undefined ? { cursor: nextCursor } : {}),
  };
}
