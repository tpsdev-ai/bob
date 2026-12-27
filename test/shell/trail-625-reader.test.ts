// bob#625 round 1: what `bob audit` pairs, explains and refuses.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../../src/shell/argv.js";
import { auditTrail, formatReport, readTrail, runAudit } from "../../src/shell/trail/audit.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-reader-r1-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function rec(
  agent: string,
  clock: { t: number },
  boot?: string,
  write?: (fd: number, d: Buffer) => number,
) {
  return new TrailRecorder({
    agent,
    home,
    ...(boot !== undefined ? { boot } : {}),
    now: () => new Date(clock.t),
    mono: () => clock.t,
    ...(write !== undefined ? { write } : {}),
  });
}

describe("two boots with the same numbers", () => {
  it("pairs each turn's tools inside its own boot", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const a = rec("agent-a", clock);
    a.setRegisteredTools(["read"]);
    a.start({ ver: "1.0.0", pid: 999101 });
    const at = a.record("turn", { org: "run" }) as number;
    a.runInTurn(at, () => a.record("tool", { name: "read" }));
    a.record("tool.end", { name: "read", res: "ok" }, { turn: at, step: 3 });
    a.stop(0);
    a.close();
    const b = rec("agent-a", clock);
    b.start({ ver: "1.0.0", pid: 999102 });
    b.record("turn", { org: "run" });
    b.stop(0);
    b.close();
    const text = formatReport(auditTrail("agent-a", home)).join("\n");
    const turns = text.split("\n").filter((line) => line.includes(" run "));
    expect(turns).toHaveLength(2);
    expect(turns.filter((line) => line.includes("1 tools"))).toHaveLength(1);
  });
});

describe("a live process whose month changed", () => {
  it("is not called gone: the start is found in the boot's other file", () => {
    const clock = { t: Date.UTC(2026, 0, 31, 23, 0, 0) };
    const r = rec("agent-a", clock);
    r.start({ ver: "1.0.0", pid: process.pid });
    r.record("turn", { org: "run" });
    clock.t = Date.UTC(2026, 1, 1, 0, 1, 0);
    r.record("turn.end", { org: "run", res: "ok" });
    r.close();
    const text = formatReport(auditTrail("agent-a", home)).join("\n");
    expect(text).not.toContain("ended without a stop line");
  });
});

describe("a gap", () => {
  it("is the only finding for its own hole", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    let calls = 0;
    const r = rec("agent-a", clock, undefined, (fd, data) => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error("no"), { code: "ENOSPC" });
      writeFileSync(fd, data);
      return data.length;
    });
    r.start({ ver: "1.0.0", pid: 999103 });
    expect(r.record("turn", { org: "run" })).toBeUndefined();
    r.record("turn.end", { org: "run", res: "ok" });
    r.stop(0);
    r.close();
    const out: string[] = [];
    expect(runAudit({ agent: "agent-a", home, check: true, write: (t) => out.push(t) })).toBe(1);
    expect(out.filter((line) => line.includes("hole:"))).toHaveLength(1);
    expect(out.some((line) => line.includes("removed or added line"))).toBe(false);
  });
});

describe("a file that cannot be read", () => {
  it("is a finding and exit 1", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    r.start({ ver: "1.0.0", pid: 999104 });
    r.stop(0);
    r.close();
    const dir = join(home, ".bob", "trail", "agent-a", "2026-12");
    symlinkSync(join(home, "missing-target"), join(dir, "ffffffffffffffff.jsonl"));
    const out: string[] = [];
    expect(runAudit({ agent: "agent-a", home, check: true, write: (t) => out.push(t) })).toBe(1);
    expect(out.some((line) => line.includes("file cannot be read"))).toBe(true);
  });
});

describe("months between two files", () => {
  it("a missing middle month is a finding; the oldest may be missing", () => {
    const clock = { t: Date.UTC(2026, 0, 31, 23, 0, 0) };
    const r = rec("agent-a", clock);
    r.start({ ver: "1.0.0", pid: 999105 });
    r.record("turn", { org: "run" });
    clock.t = Date.UTC(2026, 2, 1, 0, 1, 0);
    r.record("turn.end", { org: "run", res: "ok" });
    r.stop(0);
    r.close();
    const out: string[] = [];
    expect(runAudit({ agent: "agent-a", home, check: true, write: (t) => out.push(t) })).toBe(1);
    expect(
      out.some((line) => line.includes("month folder missing between 2026-01 and 2026-03")),
    ).toBe(true);
  });
});

describe("bob audit's flags and exit codes", () => {
  it("--json and --check are boolean flags", () => {
    expect(parseArgs(["audit", "agent-a", "--json"]).flags.json).toBe(true);
    expect(parseArgs(["audit", "agent-a", "--check"]).flags.check).toBe(true);
  });

  it("is 0 for a whole trail, 1 for a broken one, and 2 for a time it cannot read", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    r.start({ ver: "1.0.0", pid: 999106 });
    r.stop(0);
    r.close();
    expect(runAudit({ agent: "agent-a", home, write: () => {} })).toBe(0);
    expect(runAudit({ agent: "agent-a", home, from: "not-a-time", write: () => {} })).toBe(2);
    const path = readTrail("agent-a", home)[0].path;
    writeFileSync(path, readFileSync(path, "utf8").replace('"rc":0', '"rc":1'));
    expect(runAudit({ agent: "agent-a", home, check: true, write: () => {} })).toBe(1);
  });

  it("refuses an unknown flag at the command", () => {
    const r = spawnSync(
      process.execPath,
      [join(import.meta.dir, "../../src/cli.ts"), "audit", "agent-a", "--nope"],
      { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 20_000 },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown flag --nope");
  }, 25_000);
});
