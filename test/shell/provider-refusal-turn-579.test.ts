// bob#579 slice 1 — through the real session factory and the real admission:
// the measured SSE and WebSocket shapes reject the turn with class `limit` and
// the reset time; a retried 503 does not; message text never decides the class.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { wireDiscordCapability } from "../../src/capabilities/discord/capability.js";
import { startCronScheduler, type TimerHandle } from "../../src/shell/cron.js";
import type { DiscordClient, DiscordMessage } from "../../src/shell/discord-types.js";
import {
  EMPTY_RESPONSE_EXHAUSTED,
  EmptyResponseExhaustedError,
} from "../../src/shell/empty-response-marker.js";
import { initAgent } from "../../src/shell/init.js";
import { startPersistent } from "../../src/shell/persistent.js";
import {
  markProviderRefusal,
  ProviderRefusedError,
  providerRefusalOf,
} from "../../src/shell/provider-refusal.js";
import {
  loadProviderRegistry,
  PROVIDER_RECORDS,
  ProviderRegistry,
} from "../../src/shell/provider-registry.js";
import { ReasoningOnlyExhaustedError } from "../../src/shell/reasoning-retry.js";
import type { RunSession, RunSessionFactory } from "../../src/shell/run.js";
import { createBobRuntimeFactory } from "../../src/shell/session.js";
import { ToolLoopError } from "../../src/shell/tool-loop.js";
import { createBoundAdmission as createTurnAdmission } from "./bound-admission.js";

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
  | "wsNotIncluded"
  | "retry503"
  | "statusOnly503"
  | "textLimit"
  | "ok"
  | "overflow"
  | "aborted"
  | "break200";
// A shape may change between turns (one runtime, refused then answered).
type ShapeSource = Shape | (() => Shape);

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

