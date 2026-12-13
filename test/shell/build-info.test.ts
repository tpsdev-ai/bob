// bob#534: the build stamp and its reader. The stamp script runs in throwaway
// git repositories; the reader is exercised against real files.

import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildIdentityLine, readBuildInfo } from "../../src/shell/build-info.js";

const SCRIPT = fileURLToPath(new URL("../../scripts/write-build-info.mjs", import.meta.url));
const BIN = fileURLToPath(new URL("../../bin/bob", import.meta.url));
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "bob-build-info-"));
  scratchDirs.push(dir);
  return dir;
}

function run(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function writeScript(dir: string): void {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync(SCRIPT, join(dir, "scripts", "write-build-info.mjs"));
}

function gitRepo(): string {
  const dir = scratch();
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3" }));
  writeFileSync(join(dir, "tracked.txt"), "original\n");
  writeFileSync(join(dir, ".gitignore"), "dist/\n");
  writeScript(dir);
  run("git", ["init", "-q"], dir);
  run("git", ["config", "user.email", "test@example.com"], dir);
  run("git", ["config", "user.name", "Test"], dir);
  run("git", ["add", "."], dir);
  run("git", ["commit", "-q", "-m", "init"], dir);
  return dir;
}

function stamp(dir: string): unknown {
  return JSON.parse(readFileSync(join(dir, "dist", "build-info.json"), "utf8"));
}

describe("scripts/write-build-info.mjs", () => {
  it("stamps version, HEAD and a clean tree", () => {
    const dir = gitRepo();
    const sha = run("git", ["rev-parse", "HEAD"], dir);
    run(process.execPath, [join(dir, "scripts", "write-build-info.mjs")], dir);
    expect(stamp(dir)).toEqual({ version: "1.2.3", commit: sha, dirty: false });
  });

  it("stamps dirty true when the tree has uncommitted changes", () => {
    const dir = gitRepo();
    const sha = run("git", ["rev-parse", "HEAD"], dir);
    writeFileSync(join(dir, "tracked.txt"), "changed\n");
    run(process.execPath, [join(dir, "scripts", "write-build-info.mjs")], dir);
    expect(stamp(dir)).toEqual({ version: "1.2.3", commit: sha, dirty: true });
  });

  it("stamps an unknown commit outside a git work tree", () => {
    const dir = scratch();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3" }));
    writeScript(dir);
    run(process.execPath, [join(dir, "scripts", "write-build-info.mjs")], dir);
    expect(stamp(dir)).toEqual({ version: "1.2.3", commit: "unknown" });
  });
});

describe("readBuildInfo", () => {
  it("returns the stamp", () => {
    const dir = scratch();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "9.9.9" }));
    writeFileSync(
      join(dir, "build-info.json"),
      JSON.stringify({ version: "2.0.0", commit: "abcdef1234567890", dirty: true }),
    );
    expect(readBuildInfo(join(dir, "build-info.json"), join(dir, "package.json"))).toEqual({
      version: "2.0.0",
      commit: "abcdef1234567890",
      dirty: true,
    });
  });

  it("falls back to the package version when the stamp is missing", () => {
    const dir = scratch();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "9.9.9" }));
    expect(readBuildInfo(join(dir, "build-info.json"), join(dir, "package.json"))).toEqual({
      version: "9.9.9",
      commit: "unknown",
    });
  });

  it("falls back to the package version when the stamp is malformed", () => {
    const dir = scratch();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "9.9.9" }));
    writeFileSync(join(dir, "build-info.json"), "{ not json");
    expect(readBuildInfo(join(dir, "build-info.json"), join(dir, "package.json"))).toEqual({
      version: "9.9.9",
      commit: "unknown",
    });
  });
});

it("bob --version prints the build identity line", () => {
  const result = spawnSync(process.execPath, [BIN, "--version"], { cwd: ROOT, encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe(buildIdentityLine(readBuildInfo()));
});
