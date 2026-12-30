// bob#613: the broker's receipts as lines of the audit trail. The recorder, the grant, the
// broker and the policy file are the real ones; Google and the live admission are fakes, and
// some tests let a write of the trail fail.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admittedDispatch,
  bumpGrantEpoch,
  closeGoogleGrant,
  type GoogleGrant,
  openGoogleGrant,
  reconcileReceipts,
} from "../../src/shell/google-broker/core.js";
import type { BrokerOperation } from "../../src/shell/google-broker/operations.js";
import { writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { trailReceiptStore } from "../../src/shell/google-broker/receipts.js";
import { auditTrail, formatReport, type TrailLine } from "../../src/shell/trail/audit.js";
import { TrailRecorder, type TrailTurn } from "../../src/shell/trail/record.js";
import {
  ACCOUNT,
  AGENT,
  admissionDouble,
  basePolicy,
  type FakeReply,
  fakeGoogle,
  listOp,
  talkOrigin,
} from "./google-fake-478.js";

let home: string;
let hostRoot: string;
let recorder: TrailRecorder;
const opened: GoogleGrant[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-613-receipts-"));
  hostRoot = join(home, "host");
  recorder = new TrailRecorder({ agent: AGENT, home });
  writeGooglePolicy(hostRoot, basePolicy());
});

afterEach(() => {
  for (const g of opened.splice(0)) closeGoogleGrant(g);
  rmSync(home, { recursive: true, force: true });
});

const LIST_PAGE: FakeReply = {
  json: { messages: [{ id: "m1" }, { id: "m2" }], nextPageToken: "p1" },
};
const WRITE: BrokerOperation = { method: "POST", path: "/gmail/v1/users/me/messages" };
const INBOX = () => listOp({ labelIds: ["INBOX"] });

function lines(): TrailLine[] {
  return auditTrail(AGENT, home).files[0]?.lines ?? [];
}

/** A line without what every line has: version, agent, boot, number, times, hash. */
function held(line: TrailLine): Record<string, unknown> {
  const { v, agent, boot, n, t, mt, h, ...rest } = line;
  return rest;
}

/** Wait, bounded, until `reached()` holds while `pending` is still running. */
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

/** A read whose read.end cannot be written; then a new turn, a new store and a grant opened
 *  anew, whose reconciliation writes the late line; then a read that has the new turn. */
async function late() {
  let failEnd = true;
  const trail = new TrailRecorder({
    agent: AGENT,
    home,
    write: (fd, data) => (failEnd && data.includes('"k":"read.end",') ? 0 : writeSync(fd, data)),
  });
  const google = fakeGoogle(() => LIST_PAGE);
  const grantFor = (t: TrailTurn) =>
    trail.runInTurn(t, () =>
      openGoogleGrant({
        hostRoot,
        agent: AGENT,
        services: google.services,
        receipts: trailReceiptStore(trail),
      }),
    );
  const turn1: TrailTurn = { n: trail.record("turn", { org: "talk" }) };
  const grant1 = await grantFor(turn1);
  const first = await trail.runInTurn(turn1, () =>
    admittedDispatch(admissionDouble(talkOrigin()).admission, grant1, INBOX()),
  );
  expect(first).toEqual({ status: "denied", code: "RECONCILIATION_PENDING" });
  closeGoogleGrant(grant1);
  failEnd = false;
  trail.endTurn(turn1, { org: "talk", res: "failed" });
  const turn2: TrailTurn = { n: trail.record("turn", { org: "talk" }) };
  const grant2 = await grantFor(turn2);
  opened.push(grant2);
  expect(await reconcileReceipts(grant2)).toEqual({ remaining: 0 });
  const again = await trail.runInTurn(turn2, () =>
    admittedDispatch(admissionDouble(talkOrigin()).admission, grant2, INBOX()),
  );
  trail.endTurn(turn2, { org: "talk", res: "ok" });
  return { turn2, again, lines: () => auditTrail(AGENT, home).files[0]?.lines ?? [] };
}

