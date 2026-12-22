// bob#478 stage 3: the read tools of one admitted private session, on a FAKE
// Google transport. Each named case drives the four tools through the merged
// broker and asserts the exact requests, the rows and the refusals; the
// mutation column in the PR body says which line each case pins.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GooglePolicy, writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import {
  calendarTable,
  openPrivateReads,
  type PrivateReads,
} from "../../src/shell/google-broker/private-reads.js";
import { createTurnAdmission } from "../../src/shell/turn-admission.js";
import {
  AGENT,
  admissionDouble,
  basePolicy,
  dmOrigin,
  type FakeReply,
  fakeGoogle,
  gmailMessage,
  HUMAN,
  memoryReceipts,
  OWN_CALENDAR,
  type SeenRequest,
  SHARED_CALENDAR,
} from "./google-fake-478.js";

let hostRoot: string;
const sessions: PrivateReads[] = [];

beforeEach(() => {
  hostRoot = mkdtempSync(join(tmpdir(), "bob-478-private-"));
});

afterEach(() => {
  for (const reads of sessions.splice(0)) reads.close();
  rmSync(hostRoot, { recursive: true, force: true });
});

// A fixed clock: no case compares the fixture's expiry with the real one.
const now = () => new Date("2026-11-01T12:00:00Z");

const event = (id: string, summary: string) => ({
  id,
  summary,
  start: { dateTime: "2026-11-02T09:00:00Z" },
  end: { dateTime: "2026-11-02T10:00:00Z" },
  location: "Room 1",
});

const path = (req: SeenRequest) => decodeURIComponent(req.url.pathname);

/** The one scripted Google for these cases; a path it does not know is a 404. */
function route(req: SeenRequest, over: { list?: unknown[] } = {}): FakeReply {
  const p = path(req);
  if (p.endsWith("/messages")) {
    const max = Number(req.url.searchParams.get("maxResults") ?? "50");
    return {
      json: { messages: (over.list ?? [{ id: "m1" }, { id: "m2" }, { id: "m3" }]).slice(0, max) },
    };
  }
  if (p.endsWith("/messages/m1")) {
    return { json: gmailMessage("m1", ["INBOX"], { subject: "first", body: "hello there" }) };
  }
  if (p.endsWith("/messages/m2")) {
    return { json: gmailMessage("m2", ["INBOX"], { subject: "second", body: "x".repeat(400) }) };
  }
  if (p.endsWith("/threads/tm1")) {
    return {
      json: {
        id: "tm1",
        messages: [
          gmailMessage("m1", ["INBOX"], { subject: "first", body: "hello there" }),
          gmailMessage("m1b", ["INBOX"], { subject: "re: first", body: "and again" }),
        ],
      },
    };
  }
  if (p.endsWith("/events")) {
    return p.includes("team-share")
      ? { json: { items: [event("e2", "team sync")] } }
      : { json: { items: [event("e1", "dentist")], nextPageToken: "page-2" } };
  }
  if (p.endsWith("/events/e1")) return { json: event("e1", "dentist") };
  return { status: 404 };
}

async function open(
  opts: {
    reply?: (req: SeenRequest) => FakeReply | Promise<FakeReply>;
    policy?: Parameters<typeof basePolicy>[0];
    names?: Record<string, string>;
    services?: "both" | "gmail";
    receipts?: ReturnType<typeof memoryReceipts>;
  } = {},
) {
  const root = mkdtempSync(join(hostRoot, "s-"));
  writeGooglePolicy(root, basePolicy(opts.policy));
  const google = fakeGoogle(opts.reply ?? ((req) => route(req)));
  const receipts = opts.receipts ?? memoryReceipts();
  const { admission, live } = admissionDouble(dmOrigin());
  const reads = await openPrivateReads({
    hostRoot: root,
    agent: AGENT,
    admission,
    token: live.token,
    services: opts.services === "gmail" ? { gmail: google.services.gmail } : google.services,
    receipts: receipts.store,
    calendarNames: opts.names ?? { team: SHARED_CALENDAR },
    now,
  });
  sessions.push(reads);
  return { reads, google, receipts, live, admission };
}

const paths = (google: ReturnType<typeof fakeGoogle>) => google.seen.map((r) => path(r));

/** The refusal code of an outcome, or a thrown failure saying it was not one. */
const codeOf = (outcome: { status: string; code?: string }) =>
  outcome.status === "refused" ? outcome.code : `ok`;

