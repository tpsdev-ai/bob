// bob#478 stage 3a: the calendar read tools of one admitted private session.
//
// Two tools, each a composition of granted broker operations: `calendar_events`
// over the grant's calendars and `calendar_event` for one event. A tool is
// offered only when the grant allows every operation it needs. Every read goes
// through the broker's admittedDispatch, so the origin, the live token, the
// grant's rechecks, filtering, receipts and budgets are the broker's; this
// module maps arguments, keeps the broker's opaque handles and returns what the
// broker published for this turn.
//
// A handle is this turn's only, so a handle from an earlier turn is refused
// like an unknown one. Provider metadata is not part of a result, and text a
// person wrote into an event is returned as it is; receipts may hold the
// broker's own handles. Nothing here writes a tool argument or a provider error
// text into a log, an error or a receipt.
//
// Once the turn's authority is lost, no content is returned; a request whose
// credential was being refreshed at that moment can still go out, and its
// answer is discarded.

import { isDeepStrictEqual } from "node:util";
import { type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import type { AdmissionToken, TurnAdmission } from "../turn-admission.js";
import {
  admittedDispatch,
  type BrokerDenial,
  type BrokerReceiptStore,
  type BrokerResult,
  closeGoogleGrant,
  type GoogleGrant,
  type HeldContent,
  heldContent,
  openGoogleGrant,
  reconcileReceipts,
} from "./core.js";
import type { BrokerServices } from "./dispatch.js";
import type { BrokerOperation, QueryValue } from "./operations.js";
import { parseInstant } from "./operations.js";
import {
  effectiveTaskLimits,
  type GooglePolicy,
  type ReadOperationName,
  readGooglePolicy,
  type TaskLimits,
} from "./policy.js";

export const PRIVATE_READ_TOOL_NAMES = Object.freeze([
  "calendar_events",
  "calendar_event",
] as const);
export type PrivateReadToolName = (typeof PRIVATE_READ_TOOL_NAMES)[number];

const CALENDAR_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const RESERVED_CALENDAR_NAME = /^calendar[0-9]+$/;
const NAME_RULE =
  "starts with a lowercase letter, then lowercase letters, digits or dashes, at most 32 characters";

const PARAMETERS: Readonly<Record<PrivateReadToolName, TSchema>> = {
  calendar_events: Type.Object(
    {
      start: Type.String({ minLength: 20, maxLength: 40 }),
      end: Type.String({ minLength: 20, maxLength: 40 }),
      calendar: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
    },
    { additionalProperties: false },
  ),
  calendar_event: Type.Object(
    { handle: Type.String({ minLength: 1, maxLength: 64 }) },
    { additionalProperties: false },
  ),
};

const NEEDS: Readonly<Record<PrivateReadToolName, readonly ReadOperationName[]>> = {
  calendar_events: ["events.list"],
  // A handle comes only from a list.
  calendar_event: ["events.list", "events.get"],
};

export interface PrivateReadTool {
  readonly name: PrivateReadToolName;
  readonly description: string;
  readonly parameters: TSchema;
}

/** One row of a result. */
export interface ReadItem {
  readonly handle?: string;
  readonly calendar?: string;
  readonly fields: Readonly<Record<string, string>>;
}

export type PrivateReadOutcome =
  | {
      readonly status: "ok";
      readonly items: readonly ReadItem[];
      /** The list was cut: more matched than were returned. */
      readonly more?: true;
      /** Calendars that could not be read, by name. */
      readonly missing?: readonly string[];
      /** Calendars this call left out because the turn's limit was reached, by name. */
      readonly limited?: readonly string[];
    }
  | {
      readonly status: "refused";
      readonly code:
        | "INVALID_ARGUMENT"
        | "LOOKUP_FAILED"
        | "LIMIT_REACHED"
        | "PRIVATE_READ_UNAVAILABLE";
    };

export interface PrivateReads {
  readonly tools: readonly PrivateReadTool[];
  execute(name: PrivateReadToolName, input: unknown): Promise<PrivateReadOutcome>;
  close(): void;
  /** True once the turn's authority is gone; a recoverable refusal leaves it false. */
  failed(): boolean;
}

export interface PrivateReadsOptions {
  readonly hostRoot: string;
  readonly agent: string;
  readonly admission: Pick<TurnAdmission, "readAdmittedOrigin" | "activeAdmission">;
  /** The admission token this turn was opened under. */
  readonly token: AdmissionToken;
  readonly services: BrokerServices;
  readonly receipts: BrokerReceiptStore;
  /** Runtime calendar names: each name to the granted calendar it names. */
  readonly calendarNames?: Readonly<Record<string, string>>;
  readonly now?: () => Date;
  readonly held?: Map<string, HeldContent>;
}

interface CalendarTable {
  /** Runtime name to the grant's `calendarN` alias. */
  readonly byName: ReadonlyMap<string, string>;
  /** The grant's aliases to their runtime names, in grant order. */
  readonly byAlias: ReadonlyMap<string, string>;
}

/**
 * The runtime names of the grant's calendars, checked against the policy: each
 * name short and unique, every shared calendar named, and the agent's own
 * calendar `assistant` unless it is named.
 */
export function calendarTable(
  policy: GooglePolicy,
  names: Readonly<Record<string, string>> = {},
): CalendarTable {
  const named = new Map<string, string>();
  for (const [name, id] of Object.entries(names)) {
    if (!CALENDAR_NAME.test(name)) throw new Error(`bob: a calendar name ${NAME_RULE}`);
    if (RESERVED_CALENDAR_NAME.test(name))
      throw new Error("bob: a calendar name may not be calendar followed by a number");
    if (!policy.calendars.some((entry) => entry.id === id)) {
      throw new Error("bob: a calendar name is not one this grant holds");
    }
    if (named.has(id)) throw new Error("bob: two calendar names name one calendar");
    named.set(id, name);
  }
  const byName = new Map<string, string>();
  const byAlias = new Map<string, string>();
  for (const [index, entry] of policy.calendars.entries()) {
    const alias = `calendar${index + 1}`;
    const name = named.get(entry.id) ?? (entry.role === "own" ? "assistant" : undefined);
    if (name === undefined) {
      throw new Error("bob: every shared calendar needs a name before a private session reads it");
    }
    if (byName.has(name)) throw new Error("bob: two calendars would answer to one name");
    byName.set(name, alias);
    byAlias.set(alias, name);
  }
  return { byName, byAlias };
}

/** The broker denials that mean the turn's authority is gone, not a refusal to recover from. */
const AUTHORITY_GONE: ReadonlySet<BrokerDenial> = new Set<BrokerDenial>([
  "NO_GRANT",
  "ORIGIN_NOT_ADMITTED",
  "NO_LIVE_ADMISSION",
  "WRONG_PRINCIPAL",
  "WRONG_CHANNEL",
  "GRANT_STALE",
  "GRANT_REVOKED",
  "GRANT_EXPIRED",
  "POLICY_INVALID",
  "RECEIPT_UNAVAILABLE",
  "RECONCILIATION_PENDING",
]);

type OwnDenial = "UNKNOWN_CALENDAR_ALIAS" | "NO_TOOL";
type RefusalCode = Extract<PrivateReadOutcome, { status: "refused" }>["code"];

function refusalCode(code: BrokerDenial | OwnDenial): RefusalCode {
  if (AUTHORITY_GONE.has(code as BrokerDenial)) return "PRIVATE_READ_UNAVAILABLE";
  switch (code) {
    case "INVALID_PARAMETER":
    case "INVALID_REQUEST":
    case "QUERY_REFUSED":
    case "UNKNOWN_OPERATION":
    case "WRITE_ENDPOINT":
    case "RESERVED_LABEL":
    case "INBOX_REQUIRED":
    case "UNKNOWN_HANDLE":
    case "UNKNOWN_CALENDAR":
    case "UNKNOWN_CALENDAR_ALIAS":
    case "NO_TOOL":
      return "INVALID_ARGUMENT";
    case "BUDGET_EXHAUSTED":
    case "DAILY_LIMIT":
      return "LIMIT_REACHED";
    default:
      return "LOOKUP_FAILED";
  }
}

function descriptionFor(name: PrivateReadToolName, limits: TaskLimits): string {
  switch (name) {
    case "calendar_events":
      return `List events between two RFC3339 instants, with an explicit offset, on the named calendar or on every calendar when no name is given. The window's maximum is ${limits.windowDays} days. Returns the title, times and place the grant permits, with a handle for each event, and names a calendar that could not be read, and one that this turn's limit left out.`;
    case "calendar_event":
      return "Read one calendar event with the event fields the grant permits.";
  }
}

const get = (path: string, query: Record<string, QueryValue>): BrokerOperation => ({
  method: "GET",
  path,
  query,
});

/**
 * Open one admitted turn's calendar read tools. The grant is opened here,
 * pending receipts are reconciled before the first read, and `close` ends it.
 */
export async function openPrivateReads(options: PrivateReadsOptions): Promise<PrivateReads> {
  const policy = readGooglePolicy(options.hostRoot, options.agent);
  if (policy === undefined) throw new Error(`bob: agent "${options.agent}" has no Google policy`);
  const calendars = calendarTable(policy, options.calendarNames);
  const limits: TaskLimits = effectiveTaskLimits(policy);
  const grant: GoogleGrant = openGoogleGrant({
    hostRoot: options.hostRoot,
    agent: options.agent,
    services: options.services,
    receipts: options.receipts,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.held !== undefined ? { held: options.held } : {}),
  });
  let reconciled: { remaining: number };
  try {
    reconciled = await reconcileReceipts(grant);
  } catch (err) {
    closeGoogleGrant(grant);
    throw err;
  }
  if (reconciled.remaining > 0) {
    closeGoogleGrant(grant);
    throw new Error(
      "bob: reconciliation is pending: a receipt from an earlier turn could not be written; try again when the memory service answers",
    );
  }
  const offered = PRIVATE_READ_TOOL_NAMES.filter((name) =>
    NEEDS[name].every((op) => policy.operations.includes(op)),
  );
  const events = new Map<string, { alias: string; name: string }>();
  let closed = false;
  let lapsed = false;

  const call = (operation: BrokerOperation): Promise<BrokerResult> =>
    admittedDispatch(options.admission, grant, operation);

  const lapse = (): PrivateReadOutcome => {
    lapsed = true;
    return { status: "refused", code: "PRIVATE_READ_UNAVAILABLE" };
  };

  // The turn's authority, read now: not ended, the live admission token, and
  // the policy file exactly as it was when this reader opened.
  const live = (): boolean => {
    if (closed || lapsed) return false;
    try {
      if (options.admission.activeAdmission() !== options.token) return false;
      const current = readGooglePolicy(options.hostRoot, options.agent);
      return current !== undefined && isDeepStrictEqual(current, policy);
    } catch {
      return false;
    }
  };

  const refuse = (code: BrokerDenial | OwnDenial): PrivateReadOutcome => {
    const refused = refusalCode(code);
    if (refused === "PRIVATE_READ_UNAVAILABLE") return lapse();
    return { status: "refused", code: refused };
  };

  /** The events this turn has read so far, as the broker counts them. */
  let eventsRead = 0;

  async function calendarEvents(input: {
    start: string;
    end: string;
    calendar?: string;
  }): Promise<PrivateReadOutcome> {
    const from = parseInstant(input.start);
    const to = parseInstant(input.end);
    if (from === undefined || to === undefined || !(to > from)) {
      return refuse("INVALID_PARAMETER");
    }
    if (to - from > limits.windowDays * 86_400_000) return refuse("INVALID_PARAMETER");
    const names = input.calendar !== undefined ? [input.calendar] : [...calendars.byAlias.values()];
    for (const name of names) {
      if (!calendars.byName.has(name)) return refuse("UNKNOWN_CALENDAR_ALIAS");
    }
    const items: ReadItem[] = [];
    const missing: string[] = [];
    const limited: string[] = [];
    let more = false;
    for (const [index, name] of names.entries()) {
      if (!live()) return lapse();
      const alias = calendars.byName.get(name) as string;
      // Each calendar gets its share of the events left, so a full one leaves room for the next.
      const share = Math.floor((limits.calendarItems - eventsRead) / (names.length - index));
      const list = await call(
        get(`/calendar/v3/calendars/${alias}/events`, {
          timeMin: input.start,
          timeMax: input.end,
          maxResults: Math.max(1, share),
        }),
      );
      if (list.status !== "ok") {
        const code = refusalCode(list.code);
        if (code === "PRIVATE_READ_UNAVAILABLE") return refuse(list.code);
        if (code === "LIMIT_REACHED") {
          limited.push(name);
          if (limited.length === names.length) return refuse(list.code);
          continue;
        }
        missing.push(name);
        continue;
      }
      eventsRead += list.handles.length;
      if (list.cursor !== undefined) more = true;
      let unreadable = false;
      for (const handle of list.handles) {
        const held = heldContent(grant, handle, options.token);
        if (held === undefined || held.kind !== "event") {
          unreadable = true;
          continue;
        }
        events.set(handle, { alias, name });
        items.push({ handle, calendar: name, fields: held.fields });
      }
      if (unreadable && !missing.includes(name)) missing.push(name);
    }
    if (!live()) return lapse();
    return {
      status: "ok",
      items,
      ...(more ? { more: true as const } : {}),
      ...(missing.length > 0 ? { missing } : {}),
      ...(limited.length > 0 ? { limited } : {}),
    };
  }

  async function calendarEvent(input: { handle: string }): Promise<PrivateReadOutcome> {
    const known = events.get(input.handle);
    if (known === undefined) return refuse("UNKNOWN_HANDLE");
    if (!live()) return lapse();
    const read = await call(
      get(`/calendar/v3/calendars/${known.alias}/events/${input.handle}`, {}),
    );
    if (read.status !== "ok") return refuse(read.code);
    eventsRead += 1;
    const held = heldContent(grant, input.handle, options.token);
    if (held === undefined || held.kind !== "event") return refuse("UNKNOWN_HANDLE");
    if (!live()) return lapse();
    return {
      status: "ok",
      items: [{ handle: input.handle, calendar: known.name, fields: held.fields }],
    };
  }

  const tools: PrivateReadTool[] = offered.map((name) => ({
    name,
    description: descriptionFor(name, limits),
    parameters: PARAMETERS[name],
  }));

  return {
    tools,
    async execute(name, input) {
      if (!live()) return lapse();
      if (!offered.includes(name)) return refuse("NO_TOOL");
      if (!Value.Check(PARAMETERS[name], input)) return refuse("INVALID_PARAMETER");
      switch (name) {
        case "calendar_events":
          return calendarEvents(input as { start: string; end: string; calendar?: string });
        case "calendar_event":
          return calendarEvent(input as { handle: string });
      }
    },
    close() {
      if (closed) return;
      closed = true;
      closeGoogleGrant(grant);
    },
    failed() {
      return lapsed || closed;
    },
  };
}
