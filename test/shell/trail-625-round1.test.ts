// bob#625 round 1: the recorder's failure paths and the reader's pairing.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditTrail, readTrail, runAudit } from "../../src/shell/trail/audit.js";
import { createTrailExtension } from "../../src/shell/trail/extension.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-trail-r1-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function rec(
  agent: string,
  clock: { t: number },
  write?: (fd: number, data: Buffer) => number | void,
) {
  return new TrailRecorder({
    agent,
    home,
    now: () => new Date(clock.t),
    mono: () => clock.t,
    ...(write !== undefined ? { write } : {}),
  });
}

function lines(agent: string): string[] {
  return readTrail(agent, home).flatMap((f) => f.lines.map((l) => JSON.stringify(l)));
}

describe("a call that reached the listener", () => {
  it("ends as tool.end without step when its tool line was not written", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock, (fd, data) => {
      if (data.includes('"k":"tool",')) throw Object.assign(new Error("no"), { code: "ENOSPC" });
      writeFileSync(fd, data);
      return data.length;
    });
    r.setRegisteredTools(["read"]);
    r.start({ ver: "1.0.0", pid: 999001 });
    const turn = r.record("turn", { org: "run" }) as number;
    const handlers: Record<string, (e: Record<string, unknown>) => unknown> = {};
    const ext = createTrailExtension(r);
    (ext.factory as (pi: unknown) => void)({
      on: (name: string, handler: (e: Record<string, unknown>) => unknown) => {
        handlers[name] = handler;
      },
      getActiveTools: () => ["read"],
    });
    r.runInTurn(turn, () => {
      handlers.tool_call({ toolCallId: "a", toolName: "read" });
      handlers.tool_execution_end({
        toolCallId: "a",
        toolName: "read",
        result: { content: [{ text: "abc" }] },
        isError: false,
      });
    });
    r.stop(0);
    r.close();
    const ends = auditTrail("agent-a", home)
      .files.flatMap((f) => f.lines)
      .filter((l) => l.k === "tool.end");
    expect(ends).toHaveLength(1);
    expect(ends[0].step).toBeUndefined();
  });
});

describe("a short write", () => {
  it("is a failure, the next line starts on a new row, and --check sees only a gap", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    let first = true;
    const r = rec("agent-a", clock, (fd, data) => {
      if (first && data.includes('"k":"turn"')) {
        first = false;
        const part = data.subarray(0, 20);
        writeFileSync(fd, part);
        return part.length;
      }
      writeFileSync(fd, data);
      return data.length;
    });
    r.start({ ver: "1.0.0", pid: 999002 });
    expect(r.record("turn", { org: "run" })).toBeUndefined();
    expect(r.record("turn.end", { org: "run", res: "ok" })).toBe(4);
    r.close();
    const raw = readFileSync(readTrail("agent-a", home)[0].path, "utf8");
    // The torn row is followed by a row that starts at a line boundary.
    expect(raw).toContain('\n{"v":1,');
    const findings = auditTrail("agent-a", home).findings;
    expect(findings.some((f) => f.message.startsWith("hole:"))).toBe(true);
    expect(findings.some((f) => f.message === "changed line (no hash)")).toBe(false);
  });
});

describe("a late start", () => {
  it("keeps the start and writes no gap when only start was late", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    let first = true;
    const r = rec("agent-a", clock, (fd, data) => {
      if (first && data.includes('"k":"start"')) {
        first = false;
        throw Object.assign(new Error("no"), { code: "ENOSPC" });
      }
      writeFileSync(fd, data);
      return data.length;
    });
    expect(r.start({ ver: "1.0.0", pid: 999003 })).toBeUndefined();
    expect(r.stop(0)).toBe(2);
    r.close();
    const kinds = auditTrail("agent-a", home).files[0].lines.map((l) => [l.k, l.n]);
    expect(kinds).toEqual([
      ["start", 1],
      ["stop", 2],
    ]);
  });
});

describe("the body limit", () => {
  it("cuts a body longer than 828 bytes so the line is at most 900", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    r.start({ ver: "1".repeat(2000), pid: 1 });
    r.stop(0);
    r.close();
    for (const path of readTrail("agent-a", home).map((f) => f.path)) {
      for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
        expect(Buffer.byteLength(line)).toBeLessThanOrEqual(900);
      }
    }
  });
});

describe("the open month is remembered", () => {
  it("never opens an earlier month after the next month's file could not be opened", () => {
    const clock = { t: Date.UTC(2026, 0, 31, 23, 0, 0) };
    const r = rec("agent-a", clock);
    r.start({ ver: "1.0.0", pid: 999004 });
    const root = join(home, ".bob", "trail", "agent-a");
    // A file where next month's folder belongs: opening 2026-02 must fail.
    writeFileSync(join(root, "2026-02"), "in the way");
    clock.t = Date.UTC(2026, 1, 1, 0, 1, 0);
    expect(r.record("turn", { org: "run" })).toBeUndefined();
    clock.t = Date.UTC(2026, 0, 10, 12, 0, 0);
    expect(r.record("turn", { org: "run" })).toBeUndefined();
    expect(readdirSync(root).sort()).toEqual(["2026-01", "2026-02"]);
    rmSync(join(root, "2026-02"));
    expect(r.record("turn", { org: "run" })).toBeGreaterThan(0);
    expect(readdirSync(root).sort()).toEqual(["2026-01", "2026-02"]);
    r.close();
  });
});

describe("the files", () => {
  it("are 0600 in folders 0700, and a link in the file's place is refused", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    r.start({ ver: "1.0.0", pid: 999005 });
    r.stop(0);
    r.close();
    const root = join(home, ".bob", "trail", "agent-a");
    const month = readdirSync(root)[0] as string;
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, month)).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, month, `${r.boot}.jsonl`)).mode & 0o777).toBe(0o600);

    const other = rec("agent-b", clock);
    const dir = join(home, ".bob", "trail", "agent-b", month);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = join(home, "target.jsonl");
    writeFileSync(target, "");
    symlinkSync(target, join(dir, `${other.boot}.jsonl`));
    expect(other.start({ ver: "1.0.0", pid: 999006 })).toBeUndefined();
    expect(readFileSync(target, "utf8")).toBe("");
    other.close();
  });
});

describe("marker words without spaces", () => {
  it("never reaches a line through a tool name, job, version or parent", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    const marks = ["/etc/marker", "sk-live-marker123"];
    for (const mark of marks) {
      r.start({ ver: mark, pid: 1, parent: `${mark}:1` });
      r.record("turn", { org: "run", job: mark });
      r.record("tool", { name: mark });
      r.record("turn.end", { org: "run", job: mark, res: "ok" });
      r.stop(0);
    }
    r.close();
    const text = readTrail("agent-a", home)
      .flatMap((f) => f.lines)
      .map((l) => JSON.stringify(l))
      .join("\n");
    for (const mark of marks) expect(text).not.toContain(mark);
  });

  it("keeps a registered tool's name and calls an unregistered name unlisted", () => {
    const r = rec("agent-b", { t: Date.UTC(2026, 11, 27, 9, 0, 0) });
    r.setRegisteredTools(["read"]);
    r.start({ ver: "1.0.0", pid: 1 });
    r.record("tool", { name: "read" });
    r.record("tool", { name: "bash" });
    r.close();
    const names = readTrail("agent-b", home)
      .flatMap((f) => f.lines)
      .filter((l) => l.k === "tool")
      .map((l) => l.name);
    expect(names).toEqual(["read", "unlisted"]);
  });
});
