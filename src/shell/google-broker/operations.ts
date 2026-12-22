// bob#478: what a caller may ask the broker for. An operation is a method, a
// path and an exact query-parameter set; anything else is refused before any
// Google call. Path segments are broker handles or aliases, never provider IDs.

import { INBOX_ALIAS, RESERVED_LABEL_IDS, type ReadOperationName, TASK_MAXIMA } from "./policy.js";

export const PROBE_OPERATIONS = Object.freeze([
  "users.getProfile",
  "calendarList.get",
  "users.labels.list",
] as const);
export type ProbeOperationName = (typeof PROBE_OPERATIONS)[number];

export type QueryValue = string | number | boolean | readonly string[];

/** The caller-facing operation shape. */
export interface BrokerOperation {
  readonly method: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, QueryValue>>;
}

/** The headers a `format=metadata` read asks for: fixed, never caller-chosen. */
export const METADATA_HEADERS = Object.freeze(["From", "To", "Subject", "Date"]);

export interface ListParams {
  readonly q?: string;
  readonly maxResults?: number;
  readonly labelIds: readonly string[];
  readonly cursor?: string;
}
export interface GetParams {
  readonly format: "metadata" | "full";
}
export interface EventsListParams {
  readonly timeMin: string;
  readonly timeMax: string;
  readonly maxResults?: number;
  readonly cursor?: string;
}

export type ClassifiedOperation =
  | {
      readonly class: "read";
      readonly name: "messages.list" | "threads.list";
      readonly params: ListParams;
    }
  | {
      readonly class: "read";
      readonly name: "messages.get" | "threads.get";
      readonly handle: string;
      readonly params: GetParams;
    }
  | {
      readonly class: "read";
      readonly name: "events.list";
      readonly calendar: string;
      readonly params: EventsListParams;
    }
  | {
      readonly class: "read";
      readonly name: "events.get";
      readonly calendar: string;
      readonly handle: string;
    }
  | { readonly class: "probe"; readonly name: ProbeOperationName };

export type OperationDenial =
  | "WRITE_ENDPOINT"
  | "UNKNOWN_OPERATION"
  | "INVALID_PARAMETER"
  | "RESERVED_LABEL"
  | "INBOX_REQUIRED"
  | "QUERY_REFUSED";

export type Classification =
  | { readonly ok: true; readonly op: ClassifiedOperation }
  | { readonly ok: false; readonly code: OperationDenial };

const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
const deny = (code: OperationDenial): Classification => ({ ok: false, code });

const ALLOWED_QUERY_KEYS: Readonly<Record<ReadOperationName, readonly string[]>> = Object.freeze({
  "messages.list": ["q", "maxResults", "labelIds", "includeSpamTrash", "cursor"],
  "threads.list": ["q", "maxResults", "labelIds", "includeSpamTrash", "cursor"],
  "messages.get": ["format", "metadataHeaders"],
  "threads.get": ["format", "metadataHeaders"],
  "events.list": ["timeMin", "timeMax", "maxResults", "singleEvents", "orderBy", "cursor"],
  "events.get": [],
});

/** The search operators `q` admits; any other `word:` operator refuses. */
export const QUERY_OPERATORS = Object.freeze(["from", "to", "subject", "after", "before"]);
const QUERY_DATE = /^(\d{4}[/-]\d{1,2}[/-]\d{1,2}|\d{1,12})$/;
const QUERY_WORD = /^-?[\p{L}\p{N}@._+'&-]+$/u;
const QUERY_PHRASE = /^"[^"\\:\p{Cc}]+"$/u;

