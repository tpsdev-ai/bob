// bob#625 round 1: the trail through a REAL pi session with a scripted model.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  type RunSession,
  type RunSessionConfig,
  type RunSessionFactory,
  runAgent,
} from "../../src/shell/run.js";
import {
  assertTrailExtensionLoaded,
  createBobRuntimeFactory,
  installSessionBudget,
} from "../../src/shell/session.js";
import { auditTrail, formatReport, readTrail, runAudit } from "../../src/shell/trail/audit.js";
import { createTrailExtension } from "../../src/shell/trail/extension.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";
import { createTurnAdmission } from "../../src/shell/turn-admission.js";

const STUB_PROVIDER = "bob-trail-stub";
const STUB_API = "bob-trail-stub-api";

let root: string;
const runtimes: Array<{ dispose(): Promise<void> }> = [];
const cleanups: Array<() => void> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-trail-live-"));
  const agentDir = join(root, "testbot");
  mkdirSync(join(agentDir, "work"), { recursive: true });
  mkdirSync(join(agentDir, ".pi-agent"));
  writeFileSync(join(agentDir, "work", "note.txt"), "hello from the file\n");
  writeFileSync(
    join(agentDir, "bob.yaml"),
    "agent:\n  id: testbot\n  role: reviewer\nprovider:\n  name: anthropic\n  model: claude-sonnet-4-6\n  context_window: 200000\ntools:\n  allow:\n    - read\n",
  );
  writeFileSync(join(agentDir, "soul.md"), "You are Testbot.");
});

afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.dispose();
  for (const cleanup of cleanups.splice(0)) cleanup();
  rmSync(root, { recursive: true, force: true });
});

function toolMessage(model: Model<string>, content: unknown[], stopReason: string) {
  return {
    role: "assistant" as const,
    content,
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
    stopReason,
    timestamp: Date.now(),
  };
}

/** One scripted model request: tool calls, or text and/or thinking. */
interface ScriptStep {
  calls?: Array<{ id: string; name: string; args: unknown }>;
  text?: string;
  thinking?: string;
  stop?: string;
  /** Wait this long before the answer, to let a turn bound fire. */
  delayMs?: number;
  /** Usage the scripted server reports for this answer. */
  usage?: { input?: number; output?: number; cacheRead?: number };
}

function scriptedSteps(steps: ScriptStep[], onCall?: (n: number) => void) {
  let calls = 0;
  return (
    model: Model<string>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    const step = steps[Math.min(++calls - 1, steps.length - 1)] ?? { text: "DONE" };
    onCall?.(calls);
    queueMicrotask(async () => {
      try {
        if (step.delayMs !== undefined)
          await new Promise((resolve) => setTimeout(resolve, step.delayMs));
        await options?.onPayload?.(
          {
            model: model.id,
            system: [{ type: "text", text: getCurrentSystemPrompt(context.messages) }],
            messages: context.messages.filter((m) => m.role !== "system"),
          },
          model,
        );
        const content = step.calls
          ? step.calls.map((call) => ({
              type: "toolCall",
              id: call.id,
              name: call.name,
              arguments: call.args,
            }))
          : [
              ...(step.thinking !== undefined
                ? [{ type: "thinking", thinking: step.thinking }]
                : []),
              ...(step.text !== undefined ? [{ type: "text", text: step.text }] : []),
            ];
        const message = toolMessage(model, content, step.calls ? "toolUse" : (step.stop ?? "stop"));
        if (step.usage !== undefined) message.usage = { ...message.usage, ...step.usage };
        stream.push({
          type: "done",
          reason: step.calls ? "toolUse" : (step.stop ?? "stop"),
          message: message as never,
        });
        stream.end(message as never);
      } catch (error) {
        const failed = toolMessage(model, [], "error");
        stream.push({
          type: "error",
          reason: "error",
          error: { ...failed, errorMessage: String(error) } as never,
        });
        stream.end(failed as never);
      }
    });
    return stream;
  };
}

