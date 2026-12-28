// The published graph and what the tarball may carry. Each rule is a named
// function so it can be tested against a small fixture instead of a full
// install.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockVersionProblems, tarballProblems } from "../scripts/pack-checks.mjs";

function packageAt(root: string, path: string, name: string, version: string) {
  const dir = join(root, ...path.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name, version }, null, 2)}\n`);
}

function writeLock(root: string, packages: Array<[string, string]>) {
  const lock = {
    lockfileVersion: 1,
    configVersion: 1,
    workspaces: { "": { name: "fixture-lock" } },
    packages: Object.fromEntries(
      packages.map(([name, version]) => [
        `${name}@${version}`,
        [`${name}@${version}`, "", {}, "sha512-unused"],
      ]),
    ),
  };
  const path = join(root, "bun.lock");
  writeFileSync(path, `${JSON.stringify(lock, null, 2)}\n`);
  return path;
}

function withTree(fn: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "bob-pack-check-"));
  mkdirSync(join(root, "node_modules"), { recursive: true });
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the lock's versions pass at every depth", () => {
  withTree((root) => {
    packageAt(root, "node_modules/a", "a", "1.0.0");
    packageAt(root, "node_modules/a/node_modules/cross-spawn", "cross-spawn", "7.1.1");
    packageAt(root, "node_modules/ws", "ws", "8.23.1");
    const lock = writeLock(root, [
      ["a", "1.0.0"],
      ["cross-spawn", "7.1.1"],
      ["ws", "8.23.1"],
    ]);
    expect(lockVersionProblems({ root, lock })).toEqual({ compared: 3, problems: [] });
  });
});

test("a nested package at another version fails with its path and the lock's versions", () => {
  withTree((root) => {
    packageAt(root, "node_modules/a", "a", "1.0.0");
    packageAt(root, "node_modules/a/node_modules/cross-spawn", "cross-spawn", "7.0.6");
    const lock = writeLock(root, [
      ["a", "1.0.0"],
      ["cross-spawn", "7.1.1"],
      ["cross-spawn", "7.0.5"],
    ]);
    const { problems } = lockVersionProblems({ root, lock });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("node_modules/a/node_modules/cross-spawn");
    expect(problems[0]).toContain("cross-spawn@7.0.6");
    expect(problems[0]).toContain("cross-spawn@7.0.5, cross-spawn@7.1.1");
  });
});

test("a package the lock does not know fails", () => {
  withTree((root) => {
    packageAt(root, "node_modules/ws", "ws", "8.23.1");
    const lock = writeLock(root, [["a", "1.0.0"]]);
    const { problems } = lockVersionProblems({ root, lock });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("node_modules/ws");
    expect(problems[0]).toContain("ws@8.23.1 is not in bun.lock");
    expect(problems[0]).toContain("bun.lock has none");
  });
});

test("bob itself is skipped, its bundled packages are checked", () => {
  withTree((root) => {
    packageAt(root, "node_modules/@tpsdev-ai/bob", "@tpsdev-ai/bob", "9.9.9");
    packageAt(root, "node_modules/@tpsdev-ai/bob/node_modules/ws", "ws", "8.23.1");
    const lock = writeLock(root, [["ws", "8.23.1"]]);
    expect(lockVersionProblems({ root, lock })).toEqual({ compared: 1, problems: [] });
  });
});

test("an empty tree fails", () => {
  withTree((root) => {
    const lock = writeLock(root, [["a", "1.0.0"]]);
    const { compared, problems } = lockVersionProblems({ root, lock });
    expect(compared).toBe(0);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("found no package under node_modules");
  });
});

test("a tarball entry named .npmrc fails", () => {
  const problems = tarballProblems(["package/package.json", "package/.npmrc"]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(".npmrc");
});

test("a tarball entry named .env* fails", () => {
  const problems = tarballProblems(["package/dist/.env.local"]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(".env.local");
});

test("a tarball entry outside package/ fails", () => {
  const problems = tarballProblems(["package/package.json", "secrets/token"]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("secrets/token");
});

test("a tarball with only package/ members passes", () => {
  expect(tarballProblems(["package/", "package/package.json", "package/dist/cli.js"])).toEqual([]);
});
