import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionRuntime,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import * as editEvidence from "../../src/shell/edit-evidence.js";
import {
  EXPLORATION_INSTRUCTION,
  ExplorationBudgetDetector,
} from "../../src/shell/exploration-budget.js";
import { type RunSession, runAgent } from "../../src/shell/run.js";
import { createBobRuntimeFactory } from "../../src/shell/session.js";

let root: string;
let cwd: string;
let savedTmpdir: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-budget-session-"));
  savedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = join(root, "tmp");
  mkdirSync(process.env.TMPDIR);
  cwd = join(root, "builder", "work");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(root, "builder", ".pi-agent"));
  writeFileSync(
    join(root, "builder", "bob.yaml"),
    "agent:\n  id: builder\n  name: builder\n  role: builder-local\nprovider:\n  name: anthropic\n  model: claude-sonnet-4-6\n  context_window: 200000\ncapabilities:\n  - work\ntools:\n  allow:\n    - run\n",
  );
  writeFileSync(join(root, "builder", "soul.md"), "Build the task.");
  writeFileSync(join(cwd, "tracked"), "original\n");
  git("init", "--quiet");
  git("add", "tracked");
  seedCommit();
});
afterEach(() => {
  mock.restore();
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  rmSync(root, { recursive: true, force: true });
});

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    encoding: "utf8",
    stdio: "pipe",
    timeout: 5_000,
  }).trim();
}

function seedCommit(): void {
  const head = git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit-tree",
    git("write-tree"),
    "-m",
    "fixture",
  );
  git("reset", "--hard", head);
}

function commandsThenDone(commands: string[]) {
  let calls = 0;
  return (
    model: Model<string>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    const index = calls++;
    const command = commands[index];
    queueMicrotask(async () => {
      const message = {
        role: "assistant" as const,
        content:
          command === undefined
            ? [{ type: "text" as const, text: "DONE: changed tracked." }]
            : [
                {
                  type: "toolCall" as const,
                  id: `call-${index}`,
                  name: "run",
                  arguments: { command, timeout_s: 2 },
                },
              ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: (command === undefined ? "stop" : "toolUse") as "stop" | "toolUse",
        timestamp: Date.now(),
      };
      try {
        await options?.onPayload?.(
          {
            model: model.id,
            system: [{ type: "text", text: getCurrentSystemPrompt(context.messages) }],
            messages: context.messages.filter((m) => m.role !== "system"),
          },
          model,
        );
        stream.push({ type: "start", partial: { ...message, content: [] } as never });
        stream.push({ type: "done", reason: message.stopReason, message: message as never });
        stream.end(message as never);
      } catch (error) {
        const failed = {
          ...message,
          content: [],
          stopReason: "error" as const,
          errorMessage: String(error),
        };
        stream.push({ type: "error", reason: "error", error: failed as never });
        stream.end(failed as never);
      }
    });
    return stream;
  };
}

function cloneRepo(target: string): void {
  execFileSync("git", ["clone", "--quiet", "--no-hardlinks", cwd, target], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    stdio: "pipe",
    timeout: 5_000,
  });
}

interface SessionTrace {
  starts: Array<{ id: string; toolName: string }>;
  ends: Array<{ id: string; isError: unknown; details: Record<string, unknown> }>;
  steers: Array<{ text: string; atCallId: string | undefined }>;
  abortedAt: string | undefined;
}

function declareWorkRoot(workRoot: string): void {
  const yamlPath = join(root, "builder", "bob.yaml");
  writeFileSync(yamlPath, `${readFileSync(yamlPath, "utf8")}work_root: ${workRoot}\n`);
}

