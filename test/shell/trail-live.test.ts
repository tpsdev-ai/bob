// bob#625 round 1: the trail through a REAL pi session with a scripted model.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { PassThrough } from "node:stream";
import {
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { serializeMailTurnInput } from "../../src/capabilities/tps-mail/prompt.js";
import {
  type RunSession,
  type RunSessionConfig,
  type RunSessionFactory,
  runAgent,
  runMailTurnLaunch,
} from "../../src/shell/run.js";
import { assertTrailExtensionLoaded, createBobRuntimeFactory } from "../../src/shell/session.js";
import { converse } from "../../src/shell/talk.js";
import { auditTrail, formatReport, readPaths } from "../../src/shell/trail/audit.js";
import { createTrailExtension } from "../../src/shell/trail/extension.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";
import { createTurnAdmission } from "../../src/shell/turn-admission.js";
import { voiceTagged } from "./bound-admission.js";

const STUB_PROVIDER = "bob-trail-stub";
const STUB_PROVIDER_TWO = "bob-trail-stub-other";
const STUB_API = "bob-trail-stub-api";
const SETTINGS_KINDS = new Set(["set", "set.cap", "set.tool"]);

function withoutSettings<T extends { k?: unknown }>(lines: readonly T[]): T[] {
  return lines.filter((line) => !SETTINGS_KINDS.has(String(line.k)));
}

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
  /** Called when the request is made; the answer waits for what it returns. */
  before?: (options?: SimpleStreamOptions) => unknown;
  /** How many tokens were read, as the answer says. */
  input?: number | ((context: TranscriptContext) => number);
  /** Told that the request is open; it then ends as a real one does, when it is aborted. */
  untilAborted?: () => void;
}

