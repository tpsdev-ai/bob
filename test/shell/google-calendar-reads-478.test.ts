// bob#478 stage 3a: the calendar read tools of a private session, their
// validators and the broker behind them, with scripted Google replies.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import {
  admittedDispatch,
  type BrokerDenial,
  closeGoogleGrant,
  type HeldContent,
  heldContent,
  openGoogleGrant,
} from "../../src/shell/google-broker/core.js";
import {
  clearCachedTokens,
  googleBrokerServices,
} from "../../src/shell/google-broker/credentials.js";
import type { BrokerServices } from "../../src/shell/google-broker/dispatch.js";
import { memoryKeychain, Secret } from "../../src/shell/google-broker/keychain.js";
import { parseInstant } from "../../src/shell/google-broker/operations.js";
import {
  googlePolicyDir,
  googlePolicyPath,
  writeGooglePolicy,
} from "../../src/shell/google-broker/policy.js";
import {
  calendarTable,
  openPrivateReads,
  type PrivateReads,
} from "../../src/shell/google-broker/private-reads.js";
import { PRIVATE_SESSION_TOOLS } from "../../src/shell/private-composition.js";
import { TOOL_EFFECTS } from "../../src/shell/tool-allowlist.js";
import {
  AGENT,
  admissionDouble,
  basePolicy,
  dmOrigin,
  eventsListOp,
  type FakeReply,
  fakeEgress,
  fakeGoogle,
  getOp,
  gmailMessage,
  HUMAN,
  listOp,
  memoryReceipts,
  OWN_CALENDAR,
  type SeenRequest,
  SHARED_CALENDAR,
  TOKEN_URL,
  writeOAuthClient,
} from "./google-fake-478.js";

let hostRoot: string;
const sessions: PrivateReads[] = [];

beforeEach(() => {
  hostRoot = mkdtempSync(join(tmpdir(), "bob-478-calendar-"));
});

afterEach(() => {
  for (const reads of sessions.splice(0)) reads.close();
  clearCachedTokens(AGENT);
  rmSync(hostRoot, { recursive: true, force: true });
});

// A fixed clock: no case compares the fixture's expiry with the real one.
const NOON = new Date("2026-11-01T12:00:00Z");
const now = () => NOON;

const WEEK = { start: "2026-11-01T00:00:00Z", end: "2026-11-08T00:00:00Z" };

/** An event with provider metadata and a place the base grant does not hold. */
const event = (id: string, summary: string) => ({
  id,
  etag: `etag-${id}`,
  iCalUID: `uid-${id}`,
  htmlLink: `https://calendar.example.com/${id}`,
  source: { title: `source-${id}` },
  summary,
  start: { dateTime: "2026-11-02T09:00:00Z" },
  end: { dateTime: "2026-11-02T10:00:00Z" },
  location: "Room 1",
});

/** That event's row under the base grant. */
const published = (handle: string | undefined, calendar: string, summary: string) => ({
  handle: handle as string,
  calendar,
  fields: {
    summary,
    start: '{"dateTime":"2026-11-02T09:00:00Z"}',
    end: '{"dateTime":"2026-11-02T10:00:00Z"}',
  },
});

/** The base policy with its two calendars the other way round, at the same revision. */
const reordered = () => basePolicy({ calendars: [...basePolicy().calendars].reverse() });

const path = (req: SeenRequest) => decodeURIComponent(req.url.pathname);

/** The default replies. Any other path throws inside the transport. */
function route(req: SeenRequest): FakeReply {
  const p = path(req);
  if (p.endsWith("/events")) {
    return p.includes("team-share")
      ? { json: { items: [event("e2", "team sync")] } }
      : { json: { items: [event("e1", "dentist")], nextPageToken: "page-2" } };
  }
  if (p.endsWith("/events/e1")) return { json: event("e1", "dentist") };
  throw new Error(`bob test: the fake Google has no reply for ${p}`);
}

interface OpenOptions {
  reply?: (req: SeenRequest) => FakeReply | Promise<FakeReply>;
  policy?: Parameters<typeof basePolicy>[0];
  names?: Record<string, string>;
  receipts?: ReturnType<typeof memoryReceipts>;
  double?: ReturnType<typeof admissionDouble>;
  /** A caller-made root, already holding the policy; the default writes one. */
  root?: string;
  write?: boolean;
  held?: Map<string, HeldContent>;
  /** Services to use instead of the scripted ones. */
  services?: BrokerServices;
}

async function open(opts: OpenOptions = {}) {
  const root = opts.root ?? mkdtempSync(join(hostRoot, "s-"));
  if (opts.write !== false) writeGooglePolicy(root, basePolicy(opts.policy));
  const google = fakeGoogle(opts.reply ?? ((req) => route(req)));
  const receipts = opts.receipts ?? memoryReceipts();
  const double = opts.double ?? admissionDouble(dmOrigin());
  const clock = { at: NOON };
  const options = {
    hostRoot: root,
    agent: AGENT,
    admission: double.admission,
    token: double.live.token,
    services: opts.services ?? google.services,
    receipts: receipts.store,
    calendarNames: opts.names ?? { team: SHARED_CALENDAR },
    now: () => clock.at,
    ...(opts.held !== undefined ? { held: opts.held } : {}),
  };
  const reads = await openPrivateReads(options);
  sessions.push(reads);
  return { reads, google, receipts, double, root, clock, options };
}

/** The requests sent, in order, as method and path. */
const gets = (google: ReturnType<typeof fakeGoogle>) =>
  google.seen.map((r) => `${r.method} ${path(r)}`);
const OWN_LIST = `GET /calendar/v3/calendars/${OWN_CALENDAR}/events`;
const SHARED_LIST = `GET /calendar/v3/calendars/${SHARED_CALENDAR}/events`;

const UNAVAILABLE = { status: "refused", code: "PRIVATE_READ_UNAVAILABLE" } as const;
const INVALID = { status: "refused", code: "INVALID_ARGUMENT" } as const;
const LIMIT = { status: "refused", code: "LIMIT_REACHED" } as const;

/** The refusal receipts written, in order, as operation and status. */
const refusals = (receipts: ReturnType<typeof memoryReceipts>) =>
  receipts.written
    .filter((r) => r.kind === "refusal")
    .map((r) => `${r.operation} ${r.status ?? ""}`);

/** The refusal code of an outcome, or a marker saying it was not one. */
const codeOf = (outcome: { status: string; code?: string }) =>
  outcome.status === "refused" ? outcome.code : "ok";

