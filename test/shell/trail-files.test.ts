// bob#625: tests for the audit trail recorder, reader, and tool extension.

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  auditTrail,
  formatReport,
  parseTimeBound,
  readPaths,
  runAudit,
} from "../../src/shell/trail/audit.js";
import { createTrailExtension, type ToolRefusal } from "../../src/shell/trail/extension.js";
import { cleanFields, TRAIL_KINDS, TrailRecorder } from "../../src/shell/trail/record.js";

const recordModule = join(import.meta.dir, "../../src/shell/trail/record.ts");
const cliModule = join(import.meta.dir, "../../src/cli.ts");
const builtCli = join(import.meta.dir, "../../dist/cli.js");

let home: string;
const zone = process.env.TZ;

beforeEach(() => {
  // A zone that is not UTC, which is what `bun test` runs in.
  process.env.TZ = "America/Los_Angeles";
  home = mkdtempSync(join(tmpdir(), "bob-trail-files-"));
});

afterEach(() => {
  process.env.TZ = zone ?? "Etc/UTC";
  rmSync(home, { recursive: true, force: true });
});

function rec(
  agent: string,
  clock: { t: number; m?: number },
  opts: {
    boot?: string;
    jobs?: readonly string[];
    write?: (fd: number, data: Buffer) => number;
  } = {},
): TrailRecorder {
  return new TrailRecorder({
    agent,
    home,
    now: () => new Date(clock.t),
    mono: () => clock.m ?? clock.t,
    ...opts,
  });
}

