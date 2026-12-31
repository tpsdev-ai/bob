// bob#478 stage 2: `bob google setup` and its setup closure, the broker's
// third layer. The closure admits only the three probes (users.getProfile,
// users.labels.list, calendarList.get) as GETs: any other name, a broker read
// operation outside those three probes, or another method refuses before
// transport. getProfile goes first and
// must match the grant's account before any other probe; a fixed budget
// counts every probe sent; each probe is sent through authorizeAndDispatch
// with an intent receipt before it and a result receipt after; the result receipt is
// attempted after the probe. A receipt holds its kind, its receiptId, the operation, an
// optional status and counts, never provider content. It returns to setup a yes/no match,
// the IDs of the operator-named labels, or a calendar's id, accessRole and
// deleted flag, never message, profile or event content.
//
// Setup holds the agent's lifecycle lock from before any Google request
// through commit or rollback. Setup: gmail consent, getProfile,
// users.labels.list, calendar consent, calendarList.get("primary") (its id must
// be the grant's account), one calendarList.get per grant calendar, then, under
// the policy lock and only over the policy state setup started from, both
// keychain entries and the policy LAST. Any failure after a token was minted
// first attempts to disable a policy this attempt may have committed, only
// when that revision is still on disk; if that disable fails, the policy cannot
// be read, or an active policy at another revision replaced it, it keeps the
// credentials and tells the
// operator to run bob google revoke. Otherwise, including when the policy on
// disk is absent or not active, for each keychain entry written it first
// attempts to revoke that entry's refresh token at Google and deletes the
// entry only once Google revoked it (200, or 400 invalid_token). Otherwise it
// reads the entry back: when it holds that token, the entry is kept and the
// operator is told to retry with bob google revoke; when it is absent, holds
// another token or cannot be read, it says no stored entry could be confirmed
// and gives the manual remedy (remove bob's access on the Google account's
// third-party connections page). It then
// attempts to revoke the other tokens held for rollback (for each consent
// whose token was not written, its refresh token, else its access token, plus
// any malformed token Google returned), and reports each step that fails.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { BrokerReceiptStore } from "./core.js";
import { readOAuthClient } from "./credentials.js";
import {
  authorizeAndDispatch,
  type BrokerTransport,
  type DispatchOutcome,
  type GoogleService,
} from "./dispatch.js";
import type { BrokerReceipt, RefusalStatus } from "./journal.js";
import {
  CREDENTIAL_SERVICES,
  type GoogleCredentialService,
  GoogleKeychainError,
  type RefreshTokenStore,
  type Secret,
} from "./keychain.js";
import {
  authorizationUrl,
  exchangeCode,
  GOOGLE_SCOPES,
  listenForCallback,
  newPkce,
  newState,
  type RandomBytes,
  stateMatches,
} from "./oauth.js";
import { PROBE_OPERATIONS, type ProbeOperationName } from "./operations.js";
import {
  calendarEntryProblem,
  describeGooglePolicyOnDisk,
  type FileToken,
  GOOGLE_POLICY_VERSION,
  type GoogleCalendarEntry,
  type GoogleLabel,
  type GooglePolicy,
  GooglePolicyError,
  googlePolicyProblem,
  labelNameProblem,
  MAX_CALENDARS,
  READ_OPERATIONS,
  readGooglePolicy,
  reservedLabelProblem,
  sameGoogleAccount,
  takeGoogleLifecycleLock,
  withGooglePolicyLock,
  writeGooglePolicy,
} from "./policy.js";
import {
  bearerTransport,
  GOOGLE_REVOKE_ENDPOINT,
  GoogleAuthError,
  type GoogleEgress,
  readAuthJson,
  sendToGoogle,
} from "./transport.js";

// ─── The setup closure ──────────────────────────────────────────────────────

export interface SetupProbeRequest {
  readonly method: string;
  readonly name: string;
  readonly path: string;
}

/** Why a probe has no result: a code of the broker, or one that only the setup has. */
export type SetupProbeCode =
  | RefusalStatus
  | "PROBE_NOT_ALLOWED"
  | "PROFILE_FIRST"
  | "SETUP_BUDGET"
  | "LABEL_NOT_FOUND"
  | "LABEL_NOT_USER";