describe("bob#478 stage 3a — the calendar read tools", () => {
  it("calendar-reads: each tool's method, origin, decoded path, ordered query and redirect, and its complete result", async () => {
    const { reads, google } = await open({
      policy: { operations: ["events.list", "events.get"] },
    });
    expect(reads.tools.map((t) => t.name)).toEqual(["calendar_events", "calendar_event"]);

    const week = await reads.execute("calendar_events", WEEK);
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    const [own, shared] = week.items.map((i) => i.handle);
    for (const handle of [own, shared]) expect(handle).toMatch(/^h[A-Za-z0-9_-]{22}$/);
    expect(week).toEqual({
      status: "ok",
      items: [published(own, "assistant", "dentist"), published(shared, "team", "team sync")],
      more: true,
    });
    const one = await reads.execute("calendar_event", { handle: own });
    expect(one).toEqual({ status: "ok", items: [published(own, "assistant", "dentist")] });

    const window = [
      ["timeMin", WEEK.start],
      ["timeMax", WEEK.end],
      ["singleEvents", "true"],
      ["orderBy", "startTime"],
    ];
    const origin = "https://www.googleapis.com";
    expect(
      google.seen.map((r) => ({
        method: r.method,
        url: `${r.url.origin}${path(r)}`,
        query: [...r.url.searchParams],
        redirect: r.redirect,
      })),
    ).toEqual([
      {
        method: "GET",
        url: `${origin}/calendar/v3/calendars/${OWN_CALENDAR}/events`,
        query: [...window, ["maxResults", "100"]],
        redirect: "error",
      },
      {
        method: "GET",
        url: `${origin}/calendar/v3/calendars/${SHARED_CALENDAR}/events`,
        query: [...window, ["maxResults", "199"]],
        redirect: "error",
      },
      {
        method: "GET",
        url: `${origin}/calendar/v3/calendars/${OWN_CALENDAR}/events/e1`,
        query: [],
        redirect: "error",
      },
    ]);

    // This list-only grant offers `calendar_events`; the other name is an
    // argument refusal, not a lost turn.
    const described = { ...event("e1", "dentist"), description: "bring the card" };
    const narrow = await open({
      policy: { operations: ["events.list"], fields: ["summary", "start", "end", "description"] },
      reply: () => ({ json: { items: [described] } }),
    });
    expect(narrow.reads.tools.map((t) => t.name)).toEqual(["calendar_events"]);
    // No tool of this turn reads the description, so the row does not name it.
    const bare = await narrow.reads.execute("calendar_events", { ...WEEK, calendar: "assistant" });
    expect(bare).toMatchObject({ status: "ok", items: [{ fields: { summary: "dentist" } }] });
    expect(JSON.stringify(bare)).not.toContain("described");
    // The grant has the tool but no descriptions: the row does not say that there is one.
    const silent = await open({
      policy: { fields: ["summary", "start", "end"] },
      reply: () => ({ json: { items: [described] } }),
    });
    expect(silent.reads.tools.map((t) => t.name)).toContain("calendar_event");
    const untold = await silent.reads.execute("calendar_events", {
      ...WEEK,
      calendar: "assistant",
    });
    expect(untold).toMatchObject({ status: "ok", items: [{ fields: { summary: "dentist" } }] });
    expect(JSON.stringify(untold)).not.toContain("described");
    const before = narrow.google.seen.length;
    expect(codeOf(await narrow.reads.execute("calendar_event", { handle: "h1" }))).toBe(
      "INVALID_ARGUMENT",
    );
    expect(narrow.google.seen.length).toBe(before);

    // A start too short to be an instant is refused before any request.
    const sent = google.seen.length;
    expect(
      codeOf(await reads.execute("calendar_events", { start: "2026-11-01", end: WEEK.end })),
    ).toBe("INVALID_ARGUMENT");
    expect(google.seen.length).toBe(sent);
  });

  it("named-calendars: a name follows the policy entry, not the order of the grant", async () => {
    const reordered: Parameters<typeof basePolicy>[0] = {
      calendars: [
        { id: SHARED_CALENDAR, role: "share", accessRole: "reader", deleted: false },
        { id: OWN_CALENDAR, role: "own", accessRole: "owner", deleted: false },
      ],
    };
    const table = calendarTable(basePolicy(reordered), { personal: SHARED_CALENDAR });
    expect(table.byName.get("personal")).toBe("calendar1");
    expect(table.byName.get("assistant")).toBe("calendar2");
    expect(() => calendarTable(basePolicy(reordered), {})).toThrow(
      "every shared calendar needs a name",
    );
    expect(() => calendarTable(basePolicy(reordered), { personal: HUMAN })).toThrow(
      "is not one this grant holds",
    );
    expect(() => calendarTable(basePolicy(reordered), { Personal: SHARED_CALENDAR })).toThrow(
      "starts with a lowercase letter",
    );

    const { reads, google } = await open({
      policy: reordered,
      names: { personal: SHARED_CALENDAR },
    });
    const week = await reads.execute("calendar_events", WEEK);
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    expect(week.items.map((i) => i.calendar)).toEqual(["personal", "assistant"]);
    expect(gets(google)).toEqual([SHARED_LIST, OWN_LIST]);
    expect(codeOf(await reads.execute("calendar_events", { ...WEEK, calendar: "family" }))).toBe(
      "INVALID_ARGUMENT",
    );
  });

  it("partial-calendar: a calendar that answers 500 is named, and the other calendar's row stays", async () => {
    const { reads, google } = await open({
      reply: (req) => (path(req).includes("team-share") ? { status: 500 } : route(req)),
    });
    const week = await reads.execute("calendar_events", WEEK);
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    expect(week.missing).toEqual(["team"]);
    expect(week.items.map((i) => i.calendar)).toEqual(["assistant"]);
    expect(google.seen).toHaveLength(3);
  });

  it("partial-event: a calendar with events that have no content is named once, and the other rows stay", async () => {
    // A content store that keeps nothing for two of the own calendar's three events.
    class Withholding extends Map<string, HeldContent> {
      override set(handle: string, content: HeldContent): this {
        const withheld = content.kind === "event" && content.fields.summary === "withheld";
        return withheld ? this : super.set(handle, content);
      }
    }
    const { reads } = await open({
      held: new Withholding(),
      reply: (req) =>
        path(req).includes("agent-a")
          ? {
              json: {
                items: [event("w1", "withheld"), event("e1", "dentist"), event("w2", "withheld")],
              },
            }
          : route(req),
    });
    const week = await reads.execute("calendar_events", WEEK);
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    const [own, shared] = week.items.map((i) => i.handle);
    expect(week).toEqual({
      status: "ok",
      items: [published(own, "assistant", "dentist"), published(shared, "team", "team sync")],
      missing: ["assistant"],
    });
  });
});

