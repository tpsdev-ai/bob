// The session folder (#610): bob makes the pi session folder 0700, takes the
// rights of group and others away from one that is already there, and refuses
// to touch a link in its place.
import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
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
let errorSpy: Mock<typeof console.error>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-session-folder-"));
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

describe("sessionFolder (#610)", () => {
  it("makes a missing folder 0700, even under umask 0, and logs nothing", () => {
    const agentDir = join(root, ".pi-agent");
    const folder = sessionFolder(agentDir);
    expect(folder).toBe(join(agentDir, "sessions"));
    expect(existsSync(folder)).toBe(true);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(errorSpy).not.toHaveBeenCalled();

    const oldUmask = process.umask(0);
    try {
      const umaskFolder = sessionFolder(join(root, "umask-agent"));
      expect(statSync(umaskFolder).mode & 0o777).toBe(0o700);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      process.umask(oldUmask);
    }
  });

  it("makes the folder closed from the start", () => {
    // With this umask bob cannot open the new folder, so its mode is the one it was made with.
    const agentDir = join(root, ".pi-agent");
    mkdirSync(agentDir);
    const oldUmask = process.umask(0o400);
    try {
      const folder = sessionFolder(agentDir);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(statSync(folder).mode & 0o777).toBe(0o300);
    } finally {
      process.umask(oldUmask);
      chmodSync(join(agentDir, "sessions"), 0o700);
    }
  });

  it("closes a 0755 folder to 0700, leaves a file in it as it was, and logs nothing", () => {
    const agentDir = join(root, ".pi-agent");
    const folder = join(agentDir, "sessions");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.json"), "content");
    chmodSync(join(folder, "a.json"), 0o644);
    chmodSync(folder, 0o755);
    const returned = sessionFolder(agentDir);
    expect(returned).toBe(folder);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(folder, "a.json"), "utf8")).toBe("content");
    expect(statSync(join(folder, "a.json")).mode & 0o777).toBe(0o644);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("gives the owner of a 0555 folder no new right, and logs nothing", () => {
    const agentDir = join(root, ".pi-agent");
    const folder = join(agentDir, "sessions");
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o555);
    try {
      expect(sessionFolder(agentDir)).toBe(folder);
      expect(statSync(folder).mode & 0o777).toBe(0o500);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      chmodSync(folder, 0o700);
    }
  });

  it("leaves a 0700 folder 0700 and logs nothing", () => {
    const agentDir = join(root, ".pi-agent");
    const folder = join(agentDir, "sessions");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    chmodSync(folder, 0o700);
    const returned = sessionFolder(agentDir);
    expect(returned).toBe(folder);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("refuses a link in place of the folder: keeps the target and the link, logs once", () => {
    const agentDir = join(root, ".pi-agent");
    mkdirSync(agentDir, { recursive: true });
    const target = join(root, "elsewhere");
    mkdirSync(target);
    chmodSync(target, 0o755);
    const folder = join(agentDir, "sessions");
    symlinkSync(target, folder);
    const returned = sessionFolder(agentDir);
    expect(returned).toBe(folder);
    expect(statSync(target).mode & 0o777).toBe(0o755);
    expect(lstatSync(folder).isSymbolicLink()).toBe(true);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toContain(folder);
  });

  it("leaves a normal file in place of the folder, logs once, and does not throw", () => {
    const agentDir = join(root, ".pi-agent");
    mkdirSync(agentDir, { recursive: true });
    const folder = join(agentDir, "sessions");
    writeFileSync(folder, "not a folder");
    const returned = sessionFolder(agentDir);
    expect(returned).toBe(folder);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toContain(folder);
    expect(readFileSync(folder, "utf8")).toBe("not a folder");
  });
});
