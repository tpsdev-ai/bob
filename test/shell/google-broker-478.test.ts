// bob#478 stage 1: the read broker's denial matrix on a FAKE transport.
//
// Round 7's broker sentence, case by case: direct handlers, missing services,
// forged/stale origins, voice/run/cron callers, wrong account/calendar, ACL
// upgrades, freeBusyReader, deleted shares, write endpoints, Authority
// refusals, budgets, hostile cursors, oversized threads, concurrent pages,
// revocation mid-wait, restart-persistent counters and receipt failures.
// "Setup calling a read" and "cached-token bypass" need stage 2's setup closure
// and tokens, so they are stage 2's. "Renders no content" is asserted at the
// broker: a filtered message's content is never kept behind a handle.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admittedDispatch,
  bumpGrantEpoch,
  closeGoogleGrant,
  type GoogleGrant,
  type HeldContent,
  openGoogleGrant,
  reconcileReceipts,
} from "../../src/shell/google-broker/core.js";
import { authorizeAndDispatch } from "../../src/shell/google-broker/dispatch.js";
import { GrantJournal } from "../../src/shell/google-broker/journal.js";
import type { BrokerOperation } from "../../src/shell/google-broker/operations.js";
import {
  type GooglePolicy,
  googlePolicyPath,
  labelAliases,
  writeGooglePolicy,
} from "../../src/shell/google-broker/policy.js";
import { createTurnAdmission } from "../../src/shell/turn-admission.js";
import {
  ACCOUNT,
  AGENT,
  admissionDouble,
  b64url,
  basePolicy,
  DM,
  dmOrigin,
  eventsListOp,
  type FakeReply,
  fakeGoogle,
  getOp,
  gmailMessage,
  HUMAN,
  listOp,
  memoryReceipts,
  type SeenRequest,
  SHARED_CALENDAR,
  USER_LABEL_ID,
} from "./google-fake-478.js";

let hostRoot: string;
const opened: GoogleGrant[] = [];

beforeEach(() => {
  hostRoot = mkdtempSync(join(tmpdir(), "bob-478-broker-"));
});

afterEach(() => {
  for (const g of opened.splice(0)) closeGoogleGrant(g);
  rmSync(hostRoot, { recursive: true, force: true });
});

const LIST_REPLY: FakeReply = { json: { messages: [{ id: "m1" }, { id: "m2" }] } };
// A fixed clock: no test compares the fixture's expiry or a daily counter with the real one.
const now = () => new Date("2026-11-01T12:00:00Z");

function setup(
  opts: {
    policy?: Parameters<typeof basePolicy>[0];
    reply?: (req: SeenRequest) => FakeReply | Promise<FakeReply>;
    services?: "both" | "gmail-only";
    receipts?: ReturnType<typeof memoryReceipts>;
  } = {},
) {
  writeGooglePolicy(hostRoot, basePolicy(opts.policy));
  const google = fakeGoogle(opts.reply ?? (() => LIST_REPLY));
  const receipts = opts.receipts ?? memoryReceipts();
  const held = new Map<string, HeldContent>();
  const services =
    opts.services === "gmail-only" ? { gmail: google.services.gmail } : google.services;
  const grant = openGoogleGrant({
    hostRoot,
    agent: AGENT,
    services,
    receipts: receipts.store,
    held,
    now,
  });
  opened.push(grant);
  const { admission, live } = admissionDouble(dmOrigin());
  return { grant, google, receipts, held, admission, live };
}

const inbox = (extra: Record<string, unknown> = {}) => listOp({ labelIds: ["INBOX"], ...extra });

/**
 * Wait, bounded, until `reached()` holds while `pending` is still running. A
 * dispatch that settles first fails the test with its result, and the waits
 * are timers, so the test's own timeout can still fire.
 */