/** Why a `q` string is refused, or undefined when it parses under the grammar. */
export function queryProblem(
  q: string,
  maxChars: number = TASK_MAXIMA.queryChars,
): string | undefined {
  if (q.length > maxChars) return "the query is too long";
  if (/[\p{Cc}(){}[\]<>]/u.test(q)) return "the query holds a character the grammar refuses";
  // Tokens: an optional operator prefix and a quoted phrase, or a run of
  // non-space characters. Quotes must pair.
  const tokens = q.match(/[^\s"]*"[^"]*"|[^\s"]+|"/g) ?? [];
  for (const token of tokens) {
    if (token === '"') return "the query has an unpaired quote";
    if (token.startsWith('"')) {
      if (!QUERY_PHRASE.test(token)) return "the query has an unparsable phrase";
      continue;
    }
    const colon = token.indexOf(":");
    if (colon === -1 || (token.includes('"') && colon > token.indexOf('"'))) {
      if (!QUERY_WORD.test(token)) return "the query has an unparsable word";
      continue;
    }
    const operator = token.slice(0, colon).replace(/^-/, "").toLowerCase();
    const value = token.slice(colon + 1);
    if (!QUERY_OPERATORS.includes(operator))
      return "the query uses an operator the grammar refuses";
    if (value.length === 0) return "the query has an unparsable operator value";
    if (value.startsWith('"') && operator !== "after" && operator !== "before") {
      if (!QUERY_PHRASE.test(value)) return "the query has an unparsable phrase";
      continue;
    }
    if (value.includes(":")) return "the query has an unparsable operator value";
    if (operator === "after" || operator === "before") {
      if (!QUERY_DATE.test(value)) return "the query has an unparsable date";
    } else if (!QUERY_WORD.test(value)) {
      return "the query has an unparsable operator value";
    }
  }
  return undefined;
}

function isPositiveInt(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max;
}

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

const DAYS = (year: number): readonly number[] => [
  31,
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28,
  31,
  30,
  31,
  30,
  31,
  31,
  30,
  31,
  30,
  31,
];

/**
 * The milliseconds of `YYYY-MM-DDTHH:MM:SS`, with at most three fraction digits
 * and then `Z` or a numeric offset. Undefined for other text, and for a date,
 * time or offset out of range.
 */
export function parseInstant(value: string): number | undefined {
  const m = INSTANT.exec(value);
  if (m === null) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12) return undefined;
  if (day < 1 || day > (DAYS(year)[month - 1] as number)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  let offset = 0;
  const zone = m[8] as string;
  if (zone !== "Z") {
    const hours = Number(zone.slice(1, 3));
    const minutes = Number(zone.slice(4, 6));
    if (hours > 23 || minutes > 59) return undefined;
    offset = (zone.startsWith("-") ? -1 : 1) * (hours * 60 + minutes) * 60_000;
  }
  const fraction = m[7] ?? "";
  const millis = fraction === "" ? 0 : Number(`${fraction.slice(1)}00`.slice(0, 3));
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millis);
  return date.getTime() - offset;
}

function classifyList(
  name: "messages.list" | "threads.list",
  query: Readonly<Record<string, QueryValue>>,
): Classification {
  if (
    query.labelIds !== undefined &&
    (!Array.isArray(query.labelIds) || query.labelIds.length > 21)
  ) {
    return deny("INVALID_PARAMETER");
  }
  const labelIds = (query.labelIds ?? []) as readonly unknown[];
  for (const label of labelIds) {
    if (typeof label !== "string") return deny("INVALID_PARAMETER");
    if (RESERVED_LABEL_IDS.includes(label.toUpperCase())) return deny("RESERVED_LABEL");
  }
  // A user label narrows the inbox; it never stands alone, and no list goes without one.
  if (!labelIds.includes(INBOX_ALIAS)) return deny("INBOX_REQUIRED");
  if (new Set(labelIds).size !== labelIds.length) return deny("INVALID_PARAMETER");
  if (query.includeSpamTrash !== undefined && query.includeSpamTrash !== false) {
    return deny("INVALID_PARAMETER");
  }
  if (query.q !== undefined) {
    if (typeof query.q !== "string") return deny("INVALID_PARAMETER");
    if (queryProblem(query.q) !== undefined) return deny("QUERY_REFUSED");
  }
  if (query.maxResults !== undefined && !isPositiveInt(query.maxResults, TASK_MAXIMA.items)) {
    return deny("INVALID_PARAMETER");
  }
  if (
    query.cursor !== undefined &&
    (typeof query.cursor !== "string" || !SEGMENT.test(query.cursor))
  ) {
    return deny("INVALID_PARAMETER");
  }
  return {
    ok: true,
    op: {
      class: "read",
      name,
      params: {
        labelIds: [...(labelIds as string[])],
        ...(query.q !== undefined ? { q: query.q as string } : {}),
        ...(query.maxResults !== undefined ? { maxResults: query.maxResults as number } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor as string } : {}),
      },
    },
  };
}

function classifyGet(
  name: "messages.get" | "threads.get",
  handle: string,
  query: Readonly<Record<string, QueryValue>>,
): Classification {
  const format = query.format ?? "metadata";
  if (format !== "metadata" && format !== "full") return deny("INVALID_PARAMETER");
  if (query.metadataHeaders !== undefined) {
    if (query.format !== "metadata") return deny("INVALID_PARAMETER");
    const headers = query.metadataHeaders;
    if (!Array.isArray(headers) || !headers.every((h) => METADATA_HEADERS.includes(h as string))) {
      return deny("INVALID_PARAMETER");
    }
  }
  return { ok: true, op: { class: "read", name, handle, params: { format } } };
}

function classifyEventsList(
  calendar: string,
  query: Readonly<Record<string, QueryValue>>,
): Classification {
  const { timeMin, timeMax } = query;
  if (typeof timeMin !== "string" || typeof timeMax !== "string") return deny("INVALID_PARAMETER");
  const from = parseInstant(timeMin);
  const to = parseInstant(timeMax);
  if (from === undefined || to === undefined) return deny("INVALID_PARAMETER");
  const span = to - from;
  if (!(span > 0) || span > TASK_MAXIMA.windowDays * 86_400_000) return deny("INVALID_PARAMETER");
  if (query.singleEvents !== undefined && query.singleEvents !== true)
    return deny("INVALID_PARAMETER");
  if (query.orderBy !== undefined && query.orderBy !== "startTime")
    return deny("INVALID_PARAMETER");
  if (
    query.maxResults !== undefined &&
    !isPositiveInt(query.maxResults, TASK_MAXIMA.calendarItems)
  ) {
    return deny("INVALID_PARAMETER");
  }
  if (
    query.cursor !== undefined &&
    (typeof query.cursor !== "string" || !SEGMENT.test(query.cursor))
  ) {
    return deny("INVALID_PARAMETER");
  }
  return {
    ok: true,
    op: {
      class: "read",
      name: "events.list",
      calendar,
      params: {
        timeMin,
        timeMax,
        ...(query.maxResults !== undefined ? { maxResults: query.maxResults as number } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor as string } : {}),
      },
    },
  };
}

