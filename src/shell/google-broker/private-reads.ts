// bob#478 stage 3: the read tools of one admitted private session.
//
// Four tools, each a composition of granted broker operations: `mail_search`
// and `mail_read` over the assistant's own mailbox, `calendar_events` and
// `calendar_event` over the grant's calendars. A tool is offered only when the
// grant allows every operation it needs. Every read goes through the broker's
// admittedDispatch, so the origin, the live token, the grant's rechecks,
// filtering, receipts and budgets are the broker's; this module maps arguments,
// keeps the broker's opaque handles and returns what the broker published for
// this turn.
//
// There is no seal: a read returns its content at once, and the session may
// look up more afterwards inside the same task budget. `close` ends the grant.
// A handle is this turn's only, so a handle from an earlier turn is refused
// like an unknown one. No provider id, internal alias or page token reaches a
// result, and nothing here writes a tool argument, an excerpt or a provider
// error into a log, an error or a receipt.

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
  threadHandleFor,
} from "./core.js";
import type { BrokerServices } from "./dispatch.js";
import type { BrokerOperation, QueryValue } from "./operations.js";
import {
  effectiveTaskLimits,
  type GooglePolicy,
  type ReadOperationName,
  readGooglePolicy,
  type TaskLimits,
} from "./policy.js";

export const PRIVATE_READ_TOOL_NAMES = Object.freeze([
  "mail_search",
  "mail_read",
  "calendar_events",
  "calendar_event",
] as const);
export type PrivateReadToolName = (typeof PRIVATE_READ_TOOL_NAMES)[number];

/** The most searches one admitted turn may make: a mail or calendar search each counts one. */
export const MAX_SEARCHES_PER_TURN = 3;
/** The most messages one `mail_search` reads, its default and its maximum. */
export const MAIL_SEARCH_MAX = 5;
/** The longest excerpt `mail_search` returns for one message. */
export const EXCERPT_CHARS = 300;
/** The message every tool carries when it stops early. */
export const SEARCH_LIMIT_NOTICE = "the search limit for this message is reached";

const CALENDAR_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const RFC3339 =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$/;