export type SetupProbeResult =
  | { readonly ok: true; readonly name: "users.getProfile"; readonly matches: boolean }
  | {
      readonly ok: true;
      readonly name: "users.labels.list";
      readonly labels: readonly GoogleLabel[];
    }
  | {
      readonly ok: true;
      readonly name: "calendarList.get";
      /** The calendar's `id` as Google returned it (the primary check compares it). */
      readonly id: string | undefined;
      readonly accessRole: string;
      readonly deleted: boolean;
    }
  | { readonly ok: false; readonly code: SetupProbeCode; readonly label?: string };

export interface SetupClosure {
  probe(request: SetupProbeRequest): Promise<SetupProbeResult>;
}

export interface SetupClosureOptions {
  /** Each service's transport, read at every probe (calendar is added after its consent). */
  readonly services: Readonly<Partial<Record<GoogleService, () => BrokerTransport>>>;
  /** The receipt store: the lines the audit trail keeps for the probes of this setup. */
  readonly receipts: BrokerReceiptStore;
  readonly account: string;
  /** The operator-named user labels to resolve. */
  readonly labels: readonly string[];
  /** How many calendarList.get probes the grant needs (capped at MAX_CALENDARS). */
  readonly calendars: number;
}

const LABEL_ID = /^[A-Za-z0-9_-]{1,128}$/;
const newReceiptId = (): string => `r${randomBytes(16).toString("base64url")}`;
const known = (name: unknown): string =>
  [...READ_OPERATIONS, ...PROBE_OPERATIONS].includes(name as never) ? (name as string) : "unknown";

/** Build the setup closure. Only `bob google setup` builds one. */
export function createSetupClosure(opts: SetupClosureOptions): SetupClosure {
  const budget: Record<ProbeOperationName, number> = {
    "users.getProfile": 1,
    "users.labels.list": 1,
    // One per grant calendar, plus the `primary` identity check.
    "calendarList.get": Math.min(Math.max(opts.calendars, 0), MAX_CALENDARS) + 1,
  };
  const used: Record<ProbeOperationName, number> = {
    "users.getProfile": 0,
    "users.labels.list": 0,
    "calendarList.get": 0,
  };
  let matched = false;

  const write = async (receipt: BrokerReceipt): Promise<boolean> => {
    try {
      await opts.receipts.write(receipt);
      return true;
    } catch {
      return false;
    }
  };
  const refuse = async (operation: string, code: SetupProbeCode): Promise<SetupProbeResult> => {
    // A refusal is receipted best-effort; it stands either way.
    await write({ kind: "refusal", receiptId: newReceiptId(), operation, status: code });
    return { ok: false, code };
  };

  return {
    async probe(request) {
      const name = request?.name;
      if (request?.method !== "GET") return refuse(known(name), "WRITE_ENDPOINT");
      if (!(PROBE_OPERATIONS as readonly unknown[]).includes(name)) {
        return refuse(known(name), "PROBE_NOT_ALLOWED");
      }
      const probe = name as ProbeOperationName;
      if (probe !== "users.getProfile" && !matched) return refuse(probe, "PROFILE_FIRST");
      if (used[probe] >= budget[probe]) return refuse(probe, "SETUP_BUDGET");
      used[probe] += 1;
      const receiptId = newReceiptId();
      if (!(await write({ kind: "intent", receiptId, operation: probe }))) {
        return { ok: false, code: "RECEIPT_UNAVAILABLE" };
      }
      const outcome = await authorizeAndDispatch(opts.services, {
        name: probe,
        path: request.path,
        query: [],
      });
      const { result, items } = project(probe, outcome, opts);
      const recorded = await write({
        kind: "result",
        receiptId,
        operation: probe,
        status: result.ok ? "ok" : result.code,
        counts: { items, filtered: 0, requests: 1 },
      });
      if (!recorded) return { ok: false, code: "RECEIPT_UNAVAILABLE" };
      if (result.ok && result.name === "users.getProfile" && result.matches) matched = true;
      return result;
    },
  };
}

