// bob#478: the Google read grant, `<hostRoot>/google/<agent>/policy.json`.
//
// One shape check per read: every key is known (a policy has no `origins`
// field), every value checked. Labels are keyed by their stored ID with the
// name they were ratified under; reserved system labels refuse. Calendar
// entries must be live and hold exactly the role the grant ratified. No read of
// this file makes a Google call.

import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { REFRESH_TOKEN, Secret } from "./keychain.js";
import {
  clearTemporary,
  ensurePrivateDir,
  entryPresent,
  GoogleStoreError,
  KERNEL_LOCK,
  takeLock,
  writeFileDurable,
} from "./store.js";

export const GOOGLE_POLICY_VERSION = 4;

/**
 * Whether the grant may be used. Only `active` admits a dispatch; `bob google
 * revoke` writes `revoking`, then `revoked` once both credentials are revoked
 * and deleted and the journal epoch is bumped. A running broker sees it because every check re-reads this file.
 */
export const GOOGLE_POLICY_STATUSES = Object.freeze(["active", "revoking", "revoked"] as const);
export type GooglePolicyStatus = (typeof GOOGLE_POLICY_STATUSES)[number];

/**
 * One turn's maxima. A grant may narrow each; none may be raised. `pages` and `items`
 * are for mail; calendar reads have their own two.
 */
export const TASK_MAXIMA = Object.freeze({
  pages: 3,
  items: 50,
  calendarPages: 12,
  calendarItems: 200,
  requests: 12,
  decodedBytes: 256 * 1024,
  itemBytes: 32 * 1024,
  queryChars: 512,
  windowDays: 31,
});
export type TaskLimits = { -readonly [K in keyof typeof TASK_MAXIMA]: number };

export interface DailyLimits {
  readonly requests: number;
  readonly items: number;
  readonly decodedBytes: number;
}

/** System labels no grant or list request may name; a kept message may carry SENT but none of the others (messageKeepable). */
export const RESERVED_LABEL_IDS: readonly string[] = Object.freeze([
  "SPAM",
  "TRASH",
  "DRAFT",
  "CHAT",
  "SENT",
]);
/** The longest ratified label name the alias table accepts. */
export const LABEL_NAME_MAX_CHARS = 64;
export const MAX_USER_LABELS = 20;
export const MAX_CALENDARS = 20;

export const READ_OPERATIONS = Object.freeze([
  "messages.list",
  "threads.list",
  "messages.get",
  "threads.get",
  "events.list",
  "events.get",
] as const);
export type ReadOperationName = (typeof READ_OPERATIONS)[number];

/** The content fields a grant may let the broker keep. */
export const GRANT_FIELDS = Object.freeze([
  "from",
  "to",
  "subject",
  "date",
  "body",
  "summary",
  "start",
  "end",
  "location",
  "description",
] as const);
export type GrantField = (typeof GRANT_FIELDS)[number];

export interface GoogleLabel {
  readonly id: string;
  readonly name: string;
}

export interface GoogleCalendarEntry {
  readonly id: string;
  /** `own`: the agent's calendar (accessRole owner). `share`: a read-only share (reader). */
  readonly role: "own" | "share";
  readonly accessRole: string;
  readonly deleted: boolean;
}

export interface GooglePolicy {
  readonly version: typeof GOOGLE_POLICY_VERSION;
  readonly status: GooglePolicyStatus;
  readonly agent: string;
  readonly account: string;
  readonly operations: readonly ReadOperationName[];
  readonly calendars: readonly GoogleCalendarEntry[];
  readonly labels: readonly GoogleLabel[];
  readonly fields: readonly GrantField[];
  readonly revision: number;
  readonly limits: { readonly task: Partial<TaskLimits>; readonly daily: DailyLimits };
  /** The host-ratified private model addresses (LAN-model pins), exact literals. */
  readonly lanModelPins: readonly string[];
}

export class GooglePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GooglePolicyError";
  }
}