describe("bob#478 stage 3a — how much one turn may read", () => {
  const daily = { requests: 1000, items: 10_000, decodedBytes: 64 * 1024 * 1024 };
  const list = async (reads: PrivateReads) => {
    const outcome = await reads.execute("calendar_events", WEEK);
    if (outcome.status !== "ok") return outcome;
    const { items, missing, limited } = outcome;
    return { rows: items.length, missing, limited };
  };

  it("calendar-limits: with mail limited to three pages and five items, six two-calendar calls send twelve lists", async () => {
    const { reads, google } = await open({
      policy: { limits: { task: { pages: 3, items: 5 }, daily } },
    });
    for (let n = 0; n < 6; n += 1) expect(await list(reads)).toEqual({ rows: 2 });
    expect(google.seen.length).toBe(12);
    expect(await list(reads)).toEqual({ status: "refused", code: "LIMIT_REACHED" });
    expect(reads.failed()).toBe(false);
  });

  it("calendar-narrowed: once a narrowed turn limit or the daily request limit is reached, the next calendar is left out", async () => {
    for (const limits of [
      { task: { calendarPages: 3 }, daily },
      { task: { calendarItems: 3 }, daily },
      { task: {}, daily: { ...daily, requests: 3 } },
    ]) {
      const { reads, google } = await open({ policy: { limits } });
      expect(await list(reads)).toEqual({ rows: 2 });
      expect(await list(reads)).toEqual({ rows: 1, limited: ["team"] });
      expect(await list(reads)).toEqual(LIMIT);
      expect(await reads.execute("calendar_events", { ...WEEK, calendar: "team" })).toEqual(LIMIT);
      expect(google.seen.length).toBe(3);
      expect(reads.failed()).toBe(false);
    }
  });

  it("fair-share: each list asks for the events left divided by the calendars still to read, rounded down", async () => {
    const full = Array.from({ length: 300 }, (_, n) => event(`f${n}`, "meeting"));
    const { reads, google } = await open({
      reply: (req) => {
        if (!path(req).includes("agent-a")) return route(req);
        const max = Number(req.url.searchParams.get("maxResults"));
        return { json: { items: full.slice(0, max), nextPageToken: "page-2" } };
      },
    });
    const max = () => google.seen.map((req) => req.url.searchParams.get("maxResults"));
    expect(await list(reads)).toEqual({ rows: 101 });
    expect(max()).toEqual(["100", "100"]);
    // 99 events are left: the first list asks for 49, and 50 are left for the second.
    expect(await list(reads)).toEqual({ rows: 50 });
    expect(max()).toEqual(["100", "100", "49", "50"]);
  });

  it("detail-share: a detail read counts as one event in the next list's shares", async () => {
    const { reads, google } = await open();
    const listed = await reads.execute("calendar_events", WEEK);
    if (listed.status !== "ok") throw new Error(`calendar_events refused ${listed.code}`);
    await reads.execute("calendar_event", { handle: listed.items[0]?.handle });
    await reads.execute("calendar_events", WEEK);
    expect(google.seen.map((req) => req.url.searchParams.get("maxResults"))).toEqual([
      "100",
      "199",
      null,
      "98",
      "196",
    ]);
  });

  it("decoded-bytes: a calendar that no longer fits is left out by the limit; one with an oversized event is unreadable", async () => {
    const reply = (req: SeenRequest): FakeReply => {
      if (path(req).endsWith("/events/e1")) return { json: event("e1", "four") };
      return {
        json: {
          items: [path(req).includes("agent-a") ? event("e1", "four") : event("e2", "seven77")],
        },
      };
    };
    const fields = ["summary"];
    // All of the limit spent by the first calendar, then two bytes left.
    for (const decodedBytes of [4, 6]) {
      const { reads } = await open({
        reply,
        policy: { fields, limits: { task: { decodedBytes }, daily } },
      });
      const first = await reads.execute("calendar_events", WEEK);
      if (first.status !== "ok") throw new Error(`calendar_events refused ${first.code}`);
      const handle = first.items[0]?.handle as string;
      expect(first).toEqual({
        status: "ok",
        items: [{ handle, calendar: "assistant", fields: { summary: "four" } }],
        limited: ["team"],
      });
      expect(await list(reads)).toEqual(LIMIT);
      expect(await reads.execute("calendar_event", { handle })).toEqual(LIMIT);
      expect(reads.failed()).toBe(false);
    }
    const { reads } = await open({
      reply,
      policy: { fields, limits: { task: { itemBytes: 6 }, daily } },
    });
    expect(await list(reads)).toEqual({ rows: 1, missing: ["team"] });
  });

  it.each([
    ["item", { items: 1 }],
    ["byte", { decodedBytes: 7 }],
  ] as const)(
    "daily-usage: a daily %s limit the first calendar uses up leaves out the second calendar's event",
    async (_name, over) => {
      const held = new Map<string, HeldContent>();
      const receipts = memoryReceipts();
      const { reads, google } = await open({
        held,
        receipts,
        // Each summary has seven bytes.
        policy: { fields: ["summary"], limits: { task: {}, daily: { ...daily, ...over } } },
        reply: (req) => ({
          json: {
            items: [
              path(req).includes("agent-a") ? event("e1", "dentist") : event("e2", "standup"),
            ],
          },
        }),
      });
      const first = await reads.execute("calendar_events", WEEK);
      if (first.status !== "ok") throw new Error(`calendar_events refused ${first.code}`);
      const handle = first.items[0]?.handle as string;
      expect(first).toEqual({
        status: "ok",
        items: [{ handle, calendar: "assistant", fields: { summary: "dentist" } }],
        limited: ["team"],
      });
      expect(gets(google)).toEqual([OWN_LIST, SHARED_LIST]);
      expect(refusals(receipts)).toEqual(["events.list DAILY_LIMIT"]);
      expect(await list(reads)).toEqual(LIMIT);
      expect([...held.keys()]).toEqual([handle]);
      expect(receipts.written.filter((r) => r.kind === "result").map((r) => r.handles)).toEqual([
        [handle],
      ]);
      expect(reads.failed()).toBe(false);
    },
  );

  it("field-bytes: the UTF-8 bytes of an event's granted fields add up, and so do those of a list's events", async () => {
    const own = { ...WEEK, calendar: "assistant" };
    // Two events of four bytes each: two in the summary and two in the location.
    const small = (id: string) => ({ ...event(id, "é"), location: "12" });
    const openWith = async (task: Record<string, number>) => {
      const { reads } = await open({
        policy: { fields: ["summary", "location"], limits: { task, daily } },
        reply: (req) => ({
          json: path(req).endsWith("/events") ? { items: [small("e1"), small("e2")] } : small("e1"),
        }),
      });
      return { reads, week: await reads.execute("calendar_events", own) };
    };

    expect((await openWith({ itemBytes: 3 })).week).toEqual({
      status: "ok",
      items: [],
      missing: ["assistant"],
    });

    const { reads, week } = await openWith({ decodedBytes: 8 });
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    const row = { calendar: "assistant", fields: { summary: "é", location: "12" } };
    expect(week).toMatchObject({ status: "ok", items: [row, row] });
    expect(week.items).toHaveLength(2);
    expect(await reads.execute("calendar_event", { handle: week.items[0]?.handle })).toEqual(LIMIT);
    expect(reads.failed()).toBe(false);
  });

  it("long-description: a list returns the row of an event with a 40 KiB description", async () => {
    const long = { ...event("e1", "dentist"), description: "x".repeat(40 * 1024) };
    const { reads } = await open({
      policy: { fields: ["summary", "start", "end", "description"] },
      reply: (req) => (path(req).includes("agent-a") ? { json: { items: [long] } } : route(req)),
    });
    expect(await list(reads)).toEqual({ rows: 2 });
  });
});

describe("bob#478 stage 3a — mail and calendar reads on one grant and token", () => {
  const daily = { requests: 1000, items: 10_000, decodedBytes: 64 * 1024 * 1024 };
  type Read = "messages.list" | "messages.get" | "events.list" | "events.get";
  interface SharedRow {
    readonly name: string;
    readonly task: Record<string, number>;
    readonly reads: readonly (readonly [Read, string])[];
    /** The turn limits written during the last read's result receipt. */
    readonly narrowed?: Record<string, number>;
  }
  const SPENT = "BUDGET_EXHAUSTED";
  // The message body has 4,098 bytes and the event's summary 7. With less than
  // 4,096 bytes left no message is decoded.
  const ROWS: readonly SharedRow[] = [
    {
      name: "requests are shared, mail first",
      task: { requests: 2 },
      reads: [
        ["messages.list", "ok"],
        ["events.list", "ok"],
        ["events.list", SPENT],
        ["messages.list", SPENT],
      ],
    },
    {
      name: "requests are shared, calendar first",
      task: { requests: 2 },
      reads: [
        ["events.list", "ok"],
        ["messages.list", "ok"],
        ["messages.list", SPENT],
        ["events.list", SPENT],
      ],
    },
    {
      name: "decoded bytes are shared, mail first",
      task: { decodedBytes: 4_100 },
      reads: [
        ["messages.list", "ok"],
        ["messages.get", "ok"],
        ["events.list", SPENT],
      ],
    },
    {
      name: "decoded bytes are shared, calendar first",
      task: { decodedBytes: 4_100 },
      reads: [
        ["events.list", "ok"],
        ["messages.list", "ok"],
        ["messages.get", SPENT],
      ],
    },
    {
      name: "pages and items are not shared",
      task: { pages: 1, items: 1, calendarPages: 2, calendarItems: 2 },
      reads: [
        ["messages.list", "ok"],
        ["events.list", "ok"],
        ["events.list", "ok"],
        ["messages.list", SPENT],
        ["events.list", SPENT],
      ],
    },
    {
      name: "a detail read counts as a calendar item",
      task: { items: 1, calendarItems: 2 },
      reads: [
        ["events.list", "ok"],
        ["events.get", "ok"],
        ["events.list", SPENT],
        ["messages.list", "ok"],
      ],
    },
    {
      name: "a calendar item over the size limit is refused and not counted",
      task: { itemBytes: 6, calendarItems: 1 },
      reads: [
        ["events.list", "DECODE_REFUSED"],
        ["events.list", "DECODE_REFUSED"],
      ],
    },
    {
      name: "the size limit narrowed during a result receipt",
      task: {},
      reads: [["events.list", "DECODE_REFUSED"]],
      narrowed: { itemBytes: 6 },
    },
    {
      name: "calendar items narrowed during a result receipt",
      task: {},
      reads: [
        ["events.list", "ok"],
        ["events.list", SPENT],
      ],
      narrowed: { calendarItems: 1 },
    },
    {
      name: "calendar pages narrowed during a result receipt",
      task: {},
      reads: [
        ["events.list", "ok"],
        ["events.list", SPENT],
      ],
      narrowed: { calendarPages: 1 },
    },
  ];

  it.each(ROWS.map((row) => [row.name, row] as const))("shared-limits: %s", async (_name, row) => {
    const root = mkdtempSync(join(hostRoot, "m-"));
    const write = (task: Record<string, number>) =>
      writeGooglePolicy(root, basePolicy({ fields: ["body", "summary"], limits: { task, daily } }));
    write(row.task);
    let last = false;
    const receipts = memoryReceipts(undefined, (r) => {
      if (last && r.kind === "result" && row.narrowed !== undefined) write(row.narrowed);
    });
    const google = fakeGoogle((req) => {
      if (path(req).endsWith("/messages")) return { json: { messages: [{ id: "m1" }] } };
      if (path(req).endsWith("/messages/m1"))
        return { json: gmailMessage("m1", ["INBOX"], { body: "x".repeat(4_098) }) };
      return route(req);
    });
    const { admission } = admissionDouble(dmOrigin());
    const grant = openGoogleGrant({
      hostRoot: root,
      agent: AGENT,
      services: google.services,
      receipts: receipts.store,
      now,
    });
    const handles = new Map<string, string>();
    const operation = (read: Read) => {
      switch (read) {
        case "messages.list":
          return listOp({ labelIds: ["INBOX"], maxResults: 1 });
        case "messages.get":
          return getOp(handles.get("messages.list") as string);
        case "events.list":
          return eventsListOp("calendar1");
        case "events.get":
          return {
            method: "GET",
            path: `/calendar/v3/calendars/calendar1/events/${handles.get("events.list")}`,
          };
      }
    };
    const seen: [Read, string][] = [];
    try {
      for (const [index, [read]] of row.reads.entries()) {
        last = index === row.reads.length - 1;
        const result = await admittedDispatch(admission, grant, operation(read));
        if (result.status === "ok") handles.set(read, result.handles[0] as string);
        seen.push([read, result.status === "ok" ? "ok" : result.code]);
      }
    } finally {
      closeGoogleGrant(grant);
    }
    expect(seen).toEqual(row.reads.map(([read, expected]) => [read, expected]));
  });
});

