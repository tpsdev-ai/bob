// bob#478 stage 1: the Google policy store and the broker's journal, on real
// files under a temporary host root.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GrantJournal,
  MAX_DAILY_DATES,
  openLocked,
} from "../../src/shell/google-broker/journal.js";
import {
  effectiveTaskLimits,
  googlePolicyPath,
  grantIsCurrent,
  LABEL_NAME_MAX_CHARS,
  RESERVED_LABEL_IDS,
  readGooglePolicy,
  TASK_MAXIMA,
  writeGooglePolicy,
} from "../../src/shell/google-broker/policy.js";
import { writeFileDurable } from "../../src/shell/google-broker/store.js";
import { AGENT, basePolicy, SHARED_CALENDAR } from "./google-fake-478.js";

// A receipt ID, a handle and a cursor in the formats the broker mints.
const RID = `r${"A".repeat(22)}`;
const HID = `h${"B".repeat(22)}`;
const CID = `c${"C".repeat(22)}`;

// On macOS the journal's lock is the kernel's, elsewhere it is a file.
const onMac = it.skipIf(process.platform !== "darwin");
const notOnMac = it.skipIf(process.platform === "darwin");

/** The files of a journal, without the one of its lock, which stays on macOS. */
const journalFiles = (dir: string) => readdirSync(dir).filter((name) => name !== "writer.lock");
/** Off macOS the lock is a file: an open that cannot load the state removes the one it made. */
const noLockFileLeft = (dir: string) => {
  if (process.platform !== "darwin") expect(readdirSync(dir)).not.toContain("writer.lock");
};

let hostRoot: string;

beforeEach(() => {
  hostRoot = mkdtempSync(join(tmpdir(), "bob-478-policy-"));
});

afterEach(() => {
  rmSync(hostRoot, { recursive: true, force: true });
});

const write = (value: unknown) => {
  const dir = join(hostRoot, "google", AGENT);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, "policy.json"),
    typeof value === "string" ? value : JSON.stringify(value),
  );
};
const refusal = (value: unknown): string => {
  write(value);
  try {
    readGooglePolicy(hostRoot, AGENT);
  } catch (err) {
    return (err as Error).message;
  }
  return "no refusal";
};