/** The policy file is there, but not usable: `problem` says why, and the message also what to do. The
 * file can hold the only copy of the token. */
export class UnusablePolicyError extends GooglePolicyError {
  constructor(readonly problem: string) {
    super(
      `${problem} Restore the file, or run bob google revoke and remove the file only when that says so.`,
    );
  }
}

const AGENT_NAME = /^[a-z0-9-]{1,64}$/;
/** The address of a Google account. */
export const ACCOUNT = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,189}$/;
const LABEL_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CALENDAR_ID = /^[A-Za-z0-9._@#+-]{1,256}$/;
const NAME_FORBIDDEN = /[\p{Cc}\p{Zl}\p{Zp}]/u;

const TOP_KEYS = [
  "version",
  "status",
  "agent",
  "account",
  "operations",
  "calendars",
  "labels",
  "fields",
  "revision",
  "limits",
  "lanModelPins",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
  required: readonly string[] = allowed,
): string | undefined {
  for (const key of Object.keys(value)) {
    if (key === "origins") return `${where} has an origins field; a grant names no origins`;
    // Without the key itself: this text reaches the log and `bob doctor`.
    if (!allowed.includes(key))
      return `${where} has an unknown key; it may hold ${allowed.join(", ")}`;
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) return `${where} is missing "${key}"`;
  }
  return undefined;
}

function positiveInt(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max;
}

/** Why a ratified label name is refused, or undefined. */
export function labelNameProblem(name: unknown): string | undefined {
  if (typeof name !== "string" || name.length === 0)
    return "a label name must be a non-empty string";
  if (name.length > LABEL_NAME_MAX_CHARS) {
    return `a label name exceeds ${LABEL_NAME_MAX_CHARS} characters`;
  }
  if (NAME_FORBIDDEN.test(name)) return "a label name holds a control character or line break";
  return undefined;
}

/** Why a label ID is refused in a grant or a request, or undefined. */
export function reservedLabelProblem(id: string): string | undefined {
  const upper = id.toUpperCase();
  return RESERVED_LABEL_IDS.includes(upper) ? `the ${upper} label is reserved` : undefined;
}

/** Why a grant-held calendar entry may not serve an event call, or undefined. */
export function calendarEntryProblem(entry: GoogleCalendarEntry): string | undefined {
  if (entry.deleted !== false) return "a calendar entry is deleted";
  if (entry.accessRole === "freeBusyReader") return "a calendar entry is freeBusyReader";
  const expected = entry.role === "own" ? "owner" : "reader";
  if (entry.accessRole !== expected) {
    // Only Google's own role names are repeated: in a policy file this can be any text.
    const known = ["owner", "writer", "reader"].includes(entry.accessRole);
    return `a ${entry.role} calendar entry must be ${expected}${known ? `, not ${entry.accessRole}` : ""}`;
  }
  return undefined;
}

/** Why a LAN-model pin is refused: it must be one exact private IPv4 or ULA IPv6 literal. */
export function lanModelPinProblem(pin: unknown): string | undefined {
  if (typeof pin !== "string") return "a LAN-model pin must be a string";
  let hostname: string;
  try {
    hostname = new URL(`http://${pin}/`).hostname;
  } catch {
    return "a LAN-model pin is not an address literal";
  }
  if (hostname !== pin) return "a LAN-model pin must be written as its exact canonical literal";
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(pin);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return undefined;
    return "a LAN-model pin must be a private (RFC 1918) address";
  }
  if (/^\[f[cd][0-9a-f]{2}:[0-9a-f:]*\]$/.test(pin)) return undefined;
  return "a LAN-model pin must be a private IPv4 or unique-local IPv6 literal";
}

