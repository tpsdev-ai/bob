// bob#534: The fixtures use temporary directories, some initialized as Git
// repositories. The integration case builds the checkout.

import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendBuildIdentity,
  buildIdentityLine,
  readBuildInfo,
} from "../../src/shell/build-info.js";
import { gitEnvironment } from "../../src/shell/git-environment.js";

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
  const result = spawnSync(command, args, { cwd, env: gitEnvironment(), encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function versionOutput(bin: string, cwd: string): string {
  const result = spawnSync(bin, ["--version"], { cwd, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function writeScript(dir: string): void {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync(SCRIPT, join(dir, "scripts", "write-build-info.mjs"));
  mkdirSync(join(dir, "dist", "shell"), { recursive: true });
  for (const f of ["build-info-path.js", "git-environment.js"])
    copyFileSync(join(ROOT, "dist", "shell", f), join(dir, "dist", "shell", f));
}

function gitRepo(): string {
  const dir = scratch();
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3", type: "module" }));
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

  it("stamps dirty true after modifying a tracked file", () => {
    const dir = gitRepo();
    const sha = run("git", ["rev-parse", "HEAD"], dir);
    writeFileSync(join(dir, "tracked.txt"), "changed\n");
    run(process.execPath, [join(dir, "scripts", "write-build-info.mjs")], dir);
    expect(stamp(dir)).toEqual({ version: "1.2.3", commit: sha, dirty: true });
  });

  it("stamps the package root despite inherited Git repository settings", () => {
    const dir = gitRepo();
    const other = gitRepo();
    writeFileSync(join(other, "tracked.txt"), "other repository\n");
    run("git", ["add", "."], other);
    run("git", ["commit", "-q", "-m", "other"], other);
    const sha = run("git", ["rev-parse", "HEAD"], dir);
    expect(run("git", ["rev-parse", "HEAD"], other)).not.toBe(sha);
    writeFileSync(join(other, "tracked.txt"), "dirty override\n");
    const result = spawnSync(process.execPath, [join(dir, "scripts", "write-build-info.mjs")], {
      cwd: other,
      env: {
        ...gitEnvironment(),
        GIT_DIR: join(other, ".git"),
        GIT_WORK_TREE: other,
        GIT_INDEX_FILE: join(other, ".git", "index"),
      },
    });
    expect(result.status, result.stderr?.toString()).toBe(0);
    expect(stamp(dir)).toEqual({ version: "1.2.3", commit: sha, dirty: false });
  });

  it("stamps an unknown commit when status fails after HEAD resolves", () => {
    const dir = gitRepo();
    writeFileSync(join(dir, ".git", "index"), "corrupt index");
    expect(
      spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, env: gitEnvironment() }).status,
    ).toBe(0);
    expect(
      spawnSync("git", ["status", "--porcelain"], { cwd: dir, env: gitEnvironment() }).status,
    ).not.toBe(0);
    run(process.execPath, [join(dir, "scripts", "write-build-info.mjs")], dir);
    expect(stamp(dir)).toEqual({ version: "1.2.3", commit: "unknown" });
  });

  it("stamps an unknown commit when HEAD does not resolve before the first commit", () => {
    const dir = scratch();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3", type: "module" }));
    writeFileSync(join(dir, ".gitignore"), "dist/\n");
    writeScript(dir);
    run("git", ["init", "-q"], dir);
    const head = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      env: gitEnvironment(),
      encoding: "utf8",
    });
    expect(head.status).not.toBe(0);
    expect(head.stdout.trim()).not.toBe("");
    run("git", ["status", "--porcelain"], dir);
    run(process.execPath, [join(dir, "scripts", "write-build-info.mjs")], dir);
    expect(stamp(dir)).toEqual({ version: "1.2.3", commit: "unknown" });
  });

  it("stamps an unknown commit outside a git work tree", () => {
    const dir = scratch();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3", type: "module" }));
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
      JSON.stringify({
        version: "2.0.0",
        commit: "abcdef1234567890abcdef1234567890abcdef12",
        dirty: true,
      }),
    );
    expect(readBuildInfo(join(dir, "build-info.json"), join(dir, "package.json"))).toEqual({
      version: "2.0.0",
      commit: "abcdef1234567890abcdef1234567890abcdef12",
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

for (const value of [
  {},
  null,
  [],
  { version: "1.0", commit: "" },
  { version: "1.0", commit: "not-a-sha" },
  { version: "1.0", commit: "abc", dirty: "yes" },
  { version: "1.0", commit: "A".repeat(40) },
  { version: "1.0", commit: "a".repeat(39) },
  { version: "1.0", commit: `${"a".repeat(40)}\n` },
  { version: "1.0", commit: "unknown\nextra" },
  { version: "1.0\nextra", commit: "unknown" },
  { version: "1.0\rextra", commit: "unknown" },
  { version: "1.0\u2028extra", commit: "unknown" },
  { version: "1.0\u2029extra", commit: "unknown" },
  { version: "", commit: "unknown" },
  { version: 1, commit: "unknown" },
  { version: "1.0", commit: "unknown", dirty: "yes" },
]) {
  it(`falls back for malformed stamp values: ${JSON.stringify(value)}`, () => {
    const dir = scratch();
    writeFileSync(join(dir, "package.json"), '{"version":"9.9.9"}');
    writeFileSync(join(dir, "build-info.json"), JSON.stringify(value));
    const info = readBuildInfo(join(dir, "build-info.json"), join(dir, "package.json"));
    expect(info).toEqual({ version: "9.9.9", commit: "unknown" });
    expect(buildIdentityLine(info)).toBe("Running bob 9.9.9, commit unknown");
  });
}

for (const commit of ["unknown", "a".repeat(40), "b".repeat(64)]) {
  it(`reads a stamp with commit ${commit}`, () => {
    const dir = scratch();
    const info = { version: "2.0.0", commit };
    writeFileSync(join(dir, "build-info.json"), JSON.stringify(info));
    expect(readBuildInfo(join(dir, "build-info.json"))).toEqual(info);
  });
}

const COMMIT = "abcdef1234567890abcdef1234567890abcdef12";
for (const [info, line] of [
  [{ version: "1.2.3", commit: COMMIT, dirty: false }, "Running bob 1.2.3, commit abcdef123456"],
  [{ version: "1.2.3", commit: COMMIT }, "Running bob 1.2.3, commit abcdef123456"],
  [
    { version: "1.2.3", commit: COMMIT, dirty: true },
    "Running bob 1.2.3, commit abcdef123456, with uncommitted changes",
  ],
  [{ version: "1.2.3", commit: "unknown" }, "Running bob 1.2.3, commit unknown"],
  [{ version: "1.2.3", commit: "unknown", dirty: true }, "Running bob 1.2.3, commit unknown"],
] as const) {
  it(`formats prompt and CLI output for ${JSON.stringify(info)}`, () => {
    expect(buildIdentityLine(info)).toBe(line);
    expect(appendBuildIdentity("", info)).toBe(line);
    const dir = scratch();
    cpSync(join(ROOT, "dist"), join(dir, "dist"), { recursive: true });
    mkdirSync(join(dir, "bin"));
    copyFileSync(BIN, join(dir, "bin", "bob"));
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
    writeFileSync(join(dir, "package.json"), '{"type":"module","version":"1.2.3"}');
    writeFileSync(join(dir, "dist", "build-info.json"), JSON.stringify(info));
    expect(versionOutput(join(dir, "bin", "bob"), dir)).toBe(`${line}\n`);
  });
}

it("the copied CLI reads its package from an unrelated working directory", () => {
  const dir = scratch();
  const unrelated = scratch();
  cpSync(join(ROOT, "dist"), join(dir, "dist"), { recursive: true });
  mkdirSync(join(dir, "bin"));
  copyFileSync(BIN, join(dir, "bin", "bob"));
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), '{"type":"module","version":"1.2.3"}');
  writeFileSync(
    join(dir, "dist", "build-info.json"),
    JSON.stringify({ version: "2.3.4", commit: COMMIT }),
  );
  mkdirSync(join(unrelated, "dist"));
  writeFileSync(join(unrelated, "package.json"), '{"version":"8.8.8"}');
  writeFileSync(
    join(unrelated, "dist", "build-info.json"),
    JSON.stringify({ version: "9.9.9", commit: "b".repeat(40) }),
  );
  expect(versionOutput(join(dir, "bin", "bob"), unrelated)).toBe(
    "Running bob 2.3.4, commit abcdef123456\n",
  );
  rmSync(join(dir, "dist", "build-info.json"));
  expect(versionOutput(join(dir, "bin", "bob"), unrelated)).toBe(
    "Running bob 1.2.3, commit unknown\n",
  );
});

it("separates the identity from a soul without a trailing newline", () => {
  expect(appendBuildIdentity("You are Testbot.", { version: "1.2.3", commit: COMMIT })).toBe(
    "You are Testbot.\nRunning bob 1.2.3, commit abcdef123456",
  );
});

it("preserves a soul's trailing newline before the identity", () => {
  expect(appendBuildIdentity("You are Testbot.\n", { version: "1.2.3", commit: "unknown" })).toBe(
    "You are Testbot.\nRunning bob 1.2.3, commit unknown",
  );
});

it("the package build script runs the writer after tsc", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  expect(manifest.scripts.build).toBe("tsc -p . && node scripts/write-build-info.mjs");
});

it("the checkout build stamps Git identity and --version prints it", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const commit = run("git", ["rev-parse", "HEAD"], ROOT);
  const dirty = run("git", ["status", "--porcelain"], ROOT) !== "";
  const expected = `Running bob ${manifest.version}, commit ${commit.slice(0, 12)}${dirty ? ", with uncommitted changes" : ""}`;
  rmSync(join(ROOT, "dist", "build-info.json"), { force: true });
  run("bun", ["run", "build"], ROOT);
  expect(JSON.parse(readFileSync(join(ROOT, "dist", "build-info.json"), "utf8"))).toEqual({
    version: manifest.version,
    commit,
    dirty,
  });
  expect(versionOutput(BIN, ROOT)).toBe(`${expected}\n`);
}, 60_000);