async function until(
  pending: Promise<unknown>,
  reached: () => boolean,
  what: string,
): Promise<void> {
  let settled: { value: unknown } | undefined;
  pending.then(
    (value) => {
      settled = { value };
    },
    (value) => {
      settled = { value };
    },
  );
  for (let i = 0; i < 2000; i += 1) {
    if (reached()) return;
    if (settled !== undefined) {
      throw new Error(`the dispatch settled before ${what}: ${JSON.stringify(settled.value)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`${what} was not reached`);
}

describe("bob#478 broker — callers and origins", () => {
  it("admittedDispatch with a run, cron, mail or voice origin denies, with zero transport calls", async () => {
    const t = setup();
    for (const origin of [
      { kind: "run" },
      { kind: "cron", job: "morning" },
      { kind: "mail", from: "peer-a" },
      { kind: "voice", speakerVerified: true, utteranceId: "u1", correlationId: "c1" },
      { kind: "discord", channelId: DM },
    ] as const) {
      t.live.origin = origin as never;
      expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
        status: "denied",
        code: "ORIGIN_NOT_ADMITTED",
      });
    }
    t.live.origin = undefined;
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "ORIGIN_NOT_ADMITTED",
    });
    expect(t.google.seen).toEqual([]);
  });

  it("discord-dm without a live token denies", async () => {
    const t = setup();
    t.live.token = undefined;
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "NO_LIVE_ADMISSION",
    });
    expect(t.google.seen).toEqual([]);
  });

  it("wrong-principal and wrong-channel origins deny", async () => {
    const t = setup();
    t.live.origin = dmOrigin({ principalId: "333333333333333333" });
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "WRONG_PRINCIPAL",
    });
    t.live.origin = dmOrigin({ channelId: "444444444444444444" });
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "WRONG_CHANNEL",
    });
    expect(t.google.seen).toEqual([]);
    // The right principal in the right DM reads.
    t.live.origin = dmOrigin();
    expect((await admittedDispatch(t.admission, t.grant, inbox())).status).toBe("ok");
  });

  it("a real turn admission: a live guild discord token and a settled token both deny", async () => {
    const t = setup();
    const admission = createTurnAdmission({ log: () => {} });
    const results: unknown[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late: Promise<unknown[]> | undefined;
    const session = {
      async prompt() {
        results.push(await admittedDispatch(admission, t.grant, inbox()));
        // A task that inherits this turn's context, resumed after the turn settles.
        late = gate.then(async () => [
          admission.readAdmittedOrigin(),
          admission.activeAdmission(),
          await admittedDispatch(admission, t.grant, inbox()),
        ]);
      },
      subscribe: () => () => {},
      dispose() {},
      waitForIdle: async () => {},
    };
    admission.bind(session as never);
    await admission.admitTurn({ kind: "discord", channelId: DM }, "hello");
    expect(results).toEqual([{ status: "denied", code: "ORIGIN_NOT_ADMITTED" }]);
    release();
    expect(await late).toEqual([
      undefined,
      undefined,
      { status: "denied", code: "ORIGIN_NOT_ADMITTED" },
    ]);
    // And the real admission refuses to admit a discord-dm turn at all (no producer).
    await expect(admission.admitTurn(dmOrigin(), "hi")).rejects.toThrow(
      /discord-dm turn has no producer/,
    );
    expect(t.google.seen).toEqual([]);
    admission.close();
  });
});

describe("bob#478 broker — Authority", () => {
  it("write endpoints deny before transport", async () => {
    const t = setup();
    for (const op of [
      { method: "POST", path: "/gmail/v1/users/me/messages/send" },
      { method: "POST", path: "/gmail/v1/users/me/drafts" },
      { method: "DELETE", path: "/gmail/v1/users/me/messages/h1" },
      { method: "PATCH", path: "/calendar/v3/calendars/calendar1/events/e1" },
      { method: "PUT", path: "/gmail/v1/users/me/messages" },
      { method: "post", path: "/gmail/v1/users/me/messages" },
    ]) {
      expect(await admittedDispatch(t.admission, t.grant, op)).toEqual({
        status: "denied",
        code: "WRITE_ENDPOINT",
      });
    }
    for (const path of [
      "/gmail/v1/users/me/messages/h1/modify",
      "/gmail/v1/users/me/messages/h1/trash",
      "/gmail/v1/users/me/messages/h1/attachments/a1",
      "/gmail/v1/users/other/messages",
      "/calendar/v3/calendars/calendar1/acl",
      "/calendar/v3/freeBusy",
    ]) {
      expect(await admittedDispatch(t.admission, t.grant, { method: "GET", path })).toEqual({
        status: "denied",
        code: "UNKNOWN_OPERATION",
      });
    }
    expect(t.google.seen).toEqual([]);
  });

  it("Authority refusals: an extra or out-of-grammar parameter denies before transport", async () => {
    const t = setup();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ labelIds: ["INBOX"], pageToken: "p" }, "INVALID_PARAMETER"],
      [{ labelIds: ["INBOX"], fields: "*" }, "INVALID_PARAMETER"],
      [{ labelIds: ["INBOX"], includeSpamTrash: true }, "INVALID_PARAMETER"],
      [{ labelIds: ["INBOX"], maxResults: 51 }, "INVALID_PARAMETER"],
      [{ labelIds: ["INBOX"], q: "x".repeat(513) }, "QUERY_REFUSED"],
    ];
    for (const [query, code] of cases) {
      expect(await admittedDispatch(t.admission, t.grant, listOp(query))).toEqual({
        status: "denied",
        code,
      });
    }
    const listed = await admittedDispatch(t.admission, t.grant, inbox());
    if (listed.status !== "ok") throw new Error("list failed");
    const handle = listed.handles[0] as string;
    const before = t.google.seen.length;
    for (const query of [
      { format: "raw" },
      { format: "full", metadataHeaders: ["From"] },
      { metadataHeaders: ["From"] },
      { format: "metadata", metadataHeaders: ["X-Secret"] },
      { format: "full", alt: "media" },
    ]) {
      expect(await admittedDispatch(t.admission, t.grant, getOp(handle, query))).toEqual({
        status: "denied",
        code: "INVALID_PARAMETER",
      });
    }
    expect(t.google.seen.length).toBe(before);
  });

  it("derived: in:, label:, has: and an unparsable q refuse before transport", async () => {
    const t = setup();
    for (const q of [
      "in:spam",
      "label:Secret",
      "has:attachment",
      "is:unread",
      "IN:trash",
      "-in:inbox",
      '"open quote',
      "(from:a)",
      "from:",
      "subject:a:b",
    ]) {
      expect(await admittedDispatch(t.admission, t.grant, inbox({ q }))).toEqual({
        status: "denied",
        code: "QUERY_REFUSED",
      });
    }
    expect(t.google.seen).toEqual([]);
    for (const q of [
      "from:sender-a@example.net",
      'subject:"quarterly report" invoice',
      "after:2026/11/01 before:2026-11-08",
    ]) {
      expect((await admittedDispatch(t.admission, t.grant, inbox({ q }))).status).toBe("ok");
    }
  });

  it("a messages.list or threads.list with no labelIds, or with a user label and no INBOX, refuses before transport", async () => {
    const t = setup();
    for (const which of ["messages", "threads"] as const) {
      for (const query of [{}, { labelIds: [] }, { labelIds: ["label1"] }]) {
        expect(await admittedDispatch(t.admission, t.grant, listOp(query, which))).toEqual({
          status: "denied",
          code: "INBOX_REQUIRED",
        });
      }
    }
    expect(t.google.seen).toEqual([]);
  });

  it("labelIds=[DRAFT] refuses before transport (and each reserved label, on both lists)", async () => {
    const t = setup();
    for (const which of ["messages", "threads"] as const) {
      for (const label of ["DRAFT", "SPAM", "TRASH", "CHAT", "SENT", "draft"]) {
        for (const labelIds of [[label], ["INBOX", label]]) {
          expect(await admittedDispatch(t.admission, t.grant, listOp({ labelIds }, which))).toEqual(
            {
              status: "denied",
              code: "RESERVED_LABEL",
            },
          );
        }
      }
    }
    expect(t.google.seen).toEqual([]);
  });

  it("derived: the fake transport receives the stored label ID for an alias; the alias table holds alias and ratified name only", async () => {
    const t = setup();
    expect(labelAliases(basePolicy())).toEqual([
      { alias: "INBOX", name: "Inbox" },
      { alias: "label1", name: "Receipts" },
    ]);
    for (const entry of labelAliases(basePolicy()))
      expect(Object.keys(entry).sort()).toEqual(["alias", "name"]);
    expect(
      (await admittedDispatch(t.admission, t.grant, inbox({ labelIds: ["INBOX", "label1"] })))
        .status,
    ).toBe("ok");
    const sent = t.google.seen[0]?.url.searchParams;
    expect(sent?.getAll("labelIds")).toEqual(["INBOX", USER_LABEL_ID]);
    expect(sent?.get("includeSpamTrash")).toBe("false");
    // An alias the grant does not hold is not a label at all.
    expect(
      await admittedDispatch(t.admission, t.grant, inbox({ labelIds: ["INBOX", "label2"] })),
    ).toEqual({
      status: "denied",
      code: "UNKNOWN_LABEL",
    });
    expect(
      await admittedDispatch(t.admission, t.grant, inbox({ labelIds: ["INBOX", USER_LABEL_ID] })),
    ).toEqual({
      status: "denied",
      code: "UNKNOWN_LABEL",
    });
  });

  it("derived: a probe operation through admittedDispatch denies", async () => {
    const t = setup();
    for (const path of [
      "/gmail/v1/users/me/profile",
      "/gmail/v1/users/me/labels",
      "/calendar/v3/users/me/calendarList/calendar1",
    ]) {
      expect(await admittedDispatch(t.admission, t.grant, { method: "GET", path })).toEqual({
        status: "denied",
        code: "PROBE_NOT_ADMITTED",
      });
    }
    expect(t.google.seen).toEqual([]);
  });

  it("an operation the grant does not hold, and an unknown operation, deny", async () => {
    const t = setup({ policy: { operations: ["messages.list"] } });
    expect(await admittedDispatch(t.admission, t.grant, inbox({}))).toMatchObject({ status: "ok" });
    expect(
      await admittedDispatch(t.admission, t.grant, listOp({ labelIds: ["INBOX"] }, "threads")),
    ).toEqual({
      status: "denied",
      code: "OPERATION_NOT_GRANTED",
    });
    expect(
      await admittedDispatch(t.admission, t.grant, {
        method: "GET",
        path: "/gmail/v1/users/me/history",
      }),
    ).toEqual({
      status: "denied",
      code: "UNKNOWN_OPERATION",
    });
    expect(await admittedDispatch(t.admission, t.grant, "messages.list" as never)).toEqual({
      status: "denied",
      code: "UNKNOWN_OPERATION",
    });
  });

  it("missing services deny", async () => {
    const t = setup({ services: "gmail-only" });
    expect(await admittedDispatch(t.admission, t.grant, eventsListOp("calendar1"))).toEqual({
      status: "denied",
      code: "SERVICE_MISSING",
    });
    expect(t.google.seen).toEqual([]);
  });

  it("malformed policy denies: an unknown key, an origins key, unparsable JSON", async () => {
    const t = setup();
    const path = googlePolicyPath(hostRoot, AGENT);
    for (const text of [
      JSON.stringify({ ...basePolicy(), extra: 1 }),
      JSON.stringify({ ...basePolicy(), origins: ["run"] }),
      "{not json",
    ]) {
      writeFileSync(path, text);
      expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
        status: "denied",
        code: "POLICY_INVALID",
      });
    }
    expect(t.google.seen).toEqual([]);
  });

  it("direct handlers: authorizeAndDispatch validates the request itself and builds no transport for an invalid one", async () => {
    const google = fakeGoogle(() => LIST_REPLY);
    for (const request of [
      {
        name: "messages.list",
        path: "/gmail/v1/users/me/messages",
        query: [
          ["labelIds", "DRAFT"],
          ["includeSpamTrash", "false"],
        ],
      },
      {
        name: "messages.list",
        path: "/gmail/v1/users/me/messages",
        query: [["labelIds", "INBOX"]],
      },
      {
        name: "messages.list",
        path: "/gmail/v1/users/me/messages/send",
        query: [["includeSpamTrash", "false"]],
      },
      { name: "messages.get", path: "/gmail/v1/users/me/messages/m1", query: [["format", "raw"]] },
      {
        name: "messages.get",
        path: "/gmail/v1/users/me/messages/m1",
        query: [
          ["format", "full"],
          ["metadataHeaders", "From"],
        ],
      },
      { name: "drafts.create", path: "/gmail/v1/users/me/drafts", query: [] },
    ]) {
      expect(await authorizeAndDispatch(google.services, request as never)).toEqual({
        kind: "denied",
        code: "INVALID_REQUEST",
      });
    }
    expect(google.builds()).toBe(0);
    expect(google.seen).toEqual([]);
  });

  it("derived: a 3xx from the fake refuses, and the request asked for redirect: error", async () => {
    const t = setup({ reply: () => ({ status: 302, json: {} }) });
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "REDIRECT_REFUSED",
    });
    expect(t.google.seen.length).toBe(1);
    expect(t.google.seen[0]?.redirect).toBe("error");
    expect(t.google.seen[0]?.method).toBe("GET");
  });
});

describe("bob#478 broker — content filter and no content to the caller", () => {
  it("a thread containing a message with SPAM or DRAFT keeps no content for it", async () => {
    const t = setup({
      reply: (req) =>
        req.url.pathname.endsWith("/threads")
          ? { json: { threads: [{ id: "t1", snippet: "snippet-secret" }] } }
          : {
              json: {
                id: "t1",
                messages: [
                  gmailMessage("a1", ["INBOX"], { body: "kept-body" }),
                  gmailMessage("a2", ["INBOX", "SPAM"], { body: "spam-body" }),
                  gmailMessage("a3", ["DRAFT"], { body: "draft-body" }),
                  gmailMessage("a4", ["SENT"], { body: "own-reply-body" }),
                  gmailMessage("a5", ["CHAT"], { body: "chat-body" }),
                ],
              },
            },
    });
    const listed = await admittedDispatch(
      t.admission,
      t.grant,
      listOp({ labelIds: ["INBOX"] }, "threads"),
    );
    if (listed.status !== "ok") throw new Error("list failed");
    const thread = listed.handles[0] as string;
    const read = await admittedDispatch(
      t.admission,
      t.grant,
      getOp(thread, { format: "full" }, "threads"),
    );
    expect(read).toMatchObject({ status: "ok", counts: { items: 5, filtered: 3 } });
    const held = JSON.stringify(t.held.get(thread));
    expect(held).toContain("kept-body");
    expect(held).toContain("own-reply-body");
    for (const absent of ["spam-body", "draft-body", "chat-body", "snippet-secret"]) {
      expect(held).not.toContain(absent);
    }
    expect(t.held.size).toBeGreaterThan(0);
    closeGoogleGrant(t.grant);
    expect(t.held.size).toBe(0);
  });

  it("a threads.get member's attachmentId parts are held as metadata only, never fetched; the rest of the thread is kept", async () => {
    const t = setup({
      reply: (req) =>
        req.url.pathname.endsWith("/threads")
          ? { json: { threads: [{ id: "providerThread0001" }] } }
          : {
              json: {
                id: "providerThread0001",
                messages: [
                  {
                    id: "providerMsg0001",
                    labelIds: ["INBOX"],
                    payload: {
                      mimeType: "multipart/mixed",
                      headers: [{ name: "Subject", value: "with attachments" }],
                      parts: [
                        {
                          mimeType: "text/plain",
                          filename: "",
                          body: { size: 9, data: b64url("see these") },
                        },
                        {
                          mimeType: "application/pdf",
                          filename: "report.pdf",
                          body: { size: 65536, attachmentId: "providerAttachment0001" },
                        },
                        {
                          mimeType: "text/plain",
                          filename: "",
                          body: { size: 40000, attachmentId: "providerAttachment0002" },
                        },
                      ],
                    },
                  },
                  gmailMessage("providerMsg0002", ["INBOX"], { body: "second-member-body" }),
                ],
              },
            },
    });
    const listed = await admittedDispatch(
      t.admission,
      t.grant,
      listOp({ labelIds: ["INBOX"] }, "threads"),
    );
    if (listed.status !== "ok") throw new Error("list failed");
    const thread = listed.handles[0] as string;
    expect(
      await admittedDispatch(t.admission, t.grant, getOp(thread, { format: "full" }, "threads")),
    ).toMatchObject({
      status: "ok",
      counts: { items: 2, filtered: 0 },
    });
    const held = t.held.get(thread) as Extract<HeldContent, { kind: "thread" }>;
    const [first, second] = held.members as Array<Extract<HeldContent, { kind: "message" }>>;
    expect(first?.text).toBe("see these");
    expect(first?.parts).toEqual([
      { filename: "report.pdf", mimeType: "application/pdf", size: 65536 },
      { filename: "", mimeType: "text/plain", size: 40000 },
    ]);
    expect(second?.text).toBe("second-member-body");
    expect(JSON.stringify(held)).not.toContain("providerAttachment");
    expect(t.google.seen.map((r) => r.url.pathname)).toEqual([
      "/gmail/v1/users/me/threads",
      "/gmail/v1/users/me/threads/providerThread0001",
    ]);
  });

  it("a single-message read whose labels now hold TRASH keeps no content", async () => {
    let labels = ["INBOX"];
    const t = setup({
      reply: (req) =>
        req.url.pathname.endsWith("/messages")
          ? LIST_REPLY
          : { json: gmailMessage("m1", labels, { body: "the-body" }) },
    });
    const listed = await admittedDispatch(t.admission, t.grant, inbox());
    if (listed.status !== "ok") throw new Error("list failed");
    const handle = listed.handles[0] as string;
    expect(await admittedDispatch(t.admission, t.grant, getOp(handle))).toMatchObject({
      status: "ok",
      counts: { filtered: 0 },
    });
    expect(JSON.stringify(t.held.get(handle))).toContain("the-body");
    labels = ["INBOX", "TRASH"];
    const again = await admittedDispatch(t.admission, t.grant, getOp(handle));
    expect(again).toMatchObject({ status: "ok", handles: [], counts: { filtered: 1 } });
    expect(t.held.has(handle)).toBe(false);
  });

  it("derived: admittedDispatch returns no content-derived byte", async () => {
    const t = setup({
      reply: (req) =>
        req.url.pathname.endsWith("/messages")
          ? {
              json: {
                messages: [{ id: "providerMsg0001", threadId: "provider-thread-77" }],
                nextPageToken: "provider-page-token",
              },
            }
          : {
              json: gmailMessage("providerMsg0001", ["INBOX", USER_LABEL_ID], {
                subject: "Top secret subject",
                body: "secret body",
              }),
            },
    });
    const listed = await admittedDispatch(
      t.admission,
      t.grant,
      inbox({ q: "from:sender-a@example.net" }),
    );
    if (listed.status !== "ok") throw new Error("list failed");
    const read = await admittedDispatch(t.admission, t.grant, getOp(listed.handles[0] as string));
    // The read succeeded and the broker holds the body, so the scans below are of a real read.
    expect(read.status).toBe("ok");
    expect(JSON.stringify(t.held.get(listed.handles[0] as string))).toContain("secret body");
    const out = JSON.stringify([listed, read]);
    for (const forbidden of [
      "providerMsg0001",
      "provider-thread-77",
      "provider-page-token",
      "Top secret subject",
      "secret body",
      "sender-a@example.net",
      USER_LABEL_ID,
      ACCOUNT,
    ]) {
      expect(out).not.toContain(forbidden);
    }
    // And no receipt holds one either.
    const receipts = JSON.stringify(t.receipts.written);
    for (const forbidden of [
      "providerMsg0001",
      "provider-page-token",
      "secret",
      "sender-a",
      USER_LABEL_ID,
      ACCOUNT,
    ]) {
      expect(receipts).not.toContain(forbidden);
    }
  });

  it("a 64 KiB attachment in a full read is held as metadata only", async () => {
    const attachment = Buffer.alloc(64 * 1024, 0x41);
    const t = setup({
      reply: (req) =>
        req.url.pathname.endsWith("/messages")
          ? LIST_REPLY
          : {
              json: {
                id: "m1",
                labelIds: ["INBOX"],
                payload: {
                  mimeType: "multipart/mixed",
                  headers: [{ name: "Subject", value: "with attachment" }],
                  parts: [
                    {
                      mimeType: "text/plain",
                      filename: "",
                      body: { size: 5, data: b64url("hello") },
                    },
                    {
                      mimeType: "application/pdf",
                      filename: "report.pdf",
                      body: { size: attachment.length, data: b64url(attachment) },
                    },
                  ],
                },
              },
            },
    });
    const listed = await admittedDispatch(t.admission, t.grant, inbox());
    if (listed.status !== "ok") throw new Error("list failed");
    const handle = listed.handles[0] as string;
    expect((await admittedDispatch(t.admission, t.grant, getOp(handle))).status).toBe("ok");
    const held = t.held.get(handle) as Extract<HeldContent, { kind: "message" }>;
    expect(held.text).toBe("hello");
    expect(held.parts).toEqual([
      { filename: "report.pdf", mimeType: "application/pdf", size: 65536 },
    ]);
    expect(JSON.stringify(held)).not.toContain("AAAA");
  });
});

describe("bob#478 broker — oversized input, budgets and cursors", () => {
  it("oversized threads: a response over 1 MiB aborts before any parse", async () => {
    let pulled = 0;
    let returned = false;
    const t = setup({
      reply: (req) =>
        req.url.pathname.endsWith("/threads")
          ? { json: { threads: [{ id: "t1" }] } }
          : {
              body: (async function* () {
                try {
                  for (let i = 0; i < 64; i += 1) {
                    pulled += 1;
                    yield new Uint8Array(64 * 1024).fill(0x20);
                  }
                  yield new TextEncoder().encode("this would not parse");
                } finally {
                  returned = true;
                }
              })(),
            },
    });
    const listed = await admittedDispatch(
      t.admission,
      t.grant,
      listOp({ labelIds: ["INBOX"] }, "threads"),
    );
    if (listed.status !== "ok") throw new Error("list failed");
    expect(
      await admittedDispatch(
        t.admission,
        t.grant,
        getOp(listed.handles[0] as string, { format: "full" }, "threads"),
      ),
    ).toEqual({
      status: "denied",
      code: "RESPONSE_TOO_LARGE",
    });
    expect(pulled).toBe(17);
    expect(returned).toBe(true);
  });

  it("budgets: thread members count against the item maximum the grant narrows", async () => {
    const t = setup({
      policy: {
        limits: {
          task: { items: 4 },
          daily: { requests: 100, items: 100, decodedBytes: 1_000_000 },
        },
      },
      reply: (req) =>
        req.url.pathname.endsWith("/threads")
          ? { json: { threads: [{ id: "t1" }] } }
          : {
              json: {
                id: "t1",
                messages: ["a", "b", "c", "d"].map((id) => gmailMessage(id, ["INBOX"])),
              },
            },
    });
    const listed = await admittedDispatch(
      t.admission,
      t.grant,
      listOp({ labelIds: ["INBOX"], maxResults: 50 }, "threads"),
    );
    if (listed.status !== "ok") throw new Error("list failed");
    expect(t.google.seen[0]?.url.searchParams.get("maxResults")).toBe("4");
    // 1 listed thread + 4 members > 4.
    expect(
      await admittedDispatch(
        t.admission,
        t.grant,
        getOp(listed.handles[0] as string, { format: "full" }, "threads"),
      ),
    ).toEqual({
      status: "denied",
      code: "BUDGET_EXHAUSTED",
    });
  });

  it("budgets: retries count as requests", async () => {
    let calls = 0;
    const reply = () => {
      calls += 1;
      return calls === 1 ? { status: 503 } : LIST_REPLY;
    };
    const t = setup({ reply });
    const ok = await admittedDispatch(t.admission, t.grant, inbox());
    expect(ok).toMatchObject({ status: "ok", counts: { requests: 2 } });
    expect(t.google.seen.length).toBe(2);

    for (const g of opened.splice(0)) closeGoogleGrant(g);
    rmSync(hostRoot, { recursive: true, force: true });
    hostRoot = mkdtempSync(join(tmpdir(), "bob-478-broker-"));
    calls = 0;
    const narrow = setup({
      reply,
      policy: {
        limits: {
          task: { requests: 1 },
          daily: { requests: 100, items: 100, decodedBytes: 1_000_000 },
        },
      },
    });
    expect(await admittedDispatch(narrow.admission, narrow.grant, inbox())).toEqual({
      status: "denied",
      code: "BUDGET_EXHAUSTED",
    });
    expect(narrow.google.seen.length).toBe(1);
  });

  it("budgets: a fourth page denies (task maximum 3 pages)", async () => {
    let n = 0;
    const t = setup({
      reply: () => {
        n += 1;
        return { json: { messages: [{ id: `m${n}` }], nextPageToken: `p${n}` } };
      },
    });
    let page = await admittedDispatch(t.admission, t.grant, inbox({ maxResults: 1 }));
    for (let i = 0; i < 2; i += 1) {
      if (page.status !== "ok" || page.cursor === undefined) throw new Error("no cursor");
      expect(t.google.seen.at(-1)?.url.searchParams.get("pageToken") ?? null).toBe(
        i === 0 ? null : `p${i}`,
      );
      page = await admittedDispatch(
        t.admission,
        t.grant,
        inbox({ maxResults: 1, cursor: page.cursor }),
      );
    }
    expect(page).toMatchObject({ status: "ok", counts: { pages: 3 } });
    if (page.status !== "ok" || page.cursor === undefined) throw new Error("no cursor");
    expect(
      await admittedDispatch(t.admission, t.grant, inbox({ maxResults: 1, cursor: page.cursor })),
    ).toEqual({
      status: "denied",
      code: "BUDGET_EXHAUSTED",
    });
    expect(t.google.seen.length).toBe(3);
  });

  it("restart-persistent counters: the daily request limit holds across a broker restart", async () => {
    const t = setup({
      policy: { limits: { task: {}, daily: { requests: 2, items: 100, decodedBytes: 1_000_000 } } },
    });
    expect((await admittedDispatch(t.admission, t.grant, inbox())).status).toBe("ok");
    expect((await admittedDispatch(t.admission, t.grant, inbox())).status).toBe("ok");
    closeGoogleGrant(t.grant);
    const google = fakeGoogle(() => LIST_REPLY);
    const reopened = openGoogleGrant({
      hostRoot,
      agent: AGENT,
      services: google.services,
      receipts: memoryReceipts().store,
      now,
    });
    opened.push(reopened);
    const fresh = admissionDouble(dmOrigin());
    expect(await admittedDispatch(fresh.admission, reopened, inbox())).toEqual({
      status: "denied",
      code: "DAILY_LIMIT",
    });
    expect(google.seen).toEqual([]);
  });

  it("hostile cursors deny: forged, reused, other parameters, another admission, another operation", async () => {
    const t = setup({
      reply: () => ({
        json: { messages: [{ id: "m1" }], threads: [{ id: "t1" }], nextPageToken: "p1" },
      }),
    });
    const first = await admittedDispatch(t.admission, t.grant, inbox({ q: "invoice" }));
    if (first.status !== "ok" || first.cursor === undefined) throw new Error("no cursor");
    const cursor = first.cursor;
    const denied = { status: "denied", code: "HOSTILE_CURSOR" };
    expect(
      await admittedDispatch(t.admission, t.grant, inbox({ q: "invoice", cursor: "cForged" })),
    ).toEqual(denied);
    expect(await admittedDispatch(t.admission, t.grant, inbox({ q: "receipt", cursor }))).toEqual(
      denied,
    );
    expect(
      await admittedDispatch(
        t.admission,
        t.grant,
        listOp({ labelIds: ["INBOX"], q: "invoice", cursor }, "threads"),
      ),
    ).toEqual(denied);
    const other = admissionDouble(dmOrigin(), {});
    expect(
      await admittedDispatch(other.admission, t.grant, inbox({ q: "invoice", cursor })),
    ).toEqual(denied);
    // The rightful continuation still works once, then the cursor is spent.
    expect(
      (await admittedDispatch(t.admission, t.grant, inbox({ q: "invoice", cursor }))).status,
    ).toBe("ok");
    expect(await admittedDispatch(t.admission, t.grant, inbox({ q: "invoice", cursor }))).toEqual(
      denied,
    );
  });

  it("concurrent pages: two continuations of one cursor at once — one reads, one denies", async () => {
    const t = setup({ reply: () => ({ json: { messages: [{ id: "m1" }], nextPageToken: "p1" } }) });
    const first = await admittedDispatch(t.admission, t.grant, inbox());
    if (first.status !== "ok" || first.cursor === undefined) throw new Error("no cursor");
    const before = t.google.seen.length;
    const results = await Promise.all([
      admittedDispatch(t.admission, t.grant, inbox({ cursor: first.cursor })),
      admittedDispatch(t.admission, t.grant, inbox({ cursor: first.cursor })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["denied", "ok"]);
    expect(results.find((r) => r.status === "denied")).toEqual({
      status: "denied",
      code: "HOSTILE_CURSOR",
    });
    expect(t.google.seen.length - before).toBe(1);
  });
});

describe("bob#478 broker — revocation, account, calendars, expiry", () => {
  it("revocation mid-wait: an epoch bump while a fake call is pending discards its result", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = setup({
      reply: async () => {
        await gate;
        return LIST_REPLY;
      },
    });
    const pending = admittedDispatch(t.admission, t.grant, inbox());
    await until(pending, () => t.google.seen.length > 0, "the transport call");
    await bumpGrantEpoch(t.grant);
    release();
    expect(await pending).toEqual({ status: "denied", code: "GRANT_STALE" });
    expect(t.held.size).toBe(0);
    // Every later call under the old grant is refused too.
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "GRANT_STALE",
    });
    expect(t.google.seen.length).toBe(1);
  });

  it("revocation mid-wait: a grant revision change while a fake call is pending discards its result", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = setup({
      reply: async () => {
        await gate;
        return LIST_REPLY;
      },
    });
    const pending = admittedDispatch(t.admission, t.grant, inbox());
    await until(pending, () => t.google.seen.length > 0, "the transport call");
    writeGooglePolicy(hostRoot, basePolicy({ revision: 2 }));
    release();
    expect(await pending).toEqual({ status: "denied", code: "GRANT_STALE" });
  });

  it("wrong account denies: the policy now names another account", async () => {
    const t = setup();
    writeGooglePolicy(hostRoot, basePolicy({ account: "agent-b@example.com" }));
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "GRANT_STALE",
    });
    expect(t.google.seen).toEqual([]);
  });

  it("an expired grant denies", async () => {
    const t = setup({ policy: { expiresAt: "2020-01-01T00:00:00Z" } });
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "GRANT_EXPIRED",
    });
  });

  it("wrong calendar, ACL upgrades, freeBusyReader and deleted shares deny before any event call", async () => {
    const t = setup({ reply: () => ({ json: { items: [{ id: "ev1", summary: "standup" }] } }) });
    expect(await admittedDispatch(t.admission, t.grant, eventsListOp("calendar9"))).toEqual({
      status: "denied",
      code: "UNKNOWN_CALENDAR",
    });
    expect(
      await admittedDispatch(
        t.admission,
        t.grant,
        eventsListOp(SHARED_CALENDAR.replace(/[@.]/g, "")),
      ),
    ).toEqual({
      status: "denied",
      code: "UNKNOWN_CALENDAR",
    });
    const ok = await admittedDispatch(t.admission, t.grant, eventsListOp("calendar2"));
    expect(ok.status).toBe("ok");
    expect(t.google.seen[0]?.url.pathname).toBe(
      `/calendar/v3/calendars/${encodeURIComponent(SHARED_CALENDAR)}/events`,
    );
    expect(t.google.seen[0]?.url.searchParams.get("singleEvents")).toBe("true");
    const calls = t.google.seen.length;
    for (const change of [
      { id: SHARED_CALENDAR, role: "share", accessRole: "writer", deleted: false },
      { id: SHARED_CALENDAR, role: "share", accessRole: "owner", deleted: false },
      { id: SHARED_CALENDAR, role: "share", accessRole: "freeBusyReader", deleted: false },
      { id: SHARED_CALENDAR, role: "share", accessRole: "reader", deleted: true },
    ]) {
      writeFileSync(
        googlePolicyPath(hostRoot, AGENT),
        JSON.stringify({ ...basePolicy(), calendars: [basePolicy().calendars[0], change] }),
      );
      expect(await admittedDispatch(t.admission, t.grant, eventsListOp("calendar2"))).toEqual({
        status: "denied",
        code: "POLICY_INVALID",
      });
    }
    expect(t.google.seen.length).toBe(calls);
  });

  it("a policy rewrite at the same revision that drops the operation, between a 503 and the retry, refuses the retry", async () => {
    const t = setup({
      reply: () => {
        writeGooglePolicy(hostRoot, basePolicy({ operations: ["threads.list"] }));
        return { status: 503 };
      },
    });
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "OPERATION_NOT_GRANTED",
    });
    expect(t.google.seen.length).toBe(1);
  });

  it("a pending reconciliation that appears between attempts refuses the retry, with no further transport call", async () => {
    const receipts = memoryReceipts();
    receipts.state.failKinds.add("result");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = setup({
      receipts,
      reply: async (req) => {
        if (req.url.searchParams.get("q") !== "first") return LIST_REPLY;
        await gate;
        return { status: 503 };
      },
    });
    const pending = admittedDispatch(t.admission, t.grant, inbox({ q: "first" }));
    await until(pending, () => t.google.seen.length > 0, "the transport call");
    // Another read finishes meanwhile, and its result receipt fails.
    expect(await admittedDispatch(t.admission, t.grant, inbox({ q: "second" }))).toEqual({
      status: "denied",
      code: "RECONCILIATION_PENDING",
    });
    release();
    expect(await pending).toEqual({ status: "denied", code: "RECONCILIATION_PENDING" });
    expect(t.google.seen.map((r) => r.url.searchParams.get("q"))).toEqual(["first", "second"]);
  });

  it("a grant's narrowed queryChars and windowDays refuse, with zero transport calls", async () => {
    const t = setup({
      policy: {
        limits: { task: { queryChars: 16, windowDays: 7 }, daily: basePolicy().limits.daily },
      },
      reply: () => ({ json: { items: [] } }),
    });
    expect(
      await admittedDispatch(t.admission, t.grant, inbox({ q: "invoice from:sender" })),
    ).toEqual({
      status: "denied",
      code: "QUERY_REFUSED",
    });
    expect(
      await admittedDispatch(
        t.admission,
        t.grant,
        eventsListOp("calendar1", { timeMax: "2026-11-09T00:00:00Z" }),
      ),
    ).toEqual({ status: "denied", code: "INVALID_PARAMETER" });
    expect(t.google.seen).toEqual([]);
  });

  it("events.list takes round 7's parameters only", async () => {
    const t = setup({ reply: () => ({ json: { items: [] } }) });
    for (const query of [
      { singleEvents: false },
      { orderBy: "updated" },
      { timeMax: "2026-12-15T00:00:00Z" },
      { timeMin: "2026-11-08T00:00:00Z" },
      { timeMin: "2026-11-01" },
      { q: "x" },
      { showDeleted: true },
    ]) {
      expect(
        await admittedDispatch(t.admission, t.grant, eventsListOp("calendar1", query)),
      ).toEqual({
        status: "denied",
        code: "INVALID_PARAMETER",
      });
    }
    expect(t.google.seen).toEqual([]);
  });
});

describe("bob#478 broker — review round 4", () => {
  it("a queued refusal is replayed once when two reads succeed at the same time", async () => {
    // Each write yields to the timer queue, so the two reads' drains overlap.
    const receipts = memoryReceipts(
      undefined,
      () => new Promise((resolve) => setTimeout(resolve, 2)),
    );
    const t = setup({ receipts });
    receipts.state.down = true;
    t.live.origin = { kind: "run" };
    await admittedDispatch(t.admission, t.grant, inbox());
    receipts.state.down = false;
    t.live.origin = dmOrigin();
    const results = await Promise.all([
      admittedDispatch(t.admission, t.grant, inbox()),
      admittedDispatch(t.admission, t.grant, inbox()),
    ]);
    expect(results.map((r) => r.status)).toEqual(["ok", "ok"]);
    expect(receipts.written.filter((r) => r.kind === "refusal").length).toBe(1);
  });

  it("a get whose response is not the handle's resource refuses and keeps nothing", async () => {
    const t = setup({
      reply: (req) => {
        const path = req.url.pathname;
        if (path.endsWith("/messages")) return { json: { messages: [{ id: "providerMsg0001" }] } };
        if (path.endsWith("/threads")) return { json: { threads: [{ id: "providerThread0001" }] } };
        if (path.endsWith("/events"))
          return { json: { items: [{ id: "providerEvent0001", summary: "s" }] } };
        if (path.includes("/messages/"))
          return { json: gmailMessage("providerMsg0002", ["INBOX"]) };
        if (path.includes("/threads/"))
          return {
            json: {
              id: "providerThread0002",
              messages: [gmailMessage("providerMsg0003", ["INBOX"])],
            },
          };
        return { json: { id: "providerEvent0002", summary: "other" } };
      },
    });
    const messages = await admittedDispatch(t.admission, t.grant, inbox());
    const threads = await admittedDispatch(
      t.admission,
      t.grant,
      listOp({ labelIds: ["INBOX"] }, "threads"),
    );
    const events = await admittedDispatch(t.admission, t.grant, eventsListOp("calendar1"));
    if (messages.status !== "ok" || threads.status !== "ok" || events.status !== "ok") {
      throw new Error("a list failed");
    }
    const malformed = { status: "denied", code: "MALFORMED_RESPONSE" };
    expect(
      await admittedDispatch(t.admission, t.grant, getOp(messages.handles[0] as string)),
    ).toEqual(malformed);
    expect(
      await admittedDispatch(
        t.admission,
        t.grant,
        getOp(threads.handles[0] as string, { format: "full" }, "threads"),
      ),
    ).toEqual(malformed);
    expect(
      await admittedDispatch(t.admission, t.grant, {
        method: "GET",
        path: `/calendar/v3/calendars/calendar1/events/${events.handles[0]}`,
      }),
    ).toEqual(malformed);
    // The events list held its own item's content; no get added any.
    expect([...t.held.keys()]).toEqual([events.handles[0]]);
  });

  it("a failed intent receipt charges neither the task nor the daily request budget", async () => {
    const receipts = memoryReceipts();
    receipts.state.failKinds.add("intent");
    const t = setup({
      receipts,
      policy: {
        limits: {
          task: { requests: 1 },
          daily: { requests: 1, items: 100, decodedBytes: 1_000_000 },
        },
      },
    });
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "RECEIPT_UNAVAILABLE",
    });
    receipts.state.failKinds.clear();
    expect((await admittedDispatch(t.admission, t.grant, inbox())).status).toBe("ok");
    expect(t.google.seen.length).toBe(1);
  });

  it("a same-revision policy rewrite while the intent receipt is written governs the request", async () => {
    let rewrite: GooglePolicy | undefined;
    const receipts = memoryReceipts(undefined, (r) => {
      if (r.kind === "intent" && rewrite !== undefined) {
        writeGooglePolicy(hostRoot, rewrite);
        rewrite = undefined;
      }
    });
    const t = setup({ receipts });
    rewrite = basePolicy({ operations: ["threads.list"] });
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "OPERATION_NOT_GRANTED",
    });
    expect(t.google.seen).toEqual([]);
    writeGooglePolicy(hostRoot, basePolicy());
    rewrite = basePolicy({ limits: { task: { items: 3 }, daily: basePolicy().limits.daily } });
    expect((await admittedDispatch(t.admission, t.grant, inbox({ maxResults: 50 }))).status).toBe(
      "ok",
    );
    expect(t.google.seen[0]?.url.searchParams.get("maxResults")).toBe("3");
  });

  it("a pending reconciliation that appears while the intent receipt is written refuses before transport", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holdNext = true;
    let intentWaiting = false;
    const receipts = memoryReceipts(undefined, async (r) => {
      if (r.kind === "intent" && holdNext) {
        holdNext = false;
        intentWaiting = true;
        await gate;
      }
    });
    receipts.state.failKinds.add("result");
    const t = setup({ receipts });
    const pending = admittedDispatch(t.admission, t.grant, inbox({ q: "first" }));
    await until(pending, () => intentWaiting, "the first read's intent receipt");
    expect(await admittedDispatch(t.admission, t.grant, inbox({ q: "second" }))).toEqual({
      status: "denied",
      code: "RECONCILIATION_PENDING",
    });
    release();
    expect(await pending).toEqual({ status: "denied", code: "RECONCILIATION_PENDING" });
    expect(t.google.seen.map((r) => r.url.searchParams.get("q"))).toEqual(["second"]);
  });

  it("a same-revision policy rewrite during the transport await narrows the item check after it", async () => {
    const t = setup({
      reply: () => {
        writeGooglePolicy(
          hostRoot,
          basePolicy({ limits: { task: { items: 1 }, daily: basePolicy().limits.daily } }),
        );
        return { json: { messages: [{ id: "providerMsg0001" }, { id: "providerMsg0002" }] } };
      },
    });
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "BUDGET_EXHAUSTED",
    });
  });

  it("a grant closed while a read waits on its result receipt keeps that read's pending record for the next grant", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let resultWaiting = false;
    const receipts = memoryReceipts(undefined, async (r) => {
      if (r.kind === "result") {
        resultWaiting = true;
        await gate;
        throw new Error("receipt store down");
      }
    });
    const t = setup({ receipts });
    const pending = admittedDispatch(t.admission, t.grant, inbox());
    await until(pending, () => resultWaiting, "the result receipt");
    closeGoogleGrant(t.grant);
    release();
    expect((await pending).status).toBe("denied");
    const google = fakeGoogle(() => LIST_REPLY);
    const reopened = openGoogleGrant({
      hostRoot,
      agent: AGENT,
      services: google.services,
      receipts: memoryReceipts().store,
      now,
    });
    opened.push(reopened);
    const fresh = admissionDouble(dmOrigin());
    expect(await admittedDispatch(fresh.admission, reopened, inbox())).toEqual({
      status: "denied",
      code: "RECONCILIATION_PENDING",
    });
    expect(google.seen).toEqual([]);
  });

  it("a read that finds a held message now filtered removes its content even when its result receipt fails", async () => {
    let labels = ["INBOX"];
    const receipts = memoryReceipts();
    const t = setup({
      receipts,
      reply: (req) =>
        req.url.pathname.endsWith("/messages")
          ? LIST_REPLY
          : { json: gmailMessage("m1", labels, { body: "the-body" }) },
    });
    const listed = await admittedDispatch(t.admission, t.grant, inbox());
    if (listed.status !== "ok") throw new Error("list failed");
    const handle = listed.handles[0] as string;
    expect((await admittedDispatch(t.admission, t.grant, getOp(handle))).status).toBe("ok");
    expect(t.held.has(handle)).toBe(true);
    labels = ["INBOX", "TRASH"];
    receipts.state.failKinds.add("result");
    expect(await admittedDispatch(t.admission, t.grant, getOp(handle))).toEqual({
      status: "denied",
      code: "RECONCILIATION_PENDING",
    });
    expect(t.held.has(handle)).toBe(false);
  });

  it("a thread read that finds a member now filtered removes the held thread even when its result receipt fails", async () => {
    let second = ["INBOX"];
    const receipts = memoryReceipts();
    const t = setup({
      receipts,
      reply: (req) =>
        req.url.pathname.endsWith("/threads")
          ? { json: { threads: [{ id: "providerThread0001" }] } }
          : {
              json: {
                id: "providerThread0001",
                messages: [
                  gmailMessage("providerMsg0001", ["INBOX"], { body: "first-member-body" }),
                  gmailMessage("providerMsg0002", second, { body: "second-member-body" }),
                ],
              },
            },
    });
    const listed = await admittedDispatch(
      t.admission,
      t.grant,
      listOp({ labelIds: ["INBOX"] }, "threads"),
    );
    if (listed.status !== "ok") throw new Error("list failed");
    const handle = listed.handles[0] as string;
    const read = getOp(handle, { format: "full" }, "threads");
    expect(await admittedDispatch(t.admission, t.grant, read)).toMatchObject({
      status: "ok",
      counts: { filtered: 0 },
    });
    expect(JSON.stringify(t.held.get(handle))).toContain("second-member-body");
    second = ["INBOX", "TRASH"];
    receipts.state.failKinds.add("result");
    expect(await admittedDispatch(t.admission, t.grant, read)).toEqual({
      status: "denied",
      code: "RECONCILIATION_PENDING",
    });
    expect(t.held.has(handle)).toBe(false);
  });

  it("a thread read that finds a member filtered and then refuses on a malformed member drops that member's copy under another handle", async () => {
    const t = setup({
      reply: (req) => {
        const path = req.url.pathname;
        if (path.endsWith("/messages")) return { json: { messages: [{ id: "providerMsg0001" }] } };
        if (path.endsWith("/threads")) return { json: { threads: [{ id: "providerThread0001" }] } };
        if (path.includes("/threads/")) {
          const filtered = gmailMessage("providerMsg0001", ["INBOX", "TRASH"], {
            body: "the-body",
          });
          return { json: { id: "providerThread0001", messages: [filtered, null] } };
        }
        return { json: gmailMessage("providerMsg0001", ["INBOX"], { body: "the-body" }) };
      },
    });
    const listed = await admittedDispatch(t.admission, t.grant, inbox());
    if (listed.status !== "ok") throw new Error("list failed");
    const message = listed.handles[0] as string;
    expect((await admittedDispatch(t.admission, t.grant, getOp(message))).status).toBe("ok");
    expect(t.held.has(message)).toBe(true);
    const threads = await admittedDispatch(
      t.admission,
      t.grant,
      listOp({ labelIds: ["INBOX"] }, "threads"),
    );
    if (threads.status !== "ok") throw new Error("thread list failed");
    const read = getOp(threads.handles[0] as string, { format: "full" }, "threads");
    expect(await admittedDispatch(t.admission, t.grant, read)).toEqual({
      status: "denied",
      code: "MALFORMED_RESPONSE",
    });
    expect(t.held.has(message)).toBe(false);
  });

  it("an older read of a handle cannot restore its content after a later read found it filtered", async () => {
    let gets = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holdNext = false;
    let olderWaiting = false;
    const receipts = memoryReceipts(undefined, async (r) => {
      if (r.kind === "result" && holdNext) {
        holdNext = false;
        olderWaiting = true;
        await gate;
      }
    });
    const t = setup({
      receipts,
      reply: (req) => {
        if (req.url.pathname.endsWith("/messages")) return LIST_REPLY;
        gets += 1;
        return {
          json: gmailMessage("m1", gets === 1 ? ["INBOX"] : ["INBOX", "TRASH"], {
            body: "stale-body",
          }),
        };
      },
    });
    const listed = await admittedDispatch(t.admission, t.grant, inbox());
    if (listed.status !== "ok") throw new Error("list failed");
    const handle = listed.handles[0] as string;
    holdNext = true;
    const older = admittedDispatch(t.admission, t.grant, getOp(handle));
    await until(older, () => olderWaiting, "the older read's result receipt");
    expect(await admittedDispatch(t.admission, t.grant, getOp(handle))).toMatchObject({
      status: "ok",
      counts: { filtered: 1 },
    });
    release();
    expect((await older).status).toBe("ok");
    expect(t.held.has(handle)).toBe(false);
  });

  it("a list reply whose JSON body is null refuses", async () => {
    const t = setup({ reply: () => ({ json: null }) });
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "MALFORMED_RESPONSE",
    });
  });
});

describe("bob#478 broker — review round 6", () => {
  const OTHER_SHARE = {
    id: "other-share@group.calendar.google.com",
    role: "share",
    accessRole: "reader",
    deleted: false,
  };
  const remapped = () => basePolicy({ calendars: [basePolicy().calendars[0], OTHER_SHARE] });

  it("a read that finds a message filtered drops every held copy of it, whichever handle holds it", async () => {
    let labels = ["INBOX"];
    const t = setup({
      reply: (req) =>
        req.url.pathname.endsWith("/messages")
          ? { json: { messages: [{ id: "providerMsg0001" }] } }
          : { json: gmailMessage("providerMsg0001", labels, { body: "the-body" }) },
    });
    const a = await admittedDispatch(t.admission, t.grant, inbox());
    const b = await admittedDispatch(t.admission, t.grant, inbox());
    if (a.status !== "ok" || b.status !== "ok") throw new Error("a list failed");
    const [hA, hB] = [a.handles[0] as string, b.handles[0] as string];
    expect(hA).not.toBe(hB);
    for (const h of [hA, hB])
      expect((await admittedDispatch(t.admission, t.grant, getOp(h))).status).toBe("ok");
    expect([t.held.has(hA), t.held.has(hB)]).toEqual([true, true]);
    labels = ["INBOX", "TRASH"];
    expect(await admittedDispatch(t.admission, t.grant, getOp(hA))).toMatchObject({
      status: "ok",
      counts: { filtered: 1 },
    });
    expect([t.held.has(hA), t.held.has(hB)]).toEqual([false, false]);
  });

  it("an older read through another handle cannot publish a message after a later read found it filtered", async () => {
    let gets = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holdNext = false;
    let olderWaiting = false;
    const receipts = memoryReceipts(undefined, async (r) => {
      if (r.kind === "result" && holdNext) {
        holdNext = false;
        olderWaiting = true;
        await gate;
      }
    });
    const t = setup({
      receipts,
      reply: (req) => {
        if (req.url.pathname.endsWith("/messages"))
          return { json: { messages: [{ id: "providerMsg0001" }] } };
        gets += 1;
        return {
          json: gmailMessage("providerMsg0001", gets === 1 ? ["INBOX"] : ["INBOX", "TRASH"], {
            body: "stale-body",
          }),
        };
      },
    });
    const a = await admittedDispatch(t.admission, t.grant, inbox());
    const b = await admittedDispatch(t.admission, t.grant, inbox());
    if (a.status !== "ok" || b.status !== "ok") throw new Error("a list failed");
    const [hA, hB] = [a.handles[0] as string, b.handles[0] as string];
    holdNext = true;
    const older = admittedDispatch(t.admission, t.grant, getOp(hB));
    await until(older, () => olderWaiting, "the older read's result receipt");
    expect(await admittedDispatch(t.admission, t.grant, getOp(hA))).toMatchObject({
      status: "ok",
      counts: { filtered: 1 },
    });
    release();
    expect((await older).status).toBe("ok");
    expect(t.held.has(hB)).toBe(false);
  });

  it("content staged under a field or label the policy then drops is not published", async () => {
    let rewrite: GooglePolicy | undefined;
    const receipts = memoryReceipts(undefined, (r) => {
      if (r.kind === "result" && rewrite !== undefined) {
        writeGooglePolicy(hostRoot, rewrite);
        rewrite = undefined;
      }
    });
    const t = setup({
      receipts,
      reply: (req) =>
        req.url.pathname.endsWith("/messages")
          ? { json: { messages: [{ id: "providerMsg0001" }] } }
          : {
              json: gmailMessage("providerMsg0001", ["INBOX", USER_LABEL_ID], { body: "the-body" }),
            },
    });
    const listed = await admittedDispatch(t.admission, t.grant, inbox());
    if (listed.status !== "ok") throw new Error("list failed");
    const h = listed.handles[0] as string;
    for (const narrower of [
      basePolicy({ fields: ["from", "to", "subject", "date"] }),
      basePolicy({ labels: [] }),
    ]) {
      writeGooglePolicy(hostRoot, basePolicy());
      rewrite = narrower;
      expect(await admittedDispatch(t.admission, t.grant, getOp(h))).toEqual({
        status: "denied",
        code: "GRANT_STALE",
      });
      expect(t.held.has(h)).toBe(false);
    }
  });

  it("an events response whose calendar alias was remapped during the call refuses", async () => {
    const t = setup({
      reply: () => {
        writeGooglePolicy(hostRoot, remapped());
        return {
          json: { items: [{ id: "providerEvent0001", summary: "from the first calendar" }] },
        };
      },
    });
    expect(await admittedDispatch(t.admission, t.grant, eventsListOp("calendar2"))).toEqual({
      status: "denied",
      code: "GRANT_STALE",
    });
    expect(t.held.size).toBe(0);
  });

  it("an event read whose calendar is remapped, or whose operation is dropped, while its result receipt is written publishes nothing", async () => {
    let rewrite: GooglePolicy | undefined;
    const receipts = memoryReceipts(undefined, (r) => {
      if (r.kind === "result" && rewrite !== undefined) {
        writeGooglePolicy(hostRoot, rewrite);
        rewrite = undefined;
      }
    });
    const t = setup({
      receipts,
      reply: () => ({
        json: { items: [{ id: "providerEvent0001", summary: "from the first calendar" }] },
      }),
    });
    rewrite = remapped();
    expect(await admittedDispatch(t.admission, t.grant, eventsListOp("calendar2"))).toEqual({
      status: "denied",
      code: "GRANT_STALE",
    });
    expect(t.held.size).toBe(0);
    writeGooglePolicy(hostRoot, basePolicy());
    rewrite = basePolicy({ operations: ["messages.list"] });
    expect(await admittedDispatch(t.admission, t.grant, eventsListOp("calendar2"))).toEqual({
      status: "denied",
      code: "OPERATION_NOT_GRANTED",
    });
    expect(t.held.size).toBe(0);
  });

  it("a read whose task or daily limits, item size, query length or event window narrow while its result receipt is written publishes nothing", async () => {
    const DAILY = { requests: 1000, items: 10_000, decodedBytes: 64 * 1024 * 1024 };
    const cases: Array<{
      task?: Record<string, number>;
      daily?: Record<string, number>;
      read: "get" | "page" | "query" | "events";
      code: string;
    }> = [
      { task: { items: 1 }, read: "get", code: "BUDGET_EXHAUSTED" },
      { task: { requests: 1 }, read: "get", code: "BUDGET_EXHAUSTED" },
      { task: { decodedBytes: 1 }, read: "get", code: "BUDGET_EXHAUSTED" },
      { task: { pages: 1 }, read: "page", code: "BUDGET_EXHAUSTED" },
      { task: { itemBytes: 1 }, read: "get", code: "DECODE_REFUSED" },
      { daily: { items: 1 }, read: "get", code: "DAILY_LIMIT" },
      { daily: { requests: 1 }, read: "get", code: "DAILY_LIMIT" },
      { daily: { decodedBytes: 1 }, read: "get", code: "DAILY_LIMIT" },
      { task: { queryChars: 2 }, read: "query", code: "QUERY_REFUSED" },
      { task: { windowDays: 1 }, read: "events", code: "INVALID_PARAMETER" },
    ];
    for (const c of cases) {
      for (const g of opened.splice(0)) closeGoogleGrant(g);
      rmSync(hostRoot, { recursive: true, force: true });
      hostRoot = mkdtempSync(join(tmpdir(), "bob-478-broker-"));
      let rewrite: GooglePolicy | undefined;
      const receipts = memoryReceipts(undefined, (r) => {
        if (r.kind === "result" && rewrite !== undefined) {
          writeGooglePolicy(hostRoot, rewrite);
          rewrite = undefined;
        }
      });
      const t = setup({
        receipts,
        reply: (req) => {
          const path = req.url.pathname;
          if (path.endsWith("/messages"))
            return { json: { messages: [{ id: "providerMsg0001" }], nextPageToken: "page-2" } };
          if (path.includes("/events"))
            return { json: { items: [{ id: "providerEvent0001", summary: "an event" }] } };
          return { json: gmailMessage("providerMsg0001", ["INBOX"], { body: "the-body" }) };
        },
      });
      const narrowed = basePolicy({
        limits: { task: c.task ?? {}, daily: { ...DAILY, ...c.daily } },
      });
      let read: BrokerOperation = eventsListOp("calendar2");
      let handle: string | undefined;
      if (c.read === "get" || c.read === "page") {
        const first = await admittedDispatch(t.admission, t.grant, inbox({ maxResults: 1 }));
        if (first.status !== "ok" || first.cursor === undefined) throw new Error("list failed");
        handle = first.handles[0] as string;
        read = c.read === "get" ? getOp(handle) : inbox({ maxResults: 1, cursor: first.cursor });
      } else if (c.read === "query") {
        read = inbox({ q: "from:sender-a@example.net" });
      }
      rewrite = narrowed;
      expect(await admittedDispatch(t.admission, t.grant, read), JSON.stringify(c)).toEqual({
        status: "denied",
        code: c.code,
      });
      expect(t.held.size, JSON.stringify(c)).toBe(0);
    }
  });

  it("an older read held in transport publishes nothing after a newer read found the message filtered, through the same or another handle", async () => {
    for (const through of ["same", "another"] as const) {
      for (const g of opened.splice(0)) closeGoogleGrant(g);
      rmSync(hostRoot, { recursive: true, force: true });
      hostRoot = mkdtempSync(join(tmpdir(), "bob-478-broker-"));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let gets = 0;
      const t = setup({
        reply: async (req) => {
          if (req.url.pathname.endsWith("/messages"))
            return { json: { messages: [{ id: "providerMsg0001" }] } };
          gets += 1;
          if (gets === 1) {
            await gate;
            return { json: gmailMessage("providerMsg0001", ["INBOX"], { body: "stale-body" }) };
          }
          return {
            json: gmailMessage("providerMsg0001", ["INBOX", "TRASH"], { body: "stale-body" }),
          };
        },
      });
      const a = await admittedDispatch(t.admission, t.grant, inbox());
      const b = await admittedDispatch(t.admission, t.grant, inbox());
      if (a.status !== "ok" || b.status !== "ok") throw new Error("a list failed");
      const older = a.handles[0] as string;
      const newer = through === "same" ? older : (b.handles[0] as string);
      const pending = admittedDispatch(t.admission, t.grant, getOp(older));
      await until(pending, () => gets === 1, "the older read's transport call");
      expect(await admittedDispatch(t.admission, t.grant, getOp(newer))).toMatchObject({
        status: "ok",
        counts: { filtered: 1 },
      });
      release();
      expect((await pending).status, through).toBe("ok");
      expect(t.held.has(older), through).toBe(false);
      expect(t.held.has(newer), through).toBe(false);
    }
  });

  it("an older read held in transport publishes nothing after a newer thread read found the message filtered and then refused", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let gets = 0;
    const t = setup({
      reply: async (req) => {
        const path = req.url.pathname;
        if (path.endsWith("/messages")) return { json: { messages: [{ id: "providerMsg0001" }] } };
        if (path.endsWith("/threads")) return { json: { threads: [{ id: "providerThread0001" }] } };
        if (path.includes("/threads/")) {
          const filtered = gmailMessage("providerMsg0001", ["INBOX", "TRASH"], {
            body: "the-body",
          });
          return { json: { id: "providerThread0001", messages: [filtered, null] } };
        }
        gets += 1;
        await gate;
        return { json: gmailMessage("providerMsg0001", ["INBOX"], { body: "the-body" }) };
      },
    });
    const listed = await admittedDispatch(t.admission, t.grant, inbox());
    const threads = await admittedDispatch(
      t.admission,
      t.grant,
      listOp({ labelIds: ["INBOX"] }, "threads"),
    );
    if (listed.status !== "ok" || threads.status !== "ok") throw new Error("a list failed");
    const message = listed.handles[0] as string;
    const pending = admittedDispatch(t.admission, t.grant, getOp(message));
    await until(pending, () => gets === 1, "the older read's transport call");
    const read = getOp(threads.handles[0] as string, { format: "full" }, "threads");
    expect(await admittedDispatch(t.admission, t.grant, read)).toEqual({
      status: "denied",
      code: "MALFORMED_RESPONSE",
    });
    release();
    expect((await pending).status).toBe("ok");
    expect(t.held.has(message)).toBe(false);
  });

  it("an older read held in transport publishes nothing after a newer read of the same handle got a malformed response", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let gets = 0;
    const t = setup({
      reply: async (req) => {
        if (req.url.pathname.endsWith("/messages"))
          return { json: { messages: [{ id: "providerMsg0001" }] } };
        gets += 1;
        if (gets === 1) {
          await gate;
          return { json: gmailMessage("providerMsg0001", ["INBOX"], { body: "the-body" }) };
        }
        return { json: gmailMessage("providerMsg0002", ["INBOX"], { body: "other-body" }) };
      },
    });
    const listed = await admittedDispatch(t.admission, t.grant, inbox());
    if (listed.status !== "ok") throw new Error("list failed");
    const message = listed.handles[0] as string;
    const pending = admittedDispatch(t.admission, t.grant, getOp(message));
    await until(pending, () => gets === 1, "the older read's transport call");
    expect(await admittedDispatch(t.admission, t.grant, getOp(message))).toEqual({
      status: "denied",
      code: "MALFORMED_RESPONSE",
    });
    release();
    expect((await pending).status).toBe("ok");
    expect(t.held.has(message)).toBe(false);
  });

  it("a grant whose journal holds a receipt of the wrong shape or ID format refuses to open, and no receipt is written", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const dir = join(hostRoot, "google", AGENT, "journal");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const result = {
      kind: "result",
      receiptId: `r${"A".repeat(22)}`,
      operation: "messages.list",
      status: "ok",
      counts: { items: 1, filtered: 0, requests: 1 },
      handles: [`h${"B".repeat(22)}`],
    };
    for (const entry of [
      { kind: "result", receiptId: result.receiptId, operation: "messages.list" },
      { ...result, receiptId: "r1" },
      { ...result, handles: ["h1"] },
      { ...result, counts: { "filtered,items,requests": 1 } },
      { ...result, counts: { "filtered,items": 1, requests: 1 } },
    ]) {
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({
          version: 2,
          epoch: 1,
          daily: {},
          dailyFloor: "",
          pending: [entry],
          refusals: [],
        }),
      );
      const receipts = memoryReceipts();
      expect(() =>
        openGoogleGrant({ hostRoot, agent: AGENT, services: {}, receipts: receipts.store, now }),
      ).toThrow(/malformed; refusing/);
      expect(receipts.written).toEqual([]);
    }
  });

  it("a Gmail cursor does not continue after its label alias is remapped at the same revision", async () => {
    const t = setup({
      reply: () => ({ json: { messages: [{ id: "providerMsg0001" }], nextPageToken: "page-2" } }),
    });
    const read = (extra: Record<string, unknown> = {}) =>
      inbox({ labelIds: ["INBOX", "label1"], maxResults: 1, ...extra });
    const first = await admittedDispatch(t.admission, t.grant, read());
    if (first.status !== "ok" || first.cursor === undefined) throw new Error("no cursor");
    writeGooglePolicy(hostRoot, basePolicy({ labels: [{ id: "Label_9999", name: "Receipts" }] }));
    expect(await admittedDispatch(t.admission, t.grant, read({ cursor: first.cursor }))).toEqual({
      status: "denied",
      code: "HOSTILE_CURSOR",
    });
    expect(t.google.seen.length).toBe(1);
  });

  it("a Gmail list whose label is removed or remapped at the same revision during transport publishes nothing", async () => {
    let next: GooglePolicy | undefined;
    const t = setup({
      reply: () => {
        if (next !== undefined) writeGooglePolicy(hostRoot, next);
        return { json: { messages: [{ id: "providerMsg0001" }], nextPageToken: "page-2" } };
      },
    });
    // Each read is its own task, so the reads do not share a page budget.
    const read = (op: BrokerOperation) =>
      admittedDispatch(admissionDouble(dmOrigin()).admission, t.grant, op);
    const labelled = inbox({ labelIds: ["INBOX", "label1"] });
    for (const labels of [[], [{ id: "Label_9999", name: "Receipts" }]]) {
      writeGooglePolicy(hostRoot, basePolicy());
      next = basePolicy({ labels });
      expect(await read(labelled), JSON.stringify(labels)).toEqual({
        status: "denied",
        code: "GRANT_STALE",
      });
    }
    // INBOX alone still reads when the user label changes, and so does an unchanged binding.
    writeGooglePolicy(hostRoot, basePolicy());
    next = basePolicy({ labels: [] });
    expect(await read(inbox())).toMatchObject({ status: "ok" });
    writeGooglePolicy(hostRoot, basePolicy());
    next = undefined;
    expect(await read(labelled)).toMatchObject({ status: "ok" });
  });

  it("a cursor minted for one calendar does not continue on a remapped alias", async () => {
    const t = setup({
      reply: () => ({ json: { items: [{ id: "providerEvent0001" }], nextPageToken: "p1" } }),
    });
    const first = await admittedDispatch(t.admission, t.grant, eventsListOp("calendar2"));
    if (first.status !== "ok" || first.cursor === undefined) throw new Error("no cursor");
    writeGooglePolicy(hostRoot, remapped());
    expect(
      await admittedDispatch(
        t.admission,
        t.grant,
        eventsListOp("calendar2", { cursor: first.cursor }),
      ),
    ).toEqual({
      status: "denied",
      code: "HOSTILE_CURSOR",
    });
    expect(t.google.seen.length).toBe(1);
  });

  it("a continuation whose intent receipt fails keeps its cursor", async () => {
    const receipts = memoryReceipts();
    const t = setup({
      receipts,
      reply: () => ({ json: { messages: [{ id: "providerMsg0001" }], nextPageToken: "p1" } }),
    });
    const first = await admittedDispatch(t.admission, t.grant, inbox());
    if (first.status !== "ok" || first.cursor === undefined) throw new Error("no cursor");
    receipts.state.failKinds.add("intent");
    expect(await admittedDispatch(t.admission, t.grant, inbox({ cursor: first.cursor }))).toEqual({
      status: "denied",
      code: "RECEIPT_UNAVAILABLE",
    });
    receipts.state.failKinds.clear();
    expect(
      (await admittedDispatch(t.admission, t.grant, inbox({ cursor: first.cursor }))).status,
    ).toBe("ok");
  });

  it("a Calendar event id of 300 characters lists and reads", async () => {
    const longId = "a".repeat(300);
    const t = setup({
      reply: (req) =>
        req.url.pathname.endsWith("/events")
          ? { json: { items: [{ id: longId, summary: "s" }] } }
          : { json: { id: longId, summary: "s" } },
    });
    const listed = await admittedDispatch(t.admission, t.grant, eventsListOp("calendar1"));
    if (listed.status !== "ok") throw new Error(`list: ${JSON.stringify(listed)}`);
    const got = await admittedDispatch(t.admission, t.grant, {
      method: "GET",
      path: `/calendar/v3/calendars/calendar1/events/${listed.handles[0]}`,
    });
    expect(got.status).toBe("ok");
    expect(t.google.seen[1]?.url.pathname.endsWith(`/events/${longId}`)).toBe(true);
  });

  it("a thread read that finds a member filtered drops the held thread even when another member then refuses", async () => {
    let refresh = false;
    const t = setup({
      reply: (req) =>
        req.url.pathname.endsWith("/threads")
          ? { json: { threads: [{ id: "providerThread0001" }] } }
          : {
              json: {
                id: "providerThread0001",
                messages: refresh
                  ? [
                      {
                        ...gmailMessage("providerMsg0001", ["INBOX"]),
                        payload: { mimeType: "text/plain", body: { size: 3, data: "%%%" } },
                      },
                      gmailMessage("providerMsg0002", ["INBOX", "TRASH"]),
                    ]
                  : [
                      gmailMessage("providerMsg0001", ["INBOX"]),
                      gmailMessage("providerMsg0002", ["INBOX"], { body: "second-member-body" }),
                    ],
              },
            },
    });
    const listed = await admittedDispatch(
      t.admission,
      t.grant,
      listOp({ labelIds: ["INBOX"] }, "threads"),
    );
    if (listed.status !== "ok") throw new Error("list failed");
    const handle = listed.handles[0] as string;
    const read = getOp(handle, { format: "full" }, "threads");
    expect((await admittedDispatch(t.admission, t.grant, read)).status).toBe("ok");
    expect(t.held.has(handle)).toBe(true);
    refresh = true;
    expect(await admittedDispatch(t.admission, t.grant, read)).toEqual({
      status: "denied",
      code: "DECODE_REFUSED",
    });
    expect(t.held.has(handle)).toBe(false);
  });
});

describe("bob#478 broker — receipts", () => {
  it("intent failure prevents dispatch", async () => {
    const receipts = memoryReceipts();
    receipts.state.failKinds.add("intent");
    const t = setup({ receipts });
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "RECEIPT_UNAVAILABLE",
    });
    expect(t.google.seen).toEqual([]);
  });

  it("result failure blocks use pending reconciliation, without repeating the read", async () => {
    const receipts = memoryReceipts();
    receipts.state.failKinds.add("result");
    const t = setup({ receipts });
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "RECONCILIATION_PENDING",
    });
    expect(t.google.seen.length).toBe(1);
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "RECONCILIATION_PENDING",
    });
    expect(t.google.seen.length).toBe(1);
    // Still blocked across a restart: the pending result is in the journal.
    closeGoogleGrant(t.grant);
    const google = fakeGoogle(() => LIST_REPLY);
    const reopened = openGoogleGrant({
      hostRoot,
      agent: AGENT,
      services: google.services,
      receipts: receipts.store,
      now,
    });
    opened.push(reopened);
    const fresh = admissionDouble(dmOrigin());
    expect(await admittedDispatch(fresh.admission, reopened, inbox())).toEqual({
      status: "denied",
      code: "RECONCILIATION_PENDING",
    });
    receipts.state.failKinds.clear();
    expect(await reconcileReceipts(reopened)).toEqual({ remaining: 0 });
    expect(google.seen).toEqual([]);
    expect(receipts.written.filter((r) => r.kind === "result").length).toBe(1);
    expect((await admittedDispatch(fresh.admission, reopened, inbox())).status).toBe("ok");
  });

  it("the broker's own pending result and queued refusal survive a reopen, and reconciliation writes exactly those receipts", async () => {
    type Receipt = Parameters<ReturnType<typeof memoryReceipts>["store"]["write"]>[0];
    const attempted: Receipt[] = [];
    const first = memoryReceipts(undefined, (r) => {
      attempted.push(r);
    });
    const t = setup({
      receipts: first,
      reply: () => ({ json: { messages: [{ id: "m1" }, { id: "m2" }], nextPageToken: "page-2" } }),
    });
    // A read whose result receipt fails leaves a pending result; its handles include a cursor.
    first.state.failKinds.add("result");
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "RECONCILIATION_PENDING",
    });
    // A denied read whose refusal cannot reach the store is queued in the journal.
    first.state.down = true;
    t.live.origin = { kind: "run" };
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "ORIGIN_NOT_ADMITTED",
    });
    const result = attempted.filter((r) => r.kind === "result");
    const refusal = attempted.filter(
      (r) => r.kind === "refusal" && r.status === "ORIGIN_NOT_ADMITTED",
    );
    expect([result.length, refusal.length]).toEqual([1, 1]);
    expect(result[0]?.handles?.some((h) => h.startsWith("c"))).toBe(true);
    closeGoogleGrant(t.grant);
    const second = memoryReceipts();
    const reopened = openGoogleGrant({
      hostRoot,
      agent: AGENT,
      services: fakeGoogle(() => LIST_REPLY).services,
      receipts: second.store,
      now,
    });
    opened.push(reopened);
    expect(await reconcileReceipts(reopened)).toEqual({ remaining: 0 });
    expect(second.written).toEqual([...result, ...refusal]);
  });

  it("while the store is down, a refusal is queued (up to the cap) when its journal write succeeds, and is sent on a later successful receipt write", async () => {
    const receipts = memoryReceipts();
    const t = setup({ receipts });
    receipts.state.down = true;
    t.live.origin = { kind: "run" };
    await admittedDispatch(t.admission, t.grant, inbox());
    await admittedDispatch(t.admission, t.grant, {
      method: "POST",
      path: "/gmail/v1/users/me/messages/send",
    });
    expect(receipts.written).toEqual([]);
    receipts.state.down = false;
    t.live.origin = dmOrigin();
    expect((await admittedDispatch(t.admission, t.grant, inbox())).status).toBe("ok");
    const refusals = receipts.written.filter((r) => r.kind === "refusal");
    // Both were refused at the origin, before the operation was classified.
    expect(refusals.map((r) => r.status)).toEqual(["ORIGIN_NOT_ADMITTED", "ORIGIN_NOT_ADMITTED"]);
    expect(refusals.map((r) => r.operation)).toEqual(["messages.list", "unknown"]);
  });

  it("the injected receipt store must declare an identity other than the agent's", () => {
    writeGooglePolicy(hostRoot, basePolicy());
    expect(() =>
      openGoogleGrant({
        hostRoot,
        agent: AGENT,
        services: {},
        receipts: memoryReceipts(AGENT).store,
      }),
    ).toThrow(/identity other than the agent's/);
  });

  it("an intent, then a result, per read; each holds operation, counts and handles only", async () => {
    const t = setup();
    const listed = await admittedDispatch(t.admission, t.grant, inbox());
    if (listed.status !== "ok") throw new Error("list failed");
    expect(t.receipts.written.map((r) => r.kind)).toEqual(["intent", "result"]);
    for (const r of t.receipts.written) {
      expect(
        Object.keys(r).every((k) =>
          ["kind", "receiptId", "operation", "status", "counts", "handles"].includes(k),
        ),
      ).toBe(true);
    }
    expect(t.receipts.written[1]?.handles).toEqual(listed.handles);
    expect(HUMAN.length).toBeGreaterThan(0);
  });
});

describe("bob#478 broker — mail text against the byte budgets", () => {
  const daily = { requests: 1000, items: 10_000, decodedBytes: 64 * 1024 * 1024 };
  const image = {
    mimeType: "image/png",
    filename: "a.png",
    body: { size: 9, attachmentId: "providerAttachment0001" },
  };
  const mail = (id: string, opts: { subject?: string; body?: string } = {}) =>
    gmailMessage(id, ["INBOX"], { ...opts, threadId: "t1" });
  /** `message` as Gmail answers `url`: headers only, the ones asked for, under format=metadata. */
  const answered = (message: ReturnType<typeof mail>, { searchParams }: URL) => {
    if (searchParams.get("format") !== "metadata") return message;
    const asked = searchParams.getAll("metadataHeaders");
    const { mimeType, headers } = message.payload;
    const payload = { mimeType, headers: headers.filter((h) => asked.includes(h.name)) };
    return { ...message, payload };
  };

  for (const which of ["messages", "threads"] as const) {
    const id = which === "messages" ? "m1" : "t1";
    /** Lists one message, or one thread holding `members`, and reads it by handle. */
    async function listed(
      policy: Parameters<typeof basePolicy>[0],
      members: () => ReturnType<typeof mail>[],
    ) {
      const t = setup({
        policy,
        reply: (req) => {
          if (req.url.pathname.endsWith(`/${which}`))
            return { json: { [which]: [which === "messages" ? { id, threadId: "t1" } : { id }] } };
          const messages = members().map((message) => answered(message, req.url));
          return { json: which === "messages" ? messages[0] : { id, messages } };
        },
      });
      const list = await admittedDispatch(
        t.admission,
        t.grant,
        listOp({ labelIds: ["INBOX"] }, which),
      );
      if (list.status !== "ok") throw new Error("list failed");
      const handle = list.handles[0] as string;
      return {
        read: (query: Record<string, unknown> = { format: "full" }) =>
          admittedDispatch(t.admission, t.grant, getOp(handle, query, which)),
        held: () => {
          const content = t.held.get(handle);
          return content?.kind === "thread" ? content.members : [content];
        },
        /** The `format` and `metadataHeaders` of each get sent, in order. */
        asked: () =>
          t.google.seen
            .slice(1)
            .map(({ url }) => [
              url.searchParams.get("format"),
              ...url.searchParams.getAll("metadataHeaders"),
            ]),
        /** Closes the grant and reads the day's decoded bytes from its journal. */
        charged: () => {
          closeGoogleGrant(t.grant);
          const journal = GrantJournal.open(join(hostRoot, "google", AGENT, "journal"));
          const spent = journal.daily("2026-11-01")?.decodedBytes;
          journal.close();
          return spent;
        },
      };
    }

    it(`${which}.get: text past the item size is held cut with its marker, and the kept bytes are charged`, async () => {
      const t = await listed({ limits: { task: { itemBytes: 6 }, daily } }, () => [
        mail("m1", { body: "h\u00e9llo world" }),
        mail("m2", { body: "short" }),
      ]);
      expect((await t.read()).status).toBe("ok");
      const first = { text: "h\u00e9llo", cut: true };
      const second = { text: "short" };
      const kept = which === "messages" ? [first] : [first, second];
      expect(
        t.held().map((m) => (m?.kind === "message" ? { text: m.text, cut: m.cut } : m)),
      ).toEqual(kept);
      expect(t.charged()).toBe(which === "messages" ? 6 : 11);
    });

    it(`${which}.get: with under 4,096 bytes left a full read is refused before decoding, and metadata still reads`, async () => {
      let message = mail("m1", { body: "x".repeat(1000) });
      const t = await listed({ limits: { task: { decodedBytes: 5000 }, daily } }, () => [message]);
      expect((await t.read()).status).toBe("ok");
      // Not base64url: decoding it would answer DECODE_REFUSED.
      message = mail("m1", { subject: "still read" });
      message.payload.body.data = "!";
      expect(await t.read()).toEqual({ status: "denied", code: "BUDGET_EXHAUSTED" });
      const metadata = { format: "metadata", metadataHeaders: ["Subject"] };
      expect((await t.read(metadata)).status).toBe("ok");
      expect(t.held()).toMatchObject([{ headers: { Subject: "still read" }, text: "" }]);
      expect(t.asked()).toEqual([
        ["full"],
        ["full"],
        ["metadata", "From", "To", "Subject", "Date"],
      ]);
      expect(t.charged()).toBe(1000);
    });

    it(`${which}.get: a subject-only grant charges no decoded bytes and reads under a one-byte daily allowance`, async () => {
      const message = mail("m1", { subject: "s", body: "the-body" });
      const { headers, ...text } = message.payload;
      const payload = { mimeType: "multipart/mixed", headers, parts: [text, image] };
      const t = await listed(
        { fields: ["subject"], limits: { task: {}, daily: { ...daily, decodedBytes: 1 } } },
        () => [{ ...message, payload } as never],
      );
      expect((await t.read()).status).toBe("ok");
      expect(t.held()).toEqual([
        {
          kind: "message",
          headers: { Subject: "s" },
          text: "",
          parts: [{ filename: "a.png", mimeType: "image/png", size: 9 }],
        },
      ]);
      expect(t.charged()).toBe(0);
    });

    it(`${which}.get: each read charges its kept bytes to the task once`, async () => {
      let body = "h\u00e9llo";
      const t = await listed({ limits: { task: { decodedBytes: 4102 }, daily } }, () => [
        mail("m1", { body }),
      ]);
      expect((await t.read()).status).toBe("ok");
      body = "x";
      expect((await t.read()).status).toBe("ok");
      expect(await t.read()).toEqual({ status: "denied", code: "BUDGET_EXHAUSTED" });
      expect(t.charged()).toBe(7);
    });

    for (const [decodedBytes, answer] of [
      [4095, { status: "denied", code: "BUDGET_EXHAUSTED" }],
      [4096, { status: "ok" }],
    ] as const) {
      it(`${which}.get: a subject-only full read with ${decodedBytes} bytes left is ${answer.status}`, async () => {
        const limits = { task: { decodedBytes }, daily };
        const t = await listed({ fields: ["subject"], limits }, () => [mail("m1")]);
        expect(await t.read()).toMatchObject(answer);
      });
    }

    if (which === "messages") continue;

    it("threads.get: a member is cut to the bytes the members before it left", async () => {
      const t = await listed({ limits: { task: { decodedBytes: 5000 }, daily } }, () => [
        mail("m1", { body: "a".repeat(904) }),
        mail("m2", { body: "b".repeat(4200) }),
      ]);
      expect((await t.read()).status).toBe("ok");
      expect(t.held()).toMatchObject([
        { text: "a".repeat(904) },
        { text: "b".repeat(4096), cut: true },
      ]);
      expect(t.held()[0]).not.toHaveProperty("cut");
      expect(t.charged()).toBe(5000);
    });

    it("threads.get: a member with under 4,096 bytes left refuses the thread before decoding it", async () => {
      const second = mail("m2");
      second.payload.body.data = "!";
      const t = await listed({ limits: { task: { decodedBytes: 5000 }, daily } }, () => [
        mail("m1", { body: "a".repeat(905) }),
        second,
      ]);
      expect(await t.read()).toEqual({ status: "denied", code: "BUDGET_EXHAUSTED" });
      expect(t.charged()).toBe(0);
    });
  }
});