describe("bob#478 stage 3a — refusals, recovery and private errors", () => {
  it("one-admission: a wrong origin, an ended admission or an earlier turn's handle is refused before any request", async () => {
    const google = fakeGoogle((req) => route(req));
    const receipts = memoryReceipts();
    const names = { team: SHARED_CALENDAR };
    const openWith = async (double: ReturnType<typeof admissionDouble>) => {
      const root = mkdtempSync(join(hostRoot, "o-"));
      writeGooglePolicy(root, basePolicy());
      const reads = await openPrivateReads({
        hostRoot: root,
        agent: AGENT,
        admission: double.admission,
        token: double.live.token,
        services: google.services,
        receipts: receipts.store,
        calendarNames: names,
        now,
      });
      sessions.push(reads);
      return reads;
    };

    const stranger = await openWith(admissionDouble(dmOrigin({ principalId: "999" })));
    expect(codeOf(await stranger.execute("calendar_events", WEEK))).toBe(
      "PRIVATE_READ_UNAVAILABLE",
    );
    const away = await openWith(admissionDouble({ kind: "voice" } as never));
    expect(codeOf(await away.execute("calendar_events", WEEK))).toBe("PRIVATE_READ_UNAVAILABLE");
    expect(google.seen).toHaveLength(0);

    const good = admissionDouble(dmOrigin());
    const reads = await openWith(good);
    const week = await reads.execute("calendar_events", WEEK);
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    const handle = week.items[0]?.handle as string;
    expect(handle.startsWith("h")).toBe(true);

    const sent = google.seen.length;
    good.live.token = undefined;
    expect(codeOf(await reads.execute("calendar_event", { handle }))).toBe(
      "PRIVATE_READ_UNAVAILABLE",
    );
    expect(google.seen.length).toBe(sent);
    expect(reads.failed()).toBe(true);

    // A new turn refuses the earlier turn's handle as an argument, before any request.
    const later = await openWith(admissionDouble(dmOrigin()));
    expect(codeOf(await later.execute("calendar_event", { handle }))).toBe("INVALID_ARGUMENT");
    expect(google.seen.length).toBe(sent);

    reads.close();
    expect(codeOf(await reads.execute("calendar_events", WEEK))).toBe("PRIVATE_READ_UNAVAILABLE");
  });

  it("recoverable: ordinary slips leave the turn alive, and a revoked grant ends it", async () => {
    const { reads, google } = await open();

    // An unknown handle is an argument, before any request.
    expect(codeOf(await reads.execute("calendar_event", { handle: "hMISTYPED" }))).toBe(
      "INVALID_ARGUMENT",
    );
    expect(reads.failed()).toBe(false);
    // A window past the maximum is an argument too.
    expect(
      codeOf(
        await reads.execute("calendar_events", {
          start: "2026-01-01T00:00:00Z",
          end: "2026-03-15T00:00:00Z",
        }),
      ),
    ).toBe("INVALID_ARGUMENT");
    expect(reads.failed()).toBe(false);
    // A read after those slips still works.
    const week = await reads.execute("calendar_events", WEEK);
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    expect(week.items).toHaveLength(2);
    expect(google.seen.length).toBe(2);

    // A used-up budget is its own code, and the turn survives it.
    const tight = await open({
      policy: {
        limits: {
          task: { requests: 2 },
          daily: { requests: 1000, items: 10_000, decodedBytes: 64 * 1024 * 1024 },
        },
      },
    });
    const spent = await tight.reads.execute("calendar_events", WEEK);
    if (spent.status !== "ok") throw new Error(`calendar_events refused ${spent.code}`);
    expect(spent.items).toHaveLength(2);
    expect(
      codeOf(
        await tight.reads.execute("calendar_event", {
          handle: spent.items[0]?.handle as string,
        }),
      ),
    ).toBe("LIMIT_REACHED");
    expect(tight.reads.failed()).toBe(false);
    // A list that the budget stops before it read anything says so; no calendar is called unreadable.
    expect(codeOf(await tight.reads.execute("calendar_events", WEEK))).toBe("LIMIT_REACHED");
    expect(tight.reads.failed()).toBe(false);

    // A revoked grant ends the turn.
    const rev = await open();
    const first = await rev.reads.execute("calendar_events", WEEK);
    if (first.status !== "ok") throw new Error(`calendar_events refused ${first.code}`);
    writeGooglePolicy(rev.root, basePolicy({ status: "revoked" }));
    expect(codeOf(await rev.reads.execute("calendar_events", WEEK))).toBe(
      "PRIVATE_READ_UNAVAILABLE",
    );
    expect(rev.reads.failed()).toBe(true);
  });

  it("private-errors: captured console and stderr lines, refusals and receipts hold none of the invalid-input, title or provider-error markers", async () => {
    const title = "TITLE-MARKER-7d1";
    const argument = "ARGUMENT-MARKER-2f8";
    const thrown = "PROVIDER-MARKER-9c3";
    const captured: string[] = [];
    const saved = {
      log: console.log,
      warn: console.warn,
      error: console.error,
      write: process.stderr.write,
    };
    const record = (...args: Parameters<typeof console.log>) => {
      captured.push(format(...args));
    };
    console.log = record;
    console.warn = record;
    console.error = record;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      // The canaries first: the capture is live, and a logged object shows its text.
      console.log({ handle: "CAPTURE-CANARY-1" });
      process.stderr.write(Buffer.from("CAPTURE-CANARY-2"));
      for (const canary of ["CAPTURE-CANARY-1", "CAPTURE-CANARY-2"])
        expect(captured.join("\n")).toContain(canary);

      const receipts = memoryReceipts();
      const { reads } = await open({
        receipts,
        reply: (req) =>
          path(req).endsWith("/events/e9")
            ? { json: event("e9", title) }
            : { json: { items: [event("e9", title)] } },
      });
      const week = await reads.execute("calendar_events", { ...WEEK, calendar: "assistant" });
      if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
      expect(week.items[0]?.fields.summary).toBe(title);
      const one = await reads.execute("calendar_event", {
        handle: week.items[0]?.handle as string,
      });
      if (one.status !== "ok") throw new Error(`calendar_event refused ${one.code}`);
      expect(one.items[0]?.fields.summary).toBe(title);
      expect(JSON.stringify(receipts.written)).not.toContain(title);

      expect(await reads.execute("calendar_event", { handle: argument })).toEqual(INVALID);
      expect(await reads.execute("calendar_events", { ...WEEK, calendar: argument })).toEqual(
        INVALID,
      );
      expect(JSON.stringify(receipts.written)).not.toContain(argument);

      const failing = memoryReceipts();
      const broken = await open({
        receipts: failing,
        reply: () => {
          throw new Error(thrown);
        },
      });
      const refused = await broken.reads.execute("calendar_events", {
        ...WEEK,
        calendar: "assistant",
      });
      if (refused.status !== "ok") throw new Error(`calendar_events refused ${refused.code}`);
      expect(refused.missing).toEqual(["assistant"]);
      expect(JSON.stringify(refused)).not.toContain(thrown);
      expect(JSON.stringify(failing.written)).not.toContain(thrown);
      expect(
        failing.written
          .filter((r) => r.kind === "refusal")
          .map((r) => `${r.operation} ${r.status ?? ""}`),
      ).toEqual(["events.list UPSTREAM_FAILED"]);

      for (const marker of [title, argument, thrown]) {
        expect({ marker, seen: captured.join("\n").includes(marker) }).toEqual({
          marker,
          seen: false,
        });
      }
    } finally {
      console.log = saved.log;
      console.warn = saved.warn;
      console.error = saved.error;
      process.stderr.write = saved.write;
    }
  });
});

