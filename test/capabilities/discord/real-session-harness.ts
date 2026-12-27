import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AssistantMessageEventStream,
  type Context,
  createAssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import {
  type AgentSessionRuntime,
  createAgentSessionRuntime,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { wireDiscordCapability } from "../../../src/capabilities/discord/capability.js";
import { CONFIG_ENV_VAR } from "../../../src/capabilities/discord/config.js";
import type { DiscordClient, DiscordMessage } from "../../../src/shell/discord-types.js";
import type { RunSessionConfig } from "../../../src/shell/run.js";
import { createBobRuntimeFactory } from "../../../src/shell/session.js";
import { createBoundAdmission as createTurnAdmission } from "../../shell/bound-admission.js";

// Harness for real-session.test.ts and the production-extension fixture.
// A REAL pi session (bob's session factory, pi's agent loop, parameter
// validator and tool registration) with the real turn admission and the real
// discord capability code (capability.ts; index.ts in the production case).
// Substituted: the model (a scripted stream), the Discord client (a
// RecordingClient that records outbound posts and fires inbound messages; in
// the production case it stands in for DiscordJsClient through mock.module), and
// the extension entry point (PROBE_SOURCE, a one-line extension that hands
// pi's API to the test).

const PROVIDER = "bob-discord-stub";
const HOOK = "__bobDiscordTestWire";
const PROBE_SOURCE = `export default async function (pi) { await globalThis.${HOOK}(pi); }\n`;

export type Step = { tool: string; args: Record<string, unknown> } | { text: string };

export class RecordingClient implements DiscordClient {
  static last: RecordingClient | undefined;
  constructor(_opts?: unknown) {
    RecordingClient.last = this;
  }
  handler?: (msg: DiscordMessage) => void;
  readonly replies: Array<{ channelId: string; text: string; replyTo?: string }> = [];
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  on(_e: "message", handler: (msg: DiscordMessage) => void): void {
    this.handler = handler;
  }
  async reply(
    channelId: string,
    text: string,
    opts?: { replyTo?: string },
  ): Promise<{ messageId?: string }> {
    this.replies.push({ channelId, text, replyTo: opts?.replyTo });
    return { messageId: "msg-1" };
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

function scriptedStream(steps: Step[]) {
  let call = 0;
  return (model: Model<string>, _context: Context): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    const step = steps[call] ?? { text: "script exhausted" };
    call += 1;
    const id = call;
    const usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const isTool = "tool" in step;
    const content = isTool
      ? [{ type: "toolCall" as const, id: `call-${id}`, name: step.tool, arguments: step.args }]
      : [{ type: "text" as const, text: step.text }];
    const message = {
      role: "assistant" as const,
      content,
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage,
      stopReason: (isTool ? "toolUse" : "stop") as "toolUse" | "stop",
      timestamp: Date.now(),
    };
    queueMicrotask(() => {
      stream.push({ type: "start", partial: { ...message, content: [] } as never });
      stream.push({ type: "done", reason: message.stopReason, message: message as never });
      stream.end(message as never);
    });
    return stream;
  };
}

export async function realSession(steps: Step[], mode: "direct" | "production" = "direct") {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "bob-discord-real-")));
  const cwd = join(scratch, "workspace");
  const piAgentDir = join(scratch, "pi-agent");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(piAgentDir, { recursive: true });
  const probePath = join(scratch, "discord-probe.js");
  writeFileSync(probePath, PROBE_SOURCE);
  const logs: string[] = [];
  let client = new RecordingClient();
  const admission = createTurnAdmission({ log: (m) => logs.push(m) });
  const tokenFile = join(scratch, "bot.token");
  const wire = async (pi: unknown) => {
    if (mode === "production") {
      const saved = {
        config: process.env[CONFIG_ENV_VAR],
        persistent: process.env.BOB_PERSISTENT,
      };
      writeFileSync(tokenFile, "not-a-real-token\n");
      process.env[CONFIG_ENV_VAR] = JSON.stringify({ tokenFile, channelIds: ["111"] });
      process.env.BOB_PERSISTENT = "1";
      try {
        const { default: extension } = await import("../../../src/capabilities/discord/index.js");
        await extension(pi as never);
      } finally {
        if (saved.config === undefined) delete process.env[CONFIG_ENV_VAR];
        else process.env[CONFIG_ENV_VAR] = saved.config;
        if (saved.persistent === undefined) delete process.env.BOB_PERSISTENT;
        else process.env.BOB_PERSISTENT = saved.persistent;
      }
      if (RecordingClient.last === undefined)
        throw new Error("the production extension built no client");
      client = RecordingClient.last;
      return;
    }
    wireDiscordCapability({
      pi: pi as Parameters<typeof wireDiscordCapability>[0]["pi"],
      client,
      config: { tokenFile: "/secrets/bot.token", channelIds: ["111"], dispatchAll: false },
      admitTurn: admission.admitTurn,
      readOrigin: admission.readOrigin,
      activeAdmission: admission.activeAdmission,
      markReplied: admission.markReplied,
      hasReplied: admission.hasReplied,
      log: (m) => logs.push(m),
    });
  };
  const modelRuntime = await ModelRuntime.create({ modelsPath: null });
  modelRuntime.registerProvider(PROVIDER, {
    name: "Bob Discord Stub",
    apiKey: "stub-key",
    api: "bob-discord-stub-api",
    baseUrl: "http://localhost:0",
    streamSimple: scriptedStream(steps),
    models: [
      {
        id: "stub-1",
        name: "Stub",
        api: "bob-discord-stub-api",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 4096,
      },
    ],
  });
  const config: RunSessionConfig = {
    provider: PROVIDER,
    model: "stub-1",
    modelLimits: { provider: PROVIDER, model: "stub-1", contextWindow: 200_000 },
    appendSystemPrompt: "",
    cwd,
    piAgentDir,
    extensionSources: [probePath],
    capabilityBySource: { [probePath]: "discord" },
    capabilityEnv: {},
    tools: ["discord_reply"],
    excludeTools: [],
    turnAdmission: admission,
  };
  const factory = createBobRuntimeFactory({
    config,
    policy: {
      tools: ["discord_reply"],
      excludeTools: [],
      resident: false,
      allowResidentShell: false,
    },
    deps: { log: (m) => logs.push(m), exit: () => {} },
    modelRuntime,
  });
  const hooks = globalThis as unknown as Record<string, unknown>;
  hooks[HOOK] = wire;
  let runtime: AgentSessionRuntime;
  try {
    runtime = await createAgentSessionRuntime(factory, {
      cwd,
      agentDir: piAgentDir,
      sessionManager: SessionManager.inMemory(cwd),
    });
  } finally {
    delete hooks[HOOK];
  }
  admission.bind(runtime.session as never);
  return {
    get client() {
      return client;
    },
    get messages() {
      return runtime.session.messages;
    },
    logs,
    fire(id: string, content: string) {
      client.handler?.({
        id,
        channelId: "111",
        authorId: "u1",
        authorName: "user",
        content,
        mentionsBot: true,
        mentions: { botUserId: "1", users: {}, roles: {}, channels: {} },
      });
    },
    async settle(): Promise<void> {
      for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 20));
    },
    async cleanup() {
      admission.close();
      try {
        await runtime.dispose();
      } catch {
        // already disposed
      }
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}