function project(
  probe: ProbeOperationName,
  outcome: DispatchOutcome,
  opts: SetupClosureOptions,
): { result: SetupProbeResult; items: number } {
  if (outcome.kind === "denied") return { result: { ok: false, code: outcome.code }, items: 0 };
  if (outcome.kind === "failed")
    return { result: { ok: false, code: "UPSTREAM_FAILED" }, items: 0 };
  const json = outcome.json as Record<string, unknown> | null;
  const malformed = { result: { ok: false, code: "MALFORMED_RESPONSE" } as const, items: 0 };
  if (json === null || typeof json !== "object") return malformed;
  if (probe === "users.getProfile") {
    if (typeof json.emailAddress !== "string") return malformed;
    const matches = sameGoogleAccount(json.emailAddress, opts.account);
    return { result: { ok: true, name: probe, matches }, items: 1 };
  }
  if (probe === "users.labels.list") {
    const all = Array.isArray(json.labels) ? json.labels : undefined;
    if (all === undefined) return malformed;
    const labels: GoogleLabel[] = [];
    for (const name of opts.labels) {
      const found = all.filter(
        (l): l is { id: unknown; name: unknown; type: unknown } =>
          l !== null && typeof l === "object" && (l as { name?: unknown }).name === name,
      );
      if (found.length !== 1) {
        return { result: { ok: false, code: "LABEL_NOT_FOUND", label: name }, items: all.length };
      }
      const label = found[0] as { id: unknown; type: unknown };
      if (
        label.type !== "user" ||
        typeof label.id !== "string" ||
        !LABEL_ID.test(label.id) ||
        reservedLabelProblem(label.id) !== undefined ||
        label.id.toUpperCase() === "INBOX"
      ) {
        return { result: { ok: false, code: "LABEL_NOT_USER", label: name }, items: all.length };
      }
      labels.push({ id: label.id, name });
    }
    return { result: { ok: true, name: probe, labels }, items: all.length };
  }
  if (typeof json.accessRole !== "string") return malformed;
  if (Object.hasOwn(json, "deleted") && typeof json.deleted !== "boolean") return malformed;
  return {
    result: {
      ok: true,
      name: probe,
      id: typeof json.id === "string" ? json.id : undefined,
      accessRole: json.accessRole,
      deleted: json.deleted === true,
    },
    items: 1,
  };
}

// ─── bob google setup ───────────────────────────────────────────────────────

/** How long setup waits for each consent's redirect. */
export const CONSENT_TIMEOUT_MS = 5 * 60 * 1000;

export interface SetupOptions {
  readonly hostRoot: string;
  readonly agent: string;
  /** The operator's grant request file. */
  readonly grantPath: string;
  readonly keychain: RefreshTokenStore;
  readonly egress: GoogleEgress;
  /** The receipt store: the lines the audit trail keeps for the probes of this setup. */
  readonly receipts: BrokerReceiptStore;
  readonly out: (line: string) => void;
  readonly random?: RandomBytes;
  readonly consentTimeoutMs?: number;
  /** Writes the policy (test seam; default writeGooglePolicy). */
  readonly writePolicy?: (
    hostRoot: string,
    policy: GooglePolicy,
    refreshToken?: FileToken,
  ) => string;
}

/** A refusal setup reports as is: its message names no token. */
export class SetupRefusal extends Error {}

export interface GrantRequest {
  readonly account: string;
  readonly operations: GooglePolicy["operations"];
  readonly calendars: readonly { readonly id: string; readonly role: "own" | "share" }[];
  readonly labels: readonly string[];
  readonly fields: GooglePolicy["fields"];
  readonly limits: GooglePolicy["limits"];
  readonly lanModelPins: readonly string[];
}

const GRANT_KEYS = [
  "agent",
  "account",
  "operations",
  "calendars",
  "labels",
  "fields",
  "limits",
  "lanModelPins",
];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

