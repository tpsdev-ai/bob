import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorkRoot } from "../../src/shell/bob-yaml.js";
import { runDoctor } from "../../src/shell/doctor.js";
import * as editEvidence from "../../src/shell/edit-evidence.js";
import {
  captureRepositoryState,
  captureWorkRootSnapshot,
  checkWorkRootEditEvidence,
  isWorkRootEditVerified,
  replacedCommitFromReflog,
  repositoryWithinWorkRoot,
  resolveWorkRoot,
  WORK_ROOT_MAX_CHILD_DIRECTORIES,
  type WorkRootCaptureOptions,
  type WorkRootLaunchSnapshot,
} from "../../src/shell/edit-evidence.js";
import { type RunSession, resolveRunConfig, runAgent } from "../../src/shell/run.js";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: gitEnv,
    encoding: "utf8",
    stdio: "pipe",
    timeout: 5_000,
  }).trim();
}

function commit(cwd: string): string {
  git(cwd, "add", ".");
  git(cwd, "commit", "--quiet", "-m", "fixture");
  return git(cwd, "rev-parse", "HEAD");
}

function init(cwd: string): string {
  mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "--quiet");
  writeFileSync(join(cwd, "tracked"), "original\n");
  git(cwd, "add", ".");
  const tree = git(cwd, "write-tree");
  const head = git(cwd, "commit-tree", tree, "-m", "seed");
  git(cwd, "reset", "--hard", head);
  return head;
}

function seedSuccessor(cwd: string): string {
  git(cwd, "add", ".");
  const head = git(
    cwd,
    "commit-tree",
    git(cwd, "write-tree"),
    "-p",
    git(cwd, "rev-parse", "HEAD"),
    "-m",
    "seed",
  );
  git(cwd, "reset", "--hard", head);
  return head;
}

type Sha256InitProbe = { supported: true } | { supported: false; reason: string };

let sha256InitProbe: Sha256InitProbe | undefined;

function probeSha256Init(): Sha256InitProbe {
  if (sha256InitProbe !== undefined) return sha256InitProbe;
  const home = mkdtempSync(join(tmpdir(), "bob-sha256-probe-"));
  try {
    const result = childProcess.spawnSync(
      "git",
      ["init", "--quiet", "--object-format=sha256", join(home, "repo")],
      { env: { ...gitEnv, HOME: home }, encoding: "utf8", stdio: "pipe", timeout: 5_000 },
    );
    const detail = result.error?.message ?? result.stderr.trim() ?? "";
    sha256InitProbe =
      result.status === 0 && result.error === undefined
        ? { supported: true }
        : {
            supported: false,
            reason: detail.length > 0 ? detail : `git exited ${String(result.status)}`,
          };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return sha256InitProbe;
}

function sha256InitForRealRepository(): Sha256InitProbe {
  const probe = probeSha256Init();
  if (!probe.supported && process.env.CI) {
    throw new Error(`git init --object-format=sha256 failed in CI (${probe.reason})`);
  }
  return probe;
}

function gitInHome(home: string, cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...gitEnv, HOME: home },
    encoding: "utf8",
    stdio: "pipe",
    timeout: 5_000,
  }).trim();
}

function snapshotRoot(root: string, options?: WorkRootCaptureOptions): WorkRootLaunchSnapshot {
  const snapshot = captureWorkRootSnapshot(root, options);
  if (!snapshot) throw new Error("fixture root could not be captured");
  return snapshot;
}

// A case-only alias names the same directory on a case-insensitive volume.
function volumeIsCaseInsensitive(): boolean {
  const base = mkdtempSync(join(tmpdir(), "bob-case-probe-"));
  try {
    mkdirSync(join(base, "CaseProbe"));
    return existsSync(join(base, "caseprobe"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

const caseInsensitiveVolume = volumeIsCaseInsensitive();

type Call = {
  toolName: string;
  action?: () => void;
};

type SessionHooks = {
  onToolEnd?: (phase: "before" | "after") => void;
};

function session(calls: Call[], hooks: SessionHooks = {}): RunSession {
  const listeners = new Set<(event: never) => void>();
  const emit = (event: unknown) => {
    for (const listener of listeners) listener(event as never);
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt() {
      for (const [i, call] of calls.entries()) {
        const toolCallId = `call-${i}`;
        emit({
          type: "tool_execution_start",
          toolName: call.toolName,
          toolCallId,
          args: { i },
        });
        call.action?.();
        hooks.onToolEnd?.("before");
        emit({
          type: "tool_execution_end",
          toolName: call.toolName,
          toolCallId,
          isError: false,
          result: { content: [{ type: "text", text: "DONE: finished." }] },
        });
        hooks.onToolEnd?.("after");
      }
      emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "DONE: finished." }],
          stopReason: "stop",
        },
      });
    },
    async steer() {},
    async abort() {},
    dispose() {},
  };
}

