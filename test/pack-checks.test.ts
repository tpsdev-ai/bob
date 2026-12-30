// The published graph and what the tarball may carry. Each rule is a named
// function so it can be tested against a small fixture instead of a full
// install.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundleProblems,
  lockVersionProblems,
  requireLockVersions,
  tarballProblems,
} from "../scripts/pack-checks.mjs";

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

test("locked versions pass at the top level and one level below", () => {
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

test("a scoped package at the lock's version passes, at the top level and under bob", () => {
  withTree((root) => {
    packageAt(root, "node_modules/@tpsdev-ai/bob", "@tpsdev-ai/bob", "9.9.9");
    packageAt(root, "node_modules/@scope-a/lib", "@scope-a/lib", "1.0.0");
    packageAt(
      root,
      "node_modules/@tpsdev-ai/bob/node_modules/@scope-a/lib",
      "@scope-a/lib",
      "1.0.0",
    );
    const lock = writeLock(root, [["@scope-a/lib", "1.0.0"]]);
    expect(lockVersionProblems({ root, lock })).toEqual({ compared: 2, problems: [] });
  });
});

test("a scoped package at another version fails, at the top level and under bob", () => {
  withTree((root) => {
    packageAt(root, "node_modules/@tpsdev-ai/bob", "@tpsdev-ai/bob", "9.9.9");
    packageAt(root, "node_modules/@scope-a/lib", "@scope-a/lib", "1.1.0");
    packageAt(
      root,
      "node_modules/@tpsdev-ai/bob/node_modules/@scope-a/lib",
      "@scope-a/lib",
      "1.1.0",
    );
    const lock = writeLock(root, [["@scope-a/lib", "1.0.0"]]);
    const { problems } = lockVersionProblems({ root, lock });
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toContain(
      "node_modules/@tpsdev-ai/bob/node_modules/@scope-a/lib: @scope-a/lib@1.1.0",
    );
    expect(problems).toContain(
      "node_modules/@scope-a/lib: @scope-a/lib@1.1.0 is not in bun.lock (bun.lock has @scope-a/lib@1.0.0)",
    );
  });
});

test("a scope package the lock does not know fails", () => {
  withTree((root) => {
    packageAt(root, "node_modules/@tpsdev-ai/other", "@tpsdev-ai/other", "1.0.0");
    const lock = writeLock(root, [["ws", "8.23.1"]]);
    const { problems } = lockVersionProblems({ root, lock });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("node_modules/@tpsdev-ai/other");
    expect(problems[0]).toContain("@tpsdev-ai/other@1.0.0 is not in bun.lock");
  });
});

test("a nested bob and another scope's bob are compared", () => {
  withTree((root) => {
    packageAt(root, "node_modules/@tpsdev-ai/bob", "@tpsdev-ai/bob", "9.9.9");
    packageAt(root, "node_modules/a", "a", "1.0.0");
    packageAt(root, "node_modules/a/node_modules/@tpsdev-ai/bob", "@tpsdev-ai/bob", "0.0.1");
    packageAt(root, "node_modules/@other/bob", "@other/bob", "0.0.1");
    const { problems } = lockVersionProblems({ root, lock: writeLock(root, [["a", "1.0.0"]]) });
    expect(problems.map((problem) => problem.split(":")[0]).sort()).toEqual([
      "node_modules/@other/bob",
      "node_modules/a/node_modules/@tpsdev-ai/bob",
    ]);
  });
});

test("a scope's own package.json does not hide a child's version mismatch", () => {
  withTree((root) => {
    packageAt(root, "node_modules/@scope-a", "@scope-a", "1.0.0");
    packageAt(root, "node_modules/@scope-a/lib", "@scope-a/lib", "1.1.0");
    const lock = writeLock(root, [["@scope-a/lib", "1.0.0"]]);
    const { problems } = lockVersionProblems({ root, lock });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("node_modules/@scope-a/lib: @scope-a/lib@1.1.0");
  });
});

test("a package whose package.json begins with a byte order mark is still compared", () => {
  withTree((root) => {
    packageAt(root, "node_modules/ws", "ws", "8.23.1");
    const dir = join(root, "node_modules", "bom");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      `\uFEFF${JSON.stringify({ name: "bom", version: "2.0.0" })}\n`,
    );
    const lock = writeLock(root, [["ws", "8.23.1"]]);
    const { problems } = lockVersionProblems({ root, lock });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("node_modules/bom");
    expect(problems[0]).toContain("bom@2.0.0 is not in bun.lock");
  });
});

test("a package.json that is not JSON is a problem that names its path", () => {
  withTree((root) => {
    packageAt(root, "node_modules/ws", "ws", "8.23.1");
    const dir = join(root, "node_modules", "bad");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), "{ not json\n");
    const lock = writeLock(root, [["ws", "8.23.1"]]);
    const { problems } = lockVersionProblems({ root, lock });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("node_modules/bad/package.json");
  });
});

test("a package.json that cannot be read is a problem that names its path", () => {
  withTree((root) => {
    packageAt(root, "node_modules/ws", "ws", "8.23.1");
    mkdirSync(join(root, "node_modules", "unreadable", "package.json"), { recursive: true });
    const lock = writeLock(root, [["ws", "8.23.1"]]);
    const { problems } = lockVersionProblems({ root, lock });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("node_modules/unreadable/package.json");
  });
});

