// bob#579 slice 1 — Discord answers a refused turn with ONE fixed line, the
// same client.reply call as any other answer. A turn that already posted
// through discord_reply gets none; a failed reply is logged, never repeated.
import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wireDiscordCapability } from "../../src/capabilities/discord/capability.js";
import { CONFIG_ENV_VAR } from "../../src/capabilities/discord/config.js";
import { DiscordJsClient } from "../../src/capabilities/discord/discord-js-client.js";
import discordExtension from "../../src/capabilities/discord/index.js";
import type { DiscordClient, DiscordMessage } from "../../src/shell/discord-types.js";
import { createProviderEpisode } from "../../src/shell/provider-episode.js";
import {
  markProviderRefusal,
  type ProviderRefusalClass,
  ProviderRefusedError,
} from "../../src/shell/provider-refusal.js";
import { runtimeEventBus } from "../../src/shell/turn-admission.js";
import { createBoundAdmission as createTurnAdmission } from "./bound-admission.js";

class FakeClient implements DiscordClient {
  handler?: (m: DiscordMessage) => void;
  replies: Array<{ channelId: string; text: string; replyTo?: string }> = [];
  attempts: Array<{ channelId: string; text: string; replyTo?: string }> = [];
  replyThrows = false;
  on(_e: "message", handler: (m: DiscordMessage) => void): void {
    this.handler = handler;
  }
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async reply(
    channelId: string,
    text: string,
    opts?: { replyTo?: string },
  ): Promise<{ messageId?: string }> {
    // Count the attempt BEFORE it can fail.
    this.attempts.push({
      channelId,
      text,
      ...(opts?.replyTo !== undefined ? { replyTo: opts.replyTo } : {}),
    });
    if (this.replyThrows) throw new Error("rest failed");
    this.replies.push({
      channelId,
      text,
      ...(opts?.replyTo !== undefined ? { replyTo: opts.replyTo } : {}),
    });
    return { messageId: "m9" };
  }
  async react(): Promise<void> {}
  async fetchRecent(): Promise<DiscordMessage[]> {
    return [];
  }
  async fetchMessage(): Promise<DiscordMessage | null> {
    return null;
  }
  async sendTyping(): Promise<void> {}
  fire(channelId: string, guildId: string | null = "900"): void {
    this.handler?.({
      id: "m1",
      channelId,
      authorId: "u1",
      authorName: "user",
      content: "<@1> hello",
      mentions: { botUserId: "1", users: {}, roles: {}, channels: {} },
      mentionsBot: true,
      ...(guildId !== null ? { guildId } : {}),
    });
  }
}

const CHANNEL = "111";

function terminalMessage(cls: ProviderRefusalClass, withReset = false) {
  const message = {
    role: "assistant",
    content: [],
    stopReason: "error",
    provider: "provider-a",
    model: "model-a",
  } as Record<string, unknown>;
  markProviderRefusal(message, {
    class: cls,
    provider: "provider-a",
    model: "model-a",
    ...(cls === "limit" ? { status: 429 } : {}),
    ...(withReset ? { resetsAt: Date.now() + 341_361 * 1000 } : {}),
    ...(cls === "other" ? { unlistedCode: true } : {}),
  });
  return message;
}

/**
 * The REAL admission over a stub session: each prompt emits the marked error
 * message and then the agent_end that carries it, as pi's own loop would.
 */
