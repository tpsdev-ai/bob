// The build stamp (scripts/write-build-info.mjs): which commit it names, and
// which untracked files its dirty flag sees (#561).
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gitEnvironment } from "../../src/shell/git-environment.js";

const SCRIPT = fileURLToPath(new URL("../../scripts/write-build-info.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "bob-build-stamp-")));
  dirs.push(d);
  return d;
};
function run(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = gitEnvironment(),
): string {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return r.stdout.trim();
}
// A package root: package.json + the writer + the compiled helpers it imports.
function packageAt(dir: string) {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "dist", "shell"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3", type: "module" }));
  writeFileSync(join(dir, "src", "index.ts"), "export const x = 1;\n");
  copyFileSync(SCRIPT, join(dir, "scripts", "write-build-info.mjs"));
  for (const f of ["build-info-path.js", "git-environment.js"])
    copyFileSync(join(ROOT, "dist", "shell", f), join(dir, "dist", "shell", f));
}
function commitAll(dir: string) {
  run("git", ["add", "."], dir);
  run(
    "git",
    ["-c", "user.email=t@example.invalid", "-c", "user.name=T", "commit", "-q", "-m", "c"],
    dir,
  );
}
const stamp = (dir: string) =>
  JSON.parse(readFileSync(join(dir, "dist", "build-info.json"), "utf8"));
const writeStamp = (dir: string, env: NodeJS.ProcessEnv = gitEnvironment()) =>
  run(process.execPath, [join(dir, "scripts", "write-build-info.mjs")], dir, env);

describe("the stamp names the package's own repository", () => {
  it("does not stamp an enclosing repository's HEAD for a package root that is not a git top level", () => {
    const outer = scratch();
    writeFileSync(join(outer, ".gitignore"), "dist/\n");
    writeFileSync(join(outer, "unrelated.txt"), "some other project\n");
    run("git", ["init", "-q"], outer);
    const pkg = join(outer, "vendor", "bob");
    packageAt(pkg);
    commitAll(outer);
    expect(run("git", ["rev-parse", "--show-toplevel"], pkg)).toBe(outer); // the package root is NOT a top level
    writeStamp(pkg);
    const s = stamp(pkg);
    expect(s).toEqual({ version: "1.2.3", commit: "unknown" });
  });

  it("control: a package root that IS the git top level stamps its own HEAD", () => {
    const dir = scratch();
    packageAt(dir);
    writeFileSync(join(dir, ".gitignore"), "dist/\n");
    run("git", ["init", "-q"], dir);
    commitAll(dir);
    writeStamp(dir);
    expect(stamp(dir)).toEqual({
      version: "1.2.3",
      commit: run("git", ["rev-parse", "HEAD"], dir),
      dirty: false,
    });
  });

  it("an inherited GIT_DIR naming another repository does not change the stamped commit", () => {
    const other = scratch();
    writeFileSync(join(other, "other.txt"), "another repository\n");
    run("git", ["init", "-q"], other);
    commitAll(other);
    const dir = scratch();
    packageAt(dir);
    writeFileSync(join(dir, ".gitignore"), "dist/\n");
    run("git", ["init", "-q"], dir);
    commitAll(dir);
    writeStamp(dir, { ...gitEnvironment(), GIT_DIR: join(other, ".git") });
    expect(stamp(dir).commit).toBe(run("git", ["rev-parse", "HEAD"], dir));
  });
});

describe("the dirty flag sees untracked files", () => {
  const repo = () => {
    const dir = scratch();
    packageAt(dir);
    writeFileSync(join(dir, ".gitignore"), "dist/\n");
    run("git", ["init", "-q"], dir);
    commitAll(dir);
    // An untracked source file: tsc (include src/**/*.ts) compiles it into dist, and dist ships.
    writeFileSync(join(dir, "src", "uncommitted.ts"), "export const injected = true;\n");
    return dir;
  };

  it("control: an untracked source file marks the build dirty", () => {
    const dir = repo();
    writeStamp(dir);
    expect(stamp(dir).dirty).toBe(true);
  });

  it("inherited global git config (status.showUntrackedFiles=no) does not hide the untracked source file", () => {
    const dir = repo();
    const cfgDir = scratch();
    const globalCfg = join(cfgDir, "gitconfig");
    writeFileSync(globalCfg, "[status]\n\tshowUntrackedFiles = no\n");
    // The builder's environment: an ordinary user-level git config, inherited by the writer.
    writeStamp(dir, { ...gitEnvironment(), GIT_CONFIG_GLOBAL: globalCfg });
    const s = stamp(dir);
    expect(s.dirty).toBe(true);
  });

  it("repository-local status.showUntrackedFiles=no does not hide the untracked source file", () => {
    const dir = repo();
    run("git", ["config", "status.showUntrackedFiles", "no"], dir);
    writeStamp(dir);
    const s = stamp(dir);
    expect(s.dirty).toBe(true);
  });
});

describe("the dirty flag ignores user-level excludes files", () => {
  it("inherited core.excludesFile does not hide the untracked source file", () => {
    const dir = scratch();
    packageAt(dir);
    writeFileSync(join(dir, ".gitignore"), "dist/\n");
    run("git", ["init", "-q"], dir);
    commitAll(dir);
    writeFileSync(join(dir, "src", "uncommitted.ts"), "export const injected = true;\n");
    const cfgDir = scratch();
    writeFileSync(join(cfgDir, "ignore"), "src/uncommitted.ts\n");
    writeFileSync(
      join(cfgDir, "gitconfig"),
      `[core]\n\texcludesFile = ${join(cfgDir, "ignore")}\n`,
    );
    writeStamp(dir, { ...gitEnvironment(), GIT_CONFIG_GLOBAL: join(cfgDir, "gitconfig") });
    const s = stamp(dir);
    expect(s.dirty).toBe(true);
  });

  it("the default user ignore file under HOME does not hide the untracked source file", () => {
    const dir = scratch();
    packageAt(dir);
    writeFileSync(join(dir, ".gitignore"), "dist/\n");
    run("git", ["init", "-q"], dir);
    commitAll(dir);
    writeFileSync(join(dir, "src", "uncommitted.ts"), "export const injected = true;\n");
    const home = scratch();
    mkdirSync(join(home, ".config", "git"), { recursive: true });
    writeFileSync(join(home, ".config", "git", "ignore"), "src/uncommitted.ts\n");
    writeStamp(dir, { ...gitEnvironment(), HOME: home });
    expect(stamp(dir).dirty).toBe(true);
  });
});