async function stubRuntime(
  steps: ScriptStep[],
  opts: {
    onCall?: (n: number) => void;
    contextWindow?: number;
  } = {},
): Promise<ModelRuntime> {
  const modelRuntime = await ModelRuntime.create({
    authPath: join(root, "testbot", ".pi-agent", "auth.json"),
    modelsPath: null,
  });
  modelRuntime.registerProvider(STUB_PROVIDER, {
    name: "Stub",
    apiKey: "stub-key",
    api: STUB_API,
    baseUrl: "http://localhost:0",
    streamSimple: scriptedSteps(steps, opts.onCall),
    models: [
      {
        id: "claude-sonnet-4-6",
        name: "Stub",
        api: STUB_API,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: opts.contextWindow ?? 200_000,
        maxTokens: 4096,
      },
    ],
  });
  return modelRuntime;
}

const DEFAULT_STEPS: ScriptStep[] = [
  {
    calls: [
      { id: "t1", name: "read", args: { path: "note.txt" } },
      { id: "t2", name: "sk-live-marker123", args: {} },
      { id: "t3", name: "read", args: { path: 42 } },
    ],
  },
  { text: "DONE: read the note." },
];

async function liveFactory(
  trail: TrailRecorder,
  steps: ScriptStep[] = DEFAULT_STEPS,
  stubOpts: { onCall?: (n: number) => void; contextWindow?: number } = {},
): Promise<RunSessionFactory> {
  const modelRuntime = await stubRuntime(steps, stubOpts);
  return async (config) => {
    const bobFactory = createBobRuntimeFactory({
      config: {
        ...config,
        provider: STUB_PROVIDER,
        providerRecord: undefined,
        modelLimits: {
          provider: STUB_PROVIDER,
          model: config.model,
          contextWindow: stubOpts.contextWindow ?? 200_000,
        },
        trail,
      },
      policy: {
        tools: config.tools,
        excludeTools: config.excludeTools,
        resident: false,
        allowResidentShell: false,
      },
      deps: { log: () => {}, exit: () => {} },
      modelRuntime,
    });
    const runtime = await createAgentSessionRuntime(bobFactory, {
      cwd: config.cwd,
      agentDir: config.piAgentDir,
      sessionManager: SessionManager.inMemory(config.cwd),
    });
    runtimes.push(runtime);
    return runtime.session as unknown as RunSession;
  };
}

describe("a real pi session with a recorder", () => {
  it("records one line for each call, names an unknown tool unlisted, and one turn", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const factory = await liveFactory(trail);
    const res = await runAgent({
      name: "testbot",
      agentsRoot: root,
      prompt: "Read note.txt.",
      captureStdout: true,
      sessionFactory: factory,
      trail,
    });
    expect(res.stdout).toContain("DONE");
    const lines = readTrail("testbot", root).flatMap((f) => f.lines);
    const toolLines = lines.filter((l) => l.k === "tool");
    const ends = lines.filter((l) => l.k === "tool.end");
    const no = lines.filter((l) => l.k === "tool.no");
    expect(toolLines).toHaveLength(2);
    expect(ends).toHaveLength(2);
    expect(no).toHaveLength(1);
    expect(no[0].name).toBe("unlisted");
    expect(lines.filter((l) => l.k === "turn")).toHaveLength(1);
    expect(lines.filter((l) => l.k === "turn.end")).toHaveLength(1);
    expect(lines.filter((l) => l.k === "start")).toHaveLength(1);
    expect(lines.filter((l) => l.k === "stop")).toHaveLength(1);
    expect(readFileSync(readTrail("testbot", root)[0].path, "utf8")).not.toContain(
      "sk-live-marker123",
    );
    expect(auditTrail("testbot", root).findings).toHaveLength(0);
  }, 30_000);
});

describe("a start-up that fails after start", () => {
  it("writes stop with rc 1 and no turn line", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    await expect(
      runAgent({
        name: "testbot",
        agentsRoot: root,
        prompt: "Read note.txt.",
        sessionFactory: async () => {
          throw new Error("no session");
        },
        trail,
      }),
    ).rejects.toThrow("no session");
    const lines = readTrail("testbot", root).flatMap((f) => f.lines);
    expect(lines.map((l) => l.k)).toEqual(["start", "stop"]);
    expect(lines[1].rc).toBe(1);
  }, 20_000);
});

describe("a session whose trail extension did not load", () => {
  it("is refused rather than run unrecorded", () => {
    const ext = createTrailExtension(new TrailRecorder({ agent: "testbot", home: root }));
    expect(() =>
      assertTrailExtensionLoaded(
        {
          getExtensions: () => ({ errors: [], extensions: [] }),
        } as never,
        ext,
      ),
    ).toThrow("did not load");
  });
});

