// bob#579 slice 1 — through the real session factory and the real admission:
// the measured SSE and WebSocket shapes reject the turn with class `limit` and
// the reset time; a retried 503 does not; message text never decides the class.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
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
import { initAgent } from "../../src/shell/init.js";
import { startPersistent } from "../../src/shell/persistent.js";
import { ProviderRefusedError, providerRefusalOf } from "../../src/shell/provider-refusal.js";
import {
  loadProviderRegistry,
  PROVIDER_RECORDS,
  ProviderRegistry,
} from "../../src/shell/provider-registry.js";
import type { RunSession, RunSessionFactory } from "../../src/shell/run.js";
import { createBobRuntimeFactory } from "../../src/shell/session.js";

const STUB_PROVIDER = "bob-refusal-stub-579";
const STUB_API = "bob-refusal-stub-579-api";
const STUB_MODEL = "model-a";
const CONTEXT_WINDOW = 100_000;
// The clock is measured, not fixed: a fixed date makes these tests fail on a
// day that is still in the future.
const RESET_SECONDS = Math.floor(Date.now() / 1000) + 341_361;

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

type Shape =
  | "sseLimit"
  | "wsLimit"
  | "retry503"
  | "statusOnly503"
  | "textLimit"
  | "ok"
  | "overflow"
  | "aborted"
  | "break200";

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
    if (shape === "break200") {
      // A 2xx whose stream then breaks: the fetch and onResponse see a 200, and
      // the source throws outside its own event contract.
      return {
        [Symbol.asyncIterator]() {
          let started = false;
          return {
            next: async () => {
              if (!started) {
                started = true;
                const response = await options?.fetch?.("https://provider-a.example/v1/responses", {
                  method: "POST",
                });
                await options?.onResponse?.(response, model);
              }
              throw new Error("socket closed");
            },
          };
        },
        result: async () => errorMessage(model, "socket closed"),
      } as unknown as AssistantMessageEventStream;
    }
    const stream = createAssistantMessageEventStream();
    void (async () => {
      try {
        if (shape === "sseLimit") {
          // pi's own HTTP boundary: it reads the error body, then reports the
          // status and folds the body into text.
          const response = await options?.fetch?.("https://provider-a.example/v1/responses", {
            method: "POST",
          });
          await response?.text();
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
        if (shape === "statusOnly503") {
          await options?.onResponse?.({ status: 503, headers: {} }, model);
          failure(stream, errorMessage(model, "the request failed"));
          return;
        }
        if (shape === "textLimit") {
          await options?.onResponse?.({ status: 400, headers: {} }, model);
          failure(stream, errorMessage(model, "usage limit reached"));
          return;
        }
        if (shape === "overflow") {
          await options?.onResponse?.({ status: 400, headers: {} }, model);
          failure(
            stream,
            errorMessage(model, "prompt is too long: 213462 tokens > 200000 maximum"),
          );
          return;
        }
        if (shape === "aborted") {
          const aborted = errorMessage(model, "Request was aborted");
          aborted.stopReason = "aborted";
          failure(stream, aborted);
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
let keysRoot: string;
const realFetch = globalThis.fetch;
const runtimes: Array<{ dispose(): Promise<void> }> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-refusal-579-"));
  keysRoot = mkdtempSync(join(tmpdir(), "bob-refusal-579-keys-"));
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
  rmSync(keysRoot, { recursive: true, force: true });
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

const KEYED_VARIABLE = "BOB_PROVIDER_KEYED_FIXTURE_KEY";

function keyedRegistry(): ProviderRegistry {
  const path = join(root, "providers.yaml");
  writeFileSync(
    path,
    "version: 1\nproviders:\n  - id: keyed-fixture\n    aliases: [keyed-fixture-alias]\n    runtime: keyed-fixture-runtime\n    auth: bob/env\n    endpoint: https://keyed-fixture.example/v1\n    api: openai-completions\n",
  );
  return loadProviderRegistry({ path });
}

/**
 * A real persistent agent on a registry-selected row, driven through the real
 * factory and the real admission.
 */
async function startAgent(
  name: string,
  registry: ProviderRegistry,
  provider: string,
  options: { baseUrl?: string } = {},
) {
  const logs: string[] = [];
  initAgent({
    name,
    role: "coder",
    provider,
    model: STUB_MODEL,
    contextWindow: CONTEXT_WINDOW,
    agentsRoot: root,
    flairKeysDir: keysRoot,
    skipFlair: true,
    registry,
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
  });
  const handle = await startPersistent({
    name,
    agentsRoot: root,
    registry,
    log: (m) => logs.push(m),
  });
  return { handle, logs };
}

/** A keyless local row, request policy included, for provider.base_url. */
function localRegistry(endpoint: string): ProviderRegistry {
  return new ProviderRegistry([
    ...PROVIDER_RECORDS,
    {
      id: "local-fixture",
      aliases: [],
      runtime: "local-fixture",
      auth: { kind: "none" as const },
      endpoint,
      api: "openai-completions" as const,
      override: {},
      request: { idleTimeoutMs: 1_000, totalTimeoutMs: 0, maxRetries: 0 },
      budget: { maxOutputTokens: 4_096, reasoning: "off" as const },
    },
  ]);
}

async function withServer(
  handler: Parameters<typeof createServer>[1],
  run: (base: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await run(`http://127.0.0.1:${port}/v1`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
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

  it("a status that arrives without a fetch (Bedrock, Google) still counts", async () => {
    const { handle } = await persistent("statusOnly503");
    try {
      const refused = (await handle
        .admitTurn({ kind: "cron", job: "nightly" }, "go")
        .catch((err: unknown) => err)) as ProviderRefusedError;
      expect(refused).toBeInstanceOf(ProviderRefusedError);
      expect(refused.class).toBe("down");
      expect(refused.status).toBe(503);
    } finally {
      await handle.shutdown();
    }
  });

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

  it("a recognised context-overflow error keeps today's behaviour", async () => {
    const { handle, logs } = await persistent("overflow");
    try {
      const messages = await handle.admitTurn({ kind: "cron", job: "nightly" }, "go");
      const last = messages.at(-1) as { stopReason?: string };
      expect(last.stopReason).toBe("error");
      expect(logs.some((m) => m.startsWith("[bob] turn failed:"))).toBe(false);
    } finally {
      await handle.shutdown();
    }
  }, 20_000);

  it("an aborted message keeps today's behaviour", async () => {
    const { handle, logs } = await persistent("aborted");
    try {
      const messages = await handle.admitTurn({ kind: "cron", job: "nightly" }, "go");
      const last = messages.at(-1) as { stopReason?: string };
      expect(last.stopReason).toBe("aborted");
      expect(logs.some((m) => m.startsWith("[bob] turn failed:"))).toBe(false);
    } finally {
      await handle.shutdown();
    }
  }, 20_000);
  it("a 200 whose stream then breaks logs no status", async () => {
    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof globalThis.fetch;
    const { handle, logs } = await persistent("break200");
    try {
      const rejection = await handle
        .admitTurn({ kind: "cron", job: "nightly" }, "go")
        .catch((err: unknown) => err);
      expect(rejection).toBeInstanceOf(ProviderRefusedError);
      expect((rejection as ProviderRefusedError).class).toBe("other");
      expect((rejection as ProviderRefusedError).status).toBeUndefined();
      const failed = logs.filter((m) => m.startsWith("[bob] turn failed:"));
      expect(failed).toHaveLength(1);
      expect(failed[0]).not.toMatch(/\(\d+\)/);
    } finally {
      await handle.shutdown();
    }
  }, 20_000);
});

describe("a request while no turn is admitted (#579)", () => {
  it("leaves the message unmarked through the factory's own wiring", async () => {
    const { handle } = await persistent("sseLimit");
    try {
      await handle.session.prompt("idle");
      const messages = (handle.session as unknown as { messages: Array<Record<string, unknown>> })
        .messages;
      const last = messages.at(-1);
      expect(last?.stopReason).toBe("error");
      expect(providerRefusalOf(last)).toBeUndefined();
    } finally {
      await handle.shutdown();
    }
  }, 20_000);
});

describe("bob's own transports over pi's real adapter (#579)", () => {
  it("a keyed row's 400 body code rejects the turn as not-included", async () => {
    const saved = process.env[KEYED_VARIABLE];
    process.env[KEYED_VARIABLE] = "fixture-sentinel";
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: "usage_not_included" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })) as typeof globalThis.fetch;
    let handle: Awaited<ReturnType<typeof startAgent>>["handle"] | undefined;
    try {
      ({ handle } = await startAgent("keyedbot", keyedRegistry(), "keyed-fixture"));
      const rejection = await handle
        .admitTurn({ kind: "cron", job: "nightly" }, "go")
        .catch((err: unknown) => err);
      expect(rejection).toBeInstanceOf(ProviderRefusedError);
      // Only the body can give this class; the status is a 400.
      expect((rejection as ProviderRefusedError).class).toBe("not-included");
    } finally {
      await handle?.shutdown();
      if (saved === undefined) delete process.env[KEYED_VARIABLE];
      else process.env[KEYED_VARIABLE] = saved;
    }
  }, 30_000);

  it("provider.base_url: a 400 insufficient_quota gives payment", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "insufficient_quota" } }));
      },
      async (endpoint) => {
        globalThis.fetch = realFetch;
        const { handle } = await startAgent("localbot", localRegistry(endpoint), "local-fixture", {
          baseUrl: endpoint,
        });
        try {
          const rejection = await handle
            .admitTurn({ kind: "cron", job: "nightly" }, "go")
            .catch((err: unknown) => err);
          expect(rejection).toBeInstanceOf(ProviderRefusedError);
          expect((rejection as ProviderRefusedError).class).toBe("payment");
        } finally {
          await handle.shutdown();
        }
      },
    );
  }, 30_000);

  it("provider.base_url: a server that never sends headers gives down", async () => {
    await withServer(
      () => {
        // Accept the request and never answer.
      },
      async (endpoint) => {
        globalThis.fetch = realFetch;
        const { handle } = await startAgent("idlebot", localRegistry(endpoint), "local-fixture", {
          baseUrl: endpoint,
        });
        try {
          const rejection = await handle
            .admitTurn({ kind: "cron", job: "nightly" }, "go")
            .catch((err: unknown) => err);
          expect(rejection).toBeInstanceOf(ProviderRefusedError);
          expect((rejection as ProviderRefusedError).class).toBe("down");
          expect((rejection as ProviderRefusedError).status).toBeUndefined();
        } finally {
          await handle.shutdown();
        }
      },
    );
  }, 30_000);

  it("provider.base_url: a refused redirect gives other", async () => {
    const paths: Array<string | undefined> = [];
    await withServer(
      (req, res) => {
        paths.push(req.url);
        res.writeHead(302, { location: "/elsewhere" });
        res.end();
      },
      async (endpoint) => {
        globalThis.fetch = realFetch;
        const { handle } = await startAgent("movedbot", localRegistry(endpoint), "local-fixture", {
          baseUrl: endpoint,
        });
        try {
          const rejection = await handle
            .admitTurn({ kind: "cron", job: "nightly" }, "go")
            .catch((err: unknown) => err);
          expect(rejection).toBeInstanceOf(ProviderRefusedError);
          expect((rejection as ProviderRefusedError).class).toBe("other");
        } finally {
          await handle.shutdown();
        }
      },
    );
    expect(paths).toEqual(["/v1/chat/completions"]);
  }, 30_000);
});