async function runBudgetSession(
  commands: string[],
  budget: number,
  options: {
    workRoot?: string;
    requireEditOrBlocked?: boolean;
    prepareSession?: () => void;
    trace?: SessionTrace;
  } = {},
) {
  if (options.workRoot !== undefined) declareWorkRoot(options.workRoot);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(root, "builder", ".pi-agent", "auth.json"),
    modelsPath: null,
  });
  modelRuntime.registerProvider("bob-budget-stub", {
    name: "Stub",
    apiKey: "stub-key",
    api: "bob-budget-stub-api",
    baseUrl: "http://localhost:0",
    streamSimple: commandsThenDone(commands),
    models: [
      {
        id: "claude-sonnet-4-6",
        name: "Stub",
        api: "bob-budget-stub-api",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 4096,
      },
    ],
  });
  let runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>> | undefined;
  try {
    return await runAgent({
      name: "builder",
      agentsRoot: root,
      prompt: "Edit tracked.",
      explorationBudget: budget,
      ...(options.requireEditOrBlocked !== undefined
        ? { requireEditOrBlocked: options.requireEditOrBlocked }
        : {}),
      wallClockMs: 30_000,
      noProgressMs: 30_000,
      turnTimeoutMs: 10_000,
      sessionFactory: async (config) => {
        const factory = createBobRuntimeFactory({
          config: {
            ...config,
            provider: "bob-budget-stub",
            providerRecord: undefined,
            modelLimits: {
              provider: "bob-budget-stub",
              model: config.model,
              contextWindow: 200_000,
            },
          },
          policy: {
            tools: config.tools,
            excludeTools: config.excludeTools,
            resident: false,
            allowResidentShell: false,
          },
          deps: {
            log: (message) => {
              throw new Error(message);
            },
            exit: (code) => {
              throw new Error(`Unexpected exit ${code}`);
            },
          },
          modelRuntime,
        });
        runtime = await createAgentSessionRuntime(factory, {
          cwd,
          agentDir: config.piAgentDir,
          sessionManager: SessionManager.inMemory(cwd),
        });
        expect(runtime.session.getActiveToolNames()).toEqual(["run"]);
        options.prepareSession?.();
        if (options.trace !== undefined) {
          const trace = options.trace;
          runtime.session.subscribe((event) => {
            if (event.type === "tool_execution_start")
              trace.starts.push({ id: String(event.toolCallId), toolName: String(event.toolName) });
            if (event.type === "tool_execution_end")
              trace.ends.push({
                id: String(event.toolCallId),
                isError: event.isError,
                details: (event.result.details ?? {}) as Record<string, unknown>,
              });
          });
          const steer = runtime.session.steer.bind(runtime.session);
          runtime.session.steer = async (text: string) => {
            trace.steers.push({ text, atCallId: trace.starts.at(-1)?.id });
            return steer(text);
          };
          const abort = runtime.session.abort.bind(runtime.session);
          runtime.session.abort = async () => {
            trace.abortedAt = trace.starts.at(-1)?.id;
            await abort();
          };
        }
        return runtime.session as unknown as RunSession;
      },
    });
  } finally {
    await runtime?.dispose();
  }
}

