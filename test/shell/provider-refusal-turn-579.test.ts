// bob#579 slice 1 — through the real session factory and the real admission:
// the measured SSE and WebSocket shapes reject the turn with class `limit` and
// the reset time; a retried 503 does not; message text never decides.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionRuntime,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { startCronScheduler, type TimerHandle } from "../../src/shell/cron.js";
import { startPersistent } from "../../src/shell/persistent.js";
import { ProviderRefusedError } from "../../src/shell/provider-refusal.js";
import type { RunSession, RunSessionFactory } from "../../src/shell/run.js";
import { createBobRuntimeFactory } from "../../src/shell/session.js";

const STUB_PROVIDER = "bob-refusal-stub-579";
const STUB_API = "bob-refusal-stub-579-api";
const STUB_MODEL = "model-a";
const CONTEXT_WINDOW = 100_000;
const RESET_SECONDS = 1798322300;

// The measured body of a real usage limit (pi 1.7.0).
const LIMIT_BODY = JSON.stringify({
  error: {
    type: "usage_limit_reached",
    message: "The usage limit has been reached",
    plan_type: "example-plan",
    resets_at: RESET_SECONDS,
    resets_in_seconds: 341361,
  },
});

type Shape = "sseLimit" | "wsLimit" | "retry503" | "textLimit" | "ok";

function errorMessage(model: Model<string>, text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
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
    stopReason: "error",
    errorMessage: text,
    timestamp: Date.now(),
  };
}

function failure(stream: AssistantMessageEventStream, failed: AssistantMessage): void {
  stream.push({ type: "error", reason: "error", error: failed as never });
  stream.end(failed);
}

function provider(shape: Shape) {
  return (
    model: Model<string>,
    _context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      try {
        if (shape === "sseLimit") {
          // pi's own HTTP boundary: the status and the body it folds into text.
          await options?.fetch?.("https://provider-a.example/v1/responses", {
            method: "POST",
          });
          await options?.onResponse?.({ status: 429, headers: {} }, model);
          failure(stream, errorMessage(model, "Codex error: The usage limit has been reached"));
          return;
        }
        if (shape === "wsLimit") {
          await options?.onProviderStreamEvent?.(
            {
              type: "error",
              error: {
                type: "usage_limit_reached",
                message: "The usage limit has been reached",
                plan_type: "example-plan",
                resets_at: RESET_SECONDS,
                resets_in_seconds: 341361,
              },
              status_code: 429,
              headers: {},
            },
            model,
          );
          failure(stream, errorMessage(model, "Codex error: The usage limit has been reached"));
          return;
        }
        if (shape === "retry503") {
          await options?.onResponse?.({ status: 503, headers: {} }, model);
          await options?.onResponse?.({ status: 200, headers: {} }, model);
        }
        if (shape === "textLimit") {
          await options?.onResponse?.({ status: 400, headers: {} }, model);
          failure(stream, errorMessage(model, "usage limit reached"));
          return;
        }
        const answer: AssistantMessage = {
          role: "assistant",
          content: [{ type: "text", text: "answer" }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        };
        stream.push({ type: "done", reason: "stop", message: answer });
        stream.end(answer);
      } catch (err) {
        failure(stream, errorMessage(model, err instanceof Error ? err.message : String(err)));
      }
    })();
    return stream;
  };
}

let root: string;
const realFetch = globalThis.fetch;
const runtimes: Array<{ dispose(): Promise<void> }> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-refusal-579-"));
  const agentDir = join(root, "testbot");
  mkdirSync(join(agentDir, "work"), { recursive: true });
  mkdirSync(join(agentDir, ".pi-agent"));
  writeFileSync(
    join(agentDir, "bob.yaml"),
    `agent:\n  id: testbot\n  role: reviewer\nprovider:\n  name: anthropic\n  model: ${STUB_MODEL}\n  context_window: ${CONTEXT_WINDOW}\ntools:\n  allow:\n    - read\n`,
  );
  writeFileSync(join(agentDir, "soul.md"), "You are Testbot.");
  // The fake provider's HTTP boundary: the measured limit body.
  globalThis.fetch = (async () =>
    new Response(LIMIT_BODY, {
      status: 429,
      headers: { "content-type": "application/json" },
    })) as typeof globalThis.fetch;
});

afterEach(() => {
  for (const r of runtimes.splice(0)) void r.dispose();
  globalThis.fetch = realFetch;
  rmSync(root, { recursive: true, force: true });
});