function harness(
  cls: ProviderRefusalClass,
  options: { withReset?: boolean; replyFirst?: boolean } = {},
) {
  const client = new FakeClient();
  const logs: string[] = [];
  const admission = createTurnAdmission({
    log: (m) => {
      logs.push(m);
    },
  });
  let listener: ((event: Record<string, unknown>) => void) | undefined;
  const tools = new Map<string, { execute: (id: string, params: never) => Promise<unknown> }>();
  const session = {
    subscribe(l: (event: Record<string, unknown>) => void) {
      listener = l;
      return () => {};
    },
    async prompt() {
      if (options.replyFirst === true) {
        await tools.get("discord_reply")?.execute("c1", {
          channelId: CHANNEL,
          text: "posted by hand",
        } as never);
      }
      const message = terminalMessage(cls, options.withReset);
      listener?.({ type: "message_end", message });
      listener?.({ type: "agent_end", messages: [message] });
    },
    async abort(): Promise<void> {},
    dispose(): void {},
  };
  admission.bind(session as never);
  wireDiscordCapability({
    pi: {
      registerTool(tool: { name: string }) {
        tools.set(tool.name, tool as never);
      },
      on() {},
    } as never,
    client,
    config: { tokenFile: "/secrets/bot.token", channelIds: [CHANNEL], dispatchAll: false },
    admitTurn: admission.admitTurn,
    readOrigin: admission.readOrigin,
    activeAdmission: admission.activeAdmission,
    markReplied: admission.markReplied,
    hasReplied: admission.hasReplied,
    log: (m) => {
      logs.push(m);
    },
  });
  return { client, logs, admission };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 5));
};

describe("Discord answers a refused turn (#579)", () => {
  it("posts one fixed line for a limit, with its reset time, and no provider text", async () => {
    const h = harness("limit", { withReset: true });
    h.client.fire(CHANNEL);
    await flush();
    expect(h.client.replies).toHaveLength(1);
    const text = h.client.replies[0]?.text ?? "";
    expect(h.client.replies[0]?.replyTo).toBe("m1");
    expect(text).toContain("I can't answer right now: my model provider's usage limit is reached.");
    expect(text).toContain(" It resets on ");
    expect(text).not.toContain("example-plan");
    expect(text).not.toContain("usage limit has been reached");
    expect(h.logs.filter((m) => m.startsWith("[bob] turn failed:"))).toHaveLength(1);
    h.admission.close();
  });

  it("a direct message's fixed line does not quote the message (bob#622)", async () => {
    const h = harness("limit", { withReset: true });
    h.client.fire(CHANNEL, null);
    await flush();
    expect(h.client.replies).toHaveLength(1);
    expect(h.client.replies[0]?.replyTo).toBeUndefined();
    h.admission.close();
  });

  it("uses the fixed line of each class", async () => {
    const expected: Array<[ProviderRefusalClass, string]> = [
      ["payment", "my model provider refused the request for payment."],
      ["not-included", "my provider's plan does not include my model."],
      ["down", "my model provider is not answering."],
      ["other", "the request to my model provider failed."],
    ];
    for (const [cls, tail] of expected) {
      const h = harness(cls);
      h.client.fire(CHANNEL);
      await flush();
      expect([cls, h.client.replies.map((r) => r.text)]).toEqual([
        cls,
        [`I can't answer right now: ${tail}`],
      ]);
      h.admission.close();
    }
  });

  it("does not reply when the turn already posted through discord_reply", async () => {
    const h = harness("limit", { replyFirst: true });
    h.client.fire(CHANNEL);
    await flush();
    expect(h.client.replies.map((r) => r.text)).toEqual(["posted by hand"]);
    h.admission.close();
  });

  it("logs a failed reply instead of repeating it", async () => {
    const h = harness("down");
    h.client.replyThrows = true;
    h.client.fire(CHANNEL);
    await flush();
    expect(h.client.attempts).toHaveLength(1);
    expect(h.client.replies).toHaveLength(0);
    const failed = h.logs.filter((m) => m.includes("could not reply to the refused turn"));
    expect(failed).toHaveLength(1);
    h.admission.close();
  });

  it("builds the error message from typed fields only", () => {
    const err = new ProviderRefusedError({
      class: "limit",
      provider: "provider-a",
      model: "model-a",
      status: 429,
    });
    expect(err.message).not.toContain("example-plan");
    expect(err.message).toContain("provider-a");
    expect(err.message).toContain("model-a");
  });
});