function scriptedSteps(steps: ScriptStep[]) {
  let calls = 0;
  return (
    model: Model<string>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    const step = steps[Math.min(++calls - 1, steps.length - 1)] ?? { text: "DONE" };
    const ready = step.before?.(options);
    queueMicrotask(async () => {
      try {
        await ready;
        await options?.onPayload?.(
          {
            model: model.id,
            system: [{ type: "text", text: getCurrentSystemPrompt(context.messages) }],
            messages: context.messages.filter((m) => m.role !== "system"),
          },
          model,
        );
        if (step.untilAborted !== undefined) {
          const aborted = new Promise((resolve) =>
            options?.signal?.addEventListener("abort", resolve, { once: true }),
          );
          step.untilAborted();
          await aborted;
          const message = toolMessage(model, [], "aborted");
          stream.push({ type: "error", reason: "aborted", error: message as never });
          stream.end(message as never);
          return;
        }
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
        const stop = step.calls ? "toolUse" : (step.stop ?? "stop");
        const message = toolMessage(model, content, stop);
        const { input = 0 } = step;
        message.usage.input = typeof input === "number" ? input : input(context);
        if (stop === "error" || stop === "aborted")
          stream.push({ type: "error", reason: stop, error: message as never });
        else stream.push({ type: "done", reason: stop, message: message as never });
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

async function stubRuntime(steps: ScriptStep[], fields: object = {}): Promise<ModelRuntime> {
  const modelRuntime = await ModelRuntime.create({
    authPath: join(root, "testbot", ".pi-agent", "auth.json"),
    modelsPath: null,
  });
  for (const name of [STUB_PROVIDER, STUB_PROVIDER_TWO])
    modelRuntime.registerProvider(name, {
      name: "Stub",
      apiKey: "stub-key",
      api: STUB_API,
      baseUrl: "http://localhost:0",
      streamSimple: scriptedSteps(steps),
      models: ["claude-sonnet-4-6", "claude-haiku-4-5"].map((id) => ({
        id,
        name: "Stub",
        api: STUB_API,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 4096,
        ...fields,
      })),
    });
  return modelRuntime;
}

const DEFAULT_STEPS: ScriptStep[] = [
  {
    calls: [
      { id: "t1", name: "read", args: { path: "note.txt" } },
      { id: "t2", name: "sk-live-marker123", args: {} },
      { id: "t3", name: "read", args: { path: 42 } },
      { id: "t4", name: "read", args: {} },
    ],
  },
  { text: "DONE: read the note." },
];

async function liveFactory(
  trail: TrailRecorder,
  steps: ScriptStep[] = DEFAULT_STEPS,
): Promise<RunSessionFactory> {
  const modelRuntime = await stubRuntime(steps);
  return async (config) => {
    const bobFactory = createBobRuntimeFactory({
      config: {
        ...config,
        provider: STUB_PROVIDER,
        providerRecord: undefined,
        modelLimits: { provider: STUB_PROVIDER, model: config.model, contextWindow: 200_000 },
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
  it("records a tool or tool.no for each prepared call, an end for each one let through, and one turn", async () => {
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
    const read = auditTrail("testbot", root);
    const lines = read.files.flatMap((file) => file.lines);
    const toolLines = lines.filter((l) => l.k === "tool");
    const ends = lines.filter((l) => l.k === "tool.end");
    const no = lines.filter((l) => l.k === "tool.no");
    const turns = lines.filter((l) => l.k === "turn");
    // pi turns the number 42 into the path "42"; a call without a path is not run.
    expect(toolLines).toHaveLength(2);
    expect(ends).toHaveLength(2);
    expect(no.map((line) => [line.name, line.why])).toEqual([
      ["unlisted", "unknown-tool"],
      ["read", "bad-arguments"],
    ]);
    expect(turns).toHaveLength(1);
    expect(lines.filter((l) => l.k === "turn.end")).toHaveLength(1);
    expect(lines.filter((l) => l.k === "start")).toHaveLength(0);
    expect(lines.filter((l) => l.k === "stop")).toHaveLength(0);
    for (const line of [...toolLines, ...ends]) expect(line.turn).toBe(turns[0].n);
    expect(toolLines.map((line) => line.file)).toEqual([1, 2]);
    expect([...readPaths(trail.path)]).toEqual([
      [1, "note.txt"],
      [2, "42"],
    ]);
    // The two calls run side by side, so either can end first; in DEFAULT_STEPS, the second fails.
    expect(
      [...ends]
        .sort((a, b) => Number(a.step) - Number(b.step))
        .map((line) => [line.step, line.res]),
    ).toEqual([
      [toolLines[0].n, "ok"],
      [toolLines[1].n, "failed"],
    ]);
    expect(readFileSync(read.files[0].path, "utf8")).not.toContain("sk-live-marker123");
    expect(read.findings).toHaveLength(0);
  }, 30_000);

  it("keeps two calls of one tool under two ids apart when the second ends first", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const firstCanEnd = Promise.withResolvers<void>();
    const gateKey = `__bobPairGate_${root}`;
    (globalThis as Record<string, unknown>)[gateKey] = firstCanEnd.promise;
    cleanups.push(() => {
      delete (globalThis as Record<string, unknown>)[gateKey];
    });
    const fixture = join(root, "ordered-pair-fixture.ts");
    writeFileSync(
      fixture,
      [
        "export default function (pi) {",
        "  pi.registerTool({",
        '    name: "pair_tool",',
        '    label: "pair_tool",',
        '    description: "pair_tool",',
        "    parameters: {",
        '      type: "object",',
        '      properties: { which: { type: "string" } },',
        "      additionalProperties: false,",
        "    },",
        "    async execute(_id, params) {",
        '      if (params.which === "first") {',
        `        await globalThis[${JSON.stringify(gateKey)}];`,
        '        const content = [{ type: "text", text: "first-fail" }];',
        "        return { content, isError: true, details: {} };",
        "      }",
        '      return { content: [{ type: "text", text: "second" }], details: {} };',
        "    },",
        "  });",
        "}",
      ].join("\n"),
    );
    const { runtime } = await buildLiveSession({
      trail,
      launch: true,
      extraSources: { [fixture]: "ordered-pair-fixture" },
      tools: ["pair_tool"],
      steps: [
        {
          calls: [
            { id: "c1", name: "pair_tool", args: { which: "first" } },
            { id: "c2", name: "pair_tool", args: { which: "second" } },
          ],
        },
        { text: "DONE" },
      ],
    });
    runtime.session.subscribe((event) => {
      if (event.type === "tool_execution_end" && event.toolCallId === "c2") {
        firstCanEnd.resolve();
      }
    });
    await runtime.session.prompt("Run both.");
    const read = auditTrail("testbot", root);
    const lines = read.files.flatMap((file) => file.lines);
    const toolLines = lines.filter((l) => l.k === "tool");
    const ends = lines.filter((l) => l.k === "tool.end");
    const turns = lines.filter((l) => l.k === "turn");
    expect(turns).toHaveLength(1);
    expect(toolLines).toHaveLength(2);
    expect(ends).toHaveLength(2);
    for (const line of [...toolLines, ...ends]) expect(line.turn).toBe(turns[0].n);
    expect(ends.map((l) => [l.step, l.res, l.bytes])).toEqual([
      [toolLines[1].n, "ok", 6],
      [toolLines[0].n, "failed", 10],
    ]);
    expect(read.findings).toHaveLength(0);
  }, 30_000);

  it("records a number for a `path` that is text at the top of a tool's checked input, and keeps paths out of the trail", async () => {
    const clock = Date.UTC(2026, 11, 27, 9, 0, 0);
    const trail = new TrailRecorder({
      agent: "testbot",
      home: root,
      now: () => new Date(clock),
      mono: () => 0,
    });
    const work = join(root, "testbot", "work");
    const absNote = join(work, "abs-note.txt");
    writeFileSync(absNote, "absolute note\n");
    writeFileSync(join(work, "sk-live-marker123-note.txt"), "marker content\n");
    const fixture = join(root, "file-tools-fixture.ts");
    writeFileSync(
      fixture,
      [
        "export default function (pi) {",
        "  for (const [name, parameters] of [",
        '    ["no_path", { type: "object", properties: {} }],',
        '    ["num_path", { type: "object", properties: { path: { type: "number" } } }],',
        '    ["refused_path", { type: "object", properties: { path: { type: "string" } } }],',
        '    ["text_path", { type: "object", properties: { path: { type: "string" } } }],',
        '    ["excluded_path", { type: "object", properties: {} }],',
        "  ]) {",
        "    pi.registerTool({",
        "      name,",
        "      label: name,",
        "      description: name,",
        "      parameters,",
        "      async execute(_id, params) {",
        '        const given = { num_path: \'{"path":42}\', text_path: \'{"path":"any.txt"}\' }[name] ?? "{}";',
        '        if (JSON.stringify(params) !== given) throw new Error("changed");',
        '        return { content: [{ type: "text", text: "ok" }], details: {} };',
        "      },",
        "    });",
        "  }",
        '  pi.on("tool_call", (event) => {',
        '    if (event.toolName === "refused_path") {',
        '      return { block: true, reason: "Operation aborted" };',
        "    }",
        "    return undefined;",
        "  });",
        "}",
      ].join("\n"),
    );
    // The work capability itself, with a folder of its own for its jobs.
    const workFixture = join(root, "work-tools-fixture.ts");
    const capability = join(import.meta.dir, "../../src/capabilities/work/capability.ts");
    writeFileSync(
      workFixture,
      [
        `import { wireWork } from ${JSON.stringify(capability)};`,
        "export default async function (pi) {",
        `  await wireWork({ pi, stateRoot: ${JSON.stringify(join(root, "jobs"))} }).bootSweep;`,
        "}",
      ].join("\n"),
    );
    const patch = { path: "nested.patch", sha256: "0".repeat(64) };
    const { runtime } = await buildLiveSession({
      trail,
      launch: true,
      extraSources: { [fixture]: "file-tools-fixture", [workFixture]: "work-tools-fixture" },
      tools: [
        "read",
        "ls",
        "no_path",
        "num_path",
        "refused_path",
        "text_path",
        "apply_patch",
        "excluded_path",
      ],
      excludeTools: ["excluded_path"],
      steps: [
        { calls: [{ id: "c1", name: "read", args: { path: "note.txt" } }] },
        { calls: [{ id: "c2", name: "no_path", args: {} }] },
        { calls: [{ id: "c3", name: "num_path", args: { path: 42 } }] },
        { calls: [{ id: "c4", name: "refused_path", args: { path: "refused.txt" } }] },
        { calls: [{ id: "c5", name: "read", args: { path: "sk-live-marker123-note.txt" } }] },
        { calls: [{ id: "c6", name: "read", args: { path: absNote } }] },
        { calls: [{ id: "c7", name: "ls", args: { path: "." } }] },
        {
          calls: [
            {
              id: "c8",
              name: "apply_patch",
              args: { patch_artifact: patch, expected_base: "0".repeat(40) },
            },
          ],
        },
        { calls: [{ id: "c9", name: "text_path", args: { path: "any.txt" } }] },
        { text: "DONE" },
      ],
    });
    await runtime.session.prompt("Run file checks.");

    const read = auditTrail("testbot", root);
    expect(read.findings).toEqual([]);
    // Every capability and every active tool has a row under this session's set line.
    const settings = read.files
      .flatMap((file) => file.lines)
      .filter((line) => SETTINGS_KINDS.has(String(line.k)));
    const set = settings.find((line) => line.k === "set");
    expect(set).toMatchObject({ caps: 2, tools: 7 });
    const rowsOf = (kind: string) =>
      settings.filter((line) => line.k === kind).map((line) => [line.name, line.step]);
    expect(rowsOf("set.cap")).toEqual([
      ["file-tools-fixture", set?.n],
      ["work-tools-fixture", set?.n],
    ]);
    expect(rowsOf("set.tool")).toEqual([
      ["apply_patch", set?.n],
      ["ls", set?.n],
      ["no_path", set?.n],
      ["num_path", set?.n],
      ["read", set?.n],
      ["refused_path", set?.n],
      ["text_path", set?.n],
    ]);
    const lines = withoutSettings(read.files.flatMap((file) => file.lines));
    const turn = lines.find((l) => l.k === "turn")?.n as number;
    expect(lines[0]?.k).toBe("turn");
    expect(typeof turn).toBe("number");
    const offset = turn - 1;
    const line = (n: number, k: string, fields: Record<string, unknown>) => ({
      v: 1,
      agent: "testbot",
      boot: trail.boot,
      n: offset + n,
      t: "2026-12-27T09:00:00.000Z",
      mt: 0,
      turn,
      k,
      ...fields,
      h: expect.any(String),
    });
    expect(lines.filter((l) => l.k === "tool" || l.k === "tool.no")).toEqual([
      line(4, "tool", { name: "read", file: 1 }),
      line(8, "tool", { name: "no_path" }),
      line(12, "tool", { name: "num_path" }),
      line(16, "tool.no", { name: "refused_path", why: "cut-off" }),
      line(19, "tool", { name: "read", file: 2 }),
      line(23, "tool", { name: "read", file: 3 }),
      line(27, "tool", { name: "ls", file: 4 }),
      line(31, "tool", { name: "apply_patch" }),
      line(35, "tool", { name: "text_path", file: 5 }),
    ]);
    expect(
      lines.filter((l) => l.k === "tool.end").map((l) => [l.n, l.step, l.name, l.res]),
    ).toEqual([
      [offset + 5, offset + 4, "read", "ok"],
      [offset + 9, offset + 8, "no_path", "ok"],
      [offset + 13, offset + 12, "num_path", "ok"],
      [offset + 20, offset + 19, "read", "ok"],
      [offset + 24, offset + 23, "read", "ok"],
      [offset + 28, offset + 27, "ls", "ok"],
      [offset + 32, offset + 31, "apply_patch", "ok"],
      [offset + 36, offset + 35, "text_path", "ok"],
    ]);
    const fileRows = readFileSync(trail.path.replace(/\.jsonl$/, ".files"), "utf8").split("\n");
    expect(fileRows.at(-1)).toBe("");
    expect(fileRows.slice(0, -1).map((row) => JSON.parse(row))).toEqual([
      [1, "note.txt"],
      [2, "sk-live-marker123-note.txt"],
      [3, absNote],
      [4, "."],
      [5, "any.txt"],
    ]);
    const trailRaw = readFileSync(trail.path, "utf8");
    expect(trailRaw).not.toContain("sk-live-marker123");
    expect(trailRaw).not.toContain("abs-note.txt");
    expect(trailRaw).not.toContain("nested.patch");
  }, 30_000);

  it("runs a tool as before when the list of paths cannot be made", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    trail.start({ ver: "1.0.0", pid: process.pid });
    mkdirSync(trail.path.replace(/\.jsonl$/, ".files"));
    const { runtime } = await buildLiveSession({
      trail,
      launch: true,
      steps: [
        { calls: [{ id: "c1", name: "read", args: { path: "note.txt" } }] },
        { text: "DONE" },
      ],
    });
    const results: unknown[] = [];
    runtime.session.subscribe((event) => {
      if (event.type === "tool_execution_end") results.push([event.isError, event.result.content]);
    });
    await runtime.session.prompt("Read note.txt.");
    expect(results).toEqual([[false, [{ type: "text", text: "hello from the file\n" }]]]);
    const read = auditTrail("testbot", root);
    expect(read.findings).toEqual([]);
    const tools = read.files[0].lines.filter((l) => l.k === "tool" || l.k === "tool.end");
    expect(tools.map((l) => [l.k, l.name, l.res, l.file])).toEqual([
      ["tool", "read", undefined, undefined],
      ["tool.end", "read", "ok", undefined],
    ]);
  }, 30_000);
});

describe("the settings a real session reports", () => {
  it("writes set, a set.cap for each configured capability and a set.tool for each active tool before the first turn", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const fixture = join(root, "settings-fixture.ts");
    writeFileSync(
      fixture,
      [
        "export default function (pi) {",
        "  pi.registerTool({",
        '    name: "fixture_tool",',
        '    label: "fixture_tool",',
        '    description: "fixture_tool",',
        '    parameters: { type: "object", properties: {}, additionalProperties: false },',
        "    async execute() { return { content: [], details: {} }; },",
        "  });",
        "}",
      ].join("\n"),
    );
    const unnamed = join(root, "unnamed.ts");
    writeFileSync(unnamed, "export default function () {}\n");
    const { runtime } = await buildLiveSession({
      trail,
      launch: true,
      role: "builder",
      think: "high",
      extraSources: { [fixture]: "fixture" },
      unnamedSource: unnamed,
      tools: ["read", "fixture_tool"],
      excludeTools: ["fixture_tool"],
      steps: [{ text: "DONE" }],
    });
    await runtime.session.prompt("Hi.");
    const lines = auditTrail("testbot", root).files.flatMap((file) => file.lines);
    expect(lines.map((line) => [line.k, line.name])).toEqual([
      ["set", undefined],
      ["set.cap", "fixture"],
      ["set.tool", "read"],
      ["turn", undefined],
      ["model", undefined],
      ["model.end", undefined],
      ["turn.end", undefined],
    ]);
    expect(lines[0]).toMatchObject({
      role: "builder",
      prov: STUB_PROVIDER,
      model: "claude-sonnet-4-6",
      think: "high",
    });
    expect(lines[1].step).toBe(lines[0].n);
    expect(lines[2].step).toBe(lines[0].n);
    expect(lines[0].n).toBeLessThan(lines[3].n as number);
  }, 30_000);

  it("writes settings that were written whole not a second time in a row, and none on a reload", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const model = { reasoning: true };
    const high = await buildLiveSession({ trail, role: "builder", think: "high", model });
    await buildLiveSession({ trail, role: "builder", think: "high", model });
    const lines = () => auditTrail("testbot", root).files.flatMap((file) => file.lines);
    expect(lines().map((line) => [line.k, line.name])).toEqual([
      ["set", undefined],
      ["set.tool", "read"],
    ]);

    await buildLiveSession({ trail, think: "low", model });
    expect(lines().map((line) => [line.k, line.name])).toEqual([
      ["set", undefined],
      ["set.tool", "read"],
      ["set", undefined],
      ["set.tool", "read"],
    ]);
    const sets = lines().filter((line) => line.k === "set");
    expect(sets.map((line) => [line.think, Object.hasOwn(line, "role")])).toEqual([
      ["high", true],
      ["low", false],
    ]);

    // Neither another level chosen in the session nor a reload writes a settings line. Its settings are
    // not the ones written last, so a write would show.
    expect(high.runtime.session.thinkingLevel).toBe("high");
    high.runtime.session.setThinkingLevel("low");
    expect(high.runtime.session.thinkingLevel).toBe("low");
    await (high.runtime.session as unknown as { reload(): Promise<void> }).reload();
    expect(lines().map((line) => [line.k, line.name])).toEqual([
      ["set", undefined],
      ["set.tool", "read"],
      ["set", undefined],
      ["set.tool", "read"],
    ]);
    expect(auditTrail("testbot", root).findings).toEqual([]);
  }, 30_000);

  it("writes the settings of a session made inside a turn under that turn's number", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    await buildLiveSession({ trail, steps: [{ text: "DONE" }] });
    const admission = createTurnAdmission({
      log: () => {},
      trail,
      ownSession: async () => {
        const built = await buildLiveSession({
          trail,
          provider: STUB_PROVIDER_TWO,
          steps: [{ text: "DONE" }],
        });
        return { session: built.runtime.session as unknown as RunSession, close: () => {} };
      },
    });
    admission.start();
    await admission.admitTurn({ kind: "discord", channelId: "1" }, "Hi.");
    const read = auditTrail("testbot", root);
    expect(read.findings).toEqual([]);
    const lines = read.files.flatMap((file) => file.lines);
    const sets = lines.filter((line) => line.k === "set");
    expect(sets.map((line) => line.prov)).toEqual([STUB_PROVIDER, STUB_PROVIDER_TWO]);
    const turn = lines.find((line) => line.k === "turn")?.n;
    expect(typeof turn).toBe("number");
    expect(sets[0].turn).toBeUndefined();
    expect(sets[1].turn).toBe(turn);
    for (const set of sets) {
      const rows = lines.filter(
        (line) => (line.k === "set.cap" || line.k === "set.tool") && line.step === set.n,
      );
      expect(rows.map((line) => [line.k, line.name])).toEqual([["set.tool", "read"]]);
      expect(set).toMatchObject({ caps: 0, tools: 1 });
    }
    const report = formatReport(read).filter((text) => text.includes(" session: "));
    expect(report.map((text) => text.slice(text.indexOf("session:")))).toEqual(
      [STUB_PROVIDER, STUB_PROVIDER_TWO].map(
        (name) => `session: model ${name} claude-sonnet-4-6, tools read`,
      ),
    );
  }, 30_000);

  it("keeps the settings rows when a person chooses another model later", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const { runtime } = await buildLiveSession({
      trail,
      steps: [{ text: "DONE" }, { text: "DONE" }],
    });
    const session = runtime.session as unknown as {
      model?: { id: string };
      prompt(text: string): Promise<void>;
      setModel(model: object): Promise<void>;
    };
    await session.prompt("Hi.");
    const lines = () => auditTrail("testbot", root).files.flatMap((file) => file.lines);
    const settings = () =>
      lines()
        .filter((line) => SETTINGS_KINDS.has(String(line.k)))
        .map((line) => ({ ...line }));
    const before = settings();
    expect(before.map((line) => line.k)).toEqual(["set", "set.tool"]);
    const model = session.model;
    if (model === undefined) throw new Error("missing session model");
    await session.setModel({ ...model, id: "claude-haiku-4-5" });
    expect(session.model?.id).toBe("claude-haiku-4-5");
    await session.prompt("Again.");
    expect(settings()).toEqual(before);
    expect(
      lines()
        .filter((line) => line.k === "model")
        .map((line) => line.model),
    ).toEqual(["claude-sonnet-4-6", "claude-haiku-4-5"]);
  }, 30_000);

  it("writes no settings line when a check of the session factory refuses the session", async () => {
    const missingToolTrail = new TrailRecorder({ agent: "testbot", home: root });
    await expect(
      buildLiveSession({ trail: missingToolTrail, tools: ["read", "missing_tool"] }),
    ).rejects.toThrow(/not active in the session/);
    expect(auditTrail("testbot", root).files).toHaveLength(0);

    // The last two checks: each needs a method that this session does not have.
    for (const [method, message] of [
      ["reload", /no reload\(\)\/bindExtensions\(\)/],
      ["steer", /does not expose pi's agent stream function/],
    ] as const) {
      const trail = new TrailRecorder({ agent: "testbot", home: root });
      const buildSession: typeof createAgentSessionFromServices = async (args) => {
        const built = await createAgentSessionFromServices(args);
        Object.defineProperty(built.session, method, { value: undefined, writable: true });
        return built;
      };
      await expect(buildLiveSession({ trail, buildSession })).rejects.toThrow(message);
      expect(auditTrail("testbot", root).files).toHaveLength(0);
    }
  }, 30_000);
});

describe("a session that cannot be made before a turn opens", () => {
  it("writes no line at all with an injected recorder, because no turn was opened", async () => {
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
    expect(auditTrail("testbot", root).files.flatMap((file) => file.lines)).toEqual([]);
  }, 20_000);
});

describe("a session whose trail extension did not load", () => {
  it("is refused rather than run unrecorded", () => {
    const recorder = new TrailRecorder({ agent: "testbot", home: root });
    const ext = createTrailExtension(recorder, {});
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
  trail: TrailRecorder | undefined;
  steps?: ScriptStep[];
  /** More of what the provider says of its model. */
  model?: object;
  admission?: ReturnType<typeof createTurnAdmission>;
  launch?: boolean;
  setupSoulPath?: string;
  extraSources?: Record<string, string>;
  /** A source that the configuration has no capability name for. */
  unnamedSource?: string;
  tools?: string[];
  excludeTools?: string[];
  role?: string;
  think?: "off" | "low" | "high";
  /** The provider that this session's config names; the stub registers two, each with the same two model ids. */
  provider?: string;
  exit?: (code: number) => void;
  buildSession?: typeof createAgentSessionFromServices;
  /** Where the session is saved; in memory when absent. */
  sessions?: SessionManager;
}

/** A real pi session built by bob's factory, prompted by the caller. */
async function buildLiveSession(opts: LiveSessionOptions) {
  const modelRuntime = await stubRuntime(opts.steps ?? DEFAULT_STEPS, opts.model);
  const agentDir = join(root, "testbot");
  const provider = opts.provider ?? STUB_PROVIDER;
  const config: RunSessionConfig = {
    provider,
    model: "claude-sonnet-4-6",
    appendSystemPrompt: "You are Testbot.",
    cwd: join(agentDir, "work"),
    piAgentDir: join(agentDir, ".pi-agent"),
    extensionSources: [
      ...Object.keys(opts.extraSources ?? {}),
      ...(opts.unnamedSource !== undefined ? [opts.unnamedSource] : []),
    ],
    capabilityBySource: opts.extraSources ?? {},
    capabilityEnv: {},
    tools: opts.tools ?? (opts.setupSoulPath !== undefined ? ["read", "write_soul"] : ["read"]),
    modelLimits: { provider, model: "claude-sonnet-4-6", contextWindow: 200_000 },
    ...(opts.trail && { trail: opts.trail }),
    ...(opts.role !== undefined ? { role: opts.role } : {}),
    ...(opts.think !== undefined ? { thinking: opts.think } : {}),
    ...(opts.admission !== undefined ? { turnAdmission: opts.admission } : {}),
    ...(opts.launch === true ? { launch: true } : {}),
    ...(opts.setupSoulPath !== undefined ? { setupSoulPath: opts.setupSoulPath } : {}),
  };
  const bobFactory = createBobRuntimeFactory({
    config,
    policy: {
      tools: config.tools,
      excludeTools: opts.excludeTools ?? [],
      resident: false,
      allowResidentShell: false,
    },
    deps: { log: () => {}, exit: opts.exit ?? (() => {}) },
    modelRuntime,
    buildSession: opts.buildSession ?? createAgentSessionFromServices,
  });
  const runtime = await createAgentSessionRuntime(bobFactory, {
    cwd: config.cwd,
    agentDir: config.piAgentDir,
    sessionManager: opts.sessions ?? SessionManager.inMemory(config.cwd),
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

/** A voice turn asks for tools in one message, all under one id; the admission prompts the
 *  built session. */
async function voiceTurn(names: string[], trail: TrailRecorder) {
  const fixture = toolFixture();
  let session: RunSession | undefined;
  const admission = createTurnAdmission({
    log: () => {},
    trail,
    voiceSession: async () => voiceTagged(session as RunSession),
  });
  const built = await buildLiveSession({
    trail,
    admission,
    steps: [{ calls: names.map((name) => ({ id: "x", name, args: {} })) }, { text: "DONE" }],
    extraSources: { [fixture]: "tools-fixture" },
    tools: ["reachy_say", "mail_send", "abort_me"],
  });
  session = built.runtime.session as unknown as RunSession;
  admission.start();
  await admission.admitTurn(VOICE, "do it");
  return auditTrail("testbot", root).files.flatMap((file) => file.lines);
}

describe("a voice-origin turn through the real session factory", () => {
  it("records one tool.no with why role and writes no tool line", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const lines = await voiceTurn(["mail_send"], trail);
    const no = lines.filter((l) => l.k === "tool.no");
    expect(no).toHaveLength(1);
    expect(no[0].why).toBe("role");
    expect(no[0].name).toBe("mail_send");
    expect(lines.filter((l) => l.k === "tool")).toHaveLength(0);
    expect(lines.filter((l) => l.k === "turn").map((l) => l.org)).toEqual(["voice"]);
  }, 30_000);

  it("tells the calls of one message apart, also when they share one id", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const names = ["reachy_say", "mail_send", "sk-marker123", "mail_send", "reachy_say"];
    const lines = withoutSettings(await voiceTurn(names, trail));
    const turn = lines.find((l) => l.k === "turn")?.n as number;
    expect(typeof turn).toBe("number");
    const calls = lines.filter((l) => String(l.k).startsWith("tool"));
    expect(calls.map((l) => [l.n, l.k, l.name, l.why ?? l.res, l.step])).toEqual([
      [turn + 3, "tool", "reachy_say", undefined, undefined],
      [turn + 4, "tool.no", "mail_send", "role", undefined],
      [turn + 5, "tool.no", "unlisted", "unknown-tool", undefined],
      [turn + 6, "tool.no", "mail_send", "role", undefined],
      [turn + 7, "tool", "reachy_say", undefined, undefined],
      [turn + 8, "tool.end", "reachy_say", "ok", turn + 3],
      [turn + 9, "tool.end", "reachy_say", "ok", turn + 7],
    ]);
    // One request asked for the calls and one, after them, gave the answer.
    expect(lines.map((l) => l.k).filter((kind) => kind !== "tool")).toEqual([
      "turn",
      "model",
      "model.end",
      "tool.no",
      "tool.no",
      "tool.no",
      "tool.end",
      "tool.end",
      "model",
      "model.end",
      "turn.end",
    ]);
  }, 30_000);

  it("records an unknown tool as unknown-tool", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const lines = await voiceTurn(["sk-marker123"], trail);
    const no = lines.filter((l) => l.k === "tool.no");
    expect(no).toHaveLength(1);
    expect(no[0].why).toBe("unknown-tool");
  }, 30_000);

  it("records a call refused with pi's text for an aborted one as cut-off", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const lines = await voiceTurn(["abort_me"], trail);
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
    const lines = withoutSettings(auditTrail("testbot", root).files.flatMap((file) => file.lines));
    expect(lines.map((l) => l.k)).toEqual([
      "turn",
      "model",
      "model.end",
      "tool",
      "tool.end",
      "model",
      "model.end",
      "turn.end",
    ]);
    expect(lines.filter((l) => l.turn !== undefined).map((l) => l.turn)).toEqual(
      Array(7).fill(lines.find((l) => l.k === "turn")?.n),
    );
    expect(lines.at(-1)?.res).toBe("ok");
  }, 30_000);

  it("ends a turn as failed or cut off with its last model request, and the next one as ok", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const { runtime } = await buildLiveSession({
      trail,
      launch: true,
      steps: [
        { text: "no", stop: "error" },
        { text: "DONE" },
        { text: "no", stop: "aborted" },
        { text: "DONE" },
      ],
    });
    const session = runtime.session as unknown as { prompt(text: string): Promise<void> };
    for (const prompt of ["One.", "Two.", "Three.", "Four."]) await session.prompt(prompt);
    const lines = withoutSettings(auditTrail("testbot", root).files.flatMap((file) => file.lines));
    const ends = lines.filter((l) => l.k === "turn.end").map((l) => l.res);
    expect(ends).toEqual(["failed", "ok", "cut-off", "ok"]);
    const calls = lines.filter((l) => l.k === "model.end").map((l) => l.res);
    expect(calls).toEqual(["failed", "ok", "cut-off", "ok"]);
    expect(lines).toHaveLength(16);
  }, 30_000);

  it("marks only the request that a real compaction sends", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const { runtime } = await buildLiveSession({
      trail,
      launch: true,
      steps: [{ text: "one" }, { text: "two" }, { text: "a summary" }],
    });
    // pi keeps about the last 20,000 tokens, from one message on, and has the rest summed up.
    const long = "word ".repeat(20_000);
    await runtime.session.prompt(long);
    await runtime.session.prompt(long);
    await runtime.session.compact();
    const calls = auditTrail("testbot", root)
      .files.flatMap((file) => file.lines)
      .filter((l) => l.k === "model" || l.k === "model.end");
    expect(calls.map((l) => [l.k, l.use, l.res])).toEqual([
      ["model", undefined, undefined],
      ["model.end", undefined, "ok"],
      ["model", undefined, undefined],
      ["model.end", undefined, "ok"],
      ["model", "summary", undefined],
      ["model.end", "summary", "ok"],
    ]);
  }, 30_000);

  it("marks the request that sums up a branch of the session", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const { runtime } = await buildLiveSession({
      trail,
      launch: true,
      steps: [{ text: "one" }, { text: "two" }, { text: "a summary" }],
    });
    const { session } = runtime;
    await session.prompt("One.");
    const back = session.sessionManager.getLeafId() as string;
    await session.prompt("Two.");
    await session.navigateTree(back, { summarize: true });
    const calls = auditTrail("testbot", root)
      .files.flatMap((file) => file.lines)
      .filter((l) => l.k === "model" || l.k === "model.end");
    expect(calls.map((l) => [l.k, l.use, l.turn === undefined])).toEqual([
      ["model", undefined, false],
      ["model.end", undefined, false],
      ["model", undefined, false],
      ["model.end", undefined, false],
      ["model", "summary", true],
      ["model.end", "summary", true],
    ]);
  }, 30_000);

  it("does not mark an agent's request that runs while a branch is summed up", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const starter = join(root, "starts-a-turn.ts");
    writeFileSync(
      starter,
      `export default function (pi) {
  pi.on("session_before_tree", () => {
    const content = [{ type: "text", text: "carry on" }];
    pi.sendMessage({ customType: "probe", content, display: false }, { triggerTurn: true });
  });
}
`,
    );
    const during: boolean[] = [];
    const both = Promise.withResolvers<void>();
    const overlap: ScriptStep = {
      text: "an answer",
      // Which of the two an answer belongs to: only the agent's request has this text.
      input: ({ messages }) => (JSON.stringify(messages).includes("carry on") ? 7 : 9),
      before: () => {
        during.push(live.runtime.session.isCompacting);
        if (during.length === 2) both.resolve();
        return both.promise;
      },
    };
    const live = await buildLiveSession({
      trail,
      launch: true,
      extraSources: { [starter]: "starts-a-turn" },
      steps: [{ text: "one" }, { text: "two" }, overlap],
    });
    const { session } = live.runtime;
    await session.prompt("One.");
    const back = session.sessionManager.getLeafId() as string;
    await session.prompt("Two.");
    await session.navigateTree(back, { summarize: true });
    await session.waitForIdle();
    expect(during).toEqual([true, true]);
    const lines = auditTrail("testbot", root).files.flatMap((file) => file.lines);
    const ends = lines.filter((l) => l.k === "model.end").slice(2);
    const pairs = ends.map((end) => [end.in, end.use, lines.find((l) => l.n === end.step)?.use]);
    expect(pairs.sort()).toEqual([
      [7, undefined, undefined],
      [9, "summary", "summary"],
    ]);
  }, 30_000);

  it("records the request with which pi keeps the provider's cache while another one is open", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const refreshed = Promise.withResolvers<void>();
    const limits: unknown[] = [];
    const { runtime } = await buildLiveSession({
      trail,
      launch: true,
      // pi asks again ten seconds before this cache ends, so after 50 ms.
      model: {
        promptCache: { short: 10.05 },
        cost: { input: 10, output: 10, cacheRead: 1, cacheWrite: 0 },
      },
      steps: [
        { text: "one", input: 100_000 },
        { text: "two", before: () => refreshed.promise },
        {
          text: "k",
          before: (options) => {
            limits.push(options?.maxTokens);
            refreshed.resolve();
          },
        },
      ],
    });
    await runtime.session.prompt("One.");
    await runtime.session.prompt("Two.");
    expect(limits).toEqual([1]);
    const lines = auditTrail("testbot", root).files.flatMap((file) => file.lines);
    const second = lines.findLast((l) => l.k === "turn")?.n;
    const calls = lines.filter((l) => l.turn === second && String(l.k).startsWith("model"));
    const [own, refresh, ...ends] = calls;
    expect([own?.k, own?.use, refresh?.k, refresh?.use]).toEqual([
      "model",
      undefined,
      "model",
      "refresh",
    ]);
    // Either answer can be there first.
    const byStep = ends.sort((one, other) => Number(one.step) - Number(other.step));
    expect(byStep.map((l) => [l.k, l.step, l.use, l.res])).toEqual([
      ["model.end", own?.n, undefined, "ok"],
      ["model.end", refresh?.n, "refresh", "ok"],
    ]);
  }, 30_000);

  it("keeps the reason of a refused refresh apart from that of the turn's own request, with and without a trail", async () => {
    const reason = { 402: "payment", 429: "limit" } as const;
    for (const own of [402, 429] as const)
      for (const recorded of [true, false]) {
        const agent = `refused-${own}-${recorded}`;
        const trail = recorded ? new TrailRecorder({ agent, home: root }) : undefined;
        let session: RunSession | undefined;
        const admission = createTurnAdmission({
          log: () => {},
          ...(trail && { trail }),
          voiceSession: async () => voiceTagged(session as RunSession),
        });
        const refreshed = Promise.withResolvers<void>();
        const refused = async (options: SimpleStreamOptions | undefined, status: number) =>
          options?.onResponse?.({ status, headers: {} }, {} as never);
        const refresh = own === 402 ? 429 : 402;
        const { runtime } = await buildLiveSession({
          trail,
          admission,
          extraSources: { [toolFixture()]: "tools-fixture" },
          tools: ["reachy_say"],
          model: {
            promptCache: { short: 10.05 },
            cost: { input: 10, output: 10, cacheRead: 1, cacheWrite: 0 },
          },
          steps: [
            { calls: [{ id: "t1", name: "reachy_say", args: {} }], input: 100_000 },
            {
              stop: "error",
              // It is refused before the refresh and ends after it.
              before: async (options) => {
                await refused(options, own);
                await refreshed.promise;
                await new Promise((resolve) => setTimeout(resolve, 20));
              },
            },
            {
              stop: "error",
              before: async (options) => {
                await refused(options, refresh);
                refreshed.resolve();
              },
            },
          ],
        });
        session = runtime.session as unknown as RunSession;
        admission.start();
        const failure = await admission.admitTurn(VOICE, "Do it.").catch((error) => error);
        expect([failure.name, failure.class]).toEqual(["ProviderRefusedError", reason[own]]);
        const lines = auditTrail(agent, root).files.flatMap((file) => file.lines);
        const ends = lines.filter((l) => l.k === "model.end").map((l) => [l.use, l.res]);
        const all = [
          [undefined, "ok"],
          ["refresh", reason[refresh]],
          [undefined, reason[own]],
        ];
        expect(ends).toEqual(recorded ? all : []);
      }
  }, 30_000);

  /** A model that is asked once more, by work of the first request, when `gate` opens. */
  const leaveBehind = (gate: Promise<void>, runtime: () => ModelRuntime, model: () => unknown) => {
    const left: { late?: Promise<unknown> } = {};
    const before = () => {
      const ask = () =>
        runtime()
          .streamSimple(model() as never, { messages: [] })
          .result();
      left.late ??= gate.then(ask);
    };
    return { left, before };
  };

  for (const full of [false, true])
    it(`leaves what a turn's work asks for later out of the turn, ${full ? "also when its end could not be written" : "once it has ended"}`, async () => {
      const write = (fd: number, data: Buffer): number => {
        if (full && data.includes('"k":"turn.end"'))
          throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        return writeSync(fd, data);
      };
      const trail = new TrailRecorder({ agent: "testbot", home: root, write });
      let session: RunSession | undefined;
      const voiceSession = async () => voiceTagged(session as RunSession);
      const admission = createTurnAdmission({ log: () => {}, trail, voiceSession });
      const over = Promise.withResolvers<void>();
      const { left, before } = leaveBehind(
        over.promise,
        () => built.runtime.session.modelRuntime,
        () => built.runtime.session.model,
      );
      const steps = [
        { text: "one", input: 10, before },
        { text: "two", input: 20 },
      ];
      const built = await buildLiveSession({ trail, admission, steps });
      session = built.runtime.session as unknown as RunSession;
      admission.start();
      await admission.admitTurn(VOICE, "Do it.");
      over.resolve();
      await left.late;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const read = auditTrail("testbot", root);
      const lines = read.files.flatMap((file) => file.lines);
      const own = lines.find((l) => l.k === "turn")?.n;
      const kinds = ["model", "model.end", "turn.end", "gap"];
      const seen = lines.filter((l) => kinds.includes(String(l.k)));
      expect(seen.map((l) => [l.k, l.turn, l.in ?? l.why])).toEqual([
        ["model", own, undefined],
        ["model.end", own, 10],
        full ? ["gap", undefined, "disk-full"] : ["turn.end", own, undefined],
        ["model", undefined, undefined],
        ["model.end", undefined, 20],
      ]);
      const report = formatReport(read).join("\n");
      const one = `1 model calls (${STUB_PROVIDER} claude-sonnet-4-6 ok 1;`;
      const res = full ? "open" : "ok";
      expect(report).toContain(`turn voice: ${res} — ${one} 10 tokens in, 0 out)`);
      expect(report).toContain(`outside a turn: ${one} 20 tokens in, 0 out)`);
    }, 30_000);

  it("counts a request whose first line could not be written, in a turn and outside", async () => {
    const write = (fd: number, data: Buffer): number => {
      if (data.includes('"k":"model"'))
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      return writeSync(fd, data);
    };
    const trail = new TrailRecorder({ agent: "testbot", home: root, write });
    const steps = [
      { text: "one", input: 10 },
      { text: "two", input: 20 },
    ];
    const { runtime } = await buildLiveSession({ trail, launch: true, steps });
    await (runtime.session as unknown as { prompt(text: string): Promise<void> }).prompt("One.");
    const { modelRuntime, model } = runtime.session;
    await modelRuntime.streamSimple(model as never, { messages: [] }).result();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const read = auditTrail("testbot", root);
    const lines = read.files.flatMap((file) => file.lines);
    const own = lines.find((l) => l.k === "turn")?.n;
    const kinds = ["gap", "model", "model.end"];
    const seen = lines.filter((l) => kinds.includes(String(l.k)));
    expect(seen.map((l) => [l.k, l.turn, l.step, l.in ?? l.why])).toEqual([
      ["gap", undefined, undefined, "disk-full"],
      ["model.end", own, undefined, 10],
      ["gap", undefined, undefined, "disk-full"],
      ["model.end", undefined, undefined, 20],
    ]);
    const report = formatReport(read).join("\n");
    const one = `1 model calls (${STUB_PROVIDER} claude-sonnet-4-6 ok 1;`;
    expect(report).toContain(`turn run: ok — ${one} 10 tokens in, 0 out)`);
    expect(report).toContain(`outside a turn: ${one} 20 tokens in, 0 out)`);
  }, 30_000);

  for (const org of ["run", "setup"])
    it(`counts a late request of a terminal session to the turn that is open then (${org})`, async () => {
      const trail = new TrailRecorder({ agent: "testbot", home: root });
      const second = Promise.withResolvers<void>();
      const { left, before } = leaveBehind(
        second.promise,
        () => built.runtime.session.modelRuntime,
        () => built.runtime.session.model,
      );
      const during = async () => {
        second.resolve();
        await left.late;
      };
      const steps = [
        { text: "one", input: 10, before },
        { text: "two", input: 20, before: during },
        { text: "late", input: 77 },
      ];
      const kind =
        org === "run" ? { launch: true } : { setupSoulPath: join(root, "testbot", "soul.md") };
      const built = await buildLiveSession({ trail, ...kind, steps });
      const session = built.runtime.session as unknown as { prompt(text: string): Promise<void> };
      for (const prompt of ["One.", "Two."]) await session.prompt(prompt);
      const read = auditTrail("testbot", root);
      const lines = read.files.flatMap((file) => file.lines);
      const turns = lines.filter((l) => l.k === "turn").map((l) => l.n);
      const ends = lines.filter((l) => l.k === "model.end").map((l) => [l.turn, l.in]);
      expect(ends).toEqual([
        [turns[0], 10],
        [turns[1], 77],
        [turns[1], 20],
      ]);
      const report = formatReport(read).filter((line) => line.includes(` turn ${org}: `));
      expect(report.map((line) => line.replace(/.*; /, ""))).toEqual([
        "10 tokens in, 0 out)",
        "97 tokens in, 0 out)",
      ]);
    }, 30_000);

  it("says failed for an answer that comes later, and has no line for fetching it, for a picture and for a class", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const { runtime } = await buildLiveSession({ trail, launch: true, steps: [{ text: "one" }] });
    const { modelRuntime, model } = runtime.session;
    const faux = fauxProvider({ provider: "faux", deferred: {} });
    faux.setResponses([fauxAssistantMessage("at once"), fauxAssistantMessage("later")]);
    const asked: string[] = [];
    const output = [{ type: "image" as const, data: "AAAA", mimeType: "image/png" }];
    const answers = { ready: { type: "bool" as const, probability: 0.9 } };
    const given = <T extends object>(
      what: string,
      model: { provider: string; id: string },
      own: T,
    ) => {
      asked.push(what);
      const names = { api: "faux", provider: model.provider, model: model.id };
      return { ...names, ...own, stopReason: "stop" as const, timestamp: 1 };
    };
    modelRuntime.registerNativeProvider({
      ...faux.provider,
      generateImages: async (model) => given("picture", model, { output }),
      classify: async (model) => given("class", model, { answers }),
    });
    const chat = faux.getModel();
    const nothing = { messages: [] };
    const now = await modelRuntime.streamSimple(chat, nothing).result();
    const handle = await modelRuntime.streamSimple(chat, nothing, { deferred: true }).result();
    const later = await modelRuntime.fetchDeferred(chat, handle.deferred as never);
    // A provider that does not know the option answers at once.
    const plain = modelRuntime.streamSimple(model as never, nothing, { deferred: true });
    const other = (type: string) => ({ ...chat, type }) as never;
    const picture = await modelRuntime.generateImages(other("image"), { input: [] });
    const ready = {
      type: "bool" as const,
      instructions: "Ready?",
      criteria: { true: "y", false: "n" },
    };
    const judged = await modelRuntime.classify(other("classifier"), {
      state: {},
      questions: { ready },
    });
    expect([picture.output, judged.answers]).toEqual([output, answers]);
    const all = [now, handle, later, await plain.result(), picture, judged];
    expect(all.map((one) => one.stopReason)).toEqual([
      "stop",
      "deferred",
      "stop",
      "stop",
      "stop",
      "stop",
    ]);
    expect(asked).toEqual(["picture", "class"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lines = auditTrail("testbot", root).files.flatMap((file) => file.lines);
    const calls = lines.filter((l) => String(l.k).startsWith("model"));
    expect(calls.map((l) => [l.k, l.prov, l.res])).toEqual([
      ["model", "faux", undefined],
      ["model.end", "faux", "ok"],
      ["model", "faux", undefined],
      ["model.end", "faux", "failed"],
      ["model", STUB_PROVIDER, undefined],
      ["model.end", STUB_PROVIDER, "ok"],
    ]);
  }, 30_000);

  it("has no open turn for what a one-shot run or a talk leaves behind", async () => {
    for (const org of ["run", "talk"]) {
      const trail = new TrailRecorder({ agent: org, home: root });
      const over = Promise.withResolvers<void>();
      const open: unknown[] = [];
      let late: Promise<unknown> | undefined;
      const look = () => {
        open.push(trail.openTurn?.n);
        late = over.promise.then(() => open.push(trail.openTurn?.n));
      };
      if (org === "run") {
        const sessionFactory = await liveFactory(trail, [{ text: "DONE", before: look }]);
        await runAgent({ name: "testbot", agentsRoot: root, prompt: "Go.", sessionFactory, trail });
      } else {
        const input = new PassThrough();
        const answer = async () => {
          look();
          input.end();
          return undefined;
        };
        input.write("A question?\n");
        await converse(org, answer, () => true, trail, { input, output: new PassThrough() });
      }
      over.resolve();
      await late;
      const lines = auditTrail(org, root).files.flatMap((file) => file.lines);
      const turn = lines.find((l) => l.k === "turn");
      expect([turn?.org, lines.filter((l) => l.k === "turn.end").length]).toEqual([org, 1]);
      expect(open).toEqual([turn?.n, undefined]);
    }
  }, 30_000);

  it("says what a request is for by its option, on both ways to the model", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const { runtime } = await buildLiveSession({ trail, launch: true, steps: [{ text: "one" }] });
    const { modelRuntime, model } = runtime.session;
    const cases: Array<[object, string | undefined]> = [
      [{ disableContinuation: true }, "refresh"],
      [{ cacheRetention: "none" }, "summary"],
      [{ disableContinuation: true, cacheRetention: "none" }, "refresh"],
      [{ disableContinuation: false }, undefined],
    ];
    for (const [options] of cases)
      for (const way of ["streamSimple", "stream"] as const)
        await modelRuntime[way](model as never, { messages: [] }, options).result();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lines = auditTrail("testbot", root).files.flatMap((file) => file.lines);
    const uses = (k: string) => lines.filter((l) => l.k === k).map((l) => l.use);
    const wanted = cases.flatMap(([, use]) => [use, use]);
    expect([uses("model"), uses("model.end")]).toEqual([wanted, wanted]);
  }, 30_000);

  it("records what pi sends for a virtual model once, with the model that was chosen", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    let sent = 0;
    const step = { text: "one", input: 19, before: () => void sent++ };
    const { runtime } = await buildLiveSession({ trail, launch: true, steps: [step] });
    const models = runtime.session.modelRuntime;
    const chosen = models.getModel(STUB_PROVIDER, "claude-sonnet-4-6");
    const routes = [
      () => ({ model: chosen as never, thinkingLevel: "off" as const }),
      () => {
        throw new Error("no choice");
      },
    ];
    for (const [index, route] of routes.entries()) {
      const names = { provider: "router", id: `choice-${index}` };
      models.registerVirtualModel({ ...names, name: "Choice", route });
      const virtual = models.getModel(names.provider, names.id);
      await models.streamSimple(virtual as never, { messages: [] }).result();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lines = auditTrail("testbot", root).files.flatMap((file) => file.lines);
    const calls = lines.filter((l) => String(l.k).startsWith("model"));
    expect([sent, calls.map((l) => [l.k, l.prov, l.model, l.in, l.res])]).toEqual([
      1,
      [
        ["model", STUB_PROVIDER, "claude-sonnet-4-6", undefined, undefined],
        ["model.end", STUB_PROVIDER, "claude-sonnet-4-6", 19, "ok"],
      ],
    ]);
  }, 30_000);

  it("records failed on a non-cancelled settlement after a session save failure, including during a second request", async () => {
    const read = { calls: [{ id: "t1", name: "read", args: { path: "note.txt" } }] };
    for (const [name, first, wanted] of [
      ["after-ok", [{ text: "DONE" }], ["ok", "failed"]],
      ["after-cut", [{ text: "no", stop: "aborted" }], ["cut-off", "failed"]],
      ["second-request", [read], ["failed"]],
    ] as const) {
      const sessions = SessionManager.create(join(root, "testbot", "work"), join(root, name));
      const spoil = () => {
        const file = sessions.getSessionFile() as string;
        rmSync(file);
        mkdirSync(file);
      };
      const trail = new TrailRecorder({ agent: name, home: root });
      const { runtime } = await buildLiveSession({
        trail,
        launch: true,
        sessions,
        steps: [...first, { text: "DONE", ...(name === "second-request" && { before: spoil }) }],
      });
      const session = runtime.session as unknown as { prompt(text: string): Promise<void> };
      if (name !== "second-request") {
        await session.prompt("One.");
        spoil();
      }
      await expect(session.prompt("Two.")).rejects.toThrow(/EISDIR/);
      const lines = auditTrail(name, root).files.flatMap((file) => file.lines);
      const ends = lines.filter((l) => l.k === "turn.end");
      expect(ends.map((l) => l.res)).toEqual([...wanted]);
      const turns = lines.filter((l) => l.k === "turn");
      expect(ends.map((l) => l.turn)).toEqual(turns.map((l) => l.n));
    }
  }, 30_000);

  it("records cut-off on a cancelled settlement after a session save failure", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const sessions = SessionManager.create(join(root, "testbot", "work"), join(root, "saved"));
    const open = Promise.withResolvers<void>();
    const { runtime } = await buildLiveSession({
      trail,
      launch: true,
      sessions,
      steps: [{ text: "DONE" }, { untilAborted: () => open.resolve() }],
    });
    const session = runtime.session as unknown as {
      prompt(text: string): Promise<void>;
      abort(): Promise<void>;
    };
    await session.prompt("One.");
    const second = session.prompt("Two.").then(
      () => "saved",
      (err: Error) => err.message,
    );
    await open.promise;
    const file = sessions.getSessionFile() as string;
    rmSync(file);
    mkdirSync(file);
    await session.abort().catch(() => {});
    expect(await second).toMatch(/EISDIR/);
    const lines = auditTrail("testbot", root).files.flatMap((f) => f.lines);
    const turns = lines.filter((l) => l.k === "turn").map((l) => l.n);
    const ends = lines.filter((l) => l.k === "turn.end").map((l) => [l.turn, l.res]);
    expect(ends).toEqual([
      [turns[0], "ok"],
      [turns[1], "cut-off"],
    ]);
  }, 30_000);

  it("writes turn.end once as cut-off when disposed while its model request is open", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const started = Promise.withResolvers<void>();
    const { runtime } = await buildLiveSession({
      trail,
      launch: true,
      steps: [{ untilAborted: () => started.resolve() }],
    });
    const session = runtime.session as unknown as { prompt(text: string): Promise<void> };
    const prompted = session.prompt("Read note.txt.");
    await started.promise;
    await runtime.dispose();
    await prompted;
    const ends = auditTrail("testbot", root)
      .files.flatMap((file) => file.lines)
      .filter((l) => l.k === "turn.end");
    expect(ends).toHaveLength(1);
    expect(ends[0].res).toBe("cut-off");
  }, 30_000);

  it("records failed, tool.no cut-off, and turn cut-off when aborted before run", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const { runtime } = await buildLiveSession({
      trail,
      launch: true,
      steps: [
        {
          calls: [
            { id: "c1", name: "read", args: { path: "note.txt" } },
            { id: "c2", name: "read", args: { path: "note.txt" } },
          ],
        },
        { text: "DONE" },
      ],
    });
    let aborting: Promise<void> | undefined;
    runtime.session.subscribe((event) => {
      if (event.type === "tool_execution_start" && event.toolCallId === "c2") {
        aborting = runtime.session.abort();
      }
    });
    await runtime.session.prompt("Read note.txt twice.");
    expect(aborting).toBeDefined();
    await aborting;
    const read = auditTrail("testbot", root);
    const lines = withoutSettings(read.files.flatMap((file) => file.lines));
    const turn = lines.find((l) => l.k === "turn")?.n as number;
    expect(typeof turn).toBe("number");
    const others = lines.filter((l) => l.k !== "model" && l.k !== "model.end");
    expect(others.map((l) => [l.n, l.k, l.name, l.why ?? l.res, l.step])).toEqual([
      [turn, "turn", undefined, undefined, undefined],
      [turn + 3, "tool", "read", undefined, undefined],
      [turn + 4, "tool.no", "read", "cut-off", undefined],
      [turn + 5, "tool.end", "read", "failed", turn + 3],
      [turn + 8, "turn.end", undefined, "cut-off", undefined],
    ]);
    for (const line of lines.slice(1)) expect(line.turn).toBe(turn);
    expect(read.findings).toHaveLength(0);
  }, 30_000);
});

