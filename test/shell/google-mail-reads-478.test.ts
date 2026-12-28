// bob#478 stage 3b: the mail read tools of a private session and the broker
// behind them, with scripted Gmail replies.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admittedDispatch,
  closeGoogleGrant,
  heldContent,
  openGoogleGrant,
  threadHandleFor,
} from "../../src/shell/google-broker/core.js";
import { MAX_MIME_PARTS, MIN_TURN_BYTES } from "../../src/shell/google-broker/decoder.js";
import { writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import {
  openPrivateReads,
  type PrivateReadOutcome,
  type PrivateReads,
} from "../../src/shell/google-broker/private-reads.js";
import {
  AGENT,
  admissionDouble,
  attached,
  basePolicy,
  MAIL_DATE as DATE,
  type FakeReply,
  fakeGoogle,
  getOp,
  leaf,
  listOp,
  type Mail,
  mailbox,
  memoryReceipts,
  type SeenRequest,
  SHARED_CALENDAR,
  talkOrigin,
} from "./google-fake-478.js";

let hostRoot: string;
const sessions: PrivateReads[] = [];

beforeEach(() => {
  hostRoot = mkdtempSync(join(tmpdir(), "bob-478-mail-"));
});

afterEach(() => {
  for (const reads of sessions.splice(0)) reads.close();
  rmSync(hostRoot, { recursive: true, force: true });
});

const NOON = new Date("2026-12-22T18:00:00Z");
const INVALID = { status: "refused", code: "INVALID_ARGUMENT" } as const;
const LIMIT = { status: "refused", code: "LIMIT_REACHED" } as const;
const FAILED = { status: "refused", code: "LOOKUP_FAILED" } as const;
const UNAVAILABLE = { status: "refused", code: "PRIVATE_READ_UNAVAILABLE" } as const;

/** More parts than the broker's decoder reads. */
const UNREADABLE = Array.from({ length: MAX_MIME_PARTS }, () => leaf("text/plain", "part"));

interface OpenOptions {
  reply?: (req: SeenRequest) => FakeReply | Promise<FakeReply>;
  policy?: Parameters<typeof basePolicy>[0];
  /** Task limits narrower than the maxima. */
  task?: Record<string, number>;
  receipts?: ReturnType<typeof memoryReceipts>;
}

async function open(options: OpenOptions = {}) {
  const {
    reply = mailbox([{ id: "m1" }]),
    policy,
    task = {},
    receipts = memoryReceipts(),
  } = options;
  const root = mkdtempSync(join(hostRoot, "s-"));
  const limits = { ...basePolicy().limits, task };
  const granted = (over: object = {}) => basePolicy({ limits, ...policy, ...over });
  writeGooglePolicy(root, granted());
  const google = fakeGoogle(reply);
  const double = admissionDouble(talkOrigin());
  const reads = await openPrivateReads({
    hostRoot: root,
    agent: AGENT,
    granted: granted(),
    admission: double.admission,
    token: double.live.token as object,
    services: google.services,
    receipts: receipts.store,
    calendarNames: { team: SHARED_CALENDAR },
    now: () => NOON,
  });
  sessions.push(reads);
  /** The requests sent, in order, as path and format. */
  const gets = () =>
    google.seen.map(({ url }) =>
      `${url.pathname.split("/me/")[1]} ${url.searchParams.get("format") ?? ""}`.trim(),
    );
  const revoke = () => writeGooglePolicy(root, granted({ status: "revoked" }));
  return { reads, google, gets, revoke };
}

/** The rows of an outcome that has them. */
function rows(outcome: PrivateReadOutcome) {
  if (outcome.status !== "ok") throw new Error(`refused ${outcome.code}`);
  return outcome.items;
}

/** The headers of a message's row. */
const headersOf = (id: string) => ({
  from: `Sender ${id} <${id}@example.net>`,
  subject: `subject of ${id}`,
  date: DATE,
});
const HANDLE = expect.stringMatching(/^h[A-Za-z0-9_-]{22}$/);
const search = (reads: PrivateReads, over: object = {}) =>
  reads.execute("mail_search", { query: "invoice", ...over });

describe("bob#478 stage 3b — the mail read tools", () => {
  it("offered: each tool needs its operations, and a thread needs threads.get", async () => {
    const mail = ["mail_search", "mail_read"];
    for (const [operations, tools, thread] of [
      [["messages.list", "messages.get", "threads.get"], mail, true],
      [["messages.list", "messages.get"], mail, false],
      [["messages.list", "threads.list", "threads.get"], [], false],
      [["messages.get", "threads.get"], [], false],
      [["events.list", "messages.list", "messages.get"], ["calendar_events", ...mail], false],
    ] as const) {
      const { reads } = await open({ policy: { operations } });
      expect(reads.tools.map(({ name }) => name)).toEqual([...tools]);
      const read = reads.tools.find(({ name }) => name === "mail_read");
      expect(JSON.stringify(read ?? {}).includes("whole_thread")).toBe(thread);
    }
  });

  it("search: the inbox, the query and the limit go out; rows come back in the list's order", async () => {
    const long = `${"x".repeat(299)}yz`;
    const mails: Mail[] = ["m1", "m2", "m3", "m4", "m5", "m6"].map((id) => ({ id }));
    mails[1] = { id: "m2", text: long };
    const { reads, google, gets } = await open({ reply: mailbox(mails) });
    const outcome = await search(reads);
    const excerpt = (id: string) => (id === "m2" ? long.slice(0, 300) : `text of ${id}`);
    const row = ({ id }: Mail) => {
      return { handle: HANDLE, fields: { ...headersOf(id), excerpt: excerpt(id) } };
    };
    expect(outcome).toEqual({ status: "ok", items: mails.slice(0, 3).map(row) });
    expect(new Set(rows(outcome).map(({ handle }) => handle)).size).toBe(3);
    expect(google.seen[0]?.url.origin).toBe("https://gmail.googleapis.com");
    expect([...(google.seen[0]?.url.searchParams ?? [])]).toEqual([
      ["q", "invoice"],
      ["maxResults", "3"],
      ["labelIds", "INBOX"],
      ["includeSpamTrash", "false"],
    ]);
    const each = ["m1", "m2", "m3"].map((id) => `messages/${id} full`);
    expect(gets()).toEqual(["messages", ...each]);

    const further = await open({ reply: mailbox(mails, { nextPageToken: "p2" }) });
    const two = await search(further.reads, { limit: 2 });
    expect(two).toEqual({ status: "ok", items: mails.slice(0, 2).map(row), more: true });
    expect(further.google.seen[0]?.url.searchParams.get("maxResults")).toBe("2");
    const none = await open({ reply: mailbox([]) });
    expect(await search(none.reads)).toEqual({ status: "ok", items: [] });
    // The 300th character is the first half of an emoji: the excerpt ends before it.
    const face = await open({
      reply: mailbox([{ id: "m1", text: `${"x".repeat(299)}\u{1F600}` }]),
    });
    expect(rows(await search(face.reads))[0]?.fields.excerpt).toBe("x".repeat(299));
  });

  it("search-arguments: a query or limit out of range, or an unknown operator, is refused before a request", async () => {
    for (const over of [
      { query: "" },
      { query: "x".repeat(201) },
      { limit: 0 },
      { limit: 6 },
      { limit: 1.5 },
      { label: "SENT" },
      { query: "in:sent invoice" },
    ]) {
      const { reads, google } = await open();
      expect(await search(reads, over), JSON.stringify(over)).toEqual(INVALID);
      expect(google.seen).toHaveLength(0);
      expect(reads.failed()).toBe(false);
    }
    const { reads } = await open();
    expect(rows(await search(reads, { query: "x".repeat(200) }))).toHaveLength(1);
  });

  it("three-searches: successful, failed and refused ones count; the fourth is refused and a read is not", async () => {
    const inbox = mailbox([{ id: "m1" }]);
    const { reads, google, gets } = await open({
      reply: (req) => (req.url.searchParams.get("q") === "down" ? { status: 400 } : inbox(req)),
    });
    // Arguments that do not fit the tool are no search.
    expect(await search(reads, { limit: 6 })).toEqual(INVALID);
    const [found] = rows(await search(reads));
    expect(await search(reads, { query: "down" })).toEqual(FAILED);
    expect(await search(reads, { query: "is:unread" })).toEqual(INVALID);
    const sent = google.seen.length;
    expect(await search(reads)).toEqual(LIMIT);
    expect(google.seen).toHaveLength(sent);
    expect(reads.failed()).toBe(false);
    expect(rows(await reads.execute("mail_read", { handle: found?.handle }))).toHaveLength(1);
    expect(gets().at(-1)).toBe("messages/m1 full");
  });
});

describe("bob#478 stage 3b — one message and its thread", () => {
  it("read: the whole text, and attachments by name, type and size, with no request for them", async () => {
    const text = `${"long ".repeat(100)}end`;
    const both = [leaf("text/plain", text), leaf("text/html", "<p>other form</p>")];
    const parts = [
      { mimeType: "multipart/alternative", filename: "", body: { size: 0 }, parts: both },
      attached("application/pdf", "invoice.pdf", 48_213),
      leaf("text/plain", "note body", "note.txt"),
      attached("image/png", "", 120),
    ];
    const { reads, gets } = await open({ reply: mailbox([{ id: "m1", parts }]) });
    const [found] = rows(await search(reads));
    expect(found).not.toHaveProperty("attachments");
    const { handle } = found ?? {};
    const whole = {
      handle,
      fields: { ...headersOf("m1"), text },
      attachments: [
        { filename: "invoice.pdf", mimeType: "application/pdf", size: 48_213 },
        { filename: "note.txt", mimeType: "text/plain", size: 9 },
        { filename: "", mimeType: "image/png", size: 120 },
      ],
    };
    for (const input of [{ handle }, { handle, whole_thread: false }]) {
      expect(await reads.execute("mail_read", input)).toEqual({ status: "ok", items: [whole] });
    }
    expect(gets()).toEqual(["messages", ...Array(3).fill("messages/m1 full")]);
  });

  it("thread: its messages in order, from the thread the search's read named, without another message read", async () => {
    const { reads, gets } = await open({
      reply: mailbox([{ id: "m3" }, { id: "m2", labels: ["SENT"] }, { id: "m1" }]),
    });
    const [found] = rows(await search(reads, { limit: 1 }));
    const whole = { handle: found?.handle, whole_thread: true };
    const row = (id: string) => ({ fields: { ...headersOf(id), text: `text of ${id}` } });
    const thread = { status: "ok", items: ["m1", "m2", "m3"].map(row) } as const;
    expect(await reads.execute("mail_read", whole)).toEqual(thread);
    expect(gets()).toEqual(["messages", "messages/m3 full", "threads/t1 full"]);

    // A message whose answer names no thread.
    const loose = await open({ reply: mailbox([{ id: "m1", thread: null }]) });
    const [alone] = rows(await search(loose.reads));
    expect(
      await loose.reads.execute("mail_read", { handle: alone?.handle, whole_thread: true }),
    ).toEqual(FAILED);
    expect(loose.gets()).toHaveLength(2);

    // A thread id that is not one, such as a path, is never asked for.
    const path = await open({ reply: mailbox([{ id: "m1", thread: "t1/../../../calendar" }]) });
    const [odd] = rows(await search(path.reads));
    expect(
      await path.reads.execute("mail_read", { handle: odd?.handle, whole_thread: true }),
    ).toEqual(FAILED);
    expect(path.google.seen).toHaveLength(2);
  });

  it("thread-not-granted: without threads.get, whole_thread is an invalid argument", async () => {
    const operations = ["messages.list", "messages.get"];
    const { reads, google } = await open({ policy: { operations } });
    const [found] = rows(await search(reads));
    const { handle } = found ?? {};
    const sent = google.seen.length;
    expect(await reads.execute("mail_read", { handle, whole_thread: true })).toEqual(INVALID);
    expect(google.seen).toHaveLength(sent);
    expect(rows(await reads.execute("mail_read", { handle }))).toHaveLength(1);
  });

  it("handles: a handle works only in its own reader, and only for its own kind", async () => {
    const event = { id: "e1", summary: "dentist" };
    const inbox = mailbox([{ id: "m1" }]);
    const reply = (req: SeenRequest) =>
      req.url.pathname.includes("/calendar/") ? { json: { items: [event] } } : inbox(req);
    const first = await open({ reply });
    const other = await open({ reply });
    const [mail] = rows(await search(first.reads));
    const [foreign] = rows(await search(other.reads));
    const window = { start: "2026-12-22T00:00:00Z", end: "2026-12-23T00:00:00Z" };
    const [day] = rows(await first.reads.execute("calendar_events", window));
    const sent = first.google.seen.length;
    for (const handle of [foreign?.handle, day?.handle, "m1", "hMISTYPED"]) {
      for (const whole_thread of [false, true]) {
        expect(await first.reads.execute("mail_read", { handle, whole_thread })).toEqual(INVALID);
      }
    }
    expect(await first.reads.execute("calendar_event", { handle: mail?.handle })).toEqual(INVALID);
    expect(first.google.seen).toHaveLength(sent);
    expect(first.reads.failed()).toBe(false);
  });
});

describe("bob#478 stage 3b — a text that is absent or cut", () => {
  it("unreadable: a message the decoder refuses keeps its row, from a metadata read, in a search, alone and in a thread", async () => {
    const mails = [{ id: "m1" }, { id: "m2", parts: UNREADABLE }, { id: "m3" }];
    const { reads, gets } = await open({ reply: mailbox(mails) });
    const found = rows(await search(reads));
    const bare = { fields: headersOf("m2"), note: "unreadable" };
    expect(found).toEqual([
      { handle: HANDLE, fields: { ...headersOf("m1"), excerpt: "text of m1" } },
      { handle: HANDLE, ...bare },
      { handle: HANDLE, fields: { ...headersOf("m3"), excerpt: "text of m3" } },
    ]);
    const each = ["m1 full", "m2 full", "m2 metadata", "m3 full"].map((get) => `messages/${get}`);
    expect(gets()).toEqual(["messages", ...each]);
    const { handle } = found[1] ?? {};
    expect(rows(await reads.execute("mail_read", { handle }))).toEqual([{ handle, ...bare }]);
    // The broker reads a thread as one: no text of it is there.
    const row = (id: string) => ({ fields: headersOf(id), note: "unreadable" });
    expect(rows(await reads.execute("mail_read", { handle, whole_thread: true }))).toEqual(
      ["m3", "m2", "m1"].map(row),
    );
    expect(gets().slice(-2)).toEqual(["threads/t1 full", "threads/t1 metadata"]);
  });

  it("limited: with too few bytes left in the turn, a row has its headers and says that a limit left the text out", async () => {
    const text = "x".repeat(MIN_TURN_BYTES);
    const { reads } = await open({
      reply: mailbox([{ id: "m1", text }, { id: "m2" }]),
      task: { decodedBytes: 2 * MIN_TURN_BYTES - 1 },
    });
    const found = rows(await search(reads));
    const row = (id: string) => ({ fields: headersOf(id), note: "limited" });
    expect(found).toEqual([
      { handle: HANDLE, fields: { ...headersOf("m1"), excerpt: text.slice(0, 300) } },
      { handle: HANDLE, ...row("m2") },
    ]);
    const { handle } = found[0] ?? {};
    expect(rows(await reads.execute("mail_read", { handle }))).toEqual([{ handle, ...row("m1") }]);
    expect(rows(await reads.execute("mail_read", { handle, whole_thread: true }))).toEqual(
      ["m2", "m1"].map(row),
    );
  });

  it("stopped: when the metadata read fails too, a search returns the rows so far and why it stopped, or the refusal", async () => {
    const inbox = mailbox([{ id: "m1" }, { id: "m2" }, { id: "m3" }]);
    const gone = (req: SeenRequest) =>
      req.url.pathname.endsWith("/m2") ? { status: 404 } : inbox(req);
    const first = { handle: HANDLE, fields: { ...headersOf("m1"), excerpt: "text of m1" } };
    // The list and the first message are the turn's two requests; or Gmail has no second message.
    for (const [setup, requests, stopped, code] of [
      [{ reply: inbox, task: { requests: 2 } }, 2, "limited", LIMIT],
      [{ reply: gone }, 4, "unreadable", undefined],
    ] as Array<[OpenOptions, number, string, object?]>) {
      const { reads, google } = await open(setup);
      const outcome = await search(reads);
      expect(outcome).toEqual({ status: "ok", items: [first], stopped });
      expect(google.seen).toHaveLength(requests);
      expect(reads.failed()).toBe(false);
      if (code === undefined) continue;
      const { handle } = rows(outcome)[0] ?? {};
      expect(await reads.execute("mail_read", { handle })).toEqual(code);
      expect(await reads.execute("mail_read", { handle, whole_thread: true })).toEqual(code);
      expect(await search(reads)).toEqual(code);
    }
    // The search stops before its first row: an empty result would say that there is none.
    const none = ({ url }: SeenRequest) => /m[12]$/.test(url.pathname);
    const nothing = await open({ reply: (req) => (none(req) ? { status: 404 } : inbox(req)) });
    expect(await search(nothing.reads)).toEqual({ ...FAILED, found: true });
    const spent = await open({ reply: inbox, task: { requests: 1 } });
    expect(await search(spent.reads)).toEqual({ ...LIMIT, found: true });
  });

  it("cut: a text the decoder cut says so in a search, alone and in a thread", async () => {
    const { reads } = await open({
      reply: mailbox([{ id: "m1", text: "y".repeat(1_001) }, { id: "m2" }]),
      task: { itemBytes: 1_000 },
    });
    const found = rows(await search(reads));
    expect(found.map(({ note }) => note)).toEqual(["cut", undefined]);
    const { handle } = found[0] ?? {};
    for (const whole_thread of [false, true]) {
      const read = rows(await reads.execute("mail_read", { handle, whole_thread }));
      expect(read.at(-1)).toMatchObject({ note: "cut", fields: { text: "y".repeat(1_000) } });
      expect(read.map(({ note }) => note)).toEqual(whole_thread ? [undefined, "cut"] : ["cut"]);
    }
  });

  it("not-published: a message the broker filters has no row, and a field the grant lacks is absent", async () => {
    const mails: Mail[] = [{ id: "m1" }, { id: "m2" }];
    const { reads } = await open({ reply: mailbox(mails) });
    const { handle } = rows(await search(reads))[0] ?? {};
    mails[0] = { id: "m1", labels: ["TRASH"] };
    expect(rows(await search(reads)).map(({ fields }) => fields.excerpt)).toEqual(["text of m2"]);
    expect(await reads.execute("mail_read", { handle })).toEqual(INVALID);
    const whole = { handle, whole_thread: true };
    expect(rows(await reads.execute("mail_read", whole))).toEqual([
      { fields: { ...headersOf("m2"), text: "text of m2" } },
    ]);
    mails[1] = { id: "m2", labels: ["TRASH"] };
    expect(await reads.execute("mail_read", whole)).toEqual(INVALID);

    const bare = await open({ policy: { fields: ["subject"] } });
    const items = [{ handle: HANDLE, fields: { subject: "subject of m1" } }];
    expect(await search(bare.reads)).toEqual({ status: "ok", items });
  });
});

describe("bob#478 stage 3b — the turn's authority", () => {
  it("authority: a grant revoked during any mail request ends the turn, with no row and no later request", async () => {
    const mails = [{ id: "m1" }, { id: "m2", parts: UNREADABLE }];
    for (const [at, whole_thread] of [
      ["messages", undefined],
      ["messages/m1 full", undefined],
      ["messages/m2 full", undefined],
      ["messages/m2 metadata", undefined],
      ["messages/m2 full", false],
      ["messages/m2 metadata", false],
      ["threads/t1 full", true],
      ["threads/t1 metadata", true],
    ] as const) {
      let armed = whole_thread === undefined;
      const reply = (req: SeenRequest) => {
        const last = ctx.gets().at(-1);
        if (armed && last === at) ctx.revoke();
        return mailbox(mails)(req);
      };
      const ctx = await open({ reply });
      let outcome = await search(ctx.reads);
      if (whole_thread !== undefined) {
        const { handle } = rows(outcome)[1] ?? {};
        armed = true;
        outcome = await ctx.reads.execute("mail_read", { handle, whole_thread });
      }
      expect(outcome, at).toEqual(UNAVAILABLE);
      expect(ctx.gets().at(-1), at).toBe(at);
      expect(ctx.reads.failed(), at).toBe(true);
      const sent = ctx.google.seen.length;
      expect(await search(ctx.reads), at).toEqual(UNAVAILABLE);
      expect(await ctx.reads.execute("mail_read", { handle: "h1" }), at).toEqual(UNAVAILABLE);
      expect(ctx.google.seen, at).toHaveLength(sent);
    }
  });

  it("receipts: one receipt of a mail read that cannot be written ends the turn, with no later request", async () => {
    const mails = [{ id: "m1" }, { id: "m2" }];
    for (const kind of ["intent", "result"]) {
      // The search's second receipt of this kind is the first message's; at its third, a row is there.
      for (const [nth, sent] of [
        [2, ["messages", "messages/m1 full"]],
        [3, ["messages", "messages/m1 full", "messages/m2 full"]],
        [4, ["messages", "messages/m1 full", "messages/m2 full", "messages/m1 full"]],
        [
          5,
          [
            "messages",
            "messages/m1 full",
            "messages/m2 full",
            "messages/m1 full",
            "threads/t1 full",
          ],
        ],
      ] as const) {
        let written = 0;
        const receipts = memoryReceipts(undefined, (receipt) => {
          if (receipt.kind !== kind) return;
          written += 1;
          if (written === nth) throw new Error("receipt store down");
        });
        const { reads, gets } = await open({ reply: mailbox(mails), receipts });
        const outcomes = [await search(reads)];
        for (const whole_thread of nth === 2 ? [] : [false, true].slice(0, nth - 3)) {
          const { handle } = rows(outcomes[0] as PrivateReadOutcome)[0] ?? {};
          outcomes.push(await reads.execute("mail_read", { handle, whole_thread }));
        }
        expect(outcomes.at(-1), `${kind} ${nth}`).toEqual(UNAVAILABLE);
        // An intent that is not written stops its request.
        const requests = kind === "intent" ? sent.slice(0, -1) : sent;
        expect(gets(), `${kind} ${nth}`).toEqual([...requests]);
        expect(reads.failed()).toBe(true);
        expect(await search(reads)).toEqual(UNAVAILABLE);
        expect(gets()).toHaveLength(requests.length);
      }
    }
  });

  it("closed: a search running when the reader closes reads no further message", async () => {
    const ctx = await open({
      reply: (req) => {
        if (ctx.gets().at(-1) === "messages/m1 full") ctx.reads.close();
        return mailbox([{ id: "m1" }, { id: "m2" }])(req);
      },
    });
    expect(await search(ctx.reads)).toEqual(UNAVAILABLE);
    expect(ctx.gets()).toEqual(["messages", "messages/m1 full"]);
  });
});

describe("bob#478 stage 3b — the broker's thread handle", () => {
  it("thread-handle: only a message this grant has read, under its own token, has one", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const { services } = fakeGoogle(mailbox([{ id: "m1" }]));
    const { admission, live } = admissionDouble(talkOrigin());
    const token = live.token as object;
    const receipts = memoryReceipts().store;
    const now = () => NOON;
    const grant = openGoogleGrant({ hostRoot, agent: AGENT, services, receipts, now });
    const list = await admittedDispatch(admission, grant, listOp({ labelIds: ["INBOX"] }));
    const handle = (list.status === "ok" && list.handles[0]) || "";
    expect(threadHandleFor(grant, handle, token)).toBeUndefined();
    await admittedDispatch(admission, grant, getOp(handle));
    expect(threadHandleFor(grant, handle, {})).toBeUndefined();
    expect(threadHandleFor(grant, "hMISTYPED", token)).toBeUndefined();
    const thread = threadHandleFor(grant, handle, token) as string;
    expect(thread).toEqual(HANDLE);
    expect(threadHandleFor(grant, thread, token)).toBeUndefined();
    // A thread's handle reads a thread and no message.
    const asMessage = await admittedDispatch(admission, grant, getOp(thread));
    expect(asMessage).toEqual({ status: "denied", code: "UNKNOWN_HANDLE" });
    const read = await admittedDispatch(admission, grant, getOp(thread, undefined, "threads"));
    expect(read.status).toBe("ok");
    expect(heldContent(grant, thread, token)?.kind).toBe("thread");
    closeGoogleGrant(grant);
    expect(threadHandleFor(grant, handle, token)).toBeUndefined();
  });
});
