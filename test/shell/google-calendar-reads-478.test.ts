// bob#478 stage 3a: the calendar read tools of one admitted private session, on
// a FAKE Google transport. Each case names the tool or tools it drives through
// the merged broker and asserts the exact requests, the rows and the refusals.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import {
  calendarTable,
  openPrivateReads,
  type PrivateReads,
} from "../../src/shell/google-broker/private-reads.js";
import {
  AGENT,
  admissionDouble,
  basePolicy,
  dmOrigin,
  type FakeReply,
  fakeGoogle,
  HUMAN,
  memoryReceipts,
  OWN_CALENDAR,
  type SeenRequest,
  SHARED_CALENDAR,
} from "./google-fake-478.js";

let hostRoot: string;
const sessions: PrivateReads[] = [];

beforeEach(() => {
  hostRoot = mkdtempSync(join(tmpdir(), "bob-478-calendar-"));
});

afterEach(() => {
  for (const reads of sessions.splice(0)) reads.close();
  rmSync(hostRoot, { recursive: true, force: true });
});

// A fixed clock: no case compares the fixture's expiry with the real one.
const now = () => new Date("2026-11-01T12:00:00Z");

const WEEK = { start: "2026-11-01T00:00:00Z", end: "2026-11-08T00:00:00Z" };

const event = (id: string, summary: string) => ({
  id,
  summary,
  start: { dateTime: "2026-11-02T09:00:00Z" },
  end: { dateTime: "2026-11-02T10:00:00Z" },
  location: "Room 1",
});

const path = (req: SeenRequest) => decodeURIComponent(req.url.pathname);

/** The one scripted Google for these cases; a path it does not expect fails the case. */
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
}

async function open(opts: OpenOptions = {}) {
  const root = opts.root ?? mkdtempSync(join(hostRoot, "s-"));
  if (opts.write !== false) writeGooglePolicy(root, basePolicy(opts.policy));
  const google = fakeGoogle(opts.reply ?? ((req) => route(req)));
  const receipts = opts.receipts ?? memoryReceipts();
  const double = opts.double ?? admissionDouble(dmOrigin());
  const reads = await openPrivateReads({
    hostRoot: root,
    agent: AGENT,
    admission: double.admission,
    token: double.live.token,
    services: google.services,
    receipts: receipts.store,
    calendarNames: opts.names ?? { team: SHARED_CALENDAR },
    now,
  });
  sessions.push(reads);
  return { reads, google, receipts, double, root };
}

const paths = (google: ReturnType<typeof fakeGoogle>) => google.seen.map((r) => path(r));

/** The refusal code of an outcome, or a marker saying it was not one. */
const codeOf = (outcome: { status: string; code?: string }) =>
  outcome.status === "refused" ? outcome.code : "ok";

describe("bob#478 stage 3a — the calendar read tools", () => {
  it("calendar-reads: both tools issue the granted GETs and return no provider id", async () => {
    const { reads, google } = await open();
    expect(reads.tools.map((t) => t.name)).toEqual(["calendar_events", "calendar_event"]);

    const week = await reads.execute("calendar_events", WEEK);
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    expect(paths(google)).toEqual([
      "/calendar/v3/calendars/agent-a@example.com/events",
      "/calendar/v3/calendars/team-share@group.calendar.google.com/events",
    ]);
    expect(google.seen[0]?.url.searchParams.get("timeMin")).toBe(WEEK.start);
    expect(google.seen[0]?.url.searchParams.get("timeMax")).toBe(WEEK.end);
    expect(google.seen[0]?.url.searchParams.get("singleEvents")).toBe("true");
    expect(google.seen[0]?.url.searchParams.get("orderBy")).toBe("startTime");
    expect(google.seen[0]?.url.searchParams.get("maxResults")).toBe("50");
    expect(week.items.map((i) => i.calendar)).toEqual(["assistant", "team"]);
    expect(week.items[0]?.fields.summary).toBe("dentist");
    expect(week.items[1]?.fields.summary).toBe("team sync");
    expect(week.more).toBe(true);
    const text = JSON.stringify(week);
    expect(text).not.toContain('"e1"');
    expect(text).not.toContain('"e2"');
    expect(text).not.toContain('"calendar1"');
    expect(text).not.toContain('"page-2"');

    const one = await reads.execute("calendar_event", {
      handle: week.items[0]?.handle as string,
    });
    if (one.status !== "ok") throw new Error(`calendar_event refused ${one.code}`);
    expect(paths(google).at(-1)).toBe("/calendar/v3/calendars/agent-a@example.com/events/e1");
    expect(one.items[0]?.calendar).toBe("assistant");
    expect(one.items[0]?.fields.summary).toBe("dentist");
    expect(one.items[0]?.fields.start).toBe('{"dateTime":"2026-11-02T09:00:00Z"}');
    expect(JSON.stringify(one)).not.toContain('"e1"');

    // A grant without events.get offers only calendar_events; the other name is
    // an argument refusal, not a lost turn.
    const narrow = await open({ policy: { operations: ["events.list"] } });
    expect(narrow.reads.tools.map((t) => t.name)).toEqual(["calendar_events"]);
    const before = narrow.google.seen.length;
    expect(codeOf(await narrow.reads.execute("calendar_event", { handle: "h1" }))).toBe(
      "INVALID_ARGUMENT",
    );
    expect(narrow.google.seen.length).toBe(before);

    // A start that is not an instant, and an argument the tool does not take,
    // are refused before any request.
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
    expect(paths(google)[0]).toContain("team-share");
    expect(codeOf(await reads.execute("calendar_events", { ...WEEK, calendar: "family" }))).toBe(
      "INVALID_ARGUMENT",
    );
  });

  it("partial-calendar: a calendar that cannot be read is named, and the rest of the answer stands", async () => {
    const { reads, google } = await open({
      reply: (req) => (path(req).includes("team-share") ? { status: 500 } : route(req)),
    });
    const week = await reads.execute("calendar_events", WEEK);
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    expect(week.missing).toEqual(["team"]);
    expect(week.items.map((i) => i.calendar)).toEqual(["assistant"]);
    expect(google.seen).toHaveLength(3);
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

    // This turn's handle is this turn's only: a new turn refuses it as an
    // argument, before any request.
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
    // A following calendar_events still answers, naming what it could not read.
    const after = await tight.reads.execute("calendar_events", WEEK);
    if (after.status !== "ok") throw new Error(`calendar_events refused ${after.code}`);
    expect(after.items).toEqual([]);
    expect(after.missing).toEqual(["assistant", "team"]);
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

  it("private-errors: an event title stays in the result, and provider text in no result or receipt", async () => {
    const title = "TITLE-MARKER-7d1";
    const receipts = memoryReceipts();
    const { reads } = await open({
      receipts,
      reply: () => ({ json: { items: [event("e9", title)] } }),
    });
    const week = await reads.execute("calendar_events", WEEK);
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    expect(week.items[0]?.fields.summary).toBe(title);
    expect(JSON.stringify(receipts.written)).not.toContain(title);

    const thrown = "PROVIDER-MARKER-9c3";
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
  });
});