describe("completion gate under a declared work root", () => {
  let agentsRoot: string;
  let cwd: string;
  let workRoot: string;

  const writeConfig = (workRootLine: string) => {
    writeFileSync(
      join(agentsRoot, "builder", "bob.yaml"),
      [
        "agent:",
        "  id: builder",
        "  name: builder",
        "  role: builder-local",
        "provider:",
        "  name: anthropic",
        "  model: claude-sonnet-4-6",
        workRootLine,
        "tools:",
        "  allow:",
        "    - run",
        "",
      ]
        .filter((line) => line !== "")
        .join("\n"),
    );
  };

  beforeEach(() => {
    agentsRoot = mkdtempSync(join(tmpdir(), "bob-work-root-"));
    cwd = join(agentsRoot, "builder", "work");
    workRoot = join(agentsRoot, "tasks");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(agentsRoot, "builder", ".pi-agent"));
    mkdirSync(workRoot);
    writeFileSync(join(agentsRoot, "builder", "soul.md"), "Build the task.");
    writeConfig(`work_root: ${workRoot}`);
  });

  afterEach(() => rmSync(agentsRoot, { recursive: true, force: true }));

  const run = (calls: Call[]) =>
    runAgent({
      name: "builder",
      agentsRoot,
      prompt: "Edit the task repository.",
      explorationBudget: 20,
      sessionFactory: async () => session(calls),
    });

  it("refuses completion when tracked is staged after the verification index listing", async () => {
    const repo = join(workRoot, "alpha");
    init(repo);
    git(repo, "rm", "--cached", "tracked");
    const bytes = readFileSync(join(repo, "tracked"));
    const spawn = childProcess.spawnSync;
    let listings = 0;
    const probe = spyOn(childProcess, "spawnSync").mockImplementation((...args) => {
      const result = spawn(...args);
      if (args[0] === "git" && (args[1] as string[]).includes("ls-files")) {
        listings++;
        expect(result.status).toBe(0);
        if (listings === 2) git(repo, "add", "tracked");
      }
      return result;
    });
    try {
      const result = await run([]);
      expect(result.exitCode).toBe(1);
      expect(result.noEditNoBlocked).toBe(true);
      expect(listings).toBe(2);
      expect(readFileSync(join(repo, "tracked"))).toEqual(bytes);
      expect(git(repo, "ls-files", "--", "tracked")).toBe("tracked");
    } finally {
      probe.mockRestore();
    }
  });

  it("credits new tracked content committed in an existing work tree", async () => {
    const repo = join(workRoot, "alpha");
    init(repo);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          writeFileSync(join(repo, "tracked"), "edited\n");
          seedSuccessor(repo);
        },
      },
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.noEditNoBlocked).toBeUndefined();
  });

  it.each(["reset", "checkout"])(
    "does not credit %s to a descendant commit already in launch history",
    async (operation) => {
      const repo = join(workRoot, "alpha");
      const launchHead = init(repo);
      writeFileSync(join(repo, "tracked"), "pre-existing descendant\n");
      const descendant = seedSuccessor(repo);
      git(repo, "branch", "future", descendant);
      git(repo, "reset", "--hard", launchHead);
      const result = await run([
        {
          toolName: "run",
          action: () => {
            if (operation === "reset") git(repo, "reset", "--hard", descendant);
            else git(repo, "checkout", "--detach", descendant);
          },
        },
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.noEditNoBlocked).toBe(true);
    },
  );

  it("does not credit checkout of a non-descendant commit already in launch history", async () => {
    const repo = join(workRoot, "alpha");
    const parent = init(repo);
    writeFileSync(join(repo, "tracked"), "side branch\n");
    const side = seedSuccessor(repo);
    git(repo, "branch", "side", side);
    git(repo, "reset", "--hard", parent);
    writeFileSync(join(repo, "tracked"), "launch branch\n");
    seedSuccessor(repo);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          git(repo, "checkout", "--detach", side);
        },
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
  });

  it("does not credit uncommitted tracked content already in launch history", async () => {
    const repo = join(workRoot, "alpha");
    init(repo);
    writeFileSync(join(repo, "tracked"), "launch content\n");
    seedSuccessor(repo);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          writeFileSync(join(repo, "tracked"), "original\n");
        },
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
  });

  it("does not credit tracked content when the launch history check was skipped", async () => {
    const repo = join(workRoot, "alpha");
    init(repo);
    const brokenRef = join(repo, ".git", "refs", "heads", "broken");
    writeFileSync(brokenRef, `${"0".repeat(40)}\n`);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          rmSync(brokenRef);
          writeFileSync(join(repo, "tracked"), "new content\n");
        },
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
  });

  it("credits a content commit in a new work tree", async () => {
    const source = join(agentsRoot, "source");
    init(source);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          execFileSync("git", ["clone", "--quiet", source, join(workRoot, "fresh")], {
            env: gitEnv,
            stdio: "pipe",
            timeout: 5_000,
          });
          writeFileSync(join(workRoot, "fresh", "tracked"), "fresh edit\n");
          commit(join(workRoot, "fresh"));
        },
      },
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.noEditNoBlocked).toBeUndefined();
  }, 20_000);

  it("does not credit a fresh clone of a future-dated commit", async () => {
    const source = join(agentsRoot, "source");
    init(source);
    const future = execFileSync(
      "git",
      ["commit-tree", git(source, "write-tree"), "-m", "future seed"],
      {
        cwd: source,
        env: { ...gitEnv, GIT_COMMITTER_DATE: `@${Math.floor(Date.now() / 1000) + 3600} +0000` },
        encoding: "utf8",
        stdio: "pipe",
      },
    ).trim();
    git(source, "reset", "--hard", future);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          execFileSync("git", ["clone", "--quiet", source, join(workRoot, "old")], {
            env: gitEnv,
            stdio: "pipe",
            timeout: 5_000,
          });
        },
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
  });

  it("does not credit an amend in a fresh clone into an initially empty child", async () => {
    const source = join(agentsRoot, "source");
    init(source);
    const repo = join(workRoot, "alpha");
    mkdirSync(repo);
    expect(captureWorkRootSnapshot(workRoot)?.trees.get("alpha")).toEqual({
      kind: "not a repo",
      emptyAtLaunch: true,
    });
    const result = await run([
      {
        toolName: "run",
        action: () => {
          git(agentsRoot, "clone", "--quiet", source, repo);
          git(repo, "commit", "--amend", "--quiet", "-m", "amended fixture");
        },
      },
    ]);
    expect(git(repo, "reflog", "show", "--format=%gs")).toContain(
      "commit (amend): amended fixture",
    );
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
  }, 20_000);

  it("does not credit a no-op amend after its predecessor reflog entry is pruned", async () => {
    const source = join(agentsRoot, "source");
    init(source);
    const repo = join(workRoot, "alpha");
    mkdirSync(repo);
    let replaced = "";
    const result = await run([
      {
        toolName: "run",
        action: () => {
          git(agentsRoot, "clone", "--quiet", source, repo);
          writeFileSync(join(repo, "tracked"), "replacement content\n");
          replaced = seedSuccessor(repo);
          git(repo, "commit", "--amend", "--quiet", "-m", "no-op amendment");
          const branch = git(repo, "symbolic-ref", "HEAD");
          git(repo, "reflog", "delete", `${branch}@{1}`);
          git(repo, "reflog", "delete", "HEAD@{1}");
        },
      },
    ]);
    expect(git(repo, "reflog", "show", "--format=%gs")).toContain(
      "commit (amend): no-op amendment",
    );
    expect(git(repo, "rev-parse", "HEAD^{tree}")).toBe(
      git(repo, "rev-parse", `${replaced}^{tree}`),
    );
    // HEAD@{1} resolution over a pruned reflog differs across Git versions.
    const surviving = git(repo, "reflog", "show", "--format=%H", "HEAD")
      .split("\n")
      .filter((entry) => entry.length > 0);
    expect(surviving.length).toBeGreaterThanOrEqual(2);
    const nextSurviving = surviving[1];
    expect(git(repo, "rev-parse", `${nextSurviving}^{tree}`)).not.toBe(
      git(repo, "rev-parse", "HEAD^{tree}"),
    );
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
  }, 20_000);

  it("credits a changed-tree amend in a fresh clone into an initially empty child", async () => {
    const source = join(agentsRoot, "source");
    init(source);
    writeFileSync(join(source, "tracked"), "source content\n");
    seedSuccessor(source);
    const repo = join(workRoot, "alpha");
    mkdirSync(repo);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          git(agentsRoot, "clone", "--quiet", source, repo);
          writeFileSync(join(repo, "tracked"), "original\n");
          git(repo, "add", ".");
          git(repo, "commit", "--amend", "--allow-empty", "--quiet", "-m", "amended fixture");
        },
      },
    ]);
    expect(git(repo, "rev-parse", "HEAD^{tree}")).toBe(git(repo, "rev-parse", "HEAD~1^{tree}"));
    expect(result.exitCode).toBe(0);
    expect(result.noEditNoBlocked).toBeUndefined();
  }, 20_000);

  it("credits a changed-tree amend in a detached linked worktree of a new child clone", async () => {
    const source = join(agentsRoot, "source");
    init(source);
    const repo = join(workRoot, "alpha");
    const linked = join(repo, "linked");
    const result = await run([
      {
        toolName: "run",
        action: () => {
          git(agentsRoot, "clone", "--quiet", source, repo);
          git(repo, "worktree", "add", "--quiet", "--detach", linked);
          writeFileSync(join(linked, "tracked"), "linked edit\n");
          git(linked, "add", ".");
          git(linked, "commit", "--amend", "--quiet", "-m", "linked amendment");
        },
      },
    ]);
    expect(git(repo, "reflog", "show", "--all", "--format=%gD")).toContain(
      "worktrees/linked/HEAD@{",
    );
    expect(result.exitCode).toBe(0);
    expect(result.noEditNoBlocked).toBeUndefined();
  }, 20_000);

  it("credits a detached main-worktree amend from a new linked child", async () => {
    const source = join(agentsRoot, "source");
    init(source);
    const repo = join(agentsRoot, "clone");
    const linked = join(workRoot, "linked");
    const result = await run([
      {
        toolName: "run",
        action: () => {
          git(agentsRoot, "clone", "--quiet", source, repo);
          git(repo, "checkout", "--detach", "--quiet");
          git(repo, "worktree", "add", "--quiet", "--detach", linked);
          writeFileSync(join(repo, "tracked"), "main edit\n");
          git(repo, "add", ".");
          git(repo, "commit", "--amend", "--quiet", "-m", "main amendment");
        },
      },
    ]);
    expect(git(linked, "reflog", "show", "--all", "--format=%gD")).toContain(
      "main-worktree/HEAD@{",
    );
    expect(result.exitCode).toBe(0);
    expect(result.noEditNoBlocked).toBeUndefined();
  }, 20_000);

  it("bounds slow eligible reflog entries by the child's scan budget without credit", () => {
    const snapshot = snapshotRoot(workRoot);
    const repo = join(workRoot, "alpha");
    const head = init(repo);
    const spawn = childProcess.spawnSync;
    const timeouts: number[] = [];
    let elapsed = 0;
    let eligibleEntries = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    const probe = spyOn(childProcess, "spawnSync").mockImplementation((...args) => {
      const result = spawn(...args);
      const command = args[1] as string[];
      if (args[0] === "git" && command.includes("reflog")) {
        const entries = Array.from(
          { length: 3 },
          (_, index) =>
            `${head}\0HEAD@{${snapshot.launchedAtSeconds + index} +0000}\0commit: fixture`,
        );
        eligibleEntries = entries.length;
        elapsed += 25;
        return { ...result, stdout: Buffer.from(`${entries.join("\n")}\n`) };
      }
      if (args[0] === "git" && command.includes("cat-file")) {
        const timeout = (args[2] as { timeout: number }).timeout;
        timeouts.push(timeout);
        elapsed += timeout + 1;
        return {
          ...result,
          status: null,
          error: Object.assign(new Error("git timed out"), { code: "ETIMEDOUT" }),
        };
      }
      return result;
    });
    try {
      expect(isWorkRootEditVerified(snapshot, { gitTimeoutMs: 100 })).toBe(false);
      expect(eligibleEntries).toBeGreaterThan(1);
      expect(elapsed).toBeLessThanOrEqual(101);
      expect(timeouts).toEqual([75]);
    } finally {
      probe.mockRestore();
      clock.mockRestore();
    }
  }, 20_000);

  it("denies a qualifying evaluation that succeeds after the scan deadline", () => {
    const snapshot = snapshotRoot(workRoot);
    const repo = join(workRoot, "alpha");
    const parent = init(repo);
    writeFileSync(join(repo, "tracked"), "committed edit\n");
    const head = seedSuccessor(repo);
    const spawn = childProcess.spawnSync;
    let elapsed = 0;
    let overrun = false;
    let successfulFinalReads = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    const probe = spyOn(childProcess, "spawnSync").mockImplementation((...args) => {
      const result = spawn(...args);
      const command = args[1] as string[];
      if (args[0] === "git" && command.includes("reflog")) {
        return {
          ...result,
          stdout: Buffer.from(
            `${head}\0HEAD@{${snapshot.launchedAtSeconds} +0000}\0commit: fixture\n`,
          ),
        };
      }
      if (
        args[0] === "git" &&
        command.includes("rev-parse") &&
        command.includes(`${parent}^{tree}`) &&
        result.status === 0 &&
        !result.error
      ) {
        successfulFinalReads++;
        if (overrun) elapsed = 101;
      }
      return result;
    });
    try {
      expect(isWorkRootEditVerified(snapshot, { gitTimeoutMs: 100 })).toBe(true);
      expect(successfulFinalReads).toBe(1);
      overrun = true;
      expect(isWorkRootEditVerified(snapshot, { gitTimeoutMs: 100 })).toBe(false);
      expect(successfulFinalReads).toBe(2);
      expect(elapsed).toBe(101);
    } finally {
      probe.mockRestore();
      clock.mockRestore();
    }
  }, 20_000);

  it("credits a content commit after an unreadable amend entry", () => {
    const source = join(agentsRoot, "source");
    init(source);
    const snapshot = snapshotRoot(workRoot);
    const repo = join(workRoot, "alpha");
    git(agentsRoot, "clone", "--quiet", source, repo);
    writeFileSync(join(repo, "tracked"), "committed edit\n");
    const valid = commit(repo);
    git(repo, "commit", "--amend", "--quiet", "-m", "unreadable amendment");
    const amended = git(repo, "rev-parse", "HEAD");
    const spawn = childProcess.spawnSync;
    let failedEntryReads = 0;
    let validEntryReads = 0;
    const probe = spyOn(childProcess, "spawnSync").mockImplementation((...args) => {
      const result = spawn(...args);
      const command = args[1] as string[];
      if (args[0] === "git" && command.includes("cat-file")) {
        if (command.includes(amended)) {
          failedEntryReads++;
          return { ...result, status: 1 };
        }
        if (command.includes(valid)) validEntryReads++;
      }
      return result;
    });
    try {
      expect(isWorkRootEditVerified(snapshot)).toBe(true);
      expect(failedEntryReads).toBeGreaterThan(0);
      expect(validEntryReads).toBeGreaterThan(0);
    } finally {
      probe.mockRestore();
    }
  }, 20_000);

  it("does not credit a content commit through a child symlink created after launch", async () => {
    const source = join(agentsRoot, "source");
    init(source);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          symlinkSync(source, join(workRoot, "linked"), "dir");
          writeFileSync(join(source, "tracked"), "outside edit\n");
          commit(source);
        },
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
  }, 20_000);

  it("excludes a child symlink from capture and gives no credit for its target's content commit", async () => {
    const source = join(agentsRoot, "source");
    init(source);
    symlinkSync(source, join(workRoot, "linked"), "dir");
    const snapshot = captureWorkRootSnapshot(workRoot);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          writeFileSync(join(source, "tracked"), "outside edit\n");
          seedSuccessor(source);
        },
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
    expect(snapshot?.trees.size).toBe(0);
  }, 20_000);

  it("does not credit a diff that existed before launch and did not change", async () => {
    const repo = join(workRoot, "alpha");
    init(repo);
    writeFileSync(join(repo, "tracked"), "pre-existing\n");
    const result = await run([{ toolName: "run" }]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
  });

  it("keeps cwd-only behaviour when work_root is unset", async () => {
    writeConfig("");
    init(cwd);
    const inCwd = await run([
      {
        toolName: "run",
        action: () => {
          writeFileSync(join(cwd, "tracked"), "cwd edit\n");
          seedSuccessor(cwd);
        },
      },
    ]);
    expect(inCwd.exitCode).toBe(0);

    const repo = join(workRoot, "alpha");
    init(repo);
    const ignored = await run([
      {
        toolName: "run",
        action: () => {
          writeFileSync(join(repo, "tracked"), "elsewhere\n");
          seedSuccessor(repo);
        },
      },
    ]);
    expect(ignored.exitCode).toBe(1);
    expect(ignored.noEditNoBlocked).toBe(true);
  });

  it("does not credit a work tree whose launch capture fails", () => {
    const repo = join(workRoot, "alpha");
    init(repo);
    const index = join(repo, ".git", "index");
    renameSync(index, `${index}.saved`);
    mkdirSync(index);
    const snapshot = captureWorkRootSnapshot(workRoot);
    expect(snapshot?.trees.get("alpha")?.kind).toBe("unknown");
    rmSync(index, { recursive: true });
    renameSync(`${index}.saved`, index);
    writeFileSync(join(repo, "tracked"), "edited\n");
    if (!snapshot) throw new Error("fixture root could not be captured");
    expect(isWorkRootEditVerified(snapshot)).toBe(false);
  });

  it("does not credit an empty commit in an existing work tree", async () => {
    const repo = join(workRoot, "alpha");
    init(repo);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          seedSuccessor(repo);
        },
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
  });

  it("does not credit an older clone swapped in under the same name", async () => {
    const repo = join(workRoot, "alpha");
    init(repo);
    const older = join(agentsRoot, "older");
    git(agentsRoot, "clone", "--quiet", repo, older);
    writeFileSync(join(repo, "tracked"), "newer\n");
    seedSuccessor(repo);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          renameSync(repo, join(agentsRoot, "original"));
          renameSync(older, repo);
        },
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
  });

  it("does not credit a different git directory with a descendant HEAD", () => {
    const repo = join(workRoot, "alpha");
    init(repo);
    const snapshot = snapshotRoot(workRoot);
    const replacement = join(agentsRoot, "replacement");
    git(agentsRoot, "clone", "--quiet", repo, replacement);
    writeFileSync(join(replacement, "tracked"), "descendant\n");
    seedSuccessor(replacement);
    const directoryId = fs.statSync(repo).ino;
    renameSync(join(repo, ".git"), join(agentsRoot, "original-git"));
    renameSync(join(replacement, ".git"), join(repo, ".git"));
    writeFileSync(join(repo, "tracked"), "descendant\n");
    expect(fs.statSync(repo).ino).toBe(directoryId);
    expect(isWorkRootEditVerified(snapshot)).toBe(false);
  });

  it("does not credit a non-ancestor HEAD in the same repository", () => {
    const repo = join(workRoot, "alpha");
    const older = init(repo);
    writeFileSync(join(repo, "tracked"), "newer\n");
    seedSuccessor(repo);
    const snapshot = snapshotRoot(workRoot);
    git(repo, "reset", "--hard", older);
    writeFileSync(join(repo, "tracked"), "uncommitted\n");
    expect(isWorkRootEditVerified(snapshot)).toBe(false);
  });

  it("credits a tracked uncommitted change", async () => {
    const repo = join(workRoot, "alpha");
    init(repo);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          writeFileSync(join(repo, "tracked"), "edited\n");
        },
      },
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.noEditNoBlocked).toBeUndefined();
  });

  it("credits init and a content commit in an initially empty child directory", async () => {
    const repo = join(workRoot, "alpha");
    mkdirSync(repo);
    expect(captureWorkRootSnapshot(workRoot)?.trees.get("alpha")).toEqual({
      kind: "not a repo",
      emptyAtLaunch: true,
    });
    const result = await run([
      {
        toolName: "run",
        action: () => {
          git(repo, "init", "--quiet");
          writeFileSync(join(repo, "tracked"), "initial content\n");
          commit(repo);
        },
      },
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.noEditNoBlocked).toBeUndefined();
  });

  it("does not credit init and a commit of pre-existing files in a non-repository child", async () => {
    const repo = join(workRoot, "alpha");
    mkdirSync(repo);
    writeFileSync(join(repo, "tracked"), "pre-existing\n");
    const snapshot = snapshotRoot(workRoot);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          git(repo, "init", "--quiet");
          commit(repo);
        },
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
    expect(snapshot.trees.get("alpha")).toEqual({
      kind: "not a repo",
      emptyAtLaunch: false,
    });
  });

  it("does not credit a later commit in a repository unborn and empty at launch", async () => {
    const repo = join(workRoot, "alpha");
    mkdirSync(repo);
    git(repo, "init", "--quiet");
    const snapshot = snapshotRoot(workRoot);
    const result = await run([
      {
        toolName: "run",
        action: () => {
          writeFileSync(join(repo, "tracked"), "initial content\n");
          commit(repo);
        },
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
    expect(snapshot.trees.get("alpha")?.kind).toBe("unborn");
    expect(isWorkRootEditVerified(snapshot)).toBe(false);
  });

  it("does not credit a later commit of a file staged then deleted before launch in an unborn repository", async () => {
    const repo = join(workRoot, "alpha");
    mkdirSync(repo);
    git(repo, "init", "--quiet");
    writeFileSync(join(repo, "tracked"), "pre-staged\n");
    git(repo, "add", ".");
    rmSync(join(repo, "tracked"));
    const snapshot = snapshotRoot(workRoot);
    const result = await run([
      {
        toolName: "run",
        action: () => git(repo, "commit", "--quiet", "-m", "pre-staged content"),
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
    expect(snapshot.trees.get("alpha")?.kind).toBe("unborn");
    expect(git(repo, "show", "HEAD:tracked")).toBe("pre-staged");
    expect(isWorkRootEditVerified(snapshot)).toBe(false);
  });

  it("does not credit a commit of pre-existing files in an unborn repository", async () => {
    const repo = join(workRoot, "alpha");
    mkdirSync(repo);
    git(repo, "init", "--quiet");
    writeFileSync(join(repo, "tracked"), "pre-existing\n");
    git(repo, "add", ".");
    const snapshot = snapshotRoot(workRoot);
    const result = await run([
      {
        toolName: "run",
        action: () => commit(repo),
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
    expect(snapshot.trees.get("alpha")?.kind).toBe("unborn");
  });

  it("credits a content commit with a reflog time in the launch second", () => {
    const snapshot = snapshotRoot(workRoot);
    const repo = join(workRoot, "alpha");
    mkdirSync(repo);
    git(repo, "init", "--quiet");
    writeFileSync(join(repo, "tracked"), "content\n");
    git(repo, "add", ".");
    execFileSync("git", ["commit", "--quiet", "-m", "fixture"], {
      cwd: repo,
      env: { ...gitEnv, GIT_COMMITTER_DATE: `@${snapshot.launchedAtSeconds} +0000` },
      stdio: "pipe",
    });
    expect(git(repo, "reflog", "show", "--date=raw", "--format=%gD")).toContain(
      `@{${snapshot.launchedAtSeconds} +0000}`,
    );
    expect(isWorkRootEditVerified(snapshot)).toBe(true);
    expect(
      isWorkRootEditVerified({ ...snapshot, launchedAtSeconds: snapshot.launchedAtSeconds + 1 }),
    ).toBe(false);
  });

  it("does not credit an empty root commit in a new repository", () => {
    const snapshot = snapshotRoot(workRoot);
    const repo = join(workRoot, "alpha");
    mkdirSync(repo);
    git(repo, "init", "--quiet");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "empty");
    expect(isWorkRootEditVerified(snapshot)).toBe(false);
  });

  it("does not credit an empty commit in a new clone", () => {
    const source = join(agentsRoot, "source");
    init(source);
    const snapshot = snapshotRoot(workRoot);
    const repo = join(workRoot, "alpha");
    git(agentsRoot, "clone", "--quiet", source, repo);
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "empty");
    expect(isWorkRootEditVerified(snapshot)).toBe(false);
  });

  it("does not treat a shallow empty commit as a content-changing root", () => {
    const source = join(agentsRoot, "source");
    init(source);
    const snapshot = snapshotRoot(workRoot);
    const repo = join(workRoot, "alpha");
    git(agentsRoot, "clone", "--quiet", source, repo);
    const parent = git(repo, "rev-parse", "HEAD");
    const empty = git(repo, "commit-tree", git(repo, "write-tree"), "-p", parent, "-m", "empty");
    git(repo, "update-ref", "-m", "commit: empty fixture", "HEAD", empty, parent);
    writeFileSync(join(repo, ".git", "shallow"), `${empty}\n`);
    expect(git(repo, "rev-list", "--parents", "-n", "1", "HEAD")).toBe(empty);
    expect(isWorkRootEditVerified(snapshot)).toBe(false);
  });

  it("does not credit staged then deleted content in an unborn child renamed after launch", () => {
    const repo = join(workRoot, "alpha");
    const renamed = join(workRoot, "renamed");
    mkdirSync(repo);
    git(repo, "init", "--quiet");
    writeFileSync(join(repo, "tracked"), "pre-staged\n");
    git(repo, "add", ".");
    rmSync(join(repo, "tracked"));
    const snapshot = snapshotRoot(workRoot);
    expect(snapshot.trees.get("alpha")?.kind).toBe("unborn");
    renameSync(repo, renamed);
    git(renamed, "commit", "--quiet", "-m", "pre-staged content");
    expect(git(renamed, "show", "HEAD:tracked")).toBe("pre-staged");
    expect(isWorkRootEditVerified(snapshot)).toBe(false);
  });

  it("does not credit pre-existing files in a non-repository child renamed after launch", () => {
    const repo = join(workRoot, "alpha");
    const renamed = join(workRoot, "renamed");
    mkdirSync(repo);
    writeFileSync(join(repo, "tracked"), "pre-existing\n");
    const snapshot = snapshotRoot(workRoot);
    expect(snapshot.trees.get("alpha")).toEqual({ kind: "not a repo", emptyAtLaunch: false });
    renameSync(repo, renamed);
    git(renamed, "init", "--quiet");
    commit(renamed);
    expect(isWorkRootEditVerified(snapshot)).toBe(false);
  });

  it("does not credit an unknown capture renamed after launch", () => {
    const repo = join(workRoot, "alpha");
    const renamed = join(workRoot, "renamed");
    init(repo);
    const index = join(repo, ".git", "index");
    renameSync(index, `${index}.saved`);
    mkdirSync(index);
    const snapshot = snapshotRoot(workRoot);
    expect(snapshot.trees.get("alpha")?.kind).toBe("unknown");
    rmSync(index, { recursive: true });
    renameSync(`${index}.saved`, index);
    renameSync(repo, renamed);
    writeFileSync(join(renamed, "tracked"), "edited\n");
    commit(renamed);
    expect(isWorkRootEditVerified(snapshot)).toBe(false);
  });

  it("does not credit an over-bound unknown child renamed after launch", () => {
    mkdirSync(join(workRoot, "a-empty"));
    const repo = join(workRoot, "z-repo");
    const renamed = join(workRoot, "0-renamed");
    init(repo);
    const options = { maxChildDirectories: 1 };
    const snapshot = snapshotRoot(workRoot, options);
    expect(snapshot.trees.get("z-repo")?.kind).toBe("unknown");
    renameSync(repo, renamed);
    writeFileSync(join(renamed, "tracked"), "edited\n");
    commit(renamed);
    expect(isWorkRootEditVerified(snapshot, options)).toBe(false);
  });

  it("credits a content commit in a known work tree renamed after launch", () => {
    const repo = join(workRoot, "alpha");
    const renamed = join(workRoot, "renamed");
    init(repo);
    const snapshot = snapshotRoot(workRoot);
    expect(snapshot.trees.get("alpha")?.kind).toBe("known");
    renameSync(repo, renamed);
    writeFileSync(join(renamed, "tracked"), "edited\n");
    seedSuccessor(renamed);
    expect(isWorkRootEditVerified(snapshot)).toBe(true);
  });

  it("credits a new child commit when launch children fill the cap", () => {
    const options = { maxChildDirectories: 3 };
    for (const name of ["a-launch", "b-launch", "c-launch"]) init(join(workRoot, name));
    const snapshot = snapshotRoot(workRoot, options);
    const repo = join(workRoot, "z-new");
    init(repo);
    writeFileSync(join(repo, "tracked"), "edited\n");
    commit(repo);
    expect(isWorkRootEditVerified(snapshot, options)).toBe(true);
    expect(checkWorkRootEditEvidence(snapshot, options).notExamined).toBe(1);
  });

  it("credits a launch-child change after nonqualifying new children", () => {
    const repo = join(workRoot, "a-launch");
    init(repo);
    const options = { maxChildDirectories: 3 };
    const snapshot = snapshotRoot(workRoot, options);
    mkdirSync(join(workRoot, "y-new"));
    init(join(workRoot, "z-new"));
    writeFileSync(join(repo, "tracked"), "edited\n");
    seedSuccessor(repo);
    expect(isWorkRootEditVerified(snapshot, options)).toBe(true);
  });

  it("examines new children in name order up to the new-child share", () => {
    const repo = join(workRoot, "a-launch");
    init(repo);
    const options = { maxChildDirectories: 3 };
    const snapshot = snapshotRoot(workRoot, options);
    for (const name of ["b-empty", "c-empty", "d-empty"]) mkdirSync(join(workRoot, name));
    const fresh = join(workRoot, "z-new");
    init(fresh);
    writeFileSync(join(fresh, "tracked"), "edited\n");
    commit(fresh);
    expect(checkWorkRootEditEvidence(snapshot, options)).toEqual({
      verified: false,
      notExamined: 2,
    });
    rmSync(join(workRoot, "b-empty"), { recursive: true });
    rmSync(join(workRoot, "c-empty"), { recursive: true });
    expect(checkWorkRootEditEvidence(snapshot, options)).toEqual({
      verified: true,
      notExamined: 0,
    });
  });

  it("credits a launch-child edit when nonqualifying new children exceed the cap", () => {
    const repo = join(workRoot, "a-launch");
    init(repo);
    const options = { maxChildDirectories: 4 };
    const snapshot = snapshotRoot(workRoot, options);
    for (let i = 0; i < 5; i++) mkdirSync(join(workRoot, `new-${i}`));
    writeFileSync(join(repo, "tracked"), "edited\n");
    seedSuccessor(repo);
    expect(checkWorkRootEditEvidence(snapshot, options)).toEqual({
      verified: true,
      notExamined: 2,
    });
  });

  it("credits a new-child edit when nonqualifying launch children exceed the cap", () => {
    const options = { maxChildDirectories: 4 };
    for (let i = 0; i < 5; i++) init(join(workRoot, `launch-${i}`));
    const snapshot = snapshotRoot(workRoot, options);
    const fresh = join(workRoot, "z-new");
    init(fresh);
    writeFileSync(join(fresh, "tracked"), "edited\n");
    commit(fresh);
    expect(isWorkRootEditVerified(snapshot, options)).toBe(true);
  });

  it("passes unused launch-child slots to new children", () => {
    const repo = join(workRoot, "a-launch");
    init(repo);
    const options = { maxChildDirectories: 4 };
    const snapshot = snapshotRoot(workRoot, options);
    mkdirSync(join(workRoot, "n1-empty"));
    mkdirSync(join(workRoot, "n2-empty"));
    const fresh = join(workRoot, "n3-new");
    init(fresh);
    writeFileSync(join(fresh, "tracked"), "edited\n");
    commit(fresh);
    mkdirSync(join(workRoot, "n4-empty"));
    expect(checkWorkRootEditEvidence(snapshot, options)).toEqual({
      verified: true,
      notExamined: 1,
    });
  });

  it("passes unused new-child slots to launch children", () => {
    const options = { maxChildDirectories: 4 };
    for (const name of ["a-launch", "b-launch", "c-launch", "d-launch"]) {
      init(join(workRoot, name));
    }
    const snapshot = snapshotRoot(workRoot, options);
    mkdirSync(join(workRoot, "n-empty"));
    const repo = join(workRoot, "c-launch");
    writeFileSync(join(repo, "tracked"), "edited\n");
    seedSuccessor(repo);
    expect(checkWorkRootEditEvidence(snapshot, options)).toEqual({
      verified: true,
      notExamined: 1,
    });
  });

  it.each([0, 1, 2])(
    "records launch-cap exclusions after removing %i earlier children",
    async (removed) => {
      for (let i = 0; i < WORK_ROOT_MAX_CHILD_DIRECTORIES; i++) {
        mkdirSync(join(workRoot, `child-${i}`));
      }
      const repo = join(workRoot, "z-repo");
      init(repo);
      init(join(workRoot, "z-second"));
      const result = await run([
        {
          toolName: "run",
          action: () => {
            for (let i = 0; i < removed; i++) {
              rmSync(join(workRoot, `child-${i}`), { recursive: true });
            }
            writeFileSync(join(repo, "tracked"), "edited\n");
            seedSuccessor(repo);
          },
        },
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.noEditNoBlocked).toBe(true);
      const runsDir = join(agentsRoot, "builder", "runs");
      const records = readdirSync(runsDir)
        .filter((name) => name.endsWith(".jsonl"))
        .flatMap((name) => readFileSync(join(runsDir, name), "utf8").trim().split("\n"))
        .map((line) => JSON.parse(line));
      expect(
        records.find((record) => record.outcome?.reason === "no_edit_no_blocked")?.outcome,
      ).toEqual({
        reason: "no_edit_no_blocked",
        workRootDirectoriesNotExamined: 2,
      });
    },
    30_000,
  );

  it("marks the over-bound directory unknown", () => {
    init(join(workRoot, "z-repo"));
    mkdirSync(join(workRoot, "a-empty"));
    const options = { maxChildDirectories: 1 };
    const snapshot = snapshotRoot(workRoot, options);
    expect([...snapshot.trees.keys()]).toEqual(["a-empty", "z-repo"]);
    expect(snapshot.trees.get("a-empty")?.kind).toBe("not a repo");
    expect(snapshot.trees.get("z-repo")?.kind).toBe("unknown");
    writeFileSync(join(workRoot, "z-repo", "tracked"), "edited\n");
    rmSync(join(workRoot, "a-empty"), { recursive: true });
    expect(isWorkRootEditVerified(snapshot, options)).toBe(false);
  });

  it.each([
    ["plain", "work_root"],
    ["double-quoted", '"work_root"'],
    ["single-quoted", "'work_root'"],
    ["indented", "  work_root"],
  ])("resolves the %s YAML key from bob.yaml", (_label, key) => {
    writeConfig(`${key}: ${workRoot}`);
    if (key.startsWith("  ")) {
      const path = join(agentsRoot, "builder", "bob.yaml");
      // Indent the entire mapping to keep the key at the top level.
      const config = [
        "  agent:",
        "    id: builder",
        "    name: builder",
        "    role: builder-local",
        "  provider:",
        "    name: anthropic",
        "    model: claude-sonnet-4-6",
        `${key}: ${workRoot}`,
        "  tools:",
        "    allow: [run]",
      ].join("\n");
      writeFileSync(path, config);
    }
    expect(resolveRunConfig({ name: "builder", agentsRoot }).workRoot).toBe(workRoot);
  });

  it.each(["work_root", '"work_root"'])(
    "refuses a relative value for %s through resolveRunConfig",
    (key) => {
      writeConfig(`${key}: relative/tasks`);
      expect(() => resolveRunConfig({ name: "builder", agentsRoot })).toThrow(/absolute path/);
    },
  );

  it.each(["123", "false", "null", "[a]", "{path: a}"])(
    "refuses non-string work_root %s through resolveRunConfig",
    (value) => {
      writeConfig(`work_root: ${value}`);
      expect(() => resolveRunConfig({ name: "builder", agentsRoot })).toThrow(/one absolute path/);
    },
  );

  it("leaves workRoot absent when the YAML key is absent", () => {
    writeConfig("");
    expect(resolveRunConfig({ name: "builder", agentsRoot }).workRoot).toBeUndefined();
  });

  it.each([
    [WORK_ROOT_MAX_CHILD_DIRECTORIES - 21, "ok"],
    [WORK_ROOT_MAX_CHILD_DIRECTORIES - 20, "warn"],
    [WORK_ROOT_MAX_CHILD_DIRECTORIES + 1, "warn"],
  ])("reports work root capacity at %i child directories as %s", (count, status) => {
    for (let i = 0; i < count; i++) mkdirSync(join(workRoot, `child-${i}`));
    writeFileSync(join(workRoot, "file"), "not a child directory");
    symlinkSync(cwd, join(workRoot, "symlink"), "dir");
    const report = runDoctor({ name: "builder", agentsRoot, homeDir: agentsRoot, pathEnv: "" });
    const check = report.checks.find((entry) => entry.name === "work root");
    expect(check?.status).toBe(status);
    if (status === "warn") {
      expect(check?.detail).toContain(`${count} child directories`);
      expect(check?.detail).toContain(`cap ${WORK_ROOT_MAX_CHILD_DIRECTORIES}`);
      expect(check?.fix).toBe("remove finished task trees from work_root");
    } else {
      expect(check?.detail).toBe(`work_root ${workRoot}`);
      expect(check?.fix).toBeUndefined();
    }
  });

  it("shows the configured work root", () => {
    const report = runDoctor({
      name: "builder",
      agentsRoot,
      homeDir: agentsRoot,
      pathEnv: "",
    });
    const check = report.checks.find((entry) => entry.name === "work root");
    expect(check?.status).toBe("ok");
    expect(check?.detail).toBe(`work_root ${workRoot}`);
  });
});

describe("raw amend reflog record matching", () => {
  const old = "1".repeat(40);
  const commit = "2".repeat(40);
  const selector = "HEAD@{1700000000 +0000}";
  const action = "commit (amend): fixture";
  const record = (before: string, after: string) =>
    `${before} ${after} Test <test@example.invalid> 1700000000 +0000\t${action}\n`;

  it("denies credit with no matching raw record", () => {
    expect(replacedCommitFromReflog(record(old, old), selector, commit, action)).toBeUndefined();
  });

  it("denies credit for a malformed selector", () => {
    const raw = record(old, commit);
    expect(replacedCommitFromReflog(raw, "HEAD", commit, action)).toBeUndefined();
  });

  it.each([
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
  ])("returns the replaced commit with %s in the ref", (_name, separator) => {
    const selected = `refs/heads/topic${separator}name@{1700000000 +0000}`;
    expect(replacedCommitFromReflog(record(old, commit), selected, commit, action)).toBe(old);
  });

  it("denies credit for duplicate same-second amend records", () => {
    const raw = record(old, commit) + record(commit, commit);
    expect(replacedCommitFromReflog(raw, selector, commit, action)).toBeUndefined();
  });

  it("returns the replaced commit from one matching raw record", () => {
    expect(replacedCommitFromReflog(record(old, commit), selector, commit, action)).toBe(old);
  });

  it("returns the replaced commit from a matching sha256 raw record", () => {
    const before = "1".repeat(64);
    const after = "2".repeat(64);
    const raw = `${before} ${after} Test <test@example.invalid> 1700000000 +0000\t${action}\n`;
    expect(replacedCommitFromReflog(raw, selector, after, action)).toBe(before);
  });

  it("denies credit for a sha256 raw record with a different subject", () => {
    const before = "1".repeat(64);
    const after = "2".repeat(64);
    const subject = `reset: moving to ${after}`;
    const raw = `${before} ${after} Test <test@example.invalid> 1700000000 +0000\t${subject}\n`;
    expect(replacedCommitFromReflog(raw, selector, after, subject)).toBe(before);
    expect(replacedCommitFromReflog(raw, selector, after, action)).toBeUndefined();
  });

  it("fails the real-repository sha256 support check in CI with the probe reason", () => {
    const savedCI = process.env.CI;
    const savedProbe = sha256InitProbe;
    try {
      process.env.CI = "1";
      sha256InitProbe = { supported: false, reason: "forced sha256 init failure" };
      expect(() => sha256InitForRealRepository()).toThrow(
        "git init --object-format=sha256 failed in CI (forced sha256 init failure)",
      );
    } finally {
      if (savedCI === undefined) delete process.env.CI;
      else process.env.CI = savedCI;
      sha256InitProbe = savedProbe;
    }
  });

  it("credits a git-generated sha256 amend record from a real repository", () => {
    const probe = sha256InitForRealRepository();
    if (!probe.supported) {
      // The probe cannot run here, so assert the hand-built sha256 fallback the
      // matcher relies on and say so: this case must not render as a silent pass.
      const before = "1".repeat(64);
      const after = "2".repeat(64);
      const raw = `${before} ${after} Test <test@example.invalid> 1700000000 +0000\t${action}\n`;
      expect(replacedCommitFromReflog(raw, selector, after, action)).toBe(before);
      expect(
        replacedCommitFromReflog(
          `${before} ${after} Test <test@example.invalid> 1700000000 +0000\treset: moving to ${after}\n`,
          selector,
          after,
          action,
        ),
      ).toBeUndefined();
      console.warn(
        `git-generated sha256 amend case not run: git init --object-format=sha256 failed (${probe.reason}); the raw-line fallback assertions ran instead.`,
      );
      return;
    }
    const home = mkdtempSync(join(tmpdir(), "bob-sha256-home-"));
    try {
      const repo = join(home, "repo");
      gitInHome(home, home, "init", "--quiet", "--object-format=sha256", repo);
      writeFileSync(join(repo, "tracked"), "first\n");
      gitInHome(home, repo, "add", ".");
      gitInHome(home, repo, "commit", "--quiet", "-m", "fixture");
      writeFileSync(join(repo, "tracked"), "amended\n");
      gitInHome(home, repo, "add", ".");
      gitInHome(home, repo, "commit", "--amend", "--quiet", "-m", "amended fixture");
      const raw = readFileSync(join(repo, ".git", "logs", "HEAD"), "utf8");
      const amendAction = "commit (amend): amended fixture";
      const lines = raw.split("\n").filter((line) => line.endsWith(`\t${amendAction}`));
      expect(lines).toHaveLength(1);
      const line = lines[0] ?? "";
      const header = line.match(/^([0-9a-f]+) ([0-9a-f]+) [^<>]*<[^<>]*> (-?\d+) ([+-]\d{4})\t/);
      expect(header).not.toBeNull();
      const before = header?.[1] ?? "";
      const after = header?.[2] ?? "";
      const timestamp = header?.[3] ?? "";
      const zone = header?.[4] ?? "";
      expect(before).toMatch(/^[0-9a-f]{64}$/);
      expect(after).toMatch(/^[0-9a-f]{64}$/);
      expect(replacedCommitFromReflog(raw, `HEAD@{${timestamp} ${zone}}`, after, amendAction)).toBe(
        before,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  it("matches the exact subject among records sharing the header tuple", () => {
    const other = "3".repeat(40);
    const raw =
      `${old} ${commit} Tab\tName <t@e.i> 1700000000 +0000\t${action}\n` +
      `${other} ${commit} Test <t@e.i> 1700000000 +0000\treset: moving to ${commit}\n`;
    expect(replacedCommitFromReflog(raw, selector, commit, action)).toBe(old);
  });

  it("denies credit when the header matches but the subject differs", () => {
    const other = "3".repeat(40);
    const raw = `${other} ${commit} Test <t@e.i> 1700000000 +0000\treset: moving to ${commit}\n`;
    expect(replacedCommitFromReflog(raw, selector, commit, action)).toBeUndefined();
  });

  it("returns the replaced commit with tabs and a timestamp inside the ident", () => {
    const raw = `${old} ${commit} Tab\tNam 1700000000 +0000\tq <evil@x.y> 1794026764 -0800\t${action}\n`;
    expect(replacedCommitFromReflog(raw, "HEAD@{1794026764 -0800}", commit, action)).toBe(old);
  });

  it.each([
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
    ["CR", "\r"],
  ])("returns the replaced commit with %s in the subject", (_name, separator) => {
    const subject = `${action}${separator}continued`;
    const raw = `${old} ${commit} Test <test@example.invalid> 1700000000 +0000\t${subject}\n`;
    expect(replacedCommitFromReflog(raw, selector, commit, subject)).toBe(old);
  });

  it("returns the replaced commit with U+2028, a timestamp and a tab in the subject", () => {
    const subject = "commit (amend): x\u2028abc 1700000000 +0000\tcommit: y";
    const raw = `${old} ${commit} Test <test@example.invalid> 1700000000 +0000\t${subject}\n`;
    expect(replacedCommitFromReflog(raw, selector, commit, subject)).toBe(old);
  });

  it("denies credit for a raw line without a tab", () => {
    const raw = `${old} ${commit} Test <test@example.invalid> 1700000000 +0000 ${action}\n`;
    expect(replacedCommitFromReflog(raw, selector, commit, action)).toBeUndefined();
  });
});

describe("reflog scan timestamp validation", () => {
  it("denies credit when the selector has trailing text after its closing brace", () => {
    let root: string | undefined;
    let probe: { mockRestore(): void } | undefined;
    try {
      root = mkdtempSync(join(tmpdir(), "bob-reflog-scan-"));
      root = realpathSync(root);
      const snapshot = snapshotRoot(root);
      const repo = join(root, "child");
      mkdirSync(repo);
      const head = "2".repeat(40);
      let suffix = "";
      let scannedEntries = 0;
      const outputs = new Map([
        ["--is-inside-work-tree", "true\n"],
        ["--show-toplevel", `${repo}\n`],
        ["--absolute-git-dir", `${repo}\n`],
        ["--show-object-format", "sha1\n"],
        ["rev-list", `${"3".repeat(40)}\n`],
        ["ls-files", ""],
        ["symbolic-ref", "HEAD\n"],
        ["HEAD^{commit}", `${head}\n`],
        ["cat-file", `tree ${"3".repeat(40)}\n\nfixture\n`],
        ["ls-tree", `100644 blob ${"4".repeat(40)}\ttracked\n`],
      ]);
      probe = spyOn(childProcess, "spawnSync").mockImplementation((_file, args) => {
        const command = args as string[];
        let output: string | undefined;
        if (command.includes("reflog")) {
          scannedEntries++;
          output = `${head}\0HEAD@{${snapshot.launchedAtSeconds} +0000}${suffix}\0commit: fixture\n`;
        } else {
          output = outputs.get(command.find((arg) => outputs.has(arg)) ?? "");
        }
        if (output === undefined) throw new Error(`unexpected git command: ${command.join(" ")}`);
        const stdout = Buffer.from(output);
        const stderr = Buffer.alloc(0);
        return { pid: 0, output: [null, stdout, stderr], stdout, stderr, status: 0, signal: null };
      });
      expect(isWorkRootEditVerified(snapshot)).toBe(true);
      suffix = "trailing";
      expect(isWorkRootEditVerified(snapshot)).toBe(false);
      expect(scannedEntries).toBe(2);
    } finally {
      probe?.mockRestore();
      if (root !== undefined) rmSync(root, { recursive: true, force: true });
    }
  }, 5_000);
});

describe("work-root tracked content identities", () => {
  let root: string;
  let repo: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bob-work-root-content-"));
    repo = join(root, "alpha");
    init(repo);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    ["A", "A"],
    ["B", "B"],
    ["A", "B"],
    ["B", "A"],
  ] as const)("refuses unchanged content with index listings %s,%s", (first, second) => {
    const listingB = execFileSync("git", ["ls-files", "--stage", "-z", "--full-name"], {
      cwd: repo,
      env: gitEnv,
    });
    git(repo, "rm", "--cached", "tracked");
    const listingA = execFileSync("git", ["ls-files", "--stage", "-z", "--full-name"], {
      cwd: repo,
      env: gitEnv,
    });
    const snapshot = snapshotRoot(root);
    expect(snapshot.trees.get("alpha")?.kind).toBe("known");
    const spawn = childProcess.spawnSync;
    const listings = { A: listingA, B: listingB };
    let calls = 0;
    const probe = spyOn(childProcess, "spawnSync").mockImplementation((...args) => {
      const result = spawn(...args);
      if (args[0] === "git" && (args[1] as string[]).includes("ls-files")) {
        expect(result.status).toBe(0);
        const stdout = listings[calls++ === 0 ? first : second];
        return { ...result, stdout, output: [null, stdout, result.stderr] };
      }
      return result;
    });
    try {
      expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: false, notExamined: 0 });
      expect(calls).toBe(1);
    } finally {
      probe.mockRestore();
    }
  });

  it.each(["uninitialized gitlink", "initialized gitlink", "checkout", "deinit", "init"])(
    "compares submodule gitlink IDs for %s",
    (change) => {
      const source = join(repo, ".git", "child-source");
      const first = init(source);
      writeFileSync(join(source, "tracked"), "child edit\n");
      const second = seedSuccessor(source);
      git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "child");
      const child = join(repo, "child");
      git(child, "checkout", "--quiet", first);
      seedSuccessor(repo);
      if (change === "uninitialized gitlink" || change === "init") {
        git(repo, "submodule", "deinit", "--force", "child");
        expect(readdirSync(child)).toEqual([]);
      }
      const snapshot = snapshotRoot(root);
      const launch = snapshot.trees.get("alpha");
      expect(launch?.kind).toBe("known");
      if (launch?.kind !== "known") throw new Error("submodule snapshot is unavailable");
      const changesGitlink = change.endsWith("gitlink");
      if (changesGitlink) {
        git(repo, "update-index", "--cacheinfo", `160000,${second},child`);
        expect(git(repo, "ls-files", "--stage", "child")).toContain(second);
      } else if (change === "checkout") {
        git(child, "checkout", "--quiet", second);
        expect(git(child, "rev-parse", "HEAD")).toBe(second);
      } else if (change === "deinit") {
        git(repo, "submodule", "deinit", "--force", "child");
        expect(readdirSync(child)).toEqual([]);
      } else {
        git(repo, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "child");
        expect(git(child, "rev-parse", "HEAD")).toBe(first);
      }
      const current = snapshotRoot(root).trees.get("alpha");
      expect(current?.kind).toBe("known");
      if (current?.kind !== "known") throw new Error("submodule observation is unavailable");
      expect(current.contentIdentity === launch.contentIdentity).toBe(!changesGitlink);
      expect(current.tree === launch.tree).toBe(!changesGitlink);
      expect(checkWorkRootEditEvidence(snapshot)).toEqual({
        verified: changesGitlink,
        notExamined: 0,
      });
    },
  );

  it("stores the normalized content identity at capture time", () => {
    writeFileSync(join(repo, "executable"), "#!/bin/sh\n");
    chmodSync(join(repo, "executable"), 0o755);
    seedSuccessor(repo);
    const blob = git(repo, "rev-parse", "HEAD:executable");
    const tracked = git(repo, "rev-parse", "HEAD:tracked");
    const expected = execFileSync("git", ["mktree"], {
      cwd: repo,
      env: gitEnv,
      input: `100644 blob ${blob}\texecutable\n100644 blob ${tracked}\ttracked\n`,
      encoding: "utf8",
    }).trim();
    const snapshot = snapshotRoot(root);
    const known = snapshot.trees.get("alpha");
    expect(known?.kind).toBe("known");
    if (known?.kind !== "known") throw new Error("snapshot is unavailable");
    expect(known.contentIdentity).toBe(expected);
    chmodSync(join(repo, "executable"), 0o644);
    expect(snapshotRoot(root).trees.get("alpha")).toMatchObject({ contentIdentity: expected });
    expect(known.contentIdentity).toBe(expected);
    expect(checkWorkRootEditEvidence(snapshot).verified).toBe(false);
  });

  it("uses one observation for shared comparison paths", () => {
    writeFileSync(join(repo, "tracked"), "modified\n");
    const snapshot = snapshotRoot(root);
    writeFileSync(join(repo, "tracked"), "modified\n");
    const read = fs.readFileSync;
    const stat = fs.fstatSync;
    const fresh = BigInt(Date.now() + 60_000) * 1_000_000n;
    const statProbe = spyOn(fs, "fstatSync").mockImplementation((...args) =>
      Object.assign(stat(...args), { mtimeNs: fresh, ctimeNs: fresh }),
    );
    let reads = 0;
    const probe = spyOn(fs, "readFileSync").mockImplementation((...args) => {
      if (typeof args[0] === "number") {
        reads++;
        return Buffer.from(reads === 1 ? "modified\n" : "original\n");
      }
      return read(...args);
    });
    try {
      expect(checkWorkRootEditEvidence(snapshot).verified).toBe(false);
      expect(reads).toBe(1);
    } finally {
      probe.mockRestore();
      statProbe.mockRestore();
    }
  });

  it("keeps restored content unverified when a changed executable bit recreates a historical full tree", () => {
    chmodSync(join(repo, "tracked"), 0o755);
    seedSuccessor(repo);
    writeFileSync(join(repo, "tracked"), "launch content\n");
    chmodSync(join(repo, "tracked"), 0o644);
    seedSuccessor(repo);
    const snapshot = snapshotRoot(root);
    writeFileSync(join(repo, "tracked"), "original\n");
    chmodSync(join(repo, "tracked"), 0o755);
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: false, notExamined: 0 });
  });

  it.each(["working mode", "index removal", "index mode"])(
    "keeps %s changes unverified",
    (change) => {
      const snapshot = snapshotRoot(root);
      if (change === "working mode") chmodSync(join(repo, "tracked"), 0o755);
      if (change === "index removal") git(repo, "rm", "--cached", "tracked");
      if (change === "index mode") git(repo, "update-index", "--chmod=+x", "tracked");
      expect(readFileSync(join(repo, "tracked"), "utf8")).toBe("original\n");
      expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: false, notExamined: 0 });
    },
  );

  it("verifies working content at a snapshot path removed from the index", () => {
    const snapshot = snapshotRoot(root);
    git(repo, "rm", "--cached", "tracked");
    writeFileSync(join(repo, "tracked"), "edited\n");
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: true, notExamined: 0 });
  });

  it("keeps restored content unverified when the full tree matches launch history", () => {
    writeFileSync(join(repo, "tracked"), "launch content\n");
    seedSuccessor(repo);
    const snapshot = snapshotRoot(root);
    writeFileSync(join(repo, "tracked"), "original\n");
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: false, notExamined: 0 });
  });

  it("verifies restored content with a changed executable bit when the full tree is absent from launch history and ancestry checks pass", () => {
    writeFileSync(join(repo, "tracked"), "launch content\n");
    seedSuccessor(repo);
    const snapshot = snapshotRoot(root);
    writeFileSync(join(repo, "tracked"), "original\n");
    chmodSync(join(repo, "tracked"), 0o755);
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: true, notExamined: 0 });
  });

  it("verifies restored content with a staged addition when the full tree is absent from launch history and ancestry checks pass", () => {
    writeFileSync(join(repo, "tracked"), "launch content\n");
    seedSuccessor(repo);
    const snapshot = snapshotRoot(root);
    writeFileSync(join(repo, "tracked"), "original\n");
    writeFileSync(join(repo, "added"), "added\n");
    git(repo, "add", "added");
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: true, notExamined: 0 });
  });

  it("verifies a working content edit without staging it", () => {
    const snapshot = snapshotRoot(root);
    writeFileSync(join(repo, "tracked"), "edited\n");
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: true, notExamined: 0 });
  });

  it("verifies working content in a renamed snapshot directory", () => {
    const snapshot = snapshotRoot(root);
    const renamed = join(root, "renamed");
    renameSync(repo, renamed);
    writeFileSync(join(renamed, "tracked"), "edited\n");
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: true, notExamined: 0 });
  });

  it("verifies a content edit in a 3,001-commit clone within 2 seconds without ls-tree", () => {
    const commits = Array.from({ length: 3_001 }, (_, index) => {
      const content = `history ${index}\n`;
      return `blob\nmark :${index + 1}\ndata ${Buffer.byteLength(content)}\n${content}commit refs/heads/history\ncommitter Test <test@example.invalid> 1700000000 +0000\ndata 7\nfixture\nM 100644 :${index + 1} tracked\n\n`;
    });
    execFileSync("git", ["fast-import", "--quiet"], {
      cwd: repo,
      env: gitEnv,
      input: commits.join(""),
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 10_000,
    });
    git(repo, "reset", "--hard", "history");
    const clone = join(root, "cloned");
    git(root, "clone", "--quiet", "--no-local", repo, clone);
    rmSync(repo, { recursive: true, force: true });
    renameSync(clone, repo);
    expect(git(repo, "rev-list", "--count", "HEAD")).toBe("3001");
    const snapshot = snapshotRoot(root);
    const launch = snapshot.trees.get("alpha");
    expect(launch?.kind).toBe("known");
    if (launch?.kind !== "known") throw new Error("clone snapshot is unavailable");
    expect(launch.launchTrees.size).toBe(3_001);
    writeFileSync(join(repo, "tracked"), "edited\n");
    const spawn = childProcess.spawnSync;
    const probe = spyOn(childProcess, "spawnSync").mockImplementation((...args) => spawn(...args));
    try {
      const start = performance.now();
      const evidence = checkWorkRootEditEvidence(snapshot);
      const elapsed = performance.now() - start;
      const gitCalls = probe.mock.calls.filter(([file]) => file === "git");
      expect(evidence).toEqual({ verified: true, notExamined: 0 });
      expect(gitCalls.length).toBeGreaterThan(0);
      expect(gitCalls.filter(([, args]) => (args as string[]).includes("ls-tree"))).toHaveLength(0);
      expect(elapsed).toBeLessThan(2_000);
    } finally {
      probe.mockRestore();
    }
  }, 20_000);

  const seedClonedEightCommits = (): string[] => {
    const source = mkdtempSync(join(tmpdir(), "bob-history-source-"));
    try {
      git(source, "init", "--quiet");
      const trees: string[] = [];
      for (let index = 0; index < 8; index++) {
        writeFileSync(join(source, "tracked"), `history ${index}\n`);
        git(source, "add", ".");
        git(source, "commit", "--quiet", "-m", `fixture ${index}`);
        trees.push(git(source, "rev-parse", "HEAD^{tree}"));
      }
      writeFileSync(join(source, "tracked"), "history 4\n");
      commit(source);
      rmSync(repo, { recursive: true, force: true });
      git(root, "clone", "--quiet", "--no-local", source, repo);
      return trees;
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
  };

  it("credits a content edit in a clone past the launch commit limit", () => {
    const trees = seedClonedEightCommits();
    const snapshot = captureWorkRootSnapshot(root, { launchCommitLimit: 5 });
    if (!snapshot) throw new Error("fixture root could not be captured");
    const launch = snapshot.trees.get("alpha");
    expect(launch?.kind).toBe("known");
    if (launch?.kind !== "known") throw new Error("bounded snapshot is unavailable");
    expect(launch.historyBounded).toBe(true);
    expect(launch.launchTrees).toEqual(new Set(trees.slice(-4)));
    expect(launch.launchTrees.size).toBe(4);
    writeFileSync(join(repo, "tracked"), "edited\n");
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: true, notExamined: 0 });
  });

  it("refuses restoring a retained tree after a repeated tree at the commit cutoff", () => {
    const trees = seedClonedEightCommits();
    const snapshot = captureWorkRootSnapshot(root, { launchCommitLimit: 4 });
    if (!snapshot) throw new Error("fixture root could not be captured");
    const launch = snapshot.trees.get("alpha");
    expect(launch?.kind).toBe("known");
    if (launch?.kind !== "known") throw new Error("bounded snapshot is unavailable");
    expect(launch.historyBounded).toBe(true);
    expect(launch.launchTrees).toEqual(new Set(trees.slice(-4)));
    writeFileSync(join(repo, "tracked"), "history 5\n");
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: false, notExamined: 0 });
  });

  it("credits restoring an excluded tree after a repeated tree at the commit cutoff", () => {
    const trees = seedClonedEightCommits();
    const snapshot = captureWorkRootSnapshot(root, { launchCommitLimit: 5 });
    if (!snapshot) throw new Error("fixture root could not be captured");
    const launch = snapshot.trees.get("alpha");
    expect(launch?.kind).toBe("known");
    if (launch?.kind !== "known") throw new Error("bounded snapshot is unavailable");
    expect(launch.historyBounded).toBe(true);
    expect(launch.launchTrees).toEqual(new Set(trees.slice(-4)));
    writeFileSync(join(repo, "tracked"), "history 3\n");
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: true, notExamined: 0 });
  });

  it("refuses a change committed before the bounded launch snapshot", () => {
    seedClonedEightCommits();
    writeFileSync(join(repo, "tracked"), "changed before launch\n");
    commit(repo);
    const snapshot = captureWorkRootSnapshot(root, { launchCommitLimit: 5 });
    if (!snapshot) throw new Error("fixture root could not be captured");
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: false, notExamined: 0 });
  });

  it("refuses restoring the last retained tree in the bounded launch window", () => {
    const trees = seedClonedEightCommits();
    const snapshot = captureWorkRootSnapshot(root, { launchCommitLimit: 6 });
    if (!snapshot) throw new Error("fixture root could not be captured");
    const launch = snapshot.trees.get("alpha");
    if (launch?.kind !== "known") throw new Error("bounded snapshot is unavailable");
    expect(launch.launchTrees.has(trees[3] ?? "")).toBe(true);
    writeFileSync(join(repo, "tracked"), "history 3\n");
    commit(repo);
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: false, notExamined: 0 });
  });

  it("credits restoring the first excluded tree beyond the bounded launch window", () => {
    const trees = seedClonedEightCommits();
    const snapshot = captureWorkRootSnapshot(root, { launchCommitLimit: 6 });
    if (!snapshot) throw new Error("fixture root could not be captured");
    const launch = snapshot.trees.get("alpha");
    if (launch?.kind !== "known") throw new Error("bounded snapshot is unavailable");
    expect(launch.launchTrees.has(trees[2] ?? "")).toBe(false);
    writeFileSync(join(repo, "tracked"), "history 2\n");
    commit(repo);
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: true, notExamined: 0 });
  });

  it("refuses unchanged content whose captured tree is absent from the bounded window", () => {
    seedClonedEightCommits();
    writeFileSync(join(repo, "tracked"), "dirty\n");
    const snapshot = captureWorkRootSnapshot(root, { launchCommitLimit: 5 });
    if (!snapshot) throw new Error("fixture root could not be captured");
    const launch = snapshot.trees.get("alpha");
    expect(launch?.kind).toBe("known");
    if (launch?.kind !== "known") throw new Error("bounded snapshot is unavailable");
    expect(launch.historyBounded).toBe(true);
    expect(launch.launchTrees.has(launch.tree)).toBe(false);
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: false, notExamined: 0 });
  });

  it("records an unknown clone when rev-list times out and refuses a following edit", () => {
    seedClonedEightCommits();
    const spawn = childProcess.spawnSync;
    let injected = 0;
    const probe = spyOn(childProcess, "spawnSync").mockImplementation((...args) => {
      const [file, argv] = args;
      if (file === "git" && Array.isArray(argv) && argv.includes("rev-list")) {
        injected++;
        return {
          error: Object.assign(new Error("git ETIMEDOUT"), { code: "ETIMEDOUT" }),
          status: null,
          signal: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          output: [],
          pid: 0,
        };
      }
      return spawn(...args);
    });
    try {
      const snapshot = captureWorkRootSnapshot(root, { launchCommitLimit: 5 });
      if (!snapshot) throw new Error("fixture root could not be captured");
      const launch = snapshot.trees.get("alpha");
      expect(injected).toBeGreaterThan(0);
      expect(launch?.kind).toBe("unknown");
      writeFileSync(join(repo, "tracked"), "edited\n");
      expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: false, notExamined: 0 });
    } finally {
      probe.mockRestore();
    }
  });

  it("verifies a content edit in a 10,001-commit clone within the bounded capture budget", () => {
    const commits = Array.from({ length: 10_001 }, (_, index) => {
      const content = `history ${index}\n`;
      return `blob\nmark :${index + 1}\ndata ${Buffer.byteLength(content)}\n${content}commit refs/heads/history\ncommitter Test <test@example.invalid> 1700000000 +0000\ndata 7\nfixture\nM 100644 :${index + 1} tracked\n\n`;
    });
    execFileSync("git", ["fast-import", "--quiet"], {
      cwd: repo,
      env: gitEnv,
      input: commits.join(""),
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 30_000,
    });
    git(repo, "reset", "--hard", "history");
    const clone = join(root, "cloned");
    git(root, "clone", "--quiet", "--no-local", repo, clone);
    rmSync(repo, { recursive: true, force: true });
    renameSync(clone, repo);
    expect(git(repo, "rev-list", "--count", "HEAD")).toBe("10001");
    const captureStart = performance.now();
    const snapshot = captureWorkRootSnapshot(root);
    const captureMs = performance.now() - captureStart;
    if (!snapshot) throw new Error("fixture root could not be captured");
    const launch = snapshot.trees.get("alpha");
    expect(launch?.kind).toBe("known");
    if (launch?.kind !== "known") throw new Error("clone snapshot is unavailable");
    expect(launch.historyBounded).toBe(true);
    expect(launch.launchTrees.size).toBe(10_000);
    writeFileSync(join(repo, "tracked"), "edited\n");
    const spawn = childProcess.spawnSync;
    const probe = spyOn(childProcess, "spawnSync").mockImplementation((...args) => spawn(...args));
    try {
      const start = performance.now();
      const evidence = checkWorkRootEditEvidence(snapshot);
      const elapsed = performance.now() - start;
      const gitCalls = probe.mock.calls.filter(([file]) => file === "git");
      expect(evidence).toEqual({ verified: true, notExamined: 0 });
      expect(gitCalls.filter(([, args]) => (args as string[]).includes("ls-tree"))).toHaveLength(0);
      expect(gitCalls.length).toBeLessThanOrEqual(20);
      expect(captureMs).toBeLessThan(2_000);
      expect(elapsed).toBeLessThan(1_000);
    } finally {
      probe.mockRestore();
    }
  }, 60_000);

  it("verifies a file untracked at capture and staged afterwards", () => {
    writeFileSync(join(repo, "late"), "late\n");
    const snapshot = snapshotRoot(root);
    git(repo, "add", "late");
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: true, notExamined: 0 });
  });

  it("verifies a staged addition on disk", () => {
    const snapshot = snapshotRoot(root);
    writeFileSync(join(repo, "added"), "added\n");
    git(repo, "add", "added");
    expect(checkWorkRootEditEvidence(snapshot)).toEqual({ verified: true, notExamined: 0 });
  });
});