export function readGrantRequest(path: string, agent: string): GrantRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new SetupRefusal(`the grant request at ${path} is unreadable or not JSON`);
  }
  if (!isRecord(parsed)) throw new SetupRefusal("the grant request is not an object");
  for (const key of Object.keys(parsed)) {
    if (key === "origins")
      throw new SetupRefusal("the grant request has an origins field; a grant names no origins");
    if (key === "expiresAt")
      throw new SetupRefusal(
        "the grant request has an expiresAt field; a grant has no end date: take the field out",
      );
    if (key === "issuer")
      throw new SetupRefusal(
        "the grant request has an issuer field; bob writes its receipts into the audit trail, which needs no issuer: take the field out",
      );
    if (!GRANT_KEYS.includes(key))
      throw new SetupRefusal(`the grant request has an unknown key "${key}"`);
  }
  for (const key of GRANT_KEYS) {
    if (!Object.hasOwn(parsed, key))
      throw new SetupRefusal(`the grant request is missing "${key}"`);
  }
  if (parsed.agent !== agent) throw new SetupRefusal("the grant request names another agent");
  const cals = parsed.calendars;
  if (!Array.isArray(cals)) throw new SetupRefusal("the grant request's calendars is not an array");
  for (const cal of cals) {
    if (!isRecord(cal) || Object.keys(cal).sort().join() !== "id,role") {
      throw new SetupRefusal("each grant calendar is exactly {id, role}");
    }
  }
  const labels = parsed.labels;
  if (!Array.isArray(labels)) throw new SetupRefusal("the grant request's labels is not an array");
  for (const name of labels) {
    const problem = labelNameProblem(name);
    if (problem) throw new SetupRefusal(`the grant request is invalid: ${problem}`);
  }
  if (new Set(labels).size !== labels.length) throw new SetupRefusal("a label name repeats");
  // Every other field is checked by the policy's own shape check, on a candidate
  // with placeholder label IDs and the access each calendar role needs.
  const candidate = {
    version: GOOGLE_POLICY_VERSION,
    status: "active",
    ...parsed,
    calendars: cals.map((c) => ({
      id: c.id,
      role: c.role,
      accessRole: c.role === "own" ? "owner" : "reader",
      deleted: false,
    })),
    labels: labels.map((name, i) => ({ id: `Label_${i + 1}`, name })),
    revision: 1,
  };
  const problem = googlePolicyProblem(candidate);
  if (problem) throw new SetupRefusal(`the grant request is invalid: ${problem}`);
  return parsed as unknown as GrantRequest;
}

interface Consented {
  readonly access: Secret;
  readonly refresh: Secret;
}

async function consent(
  opts: SetupOptions,
  client: ReturnType<typeof readOAuthClient>,
  service: GoogleCredentialService,
  minted: Secret[],
): Promise<Consented> {
  const listener = await listenForCallback(opts.consentTimeoutMs ?? CONSENT_TIMEOUT_MS);
  try {
    const pkce = newPkce(opts.random);
    const state = newState(opts.random);
    const step = service === "gmail" ? 1 : 2;
    opts.out(
      `Consent ${step} of 2 (${service}, read-only). Open this URL in a browser signed in to the grant's account:`,
    );
    opts.out(
      authorizationUrl({
        clientId: client.clientId,
        redirectUri: listener.redirectUri,
        scope: GOOGLE_SCOPES[service],
        state,
        challenge: pkce.challenge,
      }),
    );
    const result = await listener.result;
    if (result.kind === "timeout") throw new SetupRefusal(`no ${service} consent arrived in time`);
    if (result.kind === "invalid") {
      throw new SetupRefusal(
        "the consent redirect was not a valid callback; no code was exchanged",
      );
    }
    if (!stateMatches(result.state, state)) {
      throw new SetupRefusal("the consent redirect's state does not match; no code was exchanged");
    }
    if (result.kind === "denied") throw new SetupRefusal(`the ${service} consent was not granted`);
    const tokens = await exchangeCode(opts.egress, {
      client,
      code: result.code,
      verifier: pkce.verifier,
      redirectUri: listener.redirectUri,
    });
    const revocable = tokens.refreshToken ?? tokens.accessToken;
    if (revocable !== undefined) minted.push(revocable);
    // A token present but unusable is held only for this attempt's rollback,
    // which attempts to revoke it; it is never logged, stored or echoed.
    for (const token of tokens.unusable) minted.push(token);
    if (tokens.scope !== GOOGLE_SCOPES[service]) {
      throw new SetupRefusal(
        `Google granted a scope set other than the one ${service} read-only scope (an extra scope is rejected)`,
      );
    }
    const { accessToken, refreshToken } = tokens;
    if (refreshToken === undefined || accessToken === undefined) {
      // Name exactly the token(s) missing, under one fixed code.
      const missing = [
        ...(refreshToken === undefined ? ["usable refresh token"] : []),
        ...(accessToken === undefined ? ["usable access token"] : []),
      ];
      throw new SetupRefusal(
        `Google issued no ${missing.join(" and no ")} for the ${service} consent (TOKEN_RESPONSE_INCOMPLETE); no credentials or policy were written`,
      );
    }
    return { access: accessToken, refresh: refreshToken };
  } finally {
    listener.close();
  }
}