describe("bob#478 stage 3a — one authority for the whole turn", () => {
  it("same-origin-token: another live token sends nothing, whether or not the caller's options follow it", async () => {
    for (const follow of [false, true]) {
      const { reads, google, double, options } = await open();
      const week = await reads.execute("calendar_events", WEEK);
      if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
      const handle = week.items[0]?.handle as string;
      const next = {};
      double.live.token = next;
      if (follow) options.token = next;
      expect(await reads.execute("calendar_events", WEEK)).toEqual(UNAVAILABLE);
      expect(await reads.execute("calendar_event", { handle })).toEqual(UNAVAILABLE);
      expect(gets(google)).toEqual([OWN_LIST, SHARED_LIST]);
      expect(reads.failed()).toBe(true);
    }
  });

  interface GoneCase {
    readonly name: string;
    readonly policy?: OpenOptions["policy"];
    readonly arm: (ctx: Awaited<ReturnType<typeof open>>) => void;
    /** Requests the arm itself allows before the refusal. */
    readonly requests: number;
    /** Puts the condition back, when the case names a restorable one. */
    readonly restore?: (ctx: Awaited<ReturnType<typeof open>>) => void;
  }

  const GONE: readonly GoneCase[] = [
    {
      name: "the policy file is gone",
      arm: ({ root }) => rmSync(googlePolicyPath(root, AGENT)),
      requests: 0,
    },
    {
      name: "the admission ended",
      arm: ({ double }) => {
        double.live.token = undefined;
      },
      requests: 0,
    },
    {
      name: "the policy is not JSON",
      arm: ({ root }) => writeFileSync(googlePolicyPath(root, AGENT), "{not json"),
      requests: 0,
    },
    {
      name: "another principal",
      arm: ({ double }) => {
        double.live.origin = dmOrigin({ principalId: "999" });
      },
      requests: 0,
    },
    {
      name: "another channel",
      arm: ({ double }) => {
        double.live.origin = dmOrigin({ channelId: "333333333333333333" });
      },
      requests: 0,
    },
    {
      name: "an origin that is not a DM",
      arm: ({ double }) => {
        double.live.origin = { kind: "voice" } as never;
      },
      requests: 0,
    },
    {
      name: "the grant's revision moved",
      arm: ({ root }) => writeGooglePolicy(root, basePolicy({ revision: 2 })),
      restore: ({ root }) => writeGooglePolicy(root, basePolicy()),
      requests: 0,
    },
    {
      name: "the grant was revoked",
      arm: ({ root }) => writeGooglePolicy(root, basePolicy({ status: "revoked" })),
      requests: 0,
    },
    {
      name: "the grant expired",
      arm: ({ root }) => writeGooglePolicy(root, basePolicy({ expiresAt: "2020-01-01T00:00:00Z" })),
      requests: 0,
    },
    {
      name: "the expiry passed, the policy unchanged",
      policy: { expiresAt: "2026-11-01T13:00:00Z" },
      arm: ({ clock }) => {
        clock.at = new Date("2026-11-01T13:00:00Z");
      },
      requests: 0,
    },
    {
      name: "an origin that is not a DM, on a grant without calendars",
      policy: { calendars: [] },
      arm: ({ double }) => {
        double.live.origin = { kind: "voice" } as never;
      },
      requests: 0,
    },
    {
      name: "the receipt store is down",
      arm: ({ receipts }) => {
        receipts.state.down = true;
      },
      requests: 0,
    },
    {
      name: "a result receipt could not be written",
      arm: ({ receipts }) => {
        receipts.state.failKinds.add("result");
      },
      requests: 1,
    },
  ];

  it.each(GONE.map((row) => [row.name, row] as const))(
    "authority-gone: %s ends the turn",
    async (_name, row) => {
      const ctx = await open({
        policy: row.policy,
        names: row.policy?.calendars === undefined ? undefined : {},
      });
      row.arm(ctx);
      expect({
        code: codeOf(await ctx.reads.execute("calendar_events", WEEK)),
        failed: ctx.reads.failed(),
        requests: ctx.google.seen.length,
      }).toEqual({
        code: "PRIVATE_READ_UNAVAILABLE",
        failed: true,
        requests: row.requests,
      });
      const sent = ctx.google.seen.length;
      row.restore?.(ctx);
      expect(codeOf(await ctx.reads.execute("calendar_events", WEEK))).toBe(
        "PRIVATE_READ_UNAVAILABLE",
      );
      expect(ctx.google.seen.length).toBe(sent);
    },
  );
});

describe("bob#478 stage 3a — the policy the reader opened with", () => {
  const narrowed = () => basePolicy({ fields: ["summary"] });

  it("policy-changed: a policy that moves at the same revision ends the turn before any request", async () => {
    for (const change of [reordered, narrowed]) {
      const { reads, google, root } = await open();
      writeGooglePolicy(root, change());
      const outcome = await reads.execute("calendar_events", WEEK);
      expect(codeOf(outcome)).toBe("PRIVATE_READ_UNAVAILABLE");
      expect(outcome).not.toHaveProperty("items");
      expect(google.seen).toHaveLength(0);
      expect(reads.failed()).toBe(true);
    }
  });

  it("policy-changed-mid-list: a policy that changes during the first calendar's transport returns no row", async () => {
    for (const change of [reordered, narrowed]) {
      const root = mkdtempSync(join(hostRoot, "p-"));
      writeGooglePolicy(root, basePolicy());
      const { reads, google } = await open({
        root,
        write: false,
        reply: (req) => {
          writeGooglePolicy(root, change());
          return route(req);
        },
      });
      const outcome = await reads.execute("calendar_events", WEEK);
      expect(codeOf(outcome)).toBe("PRIVATE_READ_UNAVAILABLE");
      expect(outcome).not.toHaveProperty("items");
      expect(gets(google)).toEqual([OWN_LIST]);
      expect(reads.failed()).toBe(true);
    }
  });
});

