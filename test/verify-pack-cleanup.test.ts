import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const VERIFY_PACK = join(REPO, "scripts", "verify-pack.mjs");

/** Run verify-pack with a scratch TMPDIR and check for leftover bob-prefixed entries. */
function verifyPack(root: string, args: string[]) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)),
  );
  const result = spawnSync("node", [VERIFY_PACK, ...args], {
    cwd: REPO,
    env: { ...env, TMPDIR: root },
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(readdirSync(root).filter((name) => name.startsWith("bob-"))).toEqual([]);
  return result;
}

test.each([
  [["--tarball"], "--tarball"],
  [["--tarball", ""], "--tarball needs one path"],
  [["--tarball="], "--tarball needs one path"],
  [["--tarball", "--keep"], "--tarball"],
  [["--tarball", "a.tgz", "--tarball"], "--tarball"],
  [["--tarball", "a.tgz", "--tarball", "b.tgz"], "--tarball needs one path"],
  [["--tarball", "a.tgz", "b.tgz"], "b.tgz"],
  [["--tarbal", "a.tgz"], "--tarbal"],
])("invalid tarball arguments exit 1 with a diagnostic and empty stdout — %j", (args, message) => {
  const root = mkdtempSync(join(tmpdir(), "pack-options-"));
  try {
    const result = verifyPack(root, args);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toStartWith("verify-pack: ");
    expect(result.stderr).toContain(message);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([["--tarball", "missing.tgz"], ["--tarball=missing.tgz"]])(
  "a missing tarball is refused without reporting a successful tarball check — %s",
  (...args) => {
    const root = mkdtempSync(join(tmpdir(), "pack-missing-"));
    try {
      const result = verifyPack(root, args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("--tarball missing.tgz does not exist");
      expect(result.stdout).not.toContain("ok    tarball");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("--tarball reports both the missing bundle declaration and package/.env without printing the install heading", () => {
  const root = mkdtempSync(join(tmpdir(), "pack-given-"));
  try {
    const files = {
      "package.json": { name: "given", version: "1.0.0", dependencies: { lib: "1.0.0" } },
      "dist/build-info.json": { version: "1.0.0" },
      ".env": {},
    };
    mkdirSync(join(root, "package", "dist"), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(root, "package", name), JSON.stringify(content));
    }
    const tarball = join(root, "given.tgz");
    expect(spawnSync("tar", ["czf", tarball, "-C", root, "package"]).status).toBe(0);
    const result = verifyPack(root, ["--tarball", tarball]);
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(1);
    expect(output).toContain("ok    tarball — given.tgz");
    expect(output).toContain("lib is a dependency but not in bundleDependencies");
    expect(output).toContain("package/.env is an environment file");
    expect(output).not.toContain("install (clean dir");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([false, true])("an npm pack failure cleans scratch unless --keep is set: %s", (keep) => {
  const root = mkdtempSync(join(tmpdir(), "bob-pack-failure-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "npm"), '#!/bin/sh\necho "pack failed" >&2\nexit 1\n', { mode: 0o755 });
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)),
    );
    const result = spawnSync("node", [VERIFY_PACK, ...(keep ? ["--keep"] : [])], {
      cwd: REPO,
      env: { ...env, TMPDIR: root, PATH: `${bin}:${process.env.PATH ?? ""}` },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("pack failed");
    expect(readdirSync(root).filter((name) => name.startsWith("bob-verify-pack-"))).toHaveLength(
      keep ? 1 : 0,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
