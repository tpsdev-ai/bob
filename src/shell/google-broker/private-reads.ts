// bob#478 stage 3: the calendar and mail read tools of one admitted private session.
//
// `calendar_events` lists events on the grant's calendars and `calendar_event`
// reads one. `mail_search` searches the inbox of the account the grant names and
// `mail_read` reads one message it found, or that message's thread. A tool is
// offered only when the grant allows every operation it needs; without
// `threads.get`, `mail_read` takes no thread. Every read goes through the
// broker's admittedDispatch, on a grant bound to the policy and the token the
// reader opened with; this module maps arguments, keeps the broker's opaque
// handles and returns what the broker published. A handle from another reader is
// refused like an unknown one.
//
// A call that finds the turn's authority gone, before or after its reads,
// returns no content and ends the turn. A request already refreshing its
// credential can still go out; its answer is discarded.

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
  grantHolds,
  type HeldContent,
  heldContent,
  openGoogleGrant,
  reconcileReceipts,
  threadHandleFor,
} from "./core.js";
import type { BrokerServices } from "./dispatch.js";
import type { BrokerOperation, QueryValue } from "./operations.js";
import { parseInstant } from "./operations.js";
import {
  effectiveTaskLimits,
  type GooglePolicy,
  INBOX_ALIAS,
  type ReadOperationName,
  readGooglePolicy,
  type TaskLimits,
} from "./policy.js";

export const PRIVATE_READ_TOOL_NAMES = Object.freeze([
  "calendar_events",
  "calendar_event",
  "mail_search",
  "mail_read",
] as const);
export type PrivateReadToolName = (typeof PRIVATE_READ_TOOL_NAMES)[number];

/** The searches one reader makes, whatever their outcome. */
const MAIL_SEARCHES = 3;
/** The most messages one search returns. */
const MAIL_ROWS = 5;
/** The messages a search returns without a limit: each one costs a request of the turn. */
const MAIL_ROWS_DEFAULT = 3;
const QUERY_CHARACTERS = 200;
const EXCERPT_CHARACTERS = 300;

const CALENDAR_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const RESERVED_CALENDAR_NAME = /^calendar[0-9]+$/;
const NAME_RULE =
  "starts with a lowercase letter, then lowercase letters, digits or dashes, at most 32 characters";

const HANDLE = Type.String({ minLength: 1, maxLength: 64 });
const HANDLE_ONLY = Type.Object({ handle: HANDLE }, { additionalProperties: false });

const PARAMETERS: Readonly<Record<PrivateReadToolName, TSchema>> = {
  calendar_events: Type.Object(
    {
      start: Type.String({ minLength: 20, maxLength: 40 }),
      end: Type.String({ minLength: 20, maxLength: 40 }),
      calendar: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
    },
    { additionalProperties: false },
  ),
  calendar_event: HANDLE_ONLY,
  mail_search: Type.Object(
    {
      query: Type.String({ minLength: 1, maxLength: QUERY_CHARACTERS }),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAIL_ROWS })),
    },
    { additionalProperties: false },
  ),
  mail_read: Type.Object(
    { handle: HANDLE, whole_thread: Type.Optional(Type.Boolean()) },
    { additionalProperties: false },
  ),
};

const NEEDS: Readonly<Record<PrivateReadToolName, readonly ReadOperationName[]>> = {
  calendar_events: ["events.list"],
  // A handle comes only from a list.
  calendar_event: ["events.list", "events.get"],
  mail_search: ["messages.list", "messages.get"],
  mail_read: ["messages.list", "messages.get"],
};

/** The read tools a grant with these operations gives the model. */
export function offeredReadTools(operations: readonly ReadOperationName[]): PrivateReadToolName[] {
  return PRIVATE_READ_TOOL_NAMES.filter((name) =>
    NEEDS[name].every((operation) => operations.includes(operation)),
  );
}

type Mail = Extract<HeldContent, { kind: "message" }>;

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
  /** What a mail carries beside its text; no tool reads it. */
  readonly attachments?: Mail["parts"];
  /** In a list of events: `calendar_event` reads this event's description. */
  readonly described?: true;
  /** A mail's text was cut, could not be read, or was left out by a limit. */
  readonly note?: "cut" | "unreadable" | "limited";
}

export type PrivateReadOutcome =
  | {
      readonly status: "ok";
      readonly items: readonly ReadItem[];
      /** A list that succeeded had a further page. */
      readonly more?: true;
      /** Why a search stopped before the last message it found. */
      readonly stopped?: "limited" | "unreadable";
      /** Calendars that could not be read, or had an event that could not, by name. */
      readonly missing?: readonly string[];
      /** Calendars this call left out because a limit was reached, by name. */
      readonly limited?: readonly string[];
    }
  | {
      readonly status: "refused";
      readonly code:
        | "INVALID_ARGUMENT"
        | "LOOKUP_FAILED"
        | "LIMIT_REACHED"
        | "PRIVATE_READ_UNAVAILABLE";
      /** A search found a message that could not be read, and had no row before it. */
      readonly found?: true;
    };