/** A fixture capability registering the tools a voice turn can ask for. */
function toolFixture(): string {
  const file = join(root, "tools-fixture.ts");
  writeFileSync(
    file,
    [
      "export default function (pi) {",
      '  for (const name of ["reachy_say", "mail_send", "abort_me"]) {',
      "    pi.registerTool({",
      "      name,",
      "      label: name,",
      "      description: name,",
      '      parameters: { type: "object", properties: {}, additionalProperties: false },',
      '      async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; },',
      "    });",
      "  }",
      '  pi.on("tool_call", (event) => {',
      '    if (event.toolName === "abort_me") return { block: true, reason: "Operation aborted" };',
      "    return undefined;",
      "  });",
      "}",
    ].join("\n"),
  );
  return file;
}

interface LiveSessionOptions {
  trail: TrailRecorder;
  steps?: ScriptStep[];
  admission?: ReturnType<typeof createTurnAdmission>;
  launch?: boolean;
  extraSources?: Record<string, string>;
  tools?: string[];
  exit?: (code: number) => void;
}

/** A real pi session built by bob's factory, prompted by the caller. */
async function buildLiveSession(opts: LiveSessionOptions) {
  const modelRuntime = await stubRuntime(opts.steps ?? DEFAULT_STEPS);
  const agentDir = join(root, "testbot");
  const config: RunSessionConfig = {
    provider: STUB_PROVIDER,
    model: "claude-sonnet-4-6",
    appendSystemPrompt: "You are Testbot.",
    cwd: join(agentDir, "work"),
    piAgentDir: join(agentDir, ".pi-agent"),
    extensionSources: Object.keys(opts.extraSources ?? {}),
    capabilityBySource: opts.extraSources ?? {},
    capabilityEnv: {},
    tools: opts.tools ?? ["read"],
    modelLimits: { provider: STUB_PROVIDER, model: "claude-sonnet-4-6", contextWindow: 200_000 },
    trail: opts.trail,
    ...(opts.admission !== undefined ? { turnAdmission: opts.admission } : {}),
    ...(opts.launch === true ? { launch: true } : {}),
  };
  const bobFactory = createBobRuntimeFactory({
    config,
    policy: {
      tools: config.tools,
      excludeTools: [],
      resident: false,
      allowResidentShell: false,
    },
    deps: { log: () => {}, exit: opts.exit ?? (() => {}) },
    modelRuntime,
    buildSession: createAgentSessionFromServices,
  });
  const runtime = await createAgentSessionRuntime(bobFactory, {
    cwd: config.cwd,
    agentDir: config.piAgentDir,
    sessionManager: SessionManager.inMemory(config.cwd),
  });
  runtimes.push(runtime);
  return { runtime, config };
}

const VOICE = {
  kind: "voice",
  speakerVerified: false,
  utteranceId: "u1",
  correlationId: "c1",
} as const;

/** A voice turn asks for one tool; the admission prompts the built session. */
async function voiceTurn(name: string, id: string, trail: TrailRecorder) {
  const fixture = toolFixture();
  let session: RunSession | undefined;
  const admission = createTurnAdmission({
    log: () => {},
    trail,
    voiceSession: async () => session as RunSession,
  });
  const built = await buildLiveSession({
    trail,
    admission,
    steps: [{ calls: [{ id, name, args: {} }] }, { text: "DONE" }],
    extraSources: { [fixture]: "tools-fixture" },
    tools: ["reachy_say", "mail_send", "abort_me"],
  });
  session = built.runtime.session as unknown as RunSession;
  admission.start();
  await admission.admitTurn(VOICE, "do it");
  return readTrail("testbot", root).flatMap((f) => f.lines);
}

describe("a voice-origin turn through the real session factory", () => {
  it("records one tool.no with why role and writes no tool line", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const lines = await voiceTurn("mail_send", "c1", trail);
    const no = lines.filter((l) => l.k === "tool.no");
    expect(no).toHaveLength(1);
    expect(no[0].why).toBe("role");
    expect(no[0].name).toBe("mail_send");
    expect(lines.filter((l) => l.k === "tool")).toHaveLength(0);
    expect(lines.filter((l) => l.k === "turn").map((l) => l.org)).toEqual(["voice"]);
  }, 30_000);

  it("records an unknown tool as unknown-tool", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const lines = await voiceTurn("sk-marker123", "c2", trail);
    const no = lines.filter((l) => l.k === "tool.no");
    expect(no).toHaveLength(1);
    expect(no[0].why).toBe("unknown-tool");
  }, 30_000);

  it("records a call aborted before it ran as cut-off", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const lines = await voiceTurn("abort_me", "c3", trail);
    const no = lines.filter((l) => l.k === "tool.no");
    expect(no).toHaveLength(1);
    expect(no[0].why).toBe("cut-off");
  }, 30_000);
});