/** A real persistent agent on one of pi's built-in providers, at a local address. */
async function startBuiltin(
  name: string,
  provider: string,
  model: string,
  baseUrl: string,
  credential: Record<string, unknown>,
) {
  initAgent({
    name,
    role: "coder",
    provider,
    model,
    contextWindow: CONTEXT_WINDOW,
    agentsRoot: root,
    flairKeysDir: keysRoot,
    skipFlair: true,
  });
  const piDir = join(root, name, ".pi-agent");
  mkdirSync(piDir, { recursive: true });
  writeFileSync(
    join(piDir, "models.json"),
    JSON.stringify({ providers: { [provider]: { baseUrl } } }),
  );
  writeFileSync(join(piDir, "auth.json"), JSON.stringify({ [provider]: credential }), {
    mode: 0o600,
  });
  return startPersistent({ name, agentsRoot: root, log: () => {} });
}

// The adapters read the account id out of the token; nothing checks its signature.
const CODEX_LOGIN = {
  type: "oauth",
  access: `x.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account-a" } }))}.x`,
  refresh: "fixture-refresh",
  expires: Date.now() + 86_400_000,
  accountId: "account-a",
};

const ANSWER_EVENTS = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 1 },
  },
  { type: "message_stop" },
];

describe("pi's built-in adapters, unwrapped by bob (#579)", () => {
  for (const transport of ["SSE", "WebSocket"] as const) {
    it(`the real Codex adapter over ${transport} gives limit and the reset time`, async () => {
      globalThis.fetch = realFetch;
      const asked: string[] = [];
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request, self) {
          if (request.headers.get("upgrade") === "websocket") {
            asked.push("WebSocket");
            if (transport === "WebSocket" && self.upgrade(request)) return undefined;
            return new Response(null, { status: 404 });
          }
          asked.push("SSE");
          return new Response(LIMIT_BODY, {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        },
        websocket: {
          message(socket) {
            const { error } = JSON.parse(LIMIT_BODY);
            socket.send(JSON.stringify({ type: "error", error, status_code: 429, headers: {} }));
          },
        },
      });
      const handle = await startBuiltin(
        `codex${transport.toLowerCase()}`,
        "openai-codex",
        "gpt-5.6-sol",
        `http://127.0.0.1:${server.port}`,
        CODEX_LOGIN,
      );
      try {
        const refused = (await handle
          .admitTurn({ kind: "cron", job: "nightly" }, "go")
          .catch((err: unknown) => err)) as ProviderRefusedError;
        expect(refused).toBeInstanceOf(ProviderRefusedError);
        expect(refused.class).toBe("limit");
        expect(refused.status).toBe(429);
        expect(refused.resetsAt?.getTime()).toBe(RESET_SECONDS * 1000);
        expect(asked.at(-1)).toBe(transport);
      } finally {
        await handle.shutdown();
        await server.stop(true);
      }
    }, 30_000);
  }

  it("the real Anthropic adapter: a 400 body code gives payment, a 200 still answers", async () => {
    globalThis.fetch = realFetch;
    let refuse = true;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        refuse
          ? Response.json({ error: { code: "insufficient_quota" } }, { status: 400 })
          : new Response(
              ANSWER_EVENTS.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
              { headers: { "content-type": "text/event-stream" } },
            ),
    });
    const handle = await startBuiltin(
      "anthropicbot",
      "anthropic",
      "claude-sonnet-5",
      `http://127.0.0.1:${server.port}`,
      { type: "api_key", key: "fixture-key" },
    );
    try {
      const refused = await handle
        .admitTurn({ kind: "cron", job: "nightly" }, "go")
        .catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(ProviderRefusedError);
      // Only the body can give this class; the status is a 400.
      expect((refused as ProviderRefusedError).class).toBe("payment");
      refuse = false;
      await handle.admitTurn({ kind: "cron", job: "nightly" }, "go");
      expect(JSON.stringify(handle.session.messages.at(-1))).toContain("hello");
    } finally {
      await handle.shutdown();
      await server.stop(true);
    }
  }, 30_000);
});