describe("bob#613 — the receipts of the broker in the audit trail", () => {
  it("read-lines: a read and a refusal write a read, a read.end and a read.no, and nothing else", async () => {
    const google = fakeGoogle(() => LIST_PAGE);
    const turn: TrailTurn = { n: recorder.record("turn", { org: "talk" }) };
    const grant = recorder.runInTurn(turn, () =>
      openGoogleGrant({
        hostRoot,
        agent: AGENT,
        services: google.services,
        receipts: trailReceiptStore(recorder),
      }),
    );
    opened.push(grant);
    const read = await recorder.runInTurn(turn, () =>
      admittedDispatch(
        admissionDouble(talkOrigin()).admission,
        grant,
        listOp({ labelIds: ["INBOX"] }),
      ),
    );
    expect(read.status).toBe("ok");
    const refused = await recorder.runInTurn(turn, () =>
      admittedDispatch(admissionDouble(talkOrigin()).admission, grant, WRITE),
    );
    expect(refused).toEqual({ status: "denied", code: "WRITE_ENDPOINT" });

    const all = lines();
    const reads = all.filter(
      (line) => line.k === "read" || line.k === "read.end" || line.k === "read.no",
    );
    expect(reads.map(held)).toEqual([
      { k: "read", op: "messages.list", turn: turn.n },
      {
        k: "read.end",
        op: "messages.list",
        res: "ok",
        items: 2,
        filtered: 0,
        requests: 1,
        step: reads[0]?.n,
        turn: turn.n,
      },
      { k: "read.no", op: "unknown", why: "WRITE_ENDPOINT", turn: turn.n },
    ]);
    const text = readFileSync(auditTrail(AGENT, home).files[0]?.path ?? "", "utf8");
    for (const word of ["m1", "m2", "p1", ACCOUNT]) expect(text).not.toContain(word);
    expect(text).not.toMatch(/"r[A-Za-z0-9_-]{22}"/);
    expect(auditTrail(AGENT, home).findings).toEqual([]);
  });

  it("read-outlives: a read whose turn ended before Google answered keeps that turn in its read.no", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const google = fakeGoogle(async () => {
      await gate;
      return LIST_PAGE;
    });
    const turn: TrailTurn = { n: recorder.record("turn", { org: "talk" }) };
    const grant = recorder.runInTurn(turn, () =>
      openGoogleGrant({
        hostRoot,
        agent: AGENT,
        services: google.services,
        receipts: trailReceiptStore(recorder),
      }),
    );
    opened.push(grant);
    const pending = recorder.runInTurn(turn, () =>
      admittedDispatch(
        admissionDouble(talkOrigin()).admission,
        grant,
        listOp({ labelIds: ["INBOX"] }),
      ),
    );
    await until(pending, () => google.seen.length > 0, "the transport call");
    recorder.endTurn(turn, { org: "talk", res: "ok" });
    await bumpGrantEpoch(grant);
    release();
    expect(await pending).toEqual({ status: "denied", code: "GRANT_STALE" });
    const refused = lines().filter((line) => line.k === "read.no");
    expect(refused.map(held)).toEqual([
      { k: "read.no", op: "messages.list", why: "GRANT_STALE", turn: turn.n },
    ]);
    expect(lines().filter((line) => line.k === "read.end")).toEqual([]);
  });

  it("read-no-line: when the read line cannot be written, no request is made", async () => {
    const google = fakeGoogle(() => LIST_PAGE);
    const trail = new TrailRecorder({
      agent: AGENT,
      home,
      write: (fd, data) => (data.includes('"k":"read",') ? 0 : writeSync(fd, data)),
    });
    const turn: TrailTurn = { n: trail.record("turn", { org: "talk" }) };
    const grant = trail.runInTurn(turn, () =>
      openGoogleGrant({
        hostRoot,
        agent: AGENT,
        services: google.services,
        receipts: trailReceiptStore(trail),
      }),
    );
    opened.push(grant);
    expect(
      await trail.runInTurn(turn, () =>
        admittedDispatch(admissionDouble(talkOrigin()).admission, grant, INBOX()),
      ),
    ).toEqual({ status: "denied", code: "RECEIPT_UNAVAILABLE" });
    expect(google.seen).toEqual([]);
  });

  it("read-late: a read.end that cannot be written is a queued receipt, and the reconciliation writes it without a turn or a step", async () => {
    const r = await late();
    const ended = r.lines().filter((line) => line.k === "read.end" && line.turn === undefined);
    expect(ended.map(held)).toEqual([
      {
        k: "read.end",
        op: "messages.list",
        res: "ok",
        items: 2,
        filtered: 0,
        requests: 1,
      },
    ]);
    // A read after it has the new turn.
    expect(r.again.status).toBe("ok");
    const after = r.lines().filter((line) => line.k === "read" && line.turn === r.turn2.n);
    expect(after).toHaveLength(1);
  });

  it("read-no-late: a read.no that cannot be written comes with a later question and has its turn", async () => {
    let failNo = true;
    const trail = new TrailRecorder({
      agent: AGENT,
      home,
      write: (fd, data) => (failNo && data.includes('"k":"read.no",') ? 0 : writeSync(fd, data)),
    });
    const google = fakeGoogle(() => LIST_PAGE);
    const ask = async (operation: BrokerOperation) => {
      const turn: TrailTurn = { n: trail.record("turn", { org: "talk" }) };
      const result = await trail.runInTurn(turn, async () => {
        const grant = openGoogleGrant({
          hostRoot,
          agent: AGENT,
          services: google.services,
          receipts: trailReceiptStore(trail),
        });
        try {
          return await admittedDispatch(admissionDouble(talkOrigin()).admission, grant, operation);
        } finally {
          closeGoogleGrant(grant);
        }
      });
      trail.endTurn(turn, { org: "talk", res: "ok" });
      return { turn: turn.n, result };
    };
    const first = await ask(WRITE);
    expect(first.result).toEqual({ status: "denied", code: "WRITE_ENDPOINT" });
    expect(lines().filter((line) => line.k === "read.no")).toEqual([]);
    failNo = false;
    const second = await ask(INBOX());
    expect(second.result.status).toBe("ok");
    expect(second.turn).not.toBe(first.turn);
    const none = lines().filter((line) => line.k === "read.no");
    expect(none.map(held)).toEqual([
      { k: "read.no", op: "unknown", why: "WRITE_ENDPOINT", turn: second.turn },
    ]);
  });

  it("read-words: the report names the two turns and the late read", async () => {
    await late();
    const text = formatReport(auditTrail(AGENT, home))
      .filter(
        (line) =>
          !/^(The files have|No faults|What a program|The agent's own account)/.test(line) &&
          !line.includes("last line;"),
      )
      .map((line) => line.slice(20));
    expect(text).toEqual([
      "turn talk: failed — 1 Google reads (messages.list 1), 1 without a result (RECONCILIATION_PENDING 1)",
      "hole: steps 3 to 3 have no line (disk-full)",
      "turn talk: ok — 1 Google reads (messages.list 1)",
      "Google read messages.list of an earlier question: ok",
    ]);
  });
});
