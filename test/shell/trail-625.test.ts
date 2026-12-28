// bob#625 step A: the recorder, its chain, and `bob audit`.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditTrail, formatReport, readTrail, runAudit } from "../../src/shell/trail/audit.js";
import { createTrailExtension } from "../../src/shell/trail/extension.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";
import { createToolRefusals } from "../../src/shell/trail/refusals.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-trail-625-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function fileLines(agent: string): string[] {
  const root = join(home, ".bob", "trail", agent);
  const out: string[] = [];
  for (const month of readdirSync(root)) {
    const dir = join(root, month);
    for (const name of readdirSync(dir))
      out.push(...readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean));
  }
  return out;
}

function recorder(
  agent: string,
  clock: { t: number },
  write?: (fd: number, data: Buffer) => void,
): TrailRecorder {
  return new TrailRecorder({
    agent,
    home,
    now: () => new Date(clock.t),
    mono: () => clock.t,
    ...(write !== undefined ? { write } : {}),
  });
}

describe("the trail after a process that did not stop", () => {
  it("keeps the open tool line and every earlier line", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const rec = recorder("agent-a", clock);
    rec.setRegisteredTools(["bash"]);
    rec.start({ ver: "1.0.0", pid: 999999 });
    const turn = rec.record("turn", { org: "run" });
    rec.runInTurn(turn as number, () => rec.record("tool", { name: "bash" }));
    rec.close();

    const read = auditTrail("agent-a", home);
    const kinds = read.files.flatMap((f) => f.lines.map((l) => l.k));
    expect(kinds).toEqual(["start", "turn", "tool"]);
    const text = formatReport(read).join("\n");
    expect(text).toContain("ended without a stop line");
    expect(text).toContain("bash");
  });
});

describe("a process killed inside a tool", () => {
  it("keeps the open tool and every earlier line, and bob audit says so", () => {
    const recordModule = join(import.meta.dir, "../../src/shell/trail/record.ts");
    const script = join(home, "child.ts");
    writeFileSync(
      script,
      [
        `import { TrailRecorder } from ${JSON.stringify(recordModule)};`,
        `const rec = new TrailRecorder({ agent: "agent-a", home: ${JSON.stringify(home)} });`,
        `rec.setRegisteredTools(["bash"]);`,
        `rec.start({ ver: "1.0.0", pid: process.pid });`,
        `const turn = rec.record("turn", { org: "run" });`,
        `rec.runInTurn(turn, () => rec.record("tool", { name: "bash" }));`,
        `process.kill(process.pid, "SIGKILL");`,
      ].join("\n"),
    );
    const child = spawnSync(process.execPath, [script], { timeout: 20_000 });
    expect(child.signal).toBe("SIGKILL");
    const read = auditTrail("agent-a", home);
    expect(read.files.flatMap((f) => f.lines.map((l) => l.k))).toEqual(["start", "turn", "tool"]);
    const text = formatReport(read).join("\n");
    expect(text).toContain("open tool bash");
    expect(text).toContain("ended without a stop line");
  }, 25_000);
});

describe("no contents", () => {
  it("never writes a marker word from any field", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const rec = recorder("agent-a", clock);
    const MARK = "MARKER WORD";
    rec.start({ ver: MARK, pid: 1, parent: MARK });
    rec.record("turn", { org: MARK, job: MARK, conv: MARK });
    rec.record("turn.end", { org: MARK, res: MARK, ms: MARK });
    rec.record("tool", { name: MARK });
    rec.record("tool.end", { name: MARK, bytes: MARK, res: MARK, ms: MARK });
    rec.record("tool.no", { name: MARK, why: MARK });
    rec.record("gap", { from: MARK, to: MARK, why: MARK });
    rec.stop(0);
    rec.close();
    expect(fileLines("agent-a").join("\n")).not.toContain(MARK);
  });

  it("drops a 2,000-character value and keeps each line under 900 bytes", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const rec = recorder("agent-a", clock);
    const long = `has spaces ${"x".repeat(2000)}`;
    rec.start({ ver: long, pid: 1, parent: long });
    rec.record("turn", { org: long, job: long, conv: 1 });
    rec.record("tool", { name: long });
    rec.record("tool.no", { name: long, why: long });
    rec.stop(0);
    rec.close();
    const lines = fileLines("agent-a");
    expect(lines.length).toBe(5);
    for (const line of lines) {
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(900);
      expect(line).not.toContain(long);
    }
  });
});

describe("one process starts another", () => {
  it("writes two files and keeps the parent boot", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const first = recorder("agent-a", clock);
    first.start({ ver: "1.0.0", pid: 111 });
    const second = recorder("agent-a", clock);
    second.start({ ver: "1.0.0", pid: 222, parent: `${first.boot}:1` });
    first.stop(0);
    second.stop(0);
    first.close();
    second.close();
    const read = auditTrail("agent-a", home);
    expect(new Set(read.files.map((f) => f.boot)).size).toBe(2);
    const starts = read.files.flatMap((f) => f.lines.filter((l) => l.k === "start"));
    const child = starts.find((l) => l.pid === 222);
    expect(child?.parent).toBe(`${first.boot}:1`);
  });
});