describe("the provider-notice hand-over (#579 slice 2)", () => {
  it("a rebuilt session replaces the one sender", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bob-notice-wire-579-"));
    const NOTICE = "222222222222222222";
    try {
      const episode = createProviderEpisode({
        path: join(dir, "provider-refusal.json"),
        providers: [{ provider: "provider-a", model: "model-a" }],
        log: () => {},
      });
      const service = { channelId: NOTICE, setSender: episode.setNoticeSender };
      const wire = (client: FakeClient) =>
        wireDiscordCapability({
          pi: { registerTool: () => {}, on: () => {} } as never,
          client,
          config: { tokenFile: "/secrets/bot.token", channelIds: [CHANNEL] },
          notice: service,
          log: () => {},
        });
      const first = new FakeClient();
      wire(first);
      const second = new FakeClient();
      wire(second);
      episode.turnRefused(
        0,
        new ProviderRefusedError({ class: "limit", provider: "provider-a", model: "model-a" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(first.replies).toHaveLength(0);
      expect(second.replies).toHaveLength(1);
      expect(second.replies[0]?.channelId).toBe(NOTICE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The fallback session's discord_reply is the turn's one answer: the resident
// inbound handler must not post its final text too.
describe("a fallback session answers a Discord turn once (#579 slice 4)", () => {
  it("posts through discord_reply and the inbound handler stays quiet", async () => {
    const client = new FakeClient();
    const logs: string[] = [];
    const tools = new Map<string, { execute: (id: string, params: never) => Promise<unknown> }>();
    const message = terminalMessage("limit");

    let residentListener: ((event: Record<string, unknown>) => void) | undefined;
    let residentBranch: Array<{
      id: string;
      type: "message";
      parentId: string | null;
      message: { role: string };
    }> = [{ id: "u1", type: "message", parentId: null, message: { role: "user" } }];
    let residentLeaf: string | null = "u1";
    const resident = {
      subscribe(listener: (event: Record<string, unknown>) => void) {
        residentListener = listener;
        return () => {};
      },
      async prompt() {
        residentBranch = [
          ...residentBranch,
          { id: "u2", type: "message", parentId: residentLeaf, message: { role: "user" } },
          { id: "a2", type: "message", parentId: "u2", message: { role: "assistant" } },
        ];
        residentLeaf = "a2";
        residentListener?.({ type: "message_end", message });
        residentListener?.({ type: "agent_end", messages: [message] });
      },
      sessionTree: {
        leafId: () => residentLeaf,
        branch: () => residentBranch,
        async navigate(targetId: string) {
          const at = residentBranch.findIndex((entry) => entry.id === targetId);
          residentLeaf = residentBranch[at]?.parentId ?? null;
          residentBranch = residentBranch.slice(0, at);
          return { cancelled: false };
        },
      },
      dispose() {},
    };

    let fallbackListener: ((event: Record<string, unknown>) => void) | undefined;
    const fallback = {
      subscribe(listener: (event: Record<string, unknown>) => void) {
        fallbackListener = listener;
        return () => {};
      },
      async prompt() {
        await tools.get("discord_reply")?.execute("c1", {
          channelId: CHANNEL,
          text: "posted from the fallback",
        } as never);
        fallbackListener?.({
          type: "agent_end",
          messages: [{ role: "assistant", content: [{ type: "text", text: "final text" }] }],
        });
      },
      sessionTree: {
        leafId: () => null,
        branch: () => [],
        async navigate() {
          return { cancelled: false };
        },
      },
      dispose() {},
    };

    let chosen = 0;
    const admission = createTurnAdmission({
      log: (m) => logs.push(m),
      providers: {
        choose: () => {
          chosen += 1;
          return chosen === 1 ? { index: 0, probe: false } : { index: 1, probe: false };
        },
        earliestTry: () => undefined,
        turnRefused: () => {},
        probeEnded: () => {},
        turnAnswered: () => {},
        session: async () => fallback as never,
        names: ["provider-a/model-a", "provider-b/model-b"],
      },
    });
    admission.bind(resident as never);
    wireDiscordCapability({
      pi: {
        registerTool(tool: { name: string }) {
          tools.set(tool.name, tool as never);
        },
        on() {},
      } as never,
      client,
      config: { tokenFile: "/secrets/bot.token", channelIds: [CHANNEL], dispatchAll: false },
      admitTurn: admission.admitTurn,
      readOrigin: admission.readOrigin,
      activeAdmission: admission.activeAdmission,
      markReplied: admission.markReplied,
      hasReplied: admission.hasReplied,
      log: (m) => logs.push(m),
    });
    try {
      client.fire(CHANNEL);
      await flush();
      expect(client.replies.map((reply) => reply.text)).toEqual(["posted from the fallback"]);
      expect(logs.some((m) => m.includes("already posted through discord_reply"))).toBe(true);
    } finally {
      admission.close();
      await admission.drain();
    }
  }, 20_000);
});

// The extension itself (index.ts), loaded once per session as the runtime loads
// it: both loads must use the admission's one record of the turns with a reply.
describe("two loads of the Discord extension (#579 slice 4)", () => {
  it("a reply through the fallback session's tool is the resident session's only answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bob-discord-loads-579-"));
    const tokenFile = join(dir, "bot.token");
    writeFileSync(tokenFile, "not-a-real-token\n");
    const saved = { config: process.env[CONFIG_ENV_VAR], persistent: process.env.BOB_PERSISTENT };
    const posts: string[] = [];
    const handlers: Array<(message: DiscordMessage) => void> = [];
    const spies = [
      spyOn(DiscordJsClient.prototype, "connect").mockResolvedValue(undefined),
      spyOn(DiscordJsClient.prototype, "sendTyping").mockResolvedValue(undefined),
      spyOn(DiscordJsClient.prototype, "on").mockImplementation((_event, handler) => {
        handlers.push(handler);
      }),
      spyOn(DiscordJsClient.prototype, "reply").mockImplementation(async (_channel, text) => {
        posts.push(text);
        return { messageId: "m9" };
      }),
    ];
    const admission = createTurnAdmission({ log: () => {} });
    const load = async (persistent: string) => {
      const tools = new Map<string, { execute: (id: string, params: never) => Promise<unknown> }>();
      process.env[CONFIG_ENV_VAR] = JSON.stringify({ tokenFile, channelIds: [CHANNEL] });
      process.env.BOB_PERSISTENT = persistent;
      await discordExtension({
        events: runtimeEventBus({ admission }),
        registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
        on() {},
      } as never);
      return tools;
    };
    try {
      await load("1");
      const fallbackTools = await load("");
      let listener: ((event: Record<string, unknown>) => void) | undefined;
      admission.bind({
        subscribe(next: (event: Record<string, unknown>) => void) {
          listener = next;
          return () => {};
        },
        async prompt() {
          const params = { channelId: CHANNEL, text: "through the tool" };
          await fallbackTools.get("discord_reply")?.execute("c1", params as never);
          const content = [{ type: "text", text: "final text" }];
          listener?.({ type: "agent_end", messages: [{ role: "assistant", content }] });
        },
        dispose() {},
      } as never);
      handlers[0]?.({
        id: "m1",
        channelId: CHANNEL,
        authorId: "u1",
        authorName: "user",
        content: "<@1> hello",
        mentions: { botUserId: "1", users: {}, roles: {}, channels: {} },
        mentionsBot: true,
      });
      await admission.drain();
      await flush();
      expect(posts).toEqual(["through the tool"]);
    } finally {
      admission.close();
      for (const spy of spies) spy.mockRestore();
      if (saved.config === undefined) delete process.env[CONFIG_ENV_VAR];
      else process.env[CONFIG_ENV_VAR] = saved.config;
      if (saved.persistent === undefined) delete process.env.BOB_PERSISTENT;
      else process.env.BOB_PERSISTENT = saved.persistent;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
