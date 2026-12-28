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

it("leaves out a last line without its end, and takes it when it is finished", () => {
  const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
  const r = rec(clock);
  r.start({ ver: "1.0.0", pid: 999001 });
  const turn = r.record("turn", { org: "run" });
  expect(copy()).toEqual({ code: 0, lines: ["copied 2 new line(s) from 1 file(s)"] });

  r.record("turn.end", { org: "run", res: "ok" }, { turn });
  const whole = readFileSync(r.path);
  writeFileSync(r.path, whole.subarray(0, whole.length - 1));
  const unfinished = copy();
  expect(unfinished.code).toBe(0);
  expect(unfinished.lines).toEqual(["copied 0 new line(s) from 0 file(s)"]);

  writeFileSync(r.path, whole);
  const finished = copy();
  expect(finished.code).toBe(0);
  expect(finished.lines).toEqual(["copied 1 new line(s) from 1 file(s)"]);
});

it("reports one changed byte in the part already copied and keeps the copy", () => {
  const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
  const r = rec(clock);
  r.start({ ver: "1.0.0", pid: 999002 });
  r.record("turn", { org: "run" });
  expect(copy().code).toBe(0);
  const target = copyPath(`2026-12/${basename(r.path)}`);
  const before = readFileSync(target);

  const bytes = readFileSync(r.path);
  bytes[0] = 0x5b;
  writeFileSync(r.path, bytes);
  const changed = copy();
  expect(changed.code).toBe(1);
  expect(changed.lines).toEqual([
    `${target}: changed since the last copy`,
    "copied 0 new line(s) from 0 file(s)",
  ]);
  expect(readFileSync(target).equals(before)).toBe(true);
});

it("reports a cut last line and keeps the copy", () => {
  const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
  const r = rec(clock);
  r.start({ ver: "1.0.0", pid: 999003 });
  r.record("turn", { org: "run" });
  r.record("turn.end", { org: "run", res: "ok" });
  expect(copy().code).toBe(0);
  const target = copyPath(`2026-12/${basename(r.path)}`);
  const before = readFileSync(target);

  const bytes = readFileSync(r.path);
  writeFileSync(r.path, bytes.subarray(0, bytes.length - 12));
  const cut = copy();
  expect(cut.code).toBe(1);
  expect(cut.lines).toEqual([
    `${target}: changed since the last copy`,
    "copied 0 new line(s) from 0 file(s)",
  ]);
  expect(readFileSync(target).equals(before)).toBe(true);
});

it("reports a file written anew under the same name and keeps the copy", () => {
  const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
  const r = rec(clock);
  r.start({ ver: "1.0.0", pid: 999004 });
  expect(copy().code).toBe(0);
  const target = copyPath(`2026-12/${basename(r.path)}`);
  const before = readFileSync(target);

  writeFileSync(r.path, "{}\n");
  const anew = copy();
  expect(anew.code).toBe(1);
  expect(anew.lines).toEqual([
    `${target}: changed since the last copy`,
    "copied 0 new line(s) from 0 file(s)",
  ]);
  expect(readFileSync(target).equals(before)).toBe(true);
});
