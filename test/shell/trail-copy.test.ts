// bob#625: tests for `bob audit <agent> --copy <folder>`.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { runAuditCopy } from "../../src/shell/trail/copy.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";

const builtCli = join(import.meta.dir, "../../dist/cli.js");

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
  const target = copyPath(`2026-12/${basename(r.path)}`);
  const before = readFileSync(target);

  r.record("turn.end", { org: "run", res: "ok" }, { turn });
  const whole = readFileSync(r.path);
  writeFileSync(r.path, whole.subarray(0, whole.length - 1));
  const unfinished = copy();
  expect(unfinished.code).toBe(0);
  expect(unfinished.lines).toEqual(["copied 0 new line(s) from 0 file(s)"]);
  expect(readFileSync(target).equals(before)).toBe(true);

  writeFileSync(r.path, whole);
  const finished = copy();
  expect(finished.code).toBe(0);
  expect(finished.lines).toEqual(["copied 1 new line(s) from 1 file(s)"]);
  expect(readFileSync(target).equals(whole)).toBe(true);
});

it("names a copy with half a line at its end once, as changed", () => {
  const r = rec({ t: Date.UTC(2026, 11, 27, 9, 0, 0) });
  r.start({ ver: "1.0.0", pid: 999002 });
  expect(copy().code).toBe(0);
  const target = copyPath(`2026-12/${basename(r.path)}`);
  writeFileSync(target, `${readFileSync(target, "utf8")}{"n":2`);
  const res = copy();
  expect(res.code).toBe(1);
  // The check of the copy itself has a remark on such a line too, but no fault.
  expect(res.lines).toEqual([
    `${target}: changed since the last copy`,
    "copied 0 new line(s) from 0 file(s)",
  ]);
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

it("reports a gone file, keeps its copy, and still copies the other file", () => {
  const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
  const one = rec(clock);
  one.start({ ver: "1.0.0", pid: 999005 });
  const two = rec(clock);
  two.start({ ver: "1.0.0", pid: 999006 });
  expect(copy()).toEqual({ code: 0, lines: ["copied 2 new line(s) from 2 file(s)"] });
  const gonePath = copyPath(`2026-12/${basename(one.path)}`);
  const goneCopy = readFileSync(gonePath);

  rmSync(one.path);
  expect(two.record("turn", { org: "run" })).toBe(2);
  const res = copy();
  expect(res.code).toBe(1);
  expect(res.lines).toEqual([
    `${gonePath}: gone since the last copy`,
    "copied 1 new line(s) from 1 file(s)",
  ]);
  expect(readFileSync(gonePath).equals(goneCopy)).toBe(true);
  expect(
    readFileSync(copyPath(`2026-12/${basename(two.path)}`)).equals(readFileSync(two.path)),
  ).toBe(true);
});

it("reports every file as gone when the folder has no trail file, and keeps the copy", () => {
  const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
  const one = rec(clock);
  one.start({ ver: "1.0.0", pid: 999007 });
  const two = rec(clock);
  two.start({ ver: "1.0.0", pid: 999008 });
  expect(copy().code).toBe(0);
  const target = copyPath(`2026-12/${basename(one.path)}`);
  const before = readFileSync(target);

  rmSync(one.path);
  rmSync(two.path);
  const res = copy();
  expect(res.code).toBe(1);
  expect(res.lines.slice(-1)).toEqual(["copied 0 new line(s) from 0 file(s)"]);
  expect(res.lines).toHaveLength(3);
  expect(res.lines).toContain(`${target}: gone since the last copy`);
  expect(readFileSync(target).equals(before)).toBe(true);
});

it("says there is no trail when the folder and the copy are both empty", () => {
  mkdirSync(folder, { recursive: true });
  const res = copy();
  expect(res.code).toBe(1);
  expect(res.lines).toEqual([`There is no trail for agent-a in ${folder}.`]);
});

it("reports a link in place of a file and does not follow it", () => {
  mkdirSync(join(folder, "2026-12"), { recursive: true });
  const outside = join(root, "outside.jsonl");
  writeFileSync(outside, "a line\n");
  const name = "aaaaaaaaaaaaaaaa.jsonl";
  symlinkSync(outside, join(folder, "2026-12", name));
  const target = copyPath(`2026-12/${name}`);

  const res = copy();
  expect(res.code).toBe(1);
  expect(res.lines).toEqual([`${target}: cannot be copied`, "copied 0 new line(s) from 0 file(s)"]);
  expect(() => readFileSync(target)).toThrow();
});

it("reports a link in place of a month folder", () => {
  const real = join(root, "real-month");
  mkdirSync(real, { recursive: true });
  mkdirSync(folder, { recursive: true });
  symlinkSync(real, join(folder, "2026-12"));
  const res = copy();
  expect(res.code).toBe(1);
  expect(res.lines).toEqual([
    `${join(folder, "2026-12")}: cannot be read as a folder`,
    "copied 0 new line(s) from 0 file(s)",
  ]);
});

it("reports a folder in place of a file", () => {
  const name = "bbbbbbbbbbbbbbbb.jsonl";
  mkdirSync(join(folder, "2026-12", name), { recursive: true });
  const res = copy();
  expect(res.code).toBe(1);
  expect(res.lines).toEqual([
    `${copyPath(`2026-12/${name}`)}: cannot be copied`,
    "copied 0 new line(s) from 0 file(s)",
  ]);
});

it("does not wait at a named pipe in place of a file, and still copies the others", () => {
  const r = rec({ t: Date.UTC(2026, 11, 27, 9, 0, 0) });
  r.start({ ver: "1.0.0", pid: 999012 });
  const pipe = "0000000000000000.jsonl";
  expect(spawnSync("mkfifo", [join(folder, "2026-12", pipe)]).status).toBe(0);
  const args = ["audit", "agent-a", "--copy", folder];
  const res = spawnSync("node", [builtCli, ...args], {
    env: { ...process.env, HOME: copyHome, BOB_STATE_DIR: join(root, "state") },
    encoding: "utf8",
    timeout: 10_000,
    // Held in open(2), it would not hear a signal that can be handled.
    killSignal: "SIGKILL",
  });
  expect([res.status, res.stdout.split("\n")]).toEqual([
    1,
    [
      `${join(root, "state", "trail", "agent-a", "2026-12", pipe)}: cannot be copied`,
      "copied 1 new line(s) from 1 file(s)",
      "",
    ],
  ]);
}, 15_000);

const inPlace: [string, (path: string) => void][] = [
  ["a link", (path) => symlinkSync(join(root, "moved"), path)],
  [
    "a file or folder without rights",
    (path) => {
      renameSync(join(root, "moved"), path);
      chmodSync(path, 0);
    },
  ],
  [
    "one of the other sort",
    (path) => {
      if (statSync(join(root, "moved")).isDirectory()) writeFileSync(path, "");
      else mkdirSync(path);
    },
  ],
];

for (const [what, put] of inPlace) {
  for (const at of ["file", "month"]) {
    it(`keeps the copy when ${what} is in the place of the fetched ${at}`, () => {
      const r = rec({ t: Date.UTC(2026, 11, 27, 9, 0, 0) });
      r.start({ ver: "1.0.0", pid: 999014 });
      expect(copy().code).toBe(0);
      r.record("turn", { org: "run" });
      const file = copyPath(`2026-12/${basename(r.path)}`);
      const before = readFileSync(file);
      const path = at === "file" ? r.path : dirname(r.path);
      renameSync(path, join(root, "moved"));
      put(path);
      const res = copy();
      if (what.endsWith("rights")) chmodSync(path, 0o700);
      expect(res).toEqual({
        code: 1,
        lines: [
          at === "file" ? `${file}: cannot be copied` : `${path}: cannot be read as a folder`,
          "copied 0 new line(s) from 0 file(s)",
        ],
      });
      expect(readFileSync(file).equals(before)).toBe(true);
    });
  }

  for (const at of ["trail", "trail/agent-a", "trail/agent-a/2026-12"]) {
    it(`copies nothing when ${what} is in the place of its own ${at}`, () => {
      const r = rec({ t: Date.UTC(2026, 11, 27, 9, 0, 0) });
      r.start({ ver: "1.0.0", pid: 999017 });
      expect(copy().code).toBe(0);
      r.record("turn", { org: "run" });
      const path = join(copyHome, ".bob", at);
      const file = join(path, relative(path, copyPath(`2026-12/${basename(r.path)}`)));
      const before = readFileSync(file);
      renameSync(path, join(root, "moved"));
      put(path);
      const res = copy();
      if (what.endsWith("rights")) chmodSync(path, 0o700);
      const month = at.endsWith("2026-12");
      expect(res).toEqual({
        code: 1,
        lines: [
          `${month ? path : copyPath("")}: cannot be read as a folder`.replace("/:", ":"),
          ...(month ? ["copied 0 new line(s) from 0 file(s)"] : []),
        ],
      });
      const now = what.endsWith("rights") ? file : join(root, "moved", relative(path, file));
      expect(readFileSync(now).equals(before)).toBe(true);
    });
  }
}

it("names a month that cannot be read on both sides twice", () => {
  const r = rec({ t: Date.UTC(2026, 11, 27, 9, 0, 0) });
  r.start({ ver: "1.0.0", pid: 999018 });
  expect(copy().code).toBe(0);
  const months = [dirname(r.path), copyPath("2026-12")];
  for (const [i, path] of months.entries()) {
    renameSync(path, join(root, `moved-${i}`));
    writeFileSync(path, "");
  }
  expect(copy()).toEqual({
    code: 1,
    lines: [
      ...months.map((path) => `${path}: cannot be read as a folder`),
      "copied 0 new line(s) from 0 file(s)",
    ],
  });
});

it("keeps the copy closed to other accounts", () => {
  const r = rec({ t: Date.UTC(2026, 11, 27, 9, 0, 0) });
  r.start({ ver: "1.0.0", pid: 999015 });
  chmodSync(r.path, 0o644);
  expect(copy().code).toBe(0);
  const file = copyPath(`2026-12/${basename(r.path)}`);
  const modes = [file, copyPath("2026-12"), copyPath("")].map(
    (path) => statSync(path).mode & 0o777,
  );
  expect(modes).toEqual([0o600, 0o700, 0o700]);
});

it("leaves no part of a copy that broke off, and keeps the last one", () => {
  const r = rec({ t: Date.UTC(2026, 11, 27, 9, 0, 0) });
  r.start({ ver: "1.0.0", pid: 999016 });
  expect(copy().code).toBe(0);
  const file = copyPath(`2026-12/${basename(r.path)}`);
  const before = readFileSync(file);
  for (let i = 0; i < 40; i++) r.record("turn", { org: "run" });
  expect(statSync(r.path).size).toBeGreaterThan(2048);
  // No file of this process can grow past one block, so the write ends in the middle.
  const command = 'ulimit -f 1; exec node "$0" audit agent-a --copy "$1"';
  const res = spawnSync("sh", ["-c", command, builtCli, folder], {
    env: { ...process.env, HOME: copyHome, BOB_STATE_DIR: join(copyHome, ".bob") },
    encoding: "utf8",
  });
  expect([res.status, res.stdout.split("\n")]).toEqual([
    1,
    [`${file}: cannot be copied`, "copied 0 new line(s) from 0 file(s)", ""],
  ]);
  expect(readdirSync(copyPath("2026-12"))).toEqual([basename(r.path)]);
  expect(readFileSync(file).equals(before)).toBe(true);
});

it("copies nothing from a file without a whole line", () => {
  const name = "dddddddddddddddd.jsonl";
  mkdirSync(join(folder, "2026-12"), { recursive: true });
  writeFileSync(join(folder, "2026-12", name), '{"v":1');
  expect(copy()).toEqual({ code: 0, lines: ["copied 0 new line(s) from 0 file(s)"] });
  expect(existsSync(copyPath(`2026-12/${name}`))).toBe(false);
});

it("names a folder in the place of a copy, and leaves it there", () => {
  const r = rec({ t: Date.UTC(2026, 11, 27, 9, 0, 0) });
  r.start({ ver: "1.0.0", pid: 999013 });
  const target = copyPath(`2026-12/${basename(r.path)}`);
  mkdirSync(target, { recursive: true });
  const res = copy();
  expect(res.code).toBe(1);
  expect(res.lines[0]).toBe(`${target}: cannot be copied`);
  expect(res.lines.at(-1)).toBe("copied 0 new line(s) from 0 file(s)");
  expect(readdirSync(copyPath("2026-12"))).toEqual([basename(r.path)]);
});

it("names a link in the place of a copy, and does not follow it", () => {
  const r = rec({ t: Date.UTC(2026, 11, 27, 9, 0, 0) });
  r.start({ ver: "1.0.0", pid: 999014 });
  expect(copy().code).toBe(0);
  const target = copyPath(`2026-12/${basename(r.path)}`);
  const moved = join(root, "moved");
  renameSync(target, moved);
  symlinkSync(moved, target);
  const before = readFileSync(moved);
  r.record("turn", { org: "run" });
  const res = copy();
  expect(res.code).toBe(1);
  expect(res.lines[0]).toBe(`${target}: cannot be copied`);
  expect(res.lines.at(-1)).toBe("copied 0 new line(s) from 0 file(s)");
  expect(readlinkSync(target)).toBe(moved);
  expect(readFileSync(moved).equals(before)).toBe(true);
});

it("does not wait at a named pipe in the place of a copy", () => {
  const r = rec({ t: Date.UTC(2026, 11, 27, 9, 0, 0) });
  r.start({ ver: "1.0.0", pid: 999015 });
  const month = join(root, "state", "trail", "agent-a", "2026-12");
  mkdirSync(month, { recursive: true });
  const target = join(month, basename(r.path));
  expect(spawnSync("mkfifo", [target]).status).toBe(0);
  const res = spawnSync("node", [builtCli, "audit", "agent-a", "--copy", folder], {
    env: { ...process.env, HOME: copyHome, BOB_STATE_DIR: join(root, "state") },
    encoding: "utf8",
    timeout: 10_000,
    // Held in open(2), it would not hear a signal that can be handled.
    killSignal: "SIGKILL",
  });
  expect(res.status).toBe(1);
  expect(res.stdout.split("\n")[0]).toBe(`${target}: cannot be copied`);
}, 15_000);

it("passes over other names without a word and copies no file list", () => {
  const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
  const r = rec(clock);
  r.start({ ver: "1.0.0", pid: 999009 });
  expect(r.fileNumber(join(root, "a-path"))).toBe(1);
  mkdirSync(join(folder, "notes"));
  writeFileSync(join(folder, "notes", "readme.txt"), "not a trail\n");
  writeFileSync(join(folder, "2026-12", "readme.txt"), "not a trail\n");
  writeFileSync(join(folder, "2026-12", "AAAAAAAAAAAAAAAA.jsonl"), "not a name\n");

  const res = copy();
  expect(res).toEqual({
    code: 0,
    lines: ["copied 1 new line(s) from 1 file(s)"],
  });
  expect(readdirSync(copyPath("2026-12"))).toEqual([basename(r.path)]);
});

it("reports one of two changed files and still copies the other one", () => {
  const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
  const one = rec(clock);
  one.start({ ver: "1.0.0", pid: 999010 });
  const two = rec(clock);
  two.start({ ver: "1.0.0", pid: 999011 });
  expect(copy().code).toBe(0);
  const changed = copyPath(`2026-12/${basename(one.path)}`);

  const bytes = readFileSync(one.path);
  bytes[0] = 0x5b;
  writeFileSync(one.path, bytes);
  expect(two.record("turn", { org: "run" })).toBe(2);
  const res = copy();
  expect(res.code).toBe(1);
  expect(res.lines).toEqual([
    `${changed}: changed since the last copy`,
    "copied 1 new line(s) from 1 file(s)",
  ]);
  expect(
    readFileSync(copyPath(`2026-12/${basename(two.path)}`)).equals(readFileSync(two.path)),
  ).toBe(true);
});

it("reports a fault inside the lines although the copying itself went well", () => {
  const name = "cccccccccccccccc.jsonl";
  mkdirSync(join(folder, "2026-12"), { recursive: true });
  writeFileSync(join(folder, "2026-12", name), "not a trail line\n");
  const target = copyPath(`2026-12/${name}`);

  const res = copy();
  expect(res.code).toBe(1);
  expect(res.lines).toEqual([`${target}:1: a damaged line`, "copied 1 new line(s) from 1 file(s)"]);
  expect(readFileSync(target, "utf8")).toBe("not a trail line\n");
});

it("refuses each wrong flag combination with exit 2 and copies nothing", () => {
  const flagsHome = join(root, "flags-home");
  mkdirSync(flagsHome, { recursive: true });
  mkdirSync(join(folder, "2026-12"), { recursive: true });
  writeFileSync(join(folder, "2026-12", "dddddddddddddddd.jsonl"), "a line\n");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [builtCli, "audit", "agent-a", ...args], {
      env: { ...process.env, HOME: flagsHome, BOB_STATE_DIR: join(flagsHome, ".bob") },
      encoding: "utf8",
      timeout: 20_000,
    });
  const cases = [
    { args: ["--copy"], text: "bob audit: --copy needs a folder" },
    { args: ["--copy", folder, "--json"], text: "bob audit: --copy cannot be used with" },
    { args: ["--copy", folder, "--check"], text: "bob audit: --copy cannot be used with" },
    { args: ["--copy", folder, "--from", "09:00"], text: "bob audit: --copy cannot be used with" },
    { args: ["--copy", folder, "--to", "09:00"], text: "bob audit: --copy cannot be used with" },
  ];
  for (const c of cases) {
    const res = run(...c.args);
    expect([res.status, res.stdout]).toEqual([2, ""]);
    expect(res.stderr).toContain(c.text);
  }
  const noFolder = run("--copy", join(root, "nope"));
  expect([noFolder.status, noFolder.stdout]).toEqual([
    2,
    `bob audit: '${join(root, "nope")}' is not a folder that I can read\n`,
  ]);
  for (const name of ["/tmp/evil", "a".repeat(65)]) {
    const wrong = spawnSync(process.execPath, [builtCli, "audit", name, "--copy", folder], {
      env: { ...process.env, HOME: flagsHome, BOB_STATE_DIR: join(flagsHome, ".bob") },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect([wrong.status, wrong.stdout]).toEqual([
      2,
      `bob audit: '${name}' is not a valid agent name\n`,
    ]);
  }
  expect(() => readdirSync(join(flagsHome, ".bob"))).toThrow();
});

it("runs from the built command for a clean copy and a changed file", () => {
  const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
  const r = rec(clock);
  r.start({ ver: "1.0.0", pid: 999012 });
  const run = () =>
    spawnSync(process.execPath, [builtCli, "audit", "agent-a", "--copy", folder], {
      env: { ...process.env, HOME: copyHome, BOB_STATE_DIR: join(copyHome, ".bob") },
      encoding: "utf8",
      timeout: 20_000,
    });
  const clean = run();
  expect([clean.status, clean.stdout]).toEqual([0, "copied 1 new line(s) from 1 file(s)\n"]);

  const bytes = readFileSync(r.path);
  bytes[0] = 0x5b;
  writeFileSync(r.path, bytes);
  const changed = run();
  expect(changed.status).toBe(1);
  expect(changed.stdout).toContain("changed since the last copy");
  expect(changed.stdout).toContain("copied 0 new line(s) from 0 file(s)");
});

it("prints the same turns from the copy as from the original", () => {
  const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
  const r = rec(clock);
  r.start({ ver: "1.0.0", pid: 999013 });
  const turn = r.record("turn", { org: "run" });
  r.record("turn.end", { org: "run", res: "ok" }, { turn });
  r.stop(0);
  expect(copy().code).toBe(0);

  const audit = (home: string) =>
    spawnSync(process.execPath, [builtCli, "audit", "agent-a", "--json"], {
      env: { ...process.env, HOME: home, BOB_STATE_DIR: join(home, ".bob") },
      encoding: "utf8",
      timeout: 20_000,
    });
  const original = audit(originHome);
  const fromCopy = audit(copyHome);
  expect([original.status, fromCopy.status]).toEqual([0, 0]);
  expect(fromCopy.stdout).toBe(original.stdout);
  expect(JSON.parse(fromCopy.stdout)).toHaveLength(4);
});