describe("bob#478 stage 3 — the four read tools", () => {
  it("four-real-reads: each tool issues the granted GETs and returns no provider id", async () => {
    const { reads, google } = await open();
    expect(reads.tools.map((t) => t.name)).toEqual([
      "mail_search",
      "mail_read",
      "calendar_events",
      "calendar_event",
    ]);

    const found = await reads.execute("mail_search", { query: "invoice", limit: 2 });
    if (found.status !== "ok") throw new Error(`mail_search refused ${found.code}`);
    expect(google.seen.map((r) => r.url.pathname)).toEqual([
      "/gmail/v1/users/me/messages",
      "/gmail/v1/users/me/messages/m1",
      "/gmail/v1/users/me/messages/m2",
    ]);
    expect(google.seen[0]?.url.searchParams.get("labelIds")).toBe("INBOX");
    expect(google.seen[0]?.url.searchParams.get("q")).toBe("invoice");
    expect(google.seen[0]?.url.searchParams.get("maxResults")).toBe("2");
    expect(google.seen[1]?.url.searchParams.get("format")).toBe("full");
    expect(found.items).toHaveLength(2);
    expect(found.more).toBe(true);
    const [first, second] = found.items;
    expect(first?.fields.subject).toBe("first");
    expect(first?.fields.excerpt).toBe("hello there");
    expect(first?.cut).toBeUndefined();
    expect(second?.fields.excerpt).toHaveLength(300);
    expect(second?.cut).toBe(true);
    expect(JSON.stringify(found)).not.toContain("m1");
    expect(JSON.stringify(found)).not.toContain("page-2");

    const one = await reads.execute("mail_read", { handle: first?.handle as string });
    if (one.status !== "ok") throw new Error(`mail_read refused ${one.code}`);
    expect(paths(google).at(-1)).toBe("/gmail/v1/users/me/messages/m1");
    expect(one.items[0]?.fields.body).toBe("hello there");

    const thread = await reads.execute("mail_read", {
      handle: found.items[0]?.handle as string,
      whole_thread: true,
    });
    if (thread.status !== "ok") throw new Error(`thread read refused ${thread.code}`);
    expect(paths(google).slice(-2)).toEqual([
      "/gmail/v1/users/me/messages/m1",
      "/gmail/v1/users/me/threads/tm1",
    ]);
    expect(thread.items.map((i) => i.fields.subject)).toEqual(["first", "re: first"]);

    const week = await reads.execute("calendar_events", {
      start: "2026-11-01T00:00:00Z",
      end: "2026-11-08T00:00:00Z",
    });
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    expect(week.items.map((i) => i.calendar)).toEqual(["assistant", "team"]);
    expect(week.items[0]?.fields.summary).toBe("dentist");
    expect(week.more).toBe(true);
    expect(JSON.stringify(week)).not.toContain("e1");

    const oneEvent = await reads.execute("calendar_event", {
      handle: week.items[0]?.handle as string,
    });
    if (oneEvent.status !== "ok") throw new Error(`calendar_event refused ${oneEvent.code}`);
    expect(paths(google).at(-1)).toBe("/calendar/v3/calendars/agent-a@example.com/events/e1");
    expect(oneEvent.items[0]?.calendar).toBe("assistant");
    expect(oneEvent.items[0]?.fields.summary).toBe("dentist");

    // A tool is offered only when the grant allows every operation it needs.
    const narrow = await open({
      policy: { operations: ["messages.list", "messages.get", "events.list", "events.get"] },
    });
    expect(narrow.reads.tools.map((t) => t.name)).toEqual([
      "mail_search",
      "calendar_events",
      "calendar_event",
    ]);
    expect(codeOf(await narrow.reads.execute("mail_read", { handle: "h1" }))).toBe(
      "PRIVATE_READ_UNAVAILABLE",
    );

    // An argument the tool does not have is refused before any request.
    const before = google.seen.length;
    expect(codeOf(await reads.execute("mail_search", { query: "x", limit: 9 }))).toBe(
      "INVALID_ARGUMENT",
    );
    expect(
      codeOf(await reads.execute("calendar_events", { start: "2026-11-01", end: "2026-11-08" })),
    ).toBe("INVALID_ARGUMENT");
    expect(google.seen.length).toBe(before);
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
      "is not a calendar name",
    );

    const { reads, google } = await open({
      policy: reordered,
      names: { personal: SHARED_CALENDAR },
    });
    const week = await reads.execute("calendar_events", {
      start: "2026-11-01T00:00:00Z",
      end: "2026-11-08T00:00:00Z",
    });
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    expect(week.items.map((i) => i.calendar)).toEqual(["personal", "assistant"]);
    expect(paths(google)[0]).toContain("team-share");
    expect(
      codeOf(
        await reads.execute("calendar_events", {
          start: "2026-11-01T00:00:00Z",
          end: "2026-11-08T00:00:00Z",
          calendar: "family",
        }),
      ),
    ).toBe("INVALID_ARGUMENT");
  });

  it("one-admission: a wrong origin, a replaced token or an earlier turn's handle is refused before any request", async () => {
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
    expect(codeOf(await stranger.execute("mail_search", { query: "x" }))).toBe(
      "PRIVATE_READ_UNAVAILABLE",
    );
    const away = await openWith(admissionDouble({ kind: "voice" } as never));
    expect(
      codeOf(
        await away.execute("calendar_events", {
          start: "2026-11-01T00:00:00Z",
          end: "2026-11-08T00:00:00Z",
        }),
      ),
    ).toBe("PRIVATE_READ_UNAVAILABLE");
    expect(google.seen).toHaveLength(0);

    const good = admissionDouble(dmOrigin());
    const reads = await openWith(good);
    const found = await reads.execute("mail_search", { query: "x", limit: 1 });
    if (found.status !== "ok") throw new Error(`mail_search refused ${found.code}`);
    const handle = found.items[0]?.handle as string;
    expect(handle.startsWith("h")).toBe(true);

    const sent = google.seen.length;
    good.live.token = {};
    expect(codeOf(await reads.execute("mail_read", { handle }))).toBe("PRIVATE_READ_UNAVAILABLE");
    expect(google.seen.length).toBe(sent);
    expect(reads.failed()).toBe(true);

    // This turn's handle is this turn's only.
    const later = await openWith(admissionDouble(dmOrigin()));
    expect(codeOf(await later.execute("mail_read", { handle }))).toBe("PRIVATE_READ_UNAVAILABLE");
    expect(google.seen.length).toBe(sent);

    reads.close();
    expect(codeOf(await reads.execute("mail_search", { query: "x" }))).toBe(
      "PRIVATE_READ_UNAVAILABLE",
    );
  });

  it("search-budget: the fourth search is a normal result, and a read still works", async () => {
    const { reads, google } = await open();
    let handle: string | undefined;
    for (const query of ["one", "two", "three"]) {
      const found = await reads.execute("mail_search", { query, limit: 1 });
      if (found.status !== "ok") throw new Error(`mail_search refused ${found.code}`);
      handle = found.items[0]?.handle;
    }
    const sent = google.seen.length;
    expect(await reads.execute("mail_search", { query: "four", limit: 1 })).toEqual({
      status: "ok",
      items: [],
      notice: "the search limit for this message is reached",
    });
    expect(
      await reads.execute("calendar_events", {
        start: "2026-11-01T00:00:00Z",
        end: "2026-11-08T00:00:00Z",
      }),
    ).toEqual({ status: "ok", items: [], notice: "the search limit for this message is reached" });
    expect(google.seen.length).toBe(sent);
    const one = await reads.execute("mail_read", { handle: handle as string });
    if (one.status !== "ok") throw new Error(`mail_read refused ${one.code}`);
    expect(one.items[0]?.fields.subject).toBe("first");
  });

  it("partial-calendar: a calendar that cannot be read is named, and the rest of the answer stands", async () => {
    const { reads, google } = await open({
      reply: (req) => (path(req).includes("team-share") ? { status: 500 } : route(req)),
    });
    const week = await reads.execute("calendar_events", {
      start: "2026-11-01T00:00:00Z",
      end: "2026-11-08T00:00:00Z",
    });
    if (week.status !== "ok") throw new Error(`calendar_events refused ${week.code}`);
    expect(week.missing).toEqual(["team"]);
    expect(week.items.map((i) => i.calendar)).toEqual(["assistant"]);
    expect(google.seen).toHaveLength(3);
  });

  it("private-errors: an argument, an excerpt and a provider error stay out of receipts and refusals", async () => {
    const query = "QUERY-MARKER-7d1";
    const body = "PAYLOAD-MARKER-4b2";
    const thrown = "PROVIDER-MARKER-9c3";
    const receipts = memoryReceipts();
    const { reads } = await open({
      receipts,
      reply: (req) =>
        path(req).endsWith("/messages")
          ? { json: { messages: [{ id: "m1" }] } }
          : { json: gmailMessage("m1", ["INBOX"], { subject: "s", body }) },
    });
    const found = await reads.execute("mail_search", { query, limit: 1 });
    if (found.status !== "ok") throw new Error(`mail_search refused ${found.code}`);
    expect(found.items[0]?.fields.excerpt).toBe(body);
    expect(JSON.stringify(found)).not.toContain(query);
    expect(JSON.stringify(receipts.written)).not.toContain(query);
    expect(JSON.stringify(receipts.written)).not.toContain(body);

    const failing = memoryReceipts();
    const broken = await open({
      receipts: failing,
      reply: () => {
        throw new Error(thrown);
      },
    });
    expect(codeOf(await broken.reads.execute("mail_search", { query: "x", limit: 1 }))).toBe(
      "LOOKUP_FAILED",
    );
    expect(JSON.stringify(failing.written)).not.toContain(thrown);
    expect(
      failing.written
        .filter((r) => r.kind === "refusal")
        .map((r) => `${r.operation} ${r.status ?? ""}`),
    ).toEqual(["messages.list UPSTREAM_FAILED"]);
  });
});