describe("an interactive launch records one turn per agent run", () => {
  it("keeps two model requests in one prompt as ONE turn", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const { runtime } = await buildLiveSession({
      trail,
      launch: true,
      steps: [
        { calls: [{ id: "t1", name: "read", args: { path: "note.txt" } }] },
        { text: "DONE: read the note." },
      ],
    });
    await (runtime.session as unknown as { prompt(text: string): Promise<void> }).prompt(
      "Read note.txt.",
    );
    const lines = readTrail("testbot", root).flatMap((f) => f.lines);
    expect(lines.filter((l) => l.k === "turn")).toHaveLength(1);
    expect(lines.filter((l) => l.k === "turn.end")).toHaveLength(1);
    expect(lines.find((l) => l.k === "turn.end")?.res).toBe("ok");
  }, 30_000);
});

describe("runAgent keeps one turn across its own re-prompts", () => {
  it("puts a second prompt for open work in the same turn", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const factory = await liveFactory(trail, [
      { thinking: "the note is short" },
      { text: "DONE: read the note." },
    ]);
    const res = await runAgent({
      name: "testbot",
      agentsRoot: root,
      prompt: "Read note.txt.",
      captureStdout: true,
      sessionFactory: factory,
      trail,
    });
    expect(res.exitCode).toBe(0);
    const lines = readTrail("testbot", root).flatMap((f) => f.lines);
    expect(lines.filter((l) => l.k === "turn")).toHaveLength(1);
    const ends = lines.filter((l) => l.k === "turn.end");
    expect(ends).toHaveLength(1);
    expect(ends[0].res).toBe("ok");
  }, 30_000);

  it("writes turn.end failed for an exit code 1", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const factory = await liveFactory(trail, [{ text: "DONE" }]);
    const res = await runAgent({
      name: "testbot",
      agentsRoot: root,
      prompt: "Read note.txt.",
      sessionFactory: factory,
      trail,
      expectedFinal: (text) => text.includes("PASS"),
    });
    expect(res.exitCode).toBe(1);
    const ends = readTrail("testbot", root)
      .flatMap((f) => f.lines)
      .filter((l) => l.k === "turn.end");
    expect(ends).toHaveLength(1);
    expect(ends[0].res).toBe("failed");
  }, 30_000);
});

describe("a session whose bob-trail extension does not load", () => {
  it("is refused at creation", async () => {
    const recorder = new TrailRecorder({ agent: "testbot", home: root });
    (recorder as unknown as { record?: unknown }).record = undefined;
    await expect(buildLiveSession({ trail: recorder })).rejects.toThrow(/did not load/);
    expect(readTrail("testbot", root)).toHaveLength(0);
  }, 30_000);

  it("is refused after a reload that loses it", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const exits: number[] = [];
    const { runtime } = await buildLiveSession({ trail, exit: (code) => exits.push(code) });
    (trail as unknown as { record?: unknown }).record = undefined;
    await expect(
      (runtime.session as unknown as { reload(): Promise<void> }).reload(),
    ).rejects.toThrow(/did not load/);
    expect(exits).toEqual([1]);
  }, 30_000);
});