describe("a setup session records one setup turn per agent run", () => {
  it("writes one turn and turn.end per agent run with org setup", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const { runtime } = await buildLiveSession({
      trail,
      setupSoulPath: join(root, "testbot", "soul.md"),
      steps: [{ text: "first" }, { text: "second" }],
    });
    const session = runtime.session as unknown as { prompt(text: string): Promise<void> };
    await session.prompt("First prompt.");
    let lines = auditTrail("testbot", root).files.flatMap((file) => file.lines);
    expect(lines.filter((l) => l.k === "turn")).toHaveLength(1);
    expect(lines.filter((l) => l.k === "turn.end")).toHaveLength(1);
    for (const line of lines.filter((l) => l.k === "turn" || l.k === "turn.end")) {
      expect(line.org).toBe("setup");
    }

    await session.prompt("Second prompt.");
    lines = auditTrail("testbot", root).files.flatMap((file) => file.lines);
    expect(lines.filter((l) => l.k === "turn")).toHaveLength(2);
    expect(lines.filter((l) => l.k === "turn.end")).toHaveLength(2);
    for (const line of lines.filter((l) => l.k === "turn" || l.k === "turn.end")) {
      expect(line.org).toBe("setup");
    }
  }, 30_000);
});

describe("runAgent keeps one turn across its own re-prompts", () => {
  it("puts a second prompt for open work in the same turn", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    const factory = await liveFactory(trail, [
      { thinking: "the note is short" },
      { calls: [{ id: "t1", name: "read", args: { path: "note.txt" } }] },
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
    const read = auditTrail("testbot", root);
    const lines = read.files.flatMap((file) => file.lines);
    const turns = lines.filter((l) => l.k === "turn");
    expect(turns).toHaveLength(1);
    const ends = lines.filter((l) => l.k === "turn.end");
    expect(ends).toHaveLength(1);
    expect(ends[0].res).toBe("ok");
    const toolLines = lines.filter((l) => l.k === "tool");
    const toolEnds = lines.filter((l) => l.k === "tool.end");
    expect(toolLines).toHaveLength(1);
    expect(toolEnds).toHaveLength(1);
    expect(toolLines[0].turn).toBe(turns[0].n);
    expect(toolEnds[0].turn).toBe(turns[0].n);
    expect(toolEnds[0].step).toBe(toolLines[0].n);
    expect(toolEnds[0].res).toBe("ok");
    const reportTurns = formatReport(read).filter((line) =>
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} turn /.test(line),
    );
    expect(reportTurns).toHaveLength(1);
    expect(reportTurns[0]).toContain("read 1");
    expect(read.findings).toHaveLength(0);
  }, 30_000);

  it("ends as timeout when the run reaches its time limit", async () => {
    const trail = new TrailRecorder({ agent: "testbot", home: root });
    // The limit is reached when the request is open.
    let reached = (): void => {};
    const timer = {
      setTimeout: (callback: () => void, ms: number) => {
        if (ms === 12_345) reached = callback;
        return setTimeout(() => {}, 0);
      },
      clearTimeout,
    };
    const res = await runAgent({
      name: "testbot",
      agentsRoot: root,
      prompt: "Read note.txt.",
      sessionFactory: await liveFactory(trail, [{ untilAborted: () => reached() }]),
      trail,
      wallClockMs: 12_345,
      timer,
    });
    expect(res.exitCode).toBe(1);
    const lines = withoutSettings(auditTrail("testbot", root).files.flatMap((file) => file.lines));
    const turn = lines.find((l) => l.k === "turn")?.n;
    expect(lines.map((l) => [l.k, l.turn, l.res])).toEqual([
      ["turn", undefined, undefined],
      ["model", turn, undefined],
      ["model.end", turn, "cut-off"],
      ["turn.end", turn, "timeout"],
    ]);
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
    const ends = auditTrail("testbot", root)
      .files.flatMap((file) => file.lines)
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
    expect(auditTrail("testbot", root).files).toHaveLength(0);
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

const MAIL_INPUT = serializeMailTurnInput({
  sender: "flint",
  messageId: "m-1",
  body: "Reply ok.",
});

function scriptedMailSession(end: { content: readonly unknown[]; stopReason: string }): RunSession {
  const listeners: Array<(e: unknown) => void> = [];
  return {
    subscribe(listener) {
      listeners.push(listener as (e: unknown) => void);
      return () => {};
    },
    async prompt() {
      for (const listener of listeners) {
        listener({ type: "message_end", message: { role: "assistant", ...end } });
      }
    },
    dispose() {},
  };
}

describe("a mail turn records its trail under BOB_STATE_DIR", () => {
  const cases = [
    ["final text", { content: [{ type: "text", text: "SMOKE-OK" }], stopReason: "stop" }, 0, "ok"],
    [
      "tool-only (silent)",
      {
        content: [{ type: "toolCall", id: "t1", name: "flair_search", arguments: {} }],
        stopReason: "stop",
      },
      0,
      "ok",
    ],
    ["error-ended", { content: [], stopReason: "error" }, 1, "failed"],
  ] as const;

  for (const [label, end, expectedCode, expectedRes] of cases) {
    it(`writes one mail turn ending ${expectedRes} (${label})`, async () => {
      const code = await runMailTurnLaunch({
        name: "testbot",
        input: MAIL_INPUT,
        agentsRoot: root,
        sessionFactory: async () => scriptedMailSession(end),
        write: async () => {},
      });
      expect(code).toBe(expectedCode);
      const read = auditTrail("testbot");
      const stateDir = process.env.BOB_STATE_DIR as string;
      expect(read.files).toHaveLength(1);
      expect(read.files[0].path.startsWith(`${join(stateDir, "trail", "testbot")}${sep}`)).toBe(
        true,
      );
      expect(read.findings).toHaveLength(0);
      const lines = read.files.flatMap((file) => file.lines);
      const turns = lines.filter((l) => l.k === "turn");
      const ends = lines.filter((l) => l.k === "turn.end");
      expect(turns).toHaveLength(1);
      expect(ends).toHaveLength(1);
      expect(turns[0].org).toBe("mail");
      expect(ends[0].org).toBe("mail");
      expect(ends[0].res).toBe(expectedRes);
    }, 30_000);
  }
});

describe("a terminal session writes stop when the mode exits the process", () => {
  for (const kind of ["launch", "setup"] as const) {
    it(`writes start and stop 0 for a ${kind} config`, () => {
      const agentsRoot = join(root, "agents");
      const script = join(root, "terminal-exit.ts");
      const shellDir = join(import.meta.dir, "../../src/shell");
      const initMod = JSON.stringify(join(shellDir, "init.ts"));
      const runMod = JSON.stringify(join(shellDir, "run.ts"));
      const sessionMod = JSON.stringify(join(shellDir, "session.ts"));
      const recordMod = JSON.stringify(join(shellDir, "trail/record.ts"));
      writeFileSync(
        script,
        [
          `import { readFileSync, writeFileSync } from "node:fs";`,
          `import { join } from "node:path";`,
          `import { initAgent } from ${initMod};`,
          `import { resolveRunConfig } from ${runMod};`,
          `import { runInteractiveSession, SETUP_TOOL_POLICY } from ${sessionMod};`,
          `import { openTrail } from ${recordMod};`,
          `const [agentsRootArg = "", modeKind = ""] = process.argv.slice(2);`,
          `const agent = "terminal-bot";`,
          `initAgent({`,
          `  name: agent,`,
          `  role: "ea",`,
          `  provider: "ollama",`,
          `  model: "m",`,
          `  contextWindow: 262_144,`,
          `  baseUrl: "http://127.0.0.1:11434/v1",`,
          `  agentsRoot: agentsRootArg,`,
          `  flairKeysDir: join(agentsRootArg, ".flair", "keys"),`,
          `  skipFlair: true,`,
          `});`,
          // The same role, in quotes and with spaces, as a person may write it.
          `const yaml = join(agentsRootArg, agent, "bob.yaml");`,
          `writeFileSync(yaml, readFileSync(yaml, "utf8").replace("role: ea", 'role: " ea "'));`,
          `const resolved = resolveRunConfig({ name: agent, agentsRoot: agentsRootArg });`,
          `const trail = openTrail({ agent });`,
          `const isSetup = modeKind === "setup";`,
          `await runInteractiveSession({`,
          `  config: isSetup`,
          `    ? {`,
          `        ...resolved.config,`,
          `        trail,`,
          `        setupSoulPath: join(agentsRootArg, agent, "soul.md"),`,
          `        tools: [...SETUP_TOOL_POLICY.tools],`,
          `        excludeTools: [...SETUP_TOOL_POLICY.excludeTools],`,
          `      }`,
          `    : { ...resolved.config, trail, launch: true },`,
          `  policy: isSetup ? SETUP_TOOL_POLICY : resolved.policy,`,
          `  modeFactory: (runtime) => ({`,
          `    run: async () => {`,
          `      await runtime.dispose();`,
          `      process.exit(0);`,
          `    },`,
          `  }),`,
          `});`,
        ].join("\n"),
      );
      const run = spawnSync(process.execPath, [script, agentsRoot, kind], {
        env: process.env,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(run.status).toBe(0);
      const read = auditTrail("terminal-bot");
      expect(read.findings).toHaveLength(0);
      const lines = read.files.flatMap((file) => file.lines);
      expect(lines.filter((l) => l.k === "start" || l.k === "stop").map((l) => l.k)).toEqual([
        "start",
        "stop",
      ]);
      expect(lines.at(-1)?.rc).toBe(0);
      const sets = lines.filter((l) => l.k === "set");
      expect(sets).toHaveLength(1);
      expect(sets[0]).toMatchObject({ role: "ea", prov: "ollama", model: "m" });
      expect(Object.hasOwn(sets[0], "think")).toBe(false);
    }, 30_000);
  }
});
