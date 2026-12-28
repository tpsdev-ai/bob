// bob#625: tests for `bob audit <agent> --copy <folder>`.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { auditTrail } from "../../src/shell/trail/audit.js";
import { runAuditCopy } from "../../src/shell/trail/copy.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";

let root: string;
let originHome: string;
let copyHome: string;
let folder: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-trail-copy-"));
  originHome = join(root, "origin");
  copyHome = join(root, "second");
  mkdirSync(originHome, { recursive: true });
  mkdirSync(copyHome, { recursive: true });
  folder = join(originHome, ".bob", "trail", "agent-a");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function rec(clock: { t: number; m?: number }): TrailRecorder {
  return new TrailRecorder({
    agent: "agent-a",
    home: originHome,
    now: () => new Date(clock.t),
    mono: () => clock.m ?? clock.t,
  });
}

function copy(): { code: number; lines: string[] } {
  const lines: string[] = [];
  const code = runAuditCopy({
    agent: "agent-a",
    folder,
    home: copyHome,
    write: (text) => lines.push(text),
  });
  return { code, lines };
}

function copyPath(path: string): string {
  return join(copyHome, ".bob", "trail", "agent-a", ...path.split("/"));
}

describe("the copy of the trail", () => {
  it("copies the trail, takes only the new lines, and leaves the file alone when there are none", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec(clock);
    r.start({ ver: "1.0.0", pid: 999000 });
    const turn = r.record("turn", { org: "run" });
    r.record("turn.end", { org: "run", res: "ok" }, { turn });

    const first = copy();
    expect(first.code).toBe(0);
    expect(first.lines).toEqual(["copied 3 new line(s) from 1 file(s)"]);
    const source = readFileSync(r.path);
    const target = copyPath(`2026-12/${basename(r.path)}`);
    expect(readFileSync(target).equals(source)).toBe(true);

    expect(r.record("turn", { org: "run" })).toBe(4);
    const second = copy();
    expect(second.code).toBe(0);
    expect(second.lines).toEqual(["copied 1 new line(s) from 1 file(s)"]);
    expect(readFileSync(target).equals(readFileSync(r.path))).toBe(true);

    const before = readFileSync(target);
    const third = copy();
    expect(third.code).toBe(0);
    expect(third.lines).toEqual(["copied 0 new line(s) from 0 file(s)"]);
    expect(readFileSync(target).equals(before)).toBe(true);
  });
});