// bob#625 step B: the model lines of a real session, counted against the
// scripted server's own count of requests.
describe("model lines against a scripted server (#625)", () => {
  async function run(stepList: ScriptStep[], extra: Record<string, unknown> = {}) {
    let calls = 0;
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const factory = await liveFactory(trail, stepList, { onCall: (n) => (calls = n) });
    const result = await runAgent({
      name: "testbot",
      agentsRoot: root,
      prompt: "Read note.txt.",
      captureStdout: true,
      sessionFactory: factory,
      trail,
      ...extra,
    });
    const lines = readTrail("testbot", root).flatMap((f) => f.lines);
    return { result, calls: () => calls, lines };
  }

  it("writes one line for each request of an ordinary answer, with no counts from a server without usage", async () => {
    const { calls, lines } = await run([{ text: "DONE: ok" }]);
    const models = lines.filter((l) => l.k === "model");
    const ends = lines.filter((l) => l.k === "model.end");
    expect(calls()).toBe(1);
    expect(models).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0].res).toBe("ok");
    expect(Object.hasOwn(ends[0], "in")).toBe(false);
    expect(Object.hasOwn(ends[0], "out")).toBe(false);
    expect(models[0].step).toBeUndefined();
    expect(ends[0].step).toBe(models[0].n);
  }, 30_000);

  it("counts an empty answer and its retry as two requests", async () => {
    const { calls, lines } = await run([{}, { text: "DONE: ok" }]);
    const models = lines.filter((l) => l.k === "model");
    expect(calls()).toBeGreaterThanOrEqual(2);
    expect(models).toHaveLength(calls());
    expect(lines.filter((l) => l.k === "model.end")).toHaveLength(calls());
  }, 30_000);

  it("marks a cut answer as capped and limited", async () => {
    const { lines } = await run([{ text: "DONE: partial", stop: "length" }]);
    const end = lines.find((l) => l.k === "model.end");
    expect(end?.capped).toBe(true);
    expect(end?.res).toBe("limit");
  }, 30_000);

  it("counts the request of a turn that hits its time limit", async () => {
    const { calls, lines } = await run([{ text: "DONE: late", delayMs: 1_500 }], {
      turnTimeoutMs: 150,
    });
    expect(calls()).toBe(1);
    expect(lines.filter((l) => l.k === "model")).toHaveLength(1);
    expect(lines.some((l) => l.k === "turn.end" && l.res === "timeout")).toBe(true);
  }, 30_000);
});

describe("a summary request through the session's wrapper (#625)", () => {
  it("writes the compaction request as a model call for a summary", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const message = {
      role: "assistant" as const,
      content: [{ type: "text", text: "a summary" }],
      api: STUB_API,
      provider: STUB_PROVIDER,
      model: "m",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    const session = {
      agent: {
        streamFunction: async () => ({
          push: (event: unknown) => {
            if ((event as { type?: string }).type === "done") {
              // nothing: the result below settles the call
            }
          },
          result: () => Promise.resolve(message),
        }),
      },
      isCompacting: true,
      model: { id: "m", provider: STUB_PROVIDER, contextWindow: 200_000 },
      settingsManager: {
        getCompactionSettings: () => ({ enabled: true, reserveTokens: 1000 }),
      },
      steer: async () => {},
      subscribe: () => () => {},
      getContextUsage: () => ({ tokens: 0 }),
    };
    installSessionBudget(session, { trail, log: () => {} });
    const out = await (
      session.agent.streamFunction as unknown as (
        m: unknown,
        c: unknown,
      ) => Promise<{ result: () => Promise<unknown> }>
    )({ provider: STUB_PROVIDER, id: "m" }, {});
    await out.result();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const models = readTrail("testbot", root)
      .flatMap((f) => f.lines)
      .filter((l) => l.k === "model");
    expect(models).toHaveLength(1);
    expect(models[0].use).toBe("summary");
  }, 20_000);
});

describe("a process killed in the middle of a request (#625)", () => {
  it("leaves an open model line, and bob audit names it", async () => {
    const home = join(root, "kill-home");
    const script = join(import.meta.dir, "..", "fixtures", "trail-open-call.ts");
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, BOB_TRAIL_HOME: home, BOB_TRAIL_AGENT: "testbot" },
      stdio: "ignore",
    });
    const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
    try {
      const until = Date.now() + 10_000;
      while (
        Date.now() < until &&
        !readTrail("testbot", home)
          .flatMap((file) => file.lines)
          .some((line) => line.k === "model")
      )
        await new Promise((resolve) => setTimeout(resolve, 20));
      child.kill("SIGKILL");
      await exited;
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    const read = auditTrail("testbot", home);
    expect(read.findings.map((finding) => finding.message)).toContain(
      "open model call (no model.end)",
    );
    const text = formatReport(read).join("\n");
    expect(text).toContain("1 model call(s) were still open when the process ended.");
    const out: string[] = [];
    expect(runAudit({ agent: "testbot", home, check: true, write: (t) => out.push(t) })).toBe(0);
    expect(out.join("\n")).toContain("open model call (no model.end)");
  }, 30_000);
});