describe("bob#478 policy store", () => {
  it("no policy entry (ENOENT) reads as no grant; any other read outcome refuses", () => {
    expect(readGooglePolicy(hostRoot, AGENT)).toBeUndefined();
    const dir = join(hostRoot, "google", AGENT);
    mkdirSync(dir, { recursive: true });
    // A dangling symlink reads ENOENT but its entry is present.
    symlinkSync(join(hostRoot, "missing-target"), join(dir, "policy.json"));
    expect(() => readGooglePolicy(hostRoot, AGENT)).toThrow(/unreadable; refusing/);
    rmSync(join(dir, "policy.json"));
    mkdirSync(join(dir, "policy.json"));
    expect(() => readGooglePolicy(hostRoot, AGENT)).toThrow(/unreadable; refusing/);
    rmSync(join(dir, "policy.json"), { recursive: true });
    expect(refusal("{oops")).toMatch(/not JSON; refusing/);
  });

  it("a written policy reads back the same grant; it and its directories have no group or other bits", () => {
    const path = writeGooglePolicy(hostRoot, basePolicy());
    writeGooglePolicy(hostRoot, basePolicy({ revision: 2 }));
    expect(readGooglePolicy(hostRoot, AGENT)?.revision).toBe(2);
    expect(JSON.parse(readFileSync(path, "utf8")).revision).toBe(2);
    expect(readdirSync(join(hostRoot, "google", AGENT))).toEqual(["policy.json"]);
    expect(path).toBe(googlePolicyPath(hostRoot, AGENT));
    for (const p of [path, join(hostRoot, "google", AGENT), join(hostRoot, "google")]) {
      expect(statSync(p).mode & 0o077, p).toBe(0);
    }
  });

  it("derived: a policy with an unknown key or an origins key refuses, at any level", () => {
    expect(refusal({ ...basePolicy(), extra: true })).toMatch(
      /\(the policy has an unknown key; it may hold version, /,
    );
    expect(refusal({ ...basePolicy(), origins: [{ kind: "run" }] })).toMatch(/origins field/);
    expect(
      refusal({ ...basePolicy(), labels: [{ id: "Label_1", name: "A", origins: [] }] }),
    ).toMatch(/origins field/);
    expect(refusal({ ...basePolicy(), limits: { ...basePolicy().limits, weekly: {} } })).toMatch(
      /\(limits has an unknown key; it may hold task, daily\)/,
    );
    const { revision: _r, ...missing } = basePolicy();
    expect(refusal(missing)).toMatch(/missing "revision"/);
  });

  it("policy load refuses a grant naming DRAFT (and every reserved system label)", () => {
    for (const id of RESERVED_LABEL_IDS) {
      expect(refusal({ ...basePolicy(), labels: [{ id, name: "Mine" }] })).toMatch(
        new RegExp(`the ${id} label is reserved`),
      );
    }
    expect(refusal({ ...basePolicy(), labels: [{ id: "draft", name: "Mine" }] })).toMatch(
      /the DRAFT label is reserved/,
    );
    expect(() =>
      writeGooglePolicy(hostRoot, basePolicy({ labels: [{ id: "DRAFT", name: "d" }] })),
    ).toThrow(/reserved/);
  });

  it("derived: a ratified label name that is empty, over the bound, or holds a control character or line break refuses", () => {
    for (const name of [
      "",
      "x".repeat(LABEL_NAME_MAX_CHARS + 1),
      "Receipts\n",
      "a\rb",
      "tab\there",
      "nul\u0000",
      "line sep",
      "para sep",
      "del\u007f",
    ]) {
      expect(refusal({ ...basePolicy(), labels: [{ id: "Label_1", name }] })).toMatch(
        /a label name/,
      );
    }
    write({ ...basePolicy(), labels: [{ id: "Label_1", name: "x".repeat(LABEL_NAME_MAX_CHARS) }] });
    expect(readGooglePolicy(hostRoot, AGENT)?.labels[0]?.name.length).toBe(LABEL_NAME_MAX_CHARS);
  });

  it("ACL upgrades, freeBusyReader, deleted shares and a non-owner own calendar refuse at policy load", () => {
    const own = basePolicy().calendars[0];
    for (const [entry, pattern] of [
      [
        { id: SHARED_CALENDAR, role: "share", accessRole: "writer", deleted: false },
        /must be reader, not writer/,
      ],
      [
        { id: SHARED_CALENDAR, role: "share", accessRole: "owner", deleted: false },
        /must be reader, not owner/,
      ],
      [
        { id: SHARED_CALENDAR, role: "share", accessRole: "freeBusyReader", deleted: false },
        /freeBusyReader/,
      ],
      [{ id: SHARED_CALENDAR, role: "share", accessRole: "reader", deleted: true }, /deleted/],
    ] as const) {
      expect(refusal({ ...basePolicy(), calendars: [own, entry] })).toMatch(pattern);
    }
    expect(
      refusal({
        ...basePolicy(),
        calendars: [{ id: "a@example.com", role: "own", accessRole: "reader", deleted: false }],
      }),
    ).toMatch(/must be owner, not reader/);
  });

  it("LAN-model pins are exact private literals: no CIDR, hostname, public or non-canonical address", () => {
    for (const pin of [
      "192.168.1.0/24",
      "model-host.lan",
      "8.8.8.8",
      "192.168.001.20",
      "127.0.0.1",
      "[2001:db8::1]",
      "192.168.1.20:8080",
      "[fc::1]",
      "[fd::1]",
      "[fc1::1]",
    ]) {
      expect(refusal({ ...basePolicy(), lanModelPins: [pin] })).toMatch(/LAN-model pin/);
    }
    write({
      ...basePolicy(),
      lanModelPins: ["10.0.0.5", "172.16.4.4", "192.168.1.20", "[fd00::5]"],
    });
    expect(readGooglePolicy(hostRoot, AGENT)?.lanModelPins.length).toBe(4);
  });

  it("task limits narrow the maxima and never raise them; daily limits are required", () => {
    expect(
      refusal({
        ...basePolicy(),
        limits: { task: { pages: 4 }, daily: basePolicy().limits.daily },
      }),
    ).toMatch(/limits.task.pages/);
    for (const task of [{ calendarPages: 13 }, { calendarItems: 201 }]) {
      const limits = { task, daily: basePolicy().limits.daily };
      expect(refusal({ ...basePolicy(), limits })).toMatch(/limits.task.calendar(Pages|Items)/);
    }
    expect(refusal({ ...basePolicy(), limits: { task: {} } })).toMatch(/missing "daily"/);
    write({ ...basePolicy(), limits: { task: { items: 5 }, daily: basePolicy().limits.daily } });
    const policy = readGooglePolicy(hostRoot, AGENT);
    if (policy === undefined) throw new Error("no policy");
    expect(effectiveTaskLimits(policy)).toEqual({ ...TASK_MAXIMA, items: 5 });
  });

  it("a policy naming another agent refuses", () => {
    expect(refusal({ ...basePolicy(), agent: "agent-b" })).toMatch(/names another agent/);
  });

  it("grantIsCurrent reads the policy file before the clock, and treats expiresAt as expired", () => {
    const granted = basePolicy();
    const expiry = Date.parse(granted.expiresAt);
    writeGooglePolicy(hostRoot, granted);
    expect(
      grantIsCurrent(hostRoot, granted, () => {
        rmSync(googlePolicyPath(hostRoot, AGENT));
        return expiry - 1;
      }),
    ).toBe(true);
    writeGooglePolicy(hostRoot, granted);
    expect(grantIsCurrent(hostRoot, granted, () => expiry)).toBe(false);
  });
});

describe("bob#478 journal", () => {
  it("a populated journal whose state.json became a dangling symlink refuses to reopen and resets nothing", () => {
    const dir = join(hostRoot, "journal");
    const first = GrantJournal.open(dir);
    expect(first.reserveRequest("2026-11-28", { requests: 3, items: 10, decodedBytes: 100 })).toBe(
      true,
    );
    first.bumpEpoch();
    first.close();
    const state = join(dir, "state.json");
    const target = join(dir, "missing-target.json");
    rmSync(state);
    symlinkSync(target, state);
    expect(() => GrantJournal.open(dir)).toThrow(/not a regular file; refusing/);
    // Nothing was written: the link is still there, its target was not created,
    // and a second open refuses the same way (no lock was left behind).
    expect(lstatSync(state).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(false);
    noLockFileLeft(dir);
    expect(() => GrantJournal.open(dir)).toThrow(/not a regular file; refusing/);
  });

  it("a journal whose state.json is a symlink to a real state file refuses to open, leaving no lock", () => {
    const dir = join(hostRoot, "journal");
    const first = GrantJournal.open(dir);
    first.bumpEpoch();
    first.close();
    const state = join(dir, "state.json");
    const real = join(dir, "real-state.json");
    renameSync(state, real);
    symlinkSync(real, state);
    expect(() => GrantJournal.open(dir)).toThrow(/not a regular file; refusing/);
    noLockFileLeft(dir);
    expect(lstatSync(state).isSymbolicLink()).toBe(true);
    expect(() => GrantJournal.open(dir)).toThrow(/not a regular file; refusing/);
  });

  it("without O_NOFOLLOW, a dangling symlink at state.json still refuses to open", () => {
    const dir = join(hostRoot, "journal");
    GrantJournal.open(dir).close();
    const state = join(dir, "state.json");
    rmSync(state, { force: true });
    symlinkSync(join(dir, "missing-target.json"), state);
    expect(() => GrantJournal.open(dir, { noFollow: 0 })).toThrow(/not a regular file; refusing/);
    expect(() => GrantJournal.open(dir)).toThrow(/not a regular file; refusing/);
  });

  it("a journal whose state.json is a directory refuses to open, leaving no lock", () => {
    const dir = join(hostRoot, "journal");
    GrantJournal.open(dir).close();
    mkdirSync(join(dir, "state.json"));
    expect(() => GrantJournal.open(dir)).toThrow(/not a regular file; refusing/);
    noLockFileLeft(dir);
    expect(() => GrantJournal.open(dir)).toThrow(/not a regular file; refusing/);
  });

  it("restart-persistent counters, epoch and pending receipts survive a reopen", () => {
    const dir = join(hostRoot, "journal");
    const daily = { requests: 3, items: 10, decodedBytes: 100 };
    const first = GrantJournal.open(dir);
    expect(first.reserveRequest("2026-11-28", daily)).toBe(true);
    expect(first.reserveRequest("2026-11-28", daily)).toBe(true);
    expect(first.addUsage("2026-11-28", 4, 50, daily)).toBe(true);
    first.bumpEpoch();
    first.addPending({
      kind: "result",
      receiptId: RID,
      operation: "messages.list",
      status: "ok",
      counts: { items: 1, filtered: 0, requests: 1 },
      handles: [HID],
    });
    first.close();
    const second = GrantJournal.open(dir);
    expect(second.daily("2026-11-28")).toEqual({
      day: "2026-11-28",
      requests: 2,
      items: 4,
      decodedBytes: 50,
    });
    expect(second.epoch).toBe(2);
    expect(second.pending.map((r) => r.receiptId)).toEqual([RID]);
    expect(second.reserveRequest("2026-11-28", daily)).toBe(true);
    expect(second.reserveRequest("2026-11-28", daily)).toBe(false);
    expect(second.addUsage("2026-11-28", 7, 0, daily)).toBe(false);
    // A new day starts from zero.
    expect(second.reserveRequest("2026-11-29", daily)).toBe(true);
    second.close();
  });

  notOnMac(
    "an open that cannot write its lock owner removes that lock, so a later open succeeds",
    () => {
      const dir = join(hostRoot, "journal");
      expect(() =>
        GrantJournal.open(dir, {
          writeLockOwner: () => {
            throw new Error("simulated write failure");
          },
        }),
      ).toThrow(/simulated write failure/);
      expect(readdirSync(dir)).toEqual([]);
      GrantJournal.open(dir).close();
    },
  );

  it("a state write that fails after it may have replaced the file blocks later writes, and a reopen reads the file", () => {
    const dir = join(hostRoot, "journal");
    let failNext = false;
    const journal = GrantJournal.open(dir, {
      writeState: (path, data) => {
        writeFileDurable(path, data);
        if (failNext) {
          failNext = false;
          throw new Error("simulated failure after the rename");
        }
      },
    });
    failNext = true;
    expect(() =>
      journal.addPending({
        kind: "result",
        receiptId: RID,
        operation: "messages.list",
        status: "ok",
        counts: { items: 1, filtered: 0, requests: 1 },
        handles: [HID],
      }),
    ).toThrow(/after the rename/);
    expect(() =>
      journal.reserveRequest("2026-11-01", { requests: 10, items: 10, decodedBytes: 10 }),
    ).toThrow(/reopen the journal/);
    journal.close();
    const reopened = GrantJournal.open(dir);
    expect(reopened.pending.map((r) => r.receiptId)).toEqual([RID]);
    reopened.close();
  });

  it("a journal whose pending or refusal entries are not receipts refuses to open", () => {
    const dir = join(hostRoot, "journal");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const result = {
      kind: "result",
      receiptId: RID,
      operation: "messages.list",
      status: "ok",
      counts: { items: 1, filtered: 0, requests: 1 },
      handles: [HID, CID],
    };
    const refusal = {
      kind: "refusal",
      receiptId: `r${"D".repeat(22)}`,
      operation: "unknown",
      status: "WRITE_ENDPOINT",
    };
    for (const queues of [
      { pending: [null], refusals: [] },
      { pending: [], refusals: [{ kind: "refusal" }] },
      // A kind its queue does not hold.
      { pending: [{ ...result, kind: "intent" }], refusals: [] },
      { pending: [], refusals: [{ ...refusal, kind: "result" }] },
      // A malformed optional field.
      { pending: [{ ...result, counts: { items: "1", filtered: 0, requests: 1 } }], refusals: [] },
      { pending: [{ ...result, handles: [1] }], refusals: [] },
      { pending: [], refusals: [{ ...refusal, status: 7 }] },
      // A content field no receipt carries.
      { pending: [{ ...result, q: "from:sender-a@example.net" }], refusals: [] },
      // A result missing each field the broker writes.
      ...(["status", "counts", "handles", "operation"] as const).map((field) => {
        const { [field]: _dropped, ...rest } = result;
        return { pending: [rest], refusals: [] };
      }),
      // A result whose status or operation is not one the broker writes.
      { pending: [{ ...result, status: "denied" }], refusals: [] },
      { pending: [{ ...result, operation: "drafts.create" }], refusals: [] },
      // A refusal carrying result fields, or a status outside its closed set.
      { pending: [], refusals: [{ ...refusal, counts: result.counts }] },
      { pending: [], refusals: [{ ...refusal, handles: [] }] },
      { pending: [], refusals: [{ ...refusal, status: "SOMETHING_ELSE" }] },
      // A receipt ID or handle in a format the broker does not mint.
      { pending: [{ ...result, receiptId: "r1" }], refusals: [] },
      { pending: [{ ...result, receiptId: `x${RID.slice(1)}` }], refusals: [] },
      { pending: [{ ...result, handles: ["h1"] }], refusals: [] },
      { pending: [{ ...result, handles: [`r${HID.slice(1)}`] }], refusals: [] },
      { pending: [], refusals: [{ ...refusal, receiptId: `${RID}=` }] },
      // Counts whose keys only join to the right names.
      { pending: [{ ...result, counts: { "filtered,items,requests": 1 } }], refusals: [] },
      { pending: [{ ...result, counts: { "filtered,items": 1, requests: 1 } }], refusals: [] },
      // A refusal whose operation is not one the broker names.
      { pending: [], refusals: [{ ...refusal, operation: "drafts.create" }] },
      { pending: [], refusals: [{ ...refusal, operation: 7 }] },
    ]) {
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({
          version: 2,
          epoch: 1,
          daily: {},
          dailyFloor: "",
          ...queues,
        }),
      );
      expect(() => GrantJournal.open(dir)).toThrow(/malformed; refusing/);
    }
    // Entries of that shape open.
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        version: 2,
        epoch: 1,
        daily: {},
        dailyFloor: "",
        pending: [result],
        refusals: [refusal],
      }),
    );
    GrantJournal.open(dir).close();
  });

  it("has a single writer: a second open refuses until the first closes", () => {
    const dir = join(hostRoot, "journal");
    const first = GrantJournal.open(dir);
    expect(() => GrantJournal.open(dir)).toThrow(/another writer holds the Google journal/);
    first.close();
    GrantJournal.open(dir).close();
  });

  onMac("while a bob process has the lock, the refusal says to end that process", () => {
    const dir = join(hostRoot, "journal");
    const first = GrantJournal.open(dir);
    expect(() => GrantJournal.open(dir)).toThrow(
      `bob: another writer holds the Google journal (${join(dir, "writer.lock")}): end the other bob process of this agent`,
    );
    first.close();
  });

  onMac("a link in the place of a lock is refused, and what it names is not opened", () => {
    const dir = join(hostRoot, "journal");
    GrantJournal.open(dir).close();
    const lock = join(dir, "writer.lock");
    rmSync(lock);
    symlinkSync(join(hostRoot, "elsewhere"), lock);
    expect(() => GrantJournal.open(dir)).toThrow("ELOOP");
    expect(() => openLocked(lock)).toThrow("ELOOP"); // the talk's lock is opened with this
    expect(existsSync(join(hostRoot, "elsewhere"))).toBe(false);
  });

  onMac(
    "the lock of an older bob, a file with a process id, is refused with the remedy and stays",
    () => {
      const dir = join(hostRoot, "journal");
      GrantJournal.open(dir).close();
      const lock = join(dir, "writer.lock");
      writeFileSync(lock, "99999\n");
      expect(() => GrantJournal.open(dir)).toThrow(
        `bob: the lock file of the Google journal is not empty (${lock}), as an older bob leaves it; end every bob process of this agent, then remove that file`,
      );
      expect(readFileSync(lock, "utf8")).toBe("99999\n");
    },
  );

  onMac("the file of the lock stays, so an older bob sees it as taken", () => {
    const dir = join(hostRoot, "journal");
    GrantJournal.open(dir).close();
    const { O_CREAT, O_EXCL, O_WRONLY } = constants;
    expect(() => openSync(join(dir, "writer.lock"), O_CREAT | O_EXCL | O_WRONLY)).toThrow("EEXIST");
  });

  onMac("a child process that was started while the lock was held does not keep it", async () => {
    const dir = join(hostRoot, "journal");
    const journal = GrantJournal.open(dir);
    const child = Bun.spawn(["sleep", "60"], { stdio: ["ignore", "ignore", "ignore"] });
    journal.close();
    GrantJournal.open(dir).close();
    child.kill("SIGKILL");
    await child.exited;
  });

  it("a malformed journal state refuses to open (and leaves no lock behind)", () => {
    const dir = join(hostRoot, "journal");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "state.json"), JSON.stringify({ version: 1, epoch: "1" }));
    expect(() => GrantJournal.open(dir)).toThrow(/malformed; refusing/);
    expect(() => GrantJournal.open(dir)).toThrow(/malformed; refusing/);
  });

  // bob#485: daily counts per UTC date, at most MAX_DAILY_DATES of them.
  const limits = { requests: 1, items: 2, decodedBytes: 10 };
  const day = (n: number) =>
    new Date(Date.UTC(2026, 9, 1) + n * 86_400_000).toISOString().slice(0, 10);

  it(`past ${MAX_DAILY_DATES} dates the oldest is dropped, and no reservation is made for it or an earlier date`, () => {
    const dir = join(hostRoot, "journal");
    const first = GrantJournal.open(dir);
    for (let n = 1; n <= MAX_DAILY_DATES + 1; n += 1) {
      expect(first.reserveRequest(day(n), limits)).toBe(true);
    }
    first.close();
    const second = GrantJournal.open(dir);
    // day(1) was dropped: it and day(0) refuse; day(2) keeps its count.
    expect(second.daily(day(1))).toBeUndefined();
    expect(second.reserveRequest(day(1), limits)).toBe(false);
    expect(second.reserveRequest(day(0), limits)).toBe(false);
    expect(second.addUsage(day(0), 0, 0, limits)).toBe(false);
    expect(second.daily(day(2))).toEqual({ day: day(2), requests: 1, items: 0, decodedBytes: 0 });
    second.close();
  });

  it(`with ${MAX_DAILY_DATES} dates held, a new date older than each of them is refused and nothing is written`, () => {
    const dir = join(hostRoot, "journal");
    const journal = GrantJournal.open(dir);
    for (let n = 10; n < 10 + MAX_DAILY_DATES; n += 1) journal.reserveRequest(day(n), limits);
    const before = readFileSync(join(dir, "state.json"), "utf8");
    expect(journal.reserveRequest(day(5), limits)).toBe(false);
    expect(readFileSync(join(dir, "state.json"), "utf8")).toBe(before);
    journal.close();
  });

  it("the load check refuses per-date counts that are malformed, too many, or at or before the floor", () => {
    const dir = join(hostRoot, "journal");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const counts = { requests: 1, items: 0, decodedBytes: 0 };
    const many = Object.fromEntries(
      Array.from({ length: MAX_DAILY_DATES + 1 }, (_, n) => [
        new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10),
        counts,
      ]),
    );
    const state = (over: Record<string, unknown>) =>
      JSON.stringify({
        version: 2,
        epoch: 1,
        daily: {},
        dailyFloor: "",
        pending: [],
        refusals: [],
        ...over,
      });
    for (const bad of [
      { daily: { "2026-11-1": counts } },
      { daily: { "2026-11-01": { ...counts, extra: 0 } } },
      { daily: { "2026-11-01": { ...counts, items: -1 } } },
      { daily: [counts] },
      { daily: many },
      { daily: { "2026-11-01": counts }, dailyFloor: "2026-11-01" },
      { dailyFloor: "yesterday" },
      { version: 3 },
    ]) {
      writeFileSync(join(dir, "state.json"), state(bad));
      expect(() => GrantJournal.open(dir)).toThrow(/malformed; refusing/);
    }
    writeFileSync(
      join(dir, "state.json"),
      state({ daily: { "2026-11-02": counts }, dailyFloor: "2026-11-01" }),
    );
    GrantJournal.open(dir).close();
  });

  it("a version 1 journal loads as its one date's counts", () => {
    const dir = join(hostRoot, "journal");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const v1 = (daily: Record<string, unknown>) =>
      JSON.stringify({ version: 1, epoch: 4, daily, pending: [], refusals: [] });
    writeFileSync(
      join(dir, "state.json"),
      v1({ day: "2026-11-28", requests: 1, items: 2, decodedBytes: 3 }),
    );
    const journal = GrantJournal.open(dir);
    expect(journal.epoch).toBe(4);
    expect(journal.daily("2026-11-28")).toEqual({
      day: "2026-11-28",
      requests: 1,
      items: 2,
      decodedBytes: 3,
    });
    expect(journal.reserveRequest("2026-11-28", limits)).toBe(false);
    journal.close();
    writeFileSync(
      join(dir, "state.json"),
      v1({ day: "28 Nov", requests: 1, items: 2, decodedBytes: 3 }),
    );
    expect(() => GrantJournal.open(dir)).toThrow(/malformed; refusing/);
  });

  it("a version 1 journal's pending and refusal queues and epoch carry over in order", () => {
    const dir = join(hostRoot, "journal");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const pending = ["E", "F"].map((c, n) => ({
      kind: "result",
      receiptId: `r${c.repeat(22)}`,
      operation: "messages.list",
      status: "ok",
      counts: { items: n + 1, filtered: n, requests: 1 },
      handles: [`h${c.repeat(22)}`],
    }));
    const refusals = [
      {
        kind: "refusal",
        receiptId: `r${"G".repeat(22)}`,
        operation: "unknown",
        status: "WRITE_ENDPOINT",
      },
      {
        kind: "refusal",
        receiptId: `r${"H".repeat(22)}`,
        operation: "messages.list",
        status: "ORIGIN_NOT_ADMITTED",
      },
    ];
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        version: 1,
        epoch: 7,
        daily: { day: "2026-11-28", requests: 1, items: 2, decodedBytes: 3 },
        pending,
        refusals,
      }),
    );
    const journal = GrantJournal.open(dir);
    expect({ epoch: journal.epoch, pending: journal.pending, refusals: journal.refusals }).toEqual({
      epoch: 7,
      pending,
      refusals,
    });
    journal.close();
  });

  it("a version 1 state with no date loads only when its counts are zero; nonzero counts are refused by name", () => {
    const dir = join(hostRoot, "journal");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const v1 = (daily: Record<string, unknown>) =>
      JSON.stringify({ version: 1, epoch: 4, daily, pending: [], refusals: [] });
    writeFileSync(join(dir, "state.json"), v1({ day: "", requests: 0, items: 0, decodedBytes: 0 }));
    const fresh = GrantJournal.open(dir);
    expect(fresh.daily("2026-11-28")).toEqual({
      day: "2026-11-28",
      requests: 0,
      items: 0,
      decodedBytes: 0,
    });
    fresh.close();
    for (const counts of [
      { requests: 1, items: 0, decodedBytes: 0 },
      { requests: 0, items: 2, decodedBytes: 0 },
      { requests: 0, items: 0, decodedBytes: 3 },
    ]) {
      writeFileSync(join(dir, "state.json"), v1({ day: "", ...counts }));
      expect(() => GrantJournal.open(dir)).toThrow(
        /malformed; refusing \(its version 1 counts are not zero but have no date \(""\)\)/,
      );
      expect(journalFiles(dir)).toEqual(["state.json"]);
    }
  });

  it("a date that is not on the calendar is refused wherever the journal reads one; leap dates load", () => {
    const dir = join(hostRoot, "journal");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const counts = { requests: 1, items: 0, decodedBytes: 0 };
    const v2 = (over: Record<string, unknown>) =>
      JSON.stringify({
        version: 2,
        epoch: 1,
        daily: {},
        dailyFloor: "",
        pending: [],
        refusals: [],
        ...over,
      });
    const v1 = (day: string) =>
      JSON.stringify({
        version: 1,
        epoch: 1,
        daily: { day, ...counts },
        pending: [],
        refusals: [],
      });
    const impossible = [
      "2026-99-99",
      "2026-02-30",
      "2026-02-29",
      "2100-02-29",
      "2026-04-31",
      "2026-13-01",
      "2026-00-10",
      "2026-01-00",
    ];
    const refusedBy = (reason: string) => new RegExp(`malformed; refusing \\(${reason}\\)`);
    for (const date of impossible) {
      for (const [state, reason] of [
        [v2({ dailyFloor: date }), 'its dailyFloor is neither "" nor a calendar date'],
        [v2({ daily: { [date]: counts } }), "a daily counts key is not a calendar date"],
        [v1(date), "its version 1 day is not a calendar date"],
      ] as const) {
        writeFileSync(join(dir, "state.json"), state);
        expect(() => GrantJournal.open(dir)).toThrow(refusedBy(reason));
        expect(journalFiles(dir)).toEqual(["state.json"]);
      }
    }
    // Leap dates load from either version, beside the empty floor.
    writeFileSync(
      join(dir, "state.json"),
      v2({ daily: { "2028-02-29": counts, "2000-02-29": counts }, dailyFloor: "" }),
    );
    const leap = GrantJournal.open(dir);
    expect([leap.daily("2028-02-29"), leap.daily("2000-02-29")]).toEqual([
      { day: "2028-02-29", ...counts },
      { day: "2000-02-29", ...counts },
    ]);
    // The counts lookup applies the same check.
    for (const date of impossible) {
      expect(() => leap.daily(date)).toThrow(`"${date}" is not a UTC calendar date`);
      expect(() => leap.reserveRequest(date, limits)).toThrow(/is not a UTC calendar date/);
    }
    leap.close();
    writeFileSync(join(dir, "state.json"), v2({ dailyFloor: "2028-02-29" }));
    const floored = GrantJournal.open(dir);
    expect(floored.daily("2028-02-29")).toBeUndefined();
    expect(floored.daily("2028-03-01")).toEqual({
      day: "2028-03-01",
      requests: 0,
      items: 0,
      decodedBytes: 0,
    });
    floored.close();
    writeFileSync(join(dir, "state.json"), v1("2028-02-29"));
    const migrated = GrantJournal.open(dir);
    expect(migrated.daily("2028-02-29")).toEqual({ day: "2028-02-29", ...counts });
    migrated.close();
  });

  it("refuses a journal directory other users can read", () => {
    const dir = join(hostRoot, "journal");
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    expect(() => GrantJournal.open(dir)).toThrow(/chmod 700/);
  });
});
