// The session folder (#610): bob makes the pi session folder 0700, takes the
// rights of group and others away from one that is already there, and refuses
// to touch a link in its place.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionFolder } from "../../src/shell/session-folder.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-session-folder-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("sessionFolder (#610)", () => {
  it("makes a missing folder 0700, even under umask 0, and logs nothing", () => {
    const agentDir = join(root, ".pi-agent");
    const logs: string[] = [];
    const folder = sessionFolder(agentDir, (line) => logs.push(line));
    expect(folder).toBe(join(agentDir, "sessions"));
    expect(existsSync(folder)).toBe(true);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(logs).toEqual([]);

    const oldUmask = process.umask(0);
    try {
      const umaskLogs: string[] = [];
      const umaskFolder = sessionFolder(join(root, "umask-agent"), (line) => umaskLogs.push(line));
      expect(statSync(umaskFolder).mode & 0o777).toBe(0o700);
      expect(umaskLogs).toEqual([]);
    } finally {
      process.umask(oldUmask);
    }
  });

  it("closes a 0755 folder to 0700, keeps a file in it, and logs nothing", () => {
    const agentDir = join(root, ".pi-agent");
    const folder = join(agentDir, "sessions");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.json"), "content");
    chmodSync(folder, 0o755);
    const logs: string[] = [];
    const returned = sessionFolder(agentDir, (line) => logs.push(line));
    expect(returned).toBe(folder);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(folder, "a.json"), "utf8")).toBe("content");
    expect(logs).toEqual([]);
  });

  it("leaves a 0700 folder 0700 and logs nothing", () => {
    const agentDir = join(root, ".pi-agent");
    const folder = join(agentDir, "sessions");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    chmodSync(folder, 0o700);
    const logs: string[] = [];
    const returned = sessionFolder(agentDir, (line) => logs.push(line));
    expect(returned).toBe(folder);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(logs).toEqual([]);
  });

  it("refuses a link in place of the folder: keeps the target and the link, logs once", () => {
    const agentDir = join(root, ".pi-agent");
    mkdirSync(agentDir, { recursive: true });
    const target = join(root, "elsewhere");
    mkdirSync(target);
    chmodSync(target, 0o755);
    const folder = join(agentDir, "sessions");
    symlinkSync(target, folder);
    const logs: string[] = [];
    const returned = sessionFolder(agentDir, (line) => logs.push(line));
    expect(returned).toBe(folder);
    expect(statSync(target).mode & 0o777).toBe(0o755);
    expect(lstatSync(folder).isSymbolicLink()).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(folder);
  });

  it("leaves a normal file in place of the folder, logs once, and does not throw", () => {
    const agentDir = join(root, ".pi-agent");
    mkdirSync(agentDir, { recursive: true });
    const folder = join(agentDir, "sessions");
    writeFileSync(folder, "not a folder");
    const logs: string[] = [];
    const returned = sessionFolder(agentDir, (line) => logs.push(line));
    expect(returned).toBe(folder);
    expect(logs).toHaveLength(1);
  });
});