export interface PrivateReads {
  readonly tools: readonly PrivateReadTool[];
  execute(name: PrivateReadToolName, input: unknown): Promise<PrivateReadOutcome>;
  close(): void;
  /** True after `close`, or once a call found the turn's authority gone. */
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

/** The broker denials after which the turn reads nothing more: no authority or no usable token. */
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
  "SERVICE_UNAVAILABLE",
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

function descriptionFor(name: PrivateReadToolName, limits: TaskLimits, threads: boolean): string {
  switch (name) {
    case "calendar_events":
      return `List events between two RFC3339 instants (uppercase T, seconds 00 to 59, at most three fraction digits, then uppercase Z or a numeric offset), on the named calendar or on every calendar when no name is given. The window's maximum is ${limits.windowDays} days. Returns the title, times and place the grant permits, with a handle for each event. A successful answer names a calendar that could not be read, and one that a limit left out.`;
    case "calendar_event":
      return "Read one calendar event with the event fields the grant permits.";
    case "mail_search":
      return `Search the inbox of the assistant's mailbox. The query has at most ${Math.min(QUERY_CHARACTERS, limits.queryChars)} characters: words, "quoted phrases", and from:, to:, subject:, after: and before: with a value; a date is written 2026/01/31. Returns the sender, subject and date the grant permits, the start of the text and a handle for each message, newest first: ${MAIL_ROWS_DEFAULT} messages, or up to ${MAIL_ROWS} with limit. At most ${MAIL_SEARCHES} searches are made for one question.`;
    case "mail_read":
      return `Read one message that a search found, by its handle${threads ? "; with whole_thread, the messages of its thread" : ""}. Attachments are listed by name, type and size, not read.`;
  }
}

/** A message's row: the headers the grant permits, then its text and attachments, or the text's start. */
function mailRow(mail: Mail, excerpt: boolean, note: ReadItem["note"]): ReadItem {
  const fields: Record<string, string> = {};
  for (const name of ["From", "Subject", "Date"]) {
    const value = mail.headers[name];
    if (value !== undefined) fields[name.toLowerCase()] = value;
  }
  const said = note ?? (mail.cut && "cut");
  const row = { fields, ...(said !== undefined ? { note: said } : {}) };
  if (excerpt) {
    // One less when the cut would leave half of a character.
    const start = mail.text.slice(0, EXCERPT_CHARACTERS).replace(/[\uD800-\uDBFF]$/, "");
    if (start !== "") fields.excerpt = start;
    return row;
  }
  if (mail.text !== "") fields.text = mail.text;
  // An unnamed plain or HTML part is another form of the text.
  const attachments = mail.parts.filter(
    (part) => part.filename !== "" || !/^text\/(plain|html)$/.test(part.mimeType),
  );
  return { ...row, ...(attachments.length > 0 ? { attachments } : {}) };
}

const get = (path: string, query: Record<string, QueryValue>): BrokerOperation => ({
  method: "GET",
  path,
  query,
});

/**
 * Open one admitted turn's read tools. Pending result receipts are
 * written first; the open throws when one cannot be.
 */
export async function openPrivateReads(options: PrivateReadsOptions): Promise<PrivateReads> {
  const { admission, token } = options;
  const policy = readGooglePolicy(options.hostRoot, options.agent);
  if (policy === undefined) throw new Error(`bob: agent "${options.agent}" has no Google policy`);
  const calendars = calendarTable(policy, options.calendarNames);
  const limits: TaskLimits = effectiveTaskLimits(policy);
  const grant: GoogleGrant = openGoogleGrant({
    hostRoot: options.hostRoot,
    agent: options.agent,
    services: options.services,
    receipts: options.receipts,
    turn: { policy, token },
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
  const offered = offeredReadTools(policy.operations);
  const threads = policy.operations.includes("threads.get");
  const events = new Map<string, { alias: string; name: string }>();
  /** The messages this reader's searches returned. */
  const mails = new Set<string>();
  let searches = 0;
  let closed = false;
  let lapsed = false;

  const call = (operation: BrokerOperation): Promise<BrokerResult> =>
    admittedDispatch(admission, grant, operation);

  const lapse = (): PrivateReadOutcome => {
    lapsed = true;
    return { status: "refused", code: "PRIVATE_READ_UNAVAILABLE" };
  };

  const live = (): boolean => !closed && !lapsed && grantHolds(admission, grant);

  const refuse = (code: BrokerDenial | OwnDenial, found?: true): PrivateReadOutcome => {
    const refused = refusalCode(code);
    if (refused === "PRIVATE_READ_UNAVAILABLE") return lapse();
    return { status: "refused", code: refused, ...(found && { found }) };
  };

  /** The events read so far, as the broker counts them. */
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
      const alias = calendars.byName.get(name) as string;
      // The events left divided by the calendars still to read, rounded down; at least 1 is asked for.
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
        const held = heldContent(grant, handle, token);
        if (held === undefined || held.kind !== "event") {
          unreadable = true;
          continue;
        }
        events.set(handle, { alias, name });
        const described = held.described && offered.includes("calendar_event");
        items.push({
          handle,
          calendar: name,
          fields: held.fields,
          ...(described && { described }),
        });
      }
      if (unreadable && !missing.includes(name)) missing.push(name);
    }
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
    const read = await call(
      get(`/calendar/v3/calendars/${known.alias}/events/${input.handle}`, {}),
    );
    if (read.status !== "ok") return refuse(read.code);
    eventsRead += 1;
    const held = heldContent(grant, input.handle, token);
    if (held === undefined || held.kind !== "event") return refuse("UNKNOWN_HANDLE");
    return {
      status: "ok",
      items: [{ handle: input.handle, calendar: known.name, fields: held.fields }],
    };
  }