async function revokeMinted(opts: SetupOptions, token: Secret): Promise<boolean> {
  try {
    const response = await sendToGoogle(opts.egress, {
      method: "POST",
      url: GOOGLE_REVOKE_ENDPOINT,
      form: new URLSearchParams({ token: token.reveal() }),
    });
    if (response.status === 200) return true;
    if (response.status !== 400) return false;
    return (await readAuthJson(response.body))?.error === "invalid_token";
  } catch {
    return false;
  }
}

/** True only when the service's keychain entry can be read and holds `token`. */
async function entryHolds(
  opts: SetupOptions,
  service: GoogleCredentialService,
  token: Secret,
): Promise<boolean> {
  try {
    const stored = await opts.keychain.read(opts.agent, service);
    return stored !== undefined && stored.reveal() === token.reveal();
  } catch {
    return false;
  }
}

/** What one setup attempt has done, for its rollback. */
interface Attempt {
  readonly minted: Secret[];
  /** Each keychain entry this attempt wrote (or began to write), with its refresh token. */
  readonly written: Array<readonly [GoogleCredentialService, Secret]>;
  /** The policy revision this attempt handed to the policy writer. */
  committing?: number;
}

const CALENDAR_PRIMARY_PATH = "/calendar/v3/users/me/calendarList/primary";

/** The profile and label probes, from `users.getProfile` to "labels resolved". */
export async function checkMailbox(
  closure: SetupClosure,
  out: (line: string) => void,
): Promise<readonly GoogleLabel[]> {
  const profile = await closure.probe({
    method: "GET",
    name: "users.getProfile",
    path: "/gmail/v1/users/me/profile",
  });
  if (!profile.ok) throw new SetupRefusal(`the users.getProfile probe failed (${profile.code})`);
  if (profile.name !== "users.getProfile" || !profile.matches) {
    throw new SetupRefusal("the signed-in Google account is not the grant's account");
  }
  out("  account matches the grant: yes");
  const listed = await closure.probe({
    method: "GET",
    name: "users.labels.list",
    path: "/gmail/v1/users/me/labels",
  });
  if (!listed.ok) {
    throw new SetupRefusal(
      listed.label !== undefined
        ? `the grant's label "${listed.label}" is not one user label of the account (${listed.code})`
        : `the users.labels.list probe failed (${listed.code})`,
    );
  }
  if (listed.name !== "users.labels.list") throw new SetupRefusal("the labels probe failed");
  const labels = listed.labels;
  out(`  labels resolved: ${labels.length}`);
  return labels;
}

/** One calendarList.get per grant calendar, to "calendars verified". */
export async function checkCalendars(
  closure: SetupClosure,
  grant: GrantRequest,
  out: (line: string) => void,
): Promise<readonly GoogleCalendarEntry[]> {
  const calendars: GoogleCalendarEntry[] = [];
  for (const [i, cal] of grant.calendars.entries()) {
    const got = await closure.probe({
      method: "GET",
      name: "calendarList.get",
      path: `/calendar/v3/users/me/calendarList/${encodeURIComponent(cal.id)}`,
    });
    if (!got.ok) {
      // Google does not put a shared calendar into the account's calendar list by itself.
      const hint =
        got.code === "UPSTREAM_FAILED" && cal.role === "share"
          ? `. If it is shared with "${grant.account}" but not in that account's calendar list, sign in to Google as the account, open the link in the e-mail about the share, then try again`
          : "";
      throw new SetupRefusal(
        `the calendarList.get probe for grant calendar ${i + 1} failed (${got.code})${hint}`,
      );
    }
    if (got.name !== "calendarList.get") throw new SetupRefusal("the calendar probe failed");
    const entry = { id: cal.id, role: cal.role, accessRole: got.accessRole, deleted: got.deleted };
    const problem = calendarEntryProblem(entry);
    if (problem !== undefined) throw new SetupRefusal(`grant calendar ${i + 1}: ${problem}`);
    calendars.push(entry);
  }
  out(`  calendars verified: ${calendars.length}`);
  return calendars;
}