describe("exploration budget and completion evidence", () => {
  describe.each(["exploration", "completion"])("%s for working-tree paths", (gate) => {
    it.each([
      "staged addition",
      "committed addition",
      "index removal",
      "no work root",
      "index-only addition",
      "untracked addition",
    ])(
      "checks a %s through the session",
      async (change) => {
        const trace: SessionTrace = { starts: [], ends: [], steers: [], abortedAt: undefined };
        const object = git("rev-parse", "HEAD:tracked");
        const commands = {
          "staged addition": "printf new > added.txt && git add added.txt",
          "committed addition":
            "printf new > added.txt && git add added.txt && git -c user.name=Test -c user.email=test@example.invalid commit --quiet -m addition",
          "index removal": "git rm --cached tracked",
          "no work root": "printf new > added.txt && git add added.txt",
          "index-only addition": `git update-index --add --cacheinfo 100644,${object},added.txt`,
          "untracked addition": "printf new > added.txt",
        };
        const credits = ["staged addition", "committed addition", "no work root"].includes(change);
        const command = commands[change as keyof typeof commands];
        const result = await runBudgetSession(
          gate === "completion" ? [command] : [command, "printf read"],
          gate === "completion" ? 10 : 1,
          {
            workRoot: change === "no work root" ? undefined : join(root, "builder"),
            requireEditOrBlocked: gate === "completion",
            trace,
          },
        );
        expect(trace.ends[0]).toMatchObject({
          isError: false,
          details: { outcome: "exited", exit_code: 0 },
        });
        expect(readFileSync(join(cwd, "tracked"), "utf8")).toBe("original\n");
        if (change === "index-only addition") {
          expect(() => statSync(join(cwd, "added.txt"))).toThrow("ENOENT");
          expect(git("ls-files", "--stage", "added.txt")).toContain(object);
        } else if (change === "index removal") {
          expect(git("ls-files", "tracked")).toBe("");
        } else {
          expect(readFileSync(join(cwd, "added.txt"), "utf8")).toBe("new");
          if (change === "untracked addition") expect(git("ls-files", "added.txt")).toBe("");
          else expect(git("ls-files", "added.txt")).toBe("added.txt");
          if (change === "committed addition") expect(git("show", "HEAD:added.txt")).toBe("new");
        }
        expect(result.exitCode).toBe(credits ? 0 : 1);
        if (gate === "completion") {
          expect(result.explorationBudgetExhausted).toBeUndefined();
          expect(result.noEditNoBlocked).toBe(credits ? undefined : true);
        } else if (credits) {
          expect(result.explorationBudgetExhausted).toBeUndefined();
        } else {
          expect(result.explorationBudgetExhausted).toEqual({ limit: 1, nonProgressCalls: 2 });
        }
      },
      20_000,
    );

    it.each(["deinit", "init"])(
      "leaves submodule %s unverified through the session",
      async (change) => {
        const source = join(cwd, ".git", "child-source");
        cloneRepo(source);
        git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "child");
        seedCommit();
        if (change === "init") git("submodule", "deinit", "--force", "child");
        const index = git("ls-files", "--stage");
        const trace: SessionTrace = { starts: [], ends: [], steers: [], abortedAt: undefined };
        const command =
          change === "deinit"
            ? "git submodule deinit --force child"
            : "git -c protocol.file.allow=always submodule update --init child";
        const result = await runBudgetSession(
          gate === "completion" ? [command] : [command, "printf read"],
          gate === "completion" ? 10 : 1,
          { workRoot: join(root, "builder"), requireEditOrBlocked: gate === "completion", trace },
        );
        expect(trace.ends[0]).toMatchObject({
          isError: false,
          details: { outcome: "exited", exit_code: 0 },
        });
        expect(git("ls-files", "--stage")).toBe(index);
        if (change === "deinit")
          expect(() => statSync(join(cwd, "child", "tracked"))).toThrow("ENOENT");
        else expect(readFileSync(join(cwd, "child", "tracked"), "utf8")).toBe("original\n");
        expect(result.exitCode).toBe(1);
        if (gate === "completion") {
          expect(result.explorationBudgetExhausted).toBeUndefined();
          expect(result.noEditNoBlocked).toBe(true);
        } else {
          expect(result.explorationBudgetExhausted).toEqual({ limit: 1, nonProgressCalls: 2 });
        }
      },
      20_000,
    );
  });

  it("refuses completion for a mode-only change when work_root covers cwd", async () => {
    const trace: SessionTrace = { starts: [], ends: [], steers: [], abortedAt: undefined };
    const result = await runBudgetSession(["chmod 0755 tracked"], 10, {
      workRoot: join(root, "builder"),
      requireEditOrBlocked: true,
      trace,
    });
    expect(trace.ends).toHaveLength(1);
    expect(trace.ends[0]).toMatchObject({
      isError: false,
      details: { outcome: "exited", exit_code: 0 },
    });
    expect(statSync(join(cwd, "tracked")).mode & 0o111).toBe(0o111);
    expect(readFileSync(join(cwd, "tracked"), "utf8")).toBe("original\n");
    expect(result.explorationBudgetExhausted).toBeUndefined();
    expect(result.exitCode).toBe(1);
    expect(result.noEditNoBlocked).toBe(true);
  }, 20_000);

  it("accepts completion for a cwd edit when work_root covers a distinct repository", async () => {
    const workRoot = join(root, "work-root");
    mkdirSync(workRoot);
    cloneRepo(join(workRoot, "alpha"));
    const trace: SessionTrace = { starts: [], ends: [], steers: [], abortedAt: undefined };
    const result = await runBudgetSession(["printf 'edited\\n' > tracked"], 10, {
      workRoot,
      requireEditOrBlocked: true,
      trace,
    });
    expect(trace.ends).toHaveLength(1);
    expect(trace.ends[0]).toMatchObject({
      isError: false,
      details: { outcome: "exited", exit_code: 0 },
    });
    expect(readFileSync(join(cwd, "tracked"), "utf8")).toBe("edited\n");
    expect(result.explorationBudgetExhausted).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.noEditNoBlocked).toBeUndefined();
  }, 20_000);

  it("keeps counting a mode-only change when work_root covers cwd", async () => {
    const trace: SessionTrace = { starts: [], ends: [], steers: [], abortedAt: undefined };
    const result = await runBudgetSession(["chmod 0755 tracked", "printf 'read-only\\n'"], 1, {
      workRoot: join(root, "builder"),
      trace,
    });
    expect(trace.ends[0]).toMatchObject({
      isError: false,
      details: { outcome: "exited", exit_code: 0 },
    });
    expect(statSync(join(cwd, "tracked")).mode & 0o111).toBe(0o111);
    expect(readFileSync(join(cwd, "tracked"), "utf8")).toBe("original\n");
    expect(result.explorationBudgetExhausted).toEqual({ limit: 1, nonProgressCalls: 2 });
    expect(result.exitCode).toBe(1);
  }, 20_000);

  it("credits a cwd edit when work_root covers a distinct repository", async () => {
    const workRoot = join(root, "work-root");
    mkdirSync(workRoot);
    cloneRepo(join(workRoot, "alpha"));
    const result = await runBudgetSession(
      ["printf 'edited\\n' > tracked", "printf 'read-only\\n'"],
      1,
      { workRoot, requireEditOrBlocked: false },
    );
    expect(readFileSync(join(cwd, "tracked"), "utf8")).toBe("edited\n");
    expect(result.explorationBudgetExhausted).toBeUndefined();
    expect(result.exitCode).toBe(0);
  }, 20_000);

  it.each(["edit", "pending"])(
    "handles a limiting %s command",
    async (kind) => {
      const launchHead = git("rev-parse", "HEAD");
      const edit =
        "printf 'during-call edit\\n' > tracked && git add tracked && git -c user.name=Test -c user.email=test@example.invalid commit --quiet -m edit";
      const modelRuntime = await ModelRuntime.create({
        authPath: join(root, "builder", ".pi-agent", "auth.json"),
        modelsPath: null,
      });
      modelRuntime.registerProvider("bob-budget-stub", {
        name: "Stub",
        apiKey: "stub-key",
        api: "bob-budget-stub-api",
        baseUrl: "http://localhost:0",
        streamSimple: commandsThenDone([
          "printf 'read-only\\n'",
          kind === "edit" ? edit : "sleep 5",
        ]),
        models: [
          {
            id: "claude-sonnet-4-6",
            name: "Stub",
            api: "bob-budget-stub-api",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 4096,
          },
        ],
      });
      let runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>> | undefined;
      const starts: string[] = [];
      const ends: Array<{ id: string; isError: boolean; details: Record<string, unknown> }> = [];
      let pendingAtAbort = false;
      try {
        const result = await runAgent({
          name: "builder",
          agentsRoot: root,
          prompt: "Edit tracked.",
          explorationBudget: 1,
          wallClockMs: 8_000,
          noProgressMs: 8_000,
          turnTimeoutMs: kind === "pending" ? 750 : 6_000,
          sessionFactory: async (config) => {
            const factory = createBobRuntimeFactory({
              config: {
                ...config,
                provider: "bob-budget-stub",
                providerRecord: undefined,
                modelLimits: {
                  provider: "bob-budget-stub",
                  model: config.model,
                  contextWindow: 200_000,
                },
              },
              policy: {
                tools: config.tools,
                excludeTools: config.excludeTools,
                resident: false,
                allowResidentShell: false,
              },
              deps: {
                log: (message) => {
                  throw new Error(message);
                },
                exit: (code) => {
                  throw new Error(`Unexpected exit ${code}`);
                },
              },
              modelRuntime,
            });
            runtime = await createAgentSessionRuntime(factory, {
              cwd,
              agentDir: config.piAgentDir,
              sessionManager: SessionManager.inMemory(cwd),
            });
            expect(runtime.session.getActiveToolNames()).toEqual(["run"]);
            runtime.session.subscribe((event) => {
              if (event.type === "tool_execution_start") starts.push(event.toolCallId);
              if (event.type === "tool_execution_end")
                ends.push({
                  id: event.toolCallId,
                  isError: event.isError,
                  details: (event.result.details ?? {}) as Record<string, unknown>,
                });
            });
            const session = runtime.session;
            const abort = session.abort.bind(session);
            session.abort = async () => {
              pendingAtAbort =
                starts.includes("call-1") && !ends.some((end) => end.id === "call-1");
              await abort();
            };
            return session as unknown as RunSession;
          },
        });
        expect(starts).toEqual(["call-0", "call-1"]);
        expect(ends[0]).toMatchObject({
          id: "call-0",
          isError: false,
          details: { outcome: "exited", exit_code: 0 },
        });
        if (kind === "edit") {
          expect(result.explorationBudgetExhausted).toBeUndefined();
          expect(result.exitCode).toBe(0);
          expect(result.aborted).toBeUndefined();
          expect(result.noEditNoBlocked).toBeUndefined();
          expect(ends[1]).toMatchObject({
            id: "call-1",
            isError: false,
            details: { outcome: "exited", exit_code: 0 },
          });
          expect(git("rev-parse", "HEAD")).not.toBe(launchHead);
          expect(readFileSync(join(cwd, "tracked"), "utf8")).toBe("during-call edit\n");
        } else {
          expect(pendingAtAbort).toBe(true);
          expect(result.exitCode).toBe(1);
          expect(result.aborted).toBe("turn_timeout");
          expect(git("rev-parse", "HEAD")).toBe(launchHead);
        }
      } finally {
        await runtime?.dispose();
      }
    },
    15_000,
  );

  it("resets the count for a tracked-file edit in a work-root clone", async () => {
    const workRoot = join(root, "work-root");
    mkdirSync(workRoot);
    const clone = join(workRoot, "alpha");
    cloneRepo(clone);
    const result = await runBudgetSession(
      [`cd "${clone}" && printf 'edited\\n' > tracked`, "printf 'read-only\\n'"],
      1,
      { workRoot },
    );
    expect(result.explorationBudgetExhausted).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(clone, "tracked"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(cwd, "tracked"), "utf8")).toBe("original\n");
  }, 20_000);

  it("resets the count for an edit to a file staged at the call snapshot", async () => {
    const workRoot = join(root, "work-root");
    mkdirSync(workRoot);
    const clone = join(workRoot, "alpha");
    cloneRepo(clone);
    writeFileSync(join(clone, "added.txt"), "staged\n");
    execFileSync("git", ["-C", clone, "add", "added.txt"], { stdio: "pipe" });
    const result = await runBudgetSession(
      [
        `cd "${clone}" && printf 'new\\n' > added.txt && git add added.txt`,
        "printf 'read-only\\n'",
      ],
      1,
      { workRoot },
    );
    expect(result.explorationBudgetExhausted).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(clone, "added.txt"), "utf8")).toBe("new\n");
  }, 20_000);

  it.each([
    ["working mode", "chmod 0755 tracked"],
    ["index removal", "git rm --cached tracked"],
    ["index mode", "git update-index --chmod=+x tracked"],
  ])(
    "keeps counting after a work-root %s change",
    async (_name, command) => {
      const workRoot = join(root, "work-root");
      mkdirSync(workRoot);
      const clone = join(workRoot, "alpha");
      cloneRepo(clone);
      const result = await runBudgetSession(
        [`cd "${clone}" && ${command}`, "printf 'read-only\\n'"],
        1,
        { workRoot },
      );
      expect(result.explorationBudgetExhausted).toEqual({ limit: 1, nonProgressCalls: 2 });
      expect(result.exitCode).toBe(1);
      expect(readFileSync(join(clone, "tracked"), "utf8")).toBe("original\n");
    },
    20_000,
  );

  it("keeps counting for restored work-root content when the full tree matches launch history", async () => {
    writeFileSync(join(cwd, "tracked"), "launch content\n");
    git("add", "tracked");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    const workRoot = join(root, "work-root");
    mkdirSync(workRoot);
    const clone = join(workRoot, "alpha");
    cloneRepo(clone);
    const result = await runBudgetSession(
      [`cd "${clone}" && printf 'original\\n' > tracked`, "printf 'read-only\\n'"],
      1,
      { workRoot },
    );
    expect(result.explorationBudgetExhausted).toEqual({ limit: 1, nonProgressCalls: 2 });
    expect(result.exitCode).toBe(1);
  }, 20_000);

  it("resets the count to zero after a qualifying edit at limit one", async () => {
    const workRoot = join(root, "work-root");
    mkdirSync(workRoot);
    const clone = join(workRoot, "alpha");
    cloneRepo(clone);
    const result = await runBudgetSession(
      [
        "printf 'read-only-1\\n'",
        `cd "${clone}" && printf 'edited\\n' > tracked`,
        "printf 'read-only-2\\n'",
      ],
      1,
      { workRoot },
    );
    expect(result.explorationBudgetExhausted).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(clone, "tracked"), "utf8")).toBe("edited\n");
  }, 30_000);

  it("keeps counting after one work-root edit and exhausts at twice the limit", async () => {
    const workRoot = join(root, "work-root");
    mkdirSync(workRoot);
    const clone = join(workRoot, "alpha");
    cloneRepo(clone);
    const trace: SessionTrace = { starts: [], ends: [], steers: [], abortedAt: undefined };
    const result = await runBudgetSession(
      [
        `cd "${clone}" && printf 'edited\\n' > tracked`,
        "printf 'read-only-1\\n'",
        "printf 'read-only-2\\n'",
        "printf 'read-only-3\\n'",
        "printf 'read-only-4\\n'",
      ],
      2,
      { workRoot, trace },
    );
    expect(trace.starts.map((start) => start.id)).toEqual([
      "call-0",
      "call-1",
      "call-2",
      "call-3",
      "call-4",
    ]);
    expect(trace.ends.map((end) => end.id)).toEqual([
      "call-0",
      "call-1",
      "call-2",
      "call-3",
      "call-4",
    ]);
    expect(trace.ends[0]).toMatchObject({
      id: "call-0",
      isError: false,
      details: { outcome: "exited", exit_code: 0 },
    });
    expect(readFileSync(join(clone, "tracked"), "utf8")).toBe("edited\n");
    expect(trace.steers).toEqual([{ text: EXPLORATION_INSTRUCTION, atCallId: "call-2" }]);
    expect(trace.abortedAt).toBe("call-4");
    expect(result.explorationBudgetExhausted).toEqual({ limit: 2, nonProgressCalls: 4 });
    expect(result.exitCode).toBe(1);
  }, 30_000);

  it("does not credit a sibling-clone edit when work_root is absent", async () => {
    const sibling = join(root, "builder", "sibling");
    cloneRepo(sibling);
    const captureSpy = spyOn(editEvidence, "captureWorkRootSnapshot");
    const result = await runBudgetSession(
      [`cd "${sibling}" && printf 'edited\\n' > tracked`, "printf 'read-only\\n'"],
      1,
    );
    expect(captureSpy).not.toHaveBeenCalled();
    expect(readFileSync(join(sibling, "tracked"), "utf8")).toBe("edited\n");
    expect(result.explorationBudgetExhausted).toEqual({ limit: 1, nonProgressCalls: 2 });
    expect(result.exitCode).toBe(1);
  }, 20_000);

  it("does not credit a work-root change made before the call started", async () => {
    const workRoot = join(root, "work-root");
    mkdirSync(workRoot);
    const clone = join(workRoot, "alpha");
    cloneRepo(clone);
    const result = await runBudgetSession(
      ["printf 'read-only-1\\n'", "printf 'read-only-2\\n'"],
      1,
      {
        workRoot,
        prepareSession: () => writeFileSync(join(clone, "tracked"), "edited before the call\n"),
      },
    );
    expect(result.explorationBudgetExhausted).toEqual({ limit: 1, nonProgressCalls: 2 });
    expect(result.exitCode).toBe(1);
  }, 20_000);

  it("credits the call that started on a clean clone when calls overlap", async () => {
    const workRoot = join(root, "work-root");
    mkdirSync(workRoot);
    const clone = join(workRoot, "alpha");
    cloneRepo(clone);
    declareWorkRoot(workRoot);
    type TestEvent = Record<string, unknown> & { type: string };
    const listeners: Array<(event: unknown) => void> = [];
    const starts: string[] = [];
    const ends: string[] = [];
    const emit = (event: TestEvent): void => {
      const id = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
      if (event.type === "tool_execution_start" && id !== undefined) starts.push(id);
      if (event.type === "tool_execution_end" && id !== undefined) ends.push(id);
      for (const listener of listeners) listener(event);
    };
    const runCall = (id: string, phase: "start" | "end"): TestEvent => ({
      type: `tool_execution_${phase}`,
      toolCallId: id,
      toolName: "run",
      args: { command: `true ${id}` },
      ...(phase === "end"
        ? { result: { content: [], details: { outcome: "exited", exit_code: 0 } }, isError: false }
        : {}),
    });
    const session: RunSession = {
      subscribe(listener) {
        listeners.push(listener);
        return () => {
          const i = listeners.indexOf(listener);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
      async prompt() {
        emit(runCall("call-a", "start"));
        writeFileSync(join(clone, "tracked"), "edited\n");
        emit(runCall("call-b", "start"));
        emit(runCall("call-a", "end"));
        emit(runCall("call-b", "end"));
        emit(runCall("call-c", "start"));
        emit(runCall("call-c", "end"));
        emit(runCall("call-d", "start"));
        emit(runCall("call-d", "end"));
      },
      async steer() {
        // The instruction is delivered; this fake needs no queue.
      },
      async abort() {
        // The script is synchronous, so there is no in-flight turn to stop.
      },
      dispose() {
        // no-op
      },
    };
    const checkSpy = spyOn(editEvidence, "checkWorkRootEditEvidence");
    const detectorSpy = spyOn(ExplorationBudgetDetector.prototype, "observeEnd");
    const result = await runAgent({
      name: "builder",
      agentsRoot: root,
      prompt: "Edit tracked.",
      explorationBudget: 1,
      wallClockMs: 30_000,
      noProgressMs: 30_000,
      turnTimeoutMs: 10_000,
      sessionFactory: async () => session,
    });
    expect(starts).toEqual(["call-a", "call-b", "call-c", "call-d"]);
    expect(ends).toEqual(["call-a", "call-b", "call-c", "call-d"]);
    expect(
      checkSpy.mock.results.map((entry) => (entry.value as { verified: boolean }).verified),
    ).toEqual([true, false, false, false]);
    expect(detectorSpy.mock.calls.map((call) => call[4])).toEqual([true, false, false, false]);
    expect(result.explorationBudgetExhausted).toEqual({ limit: 1, nonProgressCalls: 2 });
    expect(result.exitCode).toBe(1);
  }, 20_000);

  it("credits the snapshot of the call that started before the edit, not the call that ends first", async () => {
    const workRoot = join(root, "work-root");
    mkdirSync(workRoot);
    const clone = join(workRoot, "alpha");
    cloneRepo(clone);
    declareWorkRoot(workRoot);
    type TestEvent = Record<string, unknown> & { type: string };
    const listeners: Array<(event: unknown) => void> = [];
    const starts: string[] = [];
    const ends: string[] = [];
    const emit = (event: TestEvent): void => {
      const id = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
      if (event.type === "tool_execution_start" && id !== undefined) starts.push(id);
      if (event.type === "tool_execution_end" && id !== undefined) ends.push(id);
      for (const listener of listeners) listener(event);
    };
    const runCall = (id: string, phase: "start" | "end"): TestEvent => ({
      type: `tool_execution_${phase}`,
      toolCallId: id,
      toolName: "run",
      args: { command: `true ${id}` },
      ...(phase === "end"
        ? { result: { content: [], details: { outcome: "exited", exit_code: 0 } }, isError: false }
        : {}),
    });
    const session: RunSession = {
      subscribe(listener) {
        listeners.push(listener);
        return () => {
          const i = listeners.indexOf(listener);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
      async prompt() {
        emit(runCall("call-a", "start"));
        writeFileSync(join(clone, "tracked"), "edited\n");
        emit(runCall("call-b", "start"));
        emit(runCall("call-b", "end"));
        emit(runCall("call-a", "end"));
        for (const id of ["call-c", "call-d", "call-e", "call-f"]) {
          emit(runCall(id, "start"));
          emit(runCall(id, "end"));
        }
      },
      async steer() {
        // The instruction is delivered; this fake needs no queue.
      },
      async abort() {
        // The script is synchronous, so there is no in-flight turn to stop.
      },
      dispose() {
        // no-op
      },
    };
    const detectorSpy = spyOn(ExplorationBudgetDetector.prototype, "observeEnd");
    const result = await runAgent({
      name: "builder",
      agentsRoot: root,
      prompt: "Edit tracked.",
      explorationBudget: 2,
      wallClockMs: 30_000,
      noProgressMs: 30_000,
      turnTimeoutMs: 10_000,
      sessionFactory: async () => session,
    });
    expect(starts).toEqual(["call-a", "call-b", "call-c", "call-d", "call-e", "call-f"]);
    expect(ends).toEqual(["call-b", "call-a", "call-c", "call-d", "call-e", "call-f"]);
    expect(detectorSpy.mock.calls.slice(0, 2).map((call) => call[4])).toEqual([false, true]);
    expect(
      detectorSpy.mock.results.map(
        ({ value }) => (value as { nonProgressCalls: number }).nonProgressCalls,
      ),
    ).toEqual([2, 0, 1, 2, 3, 4]);
    expect(result.explorationBudgetExhausted).toEqual({ limit: 2, nonProgressCalls: 4 });
    expect(result.exitCode).toBe(1);
  }, 20_000);

  it("resets the count for a work-root edit without the completion gate", async () => {
    const workRoot = join(root, "work-root");
    mkdirSync(workRoot);
    const clone = join(workRoot, "alpha");
    cloneRepo(clone);
    rmSync(join(cwd, ".git"), { recursive: true, force: true });
    const result = await runBudgetSession(
      [`cd "${clone}" && printf 'edited\\n' > tracked`, "printf 'read-only\\n'"],
      1,
      { workRoot, requireEditOrBlocked: false },
    );
    expect(result.explorationBudgetExhausted).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(clone, "tracked"), "utf8")).toBe("edited\n");
  }, 30_000);
});