test("a file, a link, a folder without a package.json and one without a name or a version are passed over", () => {
  withTree((root) => {
    packageAt(root, "node_modules/ws", "ws", "8.23.1");
    packageAt(root, "elsewhere", "linked", "9.9.9");
    const modules = join(root, "node_modules");
    writeFileSync(join(modules, ".package-lock.json"), "{}");
    symlinkSync(join(root, "elsewhere"), join(modules, "linked"));
    for (const [dir, manifest] of [
      ["none", undefined],
      ["no-name", { version: "1.0.0" }],
      ["no-version", { name: "no-version" }],
    ] as const) {
      mkdirSync(join(modules, dir));
      if (manifest) writeFileSync(join(modules, dir, "package.json"), JSON.stringify(manifest));
    }
    const lock = writeLock(root, [["ws", "8.23.1"]]);
    expect(lockVersionProblems({ root, lock })).toEqual({ compared: 1, problems: [] });
  });
});

test("a file in place of a nested node_modules directory reports its path", () => {
  withTree((root) => {
    packageAt(root, "node_modules/ws", "ws", "8.23.1");
    // A file where a folder is expected: reading it as a folder fails for every user.
    writeFileSync(join(root, "node_modules", "ws", "node_modules"), "");
    const lock = writeLock(root, [["ws", "8.23.1"]]);
    const { compared, problems } = lockVersionProblems({ root, lock });
    expect(compared).toBe(1);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("node_modules/ws/node_modules");
  });
});

test("requireLockVersions refuses a mismatch and returns the count on a clean tree", () => {
  withTree((root) => {
    packageAt(root, "node_modules/a", "a", "1.0.0");
    packageAt(root, "node_modules/cross-spawn", "cross-spawn", "7.0.6");
    const lock = writeLock(root, [
      ["a", "1.0.0"],
      ["cross-spawn", "7.1.1"],
    ]);
    expect(() => requireLockVersions({ root, lock })).toThrow("cross-spawn@7.0.6");
  });
  withTree((root) => {
    packageAt(root, "node_modules/a", "a", "1.0.0");
    packageAt(root, "node_modules/cross-spawn", "cross-spawn", "7.1.1");
    const lock = writeLock(root, [
      ["a", "1.0.0"],
      ["cross-spawn", "7.1.1"],
    ]);
    expect(requireLockVersions({ root, lock })).toBe(2);
  });
});

test("a doubled trailing slash and a bare package fail, one trailing slash passes", () => {
  expect(tarballProblems(["package//"])).toHaveLength(1);
  expect(tarballProblems(["package/dir//"])).toHaveLength(1);
  expect(tarballProblems(["package"])).toHaveLength(1);
  expect(tarballProblems(["package/"])).toEqual([]);
  expect(tarballProblems(["package/dist/"])).toEqual([]);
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

test("the entries / and ./ fail and an empty listing line is ignored", () => {
  expect(tarballProblems(["", "/", "./"])).toEqual([
    "/ is outside package/",
    "./ is outside package/",
  ]);
});

test("package/, package/package.json and package/dist/cli.js pass the listing check", () => {
  expect(tarballProblems(["package/", "package/package.json", "package/dist/cli.js"])).toEqual([]);
});

test("a directory member with a trailing slash passes", () => {
  expect(tarballProblems(["package/dist/"])).toEqual([]);
});

test("a path segment of .. fails", () => {
  const problems = tarballProblems(["package/../outside"]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("package/../outside");
});

test("an empty path segment fails", () => {
  const problems = tarballProblems(["package//outside"]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("package//outside");
});

test("a .npmrc above the last segment fails", () => {
  const problems = tarballProblems(["package/.npmrc/token"]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("package/.npmrc/token");
  expect(problems[0]).toContain(".npmrc");
});

test("a .env name in a directory segment fails", () => {
  const problems = tarballProblems(["package/.env.local/token"]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("package/.env.local/token");
});

test("matching dependency names and both direct manifests pass the bundle check", () => {
  expect(
    bundleProblems({
      manifest: { dependencies: { a: "^1.0.0", b: "^2.0.0" }, bundleDependencies: ["a", "b"] },
      listing: [
        "package/package.json",
        "package/node_modules/a/package.json",
        "package/node_modules/b/package.json",
      ],
    }),
  ).toEqual([]);
});

test("a dependency missing from bundleDependencies fails", () => {
  const problems = bundleProblems({
    manifest: { dependencies: { a: "^1.0.0", b: "^2.0.0" }, bundleDependencies: ["a"] },
    listing: ["package/node_modules/a/package.json", "package/node_modules/b/package.json"],
  });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("b is a dependency but not in bundleDependencies");
});

test("a bundled name that is no dependency fails", () => {
  const problems = bundleProblems({
    manifest: { dependencies: { a: "^1.0.0" }, bundleDependencies: ["a", "c"] },
    listing: ["package/node_modules/a/package.json"],
  });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("c is in bundleDependencies but not a dependency");
});

test("an empty bundleDependencies fails", () => {
  const problems = bundleProblems({ manifest: { dependencies: {} }, listing: [] });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("bundleDependencies names no package");
});

test("a missing direct dependency manifest fails the bundle check", () => {
  const problems = bundleProblems({
    manifest: { dependencies: { a: "^1.0.0", b: "^2.0.0" }, bundleDependencies: ["a", "b"] },
    listing: ["package/node_modules/a/package.json"],
  });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("the tarball has no package/node_modules/b/package.json");
});