  /**
   * A message or a thread in full. When the broker refuses that and the turn's authority
   * holds, its headers instead, and why the text is absent.
   */
  async function readMail(kind: "messages" | "threads", handle: string) {
    const read = (format: "full" | "metadata") =>
      call(get(`/gmail/v1/users/me/${kind}/${handle}`, { format }));
    let result = await read("full");
    let note: ReadItem["note"];
    if (result.status !== "ok" && !AUTHORITY_GONE.has(result.code)) {
      note = refusalCode(result.code) === "LIMIT_REACHED" ? "limited" : "unreadable";
      result = await read("metadata");
    }
    if (result.status !== "ok") return { denied: result.code };
    return { held: heldContent(grant, handle, token), note };
  }

  async function mailSearch(input: { query: string; limit?: number }): Promise<PrivateReadOutcome> {
    if (searches === MAIL_SEARCHES) return refuse("BUDGET_EXHAUSTED");
    searches += 1;
    const list = await call(
      get("/gmail/v1/users/me/messages", {
        labelIds: [INBOX_ALIAS],
        q: input.query,
        maxResults: input.limit ?? MAIL_ROWS_DEFAULT,
      }),
    );
    if (list.status !== "ok") return refuse(list.code);
    const items: ReadItem[] = [];
    let stopped: "limited" | "unreadable" | undefined;
    for (const handle of list.handles) {
      const { denied, held, note } = await readMail("messages", handle);
      if (denied !== undefined) {
        if (items.length === 0 || AUTHORITY_GONE.has(denied)) return refuse(denied, true);
        stopped = refusalCode(denied) === "LIMIT_REACHED" ? "limited" : "unreadable";
        break;
      }
      // The broker publishes nothing of a message whose labels it filters.
      if (held?.kind !== "message") continue;
      mails.add(handle);
      items.push({ handle, ...mailRow(held, true, note) });
    }
    return {
      status: "ok",
      items,
      ...(list.cursor !== undefined ? { more: true as const } : {}),
      ...(stopped !== undefined ? { stopped } : {}),
    };
  }

  async function mailRead(input: {
    handle: string;
    whole_thread?: boolean;
  }): Promise<PrivateReadOutcome> {
    const { handle } = input;
    if (!mails.has(handle)) return refuse("UNKNOWN_HANDLE");
    if (input.whole_thread !== true) {
      const { denied, held, note } = await readMail("messages", handle);
      if (denied !== undefined) return refuse(denied);
      if (held?.kind !== "message") return refuse("UNKNOWN_HANDLE");
      return { status: "ok", items: [{ handle, ...mailRow(held, false, note) }] };
    }
    const thread = threadHandleFor(grant, handle, token);
    // The answer that the message came from named no thread.
    if (thread === undefined) return refuse("MALFORMED_RESPONSE");
    const { denied, held, note } = await readMail("threads", thread);
    if (denied !== undefined) return refuse(denied);
    const members = held?.kind === "thread" ? held.members : [];
    const items = members.flatMap((mail) =>
      mail.kind === "message" ? [mailRow(mail, false, note)] : [],
    );
    return items.length > 0 ? { status: "ok", items } : refuse("UNKNOWN_HANDLE");
  }

  const parametersOf = (name: PrivateReadToolName): TSchema =>
    name === "mail_read" && !threads ? HANDLE_ONLY : PARAMETERS[name];

  const tools: PrivateReadTool[] = offered.map((name) => ({
    name,
    description: descriptionFor(name, limits, threads),
    parameters: parametersOf(name),
  }));

  async function run(name: PrivateReadToolName, input: unknown): Promise<PrivateReadOutcome> {
    if (!offered.includes(name)) return refuse("NO_TOOL");
    if (!Value.Check(parametersOf(name), input)) return refuse("INVALID_PARAMETER");
    switch (name) {
      case "calendar_events":
        return calendarEvents(input as { start: string; end: string; calendar?: string });
      case "calendar_event":
        return calendarEvent(input as { handle: string });
      case "mail_search":
        return mailSearch(input as { query: string; limit?: number });
      case "mail_read":
        return mailRead(input as { handle: string; whole_thread?: boolean });
    }
  }

  // One call at a time: each waits for the one before it, whatever its outcome was.
  let previous: Promise<unknown> = Promise.resolve();

  return {
    tools,
    execute(name, input) {
      const result = previous.then(async () => {
        if (!live()) return lapse();
        const outcome = await run(name, input);
        return live() ? outcome : lapse();
      });
      previous = result.catch(() => undefined);
      return result;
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