describe("bob#478 stage 3a — authority that goes while a call runs", () => {
  type Context = Awaited<ReturnType<typeof open>>;
  const own = { ...WEEK, calendar: "assistant" };

  it.each(["calendar_events", "calendar_event"] as const)(
    "expired-in-call: %s returns no content when the grant expires during its last refusal receipt",
    async (name) => {
      let ctx: Context | undefined;
      const receipts = memoryReceipts(undefined, (r) => {
        if (r.kind === "refusal" && ctx !== undefined)
          ctx.clock.at = new Date("2026-11-01T13:00:00Z");
      });
      ctx = await open({
        receipts,
        policy: { expiresAt: "2026-11-01T13:00:00Z" },
        reply: (req) =>
          path(req).endsWith(`${OWN_CALENDAR}/events`) ? route(req) : { status: 404 },
      });
      const { reads, google } = ctx;
      let input: object = WEEK;
      if (name === "calendar_event") {
        const listed = await reads.execute("calendar_events", own);
        if (listed.status !== "ok") throw new Error(`calendar_events refused ${listed.code}`);
        input = { handle: listed.items[0]?.handle };
      }
      expect(await reads.execute(name, input)).toEqual(UNAVAILABLE);
      expect(google.seen).toHaveLength(2);
      expect(reads.failed()).toBe(true);
    },
  );

  const listOnly = () => basePolicy({ operations: ["events.list"] });
  const CHANGES = [
    ["reordered during a list's intent receipt", { on: "intent", to: reordered, sent: [] }],
    ["reordered during a list's first attempt", { on: "attempt", to: reordered, sent: [OWN_LIST] }],
    [
      "without events.get during a detail read's intent receipt",
      { on: "intent", to: listOnly, sent: [OWN_LIST], detail: true },
    ],
  ] as const;

  it.each(CHANGES)(
    "policy-changed-in-call: %s sends nothing more, and restoring the policy does not bring the turn back",
    async (_name, row) => {
      let ctx: Context | undefined;
      let armed = false;
      const change = (at: "intent" | "attempt"): boolean => {
        if (!armed || at !== row.on || ctx === undefined) return false;
        armed = false;
        writeGooglePolicy(ctx.root, row.to());
        return true;
      };
      const receipts = memoryReceipts(undefined, (r) => {
        if (r.kind === "intent") change("intent");
      });
      ctx = await open({
        receipts,
        reply: (req) => (change("attempt") ? { status: 503 } : route(req)),
      });
      const { reads, google, root } = ctx;
      let read = () => reads.execute("calendar_events", own);
      if ("detail" in row) {
        const listed = await read();
        if (listed.status !== "ok") throw new Error(`calendar_events refused ${listed.code}`);
        const handle = listed.items[0]?.handle;
        read = () => reads.execute("calendar_event", { handle });
      }
      armed = true;
      expect(await read()).toEqual(UNAVAILABLE);
      expect(gets(google)).toEqual([...row.sent]);
      writeGooglePolicy(root, basePolicy());
      expect(await reads.execute("calendar_events", own)).toEqual(UNAVAILABLE);
      expect(gets(google)).toEqual([...row.sent]);
      expect(reads.failed()).toBe(true);
    },
  );

  const live = (over: Partial<Context["double"]["live"]>) => (ctx: Context) => {
    Object.assign(ctx.double.live, over);
  };
  /** Each code, and a change the broker refuses with it. */
  const DENIED: readonly (readonly [BrokerDenial, (ctx: Context) => void])[] = [
    ["NO_GRANT", ({ root }) => rmSync(googlePolicyPath(root, AGENT))],
    ["POLICY_INVALID", ({ root }) => writeFileSync(googlePolicyPath(root, AGENT), "{not json")],
    ["GRANT_REVOKED", ({ root }) => writeGooglePolicy(root, basePolicy({ status: "revoked" }))],
    ["GRANT_STALE", ({ root }) => writeGooglePolicy(root, reordered())],
    [
      "GRANT_EXPIRED",
      ({ clock }) => {
        clock.at = new Date(basePolicy().expiresAt);
      },
    ],
    ["NO_LIVE_ADMISSION", live({ token: {} })],
    ["ORIGIN_NOT_ADMITTED", live({ origin: { kind: "voice" } as never })],
    ["WRONG_PRINCIPAL", live({ origin: dmOrigin({ principalId: "999" }) })],
    ["WRONG_CHANNEL", live({ origin: dmOrigin({ channelId: "333333333333333333" }) })],
  ];

  it.each(DENIED)(
    "denied-in-call: %s during the second calendar's intent receipt ends the turn, although its cause is undone during the refusal receipt",
    async (code, change) => {
      let ctx: Context | undefined;
      let intents = 0;
      const double = admissionDouble(dmOrigin());
      const opened = { ...double.live };
      const receipts = memoryReceipts(undefined, (r) => {
        if (ctx === undefined) return;
        if (r.kind === "intent" && ++intents === 2) change(ctx);
        if (r.kind !== "refusal") return;
        Object.assign(double.live, opened);
        ctx.clock.at = NOON;
        writeGooglePolicy(ctx.root, basePolicy());
      });
      ctx = await open({ receipts, double });
      const { reads, google } = ctx;
      expect(await reads.execute("calendar_events", WEEK)).toEqual(UNAVAILABLE);
      expect(gets(google)).toEqual([OWN_LIST]);
      expect(refusals(receipts)).toEqual([`events.list ${code}`]);
      expect(reads.failed()).toBe(true);
      expect(await reads.execute("calendar_events", WEEK)).toEqual(UNAVAILABLE);
      expect(gets(google)).toEqual([OWN_LIST]);
    },
  );

  it("closed-in-call: a reader closed during its first intent receipt has failed at once and sends nothing", async () => {
    let reads: PrivateReads | undefined;
    const failed: (boolean | undefined)[] = [];
    const receipts = memoryReceipts(undefined, (r) => {
      if (r.kind !== "intent") return;
      failed.push(reads?.failed());
      reads?.close();
      failed.push(reads?.failed());
    });
    const ctx = await open({ receipts });
    reads = ctx.reads;
    expect(await reads.execute("calendar_events", WEEK)).toEqual(UNAVAILABLE);
    expect(failed).toEqual([false, true]);
    expect(ctx.google.seen).toHaveLength(0);
    expect(await reads.execute("calendar_events", WEEK)).toEqual(UNAVAILABLE);
    expect(ctx.google.seen).toHaveLength(0);
    expect(reads.failed()).toBe(true);
  });

  it("withdrawn-in-refresh: with the production calendar service, a detail read withdrawn while its credential refreshes returns no content", async () => {
    const root = mkdtempSync(join(hostRoot, "c-"));
    writeGooglePolicy(root, basePolicy());
    writeOAuthClient(root);
    clearCachedTokens(AGENT);
    const keychain = memoryKeychain();
    keychain.entries.set(`bob/${AGENT}/calendar`, new Secret("1//refresh-calendar"));
    let withdraw = false;
    const google = fakeEgress((req) => {
      if (req.url !== TOKEN_URL)
        return route({ method: req.method, url: new URL(req.url), redirect: req.redirect });
      if (withdraw) writeGooglePolicy(root, listOnly());
      return { json: { access_token: "access-calendar", expires_in: 3599, token_type: "Bearer" } };
    });
    const receipts = memoryReceipts(undefined, (r) => {
      if (r.kind === "refusal") writeGooglePolicy(root, basePolicy());
    });
    const { reads } = await open({
      root,
      write: false,
      receipts,
      services: googleBrokerServices({
        hostRoot: root,
        agent: AGENT,
        keychain: keychain.store,
        egress: google.egress,
        now,
      }),
    });
    const sent = () =>
      google.seen.map((r) => `${r.method} ${decodeURIComponent(new URL(r.url).pathname)}`);

    const listed = await reads.execute("calendar_events", own);
    if (listed.status !== "ok") throw new Error(`calendar_events refused ${listed.code}`);
    const handle = listed.items[0]?.handle;
    expect(sent()).toEqual(["POST /token", OWN_LIST]);

    clearCachedTokens(AGENT);
    withdraw = true;
    expect(await reads.execute("calendar_event", { handle })).toEqual(UNAVAILABLE);
    const all = ["POST /token", OWN_LIST, "POST /token", `${OWN_LIST}/e1`];
    expect(sent()).toEqual(all);
    expect(refusals(receipts)).toEqual(["events.get GRANT_STALE"]);
    // The answer is refused before a result receipt is written for it.
    const detail = receipts.written.filter((r) => r.operation === "events.get");
    expect(detail.map((r) => r.kind)).toEqual(["intent", "refusal"]);
    expect(reads.failed()).toBe(true);
    expect(await reads.execute("calendar_events", own)).toEqual(UNAVAILABLE);
    expect(sent()).toEqual(all);
  });
});

describe("bob#478 stage 3a — calls made at the same time", () => {
  const own = { ...WEEK, calendar: "assistant" };
  /** Let pending callbacks run until `done`, for at most 200 turns of the event loop. */
  const turns = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i += 1) await new Promise((r) => setImmediate(r));
  };

  it("one-at-a-time: no request follows a failed intent receipt of another call", async () => {
    const gate = Promise.withResolvers<void>();
    const log: string[] = [];
    let intents = 0;
    // The first intent receipt waits at the gate; the second fails.
    const receipts = memoryReceipts(undefined, async (r) => {
      if (r.kind !== "intent") return;
      intents += 1;
      if (intents === 1) return gate.promise;
      log.push("intent receipt failed");
      throw new Error("receipt store down");
    });
    const { reads } = await open({
      receipts,
      reply: (req) => {
        log.push(`${req.method} ${path(req)}`);
        return route(req);
      },
    });
    const first = reads.execute("calendar_events", own);
    const second = reads.execute("calendar_events", own);
    await turns(() => intents === 2);
    gate.resolve();
    expect((await first).status).toBe("ok");
    expect(await second).toEqual(UNAVAILABLE);
    expect(log).toEqual([OWN_LIST, "intent receipt failed"]);
    expect(reads.failed()).toBe(true);
  }, 10_000);

  it("one-at-a-time: a waiting call returns no content once a result receipt failed", async () => {
    const gate = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    const log: string[] = [];
    // The first result receipt fails, and the refusal receipt after it waits at the gate.
    const receipts = memoryReceipts(undefined, async (r) => {
      if (r.kind === "refusal") return gate.promise;
      if (r.kind !== "result" || log.includes("result receipt failed")) return;
      log.push("result receipt failed");
      failed.resolve();
      throw new Error("receipt store down");
    });
    const { reads } = await open({
      receipts,
      reply: async (req) => {
        log.push(`${req.method} ${path(req)}`);
        // A second request at the same time is answered after that failure.
        if (log.length > 1) await failed.promise;
        return route(req);
      },
    });
    let settled = false;
    const first = reads.execute("calendar_events", own);
    const second = reads.execute("calendar_events", own).finally(() => {
      settled = true;
    });
    await turns(() => settled);
    gate.resolve();
    expect(await first).toEqual(UNAVAILABLE);
    expect(await second).toEqual(UNAVAILABLE);
    expect(log).toEqual([OWN_LIST, "result receipt failed"]);
    expect(reads.failed()).toBe(true);
  }, 10_000);
});