/** One hand-made trail file with a single row, chained to nothing. */
function forge(agent: string, row: Record<string, unknown>): string {
  const body = JSON.stringify({
    v: 1,
    agent,
    boot: "0123456789abcdef",
    n: 1,
    t: "2026-12-27T09:00:00.000Z",
    mt: 0,
    ...row,
  });
  const hash = createHash("sha256").update("").update(body).digest("hex");
  const path = join(home, ".bob", "trail", agent, "2026-12", "0123456789abcdef.jsonl");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${body.slice(0, -1)},"h":"${hash}"}\n`);
  return path;
}

function runScript(
  name: string,
  lines: readonly string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
) {
  const script = join(home, name);
  writeFileSync(script, lines.join("\n"));
  const env = opts.env ? { ...opts.env } : { ...process.env, BOB_STATE_DIR: join(home, ".bob") };
  delete env.BOB_TRAIL_PARENT;
  return spawnSync(process.execPath, [script], {
    env,
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    encoding: "utf8",
    timeout: 20_000,
  });
}

type PiHandler = (event: Record<string, unknown>) => unknown;

function wireExtension(
  recorder: TrailRecorder,
  tools: readonly string[],
  refusal: ToolRefusal = {},
  piTurns?: "run" | "setup",
): Record<string, PiHandler> {
  const handlers: Record<string, PiHandler> = {};
  const ext = createTrailExtension(recorder, refusal, piTurns);
  const pi = {
    on: (name: string, handler: PiHandler) => {
      handlers[name] = handler;
    },
    getActiveTools: () => [...tools],
  };
  (ext.factory as (pi: unknown) => void)(pi);
  return handlers;
}

function writeCleanTrail(agent: string): string {
  const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
  const r = rec(agent, clock);
  r.start({ ver: "1.0.0", pid: 999000 });
  const turn = r.record("turn", { org: "run" });
  r.record("turn.end", { org: "run", res: "ok" }, { turn });
  r.stop(0);
  return r.path;
}

describe("the recorder", () => {
  it("keeps one file per process across a month boundary", () => {
    const clock = { t: Date.UTC(2026, 0, 31, 23, 59, 0) };
    const r = rec("agent-a", clock);
    expect(r.start({ ver: "1.0.0", pid: 1001 })).toBe(1);
    clock.t = Date.UTC(2026, 1, 1, 0, 1, 0);
    expect(r.stop(0)).toBe(2);

    const agentDir = join(home, ".bob", "trail", "agent-a");
    expect(readdirSync(agentDir)).toEqual(["2026-01"]);
    const expectedPath = join(agentDir, "2026-01", `${r.boot}.jsonl`);
    expect(readdirSync(join(agentDir, "2026-01"))).toEqual([`${r.boot}.jsonl`]);
    expect(r.path).toBe(expectedPath);

    const read = auditTrail("agent-a", home);
    expect(read.findings).toEqual([]);
    expect(read.files).toHaveLength(1);
    expect(read.files[0].path).toBe(expectedPath);
    expect(read.files[0].lines.map((l) => l.k)).toEqual(["start", "stop"]);
  });

  it("takes mt from its own monotonic clock when wall time moves back", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 10, 0, 0), m: 5_000 };
    const r = rec("agent-a", clock);
    expect(r.start({ ver: "1.0.0", pid: 1002 })).toBe(1);
    clock.t -= 3_600_000;
    clock.m += 1_500;
    expect(r.stop(0)).toBe(2);

    const read = auditTrail("agent-a", home);
    expect(read.findings).toEqual([]);
    expect(read.files).toHaveLength(1);
    const [first, second] = read.files[0].lines;
    expect(first.t).toBe("2026-12-27T10:00:00.000Z");
    expect(first.mt).toBe(0);
    expect(second.t).toBe("2026-12-27T09:00:00.000Z");
    expect(second.mt).toBe(1500);
  });

  it("creates files with mode 0600 and folders with mode 0700", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    expect(r.start({ ver: "1.0.0", pid: 1003 })).toBe(1);
    expect(r.stop(0)).toBe(2);

    const trailDir = join(home, ".bob", "trail");
    const agentDir = join(trailDir, "agent-a");
    const monthDir = join(agentDir, "2026-12");
    expect(statSync(trailDir).mode & 0o777).toBe(0o700);
    expect(statSync(agentDir).mode & 0o777).toBe(0o700);
    expect(statSync(monthDir).mode & 0o777).toBe(0o700);
    expect(statSync(r.path).mode & 0o777).toBe(0o600);
  });

  it("refuses symlinks at the trail, agent, month, or file path", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const boot = "0123456789abcdef";
    const cases = [
      { name: "trail", path: (a: string) => join(home, a, ".bob", "trail"), isFile: false },
      {
        name: "agent",
        path: (a: string) => join(home, a, ".bob", "trail", "agent-a"),
        isFile: false,
      },
      {
        name: "month",
        path: (a: string) => join(home, a, ".bob", "trail", "agent-a", "2026-12"),
        isFile: false,
      },
      {
        name: "file",
        path: (a: string) => join(home, a, ".bob", "trail", "agent-a", "2026-12", `${boot}.jsonl`),
        isFile: true,
      },
    ];
    for (const c of cases) {
      const subHome = join(home, c.name);
      const linkPath = c.path(c.name);
      mkdirSync(dirname(linkPath), { recursive: true });
      const target = join(home, `${c.name}-target`);
      if (c.isFile) {
        writeFileSync(target, "untouched");
      } else {
        mkdirSync(target, { recursive: true });
      }
      symlinkSync(target, linkPath);

      const r = new TrailRecorder({
        agent: "agent-a",
        home: subHome,
        boot,
        now: () => new Date(clock.t),
        mono: () => clock.t,
      });
      expect(r.start({ ver: "1.0.0", pid: 1004 })).toBeUndefined();
      if (c.isFile) {
        expect(readFileSync(target, "utf8")).toBe("untouched");
      } else {
        expect(readdirSync(target)).toEqual([]);
      }
    }
  });

  it("recovers from short writes and reports only the resulting hole", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const cuts = [
      { label: "1-byte", size: (_data: Buffer) => 1 },
      { label: "6-byte", size: (_data: Buffer) => 6 },
      { label: "20-byte", size: (_data: Buffer) => 20 },
      { label: "no-newline", size: (data: Buffer) => data.length - 1 },
    ];
    for (const cut of cuts) {
      const agent = `agent-${cut.label}`;
      let calls = 0;
      const r = rec(agent, clock, {
        write: (fd, data) => {
          calls += 1;
          if (calls === 2) {
            const part = data.subarray(0, cut.size(data));
            return writeSync(fd, part);
          }
          return writeSync(fd, data);
        },
      });
      expect(r.start({ ver: "1.0.0", pid: 1005 })).toBe(1);
      expect(r.record("turn", { org: "run" })).toBeUndefined();
      expect(r.record("turn.end", { org: "run", res: "ok" })).toBe(4);

      const read = auditTrail(agent, home);
      expect(read.files).toHaveLength(1);
      expect(read.files[0].lines.map((l) => l.k)).toEqual(["start", "gap", "turn.end"]);
      expect(read.files[0].lines.map((l) => l.n)).toEqual([1, 3, 4]);
      expect(read.findings.map((f) => f.message)).toEqual([
        "hole: steps 2 to 2 have no line (disk-full)",
      ]);
    }
  });

  it("counts refused ENOSPC attempts and writes one gap line when disk recovers", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    let calls = 0;
    const r = rec("agent-a", clock, {
      write: (fd, data) => {
        calls += 1;
        if (calls >= 2 && calls <= 4) {
          throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        }
        return writeSync(fd, data);
      },
    });
    expect(r.start({ ver: "1.0.0", pid: 1006 })).toBe(1);
    expect(r.record("turn", { org: "run" })).toBeUndefined();
    expect(r.record("tool", { name: "read" })).toBeUndefined();
    expect(r.record("tool.end", { name: "read", res: "ok" })).toBeUndefined();
    expect(r.record("turn.end", { org: "run", res: "ok" })).toBe(6);
    expect(r.stop(0)).toBe(7);

    const read = auditTrail("agent-a", home);
    expect(read.files).toHaveLength(1);
    const lines = read.files[0].lines;
    expect(lines.map((l) => l.k)).toEqual(["start", "gap", "turn.end", "stop"]);
    expect(lines.map((l) => l.n)).toEqual([1, 5, 6, 7]);
    expect(lines[1].from).toBe(2);
    expect(lines[1].to).toBe(4);
    expect(lines[1].why).toBe("disk-full");
  });

  it("writes a gap from 1 when start fails and reports the missing start", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    let calls = 0;
    const r = rec("agent-a", clock, {
      write: (fd, data) => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        return writeSync(fd, data);
      },
    });
    expect(r.start({ ver: "1.0.0", pid: 1007 })).toBeUndefined();
    expect(r.record("turn", { org: "run" })).toBe(3);

    const read = auditTrail("agent-a", home);
    expect(read.files).toHaveLength(1);
    const lines = read.files[0].lines;
    expect(lines.map((l) => l.k)).toEqual(["gap", "turn"]);
    expect(lines[0].n).toBe(2);
    expect(lines[0].from).toBe(1);
    expect(lines[0].to).toBe(1);
    expect(lines[0].why).toBe("disk-full");

    const out: string[] = [];
    expect(runAudit({ agent: "agent-a", home, write: (line) => out.push(line) })).toBe(1);
    expect(out.join("\n")).toContain("no stop line, and its start has no line");
  });

  it("leaves no file open", () => {
    const r = rec("agent-a", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    const before = readdirSync("/dev/fd").length;
    for (let i = 0; i < 50; i += 1) r.record("turn");
    expect(readdirSync("/dev/fd")).toHaveLength(before);
  });

  it("writes nothing after stop", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    expect(r.start({ ver: "1.0.0", pid: 1008 })).toBe(1);
    expect(r.stop(0)).toBe(2);
    const before = readFileSync(r.path);

    expect(r.record("turn", { org: "run" })).toBeUndefined();
    expect(r.stop(1)).toBeUndefined();
    expect(readFileSync(r.path)).toEqual(before);

    const removed = rec("agent-removed", clock);
    removed.start({ ver: "1.0.0", pid: 1008 });
    rmSync(removed.path);
    expect(removed.stop(0)).toBeUndefined();
    expect(removed.record("turn", { org: "run" })).toBeUndefined();
    expect(existsSync(removed.path)).toBe(false);
  });

  it("drops marker words from the lines of a turn, its tools and its model calls, except a provider's and a model's name, and distinguishes registered tools", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const markers = ["sk-live-marker123", "/var/tmp/secret/path", "alice@example.com"];
    for (const [index, mark] of markers.entries()) {
      const agent = `agent-${index}`;
      const r = rec(agent, clock, { jobs: ["nightly"] });
      r.setRegisteredTools(["read"]);
      expect(r.start({ ver: mark, pid: mark, parent: mark, extra: mark })).toBe(1);
      expect(r.record("turn", { org: mark, owner: mark, job: mark, conv: mark, extra: mark })).toBe(
        2,
      );
      expect(
        r.record("turn.end", {
          org: mark,
          owner: mark,
          job: mark,
          conv: mark,
          res: mark,
          ms: mark,
          extra: mark,
        }),
      ).toBe(3);
      expect(r.record("tool", { name: mark, bytes: mark, extra: mark })).toBe(4);
      expect(
        r.record("tool.end", { name: mark, bytes: mark, res: mark, ms: mark, extra: mark }),
      ).toBe(5);
      expect(r.record("tool.no", { name: mark, why: mark, extra: mark })).toBe(6);
      // The names that pi has for a request's provider and model stand as they are when they
      // have the form of a name. The space takes that form from the marker.
      const name = `${mark} x`;
      expect(r.record("model", { prov: name, model: name, use: mark, extra: mark })).toBe(7);
      const counts = { in: mark, cached: mark, out: mark, think: mark, ms: mark };
      const call = { prov: name, model: name, use: mark, res: mark, extra: mark };
      expect(r.record("model.end", { ...call, ...counts })).toBe(8);
      expect(r.record("gap", { from: mark, to: mark, why: mark, extra: mark })).toBe(9);
      expect(r.stop(mark as unknown as number)).toBe(10);

      const raw = readFileSync(r.path, "utf8");
      expect(raw.split("\n").filter(Boolean)).toHaveLength(10);
      expect(raw).not.toContain(mark);
    }

    const r = rec("agent-tools", clock, { jobs: ["nightly"] });
    r.setRegisteredTools(["read"]);
    expect(r.start({ ver: "1.0.0", pid: 1009 })).toBe(1);
    expect(r.record("turn", { org: "run", job: "nightly" })).toBe(2);
    expect(r.record("turn", { org: "run", job: "sk-live-marker123" })).toBe(3);
    expect(r.record("tool", { name: "read" })).toBe(4);
    expect(r.record("tool", { name: "bash" })).toBe(5);
    expect(r.record("tool", { name: "sk-live-marker123" })).toBe(6);
    expect(r.stop(0)).toBe(7);

    const read = auditTrail("agent-tools", home);
    expect(read.findings).toEqual([]);
    const lines = read.files[0].lines;
    expect(lines.filter((l) => l.k === "turn").map((l) => l.job)).toEqual(["nightly", "unlisted"]);
    expect(lines.filter((l) => l.k === "tool").map((l) => l.name)).toEqual([
      "read",
      "unlisted",
      "unlisted",
    ]);
  });

  it("writes each field with a value of its type, or the word for one that does not fit", () => {
    const names = {
      tool: new Set(["read", "t".repeat(65)]),
      job: new Set(["nightly", "-nightly", "a b"]),
    };
    const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["start", { ver: "1.2.3", pid: 5 }, { ver: "1.2.3", pid: 5 }],
      ["start", { ver: 1, pid: "5", parent: 1 }, { ver: "other", pid: "other", parent: "unknown" }],
      ["start", { ver: "1.2.3-x", pid: Number.NaN }, { ver: "other", pid: "other" }],
      ["start", { parent: "0123456789abcdef" }, { parent: "0123456789abcdef" }],
      ["turn", { org: "run", owner: false, conv: undefined }, { org: "run", owner: false }],
      ["turn", { org: ["run"], owner: "true" }, { org: "other", owner: "other" }],
      ["turn", { job: "nightly" }, { job: "nightly" }],
      ["turn", { job: "-nightly" }, { job: "-nightly" }],
      ["turn", { job: "a b" }, { job: "unlisted" }],
      ["turn", { job: "read" }, { job: "unlisted" }],
      ["tool", { name: "read", why: "role" }, { name: "read" }],
      ["tool", { name: "t".repeat(65) }, { name: "unlisted" }],
      ["tool", { name: "nightly" }, { name: "unlisted" }],
      [
        "model",
        { prov: "prov-a", model: "model-a", use: "summary" },
        { prov: "prov-a", model: "model-a", use: "summary" },
      ],
      [
        "model",
        { prov: "a b", model: 5, use: true },
        { prov: "other", model: "other", use: "other" },
      ],
      [
        "model.end",
        {
          prov: "p",
          model: "m",
          use: "refresh",
          in: 3,
          out: 0,
          cached: 2,
          think: 1,
          ms: 5,
          res: "capped",
        },
        {
          prov: "p",
          model: "m",
          use: "refresh",
          in: 3,
          out: 0,
          cached: 2,
          think: 1,
          ms: 5,
          res: "capped",
        },
      ],
      ["model.end", { res: "refused" }, { res: "other" }],
      [
        "conn",
        { host: "host-a", port: 443, err: "ENOTFOUND", extra: 1 },
        { host: "host-a", port: 443, err: "ENOTFOUND" },
      ],
      ["conn", { unix: true }, { unix: true }],
      [
        "conn",
        { host: "bad host", port: "443", unix: "yes", err: "EFOO" },
        { host: "other", port: "other", unix: "other", err: "other" },
      ],
      ["conn", { host: "h".repeat(254) }, { host: "other" }],
      [
        "conn.end",
        { in: 10, out: 20, ms: 5, err: "UND_ERR_SOCKET" },
        { in: 10, out: 20, ms: 5, err: "UND_ERR_SOCKET" },
      ],
      [
        "conn.end",
        { in: Number.POSITIVE_INFINITY, out: "2", ms: Number.NaN, err: "nope" },
        { in: "other", out: "other", ms: "other", err: "other" },
      ],
      [
        "req",
        { m: "HEAD", host: "host-a", port: 8080, st: 101, err: "ABORT_ERR", ms: 3 },
        { m: "HEAD", host: "host-a", port: 8080, st: 101, err: "ABORT_ERR", ms: 3 },
      ],
      [
        "req",
        { m: "PURGE", host: "a/b", st: "200", err: 20 },
        { m: "other", host: "other", st: "other", err: "other" },
      ],
      ["proc", { prog: "git", cpid: 42 }, { prog: "git", cpid: 42 }],
      ["proc", { prog: "custom-tool", cpid: "42" }, { prog: "other", cpid: "other" }],
      [
        "proc.end",
        { prog: "tps", rc: 0, res: "ok", ms: 12 },
        { prog: "tps", rc: 0, res: "ok", ms: 12 },
      ],
      [
        "proc.end",
        { prog: "x", rc: Number.NaN, res: "cut-off", ms: 1 },
        { prog: "other", rc: "other", res: "cut-off", ms: 1 },
      ],
      ["proc.end", { prog: "sh", res: "bogus" }, { prog: "sh", res: "other" }],
      // 1 to 64 of the ASCII letters, the digits and . _ : / -, in any order.
      ...["m".repeat(64), ".", "_a", ":a", "/a/b", "-a", "9"].map(
        (name): (typeof cases)[number] => ["model", { model: name }, { model: name }],
      ),
      ...["", "m".repeat(65), "é", "a@b", "a\n", " a"].map((name): (typeof cases)[number] => [
        "model",
        { model: name },
        { model: "other" },
      ]),
      ["no such kind", { name: "read" }, {}],
    ];
    for (const [kind, fields, wanted] of cases)
      expect(cleanFields(kind, fields, names)).toEqual(wanted);
  });

  it("reads a file that bob wrote before it knew the lines of a model", () => {
    const folder = join(home, ".bob", "trail", "agent-a", "2026-12");
    mkdirSync(folder, { recursive: true });
    const text = readFileSync(join(import.meta.dir, "../fixtures/trail/first-kinds.jsonl"));
    writeFileSync(join(folder, "0123456789abcdef.jsonl"), text);
    const read = auditTrail("agent-a", home);
    expect(read.findings).toEqual([]);
    expect(read.files[0].lines.map((l) => [l.n, l.k, l.job ?? l.name])).toEqual([
      [1, "start", undefined],
      [2, "turn", "-nightly"],
      [3, "tool", ":look"],
      [4, "tool.end", ":look"],
      [5, "turn.end", "-nightly"],
      [6, "stop", undefined],
    ]);
  });

  it("names the reason of a hole by the error's code", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    for (const [code, why] of [
      ["ENOSPC", "disk-full"],
      ["ENOENT", "no-folder"],
      ["ENOTDIR", "no-folder"],
      ["EACCES", "not-allowed"],
      ["EPERM", "not-allowed"],
      ["EIO", "other"],
    ] as const) {
      let failed = false;
      const r = rec(`agent-${code.toLowerCase()}`, clock, {
        write: (fd, data) => {
          if (failed) return writeSync(fd, data);
          failed = true;
          throw Object.assign(new Error("refused"), { code });
        },
      });
      r.start({ ver: "1.0.0" });
      r.stop(0);
      expect(auditTrail(r.agent, home).files[0]?.lines[0]?.why).toBe(why);
    }
  });

  it("refuses an agent name that is not one", () => {
    expect(() => new TrailRecorder({ agent: "../etc", home })).toThrow(/not a valid agent name/);
  });

  it("keeps a line of every kind but `gap` at most 900 bytes, with long names and large numbers", () => {
    const agent = "a".repeat(64);
    const tool = "t".repeat(64);
    const job = "j".repeat(64);
    const big = Number.MAX_SAFE_INTEGER - 1;
    const version = "999999999.999999999.999999999.999999999";
    const parent = "fedcba9876543210";
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0), m: 0 };
    const r = rec(agent, clock, { jobs: [job], boot: "0123456789abcdef" });
    r.setRegisteredTools([tool]);
    clock.m = Number.MAX_SAFE_INTEGER;

    const longestFor = (spec: (typeof TRAIL_KINDS)[string][string]): unknown => {
      switch (spec.type) {
        case "number":
          return big;
        case "version":
          return version;
        case "enum":
          return (spec.values ?? []).reduce((a, b) => (b.length > a.length ? b : a), "");
        case "tool":
          return tool;
        case "job":
          return job;
        case "host":
          return "h".repeat(253);
        case "name":
          return "m".repeat(64);
        case "memid":
          return `${"m".repeat(64)}-01234567-89ab-cdef-0123-456789abcdef`;
        case "agent":
          return "a".repeat(64);
        case "parent":
          return parent;
        case "boolean":
          return false;
        default:
          throw new Error(`unknown field type: ${String(spec.type)}`);
      }
    };

    const written: { kind: string; fields: Record<string, unknown> }[] = [];
    for (const [kind, spec] of Object.entries(TRAIL_KINDS)) {
      if (kind === "gap" || kind === "stop") continue;
      const fields: Record<string, unknown> = {};
      for (const [key, fieldSpec] of Object.entries(spec)) {
        fields[key] = longestFor(fieldSpec);
      }
      // A set line here announces no rows, so no row of this file is missing.
      if (kind === "set") {
        fields.caps = 0;
        fields.tools = 0;
      }
      expect(r.record(kind, fields, { turn: big, step: big })).toBe(written.length + 1);
      written.push({ kind, fields });
    }
    expect(r.stop(big)).toBe(written.length + 1);
    written.push({ kind: "stop", fields: { rc: big } });

    const rawLines = readFileSync(r.path, "utf8").split("\n").filter(Boolean);
    expect(rawLines).toHaveLength(written.length);
    for (const line of rawLines) {
      expect(Buffer.byteLength(`${line}\n`)).toBeLessThanOrEqual(900);
    }

    const read = auditTrail(agent, home);
    expect(read.findings).toEqual([]);
    const lines = read.files[0].lines;
    expect(lines).toHaveLength(written.length);
    for (const [index, entry] of written.entries()) {
      const line = lines[index];
      expect(line.k).toBe(entry.kind);
      expect(line.agent).toBe(agent);
      expect(line.mt).toBe(Number.MAX_SAFE_INTEGER);
      if (entry.kind !== "stop") {
        expect(line.turn).toBe(big);
        expect(line.step).toBe(big);
      }
      for (const [key, value] of Object.entries(entry.fields)) {
        expect(line[key]).toEqual(value);
      }
    }

    const longVer = rec("agent-long-ver", clock);
    expect(longVer.start({ ver: "9".repeat(900), pid: 1 })).toBe(1);
    const verRead = auditTrail("agent-long-ver", home);
    expect(verRead.findings).toEqual([]);
    expect(verRead.files[0].lines[0].ver).toBe("other");
  });

  it("writes a line for each capability and each tool, sorted, with the number of their set line", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-sorted", clock);
    r.recordSettings({
      role: "builder",
      prov: "p",
      model: "m",
      think: "high",
      caps: ["work", "discord"],
      tools: ["write", "bash", "read"],
    });
    const written = auditTrail("agent-sorted", home).files.flatMap((file) => file.lines);
    expect(written.map((line) => [line.k, line.name, line.step])).toEqual([
      ["set", undefined, undefined],
      ["set.cap", "discord", 1],
      ["set.cap", "work", 1],
      ["set.tool", "bash", 1],
      ["set.tool", "read", 1],
      ["set.tool", "write", 1],
    ]);
    expect(written[0]).toMatchObject({ role: "builder", prov: "p", model: "m", think: "high" });

    const empty = rec("agent-none", clock);
    empty.recordSettings({ prov: "p", model: "m", caps: [], tools: [] });
    const emptyLines = auditTrail("agent-none", home).files.flatMap((file) => file.lines);
    expect(emptyLines.map((line) => [line.k, line.name, line.step])).toEqual([
      ["set", undefined, undefined],
    ]);
    expect(Object.hasOwn(emptyLines[0], "role")).toBe(false);
    expect(Object.hasOwn(emptyLines[0], "think")).toBe(false);
  });

  it("does not write the same settings twice in a row, and writes a changed set whole", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-same", clock);
    const base = {
      role: "builder",
      prov: "ollama",
      model: "glm-5.3",
      think: "high" as const,
      caps: ["flair", "discord"],
      tools: ["read", "bash"],
    };
    const allLines = () => auditTrail("agent-same", home).files.flatMap((file) => file.lines);

    r.recordSettings(base);
    r.recordSettings(base);
    r.recordSettings({ ...base, caps: ["discord", "flair"], tools: ["bash", "read"] });
    expect(allLines().map((line) => [line.n, line.k, line.name, line.step])).toEqual([
      [1, "set", undefined, undefined],
      [2, "set.cap", "discord", 1],
      [3, "set.cap", "flair", 1],
      [4, "set.tool", "bash", 1],
      [5, "set.tool", "read", 1],
    ]);

    r.recordSettings({ ...base, model: "glm-6" });
    r.recordSettings({ ...base, model: "glm-6", tools: ["read"] });
    r.recordSettings({ ...base, model: "glm-6", tools: ["read"], caps: ["discord"] });
    r.recordSettings(base);

    const lines = allLines();
    expect(lines.map((line) => [line.n, line.k, line.name, line.step])).toEqual([
      [1, "set", undefined, undefined],
      [2, "set.cap", "discord", 1],
      [3, "set.cap", "flair", 1],
      [4, "set.tool", "bash", 1],
      [5, "set.tool", "read", 1],
      [6, "set", undefined, undefined],
      [7, "set.cap", "discord", 6],
      [8, "set.cap", "flair", 6],
      [9, "set.tool", "bash", 6],
      [10, "set.tool", "read", 6],
      [11, "set", undefined, undefined],
      [12, "set.cap", "discord", 11],
      [13, "set.cap", "flair", 11],
      [14, "set.tool", "read", 11],
      [15, "set", undefined, undefined],
      [16, "set.cap", "discord", 15],
      [17, "set.tool", "read", 15],
      [18, "set", undefined, undefined],
      [19, "set.cap", "discord", 18],
      [20, "set.cap", "flair", 18],
      [21, "set.tool", "bash", 18],
      [22, "set.tool", "read", 18],
    ]);
    expect(lines.filter((line) => line.k === "set").map((line) => line.model)).toEqual([
      "glm-5.3",
      "glm-6",
      "glm-6",
      "glm-6",
      "glm-5.3",
    ]);
    expect(lines[0]?.name).toBeUndefined();
  });

  it("writes all settings lines again after a failed set or list write", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const settings = {
      prov: "p",
      model: "m",
      caps: ["discord"],
      tools: ["bash", "read"],
    };
    const linesOf = (agent: string) =>
      auditTrail(agent, home)
        .files.flatMap((file) => file.lines)
        .map((line) => [line.k, line.name]);

    let setCalls = 0;
    const r1 = rec("agent-set-fail", clock, {
      write: (fd, data) => {
        setCalls += 1;
        if (setCalls === 1) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        return writeSync(fd, data);
      },
    });
    r1.recordSettings(settings);
    expect(linesOf("agent-set-fail")).toEqual([]);
    r1.recordSettings(settings);
    expect(linesOf("agent-set-fail")).toEqual([
      ["gap", undefined],
      ["set", undefined],
      ["set.cap", "discord"],
      ["set.tool", "bash"],
      ["set.tool", "read"],
    ]);

    let listCalls = 0;
    const r2 = rec("agent-list-fail", clock, {
      write: (fd, data) => {
        listCalls += 1;
        if (listCalls === 3) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        return writeSync(fd, data);
      },
    });
    r2.recordSettings(settings);
    expect(linesOf("agent-list-fail")).toEqual([
      ["set", undefined],
      ["set.cap", "discord"],
      ["gap", undefined],
      ["set.tool", "read"],
    ]);
    r2.recordSettings(settings);
    expect(linesOf("agent-list-fail")).toEqual([
      ["set", undefined],
      ["set.cap", "discord"],
      ["gap", undefined],
      ["set.tool", "read"],
      ["set", undefined],
      ["set.cap", "discord"],
      ["set.tool", "bash"],
      ["set.tool", "read"],
    ]);
  });

  it("says in the line and in the report how many settings rows follow, and reports the surviving names and how many rows were recorded", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const failing = (failAt: number) => {
      let calls = 0;
      return (fd: number, data: Buffer) => {
        calls += 1;
        if (calls === failAt) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        return writeSync(fd, data);
      };
    };
    const linesOf = (agent: string) =>
      auditTrail(agent, home)
        .files.flatMap((file) => file.lines)
        .map((line) => [line.n, line.k, line.name, line.step]);
    const sessionsOf = (agent: string) =>
      formatReport(auditTrail(agent, home))
        .filter((text) => text.includes(" session: "))
        .map((text) => text.slice(text.indexOf("session:")));
    const settings = { prov: "p", model: "m", caps: ["discord"], tools: ["read"] };

    // The only tool row is lost, and nothing follows it: no gap line names it.
    const alone = rec("agent-lost-only", clock, { write: failing(3) });
    alone.recordSettings(settings);
    expect(linesOf("agent-lost-only")).toEqual([
      [1, "set", undefined, undefined],
      [2, "set.cap", "discord", 1],
    ]);
    const lost = auditTrail("agent-lost-only", home);
    expect(lost.files[0].lines[0]).toMatchObject({ caps: 1, tools: 1 });
    const message = "a settings line announces 1 capabilities and 1 tools, 1 and 0 have a line";
    expect(lost.findings).toEqual([{ file: alone.path, row: 1, message, fatal: true }]);
    expect(formatReport(lost)).toContain("The files have 1 fault(s); --check lists them.");
    const said: string[] = [];
    const write = (text: string) => said.push(text);
    expect(runAudit({ agent: "agent-lost-only", home, check: true, write })).toBe(1);
    expect(said).toEqual([`${alone.path}:1: ${message}`]);
    const exitCodes = (agent: string) =>
      [{}, { check: true }, { json: true }, { json: true, check: true }].map((flags) =>
        runAudit({ agent, home, ...flags, write: () => {} }),
      );
    expect(exitCodes("agent-lost-only")).toEqual([1, 1, 1, 1]);
    expect(sessionsOf("agent-lost-only")).toEqual([
      "session: model p m, capabilities discord, tools (0 of 1 recorded)",
    ]);
    alone.recordSettings(settings);
    expect(linesOf("agent-lost-only").map((line) => line[1])).toEqual([
      "set",
      "set.cap",
      "gap",
      "set",
      "set.cap",
      "set.tool",
    ]);
    expect(
      auditTrail("agent-lost-only", home).findings.map((finding) => finding.message),
    ).toContain("a settings line announces 1 capabilities and 1 tools, 1 and 0 have a line");
    expect(sessionsOf("agent-lost-only")).toEqual([
      "session: model p m, capabilities discord, tools (0 of 1 recorded)",
      "session: model p m, capabilities discord, tools read",
    ]);

    // A middle row is lost; the one after it gets a gap line.
    const middle = rec("agent-lost-middle", clock, { write: failing(4) });
    middle.recordSettings({ ...settings, tools: ["b", "a", "c"] });
    middle.recordSettings({ ...settings, tools: ["b", "a", "c"] });
    expect(sessionsOf("agent-lost-middle")).toEqual([
      "session: model p m, capabilities discord, tools a, c (2 of 3 recorded)",
      "session: model p m, capabilities discord, tools a, b, c",
    ]);
    expect(
      auditTrail("agent-lost-middle", home).findings.map((finding) => finding.message),
    ).toContain("a settings line announces 1 capabilities and 3 tools, 1 and 2 have a line");

    // The last row is lost, and the turn after it gets a gap line; the recorder goes on.
    const last = rec("agent-lost-last", clock, { write: failing(4) });
    last.recordSettings({ ...settings, tools: ["a", "b"] });
    last.record("turn", { org: "run" });
    last.recordSettings({ ...settings, tools: ["a", "b"] });
    expect(linesOf("agent-lost-last").map((line) => line[1])).toEqual([
      "set",
      "set.cap",
      "set.tool",
      "gap",
      "turn",
      "set",
      "set.cap",
      "set.tool",
      "set.tool",
    ]);
    expect(sessionsOf("agent-lost-last")).toEqual([
      "session: model p m, capabilities discord, tools a (1 of 2 recorded)",
      "session: model p m, capabilities discord, tools a, b",
    ]);
    expect(
      auditTrail("agent-lost-last", home).findings.map((finding) => finding.message),
    ).toContain("a settings line announces 1 capabilities and 2 tools, 1 and 1 have a line");

    // The only capability row is lost: the report does not leave the capabilities out.
    const cap = rec("agent-lost-cap", clock, { write: failing(2) });
    cap.recordSettings(settings);
    expect(sessionsOf("agent-lost-cap")).toEqual([
      "session: model p m, capabilities (0 of 1 recorded), tools read",
    ]);
    expect(auditTrail("agent-lost-cap", home).findings.map((finding) => finding.message)).toContain(
      "a settings line announces 1 capabilities and 1 tools, 0 and 1 have a line",
    );

    // One row more than announced, for a set that is not the first line.
    const more = rec("agent-one-more", clock);
    more.recordSettings(settings);
    const step = more.record("set", { prov: "p", model: "n", caps: 0, tools: 0 });
    more.record("set.tool", { name: "read" }, { step });
    expect(sessionsOf("agent-one-more")).toEqual([
      "session: model p m, capabilities discord, tools read",
      "session: model p n, tools read (1 of 0 recorded)",
    ]);
    expect(auditTrail("agent-one-more", home).findings).toEqual([
      {
        file: more.path,
        row: 4,
        message: "a settings line announces 0 capabilities and 0 tools, 0 and 1 have a line",
        fatal: true,
      },
    ]);

    // As many rows as announced in all, but not of each kind.
    for (const [agent, kind, caps, tools, text] of [
      [
        "agent-two-tools",
        "set.tool",
        0,
        2,
        "capabilities (0 of 1 recorded), tools a, b (2 of 1 recorded)",
      ],
      [
        "agent-two-caps",
        "set.cap",
        2,
        0,
        "capabilities a, b (2 of 1 recorded), tools (0 of 1 recorded)",
      ],
    ] as const) {
      const r = rec(agent, clock);
      const head = r.record("set", { prov: "p", model: "m", caps: 1, tools: 1 });
      for (const name of ["a", "b"]) r.record(kind, { name }, { step: head });
      expect(auditTrail(agent, home).findings).toEqual([
        {
          file: r.path,
          row: 1,
          message: `a settings line announces 1 capabilities and 1 tools, ${caps} and ${tools} have a line`,
          fatal: true,
        },
      ]);
      expect(sessionsOf(agent)).toEqual([`session: model p m, ${text}`]);
      expect(exitCodes(agent)).toEqual([1, 1, 1, 1]);
    }

    // Two sets that lost different names read the same in the report; each has its fault.
    let calls = 0;
    const twice = rec("agent-lost-twice", clock, {
      write: (fd, data) => {
        calls += 1;
        // 1 set, 2 bash (lost), 3 the gap line, 4 read, 5 set, 6 edit (lost).
        if (calls === 2 || calls === 6)
          throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        return writeSync(fd, data);
      },
    });
    twice.recordSettings({ prov: "p", model: "m", caps: [], tools: ["bash", "read"] });
    twice.recordSettings({ prov: "p", model: "m", caps: [], tools: ["edit", "read"] });
    expect(sessionsOf("agent-lost-twice")).toEqual([
      "session: model p m, tools read (1 of 2 recorded)",
    ]);
    const both = auditTrail("agent-lost-twice", home);
    expect(both.files[0].lines.map((line) => [line.k, line.name])).toEqual([
      ["set", undefined],
      ["gap", undefined],
      ["set.tool", "read"],
      ["set", undefined],
      ["gap", undefined],
      ["set.tool", "read"],
    ]);
    const short = "a settings line announces 0 capabilities and 2 tools, 0 and 1 have a line";
    expect(both.findings.filter((f) => f.message === short).map((f) => f.row)).toEqual([1, 4]);

    // No tool at all: the set is whole, and the report says `no tools`.
    const none = rec("agent-no-tools", clock);
    none.recordSettings({ prov: "p", model: "m", caps: [], tools: [] });
    expect(sessionsOf("agent-no-tools")).toEqual(["session: model p m, no tools"]);
    expect(auditTrail("agent-no-tools", home).findings).toEqual([]);
  });

  it("writes a set again when only its provider, role, thinking level, capability or tool changed", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const base = {
      prov: "p1",
      model: "m",
      role: "builder",
      think: "high" as const,
      caps: ["discord"],
      tools: ["read"],
    };
    const variants = [
      ["prov", { prov: "p2" }],
      ["role", { role: "reviewer" }],
      ["think", { think: "low" as const }],
      ["caps", { caps: ["flair"] }],
      ["tools", { tools: ["bash"] }],
    ] as const;
    for (const [name, change] of variants) {
      const agent = `agent-${name}`;
      const r = rec(agent, clock);
      r.recordSettings(base);
      r.recordSettings({ ...base, ...change });
      r.recordSettings({ ...base, ...change });
      r.recordSettings(base);
      const read = auditTrail(agent, home);
      const lines = read.files.flatMap((file) => file.lines);
      const sets = lines.filter((line) => line.k === "set");
      expect(sets).toHaveLength(3);
      for (const set of sets) {
        expect(set.caps).toBe(1);
        expect(set.tools).toBe(1);
      }
      const namesOf = (kind: string) =>
        sets.map((set) =>
          lines.filter((line) => line.k === kind && line.step === set.n).map((line) => line.name),
        );
      const changed = { ...base, ...change };
      expect(namesOf("set.cap")).toEqual([base.caps, [...changed.caps], base.caps]);
      expect(namesOf("set.tool")).toEqual([base.tools, [...changed.tools], base.tools]);
      expect(read.findings).toEqual([]);
      const sessions = formatReport(read).filter((text) => text.includes(" session: "));
      expect(sessions).toHaveLength(2);
      expect(sessions[0]).not.toBe(sessions[1]);
    }
  });

  it("writes earlier settings again when other ones were lost in between", () => {
    let calls = 0;
    const r = rec(
      "agent-between",
      { t: Date.UTC(2026, 11, 27, 9, 0, 0) },
      {
        write: (fd, data) => {
          calls += 1;
          if (calls === 2) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
          return writeSync(fd, data);
        },
      },
    );
    for (const model of ["one", "two", "one"])
      r.recordSettings({ prov: "p", model, caps: [], tools: [] });
    const lines = auditTrail("agent-between", home).files.flatMap((file) => file.lines);
    expect(lines.map((line) => [line.k, line.model])).toEqual([
      ["set", "one"],
      ["gap", undefined],
      ["set", "one"],
    ]);
  });

  it("writes the lines once when names become other or fields stand in another order", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const linesOf = (agent: string) =>
      auditTrail(agent, home)
        .files.flatMap((file) => file.lines)
        .map((line) => [line.k, line.name]);

    const normalized = rec("agent-other-same", clock);
    normalized.recordSettings({ prov: "p", model: "m", caps: ["bad 1!"], tools: [] });
    normalized.recordSettings({ prov: "p", model: "m", caps: ["bad 2!"], tools: [] });
    expect(linesOf("agent-other-same")).toEqual([
      ["set", undefined],
      ["set.cap", "other"],
    ]);

    const reordered = rec("agent-field-order", clock);
    reordered.recordSettings({
      role: "builder",
      prov: "p",
      model: "m",
      think: "high",
      caps: ["discord"],
      tools: ["read"],
    });
    reordered.recordSettings({
      tools: ["read"],
      caps: ["discord"],
      think: "high",
      model: "m",
      prov: "p",
      role: "builder",
    });
    expect(linesOf("agent-field-order")).toEqual([
      ["set", undefined],
      ["set.cap", "discord"],
      ["set.tool", "read"],
    ]);
  });

  it("prints each different set of settings once across processes", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const base = {
      role: "builder",
      prov: "ollama",
      model: "glm-5.3",
      think: "high" as const,
      caps: ["discord", "flair"],
      tools: ["bash", "read"],
    };
    const first = rec("agent-report", clock, { boot: "0".repeat(16) });
    first.recordSettings(base);
    first.stop(0);
    const second = rec("agent-report", clock, { boot: "1".repeat(16) });
    second.recordSettings(base);
    second.recordSettings({ ...base, model: "glm-6" });
    second.recordSettings({ ...base, model: "glm-6", tools: ["bash", "write"] });
    second.recordSettings({ ...base, model: "glm-6", tools: ["bash", "write"], caps: ["discord"] });
    second.recordSettings(base);
    // A slash in a name: two providers, not the same settings.
    second.recordSettings({ ...base, prov: "a/b", model: "c" });
    second.recordSettings({ ...base, prov: "a", model: "b/c" });
    // Names that are words of the line.
    const { role: _, ...noRole } = base;
    second.recordSettings({ ...noRole, prov: "role", model: "builder" });
    second.recordSettings({
      role: "builder",
      prov: "thinking",
      model: "high",
      caps: base.caps,
      tools: base.tools,
    });
    second.recordSettings({ ...base, caps: [] });
    second.recordSettings({ ...base, tools: [] });
    second.stop(0);
    const read = auditTrail("agent-report", home);
    const sets = read.files.flatMap((file) => file.lines).filter((line) => line.k === "set");
    expect(sets).toHaveLength(12);
    const report = formatReport(read);
    const sessions = report
      .filter((text) => text.includes(" session: "))
      .map((text) => text.slice(text.indexOf("session:")));
    expect(sessions).toEqual([
      "session: role builder, model ollama glm-5.3, thinking high, capabilities discord, flair, tools bash, read",
      "session: role builder, model ollama glm-6, thinking high, capabilities discord, flair, tools bash, read",
      "session: role builder, model ollama glm-6, thinking high, capabilities discord, flair, tools bash, write",
      "session: role builder, model ollama glm-6, thinking high, capabilities discord, tools bash, write",
      "session: role builder, model a/b c, thinking high, capabilities discord, flair, tools bash, read",
      "session: role builder, model a b/c, thinking high, capabilities discord, flair, tools bash, read",
      "session: model role builder, thinking high, capabilities discord, flair, tools bash, read",
      "session: role builder, model thinking high, capabilities discord, flair, tools bash, read",
      "session: role builder, model ollama glm-5.3, thinking high, tools bash, read",
      "session: role builder, model ollama glm-5.3, thinking high, capabilities discord, flair, no tools",
    ]);
  });

  it("prints of a time range the settings that begin in it, whole", () => {
    const start = Date.UTC(2026, 11, 27, 9, 0, 0);
    const clock = { t: start };
    // Each line is a second after the one before: three sets of three lines.
    const r = rec("agent-range", clock, {
      write: (fd, data) => {
        clock.t += 1000;
        return writeSync(fd, data);
      },
    });
    for (const model of ["m1", "m2", "m3"])
      r.recordSettings({ prov: "p", model, caps: ["discord"], tools: ["read"] });
    const read = auditTrail("agent-range", home);
    expect(read.findings).toEqual([]);
    const report = formatReport(read, start + 1000, start + 3000);
    expect(report.filter((text) => text.includes("session:"))).toEqual([
      expect.stringMatching(/ session: model p m2, capabilities discord, tools read$/),
    ]);
  });

  it("refuses a hand-made set.tool line with a list, a number or a space in name", () => {
    for (const [index, name] of [
      [0, ["read"]],
      [1, 1],
      [2, "a b"],
    ] as const) {
      const agent = `agent-hand-${index}`;
      forge(agent, { k: "set.tool", name });
      const out: string[] = [];
      expect(runAudit({ agent, home, check: true, write: (text) => out.push(text) })).toBe(1);
      expect(out.join("\n")).toContain("a damaged line");
    }
  });

  it("writes other for a value without the form of a name, in each name field and in the thinking level of the settings", () => {
    const bad = ["café", "a b", "a\n", "", "x".repeat(65)];
    const r = rec("agent-forms", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    for (const [i, name] of bad.entries()) {
      r.recordSettings({ prov: `p${i}`, model: "m", caps: [name], tools: [name] });
      r.recordSettings({ role: name, prov: name, model: name, think: name, caps: [], tools: [] });
    }
    r.recordSettings({ prov: "p", model: "m", think: "no-level", caps: [], tools: [] });
    const lines = auditTrail("agent-forms", home).files.flatMap((file) => file.lines);
    const shown = lines.map(({ k, name, role, prov, model, think }) =>
      k === "set" ? [role, prov, model, think] : name,
    );
    expect(shown.pop()).toEqual([undefined, "p", "m", "other"]);
    expect(shown).toEqual(
      bad.flatMap((_, i) => [
        [undefined, `p${i}`, "m", undefined],
        "other",
        "other",
        ["other", "other", "other", "other"],
      ]),
    );
  });

  it("writes a tool or capability name that is not one as other, without its text", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-odd", clock);
    r.recordSettings({
      prov: "p",
      model: "m",
      tools: ["read", "bad tool!"],
      caps: ["flair", "bad cap!"],
    });
    const raw = readFileSync(r.path, "utf8");
    expect(raw).not.toContain("bad tool!");
    expect(raw).not.toContain("bad cap!");
    const lines = auditTrail("agent-odd", home).files.flatMap((file) => file.lines);
    expect(lines.map((line) => [line.k, line.name])).toEqual([
      ["set", undefined],
      ["set.cap", "flair"],
      ["set.cap", "other"],
      ["set.tool", "other"],
      ["set.tool", "read"],
    ]);
  });

  it("writes under BOB_STATE_DIR/trail/<agent> when home is omitted", () => {
    const stateDir = process.env.BOB_STATE_DIR ?? "";
    expect(isAbsolute(stateDir)).toBe(true);
    const r = new TrailRecorder({
      agent: "agent-state",
      now: () => new Date(Date.UTC(2026, 11, 27, 9, 0, 0)),
      mono: () => 0,
    });
    expect(r.start({ ver: "1.0.0", pid: 1011 })).toBe(1);
    expect(r.stop(0)).toBe(2);

    const expectedDir = join(stateDir, "trail", "agent-state", "2026-12");
    expect(r.path).toBe(join(expectedDir, `${r.boot}.jsonl`));
    expect(existsSync(r.path)).toBe(true);
    const read = auditTrail("agent-state");
    expect(read.findings).toEqual([]);
    expect(read.files).toHaveLength(1);
    expect(read.files[0].path).toBe(r.path);
  });

  it("ignores relative BOB_STATE_DIR and writes under HOME/.bob/trail", () => {
    for (const [label, stateDir] of [
      ["unset", undefined],
      ["relative", "state"],
    ] as const) {
      const childHome = join(home, label, "home");
      const childCwd = join(home, label, "cwd");
      mkdirSync(childHome, { recursive: true });
      mkdirSync(childCwd, { recursive: true });

      const env: NodeJS.ProcessEnv = { ...process.env, HOME: childHome };
      if (stateDir === undefined) {
        delete env.BOB_STATE_DIR;
      } else {
        env.BOB_STATE_DIR = stateDir;
      }

      const res = runScript(
        `open-${label}.ts`,
        [
          `import { openTrail } from ${JSON.stringify(recordModule)};`,
          `openTrail({ agent: "agent-a" });`,
        ],
        { env, cwd: childCwd },
      );
      expect(res.status, res.stderr).toBe(0);
      expect(readdirSync(childCwd)).toEqual([]);

      const read = auditTrail("agent-a", childHome);
      expect(read.findings).toEqual([]);
      expect(read.files).toHaveLength(1);
      const expectedAgentDir = join(childHome, ".bob", "trail", "agent-a");
      expect(dirname(dirname(read.files[0].path))).toBe(expectedAgentDir);
      expect(read.files[0].lines.map((l) => l.k)).toEqual(["start", "stop"]);
    }
  }, 25_000);
});

describe("the trail of a process", () => {
  it("writes stop with rc 3 on process.exit(3) and rc 0 on normal completion", () => {
    const res3 = runScript("exit3.ts", [
      `import { openTrail } from ${JSON.stringify(recordModule)};`,
      `openTrail({ agent: "agent-exit3" });`,
      "process.exit(3);",
    ]);
    expect(res3.status).toBe(3);
    const read3 = auditTrail("agent-exit3", home);
    expect(read3.findings).toEqual([]);
    expect(read3.files).toHaveLength(1);
    expect(read3.files[0].lines.map((l) => l.k)).toEqual(["start", "stop"]);
    expect(read3.files[0].lines[1].rc).toBe(3);

    const res0 = runScript("exit0.ts", [
      `import { openTrail } from ${JSON.stringify(recordModule)};`,
      `openTrail({ agent: "agent-exit0" });`,
    ]);
    expect(res0.status).toBe(0);
    const read0 = auditTrail("agent-exit0", home);
    expect(read0.findings).toEqual([]);
    expect(read0.files).toHaveLength(1);
    expect(read0.files[0].lines.map((l) => l.k)).toEqual(["start", "stop"]);
    expect(read0.files[0].lines[1].rc).toBe(0);
  }, 25_000);

  it("does not make a trail again that is removed while its stop line is written", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    let during = (): void => {};
    const now = (): Date => {
      during();
      return new Date(clock.t);
    };
    const r = new TrailRecorder({ agent: "agent-a", home, now });
    r.start({ ver: "1.0.0", pid: 1009 });
    during = () => rmSync(join(home, ".bob"), { recursive: true, force: true });
    expect(r.stop(0)).toBeUndefined();
    expect(existsSync(join(home, ".bob"))).toBe(false);
  });

  for (const what of ["file", "folder"]) {
    it(`does not make a late trail again whose ${what} is removed before its stop line`, () => {
      const base = join(home, ".bob", "trail");
      mkdirSync(dirname(base), { recursive: true });
      writeFileSync(base, "in the way");
      let during = (): void => {};
      const now = (): Date => {
        during();
        return new Date(Date.UTC(2026, 11, 27, 9, 0, 0));
      };
      const r = new TrailRecorder({ agent: "agent-a", home, now });
      expect(r.start({ ver: "1.0.0", pid: 1010 })).toBeUndefined();
      rmSync(base);
      const made: boolean[] = [];
      during = () => {
        made.push(existsSync(r.path));
        if (existsSync(r.path)) rmSync(what === "file" ? r.path : base, { recursive: true });
      };
      expect(r.stop(7)).toBeUndefined();
      // The line for the hole made the file, and the stop line found it gone.
      expect(made).toEqual([false, true]);
      expect(existsSync(r.path)).toBe(false);
    });
  }

  it("does not make a removed trail again only for the stop line", () => {
    const res = runScript("removed.ts", [
      `import { rmSync } from "node:fs";`,
      `import { openTrail } from ${JSON.stringify(recordModule)};`,
      `openTrail({ agent: "agent-a" });`,
      `rmSync(process.env.BOB_STATE_DIR, { recursive: true });`,
    ]);
    expect(res.status).toBe(0);
    expect(existsSync(join(home, ".bob"))).toBe(false);
  }, 25_000);

  it("makes a late trail on exit when a blocking file at trail is removed", () => {
    mkdirSync(join(home, ".bob"), { recursive: true });
    writeFileSync(join(home, ".bob", "trail"), "not a folder");
    const res = runScript("late.ts", [
      `import { rmSync } from "node:fs";`,
      `import { join } from "node:path";`,
      `import { openTrail } from ${JSON.stringify(recordModule)};`,
      `const r = openTrail({ agent: "agent-a" });`,
      `if (r.record("turn", { org: "run" }) !== undefined) process.exit(2);`,
      `rmSync(join(process.env.BOB_STATE_DIR ?? "", "trail"));`,
    ]);
    expect(res.status, res.stderr).toBe(0);

    const read = auditTrail("agent-a", home);
    expect(read.files).toHaveLength(1);
    const lines = read.files[0].lines;
    expect(lines.map((l) => l.k)).toEqual(["gap", "stop"]);
    expect(lines[0].n).toBe(3);
    expect(lines[0].from).toBe(1);
    expect(lines[0].to).toBe(2);
    expect(lines[1].n).toBe(4);
    expect(lines[1].rc).toBe(0);
  }, 25_000);

  it("keeps earlier lines on SIGKILL without a stop line and reports it", () => {
    const res = runScript("sigkill.ts", [
      `import { openTrail } from ${JSON.stringify(recordModule)};`,
      `const r = openTrail({ agent: "agent-kill" });`,
      `r.setRegisteredTools(["bash"]);`,
      `const n = r.record("turn", { org: "run" });`,
      `r.runInTurn({ n }, () => r.record("tool", { name: "bash" }));`,
      `process.kill(process.pid, "SIGKILL");`,
    ]);
    expect(res.signal).toBe("SIGKILL");

    const read = auditTrail("agent-kill", home);
    expect(read.findings).toEqual([]);
    expect(read.files).toHaveLength(1);
    expect(read.files[0].lines.map((l) => l.k)).toEqual(["start", "turn", "tool"]);

    const out: string[] = [];
    expect(runAudit({ agent: "agent-kill", home, write: (line) => out.push(line) })).toBe(0);
    expect(out.join("\n")).toContain("ended without a stop line");
  }, 25_000);

  it("links child process start parent to the parent boot id", () => {
    const childScript = join(home, "child.ts");
    writeFileSync(
      childScript,
      [
        `import { openTrail } from ${JSON.stringify(recordModule)};`,
        `openTrail({ agent: "agent-tree" });`,
      ].join("\n"),
    );
    const res = runScript("parent.ts", [
      `import { spawnSync } from "node:child_process";`,
      `import { openTrail } from ${JSON.stringify(recordModule)};`,
      `openTrail({ agent: "agent-tree" });`,
      `const child = spawnSync(process.execPath, [${JSON.stringify(childScript)}], {`,
      "  timeout: 20_000,",
      "});",
      "if (child.status !== 0) process.exit(child.status ?? 1);",
    ]);
    expect(res.status).toBe(0);

    const read = auditTrail("agent-tree", home);
    expect(read.findings).toEqual([]);
    expect(read.files).toHaveLength(2);
    const starts = read.files.map((f) => f.lines[0]);
    const first = starts.filter((l) => !Object.hasOwn(l, "parent"));
    const second = starts.filter((l) => Object.hasOwn(l, "parent"));
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(/^[0-9a-f]{16}$/.test(String(first[0].boot))).toBe(true);
    expect(second[0].parent).toBe(first[0].boot);
  }, 25_000);
});

describe("the reader", () => {
  it("--check exits 1 and names exactly the damaged rows", () => {
    const cleanPath = writeCleanTrail("agent-clean");
    const cleanRows = readFileSync(cleanPath, "utf8").split("\n").filter(Boolean);

    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    let calls = 0;
    const gapRec = rec("agent-gap", clock, {
      write: (fd, data) => {
        calls += 1;
        if (calls === 2 || calls === 3) {
          throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        }
        return writeSync(fd, data);
      },
    });
    gapRec.start({ ver: "1.0.0", pid: 999001 });
    gapRec.record("turn", { org: "run" });
    gapRec.record("tool", { name: "read" });
    gapRec.record("turn.end", { org: "run", res: "ok" });
    gapRec.stop(0);
    const gapRows = readFileSync(gapRec.path, "utf8").split("\n").filter(Boolean);

    const cases = [
      {
        agent: "agent-clean",
        path: cleanPath,
        base: cleanRows,
        edit: (rows: string[]) => [
          rows[0],
          rows[1],
          rows[2].replace('"res":"ok"', '"res":"failed"'),
          rows[3],
        ],
        wanted: ["3: changed, or a line before it was changed, added or removed"],
      },
      {
        agent: "agent-clean",
        path: cleanPath,
        base: cleanRows,
        edit: (rows: string[]) => [rows[0], rows[2], rows[3]],
        wanted: [
          "2: changed, or a line before it was changed, added or removed",
          "2: the numbers do not go on: 3 after 1",
        ],
      },
      {
        agent: "agent-clean",
        path: cleanPath,
        base: cleanRows,
        edit: (rows: string[]) => [rows[0], rows[1], rows[1], rows[2], rows[3]],
        wanted: [
          "3: changed, or a line before it was changed, added or removed",
          "3: the numbers do not go on: 2 after 2",
        ],
      },
      {
        agent: "agent-clean",
        path: cleanPath,
        base: cleanRows,
        edit: (rows: string[]) => [rows[0], rows[1], "", rows[2], rows[3]],
        wanted: ["3: a damaged line", "4: the numbers do not go on: 3 after 3"],
      },
      {
        agent: "agent-clean",
        path: cleanPath,
        base: cleanRows,
        edit: (rows: string[]) => [rows[0], "not json{", rows[2], rows[3]],
        wanted: ["2: a damaged line"],
      },
      {
        agent: "agent-clean",
        path: cleanPath,
        base: cleanRows,
        edit: (rows: string[]) => [
          rows[0],
          rows[1].replace('"n":2', '"n":9007199254740991'),
          rows[2],
          rows[3],
        ],
        wanted: [
          "2: changed, or a line before it was changed, added or removed",
          "2: the numbers do not go on: 9007199254740991 after 1",
          "3: the numbers do not go on: 3 after 9007199254740991",
        ],
      },
      {
        agent: "agent-gap",
        path: gapRec.path,
        base: gapRows,
        edit: (rows: string[]) => [rows[0], rows[1].replace('"to":3', '"to":2'), rows[2], rows[3]],
        wanted: ["2: a damaged line", "3: the numbers do not go on: 5 after 2"],
      },
    ];

    for (const c of cases) {
      writeFileSync(c.path, `${c.edit(c.base).join("\n")}\n`);
      const out: string[] = [];
      expect(runAudit({ agent: c.agent, home, check: true, write: (line) => out.push(line) })).toBe(
        1,
      );
      expect(out).toEqual(c.wanted.map((text) => `${c.path}:${text}`));
    }
  });

  it("calls a row damaged when a field is wrong, also with the right hash", () => {
    const path = writeCleanTrail("agent-a");
    const first = readFileSync(path, "utf8").split("\n")[0] ?? "";
    const good = {
      v: 1,
      agent: "agent-a",
      boot: JSON.parse(first).boot,
      n: 2,
      t: "2026-12-27T09:00:00.000Z",
      mt: 0,
      k: "turn",
    };
    const findingsFor = (fields: object | null): string[] => {
      const body = JSON.stringify(fields);
      const hash = createHash("sha256").update(JSON.parse(first).h).update(body).digest("hex");
      writeFileSync(path, `${first}\n${body.slice(0, -1)},"h":"${hash}"}\n`);
      return auditTrail("agent-a", home).findings.map((finding) => finding.message);
    };
    expect(findingsFor(good)).toEqual([]);
    const gap = { ...good, k: "gap", why: "other" };
    for (const wrong of [
      { ...good, v: 2 },
      { ...good, agent: "agent-b" },
      { ...good, boot: "0123456789abcdef" },
      { ...good, n: 0 },
      { ...good, n: 1.5 },
      { ...good, n: "2" },
      { ...good, k: undefined },
      { ...good, job: "\u001B[2J" },
      { ...good, job: "\u009B2J" },
      { ...good, t: "yesterday" },
      { ...good, t: 5 },
      { ...gap, n: 3, from: 0, to: 2 },
      { ...gap, n: 3, from: "2", to: 2 },
      { ...gap, n: 3, from: 2, to: 1 },
      { ...gap, n: 3, from: 3, to: 2 },
      [good],
      null,
    ])
      expect(findingsFor(wrong)).toEqual(["a damaged line"]);
    writeFileSync(path, `${first}\n${JSON.stringify(good)}\n`);
    expect(auditTrail("agent-a", home).findings.map((f) => f.message)).toEqual(["a damaged line"]);
  });

  it("flags rows of another shape with a valid hash chain and accepts placeholder words", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-shape", clock);
    r.setRegisteredTools(["read"]);
    r.start({ ver: "1.0.0", pid: 999005 });
    const turn = r.record("turn", { org: "run" });
    const step = r.record("tool", { name: "read", bytes: 10 }, { turn });
    r.record("tool.end", { name: "read", bytes: 10, res: "ok", ms: 5 }, { turn, step });
    r.record("turn.end", { org: "run", res: "ok", ms: 10 }, { turn });
    r.stop(0);
    const baseRows = readFileSync(r.path, "utf8").split("\n").filter(Boolean);

    const stripHash = (row: string): string => `${row.slice(0, -(64 + ',"h":""}'.length))}}`;
    const rechain = (
      rows: readonly string[],
      rowIndex: number,
      mutate: (row: Record<string, unknown>) => void,
    ): string[] => {
      const out = [...rows];
      let prev = (JSON.parse(rows[rowIndex - 1]) as { h: string }).h;
      const target = JSON.parse(rows[rowIndex]) as Record<string, unknown>;
      delete target.h;
      mutate(target);
      const body = JSON.stringify(target);
      const hash = createHash("sha256").update(prev).update(body).digest("hex");
      out[rowIndex] = `${body.slice(0, -1)},"h":"${hash}"}`;
      prev = hash;
      for (let i = rowIndex + 1; i < rows.length; i += 1) {
        const nextBody = stripHash(rows[i]);
        const nextHash = createHash("sha256").update(prev).update(nextBody).digest("hex");
        out[i] = `${nextBody.slice(0, -1)},"h":"${nextHash}"}`;
        prev = nextHash;
      }
      return out;
    };

    const cases: {
      name: string;
      rowIndex: number;
      mutate: (row: Record<string, unknown>) => void;
    }[] = [
      {
        name: "mt removed",
        rowIndex: 3,
        mutate: (row) => {
          delete row.mt;
        },
      },
      {
        name: "mt below zero",
        rowIndex: 3,
        mutate: (row) => {
          row.mt = -1;
        },
      },
      {
        name: "mt text",
        rowIndex: 3,
        mutate: (row) => {
          row.mt = "0";
        },
      },
      ...["1", "2026-02-31T00:00:00.000Z", "MARKER 12/27/2026", "2026-12-27T09:00:00Z"].map(
        (t) => ({
          name: `the time ${t}`,
          rowIndex: 3,
          mutate: (row: Record<string, unknown>) => {
            row.t = t;
          },
        }),
      ),
      {
        name: "k oops",
        rowIndex: 3,
        mutate: (row) => {
          row.k = "oops";
        },
      },
      {
        name: "an unknown kind without a field of its own",
        rowIndex: 3,
        mutate: (row) => {
          row.k = "oops";
          for (const key of ["name", "bytes", "res", "ms"]) delete row[key];
        },
      },
      {
        name: "k constructor",
        rowIndex: 3,
        mutate: (row) => {
          row.k = "constructor";
        },
      },
      {
        name: "extra field",
        rowIndex: 3,
        mutate: (row) => {
          row.note = "MARKER";
        },
      },
      {
        name: "field with a name that every object has",
        rowIndex: 3,
        mutate: (row) => {
          row.constructor = "read";
        },
      },
      {
        name: "number field text",
        rowIndex: 3,
        mutate: (row) => {
          row.bytes = "five";
        },
      },
      {
        name: "org boolean",
        rowIndex: 1,
        mutate: (row) => {
          row.org = false;
        },
      },
      {
        name: "turn zero",
        rowIndex: 3,
        mutate: (row) => {
          row.turn = 0;
        },
      },
      {
        name: "step text",
        rowIndex: 3,
        mutate: (row) => {
          row.step = "1";
        },
      },
      {
        name: "tool name with space",
        rowIndex: 3,
        mutate: (row) => {
          row.name = "bad tool";
        },
      },
    ];

    for (const c of cases) {
      const edited = rechain(baseRows, c.rowIndex, c.mutate);
      writeFileSync(r.path, `${edited.join("\n")}\n`);

      const checkOut: string[] = [];
      expect(
        runAudit({ agent: "agent-shape", home, check: true, write: (l) => checkOut.push(l) }),
        c.name,
      ).toBe(1);
      expect(checkOut, c.name).toEqual([`${r.path}:${c.rowIndex + 1}: a damaged line`]);

      const jsonOut: string[] = [];
      expect(
        runAudit({ agent: "agent-shape", home, json: true, write: (l) => jsonOut.push(l) }),
        c.name,
      ).toBe(1);
      expect(jsonOut, c.name).toHaveLength(1);
      expect(jsonOut[0], c.name).not.toContain("MARKER");
      const parsed = JSON.parse(jsonOut[0]) as Record<string, unknown>[];
      const expected = edited
        .filter((_, index) => index !== c.rowIndex)
        .map((row) => JSON.parse(row) as Record<string, unknown>);
      expect(parsed, c.name).toEqual(expected);
    }

    // Two fields of one name: JSON takes the last, and the hash is right.
    const last = JSON.parse(baseRows[4]) as { h: string };
    const body = stripHash(baseRows[5]).replace('"k":"stop"', '"k":"MARKER","k":"stop"');
    const hash = createHash("sha256").update(last.h).update(body).digest("hex");
    const twice = [...baseRows.slice(0, 5), `${body.slice(0, -1)},"h":"${hash}"}`];
    writeFileSync(r.path, `${twice.join("\n")}\n`);
    expect(
      auditTrail("agent-shape", home).findings.map(({ row, message }) => [row, message]),
    ).toEqual([[6, "a damaged line"]]);

    const words = rec("agent-words", clock, { jobs: ["nightly"] });
    words.setRegisteredTools(["read"]);
    words.start({ ver: "bad-ver", pid: 1 });
    words.start({ ver: "1.0.0", pid: 1, parent: "bad-parent" });
    words.record("turn", { org: "bad-org" });
    words.record("turn", { org: "run", job: "bad-job" });
    words.record("tool", { name: "bad-tool" });
    words.record("tool", { name: "read", bytes: "bad-bytes" });
    words.record("tool", { name: Object.create(null) });
    words.stop(0);

    const wordsRead = auditTrail("agent-words", home);
    expect(wordsRead.findings).toEqual([]);
    const wordLines = wordsRead.files[0].lines;
    expect(wordLines[0].ver).toBe("other");
    expect(wordLines[1].parent).toBe("unknown");
    expect(wordLines[2].org).toBe("other");
    expect(wordLines[3].job).toBe("unlisted");
    expect(wordLines[4].name).toBe("unlisted");
    expect(wordLines[5].bytes).toBe("other");
    expect(wordLines[6]).toMatchObject({ n: 7, k: "tool", name: "unlisted" });

    // A hole without its reason is a damaged line too.
    const holed = rec("agent-hole", clock);
    holed.start({ ver: "1.0.0", pid: 1 });
    const kept = readFileSync(holed.path, "utf8");
    rmSync(holed.path);
    mkdirSync(holed.path);
    holed.record("turn", { org: "run" });
    rmSync(holed.path, { recursive: true });
    writeFileSync(holed.path, kept);
    holed.stop(0);
    const holedRows = readFileSync(holed.path, "utf8").split("\n").filter(Boolean);
    expect((JSON.parse(holedRows[1]) as { k: string }).k).toBe("gap");
    const unnamed = rechain(holedRows, 1, (row) => {
      delete row.why;
    });
    writeFileSync(holed.path, `${unnamed.join("\n")}\n`);
    expect(auditTrail("agent-hole", home).findings.map((f) => f.message)).toContain(
      "a damaged line",
    );
  });

  it("handles trailing partial rows before or after stop and lines after stop", () => {
    const r1 = rec("agent-before", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    r1.start({ ver: "1.0.0", pid: 999002 });
    r1.record("turn", { org: "run" });
    writeFileSync(r1.path, '{"v":1,"partial', { flag: "a" });
    const out1: string[] = [];
    expect(runAudit({ agent: "agent-before", home, check: true, write: (l) => out1.push(l) })).toBe(
      0,
    );
    expect(out1).toEqual([`${r1.path}:3: a last line without its end`]);
    expect(auditTrail("agent-before", home).findings).toEqual([
      { file: r1.path, row: 3, message: "a last line without its end", fatal: false },
    ]);

    const pathAfter = writeCleanTrail("agent-after");
    const cleanText = readFileSync(pathAfter, "utf8");
    writeFileSync(pathAfter, `${cleanText}{"v":1,"partial`);
    const out2: string[] = [];
    expect(runAudit({ agent: "agent-after", home, check: true, write: (l) => out2.push(l) })).toBe(
      1,
    );
    expect(out2).toEqual([`${pathAfter}:5: a last line without its end`]);
    expect(auditTrail("agent-after", home).findings).toEqual([
      { file: pathAfter, row: 5, message: "a last line without its end", fatal: true },
    ]);

    const pathExtra = writeCleanTrail("agent-extra");
    const rows = readFileSync(pathExtra, "utf8").split("\n").filter(Boolean);
    writeFileSync(pathExtra, `${[...rows, rows[1]].join("\n")}\n`);
    const out3: string[] = [];
    expect(runAudit({ agent: "agent-extra", home, check: true, write: (l) => out3.push(l) })).toBe(
      1,
    );
    expect(out3).toContain(`${pathExtra}:5: a line after the stop`);
  });

  it("makes a removed file again at a later step, without the lines before it", () => {
    const r = rec("agent-back", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    expect(r.start({ ver: "1.0.0" })).toBe(1);
    rmSync(r.path);
    expect(r.record("turn", { org: "run" })).toBe(2);
    expect(existsSync(r.path)).toBe(true);
    expect(r.stop(0)).toBe(3);
    const { files, findings } = auditTrail("agent-back", home);
    expect(files.map((file) => file.lines.map(({ n, k }) => [n, k]))).toEqual([
      [
        [2, "turn"],
        [3, "stop"],
      ],
    ]);
    expect(findings.map(({ row, fatal }) => [row, fatal])).toEqual([
      [1, true],
      [1, true],
    ]);
  });

  it("exits 1 in every form of the command for each fault that stands alone", () => {
    const late = rec("agent-late", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    late.start({ ver: "1.0.0", what: "run" });
    late.record("stop", { rc: 0 });
    late.record("turn", { org: "run" });

    const hole = rec("agent-hole", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    hole.start({ ver: "1.0.0", what: "run" });
    hole.record("stop", { rc: 0 });
    const [first, second] = readFileSync(hole.path, "utf8").split("\n");
    const { h: _, ...fields } = JSON.parse(second);
    const body = JSON.stringify({ ...fields, n: 3 });
    const h = createHash("sha256").update(JSON.parse(first).h).update(body).digest("hex");
    writeFileSync(hole.path, `${first}\n${JSON.stringify({ ...fields, n: 3, h })}\n`);

    const cases = [
      { agent: "agent-late", file: late.path, row: 3, message: "a line after the stop" },
      {
        agent: "agent-hole",
        file: hole.path,
        row: 2,
        message: "the numbers do not go on: 3 after 1",
      },
    ];
    for (const { agent, ...finding } of cases) {
      expect(auditTrail(agent, home).findings).toEqual([{ ...finding, fatal: true }]);
      const codes = [{}, { check: true }, { json: true }, { json: true, check: true }].map(
        (flags) => runAudit({ agent, home, ...flags, write: () => {} }),
      );
      expect(codes).toEqual([1, 1, 1, 1]);
    }
  });

  it("--json prints only whole lines, omits a damaged row, and exits 1", () => {
    const path = writeCleanTrail("agent-a");
    const rows = readFileSync(path, "utf8").split("\n").filter(Boolean);
    const badRow = '{"damaged":"ROW_MUST_NOT_APPEAR"}';
    writeFileSync(path, `${[rows[0], badRow, rows[2], rows[3]].join("\n")}\n`);

    const out: string[] = [];
    expect(runAudit({ agent: "agent-a", home, json: true, write: (line) => out.push(line) })).toBe(
      1,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).not.toContain("ROW_MUST_NOT_APPEAR");
    const parsed = JSON.parse(out[0]) as Record<string, unknown>[];
    expect(parsed.map((l) => l.k)).toEqual(["start", "turn.end", "stop"]);
  });

  it("names every row of a file with 150,000 damaged ones", () => {
    const folder = join(home, ".bob", "trail", "agent-a", "2026-12");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${"a".repeat(16)}.jsonl`), "invalid\n".repeat(150_000));
    // Node's limit for the arguments of a call is lower than Bun's: this needs the real command.
    const res = spawnSync("node", [builtCli, "audit", "agent-a", "--check"], {
      env: { ...process.env, HOME: home, BOB_STATE_DIR: join(home, ".bob") },
      encoding: "utf8",
      maxBuffer: 100_000_000,
    });
    const rows = res.stdout.trimEnd().split("\n");
    expect([res.status, rows.length]).toEqual([1, 150_000]);
    expect(rows.at(-1)).toEndWith(":150000: a damaged line");
  }, 30_000);

  it("keeps each process turn's tools separate even with matching line numbers", () => {
    const clockA = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    // The names sort the other way round than the times do.
    const a = rec("agent-a", clockA, { boot: "f".repeat(16) });
    a.setRegisteredTools(["read"]);
    expect(a.start({ ver: "1.0.0", pid: 999101 })).toBe(1);
    const turnA = a.record("turn", { org: "run" });
    expect(turnA).toBe(2);
    expect(a.record("tool", { name: "read" }, { turn: turnA })).toBe(3);
    expect(a.record("tool.end", { name: "read", res: "ok" }, { turn: turnA, step: 3 })).toBe(4);
    expect(a.record("turn.end", { org: "run", res: "ok" }, { turn: turnA })).toBe(5);
    expect(a.stop(0)).toBe(6);

    const clockB = { t: Date.UTC(2026, 11, 27, 10, 0, 0) };
    const b = rec("agent-a", clockB, { boot: "0".repeat(16) });
    b.setRegisteredTools(["bash"]);
    expect(b.start({ ver: "1.0.0", pid: 999102 })).toBe(1);
    const turnB = b.record("turn", { org: "run" });
    expect(turnB).toBe(2);
    expect(b.record("tool", { name: "bash" }, { turn: turnB })).toBe(3);
    expect(b.record("tool.end", { name: "bash", res: "ok" }, { turn: turnB, step: 3 })).toBe(4);
    expect(b.record("turn.end", { org: "run", res: "ok" }, { turn: turnB })).toBe(5);
    expect(b.stop(0)).toBe(6);
    // A file without a line says nothing and disturbs nothing.
    writeFileSync(join(dirname(b.path), "empty.jsonl"), "");

    const read = auditTrail("agent-a", home);
    const own = read.files.map((file) => [...file.turns].map(([n, of]) => [n, of.map((l) => l.n)]));
    expect(own).toEqual([[], [[2, [3, 4, 5]]], [[2, [3, 4, 5]]]]);
    const turns = formatReport(read).filter((line) => line.includes("turn run:"));
    expect(turns).toHaveLength(2);
    expect(turns[0]).toContain("turn run: ok — 1 tools (read 1)");
    expect(turns[0]).not.toContain("bash");
    expect(turns[1]).toContain("turn run: ok — 1 tools (bash 1)");
    expect(turns[1]).not.toContain("read");
  });

  it("selects a turn by --from/--to with its tools, refusals, and result after --to", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock, { jobs: ["first", "middle", "third"] });
    r.setRegisteredTools(["read", "bash", "mail_send", "write"]);
    r.start({ ver: "1.0.0", pid: 999103 });

    clock.t = Date.UTC(2026, 11, 27, 9, 30, 0);
    const t1 = r.record("turn", { org: "run", job: "first" });
    r.record("tool", { name: "read" }, { turn: t1 });
    r.record("tool.end", { name: "read", res: "ok" }, { turn: t1, step: 3 });
    r.record("turn.end", { org: "run", job: "first", res: "ok" }, { turn: t1 });

    clock.t = Date.UTC(2026, 11, 27, 10, 30, 0);
    const t2 = r.record("turn", { org: "run", job: "middle" });
    clock.t = Date.UTC(2026, 11, 27, 10, 50, 0);
    const step2 = r.record("tool", { name: "bash" }, { turn: t2 });
    r.record("tool.end", { name: "bash", res: "ok" }, { turn: t2, step: step2 });
    r.record("tool.no", { name: "mail_send", why: "role" }, { turn: t2 });
    r.record("turn.end", { org: "run", job: "middle", res: "failed" }, { turn: t2 });

    clock.t = Date.UTC(2026, 11, 27, 11, 30, 0);
    const t3 = r.record("turn", { org: "run", job: "third" });
    const step3 = r.record("tool", { name: "write" }, { turn: t3 });
    r.record("tool.end", { name: "write", res: "ok" }, { turn: t3, step: step3 });
    r.record("turn.end", { org: "run", job: "third", res: "ok" }, { turn: t3 });

    clock.t = Date.UTC(2026, 11, 27, 11, 40, 0);
    r.stop(0);

    const out: string[] = [];
    expect(
      runAudit({
        agent: "agent-a",
        home,
        from: "2026-12-27T02:15",
        to: "2026-12-27T02:45",
        write: (line) => out.push(line),
      }),
    ).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("turn run middle: failed — 1 tools (bash 1), 1 not run (mail_send 1)");
    expect(text).not.toContain("first");
    expect(text).not.toContain("third");
    expect(text).not.toContain("start,");
    expect(text).not.toContain("stop,");
  });

  it("prints one line for each start, stop, turn and hole, and how the process stands", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const time = (): string => new Date(clock.t).toLocaleString("sv-SE");
    let full = false;
    const r = rec("agent-a", clock, {
      write: (fd, data) => {
        if (full) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        return writeSync(fd, data);
      },
    });
    r.setRegisteredTools(["read", "bash"]);
    const wanted: string[] = [];
    r.start({ ver: "1.0.0", pid: 1, parent: "0123456789abcdef" });
    wanted.push(`${time()} start, version 1.0.0, process 1, parent 0123456789abcdef`);
    clock.t += 60_000;
    const quiet = r.record("turn", { org: "mail" });
    r.record("turn.end", { org: "mail", res: "ok" }, { turn: quiet });
    wanted.push(`${time()} turn mail: ok`);
    clock.t += 60_000;
    full = true;
    r.record("tool", { name: "read" });
    full = false;
    wanted.push(`${time()} hole: steps 4 to 4 have no line (disk-full)`);
    const turn = r.record("turn", { org: "run" });
    for (const name of ["read", "read", "bash"]) r.record("tool", { name }, { turn });
    r.record("tool.end", { name: "read", res: "ok" }, { turn, step: 7 });
    r.record("tool.end", { name: "read", res: "ok" }, { turn, step: 8 });
    wanted.push(`${time()} turn run: open — 2 tools (read 2), 1 without an end (bash 1)`);
    const call = r.record("model", { prov: "prov-a", model: "model-a" });
    r.record(
      "model.end",
      { prov: "prov-a", model: "model-a", in: 1200, out: 80, res: "ok" },
      { step: call },
    );
    wanted.push(
      `${time()} outside a turn: 1 model calls (prov-a model-a ok 1; 1200 tokens in, 80 out)`,
    );
    // Process 1 stands for a process that is running and belongs to someone else.
    wanted.push(`${time()} last line; no stop line; a process 1 is running`);
    const footer = [
      "What a program does that a tool starts is not recorded.",
      "The agent's own account writes these files.",
    ];
    const report = (agent: string, bounds: { from?: string; to?: string } = {}): string[] => {
      const out: string[] = [];
      runAudit({ agent, home, ...bounds, write: (line) => out.push(line) });
      return out;
    };
    const faults = "The files have 1 fault(s); --check lists them.";
    expect(report("agent-a")).toEqual([...wanted, faults, ...footer]);
    // With a time range the report does not say how a process stands.
    expect(report("agent-a", { to: "2026-12-27T01:00" })).toEqual([wanted[0], faults, ...footer]);
    expect(report("agent-a", { from: "2026-12-27T01:02" })).toEqual([
      wanted[2],
      wanted[3],
      wanted[4],
      faults,
      ...footer,
    ]);

    clock.t = Date.UTC(2026, 11, 28, 9, 0, 0);
    const done = rec("agent-b", clock);
    done.start({ ver: "1.0.0", pid: 999104 });
    done.stop(3);
    expect(report("agent-b")).toEqual([
      `${time()} start, version 1.0.0, process 999104`,
      `${time()} stop, exit code 3`,
      "No faults found in the files.",
      ...footer,
    ]);

    clock.t = Date.UTC(2026, 11, 29, 9, 0, 0);
    const netRec = rec("agent-c", clock);
    netRec.start({ ver: "1.0.0", pid: 999105 });
    const cTurn = netRec.record("turn", { org: "run" });
    netRec.record("req", { m: "GET", host: "host-a", st: 200, ms: 2 }, { turn: cTurn });
    netRec.record("req", { m: "POST", host: "host-a", st: 201, ms: 3 }, { turn: cTurn });
    netRec.record("req", { m: "GET", err: "ECONNREFUSED", ms: 1 }, { turn: cTurn });
    // A connection that stood is not counted, also when an error ends it: only the failed ones are.
    const stood = netRec.record("conn", { host: "host-a", port: 443 }, { turn: cTurn });
    netRec.record("conn.end", { err: "ECONNRESET", ms: 5 }, { turn: cTurn, step: stood });
    netRec.record("conn", { host: "host-c", port: 443, err: "ENOTFOUND" }, { turn: cTurn });
    const gitStep = netRec.record("proc", { prog: "git", cpid: 10 }, { turn: cTurn });
    netRec.record(
      "proc.end",
      { prog: "git", rc: 0, res: "ok", ms: 4 },
      { turn: cTurn, step: gitStep },
    );
    netRec.record("proc.end", { prog: "other", res: "failed", ms: 1 }, { turn: cTurn });
    netRec.record("conn", { unix: true, err: "ENOENT" }, { turn: cTurn });
    // A program without its end, although another kind of line has its step.
    const openStep = netRec.record("proc", { prog: "bash", cpid: 12 }, { turn: cTurn });
    netRec.record("tool.end", { name: "read", res: "ok" }, { turn: cTurn, step: openStep });
    netRec.record("turn.end", { org: "run", res: "ok" }, { turn: cTurn });
    netRec.record("conn", { host: "host-a", port: 443 });
    netRec.record("conn", { host: "host-a", port: 443, err: "ENOTFOUND" });
    netRec.record("conn", { unix: true });
    netRec.record("req", { m: "GET", host: "host-a", port: 443, st: 200, ms: 1 });
    netRec.record("req", { m: "GET", host: "host-a", st: 200, err: "ABORT_ERR", ms: 1 });
    netRec.record("req", { m: "GET", err: "ENOTFOUND", ms: 1 });
    netRec.record("proc", { prog: "bash", cpid: 13 });
    const freeProc = netRec.record("proc", { prog: "git", cpid: 11 });
    netRec.record("proc.end", { prog: "git", rc: 0, res: "ok", ms: 2 }, { step: freeProc });
    netRec.record("proc.end", { prog: "other", res: "failed", ms: 1 });
    netRec.stop(0);
    expect(report("agent-c")).toEqual([
      `${time()} start, version 1.0.0, process 999105`,
      `${time()} turn run: ok — 1 tools (unlisted 1), 3 requests (host-a 2, ECONNREFUSED 1), 2 connections failed (host-c 1, local socket 1), 3 programs (git 1, other 1, bash 1)`,
      `${time()} connection to host-a:443`,
      `${time()} connection to host-a:443 failed (ENOTFOUND)`,
      `${time()} connection to a local socket`,
      `${time()} request GET: host-a:443 200`,
      `${time()} request GET: host-a 200 ABORT_ERR`,
      `${time()} request GET: ENOTFOUND`,
      `${time()} program bash: open`,
      `${time()} program git: ok`,
      `${time()} program other: failed`,
      `${time()} stop, exit code 0`,
      "No faults found in the files.",
      ...footer,
    ]);

    const talkRec = rec("agent-talk", clock);
    talkRec.setRegisteredTools(["calendar_events", "mail_search"]);
    talkRec.start({ ver: "1.0.0", pid: 999106 });
    const tTurn = talkRec.record("turn", { org: "talk" });
    const s1 = talkRec.record("tool", { name: "calendar_events" }, { turn: tTurn });
    talkRec.record(
      "tool.end",
      { name: "calendar_events", bytes: 400, got: 7, rows: 5, res: "ok", ms: 2 },
      { turn: tTurn, step: s1 },
    );
    const s2 = talkRec.record("tool", { name: "mail_search" }, { turn: tTurn });
    talkRec.record(
      "tool.end",
      { name: "mail_search", bytes: 20, got: 0, rows: 0, res: "refused", ms: 1 },
      { turn: tTurn, step: s2 },
    );
    const s3 = talkRec.record("tool", { name: "calendar_events" }, { turn: tTurn });
    talkRec.record(
      "tool.end",
      { name: "calendar_events", bytes: 250, got: 4, rows: 3, res: "ok", ms: 3 },
      { turn: tTurn, step: s3 },
    );
    const s4 = talkRec.record("tool", { name: "calendar_events" }, { turn: tTurn });
    talkRec.record(
      "tool.end",
      { name: "calendar_events", res: "failed", ms: 1 },
      { turn: tTurn, step: s4 },
    );
    talkRec.record("turn.end", { org: "talk", res: "ok" }, { turn: tTurn });
    talkRec.stop(0);
    expect(report("agent-talk")).toEqual([
      `${time()} start, version 1.0.0, process 999106`,
      `${time()} turn talk: ok — 4 tools (calendar_events 3: 11 got, 8 for the model; mail_search 1: 0 got, 0 for the model)`,
      `${time()} stop, exit code 0`,
      "No faults found in the files.",
      ...footer,
    ]);
  });

  it("prints not-taken lines in the report, including inside a turn's time", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const time = (): string => new Date(clock.t).toLocaleString("sv-SE");
    const r = rec("agent-a", clock, { jobs: ["nightly"] });
    const wanted: string[] = [];
    r.start({ ver: "1.0.0", pid: 999106 });
    wanted.push(`${time()} start, version 1.0.0, process 999106`);
    clock.t += 60_000;
    r.record("in.no", { org: "discord-dm", why: "not-allowed" });
    wanted.push(`${time()} not taken: discord-dm, not-allowed`);
    clock.t += 60_000;
    r.record("in.no", { org: "cron", job: "nightly", why: "malformed" });
    wanted.push(`${time()} not taken: cron nightly, malformed`);
    clock.t += 60_000;
    const turn = r.record("turn", { org: "run" });
    wanted.push(`${time()} turn run: ok`);
    clock.t += 60_000;
    r.record("in.no", { org: "voice", why: "busy" });
    wanted.push(`${time()} not taken: voice, busy`);
    clock.t += 60_000;
    r.record("turn.end", { org: "run", res: "ok" }, { turn });
    clock.t += 60_000;
    r.stop(0);
    wanted.push(`${time()} stop, exit code 0`);

    expect(formatReport(auditTrail("agent-a", home))).toEqual([
      ...wanted,
      "No faults found in the files.",
      "What a program does that a tool starts is not recorded.",
      "The agent's own account writes these files.",
    ]);
  });

  it("where only connections and requests stand in a row, equal ones take one line, where the first one was", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    const time = (): string => new Date(clock.t).toLocaleString("sv-SE");
    const to = { host: "flair.test", port: 443 };
    const ends: (() => void)[] = [];
    const settings = { prov: "prov-a", model: "model-a", caps: 0, tools: 0 };
    r.record("set", settings);
    const start = time();
    const turn = r.record("turn", { org: "talk" });
    const beat = (st: number) => {
      const at = time();
      const conn = r.record("conn", to);
      const model = r.record("model", { prov: "p", model: "m" });
      const proc = r.record("proc", { prog: "git" });
      r.record("req", { ...to, m: "POST", st });
      // None of these has a line of its own in the report, so none ends the run: the ends of
      // the call and of the program come at the end of the test.
      r.record("conn.end", {}, { step: conn });
      r.record("set", settings);
      r.record("tool.no", { name: "read", why: "limit" }, { turn });
      ends.push(() => {
        r.record("model.end", { prov: "p", model: "m", res: "ok" }, { step: model });
        r.record("proc.end", { prog: "git", res: "ok" }, { step: proc });
      });
      clock.t += 60_000;
      return at;
    };
    const first = beat(200);
    const refused = beat(500);
    const last = beat(200);
    for (const end of ends) end();
    r.record("turn.end", { org: "talk", res: "ok" }, { turn });

    const read = auditTrail("agent-a", home);
    expect(formatReport(read, undefined, clock.t).slice(0, 5)).toEqual([
      `${start} session: model prov-a model-a, no tools`,
      `${start} turn talk: ok — 3 not run (unlisted 3)`,
      `${first} connection to flair.test:443, 3 times until ${last}`,
      `${first} request POST: flair.test:443 200, 2 times until ${last}`,
      `${refused} request POST: flair.test:443 500`,
    ]);
    const out: string[] = [];
    runAudit({ agent: "agent-a", home, json: true, write: (line) => out.push(line) });
    expect(JSON.parse(out.join(""))).toHaveLength(30);
    expect(JSON.parse(out.join(""))).toEqual(read.files.flatMap((file) => file.lines));
  });

  it.each([
    ["start", { ver: "1.0.0", pid: 999001 }, "start, version 1.0.0, process 999001"],
    ["stop", { rc: 0 }, "stop, exit code 0"],
    ["turn", { org: "run" }, "turn run: open"],
    ["in.no", { org: "voice", why: "busy" }, "not taken: voice, busy"],
    ["gap", {}, "hole: steps 3 to 3 have no line (disk-full)"],
    [
      "set",
      { prov: "prov-a", model: "model-a", caps: 0, tools: 0 },
      "session: model prov-a model-a, no tools",
    ],
    ["proc", { prog: "git" }, "program git: open"],
    ["proc.end", { prog: "git", res: "ok" }, "program git: ok"],
    [
      "model",
      { prov: "p", model: "m" },
      "outside a turn: 1 model calls (p m without an end 1; 0 tokens in, 0 out)",
    ],
    [
      "model.end",
      { prov: "p", model: "m", res: "ok" },
      "outside a turn: 1 model calls (p m ok 1; 0 tokens in, 0 out)",
    ],
    ["mem", { op: "start", res: "ok", ms: 0 }, "memory: start 1"],
    ["mem.held", { rows: 1 }, "memory: 1 held back"],
  ])(
    "folds nothing across another line of the report, here of the kind %s",
    (kind, fields, text) => {
      const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
      let full = false;
      const write = (fd: number, data: Buffer) => (full ? 0 : writeSync(fd, data));
      const r = rec("agent-a", clock, { write });
      const twoEqual = () => {
        for (let i = 0; i < 2; i++) r.record("conn", { host: "flair.test", port: 443 });
      };
      twoEqual();
      // A hole is told with the first line that can be written after it.
      full = kind === "gap";
      r.record(full ? "conn" : kind, fields);
      full = false;
      twoEqual();
      const said = formatReport(auditTrail("agent-a", home), undefined, clock.t).slice(0, -3);
      const time = new Date(clock.t).toLocaleString("sv-SE");
      const twice = `${time} connection to flair.test:443, 2 times until ${time}`;
      expect(said).toEqual([twice, `${time} ${text}`, twice]);
    },
  );

  it("folds only lines that are equal in every word, failed ones too, each with its own times", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    const to = { host: "a.test", port: 443 };
    const get = { ...to, m: "GET", st: 200 };
    const failed = { ...to, m: "GET", err: "ECONNRESET" };
    const lines: [string, Record<string, unknown>, string][] = [
      ["conn", to, "connection to a.test:443"],
      ["conn", { ...to, host: "b.test" }, "connection to b.test:443"],
      ["conn", { ...to, port: 444 }, "connection to a.test:444"],
      ["conn", { ...to, err: "ECONNREFUSED" }, "connection to a.test:443 failed (ECONNREFUSED)"],
      ["conn", { ...to, err: "ETIMEDOUT" }, "connection to a.test:443 failed (ETIMEDOUT)"],
      ["req", get, "request GET: a.test:443 200"],
      ["req", { ...get, host: "b.test" }, "request GET: b.test:443 200"],
      ["req", { ...get, port: 444 }, "request GET: a.test:444 200"],
      ["req", { ...get, m: "POST" }, "request POST: a.test:443 200"],
      ["req", { ...get, st: 500 }, "request GET: a.test:443 500"],
      ["req", failed, "request GET: a.test:443 ECONNRESET"],
      ["req", { ...failed, err: "ETIMEDOUT" }, "request GET: a.test:443 ETIMEDOUT"],
    ];
    const round = () =>
      lines.map(([kind, fields]) => {
        clock.t += 1000;
        r.record(kind, fields);
        return new Date(clock.t).toLocaleString("sv-SE");
      });
    const [first, last] = [round(), round()];
    const said = formatReport(auditTrail("agent-a", home), undefined, clock.t).slice(0, -3);
    expect(said).toEqual(
      lines.map(([, , text], i) => `${first[i]} ${text}, 2 times until ${last[i]}`),
    );
  });

  it("folds neither two equal arrivals nor connections of two processes", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    for (const r of [rec("agent-a", clock), rec("agent-a", clock)]) {
      r.record("conn", { host: "flair.test", port: 443 });
      for (let i = 0; i < 2; i++) r.record("in.no", { org: "voice", why: "busy" });
      r.record("conn", { host: "flair.test", port: 443 });
    }
    const said = formatReport(auditTrail("agent-a", home), undefined, clock.t).slice(0, -3);
    const time = new Date(clock.t).toLocaleString("sv-SE");
    const [conn, no] = [`${time} connection to flair.test:443`, `${time} not taken: voice, busy`];
    expect(said).toEqual([conn, no, no, conn, conn, no, no, conn]);
  });

  it("tells the rows of each memory use, also those that were written after the time range", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    const id = "agent-a-11111111-2222-4333-8444-555555555555";
    for (const of of ["agent-a", "agent-b"]) {
      const step = r.record("mem", { op: "search", res: "ok", rows: 2, ms: 0 });
      for (let i = 0; i < 2; i++) {
        clock.t += 1000;
        r.record("mem.row", { id, of, vis: "shared" }, { step });
      }
    }
    const read = auditTrail("agent-a", home);
    const said = formatReport(read, undefined, clock.t - 2000);
    expect(said.slice(0, -3).map((text) => text.slice(20))).toEqual([
      "memory: search 1, 2 read (its own 2)",
      "memory: search 1, 2 read (agent-b 2)",
    ]);
  });

  it("reads the lines of a file a few times, not once more for each memory use", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    for (let i = 0; i < 64; i++) {
      const step = r.record("mem", { op: "search", res: "ok", rows: 1, ms: 0 });
      r.record("mem.row", { id: "other", of: "agent-a", vis: "shared" }, { step });
    }
    const read = auditTrail("agent-a", home);
    let reads = 0;
    const files = read.files.map((file) => ({
      ...file,
      lines: new Proxy(file.lines, {
        get: (lines, key) => {
          if (typeof key === "string" && /^\d+$/.test(key)) reads += 1;
          return Reflect.get(lines, key);
        },
      }),
    }));
    const said = formatReport({ ...read, files });
    expect(
      said.filter((text) => text.endsWith("memory: search 1, 1 read (its own 1)")),
    ).toHaveLength(64);
    expect(reads).toBeLessThan(128 * 6);
  });

  it("outside a turn, a program or a model call that begins in the time range and ends after it is told as open", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    const proc = r.record("proc", { prog: "git" });
    const model = r.record("model", { prov: "ollama", model: "m" });
    clock.t += 60_000;
    r.record("proc.end", { prog: "git", res: "ok", rc: 0 }, { step: proc });
    r.record("model.end", { prov: "ollama", model: "m", res: "ok" }, { step: model });
    const said = (from?: number, to?: number) =>
      formatReport(auditTrail("agent-a", home), from, to)
        .filter((text) => /program git|outside a turn/.test(text))
        .map((text) => text.slice(text.indexOf(" ") + 1));
    const early = said(undefined, clock.t - 1);
    expect(early).toHaveLength(2);
    expect(early[0]).toEndWith("program git: open");
    expect(early[1]).toContain("ollama m without an end 1");
    for (const all of [said(), said(clock.t)]) {
      expect(all).toHaveLength(2);
      expect(all[0]).toEndWith("program git: ok");
      expect(all[1]).toContain("ollama m ok 1");
    }
  });

  it("--json keeps to the time range, both ends included", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    for (const kind of ["start", "turn", "turn.end", "tool.no", "stop"]) {
      r.record(kind);
      clock.t += 60_000;
    }
    const out: string[] = [];
    const [from, to] = ["2026-12-27T01:01", "2026-12-27T01:03"];
    runAudit({ agent: "agent-a", home, json: true, from, to, write: (line) => out.push(line) });
    const kinds = JSON.parse(out.join("")).map((line: { k: string }) => line.k);
    expect(kinds).toEqual(["turn", "turn.end", "tool.no"]);
  });

  it("parses valid time bounds and rejects invalid ones", () => {
    const now = new Date(2026, 11, 27, 15, 45, 12, 345);
    const valid: [string, number][] = [
      ["09:30", new Date(2026, 11, 27, 9, 30, 0, 0).getTime()],
      ["2026-12-27", new Date(2026, 11, 27, 0, 0, 0).getTime()],
      ["2026-12-27T10:00", new Date(2026, 11, 27, 10, 0, 0).getTime()],
      ["2026-03-08T01:59", Date.UTC(2026, 2, 8, 9, 59)],
      ["2026-03-08T03:00", Date.UTC(2026, 2, 8, 10, 0)],
      ["0099-12-27", new Date(2099, 11, 27).setFullYear(99)],
    ];
    for (const [input, expected] of valid) {
      expect(parseTimeBound(input, now)).toBe(expected);
    }

    const invalid = [
      "99:99",
      "12:60",
      "24:00",
      "2026-02-31",
      "2026-13-01",
      "2026-03-08T02:30",
      "2026-12",
      "2026-12-27T24:00",
      "2026-12-27T25:00",
      "2026-12-27T10:00:30",
      "2026-12-27T10:00Z",
      "27.12.2026",
      "",
    ];
    for (const input of invalid) {
      expect(parseTimeBound(input, now)).toBeUndefined();
    }
    expect(parseTimeBound("02:30", new Date(2026, 2, 8, 12))).toBeUndefined();
    // Here the clock skips midnight: the day starts at one.
    process.env.TZ = "America/Santiago";
    expect(parseTimeBound("2026-09-06", now)).toBe(Date.UTC(2026, 8, 6, 4, 0));
  });

  it("flags a link in the place of a folder or a file, a folder x.jsonl, and an unreadable file", () => {
    const linkRoot = join(home, "link-home");
    const linkAgent = join(linkRoot, ".bob", "trail", "agent-a");
    const linkTarget = join(home, "month-target");
    mkdirSync(linkAgent, { recursive: true });
    mkdirSync(linkTarget, { recursive: true });
    symlinkSync(linkTarget, join(linkAgent, "2026-12"));
    const out1: string[] = [];
    expect(
      runAudit({ agent: "agent-a", home: linkRoot, check: true, write: (l) => out1.push(l) }),
    ).toBe(1);
    expect(out1).toEqual([`${join(linkAgent, "2026-12")}: cannot be read as a folder`]);

    const baseRoot = join(home, "base-home");
    mkdirSync(join(baseRoot, ".bob"), { recursive: true });
    const trailLink = join(baseRoot, ".bob", "trail");
    symlinkSync(join(home, ".bob", "trail"), trailLink);
    writeCleanTrail("agent-a");
    expect(auditTrail("agent-a", baseRoot)).toEqual({
      files: [],
      findings: [{ file: trailLink, message: "cannot be read as a folder", fatal: true }],
    });

    const real = writeCleanTrail("agent-b");
    const fileLink = join(dirname(real), "0123456789abcdef.jsonl");
    symlinkSync(real, fileLink);
    const linked = auditTrail("agent-b", home);
    expect(linked.files.map((file) => file.path)).toEqual([real]);
    expect(linked.findings.map((finding) => finding.file)).toEqual([fileLink]);

    const dirRoot = join(home, "dir-home");
    const dirFile = join(dirRoot, ".bob", "trail", "agent-a", "2026-12", "x.jsonl");
    mkdirSync(dirFile, { recursive: true });
    const out2: string[] = [];
    expect(
      runAudit({ agent: "agent-a", home: dirRoot, check: true, write: (l) => out2.push(l) }),
    ).toBe(1);
    expect(out2).toEqual([`${dirFile}: cannot be read as a file`]);

    const permRoot = join(home, "perm-home");
    const permMonth = join(permRoot, ".bob", "trail", "agent-a", "2026-12");
    const permFile = join(permMonth, "0123456789abcdef.jsonl");
    mkdirSync(permMonth, { recursive: true });
    writeFileSync(permFile, "{}\n");
    chmodSync(permFile, 0o000);
    const out3: string[] = [];
    expect(
      runAudit({ agent: "agent-a", home: permRoot, check: true, write: (l) => out3.push(l) }),
    ).toBe(1);
    expect(out3).toEqual([`${permFile}: cannot be read as a file`]);
  });

  it("reports missing trails with exit 0, exit 1 under --check, and creates no folder", () => {
    const out: string[] = [];
    expect(runAudit({ agent: "agent-missing", home, write: (line) => out.push(line) })).toBe(0);
    expect(out).toEqual([`There is no trail for agent-missing in ${join(home, ".bob", "trail")}.`]);

    const checkOut: string[] = [];
    expect(
      runAudit({ agent: "agent-missing", home, check: true, write: (line) => checkOut.push(line) }),
    ).toBe(1);
    expect(checkOut).toEqual([
      `There is no trail for agent-missing in ${join(home, ".bob", "trail")}.`,
    ]);
    const write = () => {};
    expect(runAudit({ agent: "agent-missing", home, json: true, write })).toBe(0);
    expect(runAudit({ agent: "agent-missing", home, json: true, check: true, write })).toBe(1);
    expect(existsSync(join(home, ".bob"))).toBe(false);
  });

  it("reports a live process without a stop line as still running", () => {
    const r = rec("agent-live", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    r.start({ ver: "1.0.0", pid: process.pid });

    const out: string[] = [];
    expect(runAudit({ agent: "agent-live", home, write: (line) => out.push(line) })).toBe(0);
    expect(out.join("\n")).toContain(`no stop line; a process ${process.pid} is running`);
  });

  it("says how a process stands whose start names none or has no line, and nothing of an empty file", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const out: string[] = [];
    const said = (agent: string): string[] => {
      out.length = 0;
      expect(runAudit({ agent, home, write: (line) => out.push(line) })).toBe(0);
      return out.slice(0, -3).map((line) => line.replace(/^\S+ \S+ /, ""));
    };
    rec("agent-a", clock).start({ ver: "1.0.0", pid: "x" });
    const start = "start, version 1.0.0, process other";
    expect(said("agent-a")).toEqual([
      start,
      "last line; no stop line, and its start names no process",
    ]);
    const late = rec("agent-b", clock);
    const turn = late.record("turn", { org: "run" });
    late.record("turn.end", { org: "run", res: "ok" }, { turn });
    expect(said("agent-b")).toEqual([
      "turn run: ok",
      "last line; no stop line, and its start has no line",
    ]);
    writeFileSync(late.path, "");
    expect(said("agent-b")).toEqual([]);
    expect(runAudit({ agent: "agent-b", home, check: true, write: () => {} })).toBe(0);
  });

  it("validates flags and arguments in the bob audit CLI command", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    for (const step of [0, 120_000, 120_000]) {
      clock.t += step;
      r.record("turn", { org: "run" });
    }
    const usage = "bob: audit takes the agent's name (usage: bob audit <agent> [--from <time>]";
    const cases = [
      { args: ["audit"], stream: "stderr" as const, text: usage },
      { args: ["audit", "agent-a", "agent-b"], stream: "stderr" as const, text: usage },
      {
        args: ["audit", "agent-a", "--turn=1"],
        stream: "stderr" as const,
        text: "bob audit: unknown flag --turn",
      },
      {
        args: ["audit", "agent-a", "--from"],
        stream: "stderr" as const,
        text: "bob audit: --from needs a value",
      },
      {
        args: ["audit", "agent-a", "--from=99:99"],
        stream: "stdout" as const,
        text: "bob audit: --from '99:99' is not a time I can read",
      },
      {
        args: ["audit", "/tmp/evil"],
        stream: "stdout" as const,
        text: "bob audit: '/tmp/evil' is not a valid agent name",
      },
      {
        args: ["audit", "a".repeat(65)],
        stream: "stdout" as const,
        text: `bob audit: '${"a".repeat(65)}' is not a valid agent name`,
      },
    ];
    for (const c of cases) {
      const res = spawnSync(process.execPath, [cliModule, ...c.args], {
        env: { ...process.env, HOME: home, BOB_STATE_DIR: join(home, ".bob") },
        encoding: "utf8",
        timeout: 20_000,
      });
      expect([res.status, res.stderr === ""]).toEqual([2, c.stream === "stdout"]);
      expect(res[c.stream]).toContain(c.text);
    }
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cliModule, "audit", "agent-a", ...args], {
        env: { ...process.env, HOME: home, BOB_STATE_DIR: join(home, ".bob") },
        encoding: "utf8",
        timeout: 20_000,
      });
    // 09:00, 09:02 and 09:04 UTC, asked for in the local time.
    const res = run("--json", "--from=2026-12-27T01:01", "--to=2026-12-27T01:03");
    expect(JSON.parse(res.stdout).map((line: { n: number }) => line.n)).toEqual([2]);
    const whole = run("--check");
    expect([whole.status, whole.stdout]).toEqual([0, ""]);
    const both = [
      ["--json", "--check"],
      ["--check", "--json"],
    ];
    const seen = () =>
      both.map((flags) => {
        const { status, stdout } = run(...flags);
        return [status, JSON.parse(stdout).map((line: { n: number }) => line.n)];
      });
    const good = [0, [1, 2, 3]];
    expect(seen()).toEqual([good, good]);
    writeFileSync(r.path, "no line\n", { flag: "a" });
    const damaged = run("--check");
    expect([damaged.status, damaged.stdout]).toEqual([1, `${r.path}:4: a damaged line\n`]);
    const bad = [1, [1, 2, 3]];
    expect(seen()).toEqual([bad, bad]);
    rmSync(join(home, ".bob"), { recursive: true });
    expect(seen()).toEqual([
      [1, []],
      [1, []],
    ]);
  }, 25_000);

  it("writes 10,000 tool lines through a pipe under node with --json", async () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-long", clock);
    r.setRegisteredTools(["read"]);
    for (let i = 0; i < 10_000; i += 1) {
      r.record("tool", { name: "read", bytes: i });
    }
    const rawLines = readFileSync(r.path, "utf8").split("\n").filter(Boolean);
    expect(rawLines).toHaveLength(10_000);

    const res = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      const child = spawn("node", [builtCli, "audit", "agent-long", "--json"], {
        env: { ...process.env, HOME: home, BOB_STATE_DIR: join(home, ".bob") },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({
          code,
          signal,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
        });
      });
    });

    expect(res.signal).toBeNull();
    expect(res.code, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>[];
    expect(parsed).toHaveLength(10_000);
    expect(parsed[parsed.length - 1]).toEqual(JSON.parse(rawLines[rawLines.length - 1]));
  }, 25_000);

  it("gives a slow reader the whole report and list of faults, and fails when the reader leaves during a large write", () => {
    const r = rec("agent-long", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    for (let i = 0; i < 2_000; i += 1) r.record("turn", { org: "run" });
    r.stop(0);
    const piped = (reader: string, ...args: string[]): [number | null, string[]] => {
      const script = `node "$0" audit agent-long "$@" | (${reader}); exit \${PIPESTATUS[0]}`;
      const { status, stdout } = spawnSync("bash", ["-c", script, builtCli, ...args], {
        env: { ...process.env, HOME: home, BOB_STATE_DIR: join(home, ".bob") },
        encoding: "utf8",
        timeout: 20_000,
      });
      return [status, stdout.trimEnd().split("\n")];
    };
    const slow = "sleep 0.7; cat";
    const [code, report] = piped(slow);
    expect([code, report.length]).toEqual([0, 2_004]);
    expect(report.at(-1)).toBe("The agent's own account writes these files.");
    expect(piped("head -c 9", "--json")).toEqual([1, ['[{"v":1,"']]);
    writeFileSync(r.path, "no line\n".repeat(2_000), { flag: "a" });
    const [failed, faults] = piped(slow, "--check");
    expect([failed, faults.length]).toEqual([1, 4_000]);
    expect(faults.at(-1)).toBe(`${r.path}:4001: a damaged line`);
  }, 30_000);
});

describe("the tool extension", () => {
  it("records a terminal session's tools under the turn the extension opened", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    r.start({ ver: "1.0.0", pid: 999994 });
    const handlers = wireExtension(r, ["read"], {}, "setup");
    handlers.agent_start?.({});
    handlers.tool_call?.({ toolCallId: "a", toolName: "read" });
    handlers.tool_execution_end?.({
      toolCallId: "a",
      toolName: "read",
      result: { content: [{ text: "abc" }] },
      isError: false,
      durationMs: 4,
    });
    handlers.agent_settled?.({});
    const all = auditTrail("agent-a", home).files[0].lines;
    expect(all.map(({ k, turn }) => [k, turn])).toEqual([
      ["start", undefined],
      ["turn", undefined],
      ["tool", 2],
      ["tool.end", 2],
      ["turn.end", 2],
    ]);
  });

  it("keeps the turn of a tool that ends after its turn, and gives a later one none", () => {
    const r = rec("agent-a", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    const turn = { n: r.record("turn", { org: "run" }) };
    const handlers = wireExtension(r, ["read"], {});
    const begin = (toolCallId: string) => {
      handlers.tool_execution_start({});
      handlers.tool_call({ toolCallId, toolName: "read" });
    };
    const end = (toolCallId: string) =>
      handlers.tool_execution_end({ toolCallId, toolName: "read", isError: false, durationMs: 4 });
    r.runInTurn(turn, () => {
      begin("a");
      r.endTurn(turn, { org: "run", res: "ok" });
      end("a");
      begin("b");
      end("b");
    });
    const all = auditTrail("agent-a", home).files[0].lines;
    expect(all.map(({ k, turn, step }) => [k, turn, step])).toEqual([
      ["turn", undefined, undefined],
      ["tool", 1, undefined],
      ["turn.end", 1, undefined],
      ["tool.end", 1, 2],
      ["tool", undefined, undefined],
      ["tool.end", undefined, 5],
    ]);
  });

  it("records tool and tool.end for allowed calls and tool.no for refused ones", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    r.start({ ver: "1.0.0", pid: 999995 });
    const turn = r.record("turn", { org: "run" });
    const refusal: ToolRefusal = {};
    const handlers = wireExtension(r, ["read", "bash", "mail_send"], refusal);

    r.runInTurn({ n: turn }, () => {
      handlers.tool_execution_start({});
      handlers.tool_call({ toolCallId: "a", toolName: "read" });
      handlers.tool_execution_end({
        toolCallId: "a",
        toolName: "read",
        result: { content: [{ text: "abc" }] },
        isError: false,
        durationMs: 4,
      });
      handlers.tool_execution_start({});
      handlers.tool_call({ toolCallId: "f", toolName: "bash" });
      handlers.tool_execution_end({
        toolCallId: "f",
        toolName: "bash",
        result: "err",
        isError: true,
        durationMs: 7,
      });
      handlers.tool_execution_start({});
      handlers.tool_execution_end({
        toolCallId: "b",
        toolName: "read",
        result: { content: [{ text: 'Invalid arguments for tool "read": bad' }] },
        isError: true,
      });
      handlers.tool_execution_start({});
      handlers.tool_execution_end({
        toolCallId: "c",
        toolName: "nope",
        result: { content: [{ text: "Tool nope not found" }] },
        isError: true,
      });
      handlers.tool_execution_start({});
      handlers.tool_execution_end({
        toolCallId: "d",
        toolName: "bash",
        result: { content: [{ text: "Operation aborted" }] },
        isError: true,
      });
      handlers.tool_execution_start({});
      refusal.why = "role";
      handlers.tool_execution_end({
        toolCallId: "e",
        toolName: "mail_send",
        result: { content: [] },
        isError: true,
      });
      // The same id again, now stopped by something that left no reason.
      handlers.tool_execution_start({});
      handlers.tool_execution_end({
        toolCallId: "e",
        toolName: "mail_send",
        result: { content: [{ text: "not today" }] },
        isError: true,
      });
    });
    r.stop(0);

    const read = auditTrail("agent-a", home);
    expect(read.findings).toEqual([]);
    const lines = read.files[0].lines;
    const tools = lines.filter((l) => l.k === "tool");
    const ends = lines.filter((l) => l.k === "tool.end");
    const nos = lines.filter((l) => l.k === "tool.no");

    expect(tools.map((l) => l.name)).toEqual(["read", "bash"]);
    expect(tools.map((l) => l.turn)).toEqual([turn, turn]);
    expect(ends).toHaveLength(2);
    expect(ends.map((l) => l.step)).toEqual(tools.map((l) => l.n));
    expect(ends.map((l) => l.turn)).toEqual([turn, turn]);
    expect(ends.map((l) => l.res)).toEqual(["ok", "failed"]);
    expect(nos.map((l) => l.why)).toEqual([
      "bad-arguments",
      "unknown-tool",
      "cut-off",
      "role",
      "other",
    ]);
    expect(nos.map((l) => l.turn)).toEqual([turn, turn, turn, turn, turn]);
  });

  it("keeps overlapping calls under one toolCallId apart: by tool, then in their order", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    r.start({ ver: "1.0.0", pid: 999996 });
    const turn = r.record("turn", { org: "run" });
    const handlers = wireExtension(r, ["read", "bash"]);

    r.runInTurn({ n: turn }, () => {
      handlers.tool_execution_start({});
      handlers.tool_call({ toolCallId: "dup", toolName: "read" });
      handlers.tool_execution_start({});
      handlers.tool_call({ toolCallId: "dup", toolName: "bash" });
      handlers.tool_execution_start({});
      handlers.tool_call({ toolCallId: "dup", toolName: "read" });
      for (const toolName of ["bash", "read", "read"]) {
        const result = { content: [{ text: "done" }] };
        handlers.tool_execution_end({ toolCallId: "dup", toolName, result, isError: false });
      }
    });
    r.stop(0);

    const read = auditTrail("agent-a", home);
    expect(read.findings).toEqual([]);
    const lines = read.files[0].lines;
    const tools = lines.filter((l) => l.k === "tool");
    const ends = lines.filter((l) => l.k === "tool.end");
    const nos = lines.filter((l) => l.k === "tool.no");

    expect(tools.map((l) => [l.n, l.name])).toEqual([
      [3, "read"],
      [4, "bash"],
      [5, "read"],
    ]);
    expect(ends.map((l) => [l.step, l.name])).toEqual([
      [4, "bash"],
      [3, "read"],
      [5, "read"],
    ]);
    expect(nos).toEqual([]);
  });

  it("ends a call as tool.end without step when its tool line failed to write", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock, {
      write: (fd, data) => {
        if (data.includes('"k":"tool",')) {
          throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        }
        return writeSync(fd, data);
      },
    });
    r.start({ ver: "1.0.0", pid: 999997 });
    const turn = r.record("turn", { org: "run" });
    const handlers = wireExtension(r, ["read"]);

    r.runInTurn({ n: turn }, () => {
      handlers.tool_execution_start({});
      handlers.tool_call({ toolCallId: "a", toolName: "read" });
      handlers.tool_execution_end({
        toolCallId: "a",
        toolName: "read",
        result: { content: [{ text: "abc" }] },
        isError: false,
      });
    });
    r.stop(0);

    const read = auditTrail("agent-a", home);
    const lines = read.files[0].lines;
    expect(lines.filter((l) => l.k === "tool")).toEqual([]);
    expect(lines.filter((l) => l.k === "tool.no")).toEqual([]);
    const ends = lines.filter((l) => l.k === "tool.end");
    expect(ends).toHaveLength(1);
    expect(Object.hasOwn(ends[0], "step")).toBe(false);
    expect(ends[0].turn).toBe(turn);
    expect(ends[0].res).toBe("ok");
  });
});

describe("the file list", () => {
  it.each([
    ["the write says so", false],
    ["the write then fails", true],
  ])(
    "numbers distinct paths from 1, writes mode 0600, and takes a part of a row back: %s",
    (_how, fails) => {
      const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
      let failNext = false;
      let list = -1;
      const r = rec("agent-a", clock, {
        write: (fd, data) => {
          if (data[0] === 91) list = fd;
          if (failNext) {
            failNext = false;
            const wrote = writeSync(fd, data.subarray(0, 2));
            if (fails) throw new Error("ENOSPC");
            return wrote;
          }
          return writeSync(fd, data);
        },
      });
      const oddPath = '/tmp/a\nb"c\\d\u001b[31me';
      expect(r.fileNumber("/tmp/a.ts")).toBe(1);
      expect(r.fileNumber("/tmp/a.ts")).toBe(1);
      expect(r.fileNumber(oddPath)).toBe(2);
      failNext = true;
      expect(r.fileNumber("/tmp/retry.ts")).toBeUndefined();
      expect(r.fileNumber("/tmp/retry.ts")).toBe(3);

      const filesPath = r.path.replace(/\.jsonl$/, ".files");
      const file = openSync(filesPath, "r");
      expect(fstatSync(file).mode & 0o777).toBe(0o600);
      const rawRows = readFileSync(file, "utf8").split("\n");
      closeSync(file);
      expect(rawRows.at(-1)).toBe("");
      const rowsOf = (): unknown[] =>
        readFileSync(filesPath, "utf8")
          .split("\n")
          .slice(0, -1)
          .map((row) => JSON.parse(row));
      expect(rowsOf()).toEqual([
        [1, "/tmp/a.ts"],
        [2, oddPath],
        [3, "/tmp/retry.ts"],
      ]);

      expect(fstatSync(list).isFile()).toBe(true);
      r.stop(0);
      expect(() => fstatSync(list)).toThrow("EBADF");
      // The number of the closed list can stand for another file: a second stop leaves it open.
      const next = openSync(join(home, "next.txt"), "w");
      expect(next).toBe(list);
      r.stop(0);
      expect(fstatSync(next).isFile()).toBe(true);
      closeSync(next);
      expect(r.fileNumber("/tmp/after-stop.ts")).toBeUndefined();
      expect(r.fileNumber("/tmp/a.ts")).toBeUndefined();
      expect(rowsOf()).toEqual([
        [1, "/tmp/a.ts"],
        [2, oddPath],
        [3, "/tmp/retry.ts"],
      ]);
    },
  );

  it("makes the list itself: a file or a link in its place is not written, and a symbolic link is not read", () => {
    const places: [string, (list: string, trail: string, other: string) => void][] = [
      ["file", (list) => writeFileSync(list, "kept\n", { mode: 0o644 })],
      ["link", (list, _trail, other) => symlinkSync(other, list)],
      ["link-to-none", (list) => symlinkSync(join(home, "none.txt"), list)],
      ["hard-link", (list, _trail, other) => linkSync(other, list)],
      ["hard-link-to-trail", (list, trail) => linkSync(trail, list)],
    ];
    for (const [name, put] of places) {
      const r = rec(`agent-${name}`, { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
      r.start({ ver: "1.0.0", pid: 1010 });
      const other = join(home, `${name}.txt`);
      writeFileSync(other, '[1,"/tmp/not-this-one.ts"]\n');
      const list = r.path.replace(/\.jsonl$/, ".files");
      put(list, r.path, other);
      const trail = readFileSync(r.path, "utf8");
      expect([name, r.fileNumber("/tmp/a.ts")]).toEqual([name, undefined]);
      expect(readFileSync(other, "utf8")).toBe('[1,"/tmp/not-this-one.ts"]\n');
      expect(readFileSync(r.path, "utf8")).toBe(trail);
      expect(existsSync(join(home, "none.txt"))).toBe(false);
      if (name === "file") expect(readFileSync(list, "utf8")).toBe("kept\n");
      if (name === "link") expect(readPaths(r.path).size).toBe(0);
      // Once the place is free, the list is made.
      rmSync(list);
      expect(r.fileNumber("/tmp/a.ts")).toBe(1);
      expect([...readPaths(r.path)]).toEqual([[1, "/tmp/a.ts"]]);
      expect(statSync(list).mode & 0o777).toBe(0o600);
      r.stop(0);
    }
  });

  it("writes nothing to a file that takes the place of its list later", () => {
    const r = rec("agent-replaced", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    r.start({ ver: "1.0.0", pid: 1010 });
    expect(r.fileNumber("/tmp/a.ts")).toBe(1);
    const list = r.path.replace(/\.jsonl$/, ".files");
    renameSync(list, `${list}.old`);
    writeFileSync(list, "");
    expect(r.fileNumber("/tmp/b.ts")).toBe(2);
    expect(readFileSync(list, "utf8")).toBe("");
    expect(readFileSync(`${list}.old`, "utf8")).toBe('[1,"/tmp/a.ts"]\n[2,"/tmp/b.ts"]\n');
  });

  it.each([
    ["the write says so", false],
    ["the write then fails", true],
  ])("gives no new number once a part of a row cannot be taken back: %s", (_how, fails) => {
    let failing = false;
    let readOnly = false;
    const r = rec(
      "agent-part",
      { t: Date.UTC(2026, 11, 27, 9, 0, 0) },
      {
        write: (fd, data) => {
          if (data[0] !== 91 || !(failing || readOnly)) return writeSync(fd, data);
          if (readOnly) {
            // A later row would arrive, on the line of the part.
            appendFileSync(list, data);
            return data.length;
          }
          const wrote = writeSync(fd, data.subarray(0, 3));
          // The same number now stands for a file that is open for reading: it cannot be shortened.
          closeSync(fd);
          readOnly = openSync(list, "r") === fd;
          if (fails) throw new Error("ENOSPC");
          return wrote;
        },
      },
    );
    const list = r.path.replace(/\.jsonl$/, ".files");
    r.setRegisteredTools(["read"]);
    r.start({ ver: "1.0.0", pid: 1010 });
    expect(r.fileNumber("/tmp/a.ts")).toBe(1);
    failing = true;
    expect(r.fileNumber("/tmp/b.ts")).toBeUndefined();
    expect(readOnly).toBe(true);
    expect(r.fileNumber("/tmp/c.ts")).toBeUndefined();
    expect(r.fileNumber("/tmp/a.ts")).toBe(1);
    expect(r.record("tool", { name: "read", file: r.fileNumber("/tmp/c.ts") })).toBe(2);
    r.stop(0);
    expect(readFileSync(list, "utf8")).toBe('[1,"/tmp/a.ts"]\n[2,');
    expect([...readPaths(r.path)]).toEqual([[1, "/tmp/a.ts"]]);
    expect(auditTrail("agent-part", home).findings).toEqual([]);
  });

  it("gives no number to a path that is empty, too long or no text, and keeps these others as they were given", () => {
    const r = rec("agent-no-path", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    r.setRegisteredTools(["read"]);
    const handlers = wireExtension(r, ["read"]);
    const long = "l".repeat(4097);
    const paths = [
      "",
      42,
      long,
      " a b.ts ",
      "a.ts",
      "./a.ts",
      "~/a.ts",
      "@a.ts",
      "/w/../a.ts",
      "a.ts",
      " \t ",
    ];
    for (const [i, path] of paths.entries()) {
      const input = { path, offset: 3 };
      expect(
        handlers.tool_call?.({ toolCallId: `c${i}`, toolName: "read", input }),
      ).toBeUndefined();
      expect(input).toEqual({ path, offset: 3 });
    }
    const [file] = auditTrail("agent-no-path", home).files;
    const tools = file.lines.filter((line) => line.k === "tool");
    const none = undefined;
    expect(tools.map((line) => line.file)).toEqual([none, none, none, 1, 2, 3, 4, 5, 6, 2, 7]);
    expect([...readPaths(file.path).values()]).toEqual([
      " a b.ts ",
      "a.ts",
      "./a.ts",
      "~/a.ts",
      "@a.ts",
      "/w/../a.ts",
      " \t ",
    ]);
  });

  it("returns undefined and keeps writing tool lines when a folder keeps the list from being made", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-folder", clock);
    r.setRegisteredTools(["read"]);
    r.start({ ver: "1.0.0", pid: 1010 });
    mkdirSync(r.path.replace(/\.jsonl$/, ".files"), { recursive: true });

    expect(r.fileNumber("/tmp/blocked.ts")).toBeUndefined();
    const handlers = wireExtension(r, ["read"]);
    const input = { path: "a.ts" };
    expect(handlers.tool_call?.({ toolCallId: "1", toolName: "read", input })).toBeUndefined();
    expect(input).toEqual({ path: "a.ts" });
    r.stop(0);

    const read = auditTrail("agent-folder", home);
    expect(read.findings).toEqual([]);
    expect(read.files[0].lines).toEqual([
      {
        v: 1,
        agent: "agent-folder",
        boot: r.boot,
        n: 1,
        t: "2026-12-27T09:00:00.000Z",
        mt: 0,
        k: "start",
        ver: "1.0.0",
        pid: 1010,
        h: expect.any(String),
      },
      {
        v: 1,
        agent: "agent-folder",
        boot: r.boot,
        n: 2,
        t: "2026-12-27T09:00:00.000Z",
        mt: 0,
        k: "tool",
        name: "read",
        h: expect.any(String),
      },
      {
        v: 1,
        agent: "agent-folder",
        boot: r.boot,
        n: 3,
        t: "2026-12-27T09:00:00.000Z",
        mt: 0,
        k: "stop",
        rc: 0,
        h: expect.any(String),
      },
    ]);
  });

  it("formats turn files, escapes control chars, and handles missing or damaged lists", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const time = (): string => new Date(clock.t).toLocaleString("sv-SE");
    const footer = [
      "What a program does that a tool starts is not recorded.",
      "The agent's own account writes these files.",
    ];

    const r = rec("agent-twelve", clock);
    r.setRegisteredTools(["read"]);
    r.start({ ver: "1.0.0", pid: 1011 });
    const turn = r.record("turn", { org: "run" });
    const paths = [
      "/tmp/file-1.txt",
      "/tmp/esc-\u001b[31m.txt",
      "/tmp/file-1.txt",
      ...Array.from({ length: 10 }, (_, i) => `/tmp/file-${i + 3}.txt`),
    ];
    const ten = r.record("turn", { org: "run" });
    for (const [of, path] of [
      ...paths.map((path) => [turn, path] as const),
      ...paths.slice(3).map((path) => [ten, path] as const),
    ]) {
      const step = r.record("tool", { name: "read", file: r.fileNumber(path) }, { turn: of });
      r.record("tool.end", { name: "read", res: "ok" }, { turn: of, step });
    }
    r.record("turn.end", { org: "run", res: "ok" }, { turn });
    r.record("turn.end", { org: "run", res: "ok" }, { turn: ten });
    r.stop(0);

    const all = paths.slice(3).map((path) => `"${path}"`);
    const shown = [
      '"/tmp/file-1.txt"',
      '"/tmp/esc-\\u001b[31m.txt"',
      ...Array.from({ length: 8 }, (_, i) => `"/tmp/file-${i + 3}.txt"`),
    ].join(", ");
    expect(formatReport(auditTrail("agent-twelve", home))).toEqual([
      `${time()} start, version 1.0.0, process 1011`,
      `${time()} turn run: ok — 13 tools (read 13); files: ${shown} and 2 more`,
      `${time()} turn run: ok — 10 tools (read 10); files: ${all.join(", ")}`,
      `${time()} stop, exit code 0`,
      "No faults found in the files.",
      ...footer,
    ]);

    const damaged = rec("agent-damaged", clock);
    damaged.setRegisteredTools(["read"]);
    damaged.start({ ver: "1.0.0", pid: 1012 });
    const t2 = damaged.record("turn", { org: "run" });
    for (const file of [1, 7, 7]) {
      const step = damaged.record("tool", { name: "read", file }, { turn: t2 });
      damaged.record("tool.end", { name: "read", res: "ok" }, { turn: t2, step });
    }
    damaged.record("turn.end", { org: "run", res: "ok" }, { turn: t2 });
    damaged.stop(0);

    const filesPath = damaged.path.replace(/\.jsonl$/, ".files");
    writeFileSync(
      filesPath,
      [
        "not json{",
        "[1]",
        "[2, 99]",
        '[0, "/tmp/zero.txt"]',
        '{"0":1,"1":"/tmp/obj.txt"}',
        "[7, 99]",
        '[7, ["/tmp/list.txt"]]',
        '[7, "/tmp/three.txt", 1]',
        `[7, ${" ".repeat(30_000)}"/tmp/far.txt"]`,
        JSON.stringify([7, "x".repeat(4097)]),
        JSON.stringify([7, `${"\u{1F600}".repeat(2048)}a`]),
        '["7", "/tmp/string-id.txt"]',
        '[7.5, "/tmp/fraction.txt"]',
        JSON.stringify([7, "\u007f".repeat(200_000)]),
        JSON.stringify([10_001, "/tmp/over.txt"]),
        '[7, ""]',
        JSON.stringify([1, "/tmp/kept.txt"]),
        '{"partial":',
      ].join("\n"),
    );
    expect(auditTrail("agent-damaged", home).findings).toEqual([]);
    expect(formatReport(auditTrail("agent-damaged", home))).toEqual([
      `${time()} start, version 1.0.0, process 1012`,
      `${time()} turn run: ok — 3 tools (read 3); files: "/tmp/kept.txt", file 7`,
      `${time()} stop, exit code 0`,
      "No faults found in the files.",
      ...footer,
    ]);

    const known = [...readPaths(damaged.path)];
    expect(known).toEqual([[1, "/tmp/kept.txt"]]);
    // One byte that is no UTF-8: no path is made up from it, and the next row is read.
    const bad = Buffer.from('[7,"/tmp/a?b"]\n[1,"/tmp/kept.txt"]\n');
    bad[bad.indexOf("?")] = 0xff;
    writeFileSync(filesPath, bad);
    expect([...readPaths(damaged.path)]).toEqual([[1, "/tmp/kept.txt"]]);

    writeFileSync(filesPath, "broken\n[bad");
    expect(auditTrail("agent-damaged", home).findings).toEqual([]);
    expect(formatReport(auditTrail("agent-damaged", home))).toEqual([
      `${time()} start, version 1.0.0, process 1012`,
      `${time()} turn run: ok — 3 tools (read 3); files: file 1, file 7`,
      `${time()} stop, exit code 0`,
      "No faults found in the files.",
      ...footer,
    ]);

    rmSync(filesPath);
    expect(auditTrail("agent-damaged", home).findings).toEqual([]);
    expect(formatReport(auditTrail("agent-damaged", home))).toEqual([
      `${time()} start, version 1.0.0, process 1012`,
      `${time()} turn run: ok — 3 tools (read 3); files: file 1, file 7`,
      `${time()} stop, exit code 0`,
      "No faults found in the files.",
      ...footer,
    ]);
  });

  it("escapes terminal-shaping chars and keeps normal non-ASCII text in turn files", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const time = (): string => new Date(clock.t).toLocaleString("sv-SE");
    const r = rec("agent-escape", clock);
    r.setRegisteredTools(["read"]);
    r.start({ ver: "1.0.0", pid: 1014 });
    const turn = r.record("turn", { org: "run" });
    const paths = [
      "/tmp/del-\u007f.txt",
      "/tmp/csi-\u009b.txt",
      "/tmp/rlo-\u202e.txt",
      "/tmp/lsep-\u2028.txt",
      "/tmp/psep-\u2029.txt",
      "/tmp/tag-\u{e0001}.txt",
      "/tmp/Frühstück.txt",
    ];
    for (const path of paths) {
      const step = r.record("tool", { name: "read", file: r.fileNumber(path) }, { turn });
      r.record("tool.end", { name: "read", res: "ok" }, { turn, step });
    }
    r.record("turn.end", { org: "run", res: "ok" }, { turn });
    r.stop(0);

    const shown = [
      '"/tmp/del-\\u007f.txt"',
      '"/tmp/csi-\\u009b.txt"',
      '"/tmp/rlo-\\u202e.txt"',
      '"/tmp/lsep-\\u2028.txt"',
      '"/tmp/psep-\\u2029.txt"',
      '"/tmp/tag-\\udb40\\udc01.txt"',
      '"/tmp/Frühstück.txt"',
    ].join(", ");
    const read = auditTrail("agent-escape", home);
    expect(read.findings).toEqual([]);
    expect(formatReport(read)).toEqual([
      `${time()} start, version 1.0.0, process 1014`,
      `${time()} turn run: ok — 7 tools (read 7); files: ${shown}`,
      `${time()} stop, exit code 0`,
      "No faults found in the files.",
      "What a program does that a tool starts is not recorded.",
      "The agent's own account writes these files.",
    ]);
  });

  it("shows a path with a quote and a backslash as JSON, and one with spaces of a tool without an end", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-open", clock);
    r.setRegisteredTools(["read"]);
    const turn = r.record("turn", { org: "run" });
    const step = r.record(
      "tool",
      { name: "read", file: r.fileNumber('/tmp/q"b\\c.txt') },
      { turn },
    );
    r.record("tool.end", { name: "read", res: "ok" }, { turn, step });
    r.record("tool", { name: "read", file: r.fileNumber(" /tmp/open.txt ") }, { turn });
    r.record("turn.end", { org: "run", res: "ok" }, { turn });
    r.stop(0);
    const [line] = formatReport(auditTrail("agent-open", home));
    expect(line).toEndWith(
      ' turn run: ok — 1 tools (read 1), 1 without an end (read 1); files: "/tmp/q\\"b\\\\c.txt", " /tmp/open.txt "',
    );
  });

  it("gives a whole report without paths when reading or closing the list fails", () => {
    const r = rec("agent-unread", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    r.setRegisteredTools(["read"]);
    const turn = r.record("turn", { org: "run" });
    for (const path of ["/tmp/a.ts", "/tmp/b.ts"])
      r.record("tool", { name: "read", file: r.fileNumber(path) }, { turn });
    r.stop(0);
    const list = r.path.replace(/\.jsonl$/, ".files");
    const whole = formatReport(auditTrail("agent-unread", home));
    expect(whole[0]).toEndWith('files: "/tmp/a.ts", "/tmp/b.ts"');
    const read = auditTrail("agent-unread", home);
    const isList = (fd: number): boolean => fstatSync(fd).ino === statSync(list).ino;
    const reads = fs.readSync;
    const closes = fs.closeSync;
    for (const failing of ["read", "close", "both"]) {
      let calls = 0;
      const reading = spyOn(fs, "readSync").mockImplementation(((
        ...[fd, buffer, offset, length, position]: [number, Buffer, number, number, null]
      ) => {
        if (!isList(fd) || failing === "close") return reads(fd, buffer, offset, length, position);
        calls += 1;
        if (calls > 1) throw new Error("EIO");
        // The first row, whole, and then the failure.
        return reads(fd, buffer, offset, '[1,"/tmp/a.ts"]\n'.length, position);
      }) as typeof fs.readSync);
      const closing = spyOn(fs, "closeSync").mockImplementation((fd) => {
        const fails = failing !== "read" && isList(fd);
        closes(fd);
        if (fails) throw new Error("EIO");
      });
      try {
        const report = formatReport(read);
        expect([failing, report[0]]).toEqual([
          failing,
          whole[0].replace('"/tmp/a.ts", "/tmp/b.ts"', "file 1, file 2"),
        ]);
        expect(report.slice(1)).toEqual(whole.slice(1));
      } finally {
        reading.mockRestore();
        closing.mockRestore();
      }
    }
  });

  it("gives the same --check and --json for every state of the list, and the report what it says", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-check", clock);
    r.setRegisteredTools(["read"]);
    r.start({ ver: "1.0.0", pid: 1013 });
    const turn = r.record("turn", { org: "run" });
    const step = r.record("tool", { name: "read", file: r.fileNumber("/tmp/a.ts") }, { turn });
    r.record("tool.end", { name: "read", res: "ok" }, { turn, step });
    r.record("turn.end", { org: "run", res: "ok" }, { turn });
    r.stop(0);
    const rawLines = readFileSync(r.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((row) => JSON.parse(row) as Record<string, unknown>);
    expect(rawLines[2].file).toBe(1);

    const run = (flags: { check?: boolean; json?: boolean }): [number, string[]] => {
      const out: string[] = [];
      const code = runAudit({ agent: "agent-check", home, ...flags, write: (l) => out.push(l) });
      return [code, out];
    };
    const list = r.path.replace(/\.jsonl$/, ".files");
    const states: [string | undefined, string][] = [
      ['[1,"/tmp/a.ts"]\n', '"/tmp/a.ts"'],
      ['[1,"/tmp/other.ts"]\n', '"/tmp/other.ts"'],
      ["[1,99]\n", "file 1"],
      ["garbage\n", "file 1"],
      [undefined, "file 1"],
    ];
    expect(readFileSync(list, "utf8")).toBe(states[0][0] as string);
    const plain = run({ json: true });
    expect(plain[0]).toBe(0);
    expect(plain[1]).toHaveLength(1);
    expect(plain[1][0]).not.toContain("/tmp/a.ts");
    expect(JSON.parse(plain[1][0])).toEqual(rawLines);
    const both = run({ check: true, json: true });
    expect(both).toEqual(plain);
    for (const [text, shown] of states) {
      if (text === undefined) rmSync(list);
      else writeFileSync(list, text);
      expect(run({ check: true })).toEqual([0, []]);
      expect(run({ json: true })).toEqual(plain);
      expect(run({ check: true, json: true })).toEqual(both);
      const [code, report] = run({});
      expect(code).toBe(0);
      expect(report[1]).toEndWith(`1 tools (read 1); files: ${shown}`);
    }
  });

  it("numbers paths for a whole process, and tells each turn and each process its own", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const turnOf = (r: TrailRecorder, paths: string[]): unknown[] => {
      const turn = r.record("turn", { org: "run" });
      clock.t += 60_000;
      const numbers = paths.map((path) => r.fileNumber(path));
      for (const file of numbers) {
        const step = r.record("tool", { name: "read", file }, { turn });
        r.record("tool.end", { name: "read", res: "ok" }, { turn, step });
      }
      r.endTurn({ n: turn }, { org: "run", res: "ok" });
      clock.t += 60_000;
      return numbers;
    };
    const first = rec("agent-turns", clock);
    first.setRegisteredTools(["read"]);
    expect(turnOf(first, ["/A", "/B"])).toEqual([1, 2]);
    const from = clock.t;
    expect(turnOf(first, ["/C", "/B"])).toEqual([3, 2]);
    first.stop(0);
    const second = rec("agent-turns", clock);
    second.setRegisteredTools(["read"]);
    expect(turnOf(second, ["/D"])).toEqual([1]);
    second.stop(0);

    expect(readFileSync(first.path.replace(/\.jsonl$/, ".files"), "utf8")).toBe(
      '[1,"/A"]\n[2,"/B"]\n[3,"/C"]\n',
    );
    const read = auditTrail("agent-turns", home);
    const files = (lines: string[]): string[] =>
      lines.filter((line) => line.includes("files: ")).map((line) => line.split("files: ")[1]);
    expect(files(formatReport(read))).toEqual(['"/A", "/B"', '"/C", "/B"', '"/D"']);
    // The second turn begins at the end of the range; its tools come after it.
    expect(files(formatReport(read, from, from))).toEqual(['"/C", "/B"']);
  });

  it("reads a list in parts: rows up to the end of one, a last part that is short, and no row without an end", () => {
    const r = rec("agent-parts", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    r.start({ ver: "1.0.0", pid: 1016 });
    const list = r.path.replace(/\.jsonl$/, ".files");
    // 4,096 rows of 16 bytes fill one part of 65,536 exactly.
    const row = (n: number, name: string): string => `[${n},"/${name}"]\n`;
    const full = Array.from({ length: 4096 }, (_, i) => row(1001 + i, `p${1001 + i}`)).join("");
    expect(full).toHaveLength(65_536);
    writeFileSync(list, `${full}${row(1002, "new02")}`);
    let paths = readPaths(r.path);
    expect([paths.size, paths.get(1001), paths.get(1002)]).toEqual([4096, "/p1001", "/new02"]);
    writeFileSync(list, `${full}${row(1001, "new01").trimEnd()}`);
    paths = readPaths(r.path);
    expect([paths.size, paths.get(1001)]).toEqual([4096, "/p1001"]);
    // No byte past the reader's limit is read.
    // The end of the last row is the first byte past it.
    const last = `\n${row(9999, "late1")}`;
    truncateSync(list, 10_000 * (6 * 4096 + 16) - last.length + 1);
    appendFileSync(list, last);
    expect(readPaths(r.path).size).toBe(4096);
    // The file is closed again: the next one gets the same number.
    const next = (): number => {
      const fd = openSync(r.path, "r");
      closeSync(fd);
      return fd;
    };
    const before = next();
    readPaths(r.path);
    expect(next()).toBe(before);
  });

  it("does not read a list that is no file", () => {
    const r = rec("agent-pipe", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    r.start({ ver: "1.0.0", pid: 1017 });
    const list = r.path.replace(/\.jsonl$/, ".files");
    expect(spawnSync("mkfifo", [list]).status).toBe(0);
    const pipe = openSync(list, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    const row = '[1,"/tmp/piped.ts"]\n';
    writeSync(pipe, row);
    expect(readPaths(r.path).size).toBe(0);
    // Nothing was taken out of it.
    const left = Buffer.alloc(100);
    expect(left.toString("utf8", 0, fs.readSync(pipe, left))).toBe(row);
    closeSync(pipe);
    // Without a writer, opening it must not wait for one.
    const audit = join(import.meta.dir, "../../src/shell/trail/audit.ts");
    const code = `import { readPaths } from ${JSON.stringify(audit)};
      console.log(readPaths(${JSON.stringify(r.path)}).size);`;
    const alone = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", timeout: 4_000 });
    expect([alone.signal, alone.stdout]).toEqual([null, "0\n"]);
  });

  it("numbers 10,000 paths of at most 4,096 UTF-16 units", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-limit", clock);
    for (let i = 1; i <= 10_000; i += 1) {
      expect(r.fileNumber(`/tmp/p-${i}`)).toBe(i);
    }
    expect(r.fileNumber("/tmp/p-1")).toBe(1);
    expect(r.fileNumber("/tmp/p-10001")).toBeUndefined();
    const rows = readFileSync(r.path.replace(/\.jsonl$/, ".files"), "utf8")
      .split("\n")
      .slice(0, -1);
    expect(rows).toHaveLength(10_000);
    expect(JSON.parse(rows[9999])).toEqual([10_000, "/tmp/p-10000"]);
    const paths = readPaths(r.path);
    expect([paths.size, paths.get(10_000)]).toEqual([10_000, "/tmp/p-10000"]);

    const r2 = rec("agent-len", clock);
    const p4096 = `/${"a".repeat(4095)}`;
    const p4097 = `/${"a".repeat(4096)}`;
    expect(p4096).toHaveLength(4096);
    expect(p4097).toHaveLength(4097);
    expect(r2.fileNumber(p4096)).toBe(1);
    expect(r2.fileNumber(p4097)).toBeUndefined();
    // Each of these letters has two units, and four bytes in UTF-8.
    const letters = "\u{1F600}".repeat(2048);
    expect(r2.fileNumber(`${letters}a`)).toBeUndefined();
    const lenRows = readFileSync(r2.path.replace(/\.jsonl$/, ".files"), "utf8")
      .split("\n")
      .slice(0, -1)
      .map((row) => JSON.parse(row));
    expect(lenRows).toEqual([[1, p4096]]);
    // A path of the greatest length is read again when each unit takes six bytes.
    const wide = "\u0001".repeat(4096);
    expect(r2.fileNumber(wide)).toBe(2);
    expect(r2.fileNumber(letters)).toBe(3);
    expect([...readPaths(r2.path).values()]).toEqual([p4096, wide, letters]);
    // A known path keeps its number, also when its row is gone.
    rmSync(r2.path.replace(/\.jsonl$/, ".files"));
    mkdirSync(r2.path.replace(/\.jsonl$/, ".files"));
    expect(r2.fileNumber(p4096)).toBe(1);
    expect(readPaths(r2.path).size).toBe(0);
  });
});