/** The one shape check every read runs. Returns the problem, or undefined. */
export function googlePolicyProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return "the policy is not an object";
  if (value.version === 1 || value.version === 2 || value.version === 3) {
    return `policy version ${value.version} is no longer supported; once this file may be removed, bob google setup can write a new one on macOS with a usable login keychain`;
  }
  if (value.version !== GOOGLE_POLICY_VERSION) return "the policy version is not supported";
  const top = exactKeys(value, TOP_KEYS, "the policy");
  if (top) return top;
  if (!(GOOGLE_POLICY_STATUSES as readonly unknown[]).includes(value.status)) {
    return "status must be active, revoking or revoked";
  }
  if (typeof value.agent !== "string" || !AGENT_NAME.test(value.agent)) return "agent is invalid";
  if (typeof value.account !== "string" || !ACCOUNT.test(value.account))
    return "account is invalid";
  const ops = value.operations;
  if (
    !Array.isArray(ops) ||
    ops.length === 0 ||
    !ops.every((op) => (READ_OPERATIONS as readonly unknown[]).includes(op)) ||
    new Set(ops).size !== ops.length
  ) {
    return "operations must be distinct read operations";
  }
  const cals = value.calendars;
  if (!Array.isArray(cals) || cals.length > MAX_CALENDARS) return "calendars is invalid";
  const calIds = new Set<string>();
  let owns = 0;
  for (const cal of cals) {
    if (!isRecord(cal)) return "a calendar entry is not an object";
    const keys = exactKeys(cal, ["id", "role", "accessRole", "deleted"], "a calendar entry");
    if (keys) return keys;
    if (typeof cal.id !== "string" || !CALENDAR_ID.test(cal.id)) return "a calendar id is invalid";
    if (cal.role !== "own" && cal.role !== "share") return "a calendar role is invalid";
    if (typeof cal.accessRole !== "string" || typeof cal.deleted !== "boolean") {
      return "a calendar entry is invalid";
    }
    const problem = calendarEntryProblem(cal as unknown as GoogleCalendarEntry);
    if (problem) return problem;
    if (calIds.has(cal.id)) return "a calendar id repeats";
    calIds.add(cal.id);
    if (cal.role === "own") owns += 1;
  }
  if (owns > 1) return "a grant holds at most one own calendar";
  const labels = value.labels;
  if (!Array.isArray(labels) || labels.length > MAX_USER_LABELS) return "labels is invalid";
  const labelIds = new Set<string>();
  for (const label of labels) {
    if (!isRecord(label)) return "a label is not an object";
    const keys = exactKeys(label, ["id", "name"], "a label");
    if (keys) return keys;
    if (typeof label.id !== "string" || !LABEL_ID.test(label.id)) return "a label id is invalid";
    const reserved = reservedLabelProblem(label.id);
    if (reserved) return reserved;
    if (label.id.toUpperCase() === "INBOX")
      return "INBOX is always granted; it is not a user label";
    const nameProblem = labelNameProblem(label.name);
    if (nameProblem) return nameProblem;
    if (labelIds.has(label.id)) return "a label id repeats";
    labelIds.add(label.id);
  }
  const fields = value.fields;
  if (
    !Array.isArray(fields) ||
    !fields.every((f) => (GRANT_FIELDS as readonly unknown[]).includes(f)) ||
    new Set(fields).size !== fields.length
  ) {
    return "fields must be distinct grant fields";
  }
  if (!positiveInt(value.revision)) return "revision must be a positive integer";
  const limits = value.limits;
  if (!isRecord(limits)) return "limits is not an object";
  const limitKeys = exactKeys(limits, ["task", "daily"], "limits");
  if (limitKeys) return limitKeys;
  if (!isRecord(limits.task)) return "limits.task is not an object";
  const taskKeys = exactKeys(limits.task, Object.keys(TASK_MAXIMA), "limits.task", []);
  if (taskKeys) return taskKeys;
  for (const [key, max] of Object.entries(TASK_MAXIMA)) {
    const set = limits.task[key];
    if (set !== undefined && !positiveInt(set, max)) {
      return `limits.task.${key} must be a positive integer no larger than ${max}`;
    }
  }
  if (!isRecord(limits.daily)) return "limits.daily is not an object";
  const dailyKeys = exactKeys(limits.daily, ["requests", "items", "decodedBytes"], "limits.daily");
  if (dailyKeys) return dailyKeys;
  for (const key of ["requests", "items", "decodedBytes"]) {
    if (!positiveInt(limits.daily[key])) return `limits.daily.${key} must be a positive integer`;
  }
  const pins = value.lanModelPins;
  if (!Array.isArray(pins)) return "lanModelPins is not an array";
  for (const pin of pins) {
    const problem = lanModelPinProblem(pin);
    if (problem) return problem;
  }
  return undefined;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** Whether a policy can name this agent; bob accepts longer agent names than a policy does. */