describe("bob#478 stage 3a — calendar names", () => {
  const messageOf = (fn: () => unknown): string => {
    try {
      fn();
    } catch (err) {
      return (err as Error).message;
    }
    return "";
  };

  it("calendar-names: a name is checked after the default, and reserved names are refused", () => {
    const ownFirst = basePolicy();
    const shareFirst = basePolicy({
      calendars: [
        { id: SHARED_CALENDAR, role: "share", accessRole: "reader", deleted: false },
        { id: OWN_CALENDAR, role: "own", accessRole: "owner", deleted: false },
      ],
    });

    // The own calendar keeps `assistant` unless it is named, so a share may not take it,
    // whichever entry the policy lists first.
    for (const policy of [ownFirst, shareFirst]) {
      expect(messageOf(() => calendarTable(policy, { assistant: SHARED_CALENDAR }))).toContain(
        "two calendars would answer to one name",
      );
    }
    expect(
      messageOf(() => calendarTable(ownFirst, { team: SHARED_CALENDAR, other: SHARED_CALENDAR })),
    ).toContain("two calendar names name one calendar");
    expect(messageOf(() => calendarTable(ownFirst, { calendar1: SHARED_CALENDAR }))).toContain(
      "may not be calendar followed by a number",
    );

    // The own calendar answers to its given name instead of the default.
    const table = calendarTable(ownFirst, { office: OWN_CALENDAR, "team-2b": SHARED_CALENDAR });
    expect([...table.byName]).toEqual([
      ["office", "calendar1"],
      ["team-2b", "calendar2"],
    ]);
    for (const name of ["1team", "-team", "team!", "team\n", "teAm"]) {
      expect(messageOf(() => calendarTable(ownFirst, { [name]: SHARED_CALENDAR }))).toContain(
        "starts with a lowercase letter",
      );
    }

    // 32 characters fit; 33 do not. The refusal states the rule, not the name.
    const longest = `a${"b".repeat(31)}`;
    expect(longest).toHaveLength(32);
    expect(calendarTable(ownFirst, { [longest]: SHARED_CALENDAR }).byName.get(longest)).toBe(
      "calendar2",
    );
    const tooLong = `${longest}c`;
    const message = messageOf(() => calendarTable(ownFirst, { [tooLong]: SHARED_CALENDAR }));
    expect(message).toContain("starts with a lowercase letter");
    expect(message).not.toContain(tooLong);
  });
});

describe("bob#478 stage 3a — the requested window", () => {
  interface WindowRow {
    readonly name: string;
    readonly start: string;
    readonly end: string;
    readonly ok: boolean;
    /** A narrowed window limit, in days. */
    readonly windowDays?: number;
  }

  const ROWS: readonly WindowRow[] = [
    {
      name: "an impossible date",
      start: "2026-02-30T00:00:00Z",
      end: "2026-03-03T00:00:00Z",
      ok: false,
    },
    {
      name: "24:00:00",
      start: "2026-11-01T24:00:00Z",
      end: "2026-11-08T00:00:00Z",
      ok: false,
    },
    {
      name: "a time without an offset",
      start: "2026-11-01T00:00:00",
      end: "2026-11-08T00:00:00Z",
      ok: false,
    },
    ...[
      ["a full-length time without an offset", "2026-11-01T00:00:00.000"],
      ["minute 60", "2026-11-01T00:60:00Z"],
      ["second 60", "2026-11-01T00:00:60Z"],
      ["day 00", "2026-11-00T00:00:00Z"],
      ["an offset of 24 hours", "2026-11-02T00:00:00+24:00"],
      ["an offset of 60 minutes", "2026-11-01T01:00:00+00:60"],
    ].map(([name, start]) => ({
      name: name as string,
      start: start as string,
      end: "2026-11-08T00:00:00Z",
      ok: false,
    })),
    {
      name: "reversed instants",
      start: "2026-11-08T00:00:00Z",
      end: "2026-11-01T00:00:00Z",
      ok: false,
    },
    {
      name: "equal instants",
      start: "2026-11-01T00:00:00Z",
      end: "2026-11-01T00:00:00Z",
      ok: false,
    },
    {
      name: "four fraction digits",
      start: "2026-11-01T00:00:00.1234Z",
      end: "2026-11-08T00:00:00Z",
      ok: false,
    },
    {
      name: "exactly the maximum window",
      start: "2026-11-01T00:00:00Z",
      end: "2026-12-02T00:00:00Z",
      ok: true,
    },
    {
      name: "one millisecond over the maximum",
      start: "2026-11-01T00:00:00Z",
      end: "2026-12-02T00:00:00.001Z",
      ok: false,
    },
    {
      name: "the maximum from a start two hours east",
      start: "2026-11-01T02:00:00+02:00",
      end: "2026-12-02T00:00:00Z",
      ok: true,
    },
    {
      name: "one millisecond more from a start two hours east",
      start: "2026-11-01T02:00:00+02:00",
      end: "2026-12-02T00:00:00.001Z",
      ok: false,
    },
    {
      name: "the maximum from a start two hours west",
      start: "2026-10-31T22:00:00-02:00",
      end: "2026-12-02T00:00:00Z",
      ok: true,
    },
    {
      name: "exactly a narrowed maximum",
      start: "2026-11-01T00:00:00Z",
      end: "2026-11-03T00:00:00Z",
      ok: true,
      windowDays: 2,
    },
    {
      name: "one millisecond over a narrowed maximum",
      start: "2026-11-01T00:00:00Z",
      end: "2026-11-03T00:00:00.001Z",
      ok: false,
      windowDays: 2,
    },
  ];

  it.each(ROWS.map((row) => [row.name, row] as const))("window: %s", async (_name, row) => {
    const daily = basePolicy().limits.daily;
    const task = row.windowDays === undefined ? {} : { windowDays: row.windowDays };
    const { reads, google } = await open({ policy: { limits: { task, daily } } });
    expect(reads.tools[0]?.description).toContain(`maximum is ${row.windowDays ?? 31} days`);
    const outcome = await reads.execute("calendar_events", { start: row.start, end: row.end });
    if (row.ok) {
      expect(outcome).toMatchObject({
        status: "ok",
        items: [{ calendar: "assistant" }, { calendar: "team" }],
      });
    } else {
      expect(outcome).toEqual(INVALID);
    }
    expect(gets(google)).toEqual(row.ok ? [OWN_LIST, SHARED_LIST] : []);
    expect(reads.failed()).toBe(false);
  });

  it("window: two offsets of one instant are the same milliseconds", () => {
    const instant = Date.UTC(2026, 10, 1, 12, 30, 15, 250);
    for (const text of [
      "2026-11-01T12:30:15.250Z",
      "2026-11-01T14:30:15.250+02:00",
      "2026-11-01T07:00:15.25-05:30",
    ])
      expect({ text, millis: parseInstant(text) }).toEqual({ text, millis: instant });
  });
});