describe("work root containment", () => {
  it("treats a repository anywhere as a member when work_root is /", () => {
    const base = mkdtempSync(join(tmpdir(), "bob-root-anywhere-"));
    try {
      const repo = join(base, "repo");
      init(repo);
      const state = captureRepositoryState(repo);
      expect(repositoryWithinWorkRoot(resolveWorkRoot("/"), state)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it.skipIf(!caseInsensitiveVolume)(
    "treats a case alias of the root spelling as a member (skipped on a case-sensitive test volume)",
    () => {
      const base = mkdtempSync(join(tmpdir(), "bob-root-alias-"));
      try {
        const actual = join(base, "WorkRoot");
        mkdirSync(actual);
        init(join(actual, "repo"));
        const alias = join(base, "workroot");
        expect(realpathSync.native(alias)).toBe(realpathSync.native(actual));
        const state = captureRepositoryState(join(actual, "repo"));
        expect(repositoryWithinWorkRoot(resolveWorkRoot(alias), state)).toBe(true);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
  );
});

describe("work_root config validation", () => {
  it("expands a leading ~/ and returns the absolute directory", () => {
    const home = mkdtempSync(join(tmpdir(), "bob-work-root-home-"));
    mkdirSync(join(home, "tasks"));
    try {
      expect(readWorkRoot("work_root: ~/tasks\n", home)).toBe(join(home, "tasks"));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses a relative path", () => {
    expect(() => readWorkRoot("work_root: relative/tasks\n")).toThrow(/absolute path/);
  });

  it("refuses a missing directory", () => {
    const missing = join(tmpdir(), `bob-work-root-missing-${process.pid}`);
    expect(() => readWorkRoot(`work_root: ${missing}\n`)).toThrow(/does not exist/);
  });

  it("refuses a path that is not a directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "bob-work-root-file-"));
    const file = join(dir, "tasks");
    writeFileSync(file, "not a directory\n");
    try {
      expect(() => readWorkRoot(`work_root: ${file}\n`)).toThrow(/not a directory/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("work-root edit credit without a usable content snapshot", () => {
  let agentsRoot: string;
  let cwd: string;

  const writeConfig = (workRoot: string) => {
    writeFileSync(
      join(agentsRoot, "builder", "bob.yaml"),
      [
        "agent:",
        "  id: builder",
        "  name: builder",
        "  role: builder-local",
        "provider:",
        "  name: anthropic",
        "  model: claude-sonnet-4-6",
        `work_root: ${workRoot}`,
        "tools:",
        "  allow:",
        "    - run",
        "",
      ].join("\n"),
    );
  };

  beforeEach(() => {
    agentsRoot = mkdtempSync(join(tmpdir(), "bob-work-root-"));
    cwd = join(agentsRoot, "builder", "work");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(agentsRoot, "builder", ".pi-agent"));
    writeFileSync(join(agentsRoot, "builder", "soul.md"), "Build the task.");
  });

  afterEach(() => rmSync(agentsRoot, { recursive: true, force: true }));

  const run = (
    calls: Call[],
    options: {
      explorationBudget?: number;
      requireEditOrBlocked?: boolean;
      hooks?: SessionHooks;
    } = {},
  ) =>
    runAgent({
      name: "builder",
      agentsRoot,
      prompt: "Edit the task repository.",
      explorationBudget: options.explorationBudget ?? 20,
      ...(options.requireEditOrBlocked === undefined
        ? {}
        : { requireEditOrBlocked: options.requireEditOrBlocked }),
      sessionFactory: async () => session(calls, options.hooks),
    });

  const modeOnly: Call = {
    toolName: "run",
    action: () => chmodSync(join(cwd, "tracked"), 0o755),
  };
  const nonProgress: Call = { toolName: "run", action: () => {} };

  const expectCompletionDenied = async (calls: Call[] = [modeOnly]) => {
    chmodSync(join(cwd, "tracked"), 0o644);
    const result = await run(calls, { requireEditOrBlocked: true });
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
  };

  const expectBudgetExhausted = async (calls: Call[] = [modeOnly, nonProgress]) => {
    chmodSync(join(cwd, "tracked"), 0o644);
    const result = await run(calls, { explorationBudget: 1 });
    expect(result.explorationBudgetExhausted).toEqual({ limit: 1, nonProgressCalls: 2 });
  };

  const coveredRepository = () => {
    init(cwd);
    writeConfig(join(agentsRoot, "builder"));
  };

  it("denies credit when the repository is past the child cap", async () => {
    init(cwd);
    for (let index = 0; index < WORK_ROOT_MAX_CHILD_DIRECTORIES - 1; index++)
      mkdirSync(join(agentsRoot, "builder", `aaa${String(index).padStart(3, "0")}`));
    writeConfig(join(agentsRoot, "builder"));
    await expectCompletionDenied();
    await expectBudgetExhausted();
  }, 60_000);

  it("denies credit when the repository has no commit at launch", async () => {
    mkdirSync(cwd, { recursive: true });
    git(cwd, "init", "--quiet");
    writeFileSync(join(cwd, "tracked"), "original\n");
    git(cwd, "add", "tracked");
    writeConfig(join(agentsRoot, "builder"));
    await expectCompletionDenied();
    await expectBudgetExhausted();
  }, 30_000);

  it("denies credit when the repository is nested below a direct child", async () => {
    init(cwd);
    writeConfig(agentsRoot);
    await expectCompletionDenied();
    await expectBudgetExhausted();
  }, 30_000);

  it("denies repository-evidence credit when the declared root does not resolve at launch", async () => {
    init(cwd);
    const target = join(agentsRoot, "work-root-target");
    mkdirSync(target);
    const link = join(agentsRoot, "work-root-link");
    symlinkSync(target, link, "dir");
    writeConfig(link);
    const realCapture = editEvidence.captureRepositoryState;
    let removed = false;
    const captureSpy = spyOn(editEvidence, "captureRepositoryState").mockImplementation(
      (...args) => {
        if (!removed) {
          removed = true;
          rmSync(link, { force: true });
        }
        return realCapture(...args);
      },
    );
    const contentEdit: Call = {
      toolName: "run",
      action: () => writeFileSync(join(cwd, "tracked"), "changed\n"),
    };
    try {
      await expectCompletionDenied([contentEdit]);
      expect(removed).toBe(true);

      writeFileSync(join(cwd, "tracked"), "original\n");
      rmSync(link, { force: true });
      symlinkSync(target, link, "dir");
      removed = false;
      await expectBudgetExhausted([contentEdit, nonProgress]);
      expect(removed).toBe(true);
    } finally {
      captureSpy.mockRestore();
    }
  }, 30_000);

  it("denies repository-evidence completion credit when the launch root does not resolve although it appears before the command", async () => {
    writeFileSync(join(cwd, "tracked"), "original\n");
    const target = join(agentsRoot, "work-root-target");
    mkdirSync(target);
    const repo = join(target, "alpha");
    init(repo);
    const link = join(agentsRoot, "work-root-link");
    symlinkSync(target, link, "dir");
    writeConfig(link);
    const realResolve = editEvidence.resolveWorkRoot;
    const resolveSpy = spyOn(editEvidence, "resolveWorkRoot").mockImplementation((root) => {
      rmSync(link, { force: true });
      const resolved = realResolve(root);
      symlinkSync(target, link, "dir");
      return resolved;
    });
    const snapshotSpy = spyOn(editEvidence, "captureWorkRootSnapshot");
    try {
      await expectCompletionDenied([
        {
          toolName: "run",
          action: () => {
            writeFileSync(join(repo, "tracked"), "edited\n");
            seedSuccessor(repo);
          },
        },
      ]);
      expect(snapshotSpy).not.toHaveBeenCalled();
    } finally {
      snapshotSpy.mockRestore();
      resolveSpy.mockRestore();
    }
  }, 30_000);

  it("does not reset the budget on repository evidence for an edit in a root that appears after launch", async () => {
    writeFileSync(join(cwd, "tracked"), "original\n");
    const target = join(agentsRoot, "work-root-target");
    mkdirSync(target);
    const repo = join(target, "alpha");
    init(repo);
    const link = join(agentsRoot, "work-root-link");
    symlinkSync(target, link, "dir");
    writeConfig(link);
    const realCapture = editEvidence.captureRepositoryState;
    let removed = false;
    const captureSpy = spyOn(editEvidence, "captureRepositoryState").mockImplementation(
      (...args) => {
        if (!removed) {
          removed = true;
          rmSync(link, { force: true });
        }
        return realCapture(...args);
      },
    );
    const snapshotSpy = spyOn(editEvidence, "captureWorkRootSnapshot");
    try {
      await expectBudgetExhausted([
        { toolName: "run", action: () => symlinkSync(target, link, "dir") },
        {
          toolName: "run",
          action: () => {
            writeFileSync(join(repo, "tracked"), "edited\n");
            seedSuccessor(repo);
          },
        },
      ]);
      expect(removed).toBe(true);
      expect(snapshotSpy).not.toHaveBeenCalled();
    } finally {
      snapshotSpy.mockRestore();
      captureSpy.mockRestore();
    }
  }, 30_000);

  it("denies completion credit for an edit under a new target of the configured work_root symlink after launch", async () => {
    writeFileSync(join(cwd, "tracked"), "original\n");
    const first = join(agentsRoot, "work-root-first");
    const second = join(agentsRoot, "work-root-second");
    mkdirSync(first);
    init(join(first, "alpha"));
    const link = join(agentsRoot, "work-root-link");
    symlinkSync(first, link, "dir");
    writeConfig(link);
    await expectCompletionDenied([
      {
        toolName: "run",
        action: () => {
          rmSync(link, { force: true });
          mkdirSync(second);
          const repo = join(second, "z-new");
          mkdirSync(repo);
          git(repo, "init", "--quiet");
          writeFileSync(join(repo, "tracked"), "edited\n");
          commit(repo);
          symlinkSync(second, link, "dir");
        },
      },
    ]);
  }, 30_000);

  it("does not reset the budget for an edit under a new target of the configured work_root symlink after launch", async () => {
    writeFileSync(join(cwd, "tracked"), "original\n");
    const first = join(agentsRoot, "work-root-first");
    const second = join(agentsRoot, "work-root-second");
    mkdirSync(first);
    init(join(first, "alpha"));
    const link = join(agentsRoot, "work-root-link");
    symlinkSync(first, link, "dir");
    writeConfig(link);
    await expectBudgetExhausted([
      {
        toolName: "run",
        action: () => {
          rmSync(link, { force: true });
          mkdirSync(second);
          const repo = join(second, "z-new");
          mkdirSync(repo);
          git(repo, "init", "--quiet");
          writeFileSync(join(repo, "tracked"), "edited\n");
          commit(repo);
          symlinkSync(second, link, "dir");
        },
      },
      {
        toolName: "run",
        action: () => writeFileSync(join(second, "z-new", "tracked"), "edited again\n"),
      },
    ]);
  }, 30_000);

  it("skips the separate cwd repository capture at tool end when work_root covers the repository", async () => {
    coveredRepository();
    let inToolEnd = false;
    let endCaptures = 0;
    const realCapture = editEvidence.captureRepositoryState;
    const captureSpy = spyOn(editEvidence, "captureRepositoryState").mockImplementation(
      (...args) => {
        if (inToolEnd) endCaptures += 1;
        return realCapture(...args);
      },
    );
    try {
      const result = await run([nonProgress], {
        requireEditOrBlocked: false,
        hooks: { onToolEnd: (phase) => (inToolEnd = phase === "before") },
      });
      expect(result.exitCode).toBe(0);
      expect(endCaptures).toBe(0);
    } finally {
      captureSpy.mockRestore();
    }
  }, 30_000);

  it("denies credit when the work-root HEAD probe fails during the call", async () => {
    coveredRepository();
    const spawn = childProcess.spawnSync;
    let duringCall = false;
    let workRootHeadProbes = 0;
    const probe = spyOn(childProcess, "spawnSync").mockImplementation((...args) => {
      if (
        duringCall &&
        args[0] === "git" &&
        Array.isArray(args[1]) &&
        args[1].includes("HEAD^{commit}") &&
        args[1].some((arg) => typeof arg === "string" && arg.startsWith("--work-tree="))
      ) {
        workRootHeadProbes += 1;
        throw new Error("work-root HEAD probe unavailable");
      }
      return spawn(...args);
    });
    try {
      await expectCompletionDenied([
        {
          toolName: "run",
          action: () => {
            duringCall = true;
            chmodSync(join(cwd, "tracked"), 0o755);
          },
        },
      ]);
      expect(workRootHeadProbes).toBeGreaterThan(0);
      duringCall = false;
      workRootHeadProbes = 0;
      await expectBudgetExhausted([
        {
          toolName: "run",
          action: () => {
            duringCall = true;
            chmodSync(join(cwd, "tracked"), 0o755);
          },
        },
        nonProgress,
      ]);
      expect(workRootHeadProbes).toBeGreaterThan(0);
    } finally {
      probe.mockRestore();
    }
  }, 30_000);

  it("denies credit when the work-root snapshot is undefined while cwd evidence is intact", async () => {
    coveredRepository();
    const captureSpy = spyOn(editEvidence, "captureWorkRootSnapshot").mockReturnValue(undefined);
    try {
      await expectCompletionDenied();
      expect(statSync(join(cwd, "tracked")).mode & 0o111).toBe(0o111);
      chmodSync(join(cwd, "tracked"), 0o644);
      await expectBudgetExhausted();
      expect(statSync(join(cwd, "tracked")).mode & 0o111).toBe(0o111);
      expect(captureSpy).toHaveBeenCalled();
    } finally {
      captureSpy.mockRestore();
    }
  }, 30_000);

  it("denies credit when the repository canonicalization fails and the work-root snapshot is unavailable", async () => {
    coveredRepository();
    let canonicalizationFaults = 0;
    const captureSpy = spyOn(editEvidence, "captureWorkRootSnapshot").mockReturnValue(undefined);
    const canonicalizeSpy = spyOn(
      editEvidence,
      "canonicalizeRepositoryWorkTree",
    ).mockImplementation(() => {
      canonicalizationFaults += 1;
      throw new Error("repository canonicalization unavailable");
    });
    try {
      await expectCompletionDenied();
      expect(canonicalizationFaults).toBeGreaterThan(0);
      expect(statSync(join(cwd, "tracked")).mode & 0o111).toBe(0o111);
      chmodSync(join(cwd, "tracked"), 0o644);
      await expectBudgetExhausted();
      expect(statSync(join(cwd, "tracked")).mode & 0o111).toBe(0o111);
      expect(captureSpy).toHaveBeenCalled();
    } finally {
      canonicalizeSpy.mockRestore();
      captureSpy.mockRestore();
    }
  }, 30_000);

  it("computes launch membership before the work-root snapshot is captured", async () => {
    init(cwd);
    const link = join(agentsRoot, "work-root-link");
    const target = join(agentsRoot, "builder");
    const attach = () => {
      rmSync(link, { force: true });
      symlinkSync(target, link, "dir");
    };
    const detachDuringCapture = () =>
      spyOn(editEvidence, "captureWorkRootSnapshot").mockImplementation(() => {
        rmSync(link, { force: true });
        return undefined;
      });

    const membershipSpy = spyOn(editEvidence, "repositoryWithinWorkRoot");
    const membershipPrecedesCapture = (captureSpy: ReturnType<typeof detachDuringCapture>) => {
      expect(membershipSpy).toHaveBeenCalledTimes(1);
      expect(captureSpy).toHaveBeenCalled();
      expect(membershipSpy.mock.invocationCallOrder[0]).toBeLessThan(
        captureSpy.mock.invocationCallOrder[0] ?? 0,
      );
    };

    try {
      attach();
      writeConfig(link);
      let captureSpy = detachDuringCapture();
      try {
        await expectCompletionDenied();
        membershipPrecedesCapture(captureSpy);
      } finally {
        captureSpy.mockRestore();
      }

      attach();
      membershipSpy.mockClear();
      captureSpy = detachDuringCapture();
      try {
        await expectBudgetExhausted();
        membershipPrecedesCapture(captureSpy);
      } finally {
        captureSpy.mockRestore();
      }
    } finally {
      membershipSpy.mockRestore();
    }
  }, 30_000);

  it.each(["removed", "retargeted"])(
    "denies credit when the declared root symlink is %s after launch",
    async (change) => {
      init(cwd);
      const link = join(agentsRoot, "work-root-link");
      const target = join(agentsRoot, "builder");
      symlinkSync(target, link, "dir");
      writeConfig(link);
      const otherRoot = join(agentsRoot, "other-root");
      mkdirSync(otherRoot);
      const detach = (): Call => ({
        toolName: "run",
        action: () => {
          rmSync(link, { force: true });
          if (change === "retargeted") symlinkSync(otherRoot, link, "dir");
          chmodSync(join(cwd, "tracked"), 0o755);
        },
      });
      await expectCompletionDenied([detach()]);
      rmSync(link, { force: true });
      symlinkSync(target, link, "dir");
      await expectBudgetExhausted([detach(), nonProgress]);
    },
    30_000,
  );

  it("denies credit for a mode-only change when work_root is the repository top level", async () => {
    init(cwd);
    writeConfig(cwd);
    await expectCompletionDenied();
    await expectBudgetExhausted();
  }, 30_000);

  it("credits a mode-only change when cwd is inside the declared root but the repository top level is above it", async () => {
    writeFileSync(join(cwd, "tracked"), "original\n");
    init(agentsRoot);
    writeConfig(join(agentsRoot, "builder"));
    chmodSync(join(cwd, "tracked"), 0o644);
    const completion = await run([modeOnly], { requireEditOrBlocked: true });
    expect(completion.exitCode).toBe(0);
    expect(completion.noEditNoBlocked).toBeUndefined();
    expect(statSync(join(cwd, "tracked")).mode & 0o111).toBe(0o111);
    chmodSync(join(cwd, "tracked"), 0o644);
    const budget = await run([modeOnly, nonProgress], { explorationBudget: 1 });
    expect(budget.explorationBudgetExhausted).toBeUndefined();
    expect(budget.exitCode).toBe(0);
  }, 30_000);

  it("credits a content change in a covered repository", async () => {
    coveredRepository();
    const result = await run(
      [
        {
          toolName: "run",
          action: () => {
            writeFileSync(join(cwd, "tracked"), "edited\n");
            seedSuccessor(cwd);
          },
        },
      ],
      { requireEditOrBlocked: true },
    );
    expect(result.exitCode).toBe(0);
    expect(result.noEditNoBlocked).toBeUndefined();
  }, 30_000);
});