describe("a refused cron job (#579)", () => {
  it("logs one turn-failed line and does not count the fire as done", async () => {
    const { handle, logs } = await persistent("sseLimit");
    const timers: Array<() => void> = [];
    // The scheduler sets its next timer after it has handled the failed fire.
    let rearmed: () => void = () => {};
    const fireHandled = new Promise<void>((resolve) => {
      rearmed = resolve;
    });
    let armed = 0;
    const scheduler = startCronScheduler({
      entries: [{ name: "nightly", schedule: "* * * * *", prompt: "do it" }],
      fire: async (entry) => {
        await handle.admitTurn({ kind: "cron", job: entry.name }, entry.prompt ?? "");
      },
      log: (m) => logs.push(m),
      setTimer: (cb: () => void): TimerHandle => {
        timers.push(cb);
        armed += 1;
        if (armed === 2) rearmed();
        return 0 as unknown as TimerHandle;
      },
      clearTimer: () => {},
    });
    try {
      for (const cb of timers.splice(0)) cb();
      await fireHandled;
      expect(logs.filter((m) => m.startsWith("[bob] turn failed:"))).toHaveLength(1);
      expect(logs.some((m) => m.includes("fire error"))).toBe(false);
    } finally {
      scheduler.stop();
      await handle.shutdown();
    }
  }, 20_000);
});