describe("bob#478 stage 3a — requests the tools may send", () => {
  it("arguments: a stray property and an unoffered detail read send nothing", async () => {
    const { reads, google } = await open();
    const listed = await reads.execute("calendar_events", WEEK);
    if (listed.status !== "ok") throw new Error(`calendar_events refused ${listed.code}`);
    const known = listed.items[0]?.handle as string;
    const before = google.seen.length;
    expect(await reads.execute("calendar_events", { ...WEEK, colour: "red" })).toEqual(INVALID);
    expect(await reads.execute("calendar_event", { handle: known, format: "full" })).toEqual(
      INVALID,
    );
    expect(google.seen.length).toBe(before);

    // A list-only grant offers the list, hands out handles, and refuses a detail read.
    const listOnly = await open({ policy: { operations: ["events.list"] } });
    const week = await listOnly.reads.execute("calendar_events", WEEK);
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    const handle = week.items[0]?.handle as string;
    const sent = listOnly.google.seen.length;
    expect(codeOf(await listOnly.reads.execute("calendar_event", { handle }))).toBe(
      "INVALID_ARGUMENT",
    );
    expect(listOnly.google.seen.length).toBe(sent);

    // Only a list hands out the handles calendar_event takes, so a grant without it offers neither.
    const getOnly = await open({ policy: { operations: ["events.get"] } });
    expect(getOnly.reads.tools).toEqual([]);
  });

  it("named-share: the share is read on its own alias, and its detail read returns its own fields", async () => {
    const { reads, google } = await open({
      reply: (req) =>
        path(req).endsWith("/events/e2") ? { json: event("e2", "team sync, detail") } : route(req),
    });
    const list = await reads.execute("calendar_events", { ...WEEK, calendar: "team" });
    if (list.status !== "ok") throw new Error(`calendar_events refused ${list.code}`);
    expect(gets(google)).toEqual([SHARED_LIST]);
    // The share's page has no cursor, so the answer has no `more`.
    expect(list).toEqual({
      status: "ok",
      items: [published(list.items[0]?.handle, "team", "team sync")],
    });
    const one = await reads.execute("calendar_event", { handle: list.items[0]?.handle as string });
    if (one.status !== "ok") throw new Error(`calendar_event refused ${one.code}`);
    expect(gets(google)).toEqual([
      `GET /calendar/v3/calendars/${SHARED_CALENDAR}/events`,
      `GET /calendar/v3/calendars/${SHARED_CALENDAR}/events/e2`,
    ]);
    expect(one.items[0]?.fields.summary).toBe("team sync, detail");
    expect(one.items[0]?.calendar).toBe("team");
  });
});

describe("bob#478 stage 3a — an event's published fields", () => {
  it("projection: a time keeps its string date, dateTime and timeZone, and a title that is not a string is dropped", async () => {
    const rich = {
      id: "e3",
      summary: 42,
      location: "Room 2",
      description: "doors open",
      start: {
        dateTime: "2026-11-02T09:00:00Z",
        timeZone: 7,
        id: "e3",
        calendarId: "calendar-x@example.com",
        nextPageToken: "page-9",
      },
      end: { date: "2026-11-02", timeZone: "UTC" },
    };
    const { reads } = await open({
      policy: { fields: ["summary", "start", "end", "location", "description"] },
      reply: (req) => ({ json: path(req).endsWith("/events") ? { items: [rich] } : rich }),
    });
    const list = await reads.execute("calendar_events", { ...WEEK, calendar: "assistant" });
    if (list.status !== "ok") throw new Error(`calendar_events refused ${list.code}`);
    const fields = list.items[0]?.fields ?? {};
    expect(fields.summary).toBeUndefined();
    expect(fields.location).toBe("Room 2");
    // A list keeps no description, only that there is one; the read of the one event does.
    expect(fields.description).toBeUndefined();
    expect(list.items[0]?.described).toBe(true);
    const one = await reads.execute("calendar_event", { handle: list.items[0]?.handle as string });
    if (one.status !== "ok") throw new Error(`calendar_event refused ${one.code}`);
    expect(one.items[0]?.fields.description).toBe("doors open");
    expect(fields.start).toBe('{"dateTime":"2026-11-02T09:00:00Z"}');
    expect(fields.end).toBe('{"date":"2026-11-02","timeZone":"UTC"}');
    const text = JSON.stringify(list);
    expect(text).not.toContain("calendarId");
    expect(text).not.toContain("nextPageToken");
  });
});

describe("bob#478 stage 3a — held content", () => {
  it("held-content: another token, or a newer malformed read of the handle, gets no content", async () => {
    const root = mkdtempSync(join(hostRoot, "h-"));
    writeGooglePolicy(root, basePolicy());
    let malformed = false;
    const google = fakeGoogle((req) => (malformed ? { json: event("e9", "other") } : route(req)));
    const receipts = memoryReceipts();
    const double = admissionDouble(dmOrigin());
    const grant = openGoogleGrant({
      hostRoot: root,
      agent: AGENT,
      services: google.services,
      receipts: receipts.store,
      now,
    });
    const list = await admittedDispatch(double.admission, grant, eventsListOp("calendar1"));
    if (list.status !== "ok") throw new Error(`events.list denied ${list.code}`);
    const handle = list.handles[0] as string;
    expect(heldContent(grant, handle, double.live.token)?.kind).toBe("event");
    expect(heldContent(grant, handle, {})).toBeUndefined();

    // A newer read of the same handle that answers with another id is malformed,
    // and the handle's content no longer publishes.
    malformed = true;
    const read = await admittedDispatch(double.admission, grant, {
      method: "GET",
      path: `/calendar/v3/calendars/calendar1/events/${handle}`,
    });
    expect(read).toEqual({ status: "denied", code: "MALFORMED_RESPONSE" });
    expect(heldContent(grant, handle, double.live.token)).toBeUndefined();
    closeGoogleGrant(grant);
  });
});

describe("bob#478 stage 3a — the tools and their effect", () => {
  it("toolsets: google-read lists the calendar and mail tools, and each effect row is read-only", () => {
    const names = ["calendar_events", "calendar_event", "mail_search", "mail_read"];
    expect(PRIVATE_SESSION_TOOLS["google-read"]).toEqual(names);
    for (const name of names) expect(TOOL_EFFECTS[name], name).toBe("read-only");
  });
});

describe("bob#478 stage 3a — receipts that could not be written", () => {
  it("receipts-pending: a failed result receipt ends the turn, and a later open throws or writes it before any read", async () => {
    const receipts = memoryReceipts();
    receipts.state.failKinds.add("result");
    const first = await open({ receipts });
    const refused = await first.reads.execute("calendar_events", WEEK);
    expect(codeOf(refused)).toBe("PRIVATE_READ_UNAVAILABLE");
    expect(first.reads.failed()).toBe(true);
    expect(gets(first.google)).toEqual([OWN_LIST]);
    // No read follows a failed result receipt inside the same turn.
    const sent = first.google.seen.length;
    expect(codeOf(await first.reads.execute("calendar_events", WEEK))).toBe(
      "PRIVATE_READ_UNAVAILABLE",
    );
    expect(first.google.seen.length).toBe(sent);
    first.reads.close();

    // Still down at the next open: the open refuses, naming the state and the remedy.
    await expect(open({ root: first.root, write: false, receipts })).rejects.toThrow(
      "try again when the memory service answers",
    );

    // Back up: the open writes the pending receipt before any read.
    receipts.state.failKinds.clear();
    const written = receipts.written.length;
    const settled = await open({ root: first.root, write: false, receipts });
    expect(receipts.written.slice(written).map((r) => r.kind)).toEqual(["result"]);
    expect(settled.google.seen).toHaveLength(0);
    const week = await settled.reads.execute("calendar_events", WEEK);
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    expect(week.items).toHaveLength(2);
  });

  it("receipts-unrecorded: a result receipt that can be neither written nor queued ends the turn", async () => {
    let root = "";
    let results = 0;
    const receipts = memoryReceipts(undefined, (r) => {
      if (r.kind !== "result") return;
      results += 1;
      if (results === 1) return;
      // A directory where state.json is: the journal's next write fails at its rename.
      const state = join(googlePolicyDir(root, AGENT), "journal", "state.json");
      rmSync(state);
      mkdirSync(state);
      throw new Error("receipt store down");
    });
    const ctx = await open({ receipts });
    root = ctx.root;
    expect(await ctx.reads.execute("calendar_events", WEEK)).toEqual(UNAVAILABLE);
    expect(gets(ctx.google)).toEqual([OWN_LIST, SHARED_LIST]);
    expect(receipts.written.filter((r) => r.kind === "refusal").map((r) => r.status)).toEqual([
      "RECEIPT_UNAVAILABLE",
    ]);
    expect(ctx.reads.failed()).toBe(true);
    expect(await ctx.reads.execute("calendar_events", WEEK)).toEqual(UNAVAILABLE);
    expect(ctx.google.seen).toHaveLength(2);
  });
});
