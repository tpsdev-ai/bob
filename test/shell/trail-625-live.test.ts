// bob#625 round 1: the trail through a REAL pi session with a scripted model.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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
  createAgentSessionRuntime,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { type RunSession, type RunSessionFactory, runAgent } from "../../src/shell/run.js";
import { assertTrailExtensionLoaded, createBobRuntimeFactory } from "../../src/shell/session.js";
import { auditTrail, readTrail } from "../../src/shell/trail/audit.js";
import { createTrailExtension } from "../../src/shell/trail/extension.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";

const STUB_PROVIDER = "bob-trail-stub";
const STUB_API = "bob-trail-stub-api";

let root: string;
const runtimes: Array<{ dispose(): Promise<void> }> = [];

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

/** Call 1: three tool calls. Call 2: a final answer. */
function scriptedProvider() {
  let calls = 0;
  return (
    model: Model<string>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    const call = ++calls;
    queueMicrotask(async () => {
      try {
        await options?.onPayload?.(
          {
            model: model.id,
            system: [{ type: "text", text: getCurrentSystemPrompt(context.messages) }],
            messages: context.messages.filter((m) => m.role !== "system"),
          },
          model,
        );
        if (call === 1) {
          const content = [
            { type: "toolCall", id: "t1", name: "read", arguments: { path: "note.txt" } },
            { type: "toolCall", id: "t2", name: "sk-live-marker123", arguments: {} },
            { type: "toolCall", id: "t3", name: "read", arguments: { path: 42 } },
          ];
          const message = toolMessage(model, content, "toolUse");
          stream.push({ type: "done", reason: "toolUse", message: message as never });
          stream.end(message as never);
          return;
        }
        const message = toolMessage(
          model,
          [{ type: "text", text: "DONE: read the note." }],
          "stop",
        );
        stream.push({ type: "done", reason: "stop", message: message as never });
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

async function liveFactory(trail: TrailRecorder): Promise<RunSessionFactory> {
  const modelRuntime = await ModelRuntime.create({
    authPath: join(root, "testbot", ".pi-agent", "auth.json"),
    modelsPath: null,
  });
  modelRuntime.registerProvider(STUB_PROVIDER, {
    name: "Stub",
    apiKey: "stub-key",
    api: STUB_API,
    baseUrl: "http://localhost:0",
    streamSimple: scriptedProvider(),
    models: [
      {
        id: "claude-sonnet-4-6",
        name: "Stub",
        api: STUB_API,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 4096,
      },
    ],
  });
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
