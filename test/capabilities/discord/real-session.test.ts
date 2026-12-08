import { afterEach, describe, expect, it } from "bun:test";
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
import type { DiscordClient, DiscordMessage } from "../../../src/shell/discord-types.js";
import type { RunSessionConfig } from "../../../src/shell/run.js";
import { createBobRuntimeFactory } from "../../../src/shell/session.js";
import { createTurnAdmission } from "../../../src/shell/turn-admission.js";

// A REAL pi session (bob's session factory, pi's agent loop and parameter
// validator) with a scripted model and the real turn admission. Only the
// Discord gateway client and the model are scripted.

const PROVIDER = "bob-discord-stub";
const HOOK = "__bobDiscordTestWire";
const PROBE_SOURCE = `export default async function (pi) { await globalThis.${HOOK}(pi); }\n`;

type Step = { tool: string; args: Record<string, unknown> } | { text: string };

class RecordingClient implements DiscordClient {
  handler?: (msg: DiscordMessage) => void;
  readonly replies: Array<{ channelId: string; text: string; replyTo?: string }> = [];
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  on(_e: "message", handler: (msg: DiscordMessage) => void): void {
    this.handler = handler;
  }
  async reply(channelId: string, text: string, opts?: { replyTo?: string }): Promise<void> {
    this.replies.push({ channelId, text, replyTo: opts?.replyTo });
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

async function realSession(steps: Step[]) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "bob-discord-real-")));
  const cwd = join(scratch, "workspace");
  const piAgentDir = join(scratch, "pi-agent");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(piAgentDir, { recursive: true });
  const probePath = join(scratch, "discord-probe.js");
  writeFileSync(probePath, PROBE_SOURCE);
  const logs: string[] = [];
  const client = new RecordingClient();
  const admission = createTurnAdmission({ log: (m) => logs.push(m) });
  const wire = (pi: unknown) => {
    wireDiscordCapability({
      pi: pi as Parameters<typeof wireDiscordCapability>[0]["pi"],
      client,
      config: { tokenFile: "/secrets/bot.token", channelIds: ["111"], dispatchAll: false },
      admitTurn: admission.admitTurn,
      readOrigin: admission.readOrigin,
      activeAdmission: admission.activeAdmission,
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
    client,
    logs,
    fire(id: string, content: string) {
      client.handler?.({
        id,
        channelId: "111",
        authorId: "u1",
        authorName: "user",
        content,
        mentionsBot: true,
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

let live: Awaited<ReturnType<typeof realSession>> | undefined;
afterEach(async () => {
  await live?.cleanup();
  live = undefined;
});

describe("discord capability — a real pi session with a scripted model (bob#527)", () => {
  it("a turn whose model calls discord_reply and then answers makes one post; the next turn's final text posts", async () => {
    live = await realSession([
      { tool: "discord_reply", args: { channelId: "111", text: "tool post" } },
      { text: "final one" },
      { text: "final two" },
    ]);
    live.fire("1001", "<@1> first");
    await live.settle();
    expect(live.client.replies).toEqual([
      { channelId: "111", text: "tool post", replyTo: undefined },
    ]);
    live.fire("1002", "<@1> second");
    await live.settle();
    expect(live.client.replies).toEqual([
      { channelId: "111", text: "tool post", replyTo: undefined },
      { channelId: "111", text: "final two", replyTo: "1002" },
    ]);
  }, 30_000);
});
