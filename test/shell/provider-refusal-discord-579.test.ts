// bob#579 slice 1 — Discord answers a refused turn with ONE fixed line, the
// same client.reply call as any other answer. A turn that already posted
// through discord_reply gets none; a failed reply is logged, never repeated.
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wireDiscordCapability } from "../../src/capabilities/discord/capability.js";
import type { DiscordClient, DiscordMessage } from "../../src/shell/discord-types.js";
import { createProviderEpisode } from "../../src/shell/provider-episode.js";
import {
  markProviderRefusal,
  type ProviderRefusalClass,
  ProviderRefusedError,
} from "../../src/shell/provider-refusal.js";
import { createTurnAdmission } from "../../src/shell/turn-admission.js";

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
  fire(channelId: string): void {
    this.handler?.({
      id: "m1",
      channelId,
      authorId: "u1",
      authorName: "user",
      content: "<@1> hello",
      mentions: { botUserId: "1", users: {}, roles: {}, channels: {} },
      mentionsBot: true,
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
  it("a rebuilt session replaces the one sender, and stop clears it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bob-notice-wire-579-"));
    const NOTICE = "222222222222222222";
    try {
      const episode = createProviderEpisode({
        path: join(dir, "provider-refusal.json"),
        provider: "provider-a",
        model: "model-a",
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
        new ProviderRefusedError({ class: "limit", provider: "provider-a", model: "model-a" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(first.replies).toHaveLength(0);
      expect(second.replies).toHaveLength(1);
      expect(second.replies[0]?.channelId).toBe(NOTICE);

      const third = new FakeClient();
      const wired = wire(third);
      await wired.stop();
      episode.turnAnswered();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(third.replies).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