function provider(source: ShapeSource) {
  return (
    model: Model<string>,
    _context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const shape = typeof source === "function" ? source() : source;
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
        if (shape === "wsLimit" || shape === "wsNotIncluded") {
          const code = shape === "wsLimit" ? "usage_limit_reached" : "usage_not_included";
          await options?.onProviderStreamEvent?.(
            {
              type: "error",
              error: {
                type: code,
                message: "the provider refused",
                ...(shape === "wsLimit"
                  ? { resets_at: RESET_SECONDS, resets_in_seconds: 341361 }
                  : {}),
              },
              status_code: shape === "wsLimit" ? 429 : 400,
              headers: {},
            },
            model,
          );
          failure(stream, errorMessage(model, `provider error: ${code}`));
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

const NOTICE_CHANNEL = "123456789012345678";

class NoticeClient implements DiscordClient {
  readonly replies: Array<{ channelId: string; text: string }> = [];
  replyThrows = false;
  on(_event: "message", _handler: (msg: DiscordMessage) => void): void {}
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async reply(channelId: string, text: string): Promise<{ messageId?: string }> {
    if (this.replyThrows) throw new Error("discord REST failed");
    this.replies.push({ channelId, text });
    return { messageId: "m-notice" };
  }
  async react(): Promise<void> {}
  async fetchRecent(): Promise<DiscordMessage[]> {
    return [];
  }
  async fetchMessage(): Promise<DiscordMessage | null> {
    return null;
  }
  async sendTyping(): Promise<void> {}
}

// A notice needs a channel: the provider block names one and the discord
// capability lists it.
function enableNotice(): void {
  const agentDir = join(root, "testbot");
  writeFileSync(
    join(agentDir, "bob.yaml"),
    `agent:\n  id: testbot\n  role: reviewer\nprovider:\n  name: anthropic\n  model: ${STUB_MODEL}\n  context_window: ${CONTEXT_WINDOW}\n  notice_channel: "${NOTICE_CHANNEL}"\ncapabilities:\n  - discord\ntools:\n  allow:\n    - read\ndiscord:\n  tokenFile: ${join(root, "discord.token")}\n  channelIds:\n    - "${NOTICE_CHANNEL}"\n`,
  );
}

async function persistent(shape: ShapeSource, options: { notice?: boolean } = {}) {
  const logs: string[] = [];
  if (options.notice) enableNotice();
  const client = new NoticeClient();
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
    // The runtime's hand-over, when it created one (persistent.ts).
    if (options.notice && config.providerNotice !== undefined) {
      wireDiscordCapability({
        pi: { registerTool: () => {}, on: () => {} },
        client,
        config: { tokenFile: join(root, "discord.token"), channelIds: [NOTICE_CHANNEL] },
        notice: config.providerNotice,
        log: (m) => logs.push(m),
      });
    }
    const bobFactory = createBobRuntimeFactory({
      config: {
        ...config,
        provider: STUB_PROVIDER,
        providerRecord: undefined,
        // The stub session loads no capability extension; the notice hand-over
        // is wired to the real wireDiscordCapability over the fake REST client.
        extensionSources: [],
        capabilityBySource: {},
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
  return { handle, logs, client };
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
      const messages = await handle.admitTurn({ kind: "cron", job: "nightly" }, "go");
      expect(JSON.stringify(messages.at(-1))).toContain("hello");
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

// bob#579 slice 2 — the episode table through the real factory, the real
// admission and the real wireDiscordCapability over a fake REST client.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function fakeSession(
  messages: unknown[],
  events: readonly unknown[] = [{ type: "agent_end", messages }],
): RunSession {
  let handler: ((event: unknown) => void) | undefined;
  return {
    subscribe(listener: (event: unknown) => void) {
      handler = listener;
      return () => {};
    },
    async prompt() {
      for (const event of events) handler?.(event);
    },
    dispose() {},
  } as unknown as RunSession;
}

describe("a provider episode sends the owner its notices (#579 slice 2)", () => {
  it("refused, refused again, answered: one START and one END", async () => {
    let mode: Shape = "sseLimit";
    const { handle, client } = await persistent(() => mode, { notice: true });
    try {
      const first = await handle
        .admitTurn({ kind: "cron", job: "nightly" }, "go")
        .catch((err: unknown) => err);
      expect(first).toBeInstanceOf(ProviderRefusedError);
      await settle();
      expect(client.replies).toHaveLength(1);
      expect(client.replies[0]?.channelId).toBe(NOTICE_CHANNEL);
      expect(client.replies[0]?.text).toContain("usage limit is reached");
      expect(existsSync(join(root, "testbot", "provider-refusal.json"))).toBe(true);

      const second = await handle
        .admitTurn({ kind: "cron", job: "nightly" }, "go")
        .catch((err: unknown) => err);
      expect(second).toBeInstanceOf(ProviderRefusedError);
      await settle();
      expect(client.replies).toHaveLength(1);

      mode = "ok";
      const messages = await handle.admitTurn({ kind: "cron", job: "nightly" }, "go");
      expect(messages.length).toBeGreaterThan(0);
      await settle();
      expect(client.replies).toHaveLength(2);
      expect(client.replies[1]?.text).toContain("answers again");
      expect(existsSync(join(root, "testbot", "provider-refusal.json"))).toBe(false);
    } finally {
      await handle.shutdown();
    }
  }, 20_000);

  it("a restart continues the episode without a second START", async () => {
    const first = await persistent("sseLimit", { notice: true });
    await first.handle
      .admitTurn({ kind: "cron", job: "nightly" }, "go")
      .catch((err: unknown) => err);
    await settle();
    expect(first.client.replies).toHaveLength(1);
    await first.handle.shutdown();

    const second = await persistent("ok", { notice: true });
    try {
      expect(second.client.replies).toHaveLength(0);
      await second.handle.admitTurn({ kind: "cron", job: "nightly" }, "go");
      await settle();
      expect(second.client.replies).toHaveLength(1);
      expect(second.client.replies[0]?.text).toContain("answers again");
    } finally {
      await second.handle.shutdown();
    }
  }, 20_000);

  it("other and not-included neither open nor close an episode", async () => {
    let mode: Shape = "textLimit";
    const { handle, client } = await persistent(() => mode, { notice: true });
    try {
      await handle.admitTurn({ kind: "cron", job: "a" }, "go").catch((err: unknown) => err);
      mode = "wsNotIncluded";
      await handle.admitTurn({ kind: "cron", job: "a" }, "go").catch((err: unknown) => err);
      await settle();
      expect(client.replies).toHaveLength(0);
      expect(existsSync(join(root, "testbot", "provider-refusal.json"))).toBe(false);
      mode = "sseLimit";
      await handle.admitTurn({ kind: "cron", job: "a" }, "go").catch((err: unknown) => err);
      await settle();
      expect(client.replies).toHaveLength(1);
      mode = "textLimit";
      const other = await handle
        .admitTurn({ kind: "cron", job: "b" }, "go")
        .catch((err: unknown) => err);
      expect(other).toBeInstanceOf(ProviderRefusedError);
      mode = "wsNotIncluded";
      const notIncluded = await handle
        .admitTurn({ kind: "cron", job: "c" }, "go")
        .catch((err: unknown) => err);
      expect(notIncluded).toBeInstanceOf(ProviderRefusedError);
      await settle();
      expect(client.replies).toHaveLength(1);
      expect(existsSync(join(root, "testbot", "provider-refusal.json"))).toBe(true);
    } finally {
      await handle.shutdown();
    }
  }, 20_000);

  it("an aborted turn and an overflow do not close an episode", async () => {
    let mode: Shape = "sseLimit";
    const { handle, client } = await persistent(() => mode, { notice: true });
    try {
      await handle.admitTurn({ kind: "cron", job: "a" }, "go").catch((err: unknown) => err);
      for (const shape of ["aborted", "overflow"] as const) {
        mode = shape;
        await handle.admitTurn({ kind: "cron", job: "b" }, "go").catch((err: unknown) => err);
      }
      await settle();
      expect(client.replies).toHaveLength(1);
      expect(existsSync(join(root, "testbot", "provider-refusal.json"))).toBe(true);
    } finally {
      await handle.shutdown();
    }
  }, 20_000);

  it("a failing notice leaves the refused turn's result unchanged", async () => {
    const { handle, client, logs } = await persistent("sseLimit", { notice: true });
    client.replyThrows = true;
    try {
      const rejection = await handle
        .admitTurn({ kind: "cron", job: "a" }, "go")
        .catch((err: unknown) => err);
      expect(rejection).toBeInstanceOf(ProviderRefusedError);
      await settle();
      expect(logs.some((m) => m.includes("could not send the provider notice"))).toBe(true);
      expect(existsSync(join(root, "testbot", "provider-refusal.json"))).toBe(true);
    } finally {
      await handle.shutdown();
    }
  }, 20_000);

  it("a failing write still sends the notice and fails the turn as before", async () => {
    // A directory in the file's place makes the atomic rename fail for any uid.
    mkdirSync(join(root, "testbot", "provider-refusal.json"));
    const { handle, client, logs } = await persistent("sseLimit", { notice: true });
    try {
      const rejection = await handle
        .admitTurn({ kind: "cron", job: "a" }, "go")
        .catch((err: unknown) => err);
      expect(rejection).toBeInstanceOf(ProviderRefusedError);
      await settle();
      expect(logs.some((m) => m.includes("could not write the provider refusal file"))).toBe(true);
      expect(client.replies).toHaveLength(1);
    } finally {
      await handle.shutdown();
    }
  }, 20_000);

  it("an exhausted empty or reasoning-only response and a stopped loop call neither callback", async () => {
    const assistant = (fields: object) => ({ role: "assistant", content: [], ...fields });
    const thinking = assistant({
      stopReason: "stop",
      content: [{ type: "thinking", thinking: "hm" }],
    });
    const empty = assistant({
      stopReason: "error",
      [EMPTY_RESPONSE_EXHAUSTED]: { provider: "provider-a", model: "model-a", retries: 3 },
    });
    const call = { type: "tool_execution_start", toolCallId: "t", toolName: "read", args: {} };
    for (const [events, failure] of [
      [[{ type: "agent_end", messages: [empty] }], EmptyResponseExhaustedError],
      [[{ type: "message_end", message: thinking }], ReasoningOnlyExhaustedError],
      [Array(50).fill(call), ToolLoopError],
    ] as const) {
      const called: string[] = [];
      const admission = createTurnAdmission({
        log: () => {},
        loopAbortGraceMs: 10,
        onProviderRefused: () => called.push("refused"),
        onProviderAnswered: () => called.push("answered"),
      });
      admission.bind(fakeSession([], events));
      await expect(
        admission.admitTurn({ kind: "discord", channelId: "100" }, "go"),
      ).rejects.toBeInstanceOf(failure);
      expect(called).toEqual([]);
      admission.close();
      await admission.drain();
    }
  }, 20_000);

  it("only a last assistant message that ended well counts as an answer", async () => {
    const ended = (stopReason: string) => ({
      role: "assistant",
      stopReason,
      content: [{ type: "text", text: "answer" }],
    });
    for (const [messages, count] of [
      [[], 0],
      [[ended("stop"), ended("aborted")], 0],
      [[ended("aborted"), ended("stop")], 1],
    ] as const) {
      let answers = 0;
      const admission = createTurnAdmission({
        log: () => {},
        onProviderAnswered: () => {
          answers += 1;
        },
      });
      admission.bind(fakeSession([...messages]));
      await admission.admitTurn({ kind: "discord", channelId: "100" }, "go");
      expect(answers).toBe(count);
      admission.close();
      await admission.drain();
    }
  }, 20_000);

  it("a throwing callback leaves the turn's result unchanged", async () => {
    const refusedMessage = { role: "assistant", stopReason: "error" };
    markProviderRefusal(refusedMessage, {
      class: "limit",
      provider: "provider-a",
      model: "model-a",
    });
    const logs: string[] = [];
    const admission = createTurnAdmission({
      log: (line) => logs.push(line),
      onProviderRefused: () => {
        throw new Error("callback boom");
      },
    });
    const session = fakeSession([refusedMessage]);
    admission.bind(session);
    try {
      const rejection = await admission
        .admitTurn({ kind: "discord", channelId: "100" }, "go")
        .catch((err: unknown) => err);
      expect(rejection).toBeInstanceOf(ProviderRefusedError);
      expect(logs.at(-1)).toBe("[bob] provider episode callback failed: callback boom");
    } finally {
      admission.close();
      await admission.drain();
    }

    const answerMessage = {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "answer" }],
    };
    const answered = createTurnAdmission({
      log: () => {},
      onProviderAnswered: () => {
        throw new Error("callback boom");
      },
    });
    answered.bind(fakeSession([answerMessage]));
    try {
      const messages = await answered.admitTurn({ kind: "discord", channelId: "100" }, "go");
      expect(messages).toHaveLength(1);
    } finally {
      answered.close();
      await answered.drain();
    }
  }, 20_000);
});