export function canHoldGooglePolicy(agent: string): boolean {
  return AGENT_NAME.test(agent);
}

export function googlePolicyDir(hostRoot: string, agent: string): string {
  if (!canHoldGooglePolicy(agent))
    throw new GooglePolicyError("bob: invalid agent name for a Google policy");
  return join(hostRoot, "google", agent);
}

export function googlePolicyPath(hostRoot: string, agent: string): string {
  return join(googlePolicyDir(hostRoot, agent), "policy.json");
}

/**
 * What a policy file can hold beside the policy: the grant's one refresh token, put there by a
 * sign-in. null: the token was here and is gone. No such key: the grant keeps its tokens in the
 * keychain; they can be deleted there already.
 */
export type FileToken = Secret | null | undefined;

export interface GoogleGrantFile {
  readonly policy: GooglePolicy;
  readonly refreshToken: FileToken;
}

/** Splits the token from the rest of a parsed file, so that nothing else handles it. */
function splitToken(parsed: unknown): { rest: unknown; refreshToken: FileToken; bad: boolean } {
  if (!isRecord(parsed) || !Object.hasOwn(parsed, "refreshToken")) {
    return { rest: parsed, refreshToken: undefined, bad: false };
  }
  const { refreshToken: value, ...rest } = parsed;
  if (value === null) return { rest, refreshToken: null, bad: false };
  if (typeof value !== "string" || !REFRESH_TOKEN.test(value)) {
    return { rest, refreshToken: undefined, bad: true };
  }
  return { rest, refreshToken: new Secret(value), bad: false };
}

/** The keys that only versions 1 to 3 had. Those versions kept every token in the keychain. */
const OLD_KEYS = ["issuer", "principalId", "dmChannelId", "expiresAt"];

/** Whether a file without a `refreshToken` counts as one that never had it: its version is one of 1
 * to 4, and each top-level key is one that one of them had. Any other name can be the damaged one of
 * the token, and `refreshToken` itself is there with a value that is none. */
function keepsTokensInKeychain(file: Record<string, unknown>): boolean {
  const known: readonly string[] = [...TOP_KEYS, ...OLD_KEYS];
  return (
    [1, 2, 3, GOOGLE_POLICY_VERSION].includes(file.version as number) &&
    Object.keys(file).every((key) => known.includes(key))
  );
}

export interface DamagedGoogleGrant {
  /** The token; null when the file says that it is gone; undefined when bob can take none from it. */
  readonly refreshToken: FileToken;
  /** The file can hold, or have held, a token that nobody can tell from the rest. */
  readonly unknown: boolean;
  /** Tells this content from another; undefined when the file cannot be read. */
  readonly digest: string | undefined;
}

/** What `bob google revoke` can still take from a file whose policy is refused. */
export function salvageGoogleGrant(hostRoot: string, agent: string): DamagedGoogleGrant {
  let raw: Buffer;
  try {
    raw = readFileSync(googlePolicyPath(hostRoot, agent));
  } catch {
    return { refreshToken: undefined, unknown: true, digest: undefined };
  }
  const digest = createHash("sha256").update(raw).digest("hex");
  let value: unknown;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch {
    value = undefined;
  }
  if (!isRecord(value)) return { refreshToken: undefined, unknown: true, digest };
  const { refreshToken } = splitToken(value);
  const unknown = refreshToken === undefined && !keepsTokensInKeychain(value);
  return { refreshToken, unknown, digest };
}