describe("a refusing disk", () => {
  it("keeps the order start, gap, and the right numbers, without throwing", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    let calls = 0;
    const rec = recorder("agent-a", clock, (fd, data) => {
      calls += 1;
      if (calls === 2 || calls === 3)
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      writeSync(fd, data);
    });
    expect(rec.start({ ver: "1.0.0", pid: 111 })).toBe(1);
    expect(rec.record("turn", { org: "run" })).toBeUndefined();
    expect(rec.record("tool", { name: "read" })).toBeUndefined();
    expect(rec.record("tool.end", { name: "read", res: "ok" })).toBe(5);
    rec.close();
    const lines = auditTrail("agent-a", home).files[0].lines;
    expect(lines.map((l) => l.k)).toEqual(["start", "gap", "tool.end"]);
    expect(lines.map((l) => l.n)).toEqual([1, 4, 5]);
    expect(lines[1].from).toBe(2);
    expect(lines[1].to).toBe(3);
    expect(lines[1].why).toBe("disk-full");
  });
});

describe("--check", () => {
  function check(): number {
    return runAudit({ agent: "agent-a", home, check: true, write: () => {} });
  }

  it("exits 1 for a changed, a removed and an added line", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const rec = recorder("agent-a", clock);
    rec.start({ ver: "1.0.0", pid: 999998 });
    rec.record("turn", { org: "run" });
    rec.record("turn.end", { org: "run", res: "ok" });
    rec.stop(0);
    rec.close();
    const path = readTrail("agent-a", home)[0].path;
    const original = readFileSync(path, "utf8");
    expect(check()).toBe(0);

    writeFileSync(path, original.replace('"res":"ok"', '"res":"failed"'));
    expect(check()).toBe(1);

    const parts = original.split("\n").filter(Boolean);
    writeFileSync(path, `${[parts[0], parts[2], parts[3]].join("\n")}\n`);
    expect(check()).toBe(1);

    writeFileSync(path, `${original}${parts[parts.length - 1]}\n`);
    expect(check()).toBe(1);
  });

  it("stays 0 across a month rollover, a clock that goes back, and a deleted old file", () => {
    const clock = { t: Date.UTC(2026, 0, 31, 23, 0, 0) };
    const rec = recorder("agent-a", clock);
    rec.start({ ver: "1.0.0", pid: 999997 });
    rec.record("turn", { org: "run" });
    clock.t = Date.UTC(2026, 1, 1, 0, 1, 0);
    rec.record("turn.end", { org: "run", res: "ok" });
    clock.t = Date.UTC(2026, 0, 10, 12, 0, 0);
    rec.record("turn", { org: "run" });
    rec.stop(0);
    rec.close();
    const months = readdirSync(join(home, ".bob", "trail", "agent-a")).sort();
    expect(months).toEqual(["2026-01", "2026-02"]);
    expect(readTrail("agent-a", home).filter((f) => f.month === "2026-02").length).toBe(1);

    // A folder older than 13 months is deleted at the next start.
    const old = join(home, ".bob", "trail", "agent-a", "2024-01");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "aaaaaaaaaaaaaaaa.jsonl"), "{}\n");
    const next = recorder("agent-a", { t: Date.UTC(2026, 1, 2, 0, 0, 0) });
    next.start({ ver: "1.0.0", pid: 999996 });
    next.stop(0);
    next.close();
    expect(readdirSync(join(home, ".bob", "trail", "agent-a"))).not.toContain("2024-01");
    expect(runAudit({ agent: "agent-a", home, check: true, write: () => {} })).toBe(0);
  });
});

describe("the tool extension", () => {
  it("writes one line for each execution and one tool.no with its reason for the rest", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const rec = recorder("agent-a", clock);
    rec.start({ ver: "1.0.0", pid: 999995 });
    const turn = rec.record("turn", { org: "run" }) as number;
    const handlers: Record<string, (event: Record<string, unknown>) => unknown> = {};
    const refusals = createToolRefusals();
    const ext = createTrailExtension(rec, { refusals });
    const pi = {
      on: (name: string, handler: (event: Record<string, unknown>) => unknown) => {
        handlers[name] = handler;
      },
      getActiveTools: () => ["read", "bash", "mail_send"],
    };
    (ext.factory as (pi: unknown) => void)(pi);
    rec.runInTurn(turn, () => {
      handlers.tool_call({ toolCallId: "a", toolName: "read" });
      handlers.tool_execution_end({
        toolCallId: "a",
        toolName: "read",
        result: { content: [{ text: "abc" }] },
        isError: false,
        durationMs: 4,
      });
      handlers.tool_execution_end({
        toolCallId: "b",
        toolName: "read",
        result: { content: [{ text: 'Invalid arguments for tool "read": bad' }] },
        isError: true,
      });
      handlers.tool_execution_end({
        toolCallId: "c",
        toolName: "nope",
        result: { content: [{ text: "Unknown tool name: nope" }] },
        isError: true,
      });
      handlers.tool_execution_end({
        toolCallId: "d",
        toolName: "bash",
        result: { content: [{ text: "aborted" }] },
        isError: true,
      });
      refusals.note("e", "role");
      handlers.tool_execution_end({
        toolCallId: "e",
        toolName: "mail_send",
        result: { content: [] },
        isError: true,
      });
    });
    rec.stop(0);
    rec.close();
    const lines = auditTrail("agent-a", home).files[0].lines;
    expect(lines.filter((l) => l.k === "tool")).toHaveLength(1);
    expect(lines.filter((l) => l.k === "tool.end")).toHaveLength(1);
    const no = lines.filter((l) => l.k === "tool.no");
    expect(no).toHaveLength(4);
    expect(no.map((l) => l.why)).toEqual(["bad-arguments", "unknown-tool", "cut-off", "role"]);
  });
});

describe("bob audit reads, never writes", () => {
  it("creates no trail folder for an agent that has none", () => {
    runAudit({ agent: "agent-a", home, write: () => {} });
    expect(() => readdirSync(join(home, ".bob"))).toThrow();
  });
});