/** The active policy a consent grants, one revision over the one it replaces. */
export function grantedPolicy(
  agent: string,
  grant: GrantRequest,
  labels: readonly GoogleLabel[],
  calendars: readonly GoogleCalendarEntry[],
  prior: GooglePolicy | undefined,
): GooglePolicy {
  return {
    version: GOOGLE_POLICY_VERSION,
    status: "active",
    agent,
    account: grant.account,
    operations: grant.operations,
    calendars,
    labels,
    fields: grant.fields,
    revision: (prior?.revision ?? 0) + 1,
    limits: grant.limits,
    lanModelPins: grant.lanModelPins,
  };
}

async function steps(opts: SetupOptions, attempt: Attempt): Promise<void> {
  const grant = readGrantRequest(opts.grantPath, opts.agent);
  const client = readOAuthClient(opts.hostRoot);
  let prior: GooglePolicy | undefined;
  try {
    prior = readGooglePolicy(opts.hostRoot, opts.agent);
  } catch (err) {
    const why = err instanceof Error ? err.message : "the existing policy is unreadable";
    throw new SetupRefusal(
      why.includes("bob google revoke")
        ? why
        : `${why} Run bob google revoke, or restore the policy.`,
    );
  }
  if (prior?.status === "active" || prior?.status === "revoking") {
    throw new SetupRefusal(
      `the agent's Google grant is ${prior.status}; run bob google revoke first`,
    );
  }
  for (const service of CREDENTIAL_SERVICES) {
    if ((await opts.keychain.read(opts.agent, service)) !== undefined) {
      throw new SetupRefusal(
        `the keychain entry bob/${opts.agent}/${service} exists; run bob google revoke first`,
      );
    }
  }
  const services: Partial<Record<GoogleService, () => BrokerTransport>> = {};
  const closure = createSetupClosure({
    services,
    receipts: opts.receipts,
    account: grant.account,
    labels: grant.labels,
    calendars: grant.calendars.length,
  });

  const gmail = await consent(opts, client, "gmail", attempt.minted);
  services.gmail = () => bearerTransport(opts.egress, async () => gmail.access);
  const labels = await checkMailbox(closure, opts.out);

  const calendar = await consent(opts, client, "calendar", attempt.minted);
  services.calendar = () => bearerTransport(opts.egress, async () => calendar.access);
  // The calendar token's account, for every grant: its primary calendar's id.
  const primary = await closure.probe({
    method: "GET",
    name: "calendarList.get",
    path: CALENDAR_PRIMARY_PATH,
  });
  if (!primary.ok || primary.name !== "calendarList.get") {
    throw new SetupRefusal(
      `the calendar token's primary calendar could not be read (${primary.ok ? "MALFORMED_RESPONSE" : primary.code}); the grant's account is "${grant.account}"`,
    );
  }
  if (primary.id === undefined || !sameGoogleAccount(primary.id, grant.account)) {
    throw new SetupRefusal(
      `the calendar token's primary calendar is "${primary.id ?? "(no id)"}", not the grant's account "${grant.account}"`,
    );
  }
  opts.out("  calendar account matches the grant: yes");
  const calendars = await checkCalendars(closure, grant, opts.out);

  const tokens: ReadonlyArray<readonly [GoogleCredentialService, Secret]> = [
    ["gmail", gmail.refresh],
    ["calendar", calendar.refresh],
  ];
  const policy = grantedPolicy(opts.agent, grant, labels, calendars, prior);
  // The commit: under the policy lock, only over the policy state setup started
  // from, with both entries still absent; then both keychain entries, then the
  // policy.
  const path = await withGooglePolicyLock(opts.hostRoot, opts.agent, async () => {
    let current: GooglePolicy | undefined;
    try {
      current = readGooglePolicy(opts.hostRoot, opts.agent);
    } catch {
      throw new SetupRefusal(
        "the policy became unreadable while setup ran; no credentials or policy were written",
      );
    }
    // The whole parsed policy, not only its status and revision: an edit at the
    // same status and revision is a change too.
    const unchanged =
      prior === undefined ? current === undefined : isDeepStrictEqual(current, prior);
    if (!unchanged) {
      throw new SetupRefusal(
        "the policy changed while setup ran (a revoke or another setup); no credentials or policy were written",
      );
    }
    for (const service of CREDENTIAL_SERVICES) {
      if ((await opts.keychain.read(opts.agent, service)) !== undefined) {
        throw new SetupRefusal(
          `the keychain entry bob/${opts.agent}/${service} appeared while setup ran; no credentials or policy were written`,
        );
      }
    }
    for (const [service, token] of tokens) {
      attempt.written.push([service, token]);
      await opts.keychain.write(opts.agent, service, token);
    }
    attempt.committing = policy.revision;
    return (opts.writePolicy ?? writeGooglePolicy)(opts.hostRoot, policy, undefined);
  });
  opts.out(`  policy: ${path} (status active, revision ${policy.revision})`);
}