async function persistent(shape: Shape) {
  const logs: string[] = [];
  const modelRuntime = await ModelRuntime.create({
    authPath: join(root, "testbot", ".pi-agent", "auth.json"),
    modelsPath: null,
  });
  modelRuntime.registerProvider(STUB_PROVIDER, {
    name: "Stub",
    apiKey: "stub-key",
    api: STUB_API,
    baseUrl: "http://localhost:0",
    streamSimple: provider(shape),
    models: [
      {
        id: STUB_MODEL,
        name: "Stub",
        api: STUB_API,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: CONTEXT_WINDOW,
        maxTokens: 4096,
      },
    ],
  });
  const factory: RunSessionFactory = async (config) => {
    const bobFactory = createBobRuntimeFactory({
      config: {
        ...config,
        provider: STUB_PROVIDER,
        providerRecord: undefined,
        modelLimits: {
          provider: STUB_PROVIDER,
          model: config.model,
          contextWindow: CONTEXT_WINDOW,
        },
      },
      policy: {
        tools: config.tools,
        excludeTools: config.excludeTools,
        resident: false,
        allowResidentShell: false,
      },
      deps: {
        log: (m) => logs.push(m),
        exit: () => {},
      },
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
  const handle = await startPersistent({
    name: "testbot",
    agentsRoot: root,
    log: (m) => logs.push(m),
    sessionFactory: factory,
  });
  return { handle, logs };
}

describe("a provider refusal fails an admitted turn (#579)", () => {
  it("the SSE shape rejects with class limit and the reset time", async () => {
    const { handle, logs } = await persistent("sseLimit");
    try {
      const rejection = await handle
        .admitTurn({ kind: "cron", job: "nightly" }, "do the thing")
        .catch((err: unknown) => err);
      expect(rejection).toBeInstanceOf(ProviderRefusedError);
      const refused = rejection as ProviderRefusedError;
      expect(refused.class).toBe("limit");
      expect(refused.provider).toBe(STUB_PROVIDER);
      expect(refused.model).toBe(STUB_MODEL);
      expect(refused.resetsAt?.getTime()).toBe(RESET_SECONDS * 1000);
      // The provider's text and plan appear nowhere bob writes.
      expect(refused.message).not.toContain("usage limit has been reached");
      expect(refused.message).not.toContain("example-plan");
      const failed = logs.filter((m) => m.startsWith("[bob] turn failed:"));
      expect(failed).toHaveLength(1);
      expect(failed[0]).toContain(`${STUB_PROVIDER}/${STUB_MODEL} limit (429)`);
      expect(failed[0]).toContain(new Date(RESET_SECONDS * 1000).toISOString());
      expect(failed[0]).not.toContain("example-plan");
    } finally {
      await handle.shutdown();
    }
  }, 20_000);

  it("the WebSocket shape rejects with class limit and the reset time", async () => {
    const { handle } = await persistent("wsLimit");
    try {
      const rejection = await handle
        .admitTurn({ kind: "cron", job: "nightly" }, "do the thing")
        .catch((err: unknown) => err);
      expect(rejection).toBeInstanceOf(ProviderRefusedError);
      expect((rejection as ProviderRefusedError).class).toBe("limit");
      expect((rejection as ProviderRefusedError).resetsAt?.getTime()).toBe(RESET_SECONDS * 1000);
    } finally {
      await handle.shutdown();
    }
  }, 20_000);

  it("503 then 200 on pi's retry succeeds with no reply line and no log line", async () => {
    const { handle, logs } = await persistent("retry503");
    try {
      const messages = await handle.admitTurn({ kind: "cron", job: "nightly" }, "go");
      const last = messages.at(-1) as { stopReason?: string };
      expect(last.stopReason).toBe("stop");
      expect(logs.some((m) => m.startsWith("[bob] turn failed:"))).toBe(false);
    } finally {
      await handle.shutdown();
    }
  }, 20_000);

  it("a 400 whose text says usage limit reached is other", async () => {
    const { handle } = await persistent("textLimit");
    try {
      const rejection = await handle
        .admitTurn({ kind: "cron", job: "nightly" }, "go")
        .catch((err: unknown) => err);
      expect(rejection).toBeInstanceOf(ProviderRefusedError);
      expect((rejection as ProviderRefusedError).class).toBe("other");
    } finally {
      await handle.shutdown();
    }
  }, 20_000);
});

describe("a refused cron job (#579)", () => {
  it("logs one turn-failed line and does not count the fire as done", async () => {
    const { handle, logs } = await persistent("sseLimit");
    const timers: Array<() => void> = [];
    const scheduler = startCronScheduler({
      entries: [{ name: "nightly", schedule: "* * * * *", prompt: "do it" }],
      fire: (entry) => handle.admitTurn({ kind: "cron", job: entry.name }, entry.prompt ?? ""),
      log: (m) => logs.push(m),
      setTimer: (cb: () => void): TimerHandle => {
        timers.push(cb);
        return 0 as unknown as TimerHandle;
      },
      clearTimer: () => {},
    });
    try {
      for (const cb of timers.splice(0)) cb();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(logs.filter((m) => m.startsWith("[bob] turn failed:"))).toHaveLength(1);
      expect(logs.some((m) => m.includes("fire error"))).toBe(false);
    } finally {
      scheduler.stop();
      await handle.shutdown();
    }
  }, 20_000);
});