const PARAMETERS: Readonly<Record<PrivateReadToolName, TSchema>> = {
  mail_search: Type.Object(
    {
      query: Type.String({ minLength: 1, maxLength: 512 }),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAIL_SEARCH_MAX })),
    },
    { additionalProperties: false },
  ),
  mail_read: Type.Object(
    {
      handle: Type.String({ minLength: 1, maxLength: 64 }),
      whole_thread: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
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

const DESCRIPTIONS: Readonly<Record<PrivateReadToolName, string>> = {
  mail_search:
    "Search the assistant's mailbox. Returns sender, subject, date and an excerpt of at most 300 characters for each of up to five messages, with a handle for each, and says when more matched. Attachments are not read.",
  mail_read:
    "Read one message of the assistant's mailbox in full, or its whole thread. Attachments are not read.",
  calendar_events:
    "List events between two RFC3339 instants, with an explicit offset, on the named calendar or on every calendar when no name is given. Returns title, times and place with a handle for each event, and names a calendar that could not be read.",
  calendar_event: "Read one calendar event in full.",
};

const NEEDS: Readonly<Record<PrivateReadToolName, readonly ReadOperationName[]>> = {
  mail_search: ["messages.list", "messages.get"],
  mail_read: ["messages.get", "threads.get"],
  calendar_events: ["events.list"],
  calendar_event: ["events.get"],
};

export interface PrivateReadTool {
  readonly name: PrivateReadToolName;
  readonly description: string;
  readonly parameters: TSchema;
}

/** One row of a result. A `cut` row's text was shortened; no row is silently shortened. */
export interface ReadItem {
  readonly handle?: string;
  readonly calendar?: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly cut?: true;
}

export type PrivateReadOutcome =
  | {
      readonly status: "ok";
      readonly items: readonly ReadItem[];
      /** The list was cut: more matched than were returned. */
      readonly more?: true;
      /** Calendars that could not be read, by name. */
      readonly missing?: readonly string[];
      readonly notice?: string;
    }
  | {
      readonly status: "refused";
      readonly code: "INVALID_ARGUMENT" | "LOOKUP_FAILED" | "PRIVATE_READ_UNAVAILABLE";
    };

export interface PrivateReads {
  readonly tools: readonly PrivateReadTool[];
  execute(name: PrivateReadToolName, input: unknown): Promise<PrivateReadOutcome>;
  close(): void;
  /** True once a read failed or the turn's authority lapsed; PR 4 refuses the rest. */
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
    if (!CALENDAR_NAME.test(name)) {
      throw new Error(
        `bob: "${name}" is not a calendar name (lowercase letters, digits and dashes, at most 32 characters)`,
      );
    }
    if (!policy.calendars.some((entry) => entry.id === id)) {
      throw new Error(`bob: the calendar named "${name}" is not one this grant holds`);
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
    byName.set(name, alias);
    byAlias.set(alias, name);
  }
  return { byName, byAlias };
}

function refusal(
  code: BrokerDenial | "UNKNOWN_CALENDAR_ALIAS" | "NO_TOOL",
): Extract<PrivateReadOutcome, { status: "refused" }> {
  if (code === "INVALID_PARAMETER" || code === "INVALID_REQUEST") {
    return { status: "refused", code: "INVALID_ARGUMENT" };
  }
  if (code === "QUERY_REFUSED") return { status: "refused", code: "INVALID_ARGUMENT" };
  if (code === "UNKNOWN_CALENDAR_ALIAS") return { status: "refused", code: "INVALID_ARGUMENT" };
  switch (code) {
    case "NO_GRANT":
    case "NO_TOOL":
    case "ORIGIN_NOT_ADMITTED":
    case "NO_LIVE_ADMISSION":
    case "WRONG_PRINCIPAL":
    case "WRONG_CHANNEL":
    case "GRANT_STALE":
    case "GRANT_REVOKED":
    case "GRANT_EXPIRED":
    case "UNKNOWN_HANDLE":
    case "HOSTILE_CURSOR":
      return { status: "refused", code: "PRIVATE_READ_UNAVAILABLE" };
    default:
      return { status: "refused", code: "LOOKUP_FAILED" };
  }
}

function fieldsOf(headers: Readonly<Record<string, string>>, names: readonly string[]) {
  const fields: Record<string, string> = {};
  for (const name of names) {
    const value = headers[name];
    if (value !== undefined) fields[name.toLowerCase()] = value;
  }
  return fields;
}

function previewItem(handle: string, held: Extract<HeldContent, { kind: "message" }>): ReadItem {
  const fields = fieldsOf(held.headers, ["From", "Subject", "Date"]);
  fields.excerpt = held.text.slice(0, EXCERPT_CHARS);
  return {
    handle,
    fields,
    ...(held.text.length > EXCERPT_CHARS ? { cut: true as const } : {}),
  };
}

function fullItem(
  handle: string | undefined,
  held: Extract<HeldContent, { kind: "message" }>,
): ReadItem {
  const fields = fieldsOf(held.headers, ["From", "To", "Subject", "Date"]);
  if (held.text !== "") fields.body = held.text;
  return { ...(handle !== undefined ? { handle } : {}), fields };
}

const get = (path: string, query: Record<string, QueryValue>): BrokerOperation => ({
  method: "GET",
  path,
  query,
});

/**
 * Open one admitted turn's read tools. The grant is opened here, pending
 * receipts are reconciled before the first read, and `close` ends it.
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
  try {
    await reconcileReceipts(grant);
  } catch (err) {
    closeGoogleGrant(grant);
    throw err;
  }
  const offered = PRIVATE_READ_TOOL_NAMES.filter((name) =>
    NEEDS[name].every((op) => policy.operations.includes(op)),
  );
  const events = new Map<string, { alias: string; name: string }>();
  let searches = 0;
  let closed = false;
  let lapsed = false;

  const call = (operation: BrokerOperation): Promise<BrokerResult> =>
    admittedDispatch(options.admission, grant, operation);

  const stop = (outcome: PrivateReadOutcome): PrivateReadOutcome => {
    if (outcome.status === "refused" && outcome.code !== "INVALID_ARGUMENT") lapsed = true;
    return outcome;
  };

  const unavailable = (code: BrokerDenial | "UNKNOWN_CALENDAR_ALIAS" | "NO_TOOL") =>
    stop(refusal(code));

  async function mailSearch(input: { query: string; limit?: number }): Promise<PrivateReadOutcome> {
    const limit = input.limit ?? MAIL_SEARCH_MAX;
    if (searches >= MAX_SEARCHES_PER_TURN) {
      return { status: "ok", items: [], notice: SEARCH_LIMIT_NOTICE };
    }
    searches += 1;
    const list = await call(
      get("/gmail/v1/users/me/messages", {
        labelIds: ["INBOX"],
        q: input.query,
        maxResults: limit,
      }),
    );
    if (list.status !== "ok") return unavailable(list.code);
    const items: ReadItem[] = [];
    for (const handle of list.handles) {
      const read = await call(get(`/gmail/v1/users/me/messages/${handle}`, { format: "full" }));
      if (read.status !== "ok") return unavailable(read.code);
      const held = heldContent(grant, handle, options.token);
      if (held === undefined || held.kind !== "message") continue;
      items.push(previewItem(handle, held));
    }
    return {
      status: "ok",
      items,
      ...(list.cursor !== undefined || list.counts.items >= limit ? { more: true as const } : {}),
    };
  }

  async function mailRead(input: {
    handle: string;
    whole_thread?: boolean;
  }): Promise<PrivateReadOutcome> {
    const read = await call(get(`/gmail/v1/users/me/messages/${input.handle}`, { format: "full" }));
    if (read.status !== "ok") return unavailable(read.code);
    const held = heldContent(grant, input.handle, options.token);
    if (held === undefined || held.kind !== "message") return unavailable("UNKNOWN_HANDLE");
    if (input.whole_thread !== true) return { status: "ok", items: [fullItem(input.handle, held)] };
    const thread = threadHandleFor(grant, input.handle, options.token);
    if (thread === undefined) return unavailable("UNKNOWN_HANDLE");
    const whole = await call(get(`/gmail/v1/users/me/threads/${thread}`, { format: "full" }));
    if (whole.status !== "ok") return unavailable(whole.code);
    const members = heldContent(grant, thread, options.token);
    const rows = members === undefined || members.kind !== "thread" ? [] : members.members;
    return {
      status: "ok",
      items: rows.flatMap((member) =>
        member.kind === "message" ? [fullItem(undefined, member)] : [],
      ),
    };
  }

  async function calendarEvents(input: {
    start: string;
    end: string;
    calendar?: string;
  }): Promise<PrivateReadOutcome> {
    const from = Date.parse(input.start);
    const to = Date.parse(input.end);
    if (
      !RFC3339.test(input.start) ||
      !RFC3339.test(input.end) ||
      !Number.isFinite(from) ||
      !Number.isFinite(to) ||
      !(to > from)
    ) {
      return unavailable("INVALID_PARAMETER");
    }
    if (to - from > limits.windowDays * 86_400_000) return unavailable("INVALID_PARAMETER");
    const names = input.calendar !== undefined ? [input.calendar] : [...calendars.byAlias.values()];
    for (const name of names) {
      if (!calendars.byName.has(name)) return unavailable("UNKNOWN_CALENDAR_ALIAS");
    }
    if (searches >= MAX_SEARCHES_PER_TURN) {
      return { status: "ok", items: [], notice: SEARCH_LIMIT_NOTICE };
    }
    searches += 1;
    const items: ReadItem[] = [];
    const missing: string[] = [];
    let more = false;
    for (const name of names) {
      const alias = calendars.byName.get(name) as string;
      const list = await call(
        get(`/calendar/v3/calendars/${alias}/events`, {
          timeMin: input.start,
          timeMax: input.end,
        }),
      );
      if (list.status !== "ok") {
        if (refusal(list.code).code === "PRIVATE_READ_UNAVAILABLE") return unavailable(list.code);
        missing.push(name);
        continue;
      }
      if (list.cursor !== undefined) more = true;
      for (const handle of list.handles) {
        const held = heldContent(grant, handle, options.token);
        if (held === undefined || held.kind !== "event") continue;
        events.set(handle, { alias, name });
        items.push({ handle, calendar: name, fields: held.fields });
      }
    }
    return {
      status: "ok",
      items,
      ...(more ? { more: true as const } : {}),
      ...(missing.length > 0 ? { missing } : {}),
    };
  }

  async function calendarEvent(input: { handle: string }): Promise<PrivateReadOutcome> {
    const known = events.get(input.handle);
    if (known === undefined) return unavailable("UNKNOWN_HANDLE");
    const read = await call(
      get(`/calendar/v3/calendars/${known.alias}/events/${input.handle}`, {}),
    );
    if (read.status !== "ok") return unavailable(read.code);
    const held = heldContent(grant, input.handle, options.token);
    if (held === undefined || held.kind !== "event") return unavailable("UNKNOWN_HANDLE");
    return {
      status: "ok",
      items: [{ handle: input.handle, calendar: known.name, fields: held.fields }],
    };
  }

  const tools: PrivateReadTool[] = offered.map((name) => ({
    name,
    description: DESCRIPTIONS[name],
    parameters: PARAMETERS[name],
  }));

  return {
    tools,
    async execute(name, input) {
      if (closed) return unavailable("NO_GRANT");
      if (!offered.includes(name)) return unavailable("NO_TOOL");
      if (!Value.Check(PARAMETERS[name], input)) return unavailable("INVALID_PARAMETER");
      switch (name) {
        case "mail_search":
          return mailSearch(input as { query: string; limit?: number });
        case "mail_read":
          return mailRead(input as { handle: string; whole_thread?: boolean });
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