/**
 * Undo a failed attempt. When the revision this attempt committed is still on
 * disk, it first attempts to disable it (status `revoking` at revision+1, under
 * the policy lock), before any credential is deleted. When that fails, the policy cannot be read, or an
 * active policy at another revision replaced it, nothing else is touched and
 * the operator is sent to `bob google revoke`; a policy at another revision
 * that is absent or not active does not stop cleanup. Cleanup then, for each
 * entry written, attempts to revoke its refresh token at Google and deletes the
 * entry only once Google revoked it (200, or 400 invalid_token). On any other
 * outcome it deletes nothing (an attempted write may have stored nothing); the
 * entry is read back, and only an entry that holds that token is reported as kept for `bob google revoke` to retry. An entry that is
 * absent, holds another token or cannot be read gets the manual remedy instead
 * (a write can fail before it stores anything). It then attempts
 * to revoke the other tokens held for rollback (for each consent whose token
 * was not written, its refresh token, else its access token, plus any
 * malformed token Google returned), and reports each step that fails. The disabled policy becomes `revoked` only when
 * all of that succeeded. Output never stops this: `say` swallows errors.
 */
async function rollBack(
  opts: SetupOptions,
  attempt: Attempt,
  say: (line: string) => void,
): Promise<void> {
  let disabled: number | undefined;
  if (attempt.committing !== undefined) {
    const committing = attempt.committing;
    let outcome: "disabled" | "not-ours" | "active-other" | "unreadable";
    let other: number | undefined;
    try {
      outcome = await withGooglePolicyLock(opts.hostRoot, opts.agent, () => {
        let current: GooglePolicy | undefined;
        try {
          current = readGooglePolicy(opts.hostRoot, opts.agent);
        } catch {
          return "unreadable" as const;
        }
        if (current?.revision !== committing) {
          // Not the policy this attempt wrote. Cleanup goes on only when none is
          // active (absent, or disabled by a revoke); an active one stops it.
          if (current?.status !== "active") return "not-ours" as const;
          other = current.revision;
          return "active-other" as const;
        }
        disabled = committing + 1;
        writeGooglePolicy(
          opts.hostRoot,
          { ...current, status: "revoking", revision: disabled },
          undefined,
        );
        return "disabled" as const;
      });
    } catch (err) {
      say(
        `  the policy this setup may have written could not be disabled (${err instanceof Error ? err.message : String(err)}); nothing was revoked or deleted: run bob google revoke`,
      );
      return;
    }
    if (outcome === "unreadable") {
      say(
        "  the policy is unreadable, so setup cannot tell whether it wrote it; nothing was revoked or deleted: run bob google revoke",
      );
      return;
    }
    if (outcome === "active-other") {
      say(
        `  the policy on disk is active at revision ${other}, not the revision this setup wrote (${committing}); nothing was revoked or deleted: run bob google revoke`,
      );
      return;
    }
    if (outcome === "disabled") say(`  policy this setup wrote: disabled (revision ${disabled})`);
  }
  let clean = true;
  // Revoke before delete: once setup exits, an entry is the only local copy of
  // its refresh token, so it is deleted only once Google revoked that token.
  const handled = new Set<Secret>();
  for (const [service, token] of attempt.written) {
    handled.add(token);
    if (!(await revokeMinted(opts, token))) {
      clean = false;
      // A retry is promised only for an entry confirmed to hold this token: the
      // write may have failed before storing it, and revoke would find nothing.
      say(
        (await entryHolds(opts, service, token))
          ? `  ${service}: Google did not confirm the refresh token's revocation; keychain entry bob/${opts.agent}/${service} kept: run bob google revoke to retry`
          : `  ${service}: Google did not confirm the refresh token's revocation, and no keychain entry bob/${opts.agent}/${service} holding it could be confirmed: remove bob's access on the Google account's third-party connections page (myaccount.google.com/connections)`,
      );
      continue;
    }
    try {
      await opts.keychain.delete(opts.agent, service);
    } catch {
      clean = false;
      say(
        `  the keychain entry bob/${opts.agent}/${service} could not be deleted: run bob google revoke`,
      );
    }
  }
  for (const token of attempt.minted) {
    if (handled.has(token)) continue;
    if (!(await revokeMinted(opts, token))) {
      clean = false;
      say(
        "  a Google token this setup obtained could not be revoked: remove the app's access in the Google account's third-party access settings",
      );
    }
  }
  const obtained = new Set<Secret>([...handled, ...attempt.minted]).size;
  if (obtained > 0 && clean) say(`  revoked ${obtained} token(s) this setup obtained`);
  if (disabled === undefined) return;
  const revision = disabled;
  let finished = false;
  if (clean) {
    try {
      finished = await withGooglePolicyLock(opts.hostRoot, opts.agent, () => {
        let current: GooglePolicy | undefined;
        try {
          current = readGooglePolicy(opts.hostRoot, opts.agent);
        } catch {
          return false;
        }
        if (current?.status !== "revoking" || current.revision !== revision) return false;
        writeGooglePolicy(
          opts.hostRoot,
          { ...current, status: "revoked", revision: revision + 1 },
          undefined,
        );
        return true;
      });
    } catch {
      finished = false;
    }
  }
  if (!finished) say("  the policy this setup wrote is not marked revoked: run bob google revoke");
}

