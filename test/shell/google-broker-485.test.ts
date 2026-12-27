// bob#485: the broker journal's refusal replay, reconciliation, per-date daily
// counts and lock release, through the real journal on disk, and the order of
// held-content deletions. A directory in
// place of a journal file makes that file's write (a rename onto it) or its
// release (an unlink of it) fail. One case fails a write after its rename,
// through the journal's existing writeState option, and two make the journal
// directory read-only, so a write fails at its temp file, before the rename,
// with the original state.json in place.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admittedDispatch,
  closeGoogleGrant,
  type GoogleGrant,
  type HeldContent,
  openGoogleGrant,
  reconcileReceipts,
} from "../../src/shell/google-broker/core.js";
import { GrantJournal } from "../../src/shell/google-broker/journal.js";
import { writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { writeFileDurable } from "../../src/shell/google-broker/store.js";
import {
  AGENT,
  admissionDouble,
  basePolicy,
  type FakeReply,
  fakeGoogle,
  getOp,
  gmailMessage,
  listOp,
  memoryReceipts,
  type SeenRequest,
  talkOrigin,
} from "./google-fake-478.js";

let hostRoot: string;
const opened: GoogleGrant[] = [];

beforeEach(() => {
  hostRoot = mkdtempSync(join(tmpdir(), "bob-485-journal-"));
});

afterEach(() => {
  for (const g of opened.splice(0)) closeGoogleGrant(g);
  rmSync(hostRoot, { recursive: true, force: true });
});

const LIST_REPLY: FakeReply = { json: { messages: [{ id: "m1" }, { id: "m2" }] } };
const inbox = () => listOp({ labelIds: ["INBOX"] });
const journalDir = () => join(hostRoot, "google", AGENT, "journal");
const fixedNow = () => new Date("2026-11-01T12:00:00Z");

function open(
  opts: {
    receipts?: ReturnType<typeof memoryReceipts>;
    reply?: (req: SeenRequest) => FakeReply | Promise<FakeReply>;
    now?: () => Date;
  } = {},
) {
  const google = fakeGoogle(opts.reply ?? (() => LIST_REPLY));
  const receipts = opts.receipts ?? memoryReceipts();
  const held = new Map<string, HeldContent>();
  const grant = openGoogleGrant({
    hostRoot,
    agent: AGENT,
    services: google.services,
    receipts: receipts.store,
    held,
    now: opts.now ?? fixedNow,
  });
  opened.push(grant);
  const { admission } = admissionDouble(talkOrigin());
  return { grant, google, receipts, admission, held };
}

function setup(
  opts: Parameters<typeof open>[0] & { policy?: Parameters<typeof basePolicy>[0] } = {},
) {
  writeGooglePolicy(hostRoot, basePolicy(opts.policy));
  return open(opts);
}

/**
 * Wait, bounded, until `reached()` holds. Each check reads `reached()` before
 * whether `pending` has settled, so this can return after `pending` settled.
 * It throws when `pending` settled with `reached()` still false, or after 2000
 * checks. Each caller's gate keeps `pending` running until the caller opens it.
 */
async function until(pending: Promise<unknown>, reached: () => boolean, what: string) {
  let settled = false;
  pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (let i = 0; i < 2000; i += 1) {
    if (reached()) return;
    if (settled) throw new Error(`settled before ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`${what} was not reached`);
}

/** Put a directory where state.json is, so the next journal write fails at its rename. */
function failStateWrites(): void {
  const state = join(journalDir(), "state.json");
  rmSync(state);
  mkdirSync(state);
}

/** How `p` has settled once the callbacks already queued have run, or "pending". */
async function settledNow(p: Promise<unknown>): Promise<string> {
  const pending = Symbol("pending");
  const outcome = await Promise.race([
    p.then(
      () => "resolved",
      (err: Error) => `rejected: ${err.message}`,
    ),
    new Promise<symbol>((resolve) => setImmediate(() => resolve(pending))),
  ]);
  return outcome === pending ? "pending" : (outcome as string);
}

const receiptIds = (queue: readonly { receiptId: string }[]) => queue.map((r) => r.receiptId);

/** A run-origin caller: every read it makes is refused at the origin. */
const runCaller = () => admissionDouble({ kind: "run" }).admission;

describe("bob#485 refusal replay", () => {
  // The rename onto a directory fails. This case runs as root too, where the
  // read-only-directory case below is skipped; it does not show what stays on disk.
  it("a replayed refusal's clear that fails at its rename stops the replay; the read whose result receipt started it returns ok", async () => {
    const queued: string[] = [];
    let failing = false;
    const receipts = memoryReceipts(undefined, (r) => {
      if (r.kind !== "refusal") return;
      if (receipts.state.down) queued.push(r.receiptId);
      else if (!failing) {
        failing = true;
        failStateWrites();
      }
    });
    let grant: GoogleGrant | undefined;
    const t = setup({
      receipts,
      // While the read is at transport, two refused reads queue their refusals.
      reply: async () => {
        receipts.state.down = true;
        for (let i = 0; i < 2; i += 1)
          await admittedDispatch(runCaller(), grant as GoogleGrant, inbox());
        receipts.state.down = false;
        return LIST_REPLY;
      },
    });
    grant = t.grant;
    const outcome = await admittedDispatch(t.admission, t.grant, inbox()).then(
      (r) => r.status,
      (err: Error) => `rejected: ${err.message}`,
    );
    const replayed = receipts.written.filter((r) => r.kind === "refusal").map((r) => r.receiptId);
    expect({ outcome, queued: queued.length, replayed }).toEqual({
      outcome: "ok",
      queued: 2,
      replayed: [queued[0]],
    });
  });

  // Root ignores the directory's mode, so there the temp file would be created.
  it.skipIf(process.getuid?.() === 0)(
    "a replayed refusal's clear that fails before its rename leaves the original state.json, with the entry still queued in it",
    async () => {
      const queued: string[] = [];
      let readOnly = false;
      const receipts = memoryReceipts(undefined, (r) => {
        if (r.kind !== "refusal") return;
        if (receipts.state.down) queued.push(r.receiptId);
        else if (!readOnly) {
          // The clear's temp file cannot be created; state.json stays as it is.
          readOnly = true;
          chmodSync(journalDir(), 0o500);
        }
      });
      let grant: GoogleGrant | undefined;
      const t = setup({
        receipts,
        reply: async () => {
          receipts.state.down = true;
          for (let i = 0; i < 2; i += 1)
            await admittedDispatch(runCaller(), grant as GoogleGrant, inbox());
          receipts.state.down = false;
          return LIST_REPLY;
        },
      });
      grant = t.grant;
      let onDisk: string[];
      let outcome: string;
      try {
        outcome = await admittedDispatch(t.admission, t.grant, inbox()).then(
          (r) => r.status,
          (err: Error) => `rejected: ${err.message}`,
        );
        onDisk = receiptIds(
          JSON.parse(readFileSync(join(journalDir(), "state.json"), "utf8")).refusals,
        );
      } finally {
        chmodSync(journalDir(), 0o700);
      }
      const replayed = receiptIds(receipts.written.filter((r) => r.kind === "refusal"));
      expect({ outcome, queued: queued.length, replayed, onDisk }).toEqual({
        outcome: "ok",
        queued: 2,
        replayed: [queued[0]],
        onDisk: queued,
      });
      // The close released the lock and no temp file was left; a reopen reads both entries.
      closeGoogleGrant(t.grant);
      expect(readdirSync(journalDir()).filter((name) => name !== "writer.lock")).toEqual([
        "state.json",
      ]);
      const reopened = GrantJournal.open(journalDir());
      expect(receiptIds(reopened.refusals)).toEqual(queued);
      reopened.close();
    },
  );

  it("a refused read whose refusal receipt starts a replay whose clear fails returns its denial", async () => {
    const receipts = memoryReceipts();
    const t = setup({ receipts });
    receipts.state.down = true;
    for (let i = 0; i < 2; i += 1) await admittedDispatch(runCaller(), t.grant, inbox());
    receipts.state.down = false;
    failStateWrites();
    const outcome = await admittedDispatch(runCaller(), t.grant, inbox()).then(
      (r) => r,
      (err: Error) => `rejected: ${err.message}`,
    );
    expect(outcome).toEqual({ status: "denied", code: "ORIGIN_NOT_ADMITTED" });
    // The new refusal and the first replayed one; the replay stopped there.
    expect(receipts.written.map((r) => r.kind)).toEqual(["refusal", "refusal"]);
  });

  it("a refusal clear that fails after its rename leaves the disk state uncertain: the journal refuses every further write until a reopen reads the file", () => {
    let failAfterRename = false;
    const journal = GrantJournal.open(journalDir(), {
      writeState: (path, data) => {
        writeFileDurable(path, data);
        if (failAfterRename) throw new Error("simulated failure after the rename");
      },
    });
    const [a, b, c] = ["A", "B", "C"].map((x) => `r${x.repeat(22)}`) as [string, string, string];
    const refusal = (receiptId: string) =>
      ({
        kind: "refusal",
        receiptId,
        operation: "messages.list",
        status: "ORIGIN_NOT_ADMITTED",
      }) as const;
    journal.queueRefusal(refusal(a));
    journal.queueRefusal(refusal(b));
    failAfterRename = true;
    expect(() => journal.dropRefusal(a)).toThrow(/after the rename/);
    failAfterRename = false;
    // The file holds the cleared queue while memory still holds the old one.
    const statePath = join(journalDir(), "state.json");
    const onDisk = readFileSync(statePath, "utf8");
    const ids = (queue: readonly { receiptId: string }[]) => queue.map((r) => r.receiptId);
    expect({ disk: ids(JSON.parse(onDisk).refusals), memory: ids(journal.refusals) }).toEqual({
      disk: [b],
      memory: [a, b],
    });
    const limits = { requests: 10, items: 10, decodedBytes: 10 };
    const writes: [string, () => unknown][] = [
      ["dropRefusal", () => journal.dropRefusal(b)],
      ["queueRefusal", () => journal.queueRefusal(refusal(c))],
      [
        "addPending",
        () =>
          journal.addPending({
            kind: "result",
            receiptId: c,
            operation: "messages.list",
            status: "ok",
            counts: { items: 1, filtered: 0, requests: 1 },
            handles: [`h${"D".repeat(22)}`],
          }),
      ],
      ["reserveRequest", () => journal.reserveRequest("2026-11-01", limits)],
      ["addUsage", () => journal.addUsage("2026-11-01", 1, 1, limits)],
      ["bumpEpoch", () => journal.bumpEpoch()],
    ];
    const outcomes = writes.map(([name, write]) => {
      try {
        write();
        return `${name}: written`;
      } catch (err) {
        return `${name}: ${(err as Error).message}`;
      }
    });
    expect(outcomes).toEqual(
      writes.map(([name]) =>
        expect.stringMatching(new RegExp(`^${name}: .*state on disk is uncertain`)),
      ),
    );
    expect(readFileSync(statePath, "utf8")).toBe(onDisk);
    // Closing and reopening reads the file: the cleared entry is gone.
    journal.close();
    const reopened = GrantJournal.open(journalDir());
    expect(ids(reopened.refusals)).toEqual([b]);
    reopened.close();
  });
});

describe("bob#485 reconciliation", () => {
  /** A grant whose one read left a pending result receipt. */
  async function withPendingResult(receipts: ReturnType<typeof memoryReceipts>) {
    const t = setup({ receipts });
    receipts.state.failKinds.add("result");
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "RECONCILIATION_PENDING",
    });
    receipts.state.failKinds.delete("result");
    return t;
  }

  it("a grant closed while reconciliation writes a pending receipt keeps the lock until that receipt is cleared", async () => {
    let release: (() => void) | undefined;
    let waiting = false;
    let gate: Promise<void> | undefined;
    let storeWrites = 0;
    const receipts = memoryReceipts(undefined, async (r) => {
      storeWrites += 1;
      if (r.kind === "result" && gate !== undefined) {
        waiting = true;
        await gate;
      }
    });
    const t = await withPendingResult(receipts);
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reconciling = reconcileReceipts(t.grant);
    await until(reconciling, () => waiting, "the pending receipt's write");
    closeGoogleGrant(t.grant);
    const statePath = join(journalDir(), "state.json");
    // A call after the close, while the running one waits at its gate, is
    // refused at once: it neither joins the running one nor writes anything.
    let attempts = storeWrites;
    let state = readFileSync(statePath, "utf8");
    expect(await settledNow(reconcileReceipts(t.grant))).toMatch(/^rejected: .*no open grant/);
    expect({ attempts: storeWrites, state: readFileSync(statePath, "utf8") }).toEqual({
      attempts,
      state,
    });
    // The lock is still held: no replacement grant opens yet.
    expect(() => open()).toThrow(/another writer holds the Google journal/);
    release?.();
    expect(await reconciling).toEqual({ remaining: 0 });
    // After the running one settles, a call is refused the same way.
    attempts = storeWrites;
    state = readFileSync(statePath, "utf8");
    await expect(reconcileReceipts(t.grant)).rejects.toThrow(/no open grant/);
    expect({ attempts: storeWrites, state: readFileSync(statePath, "utf8") }).toEqual({
      attempts,
      state,
    });
    // The replacement sees no pending receipt: it writes none and its read proceeds.
    const replacement = open();
    expect(await reconcileReceipts(replacement.grant)).toEqual({ remaining: 0 });
    expect(replacement.receipts.written).toEqual([]);
    expect((await admittedDispatch(replacement.admission, replacement.grant, inbox())).status).toBe(
      "ok",
    );
    expect(receipts.written.filter((r) => r.kind === "result").length).toBe(1);
  });

  it("two concurrent reconciliations share one pass and do not both write a pending result receipt", async () => {
    // Each store write yields to the timer queue, so the two calls overlap.
    const receipts = memoryReceipts(undefined, () => new Promise((r) => setTimeout(r, 2)));
    const t = await withPendingResult(receipts);
    const both = await Promise.all([reconcileReceipts(t.grant), reconcileReceipts(t.grant)]);
    expect(both).toEqual([{ remaining: 0 }, { remaining: 0 }]);
    expect(receipts.written.filter((r) => r.kind === "result").length).toBe(1);
  });

  it("a grant closed while reconciliation writes the first of two pending receipts writes no further one", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const ids = [`r${"A".repeat(22)}`, `r${"B".repeat(22)}`];
    const journal = GrantJournal.open(journalDir());
    for (const receiptId of ids) {
      journal.addPending({
        kind: "result",
        receiptId,
        operation: "messages.list",
        status: "ok",
        counts: { items: 1, filtered: 0, requests: 1 },
        handles: [`h${"C".repeat(22)}`],
      });
    }
    journal.close();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = false;
    const receipts = memoryReceipts(undefined, async (r) => {
      if (r.receiptId === ids[0]) {
        waiting = true;
        await gate;
      }
    });
    const t = open({ receipts });
    const reconciling = reconcileReceipts(t.grant);
    await until(reconciling, () => waiting, "the first pending receipt's write");
    closeGoogleGrant(t.grant);
    release?.();
    expect(await reconciling).toEqual({ remaining: 1 });
    expect(receipts.written.map((r) => r.receiptId)).toEqual([ids[0]]);
  });

  // Delivery is at least once (BrokerReceiptStore): the store sees this
  // receiptId twice. Root ignores the directory's mode, so it is skipped there.
  it.skipIf(process.getuid?.() === 0)(
    "a result receipt the store accepted whose pending clear fails before its rename is presented again by a replacement grant, and the queued refusal is kept",
    async () => {
      let readOnly = false;
      let storeWrites = 0;
      const receipts = memoryReceipts(undefined, (r) => {
        storeWrites += 1;
        // The clear after this write cannot create its temp file.
        if (r.kind === "result" && readOnly) chmodSync(journalDir(), 0o500);
      });
      const t = await withPendingResult(receipts);
      // A refusal queues while the store is down, and the replay cannot deliver it.
      receipts.state.down = true;
      await admittedDispatch(runCaller(), t.grant, inbox());
      receipts.state.down = false;
      receipts.state.failKinds.add("refusal");
      const statePath = join(journalDir(), "state.json");
      const before = JSON.parse(readFileSync(statePath, "utf8"));
      expect([before.pending.length, before.refusals.length]).toEqual([1, 1]);
      const earlier = receipts.written.length;
      const since = () => receiptIds(receipts.written.slice(earlier));
      readOnly = true;
      let first: string;
      let onDisk: { pending: string[]; refusals: string[] };
      try {
        first = await reconcileReceipts(t.grant).then(
          (r) => JSON.stringify(r),
          (err: Error) => `rejected: ${err.message}`,
        );
        const disk = JSON.parse(readFileSync(statePath, "utf8"));
        onDisk = { pending: receiptIds(disk.pending), refusals: receiptIds(disk.refusals) };
      } finally {
        readOnly = false;
        chmodSync(journalDir(), 0o700);
      }
      // The store accepted the result; its clear failed before the rename, so
      // state.json still holds both entries as they were.
      expect({ first, written: since(), onDisk }).toEqual({
        first: expect.stringMatching(/^rejected: EACCES/),
        written: receiptIds(before.pending),
        onDisk: { pending: receiptIds(before.pending), refusals: receiptIds(before.refusals) },
      });
      // Nothing is written after the close: a call then is refused.
      closeGoogleGrant(t.grant);
      const writesAtClose = storeWrites;
      const stateAtClose = readFileSync(statePath, "utf8");
      await expect(reconcileReceipts(t.grant)).rejects.toThrow(/no open grant/);
      expect({ writes: storeWrites, state: readFileSync(statePath, "utf8") }).toEqual({
        writes: writesAtClose,
        state: stateAtClose,
      });
      // A replacement grant presents the same result receipt again, then
      // delivers the refusal that stayed queued, and clears both.
      receipts.state.failKinds.delete("refusal");
      const replacement = open({ receipts });
      expect(await reconcileReceipts(replacement.grant)).toEqual({ remaining: 0 });
      const results = receipts.written.slice(earlier).filter((r) => r.kind === "result");
      const after = JSON.parse(readFileSync(statePath, "utf8"));
      // Both deliveries of the result are the journaled entry itself.
      expect({
        written: since(),
        results,
        queues: [after.pending.length, after.refusals.length],
      }).toEqual({
        written: [
          ...receiptIds(before.pending),
          ...receiptIds(before.pending),
          ...receiptIds(before.refusals),
        ],
        results: [before.pending[0], before.pending[0]],
        queues: [0, 0],
      });
    },
  );
});

describe("bob#485 daily limits per UTC date", () => {
  const limits = { requests: 1, items: 2, decodedBytes: 10 };

  it("a reservation for an earlier UTC date continues that date's request, item and byte counts", () => {
    const dir = join(hostRoot, "journal");
    const first = GrantJournal.open(dir);
    for (const day of ["2026-11-28", "2026-11-29"]) {
      expect(first.reserveRequest(day, limits)).toBe(true);
      expect(first.addUsage(day, 2, 10, limits)).toBe(true);
    }
    const spent = { day: "2026-11-28", requests: 1, items: 2, decodedBytes: 10 };
    expect(first.daily("2026-11-28")).toEqual(spent);
    expect(first.reserveRequest("2026-11-28", limits)).toBe(false);
    expect(first.addUsage("2026-11-28", 1, 0, limits)).toBe(false);
    expect(first.addUsage("2026-11-28", 0, 1, limits)).toBe(false);
    first.close();
    const second = GrantJournal.open(dir);
    expect(second.daily("2026-11-28")).toEqual(spent);
    expect(second.daily("2026-11-29")).toEqual({ ...spent, day: "2026-11-29" });
    second.close();
  });

  it("the broker refuses a read when the clock moves back to a date whose daily requests are spent", async () => {
    let clock = "2026-11-01T23:50:00Z";
    const t = setup({
      policy: { limits: { task: {}, daily: { requests: 1, items: 100, decodedBytes: 1_000_000 } } },
      now: () => new Date(clock),
    });
    expect((await admittedDispatch(t.admission, t.grant, inbox())).status).toBe("ok");
    clock = "2026-11-02T00:10:00Z";
    expect((await admittedDispatch(t.admission, t.grant, inbox())).status).toBe("ok");
    clock = "2026-11-01T23:55:00Z";
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
      status: "denied",
      code: "DAILY_LIMIT",
    });
    expect(t.google.seen.length).toBe(2);
  });
});

describe("bob#485 lock release", () => {
  // On macOS the lock is the kernel's, and closing the file releases it.
  const notOnMac = it.skipIf(process.platform === "darwin");

  notOnMac("a journal whose lock release fails refuses writes and still holds the lock", () => {
    const dir = join(hostRoot, "journal");
    const journal = GrantJournal.open(dir);
    const lock = join(dir, "writer.lock");
    const owner = readFileSync(lock, "utf8");
    // A directory in the lock file's place fails its release.
    rmSync(lock);
    mkdirSync(lock);
    expect(() => journal.close()).toThrow();
    expect(() => journal.bumpEpoch()).toThrow(/the Google journal is closed/);
    expect(() => GrantJournal.open(dir)).toThrow(/another writer holds the Google journal/);
    rmSync(lock, { recursive: true });
    writeFileSync(lock, owner, { mode: 0o600 });
    journal.close();
  });

  notOnMac(
    "a lock release that fails is retried by closing the grant again; the grant takes no read in between",
    async () => {
      const t = setup();
      const lock = join(journalDir(), "writer.lock");
      const owner = readFileSync(lock, "utf8");
      // A directory in the lock file's place fails its release.
      rmSync(lock);
      mkdirSync(lock);
      expect(() => closeGoogleGrant(t.grant)).toThrow();
      expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual({
        status: "denied",
        code: "NO_GRANT",
      });
      expect(() => open()).toThrow(/another writer holds the Google journal/);
      // The lock file is back; closing the grant again releases it.
      rmSync(lock, { recursive: true });
      writeFileSync(lock, owner, { mode: 0o600 });
      closeGoogleGrant(t.grant);
      const replacement = open();
      expect(
        (await admittedDispatch(replacement.admission, replacement.grant, inbox())).status,
      ).toBe("ok");
    },
  );
});

describe("bob#485 held-content deletion order", () => {
  for (const which of ["messages", "threads"] as const) {
    it(`an older ${which}.get's filtered result that arrives after a newer read published the message leaves the newer copy held`, async () => {
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let gets = 0;
      let olderWaiting = false;
      const message = (labels: string[]) => gmailMessage("m1", labels, { body: "the-body" });
      const t = setup({
        reply: async (req) => {
          if (req.url.pathname.endsWith(`/${which}`))
            return { json: which === "messages" ? LIST_REPLY.json : { threads: [{ id: "t1" }] } };
          gets += 1;
          // The first get (the older read) returns last, with the message now in TRASH.
          const labels = gets === 1 ? ["INBOX", "TRASH"] : ["INBOX"];
          if (gets === 1) {
            olderWaiting = true;
            await gate;
          }
          return {
            json:
              which === "messages" ? message(labels) : { id: "t1", messages: [message(labels)] },
          };
        },
      });
      const listed = await admittedDispatch(
        t.admission,
        t.grant,
        listOp({ labelIds: ["INBOX"] }, which),
      );
      if (listed.status !== "ok") throw new Error("list failed");
      const handle = listed.handles[0] as string;
      const op = getOp(handle, { format: "full" }, which);
      const older = admittedDispatch(t.admission, t.grant, op);
      await until(older, () => olderWaiting, "the older read's transport");
      expect((await admittedDispatch(t.admission, t.grant, op)).status).toBe("ok");
      expect(JSON.stringify(t.held.get(handle) ?? "nothing held")).toContain("the-body");
      release?.();
      expect(await older).toMatchObject({ status: "ok", counts: { filtered: 1 } });
      expect(JSON.stringify(t.held.get(handle) ?? "nothing held")).toContain("the-body");
    });
  }
});