/**
 * Read and shape-check an agent's Google grant file, token and policy apart. Undefined ONLY when
 * the policy's directory entry is absent (ENOENT, and lstat agrees); every other outcome is the
 * grant or a refusal.
 */
export function readGoogleGrant(hostRoot: string, agent: string): GoogleGrantFile | undefined {
  const path = googlePolicyPath(hostRoot, agent);
  let raw: string;
  let shared = false;
  try {
    const fd = openSync(path, "r");
    try {
      shared = (fstatSync(fd).mode & 0o077) !== 0;
      raw = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" && !entryPresent(path)) return undefined;
    throw new UnusablePolicyError(
      `bob: the Google policy for "${agent}" at ${path} is unreadable; refusing.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UnusablePolicyError(
      `bob: the Google policy for "${agent}" at ${path} is not JSON; refusing.`,
    );
  }
  const { rest, refreshToken, bad } = splitToken(parsed);
  const problem =
    googlePolicyProblem(rest) ??
    (bad ? "refreshToken is invalid" : undefined) ??
    (refreshToken instanceof Secret && shared
      ? "it holds a token and has group or other permission bits; set it to 0600 (chmod 600)"
      : undefined);
  if (problem !== undefined) {
    throw new UnusablePolicyError(
      `bob: the Google policy for "${agent}" at ${path} is malformed (${problem}); refusing.`,
    );
  }
  const policy = rest as GooglePolicy;
  if (policy.agent !== agent) {
    throw new UnusablePolicyError(
      `bob: the Google policy at ${path} names another agent; refusing.`,
    );
  }
  return { policy: deepFreeze(policy), refreshToken };
}

/**
 * Read and shape-check an agent's Google policy. Undefined ONLY when the
 * policy's directory entry is absent (ENOENT, and lstat agrees); every other
 * outcome is the policy or a refusal.
 */
export function readGooglePolicy(hostRoot: string, agent: string): GooglePolicy | undefined {
  return readGoogleGrant(hostRoot, agent)?.policy;
}

/** Re-reads the policy file, then asks: is it readable, still `granted`, active? */
export function grantIsCurrent(hostRoot: string, granted: GooglePolicy): boolean {
  try {
    if (!isDeepStrictEqual(readGooglePolicy(hostRoot, granted.agent), granted)) return false;
  } catch {
    return false;
  }
  return granted.status === "active";
}

/**
 * Write a policy through a temp file and rename, into directories ensurePrivateDir accepts.
 * It replaces the whole file: a caller that keeps a grant hands over the token it read, or the
 * token is lost.
 */
export function writeGooglePolicy(
  hostRoot: string,
  policy: GooglePolicy,
  refreshToken: FileToken,
): string {
  const problem =
    googlePolicyProblem(policy) ??
    (refreshToken !== undefined &&
    refreshToken !== null &&
    !REFRESH_TOKEN.test(refreshToken.reveal())
      ? "refreshToken is invalid"
      : undefined);
  if (problem !== undefined) {
    throw new GooglePolicyError(`bob: refusing to write a malformed Google policy (${problem})`);
  }
  ensurePrivateDir(join(hostRoot, "google"));
  const dir = googlePolicyDir(hostRoot, policy.agent);
  ensurePrivateDir(dir);
  const path = join(dir, "policy.json");
  const file =
    refreshToken === undefined
      ? policy
      : { ...policy, refreshToken: refreshToken === null ? null : refreshToken.reveal() };
  writeFileDurable(path, `${JSON.stringify(file, null, 2)}\n`);
  return path;
}

/** Attempts to take the policy lock, and the wait between them. */
export const POLICY_LOCK_ATTEMPTS = 100;
export const POLICY_LOCK_WAIT_MS = 50;

const heldMessage = (lock: string): string =>
  `bob: another bob command for this agent holds ${lock}; rerun once it has finished`;

/**
 * Run `fn` holding the agent's policy lock (`policy.lock`, taken with takeLock
 * in store.ts). Setup, sign-in and revoke, the policy's only writers, take it to
 * read and replace the policy, so each command's locked read-and-replace section
 * runs alone. Setup reads the policy before it takes the lock and, under the
 * lock, compares that earlier read with the policy on disk before it writes;
 * revoke disables the current readable policy, including one setup wrote, and
 * leaves an unreadable one in place.
 * A lock still held after the bounded wait refuses, naming the file.
 */
export async function withGooglePolicyLock<T>(
  hostRoot: string,
  agent: string,
  fn: () => T | Promise<T>,
  attempts = POLICY_LOCK_ATTEMPTS,
): Promise<T> {
  ensurePrivateDir(join(hostRoot, "google"));
  const dir = googlePolicyDir(hostRoot, agent);
  ensurePrivateDir(dir);
  const lock = join(dir, "policy.lock");
  let release: (() => void) | undefined;
  for (let i = 0; i < attempts && release === undefined; i += 1) {
    release = takeLock(lock);
    if (release === undefined)
      await new Promise((resolve) => setTimeout(resolve, POLICY_LOCK_WAIT_MS));
  }
  if (release === undefined) {
    throw new GooglePolicyError(
      KERNEL_LOCK
        ? heldMessage(lock)
        : `bob: ${lock} exists (held by a running command or left behind); if no bob google command for this agent is running, remove it and rerun`,
    );
  }
  try {
    clearTemporary(join(dir, "policy.json"));
    return await fn();
  } finally {
    release();
  }
}

/** The effective task limits: the maxima, narrowed by the grant. */
export function effectiveTaskLimits(policy: GooglePolicy): TaskLimits {
  const out = { ...TASK_MAXIMA } as TaskLimits;
  for (const key of Object.keys(TASK_MAXIMA) as (keyof TaskLimits)[]) {
    const set = policy.limits.task[key];
    if (set !== undefined) out[key] = Math.min(set, TASK_MAXIMA[key]);
  }
  return out;
}

export const INBOX_ALIAS = "INBOX";

/**
 * The label alias table built at policy load: `INBOX`, then `label1`, `label2`,
 * … for the grant's ratified labels in grant order. What a planner may see is
 * the alias and the ratified name; the stored ID stays in `labelIdForAlias`.
 */
export function labelAliases(policy: GooglePolicy): readonly { alias: string; name: string }[] {
  return [
    { alias: INBOX_ALIAS, name: "Inbox" },
    ...policy.labels.map((label, i) => ({ alias: `label${i + 1}`, name: label.name })),
  ];
}

/** The stored label ID an alias maps to, or undefined for an unknown alias. */
export function labelIdForAlias(policy: GooglePolicy, alias: string): string | undefined {
  if (alias === INBOX_ALIAS) return "INBOX";
  const m = /^label([1-9][0-9]?)$/.exec(alias);
  if (!m) return undefined;
  return policy.labels[Number(m[1]) - 1]?.id;
}

/** `calendar1`, `calendar2`, … for the grant's calendar entries in grant order. */
export function calendarForAlias(
  policy: GooglePolicy,
  alias: string,
): GoogleCalendarEntry | undefined {
  const m = /^calendar([1-9][0-9]?)$/.exec(alias);
  if (!m) return undefined;
  return policy.calendars[Number(m[1]) - 1];
}

export { GoogleStoreError };

/**
 * Whether a Google address is the grant's account: both trimmed and
 * lowercased, with no dot, plus or googlemail folding.
 */
export function sameGoogleAccount(got: string, account: string): boolean {
  return got.trim().toLowerCase() === account.trim().toLowerCase();
}

/**
 * The policy as it is on disk now, read under the policy lock, as one line for
 * a command's output, or why it could not be read (the lock not obtained, the
 * file unreadable). A handled setup or revoke failure that calls this prints
 * it instead of claiming a status; usage errors and failures before the
 * command runs do not.
 */
export async function describeGooglePolicyOnDisk(hostRoot: string, agent: string): Promise<string> {
  return (await inspectGooglePolicyOnDisk(hostRoot, agent)).line;
}

/** The same reading, with its kind, for output whose remedy depends on it. */
export async function inspectGooglePolicyOnDisk(
  hostRoot: string,
  agent: string,
): Promise<{
  readonly kind: "status" | "none" | "unreadable" | "not-read";
  readonly line: string;
}> {
  const path = googlePolicyPath(hostRoot, agent);
  try {
    return await withGooglePolicyLock(hostRoot, agent, () => {
      let current: GooglePolicy | undefined;
      try {
        current = readGooglePolicy(hostRoot, agent);
      } catch {
        return { kind: "unreadable" as const, line: `policy on disk: unreadable (${path})` };
      }
      if (current === undefined) {
        return { kind: "none" as const, line: `policy on disk: none (${path})` };
      }
      return {
        kind: "status" as const,
        line: `policy on disk: status ${current.status}, revision ${current.revision} (${path})`,
      };
    });
  } catch (err) {
    return {
      kind: "not-read" as const,
      line: `policy on disk: not read (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

/** `<hostRoot>/google/<agent>/lifecycle.lock`: held by setup, sign-in and revoke, never by the broker. */
export function googleLifecycleLockPath(hostRoot: string, agent: string): string {
  return join(googlePolicyDir(hostRoot, agent), "lifecycle.lock");
}

export interface GoogleLifecycleLease {
  /**
   * Give the lock back: on macOS close it, elsewhere remove the file if it still names this
   * process.
   */
  release(): void;
}

/** Whether a process with this pid is running (EPERM: it is, under another user). */
export function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function lifecycleHeldMessage(lock: string, isRunning: (pid: number) => boolean): string {
  let pid: number | undefined;
  try {
    const text = readFileSync(lock, "utf8").trim();
    if (/^[1-9][0-9]{0,9}$/.test(text)) pid = Number(text);
  } catch {
    // unreadable: reported below as an unknown holder
  }
  if (pid === undefined) {
    return `bob: ${lock} exists and the pid in it is unreadable; if no bob google command for this agent is running, remove ${lock} and rerun`;
  }
  if (isRunning(pid)) {
    // A running pid may be an unrelated process that reused it: not named the holder.
    return `bob: ${lock} names pid ${pid}, which is running; if it is a bob google command for this agent, rerun once it finishes, otherwise remove ${lock} and rerun`;
  }
  return `bob: ${lock} names pid ${pid}, but no process ${pid} is running: remove ${lock} and rerun`;
}

/**
 * Take the agent's lifecycle lock without waiting. On macOS the kernel holds the lock, which ends
 * with this process; elsewhere the file is the lock, with the holder pid written: it refuses at
 * once with the path and the pid written in it, a readable pid is probed and reported as running
 * or not, an unreadable one is reported as unknown, and a lock left behind is never taken over.
 */
export function takeGoogleLifecycleLock(
  hostRoot: string,
  agent: string,
  isRunning: (pid: number) => boolean = processIsRunning,
): GoogleLifecycleLease {
  ensurePrivateDir(join(hostRoot, "google"));
  ensurePrivateDir(googlePolicyDir(hostRoot, agent));
  const lock = googleLifecycleLockPath(hostRoot, agent);
  let release: (() => void) | undefined;
  try {
    release = takeLock(lock);
  } catch (err) {
    throw new GooglePolicyError(`bob: cannot take ${lock}: ${(err as Error).message}`);
  }
  if (release === undefined) {
    throw new GooglePolicyError(
      KERNEL_LOCK ? heldMessage(lock) : lifecycleHeldMessage(lock, isRunning),
    );
  }
  return { release };
}