/** Run `bob google setup` for one agent. Returns the exit code. */
export async function runGoogleSetup(opts: SetupOptions): Promise<number> {
  // Output that fails (a closed pipe) must never stop a rollback.
  const say = (line: string): void => {
    try {
      opts.out(line);
    } catch {
      // nothing to report it to
    }
  };
  say(`bob google setup ${opts.agent}`);
  let lease: ReturnType<typeof takeGoogleLifecycleLock>;
  try {
    lease = takeGoogleLifecycleLock(opts.hostRoot, opts.agent);
  } catch (err) {
    say(`setup refused: ${err instanceof Error ? err.message : String(err)}`);
    say("nothing was requested from Google and nothing was stored");
    return 1;
  }
  const attempt: Attempt = { minted: [], written: [] };
  try {
    try {
      await steps(opts, attempt);
    } catch (err) {
      const known =
        err instanceof SetupRefusal ||
        err instanceof GoogleAuthError ||
        err instanceof GoogleKeychainError ||
        err instanceof GooglePolicyError;
      say(`setup refused: ${known ? (err as Error).message : "an unexpected error"}`);
      try {
        await rollBack(opts, attempt, say);
      } finally {
        say(`  ${await describeGooglePolicyOnDisk(opts.hostRoot, opts.agent)}`);
      }
      return 1;
    }
    say("setup complete");
    return 0;
  } finally {
    lease.release();
  }
}
