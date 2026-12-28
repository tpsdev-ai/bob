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

  it("takes the rights of group and others from a 0755 and a 0555 folder, keeps a file in it, and logs nothing", () => {
    const agentDir = join(root, ".pi-agent");
    const folder = join(agentDir, "sessions");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.json"), "content");
    chmodSync(folder, 0o755);
    const returned = sessionFolder(agentDir);
    expect(returned).toBe(folder);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(folder, "a.json"), "utf8")).toBe("content");
    expect(errorSpy).not.toHaveBeenCalled();

    const readonlyAgentDir = join(root, ".pi-agent-0555");
    const readonlyFolder = join(readonlyAgentDir, "sessions");
    mkdirSync(readonlyFolder, { recursive: true });
    chmodSync(readonlyFolder, 0o555);
    sessionFolder(readonlyAgentDir);
    expect(statSync(readonlyFolder).mode & 0o777).toBe(0o500);
    chmodSync(readonlyFolder, 0o700);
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