/** Classify and validate a caller's operation. Pure: no policy, no I/O. */
export function classifyOperation(operation: unknown): Classification {
  if (operation === null || typeof operation !== "object") return deny("UNKNOWN_OPERATION");
  const { method, path, query } = operation as Record<string, unknown>;
  if (method !== "GET") return deny("WRITE_ENDPOINT");
  if (typeof path !== "string") return deny("UNKNOWN_OPERATION");
  if (
    query !== undefined &&
    (query === null || typeof query !== "object" || Array.isArray(query))
  ) {
    return deny("INVALID_PARAMETER");
  }
  const params = (query ?? {}) as Readonly<Record<string, QueryValue>>;
  const parts = path.split("/");
  if (parts[0] !== "" || parts.slice(1).some((p) => !SEGMENT.test(p))) {
    return deny("UNKNOWN_OPERATION");
  }
  const segs = parts.slice(1);
  const at = (i: number) => segs[i] ?? "";
  let name: ReadOperationName | ProbeOperationName | undefined;
  let handle = "";
  let calendar = "";
  const gmail = at(0) === "gmail" && at(1) === "v1" && at(2) === "users" && at(3) === "me";
  const cal = at(0) === "calendar" && at(1) === "v3";
  if (gmail && segs.length === 5 && at(4) === "messages") name = "messages.list";
  else if (gmail && segs.length === 5 && at(4) === "threads") name = "threads.list";
  else if (gmail && segs.length === 6 && at(4) === "messages")
    [name, handle] = ["messages.get", at(5)];
  else if (gmail && segs.length === 6 && at(4) === "threads")
    [name, handle] = ["threads.get", at(5)];
  else if (gmail && segs.length === 5 && at(4) === "profile") name = "users.getProfile";
  else if (gmail && segs.length === 5 && at(4) === "labels") name = "users.labels.list";
  else if (cal && segs.length === 5 && at(2) === "calendars" && at(4) === "events")
    [name, calendar] = ["events.list", at(3)];
  else if (cal && segs.length === 6 && at(2) === "calendars" && at(4) === "events")
    [name, calendar, handle] = ["events.get", at(3), at(5)];
  else if (
    cal &&
    segs.length === 6 &&
    at(2) === "users" &&
    at(3) === "me" &&
    at(4) === "calendarList"
  )
    name = "calendarList.get";
  if (name === undefined) return deny("UNKNOWN_OPERATION");
  if ((PROBE_OPERATIONS as readonly string[]).includes(name)) {
    return { ok: true, op: { class: "probe", name: name as ProbeOperationName } };
  }
  const readName = name as ReadOperationName;
  if ([handle, calendar].some((s) => s !== "" && !SEGMENT.test(s)))
    return deny("UNKNOWN_OPERATION");
  const allowed = ALLOWED_QUERY_KEYS[readName];
  if (Object.keys(params).some((key) => !allowed.includes(key))) return deny("INVALID_PARAMETER");
  switch (readName) {
    case "messages.list":
    case "threads.list":
      return classifyList(readName, params);
    case "messages.get":
    case "threads.get":
      return classifyGet(readName, handle, params);
    case "events.list":
      return classifyEventsList(calendar, params);
    case "events.get":
      return { ok: true, op: { class: "read", name: "events.get", calendar, handle } };
  }
}
