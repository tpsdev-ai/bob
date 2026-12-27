import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Partials, REST } from "discord.js";
import { Value } from "typebox/value";
import {
  type AssistantMessageLike,
  createDiscordTurn,
  type PiLike,
  wireDiscordCapability,
} from "../../../src/capabilities/discord/capability.js";
import {
  CONFIG_ENV_VAR,
  type DiscordCapabilityConfig,
} from "../../../src/capabilities/discord/config.js";
import { DiscordJsClient } from "../../../src/capabilities/discord/discord-js-client.js";
import discordExtension from "../../../src/capabilities/discord/index.js";
import type {
  DiscordClient,
  DiscordMentions,
  DiscordMessage,
} from "../../../src/shell/discord-types.js";
import { ProviderRefusedError } from "../../../src/shell/provider-refusal.js";
import { ReasoningOnlyExhaustedError } from "../../../src/shell/reasoning-retry.js";
import { runtimeEventBus } from "../../../src/shell/turn-admission.js";
import type { TurnOrigin } from "../../../src/shell/turn-origin.js";
import { createBoundAdmission as createTurnAdmission } from "../../shell/bound-admission.js";

// --- Fakes (no live gateway, no real token, no LLM) -------------------------

type ToolDef = Parameters<PiLike["registerTool"]>[0];

type AgentEndHandler = (event: { messages: AssistantMessageLike[] }) => void | Promise<void>;

class FakePi implements PiLike {
  readonly tools = new Map<string, ToolDef>();
  readonly userMessages: string[] = [];
  rateHandler?: (e: { status: number; headers: Record<string, string> }) => void;
  agentEndHandler?: AgentEndHandler;

  registerTool(tool: ToolDef): void {
    this.tools.set(tool.name, tool);
  }
  on(
    event: "after_provider_response" | "agent_end",
    handler: typeof this.rateHandler | AgentEndHandler,
  ): void {
    if (event === "after_provider_response") {
      this.rateHandler = handler as typeof this.rateHandler;
    } else {
      this.agentEndHandler = handler as AgentEndHandler;
    }
  }
  private completions: Array<(messages: unknown[]) => void> = [];
  // A simple single-valued stand-in for the running turn's origin, NOT a model
  // of the real admission: the real admission is a FIFO whose origin spans the
  // whole admitted prompt, while this fake admits every message immediately and
  // replaces the origin (its `admitTurn` never QUEUES). The binding property is
  // pinned against the REAL admission in the tests below, which is why that
  // distinction matters; here it only backs the per-call checks.
  currentOrigin: TurnOrigin = { kind: "run" };
  readOrigin = (): TurnOrigin => this.currentOrigin;
  admitTurn = (origin: TurnOrigin, content: string): Promise<unknown[]> => {
    this.userMessages.push(content);
    this.currentOrigin = origin;
    return new Promise((resolve) => this.completions.push(resolve));
  };
  // Simulate the agent finishing a turn with the given assistant text. Drives
  // the agent_end reply-routing path. `await` so the async reply post settles.
  async finishTurn(assistantText: string | undefined): Promise<void> {
    const messages: AssistantMessageLike[] =
      assistantText === undefined
        ? [{ role: "assistant", content: [{ type: "text", text: "" }] }]
        : [{ role: "assistant", content: [{ type: "text", text: assistantText }] }];
    this.completions.shift()?.(messages);
    // The finished turn is no longer running; if none remains, the origin is
    // back to run. (A later queued turn takes over via its own admitTurn call.)
    if (this.completions.length === 0) this.currentOrigin = { kind: "run" };
    await Promise.resolve();
    await Promise.resolve();
  }
  // helper
  async call(name: string, params: Record<string, unknown>) {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`tool ${name} not registered`);
    return tool.execute(`call-${name}`, params);
  }
}

class FakeDiscordClient implements DiscordClient {
  private handler?: (msg: DiscordMessage) => void;
  readonly replies: Array<{ channelId: string; text: string; replyTo?: string }> = [];
  readonly reactions: Array<{ channelId: string; messageId: string; emoji: string }> = [];
  // Every typing pulse, in order — the heartbeat assertions count these.
  readonly typings: string[] = [];
  fetchReturns: DiscordMessage[] = [];
  // message id -> the channel it lives in, recorded as messages are `fire`d, so
  // `fetchMessage` can mimic Discord: a lookup in the WRONG channel is null
  // (404), exactly as the real client reports it.
  readonly messageChannels = new Map<string, string>();
  connectCalled = false;
  disconnectCalled = false;
  replyThrows = false;
  // The id the fake reports for a post; unset means the client returned none.
  replyMessageId: string | undefined = "msg-1";
  connectHangs = false;
  typingThrows = false;
  // The bot identity the fake reports when a message mentions it. The real
  // client's messageMentions includes the bot in `users` because Discord puts
  // the bot there when it is mentioned; unset means the fake adds nothing.
  botUser: { id: string; name: string } | undefined;

  on(_e: "message", handler: (msg: DiscordMessage) => void): void {
    this.handler = handler;
  }
  async connect(): Promise<void> {
    this.connectCalled = true;
    if (this.connectHangs) await new Promise<void>(() => {}); // never resolves
  }
  async disconnect(): Promise<void> {
    this.disconnectCalled = true;
  }
  async reply(
    channelId: string,
    text: string,
    opts?: { replyTo?: string },
  ): Promise<{ messageId?: string }> {
    if (this.replyThrows) throw new Error("simulated discord REST failure");
    this.replies.push({ channelId, text, replyTo: opts?.replyTo });
    return this.replyMessageId === undefined ? {} : { messageId: this.replyMessageId };
  }
  async react(channelId: string, messageId: string, emoji: string): Promise<void> {
    this.reactions.push({ channelId, messageId, emoji });
  }
  async fetchRecent(_channelId: string, _limit: number): Promise<DiscordMessage[]> {
    return this.fetchReturns;
  }
  async fetchMessage(channelId: string, messageId: string): Promise<DiscordMessage | null> {
    const ch = this.messageChannels.get(messageId);
    if (ch === undefined || ch !== channelId) return null;
    return {
      id: messageId,
      channelId: ch,
      authorId: "u1",
      authorName: "user",
      content: "",
      mentionsBot: false,
      mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
    };
  }
  async sendTyping(channelId: string): Promise<void> {
    if (this.typingThrows) throw new Error("simulated discord typing failure");
    this.typings.push(channelId);
  }
  // `fire` models a message in a server channel; `fireDm` models a direct
  // message, which bob#622 leaves unquoted.
  fire(msg: Partial<DiscordMessage> & Pick<DiscordMessage, "channelId" | "content">): void {
    this.deliver(msg, msg.guildId ?? "2".repeat(20));
  }
  fireDm(msg: Partial<DiscordMessage> & Pick<DiscordMessage, "channelId" | "content">): void {
    this.deliver(msg, undefined);
  }
  private deliver(
    msg: Partial<DiscordMessage> & Pick<DiscordMessage, "channelId" | "content">,
    guildId: string | undefined,
  ): void {
    const id = msg.id ?? "m1";
    this.messageChannels.set(id, msg.channelId);
    let mentions: DiscordMentions = msg.mentions ?? {
      botUserId: /<@!?(\d+)>/.exec(msg.content)?.[1] ?? null,
      users: {},
      roles: {},
      channels: {},
    };
    if (msg.mentionsBot === true && this.botUser !== undefined) {
      mentions = {
        ...mentions,
        users: { ...mentions.users, [this.botUser.id]: this.botUser.name },
      };
    }
    this.handler?.({
      id,
      channelId: msg.channelId,
      authorId: msg.authorId ?? "u1",
      authorName: msg.authorName ?? "user",
      content: msg.content,
      mentionsBot: msg.mentionsBot ?? false,
      mentions,
      ...(guildId !== undefined ? { guildId } : {}),
    });
  }
}

// Heartbeat assertions drive REAL timers at a few ms (the same shape as the
// existing connectTimeoutMs tests) rather than faking the clock.
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function setup(
  overrides: Partial<DiscordCapabilityConfig> = {},
  wireOverrides: Partial<Parameters<typeof wireDiscordCapability>[0]> = {},
) {
  const pi = new FakePi();
  const client = new FakeDiscordClient();
  const logs: string[] = [];
  const config: DiscordCapabilityConfig = {
    tokenFile: "/secrets/bot.token",
    channelIds: ["channel-A", "channel-B"],
    dispatchAll: false,
    ...overrides,
  };
  const wired = wireDiscordCapability({
    pi,
    admitTurn: pi.admitTurn,
    readOrigin: pi.readOrigin,
    client,
    config,
    log: (m) => logs.push(m),
    ...wireOverrides,
  });
  return { pi, client, logs, config, wired };
}

describe("wireDiscordCapability — tools", () => {
  it("registers reply/react/fetch", () => {
    const { pi } = setup();
    expect([...pi.tools.keys()].sort()).toEqual([
      "discord_fetch",
      "discord_react",
      "discord_reply",
    ]);
  });

  it("discord_reply posts to an allow-listed channel via the client", async () => {
    const { pi, client } = setup();
    await pi.call("discord_reply", { channelId: "channel-A", text: "hi", replyTo: "m9" });
    expect(client.replies).toEqual([{ channelId: "channel-A", text: "hi", replyTo: "m9" }]);
  });

  it("discord_reply reports the channel and message ids of the post", async () => {
    const { pi, client } = setup();
    client.replyMessageId = "987654321";
    const result = await pi.call("discord_reply", { channelId: "channel-A", text: "hi" });
    expect(result.content[0]?.text).toBe("posted to channel-A as message 987654321");
    expect(result.details).toEqual({ channelId: "channel-A", messageId: "987654321" });
  });

  it("discord_reply reports both ids when it quote-replies", async () => {
    const { pi, client } = setup();
    client.replyMessageId = "1122334455";
    const result = await pi.call("discord_reply", {
      channelId: "channel-A",
      text: "hi",
      replyTo: "m9",
    });
    expect(client.replies[0]?.replyTo).toBe("m9");
    expect(result.content[0]?.text).toBe("posted to channel-A as message 1122334455");
    expect(result.details).toEqual({ channelId: "channel-A", messageId: "1122334455" });
  });

  it("discord_reply reports the post when the client returns no id", async () => {
    const { pi, client } = setup();
    client.replyMessageId = undefined;
    const result = await pi.call("discord_reply", { channelId: "channel-A", text: "hi" });
    expect(client.replies).toHaveLength(1);
    expect(result.content[0]?.text).toBe("posted to channel-A; message id unavailable");
    expect(result.details).toEqual({ channelId: "channel-A" });
  });

  it("discord_reply REFUSES a channel outside the allow-list", async () => {
    const { pi, client } = setup();
    await expect(pi.call("discord_reply", { channelId: "evil", text: "x" })).rejects.toThrow(
      /not in the configured allow-list/,
    );
    expect(client.replies).toHaveLength(0);
  });

  it("discord_react routes to client.react and enforces the allow-list", async () => {
    const { pi, client } = setup();
    await pi.call("discord_react", { channelId: "channel-A", messageId: "m1", emoji: "✅" });
    expect(client.reactions).toEqual([{ channelId: "channel-A", messageId: "m1", emoji: "✅" }]);
    await expect(
      pi.call("discord_react", { channelId: "nope", messageId: "m1", emoji: "✅" }),
    ).rejects.toThrow(/allow-list/);
  });

  it("discord_fetch reads recent messages from an allow-listed channel", async () => {
    const { pi, client } = setup();
    client.fetchReturns = [
      {
        id: "1",
        channelId: "channel-A",
        authorId: "a",
        authorName: "alice",
        content: "yo",
        mentionsBot: false,
        mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
      },
    ];
    const res = await pi.call("discord_fetch", { channelId: "channel-A", limit: 5 });
    expect(res.content[0].text).toContain('[1] "alice": "yo"');
  });

  it("discord_fetch renders fetched mentions by name and keeps the bot's own mention", async () => {
    const { pi, client } = setup();
    client.fetchReturns = [
      {
        id: "1",
        channelId: "channel-A",
        authorId: "a",
        authorName: "alice",
        content: "<@111> ask <@222> about <#333>",
        mentionsBot: true,
        mentions: {
          botUserId: "111",
          users: { "111": "thebot", "222": "Other" },
          roles: {},
          channels: {},
        },
      },
    ];
    const res = await pi.call("discord_fetch", { channelId: "channel-A", limit: 5 });
    expect(res.content[0].text).toContain(
      '[1] "alice": "@thebot ask @Other about #unknown-channel"',
    );
  });

  it("discord_fetch renders an unresolved user id as the unknown-user placeholder", async () => {
    const { pi, client } = setup();
    client.fetchReturns = [
      {
        id: "1",
        channelId: "channel-A",
        authorId: "a",
        authorName: "alice",
        content: "ask <@999>",
        mentionsBot: false,
        mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
      },
    ];
    const res = await pi.call("discord_fetch", { channelId: "channel-A", limit: 5 });
    expect(res.content[0].text).toContain('[1] "alice": "ask @unknown-user"');
  });

  it("discord_fetch keeps a message's leading indentation", async () => {
    const { pi, client } = setup();
    client.fetchReturns = [
      {
        id: "1",
        channelId: "channel-A",
        authorId: "a",
        authorName: "alice",
        content: " return <@222>",
        mentionsBot: false,
        mentions: { botUserId: null, users: { "222": "Other" }, roles: {}, channels: {} },
      },
    ];
    const res = await pi.call("discord_fetch", { channelId: "channel-A", limit: 5 });
    expect(res.content[0].text).toContain('[1] "alice": " return @Other"');
  });

  it("discord_fetch preserves leading indentation and trailing spaces, tab and newline", async () => {
    const { pi, client } = setup();
    client.fetchReturns = [
      {
        id: "1",
        channelId: "channel-A",
        authorId: "a",
        authorName: "alice",
        content: "  return <@222>  \t\n",
        mentionsBot: false,
        mentions: { botUserId: null, users: { "222": "Other" }, roles: {}, channels: {} },
      },
    ];
    const res = await pi.call("discord_fetch", { channelId: "channel-A", limit: 5 });
    expect(res.content[0].text).toBe('[1] "alice": "  return @Other  \\t\\n"');
  });

  it("discord_fetch keeps mention text inside a code span literal and renders the one outside", async () => {
    const { pi, client } = setup();
    client.fetchReturns = [
      {
        id: "1",
        channelId: "channel-A",
        authorId: "a",
        authorName: "alice",
        content: "see `<@222>` and <@222>",
        mentionsBot: false,
        mentions: { botUserId: null, users: { "222": "Other" }, roles: {}, channels: {} },
      },
    ];
    const res = await pi.call("discord_fetch", { channelId: "channel-A", limit: 5 });
    expect(res.content[0].text).toBe('[1] "alice": "see `<@222>` and @Other"');
  });

  it("discord_fetch keeps a mention literal in a span opened at a longer closing run's remainder", async () => {
    const { pi, client } = setup();
    client.fetchReturns = [
      {
        id: "1",
        channelId: "channel-A",
        authorId: "a",
        authorName: "alice",
        content: "```x````<@222>` <@333> `b",
        mentionsBot: false,
        mentions: {
          botUserId: null,
          users: { "222": "Other", "333": "Third" },
          roles: {},
          channels: {},
        },
      },
    ];
    const res = await pi.call("discord_fetch", { channelId: "channel-A", limit: 5 });
    expect(res.content[0].text).toBe('[1] "alice": "```x````<@222>` @Third `b"');
  });

  it("discord_fetch renders content with line breaks and tabs as one JSON string", async () => {
    const { pi, client } = setup();
    const content = "alpha\nbeta\r\ngamma\tdelta";
    client.fetchReturns = [
      {
        id: "1",
        channelId: "channel-A",
        authorId: "a",
        authorName: "alice",
        content,
        mentionsBot: false,
        mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
      },
    ];
    const text = (await pi.call("discord_fetch", { channelId: "channel-A", limit: 5 })).content[0]
      .text as string;
    const lines = text.split(/\r\n|[\n\r\u0085\u2028\u2029]/);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0].slice('[1] "alice": '.length))).toBe(content);
  });

  it("discord_fetch keeps a rendered-line-shaped line inside its own message line", async () => {
    const { pi, client } = setup();
    const first = "before\n[123] someone: not a fetched line\nafter";
    client.fetchReturns = [
      {
        id: "1",
        channelId: "channel-A",
        authorId: "a",
        authorName: "alice",
        content: first,
        mentionsBot: false,
        mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
      },
      {
        id: "2",
        channelId: "channel-A",
        authorId: "c",
        authorName: "carol",
        content: "second",
        mentionsBot: false,
        mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
      },
    ];
    const text = (await pi.call("discord_fetch", { channelId: "channel-A", limit: 5 })).content[0]
      .text as string;
    const lines = text.split(/\r\n|[\n\r\u0085\u2028\u2029]/);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0].slice('[1] "alice": '.length))).toBe(first);
  });

  it("discord_fetch renders LF and TAB in a display name as spaces", async () => {
    const { pi, client } = setup();
    client.fetchReturns = [
      {
        id: "1",
        channelId: "channel-A",
        authorId: "a",
        authorName: "bad\nname\there",
        content: "one",
        mentionsBot: false,
        mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
      },
      {
        id: "2",
        channelId: "channel-A",
        authorId: "c",
        authorName: "carol",
        content: "two",
        mentionsBot: false,
        mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
      },
    ];
    const text = (await pi.call("discord_fetch", { channelId: "channel-A", limit: 5 })).content[0]
      .text as string;
    const lines = text.split(/\r\n|[\n\r\u0085\u2028\u2029]/);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('[1] "bad name here": "one"');
  });

  it("discord_fetch renders a display name of only control characters as unknown-user", async () => {
    const { pi, client } = setup();
    client.fetchReturns = [
      {
        id: "1",
        channelId: "channel-A",
        authorId: "a",
        authorName: "\n\t\r",
        content: "hi",
        mentionsBot: false,
        mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
      },
    ];
    const text = (await pi.call("discord_fetch", { channelId: "channel-A", limit: 5 })).content[0]
      .text as string;
    expect(text).toBe('[1] "unknown-user": "hi"');
  });

  it.each([
    ["U+0085", "\u0085"],
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
  ])(
    "discord_fetch quotes %s in content, mentions and display names",
    async (_label, separator) => {
      const { pi, client } = setup();
      const name = `left${separator}right`;
      client.fetchReturns = [
        { authorName: "alice", content: name },
        { authorName: "bob", content: "ask <@222>" },
        { authorName: ` ${name} `, content: "third" },
        { authorName: separator, content: "fourth" },
      ].map((fields, index) => ({
        ...fields,
        id: String(index + 1),
        channelId: "channel-A",
        authorId: "a",
        mentionsBot: false,
        mentions: { botUserId: null, users: { "222": name }, roles: {}, channels: {} },
      }));
      const text = (await pi.call("discord_fetch", { channelId: "channel-A" })).content[0]
        .text as string;
      const lines = text.split(/\r\n|[\n\r\u0085\u2028\u2029]/);
      expect(lines).toHaveLength(4);
      const expected = [
        ["alice", name],
        ["bob", `ask @${name}`],
        ["left right", "third"],
        ["unknown-user", "fourth"],
      ];
      for (const [index, line] of lines.entries()) {
        const fields = /^\[(\d+)\] ("(?:[^"\\]|\\.)*"): ("(?:[^"\\]|\\.)*")$/.exec(line);
        expect(fields).not.toBeNull();
        if (!fields) throw new Error("missing fetched fields");
        expect(fields[1]).toBe(String(index + 1));
        expect(JSON.parse(fields[2])).toBe(expected[index][0]);
        expect(JSON.parse(fields[3])).toBe(expected[index][1]);
      }
    },
  );

  it.each([
    ["NUL", "\x00"],
    ["ESC", "\x1b"],
    ["DEL", "\x7f"],
    ["NEL", "\u0085"],
    ["CSI", "\u009b"],
  ])("discord_fetch normalizes interior and whole-name %s", async (_label, control) => {
    const { pi, client } = setup();
    client.fetchReturns = [`left${control}right`, control].map((authorName, index) => ({
      id: String(index + 1),
      channelId: "channel-A",
      authorId: "a",
      authorName,
      content: "hi",
      mentionsBot: false,
      mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
    }));
    const text = (await pi.call("discord_fetch", { channelId: "channel-A" })).content[0]
      .text as string;
    const lines = text.split(/\r\n|[\n\r\u0085\u2028\u2029]/);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('[1] "left right": "hi"');
    expect(lines[1]).toBe('[2] "unknown-user": "hi"');
  });

  it("discord_fetch quotes a display name containing a colon and quotes", async () => {
    const { pi, client } = setup();
    const authorName = 'alice: "fake"';
    const content = 'real: "content"\nnext';
    client.fetchReturns = [
      {
        id: "1",
        channelId: "channel-A",
        authorId: "a",
        authorName,
        content,
        mentionsBot: false,
        mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
      },
    ];
    const text = (await pi.call("discord_fetch", { channelId: "channel-A" })).content[0]
      .text as string;
    expect(text.split(/\r\n|[\n\r\u0085\u2028\u2029]/)).toHaveLength(1);
    const fields = /^\[1\] ("(?:[^"\\]|\\.)*"): ("(?:[^"\\]|\\.)*")$/.exec(text);
    expect(fields).not.toBeNull();
    if (!fields) throw new Error("missing fetched fields");
    expect(JSON.parse(fields[1])).toBe(authorName);
    expect(JSON.parse(fields[2])).toBe(content);
  });

  it("discord_fetch description states the quoted field format", () => {
    const { pi } = setup();
    const description = pi.tools.get("discord_fetch")?.description;
    expect(description).toContain('Each message is one line, `[id] "<name>": "<content>"`');
    expect(description).toContain(
      "normalized display name and cleaned content encoded as JSON strings",
    );
  });

  it("discord_fetch refuses an un-allowed channel", async () => {
    const { pi } = setup();
    await expect(pi.call("discord_fetch", { channelId: "nope" })).rejects.toThrow(/allow-list/);
  });

  it("discord_reply truncates over-long text", async () => {
    const { pi, client } = setup();
    await pi.call("discord_reply", { channelId: "channel-A", text: "x".repeat(5000) });
    expect(client.replies[0].text.length).toBeLessThanOrEqual(1901);
    expect(client.replies[0].text.endsWith("…")).toBe(true);
  });
});

describe("wireDiscordCapability — inbound listener", () => {
  it("drives the agent on a mention in an allow-listed channel (mention stripped)", () => {
    const { pi, client } = setup();
    client.fire({ channelId: "channel-A", content: "<@123> what's the brief?", mentionsBot: true });
    expect(pi.userMessages).toEqual(["what's the brief?"]);
  });

  it("DROPS messages on a channel outside the allow-list (trust boundary)", () => {
    const { pi, client } = setup();
    client.fire({ channelId: "not-listed", content: "<@123> hi", mentionsBot: true });
    expect(pi.userMessages).toHaveLength(0);
  });

  it("ignores non-mentions by default (dispatchAll=false)", () => {
    const { pi, client } = setup();
    client.fire({ channelId: "channel-A", content: "ambient chatter", mentionsBot: false });
    expect(pi.userMessages).toHaveLength(0);
  });

  it("dispatches all messages on allow-listed channels when dispatchAll=true — still bounded by allow-list", () => {
    const { pi, client } = setup({ dispatchAll: true });
    client.fire({ channelId: "channel-A", content: "ambient", mentionsBot: false });
    client.fire({ channelId: "not-listed", content: "ambient", mentionsBot: false });
    expect(pi.userMessages).toEqual(["ambient"]);
  });

  it("ignores a message that is empty after stripping the mention", () => {
    const { pi, client } = setup();
    client.fire({ channelId: "channel-A", content: "<@123>", mentionsBot: true });
    expect(pi.userMessages).toHaveLength(0);
  });
});

describe("wireDiscordCapability — mention rendering at admission", () => {
  const mentions = {
    botUserId: "111",
    users: { "222": "Other" },
    roles: { "444": "Mods" },
    channels: { "333": "general" },
  };

  it("(a) the agent receives other users, channels and roles by name with the bot's own mention gone", () => {
    const { pi, client } = setup();
    client.fire({
      channelId: "channel-A",
      content: "<@111> can you see <@222> 's message in <#333> for <@&444>?",
      mentionsBot: true,
      mentions,
    });
    expect(pi.userMessages).toEqual(["can you see @Other 's message in #general for @Mods?"]);
  });

  it("(b) a message whose only text is the bot plus another user is dispatched as that user's name", () => {
    const { pi, client } = setup();
    client.fire({
      channelId: "channel-A",
      content: "<@111> <@222>",
      mentionsBot: true,
      mentions,
    });
    expect(pi.userMessages).toEqual(["@Other"]);
  });

  it("(4) with dispatchAll and botUserId null, a mention is rendered as its name and removed from nothing", () => {
    const { pi, client } = setup({ dispatchAll: true });
    client.fire({
      channelId: "channel-A",
      content: "<@111> hello",
      mentionsBot: false,
      mentions: { botUserId: null, users: { "111": "Alice" }, roles: {}, channels: {} },
    });
    expect(pi.userMessages).toEqual(["@Alice hello"]);
  });

  it("keeps a bot mention inside code literal while removing the one outside", () => {
    const { pi, client } = setup();
    client.fire({
      channelId: "channel-A",
      content: "<@111> `<@111>`",
      mentionsBot: true,
      mentions,
    });
    expect(pi.userMessages).toEqual(["`<@111>`"]);
  });

  it("keeps a bot mention literal in a span opened at a longer closing run's remainder", () => {
    const { pi, client } = setup();
    client.fire({
      channelId: "channel-A",
      content: "```x````<@111>` <@111> `b",
      mentionsBot: true,
      mentions,
    });
    expect(pi.userMessages).toEqual(["```x````<@111>` `b"]);
  });

  it("removes a bot mention between escaped backticks (not code)", () => {
    const { pi, client } = setup();
    client.fire({
      channelId: "channel-A",
      content: "\\`<@111>\\`",
      mentionsBot: true,
      mentions,
    });
    expect(pi.userMessages).toEqual(["\\`\\`"]);
  });

  it("still trims an admitted message", () => {
    const { pi, client } = setup();
    client.fire({
      channelId: "channel-A",
      content: "  <@111> hi  ",
      mentionsBot: true,
      mentions,
    });
    expect(pi.userMessages).toEqual(["hi"]);
  });
});

describe("wireDiscordCapability — reply routing (inbound → originating channel)", () => {
  it("posts the agent's reply back to the ORIGINATING channel on agent_end", async () => {
    const { pi, client } = setup();
    // Inbound on channel-B, message id m42.
    client.fire({
      id: "m42",
      channelId: "channel-B",
      content: "<@123> status?",
      mentionsBot: true,
    });
    expect(pi.userMessages).toEqual(["status?"]);
    // Agent finishes its turn with a final answer.
    await pi.finishTurn("all green");
    // Reply routed to channel-B (the originator), quote-replying to m42.
    expect(client.replies).toEqual([{ channelId: "channel-B", text: "all green", replyTo: "m42" }]);
  });

  it("routes to channel C when the inbound message came from channel C (the spec's mocked proof)", async () => {
    const { pi, client } = setup({ channelIds: ["channel-C", "channel-A"] });
    client.fire({ id: "mC", channelId: "channel-C", content: "<@1> ping", mentionsBot: true });
    await pi.finishTurn("pong");
    expect(client.replies).toEqual([{ channelId: "channel-C", text: "pong", replyTo: "mC" }]);
  });

  it("a direct message's answer does not quote the message (bob#622)", async () => {
    const { pi, client } = setup();
    client.fireDm({ id: "m7", channelId: "channel-A", content: "<@1> ping", mentionsBot: true });
    await pi.finishTurn("pong");
    expect(client.replies).toEqual([{ channelId: "channel-A", text: "pong", replyTo: undefined }]);
  });

  it("a server channel's answer still names the message (bob#622)", async () => {
    const { pi, client } = setup();
    client.fire({ id: "m7", channelId: "channel-A", content: "<@1> ping", mentionsBot: true });
    await pi.finishTurn("pong");
    expect(client.replies).toEqual([{ channelId: "channel-A", text: "pong", replyTo: "m7" }]);
  });

  it("discord_reply with replyTo in a direct message still quotes (bob#622)", async () => {
    const { pi, client } = setup();
    client.fireDm({ id: "m7", channelId: "channel-A", content: "<@1> hi", mentionsBot: true });
    await pi.call("discord_reply", { channelId: "channel-A", text: "hi", replyTo: "m7" });
    expect(client.replies).toEqual([{ channelId: "channel-A", text: "hi", replyTo: "m7" }]);
  });

  it("does NOT post when agent_end has no originating Discord message (heartbeat/cron turn)", async () => {
    const { pi, client } = setup();
    // No inbound message fired — a self-directed turn finishes.
    await pi.finishTurn("internal monologue");
    expect(client.replies).toHaveLength(0);
  });

  it("posts nothing for a tool-only turn (no assistant text) but still consumes pending", async () => {
    const { pi, client } = setup();
    client.fire({ id: "m1", channelId: "channel-A", content: "<@1> react", mentionsBot: true });
    await pi.finishTurn(undefined); // empty assistant text
    expect(client.replies).toHaveLength(0);
    // pending was consumed: a later self-directed turn must not leak a reply.
    await pi.finishTurn("late text");
    expect(client.replies).toHaveLength(0);
  });

  it("truncates an over-long reply to Discord's limit", async () => {
    const { pi, client } = setup();
    client.fire({ id: "m1", channelId: "channel-A", content: "<@1> essay", mentionsBot: true });
    await pi.finishTurn("y".repeat(5000));
    expect(client.replies[0].channelId).toBe("channel-A");
    expect(client.replies[0].text.length).toBeLessThanOrEqual(1901);
    expect(client.replies[0].text.endsWith("…")).toBe(true);
  });

  it("a failed reply post is logged, not thrown (persistent session survives)", async () => {
    const { pi, client, logs } = setup();
    client.replyThrows = true;
    client.fire({ id: "m1", channelId: "channel-A", content: "<@1> hi", mentionsBot: true });
    await pi.finishTurn("hello");
    expect(logs.some((l) => /inbound turn\/reply failed for channel-A/.test(l))).toBe(true);
  });

  it("the reply path never includes the bot token (no token in this core)", async () => {
    const { pi, client, config } = setup();
    client.fire({ id: "m1", channelId: "channel-A", content: "<@1> hi", mentionsBot: true });
    await pi.finishTurn("hello");
    const haystack = JSON.stringify({ config, replies: client.replies });
    expect(haystack).not.toContain("tok_");
    expect(config.tokenFile).toBe("/secrets/bot.token");
  });
});

// A harness that wires the capability to the REAL turn admission (bob's FIFO),
// so an inbound message admitted while another turn is running actually QUEUES.
// Only the pi surface, the Discord transport and the session's prompt body are
// fakes — the serialization and the origin binding are production code. The
// fake session records that each prompt STARTED and with which origin, runs an
// optional per-turn body (where the test drives tool calls, exactly as the
// agent would mid-turn), blocks until the test (or a stopping abort) releases
// it, then emits agent_end so the admission captures the turn's messages.
//
// `abort` picks the session's abort(): "stops" (the default) works like pi's —
// it waits on `holdAbort`'s gate, then ends the prompt that was running when it
// was called, once that prompt's body has returned; "rejects" rejects and stops
// nothing; "missing" leaves abort() off the session.
function setupRealAdmission(
  opts: {
    toolLoopLimit?: number;
    loopAbortGraceMs?: number;
    abort?: "stops" | "rejects" | "missing";
    /** The final text of every turn, instead of its own. */
    answer?: string;
    /** The turn with this text ends in a context overflow. */
    overflow?: string;
  } = {},
) {
  const { abort: abortMode = "stops", answer, overflow, ...admissionOpts } = opts;
  const pi = new FakePi();
  const client = new FakeDiscordClient();
  const logs: string[] = [];
  const admission = createTurnAdmission({ ...admissionOpts, log: (m) => logs.push(m) });
  const started: string[] = [];
  const originAtStart: TurnOrigin[] = [];
  const releases = new Map<string, () => void>();
  // A prompt released (by the test or by a stopping abort) before it parks
  // does not park at all.
  const released = new Set<string>();
  const releasePrompt = (text: string): void => {
    released.add(text);
    releases.get(text)?.();
  };
  let onTurn: ((text: string) => void | Promise<void>) | undefined;
  let listener: ((event: { type: string; messages?: unknown[] }) => void) | undefined;
  let abortGate: Promise<void> | undefined;
  let aborts = 0;
  const session = {
    subscribe(l: (event: { type: string; messages?: unknown[] }) => void) {
      listener = l;
      return () => {};
    },
    async waitForIdle(): Promise<void> {},
    ...(abortMode === "missing"
      ? {}
      : {
          // The session's abort. `holdAbort` parks it so a test can observe
          // the interval between the loop break and the abort settling.
          async abort(): Promise<void> {
            aborts += 1;
            if (abortMode === "rejects") throw new Error("abort failed");
            const text = started[started.length - 1];
            if (abortGate) await abortGate;
            if (text !== undefined) releasePrompt(text);
          },
        }),
    async prompt(text: string): Promise<void> {
      started.push(text);
      originAtStart.push(admission.readOrigin());
      await onTurn?.(text);
      if (!released.has(text)) {
        await new Promise<void>((resolve) => releases.set(text, resolve));
      }
      listener?.({
        type: "agent_end",
        messages: [
          text === overflow
            ? {
                role: "assistant",
                content: [],
                stopReason: "error",
                bobProviderRefusal: { class: "other", provider: "p", model: "m", overflow: true },
              }
            : { role: "assistant", content: [{ type: "text", text: answer ?? `${text}::answer` }] },
        ],
      });
    },
    dispose(): void {},
  };
  admission.bind(session as never);
  wireDiscordCapability({
    pi,
    client,
    config: {
      tokenFile: "/secrets/bot.token",
      channelIds: ["111", "222"],
      dispatchAll: false,
    },
    admitTurn: admission.admitTurn,
    readOrigin: admission.readOrigin,
    activeAdmission: admission.activeAdmission,
    markReplied: admission.markReplied,
    hasReplied: admission.hasReplied,
    log: (m) => logs.push(m),
  });
  return {
    pi,
    client,
    logs,
    started,
    originAtStart,
    // The real admission's reader. It is bound to the prompt's async context,
    // so it names a turn only when called from inside that turn's body.
    readOrigin: admission.readOrigin,
    aborts: () => aborts,
    // Park the session's abort() until the given promise settles.
    holdAbort(promise: Promise<void>) {
      abortGate = promise;
    },
    // The session's own tool_execution_start, exactly as pi emits it.
    emitToolStart(toolName: string, args: unknown) {
      listener?.({ type: "tool_execution_start", toolName, args } as never);
    },
    setOnTurn(fn: (text: string) => void | Promise<void>) {
      onTurn = fn;
    },
    release(text: string) {
      releasePrompt(text);
    },
    // Emit an agent_end through the session's subscription, exactly as pi would
    // at an agent-loop boundary (a retry / continuation fires one mid-prompt).
    emitAgentEnd(messages?: unknown[]) {
      listener?.({
        type: "agent_end",
        messages: messages ?? [{ role: "assistant", content: [{ type: "text", text: "mid" }] }],
      });
    },
    // Let the FIFO's microtask chain settle.
    flush: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
  };
}

// A latch the test controls: the promise settles only when the test says so.
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// Run one outbound tool and record how it ended: "ok", or the refusal message.
async function attempt(pi: FakePi, name: string, params: Record<string, unknown>): Promise<string> {
  try {
    await pi.call(name, params);
    return "ok";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

describe("wireDiscordCapability — a real queued turn keeps its own origin (issue #227)", () => {
  it("holds A mid-turn while B is admitted, then checks A's origin and tool binding before A ends", async () => {
    const h = setupRealAdmission();
    // A's prompt parks on this latch BEFORE any tool call, so B is admitted
    // while A is still active and has not yet touched Discord.
    const resumeA = deferred();
    // What A observed once resumed. The origin read and the tool calls happen
    // INSIDE A's prompt body, because the real admission binds the origin to
    // the prompt's async context (the test body itself always reads run).
    const aReport = deferred<{
      origin: TurnOrigin;
      crossChannel: Array<{ tool: string; outcome: string }>;
      ownChannel: string;
    }>();
    h.setOnTurn(async (text) => {
      if (text !== "A?") return;
      await resumeA.promise;
      const origin = h.readOrigin();
      const crossChannel: Array<{ tool: string; outcome: string }> = [];
      for (const [tool, params] of [
        ["discord_reply", { channelId: "222", text: "sneak" }],
        ["discord_react", { channelId: "222", messageId: "mB", emoji: "✅" }],
        ["discord_fetch", { channelId: "222" }],
      ] as const) {
        crossChannel.push({ tool, outcome: await attempt(h.pi, tool, params) });
      }
      // Its OWN channel is allowed.
      const ownChannel = await attempt(h.pi, "discord_reply", {
        channelId: "111",
        text: "ok on A",
      });
      aReport.resolve({ origin, crossChannel, ownChannel });
    });

    // 1. A arrives; its turn starts with channel 111's origin and parks on the
    //    latch before any tool call.
    h.client.fire({
      id: "mA",
      channelId: "111",
      content: "<@1> A?",
      mentionsBot: true,
      guildId: "2".repeat(20),
    });
    await h.flush();
    expect(h.started).toEqual(["A?"]);
    expect(h.originAtStart).toEqual([
      { kind: "discord", channelId: "111", guildId: "2".repeat(20) },
    ]);

    // 2. B arrives on the other channel WHILE A is active: it QUEUES — its
    //    prompt has NOT started.
    h.client.fire({
      id: "mB",
      channelId: "222",
      content: "<@1> B?",
      mentionsBot: true,
      guildId: "2".repeat(20),
    });
    await h.flush();
    expect(h.started, "B is queued while A runs; it must not start").toEqual(["A?"]);

    // 3. Resume A, with B already admitted. A's origin is still channel 111,
    //    and every outbound tool aimed at B's channel is refused.
    resumeA.resolve();
    const report = await aReport.promise;
    expect(report.origin).toEqual({ kind: "discord", channelId: "111", guildId: "2".repeat(20) });
    const refusal = expect.stringMatching(/bound to channel 111.*refusing to use channel 222/);
    expect(report.crossChannel).toEqual([
      { tool: "discord_reply", outcome: refusal },
      { tool: "discord_react", outcome: refusal },
      { tool: "discord_fetch", outcome: refusal },
    ]);
    expect(report.ownChannel).toBe("ok");
    // Nothing reached B's channel, and B still has not started.
    expect(h.client.replies).toEqual([{ channelId: "111", text: "ok on A", replyTo: undefined }]);
    expect(h.client.reactions).toEqual([]);
    await h.flush();
    expect(h.started, "B stays queued until A ends").toEqual(["A?"]);

    // 4. Only now finish A. B then starts with channel 222's origin.
    h.release("A?");
    await h.flush();
    expect(h.started).toEqual(["A?", "B?"]);
    expect(h.originAtStart[1]).toEqual({
      kind: "discord",
      channelId: "222",
      guildId: "2".repeat(20),
    });

    // Release B: it finishes. Each reply is a regression pin — routing to each
    // message's own channel/message was ALREADY correct on main (each message's
    // callback captures its own destination); this PR does not change routing.
    // A posted through discord_reply to its own channel, so its final text is
    // not posted again; B did not use the tool, so B's final text is posted.
    h.release("B?");
    await h.flush();
    expect(h.client.replies).toEqual([
      { channelId: "111", text: "ok on A", replyTo: undefined },
      { channelId: "222", text: "B?::answer", replyTo: "mB" },
    ]);
  });

  it("keeps the binding across a mid-loop agent_end (the origin spans the whole admitted prompt)", async () => {
    const h = setupRealAdmission();
    const report = deferred<Array<{ tool: string; outcome: string }>>();
    h.setOnTurn(async (text) => {
      if (text !== "A?") return;
      // A retry/continuation fires an agent_end INSIDE the prompt. The turn must
      // stay bound to channel 111 after it — a per-call readOrigin() that the
      // agent_end cleared would revert the tools to allowlist reach mid-turn.
      h.emitAgentEnd();
      const after: Array<{ tool: string; outcome: string }> = [];
      for (const [tool, params] of [
        ["discord_reply", { channelId: "222", text: "sneak" }],
        ["discord_react", { channelId: "222", messageId: "mB", emoji: "✅" }],
        ["discord_fetch", { channelId: "222" }],
      ] as const) {
        after.push({ tool, outcome: await attempt(h.pi, tool, params) });
      }
      report.resolve(after);
    });
    h.client.fire({
      id: "mA",
      channelId: "111",
      content: "<@1> A?",
      mentionsBot: true,
      guildId: "2".repeat(20),
    });
    await h.flush();
    const after = await report.promise;
    const refusal = expect.stringMatching(/bound to channel 111.*refusing to use channel 222/);
    expect(after).toEqual([
      { tool: "discord_reply", outcome: refusal },
      { tool: "discord_react", outcome: refusal },
      { tool: "discord_fetch", outcome: refusal },
    ]);
    h.release("A?");
    await h.flush();
  });
});

// bob#143 item 3: a loop break fails THIS admission, but pi's prompt may still
// be running — its parallel tool path can execute a call prepared before the
// abort, and the session's abort() may be missing or fail. The turn's origin
// binding must last until the prompt settles, or the in-flight tool reads `run`
// (which the outbound check exempts) and reaches a channel the turn is not
// bound to.
describe("wireDiscordCapability — a loop break keeps the turn's origin binding (bob#143)", () => {
  it("an in-flight tool after the loop break sees the turn's origin while the abort is pending", async () => {
    const h = setupRealAdmission({ toolLoopLimit: 2 });
    const abortGate = deferred();
    h.holdAbort(abortGate.promise);
    const report = deferred<{ origin: TurnOrigin; crossChannel: string; ownChannel: string }>();
    h.setOnTurn(async (text) => {
      if (text !== "A?") return;
      // Two identical calls in a row: the second one fires the loop breaker.
      h.emitToolStart("edit", { path: "f.ts" });
      h.emitToolStart("edit", { path: "f.ts" });
      // The break has fired and the session has been asked to stop, but the
      // prompt has NOT settled: a tool call pi prepared before the abort runs.
      await new Promise<void>((r) => setTimeout(r, 5));
      report.resolve({
        origin: h.readOrigin(),
        crossChannel: await attempt(h.pi, "discord_reply", { channelId: "222", text: "sneak" }),
        ownChannel: await attempt(h.pi, "discord_reply", { channelId: "111", text: "ok on A" }),
      });
    });
    h.client.fire({
      id: "mA",
      channelId: "111",
      content: "<@1> A?",
      mentionsBot: true,
      guildId: "2".repeat(20),
    });
    await h.flush();
    const r = await report.promise;
    // The origin is still this turn's, so the turn-channel binding still holds:
    // the other channel is refused and nothing reached it.
    expect(r.origin).toEqual({ kind: "discord", channelId: "111", guildId: "2".repeat(20) });
    expect(r.crossChannel).toMatch(/bound to channel 111.*refusing to use channel 222/);
    expect(r.ownChannel).toBe("ok");
    expect(h.client.replies).toEqual([{ channelId: "111", text: "ok on A", replyTo: undefined }]);
    expect(h.logs.some((m) => m.includes("LOOP BREAKER") && m.includes("edit"))).toBe(true);
    // Let the abort finish: it ends the prompt, the admission's rejection
    // follows, and the inbound path reports the failed turn.
    abortGate.resolve();
    await h.flush();
    expect(h.aborts()).toBe(1);
    expect(
      h.logs.some((m) => m.includes("inbound turn/reply failed") && m.includes("repeated 2 times")),
    ).toBe(true);
  }, 15_000);

  it("if the prompt does not settle in the bound, the binding is kept and the runtime reports it", async () => {
    const h = setupRealAdmission({ toolLoopLimit: 2, loopAbortGraceMs: 20 });
    h.holdAbort(new Promise<void>(() => {})); // the abort never settles
    const report = deferred<{ origin: TurnOrigin; crossChannel: string }>();
    h.setOnTurn(async (text) => {
      if (text !== "A?") return;
      h.emitToolStart("edit", { path: "f.ts" });
      h.emitToolStart("edit", { path: "f.ts" });
      // Wait PAST the bound, so the admission has given up waiting.
      await new Promise<void>((r) => setTimeout(r, 60));
      report.resolve({
        origin: h.readOrigin(),
        crossChannel: await attempt(h.pi, "discord_reply", { channelId: "222", text: "sneak" }),
      });
    });
    h.client.fire({
      id: "mA",
      channelId: "111",
      content: "<@1> A?",
      mentionsBot: true,
      guildId: "2".repeat(20),
    });
    await h.flush();
    const r = await report.promise;
    expect(r.origin).toEqual({ kind: "discord", channelId: "111", guildId: "2".repeat(20) });
    expect(r.crossChannel).toMatch(/bound to channel 111.*refusing to use channel 222/);
    expect(h.logs.some((m) => m.includes("did not settle within 20ms"))).toBe(true);
    // Let the fake prompt finish so the harness leaves nothing parked.
    h.release("A?");
    await h.flush();
  }, 15_000);

  it("an abort that rejects: a delayed tool keeps the turn's origin, even after a queued turn starts, until the prompt settles", async () => {
    const h = setupRealAdmission({ toolLoopLimit: 2, loopAbortGraceMs: 200, abort: "rejects" });
    const bStarted = deferred();
    const settledA = deferred();
    let originAfterSettle: Promise<TurnOrigin> | undefined;
    const report = deferred<{ origin: TurnOrigin; crossChannel: string; ownChannel: string }>();
    h.setOnTurn(async (text) => {
      if (text === "B?") {
        bStarted.resolve();
        return;
      }
      if (text !== "A?") return;
      // Registered inside A's prompt, so it reads A's origin when it runs.
      originAfterSettle = settledA.promise.then(() => h.readOrigin());
      h.emitToolStart("edit", { path: "f.ts" });
      h.emitToolStart("edit", { path: "f.ts" });
      // The abort rejected, so nothing stops A's prompt. The admission gives up
      // after its 200ms bound and the queued turn B starts while A still runs.
      await bStarted.promise;
      report.resolve({
        origin: h.readOrigin(),
        crossChannel: await attempt(h.pi, "discord_reply", { channelId: "222", text: "sneak" }),
        ownChannel: await attempt(h.pi, "discord_reply", { channelId: "111", text: "ok on A" }),
      });
    });
    h.client.fire({
      id: "mA",
      channelId: "111",
      content: "<@1> A?",
      mentionsBot: true,
      guildId: "2".repeat(20),
    });
    h.client.fire({
      id: "mB",
      channelId: "222",
      content: "<@1> B?",
      mentionsBot: true,
      guildId: "2".repeat(20),
    });
    await h.flush();
    const startedWhileAdmitted = [...h.started];
    const r = await report.promise;
    // A's delayed tool still has A's origin, after B started with its own.
    expect(r.origin).toEqual({ kind: "discord", channelId: "111", guildId: "2".repeat(20) });
    expect(r.crossChannel).toMatch(/bound to channel 111.*refusing to use channel 222/);
    expect(r.ownChannel).toBe("ok");
    expect(startedWhileAdmitted, "B is queued while A's admission runs").toEqual(["A?"]);
    expect(h.started).toEqual(["A?", "B?"]);
    expect(h.originAtStart[1]).toEqual({
      kind: "discord",
      channelId: "222",
      guildId: "2".repeat(20),
    });
    expect(h.client.replies).toEqual([{ channelId: "111", text: "ok on A", replyTo: undefined }]);
    expect(h.aborts()).toBe(1);
    expect(
      h.logs.some((m) => m.includes("could not signal the session to stop (abort failed)")),
    ).toBe(true);
    expect(h.logs.some((m) => m.includes("did not settle within 200ms"))).toBe(true);
    expect(
      h.logs.some((m) => m.includes("inbound turn/reply failed") && m.includes("repeated 2 times")),
    ).toBe(true);
    // A's prompt settles: only now is its binding released.
    h.release("A?");
    await h.flush();
    settledA.resolve();
    expect(await originAfterSettle).toEqual({ kind: "run" });
    // B finishes on its own channel.
    h.release("B?");
    await h.flush();
    expect(h.client.replies).toEqual([
      { channelId: "111", text: "ok on A", replyTo: undefined },
      { channelId: "222", text: "B?::answer", replyTo: "mB" },
    ]);
  }, 15_000);

  it("a session with no abort(): a delayed tool keeps the turn's origin until the prompt settles", async () => {
    const h = setupRealAdmission({ toolLoopLimit: 2, abort: "missing" });
    const settledA = deferred();
    let originAfterSettle: Promise<TurnOrigin> | undefined;
    const report = deferred<{ origin: TurnOrigin; crossChannel: string; ownChannel: string }>();
    h.setOnTurn(async (text) => {
      if (text !== "A?") return;
      originAfterSettle = settledA.promise.then(() => h.readOrigin());
      h.emitToolStart("edit", { path: "f.ts" });
      h.emitToolStart("edit", { path: "f.ts" });
      // Nothing can stop the prompt; a tool call runs after the break.
      await new Promise<void>((r) => setTimeout(r, 5));
      report.resolve({
        origin: h.readOrigin(),
        crossChannel: await attempt(h.pi, "discord_reply", { channelId: "222", text: "sneak" }),
        ownChannel: await attempt(h.pi, "discord_reply", { channelId: "111", text: "ok on A" }),
      });
    });
    h.client.fire({
      id: "mA",
      channelId: "111",
      content: "<@1> A?",
      mentionsBot: true,
      guildId: "2".repeat(20),
    });
    await h.flush();
    const r = await report.promise;
    expect(r.origin).toEqual({ kind: "discord", channelId: "111", guildId: "2".repeat(20) });
    expect(r.crossChannel).toMatch(/bound to channel 111.*refusing to use channel 222/);
    expect(r.ownChannel).toBe("ok");
    expect(h.client.replies).toEqual([{ channelId: "111", text: "ok on A", replyTo: undefined }]);
    expect(
      h.logs.some((m) =>
        m.includes("could not signal the session to stop (the session has no abort())"),
      ),
    ).toBe(true);
    // The prompt settles: the binding is released and the turn is reported failed.
    h.release("A?");
    await h.flush();
    settledA.resolve();
    expect(await originAfterSettle).toEqual({ kind: "run" });
    expect(
      h.logs.some((m) => m.includes("inbound turn/reply failed") && m.includes("repeated 2 times")),
    ).toBe(true);
    expect(h.logs.some((m) => m.includes("did not settle"))).toBe(false);
  }, 15_000);
});

describe("wireDiscordCapability — a turn's tools are bound to its channel (issue #227)", () => {
  it("discord_reply to ANOTHER allow-listed channel during a turn is refused", async () => {
    const { pi, client } = setup();
    client.fire({ id: "mA", channelId: "channel-A", content: "<@1> x", mentionsBot: true });
    // Mid-turn on channel A, the agent tries to post to channel-B (allow-listed).
    await expect(
      pi.call("discord_reply", { channelId: "channel-B", text: "sneak" }),
    ).rejects.toThrow(/bound to channel channel-A.*refusing to use channel channel-B/);
    expect(client.replies).toHaveLength(0);
  });

  it("discord_reply to the turn's OWN channel is allowed", async () => {
    const { pi, client } = setup();
    client.fire({ id: "mA", channelId: "channel-A", content: "<@1> x", mentionsBot: true });
    await pi.call("discord_reply", { channelId: "channel-A", text: "ok" });
    expect(client.replies).toEqual([{ channelId: "channel-A", text: "ok", replyTo: undefined }]);
  });

  it("discord_react to ANOTHER allow-listed channel during a turn is refused", async () => {
    const { pi, client } = setup();
    client.fire({ id: "mA", channelId: "channel-A", content: "<@1> x", mentionsBot: true });
    await expect(
      pi.call("discord_react", { channelId: "channel-B", messageId: "mB", emoji: "✅" }),
    ).rejects.toThrow(/bound to channel channel-A.*refusing to use channel channel-B/);
    expect(client.reactions).toHaveLength(0);
  });

  it("discord_react to the turn's OWN channel is allowed", async () => {
    const { pi, client } = setup();
    client.fire({ id: "mA", channelId: "channel-A", content: "<@1> x", mentionsBot: true });
    await pi.call("discord_react", { channelId: "channel-A", messageId: "mA", emoji: "✅" });
    expect(client.reactions).toEqual([{ channelId: "channel-A", messageId: "mA", emoji: "✅" }]);
  });

  it("outside a turn, discord_react on any allow-listed channel is still allowed", async () => {
    const { pi, client } = setup();
    await pi.call("discord_react", { channelId: "channel-B", messageId: "m9", emoji: "👍" });
    expect(client.reactions).toEqual([{ channelId: "channel-B", messageId: "m9", emoji: "👍" }]);
  });

  it("discord_fetch during a turn cannot read another channel", async () => {
    const { pi, client } = setup();
    client.fire({ id: "mA", channelId: "channel-A", content: "<@1> x", mentionsBot: true });
    client.fetchReturns = [
      {
        id: "b1",
        channelId: "channel-B",
        authorId: "u",
        authorName: "bob",
        content: "secret of B",
        mentionsBot: false,
        mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
      },
    ];
    await expect(pi.call("discord_fetch", { channelId: "channel-B" })).rejects.toThrow(
      /bound to channel channel-A.*refusing to use channel channel-B/,
    );
    expect(client.replies).toHaveLength(0);
  });

  it("discord_fetch during a turn reads the turn's OWN channel", async () => {
    const { pi, client } = setup();
    client.fire({ id: "mA", channelId: "channel-A", content: "<@1> x", mentionsBot: true });
    client.fetchReturns = [
      {
        id: "a1",
        channelId: "channel-A",
        authorId: "u",
        authorName: "alice",
        content: "hi from A",
        mentionsBot: false,
        mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
      },
    ];
    const res = await pi.call("discord_fetch", { channelId: "channel-A", limit: 5 });
    expect(res.content[0].text).toContain('[a1] "alice": "hi from A"');
  });

  it("outside a turn, any allow-listed channel is still allowed (today's behaviour)", async () => {
    const { pi, client } = setup();
    await pi.call("discord_reply", { channelId: "channel-B", text: "ambient" });
    expect(client.replies).toEqual([
      { channelId: "channel-B", text: "ambient", replyTo: undefined },
    ]);
  });

  it("an un-allow-listed channel is still refused first (trust boundary unchanged)", async () => {
    const { pi, client } = setup();
    client.fire({ id: "mA", channelId: "channel-A", content: "<@1> x", mentionsBot: true });
    await expect(pi.call("discord_reply", { channelId: "evil", text: "x" })).rejects.toThrow(
      /not in the configured allow-list/,
    );
    expect(client.replies).toHaveLength(0);
  });

  it("discord_reply's replyTo must belong to the turn's channel (refused otherwise)", async () => {
    const { pi, client } = setup();
    client.fire({ id: "mA", channelId: "channel-A", content: "<@1> x", mentionsBot: true });
    // A message that lives in ANOTHER channel cannot be quote-replied from this turn.
    client.messageChannels.set("mB", "channel-B");
    await expect(
      pi.call("discord_reply", { channelId: "channel-A", text: "x", replyTo: "mB" }),
    ).rejects.toThrow(
      /refusing message mB: it cannot be shown to belong to this turn's channel channel-A/,
    );
    expect(client.replies).toHaveLength(0);
    // A message in the turn's OWN channel is allowed.
    await pi.call("discord_reply", { channelId: "channel-A", text: "ok", replyTo: "mA" });
    expect(client.replies).toEqual([{ channelId: "channel-A", text: "ok", replyTo: "mA" }]);
  });

  it("discord_react's messageId must belong to the turn's channel (refused otherwise)", async () => {
    const { pi, client } = setup();
    client.fire({ id: "mA", channelId: "channel-A", content: "<@1> x", mentionsBot: true });
    client.messageChannels.set("mB", "channel-B");
    await expect(
      pi.call("discord_react", { channelId: "channel-A", messageId: "mB", emoji: "✅" }),
    ).rejects.toThrow(
      /refusing message mB: it cannot be shown to belong to this turn's channel channel-A/,
    );
    expect(client.reactions).toHaveLength(0);
  });

  it("a MAIL turn cannot use the discord tools (a non-chat origin is refused, not allowed)", async () => {
    const { pi, client } = setup();
    // A mail turn's origin is not a chat surface, so the turn guard refuses it
    // rather than defaulting to allow. (The mail-turn tool allowlist also
    // excludes these tools; this pins the guard independent of that.)
    pi.currentOrigin = { kind: "mail", from: "flint" };
    await expect(pi.call("discord_reply", { channelId: "channel-A", text: "x" })).rejects.toThrow(
      /from a mail turn: only a discord turn may act on a channel/,
    );
    await expect(pi.call("discord_fetch", { channelId: "channel-A" })).rejects.toThrow(
      /from a mail turn/,
    );
    expect(client.replies).toHaveLength(0);
  });
});

describe("wireDiscordCapability — the turn identity's DM projection (issue #227)", () => {
  it("a message with no guildId is a DM; with a guildId it is not", () => {
    const base = {
      id: "m1",
      channelId: "1",
      authorId: "u",
      authorName: "n",
      content: "x",
      mentionsBot: false,
      mentions: { botUserId: null, users: {}, roles: {}, channels: {} },
    };
    expect(createDiscordTurn(base).isDM).toBe(true);
    expect(createDiscordTurn({ ...base, guildId: "9" }).isDM).toBe(false);
  });
});

describe("wireDiscordCapability — typing indicator spans the turn", () => {
  it("starts typing on the originating channel the moment the message is dispatched", () => {
    const { client } = setup();
    client.fire({ id: "m1", channelId: "channel-B", content: "<@1> think", mentionsBot: true });
    // Immediately — not one interval later. The wait starts at dispatch.
    expect(client.typings).toEqual(["channel-B"]);
  });

  it("REPEATS while the turn is in flight (Discord expires the indicator after ~10s)", async () => {
    const { client } = setup({}, { typingIntervalMs: 10 });
    client.fire({ id: "m1", channelId: "channel-A", content: "<@1> slow one", mentionsBot: true });
    await sleep(60);
    // Immediate pulse + repeats. A single call would leave exactly 1.
    expect(client.typings.length).toBeGreaterThanOrEqual(3);
    expect(new Set(client.typings)).toEqual(new Set(["channel-A"]));
  });

  it("STOPS once the turn completes — no pulses after the reply lands", async () => {
    const { pi, client } = setup({}, { typingIntervalMs: 10 });
    client.fire({ id: "m1", channelId: "channel-A", content: "<@1> hi", mentionsBot: true });
    await sleep(35);
    await pi.finishTurn("done");
    const atCompletion = client.typings.length;
    await sleep(60); // several intervals' worth of quiet
    expect(client.typings.length).toBe(atCompletion);
    expect(client.replies).toHaveLength(1);
  });

  it("STOPS when the turn ends with a throw — the indicator can't outlive a failure", async () => {
    const { pi, client } = setup({}, { typingIntervalMs: 10 });
    client.replyThrows = true; // the reply post blows up inside agent_end
    client.fire({ id: "m1", channelId: "channel-A", content: "<@1> hi", mentionsBot: true });
    await sleep(35);
    await pi.finishTurn("this post will fail");
    const atCompletion = client.typings.length;
    await sleep(60);
    expect(client.typings.length).toBe(atCompletion);
    expect(client.replies).toHaveLength(0); // proof the throw path really ran
  });

  it("STOPS on a tool-only turn (no assistant text — the early return still clears it)", async () => {
    const { pi, client } = setup({}, { typingIntervalMs: 10 });
    client.fire({ id: "m1", channelId: "channel-A", content: "<@1> react", mentionsBot: true });
    await sleep(35);
    await pi.finishTurn(undefined);
    const atCompletion = client.typings.length;
    await sleep(60);
    expect(client.typings.length).toBe(atCompletion);
  });

  it("a FAILING typing request never breaks the reply path (cosmetic, swallowed)", async () => {
    const { pi, client, logs } = setup({}, { typingIntervalMs: 10 });
    client.typingThrows = true;
    expect(() => {
      client.fire({ id: "m1", channelId: "channel-A", content: "<@1> hi", mentionsBot: true });
    }).not.toThrow();
    await sleep(25);
    await pi.finishTurn("still replied");
    expect(client.replies).toEqual([
      { channelId: "channel-A", text: "still replied", replyTo: "m1" },
    ]);
    expect(logs.some((l) => /typing indicator failed for channel-A/.test(l))).toBe(true);
  });

  it("does NOT type for a message the allow-list or mention filter drops", () => {
    const { client } = setup();
    client.fire({ channelId: "not-listed", content: "<@1> hi", mentionsBot: true });
    client.fire({ channelId: "channel-A", content: "ambient chatter", mentionsBot: false });
    client.fire({ channelId: "channel-A", content: "<@1>", mentionsBot: true }); // empty after strip
    expect(client.typings).toHaveLength(0);
  });

  it("each inbound admission owns its reply and heartbeat", async () => {
    const { pi, client } = setup({}, { typingIntervalMs: 10 });
    client.fire({ id: "m1", channelId: "channel-A", content: "first", mentionsBot: true });
    client.fire({ id: "m2", channelId: "channel-B", content: "second", mentionsBot: true });
    await pi.finishTurn("first reply");
    const afterFirst = client.typings.length;
    await sleep(35);
    expect(client.typings.slice(afterFirst).every((c) => c === "channel-B")).toBe(true);
    await pi.finishTurn("second reply");
    expect(client.replies).toEqual([
      { channelId: "channel-A", text: "first reply", replyTo: "m1" },
      { channelId: "channel-B", text: "second reply", replyTo: "m2" },
    ]);
    const afterBoth = client.typings.length;
    await sleep(30);
    expect(client.typings.length).toBe(afterBoth);
  });

  it("stop() (shutdown/disconnect) clears a heartbeat that is still running", async () => {
    const { client, wired } = setup({}, { typingIntervalMs: 10 });
    client.fire({ id: "m1", channelId: "channel-A", content: "<@1> hi", mentionsBot: true });
    await sleep(25);
    await wired.stop(); // no agent_end — shutdown mid-turn
    const atShutdown = client.typings.length;
    await sleep(60);
    expect(client.typings.length).toBe(atShutdown);
    expect(client.disconnectCalled).toBe(true);
  });

  it("does not type for a self-directed turn (cron/heartbeat prompt, no inbound message)", async () => {
    const { pi, client } = setup({}, { typingIntervalMs: 10 });
    await pi.finishTurn("internal monologue");
    await sleep(30);
    expect(client.typings).toHaveLength(0);
  });
});

describe("wireDiscordCapability — 429 surfacing + lifecycle", () => {
  it("logs a provider 429 with retry-after via after_provider_response", () => {
    const { pi, logs } = setup();
    pi.rateHandler?.({ status: 429, headers: { "retry-after": "7" } });
    expect(logs.some((l) => /429/.test(l) && /7/.test(l))).toBe(true);
  });

  it("does not log on a 200", () => {
    const { pi, logs } = setup();
    pi.rateHandler?.({ status: 200, headers: {} });
    expect(logs).toHaveLength(0);
  });

  it("start() connects + stop() disconnects the gateway", async () => {
    const { client, wired } = setup();
    await wired.start();
    expect(client.connectCalled).toBe(true);
    await wired.stop();
    expect(client.disconnectCalled).toBe(true);
  });

  it("start() rejects when the gateway connect hangs (timeout)", async () => {
    const pi = new FakePi();
    const client = new FakeDiscordClient();
    client.connectHangs = true;
    const config: DiscordCapabilityConfig = {
      tokenFile: "/s",
      channelIds: ["c"],
      dispatchAll: false,
    };
    const wired = wireDiscordCapability({
      pi,
      admitTurn: pi.admitTurn,
      client,
      config,
      log: () => {},
      connectTimeoutMs: 20,
    });
    await expect(wired.start()).rejects.toThrow(/timed out/);
  });

  it("start() resolves normally when connect is fast (timeout not hit)", async () => {
    const pi = new FakePi();
    const client = new FakeDiscordClient();
    const config: DiscordCapabilityConfig = {
      tokenFile: "/s",
      channelIds: ["c"],
      dispatchAll: false,
    };
    const wired = wireDiscordCapability({
      pi,
      admitTurn: pi.admitTurn,
      client,
      config,
      log: () => {},
      connectTimeoutMs: 5000,
    });
    await wired.start();
    expect(client.connectCalled).toBe(true);
  });
});

describe("wireDiscordCapability — secret hygiene", () => {
  it("never surfaces the token (config carries only a file path)", async () => {
    // The whole config + every tool result + every log line is scanned for a
    // canary. The token never enters this core (it lives in the client), so it
    // cannot leak through tools/logs/transcript.
    const { pi, client, logs, config } = setup();
    const canary = "tok_LEAK_CANARY_999";
    // Drive every surface.
    client.fire({ channelId: "channel-A", content: "<@1> hi", mentionsBot: true });
    const r1 = await pi.call("discord_reply", { channelId: "channel-A", text: "ok" });
    pi.rateHandler?.({ status: 429, headers: { "retry-after": "1" } });
    const haystack = JSON.stringify({
      config,
      tools: [...pi.tools.keys()],
      userMessages: pi.userMessages,
      replies: client.replies,
      logs,
      r1,
    });
    expect(haystack).not.toContain(canary);
    // tokenFile is a PATH, not the token.
    expect(config.tokenFile).toBe("/secrets/bot.token");
  });
});

describe("wireDiscordCapability — a failed admitted turn", () => {
  it("signals the failure and says so once when an admitted turn is exhausted (reasoning-only)", async () => {
    const pi = new FakePi();
    const client = new FakeDiscordClient();
    const logs: string[] = [];
    wireDiscordCapability({
      pi,
      admitTurn: async () => {
        throw new ReasoningOnlyExhaustedError(3);
      },
      readOrigin: pi.readOrigin,
      client,
      config: { tokenFile: "/secrets/bot.token", channelIds: ["channel-A"], dispatchAll: false },
      log: (m) => logs.push(m),
    });
    client.fire({ channelId: "channel-A", content: "<@1> hi", mentionsBot: true });
    await sleep(10);
    expect(
      logs.some((l) => l.includes("inbound turn/reply failed") && l.includes("reasoning only")),
    ).toBe(true);
    expect(client.replies.map((reply) => reply.text)).toEqual([
      "I can't answer right now: the request to my model provider failed.",
    ]);
  }, 10_000);

  it("a turn that ends without a text gets a reply, unless it added a reaction (bob#480)", async () => {
    const h = setupRealAdmission({ answer: "", overflow: "too long" });
    const limit = new ProviderRefusedError({ class: "limit", provider: "p", model: "m" });
    h.setOnTurn(async (text) => {
      const react = text !== "fetch";
      const params = react ? { messageId: "m1", emoji: "ok" } : {};
      await h.pi.call(react ? "discord_react" : "discord_fetch", { channelId: "111", ...params });
      if (text === "refused") throw limit;
    });
    const told = async (text: string) => {
      h.client.fire({ id: "m1", channelId: "111", content: `<@1> ${text}`, mentionsBot: true });
      await h.flush();
      h.release(text);
      await h.flush();
      await h.flush();
      return h.client.replies.splice(0).map((reply) => reply.text);
    };
    expect(await told("react")).toEqual([]);
    expect(h.client.reactions).toHaveLength(1);
    expect(await told("fetch")).toEqual([
      "I can't answer right now: the request to my model provider failed.",
    ]);
    // A provider's refusal is said also after a reaction.
    expect(await told("refused")).toEqual([
      "I can't answer right now: my model provider's usage limit is reached.",
    ]);
    // So is a conversation that is too long for the model.
    expect(await told("too long")).toEqual([
      "I can't answer right now: the request to my model provider failed.",
    ]);
    expect(h.logs.filter((line) => line.includes("context overflow"))).toHaveLength(1);
  }, 10_000);
});

describe("wireDiscordCapability — a turn that already posted with discord_reply (bob#527)", () => {
  it("a mention turn that calls discord_reply once makes one channel post", async () => {
    const h = setupRealAdmission();
    h.setOnTurn(async (text) => {
      if (text !== "hi") return;
      await h.pi.call("discord_reply", { channelId: "111", text: "tool reply" });
    });
    h.client.fire({ id: "m1", channelId: "111", content: "<@1> hi", mentionsBot: true });
    await h.flush();
    expect(h.client.replies).toEqual([
      { channelId: "111", text: "tool reply", replyTo: undefined },
    ]);
    h.release("hi");
    await h.flush();
    await h.flush();
    // The final text is not posted a second time.
    expect(h.client.replies).toEqual([
      { channelId: "111", text: "tool reply", replyTo: undefined },
    ]);
    expect(
      h.logs.some(
        (l) =>
          l.includes("channel 111") && l.includes("already posted") && l.includes("(length 10)"),
      ),
    ).toBe(true);
  }, 10_000);

  it("a mention turn that returns final text without the tool posts it once", async () => {
    const h = setupRealAdmission();
    h.client.fire({ id: "m1", channelId: "111", content: "<@1> hi", mentionsBot: true });
    await h.flush();
    h.release("hi");
    await h.flush();
    expect(h.client.replies).toEqual([{ channelId: "111", text: "hi::answer", replyTo: "m1" }]);
  }, 10_000);

  it("a discord_reply to the turn's channel with a different replyTo counts as the turn's post", async () => {
    const h = setupRealAdmission();
    // Seed a prior message in channel 111 so the quote target resolves there.
    h.client.fire({
      id: "1000000000000000001",
      channelId: "111",
      content: "earlier",
      mentionsBot: false,
    });
    h.setOnTurn(async (text) => {
      if (text !== "hi") return;
      await h.pi.call("discord_reply", {
        channelId: "111",
        text: "quoted",
        replyTo: "1000000000000000001",
      });
    });
    h.client.fire({ id: "m1", channelId: "111", content: "<@1> hi", mentionsBot: true });
    await h.flush();
    h.release("hi");
    await h.flush();
    await h.flush();
    expect(h.client.replies).toEqual([
      { channelId: "111", text: "quoted", replyTo: "1000000000000000001" },
    ]);
  }, 10_000);

  it("a second queued turn on the same channel that does not call the tool posts its final text", async () => {
    const h = setupRealAdmission();
    h.setOnTurn(async (text) => {
      if (text === "A") await h.pi.call("discord_reply", { channelId: "111", text: "tool A" });
    });
    h.client.fire({ id: "mA", channelId: "111", content: "<@1> A", mentionsBot: true });
    await h.flush();
    expect(h.started).toEqual(["A"]);
    h.client.fire({ id: "mB", channelId: "111", content: "<@1> B", mentionsBot: true });
    await h.flush();
    // B is queued behind A.
    expect(h.started).toEqual(["A"]);
    h.release("A");
    await h.flush();
    expect(h.started).toEqual(["A", "B"]);
    h.release("B");
    await h.flush();
    await h.flush();
    // A posted through the tool (its final text is skipped); B's final text posts.
    expect(h.client.replies).toEqual([
      { channelId: "111", text: "tool A", replyTo: undefined },
      { channelId: "111", text: "B::answer", replyTo: "mB" },
    ]);
  }, 10_000);

  it("a loop-broken turn's delayed discord_reply does not mark a later turn on the same channel", async () => {
    const h = setupRealAdmission({ toolLoopLimit: 2, loopAbortGraceMs: 200, abort: "rejects" });
    const bStarted = deferred();
    const lateReply = deferred<string>();
    h.setOnTurn(async (text) => {
      if (text === "B") {
        bStarted.resolve();
        return;
      }
      if (text !== "A") return;
      h.emitToolStart("edit", { path: "f.ts" });
      h.emitToolStart("edit", { path: "f.ts" });
      // The abort rejected, so A's prompt keeps running after its admission
      // gives up and the queued turn B starts on the same channel.
      await bStarted.promise;
      lateReply.resolve(await attempt(h.pi, "discord_reply", { channelId: "111", text: "late A" }));
    });
    h.client.fire({ id: "mA", channelId: "111", content: "<@1> A", mentionsBot: true });
    h.client.fire({ id: "mB", channelId: "111", content: "<@1> B", mentionsBot: true });
    await h.flush();
    expect(await lateReply.promise).toBe("ok");
    expect(h.started).toEqual(["A", "B"]);
    h.release("A");
    await h.flush();
    h.release("B");
    await h.flush();
    await h.flush();
    // B never called the tool, so its final text posts.
    expect(h.client.replies).toEqual([
      { channelId: "111", text: "late A", replyTo: undefined },
      { channelId: "111", text: "B::answer", replyTo: "mB" },
    ]);
  }, 15_000);

  it("a discord_reply whose post fails does not count as the turn's post", async () => {
    const h = setupRealAdmission();
    h.setOnTurn(async (text) => {
      if (text !== "hi") return;
      h.client.replyThrows = true;
      const outcome = await attempt(h.pi, "discord_reply", { channelId: "111", text: "lost" });
      h.client.replyThrows = false;
      expect(outcome).toMatch(/simulated discord REST failure/);
    });
    h.client.fire({ id: "m1", channelId: "111", content: "<@1> hi", mentionsBot: true });
    await h.flush();
    h.release("hi");
    await h.flush();
    await h.flush();
    expect(h.client.replies).toEqual([{ channelId: "111", text: "hi::answer", replyTo: "m1" }]);
  }, 10_000);

  it("a discord_reply from a run-origin context does not count for a discord turn", async () => {
    const h = setupRealAdmission();
    h.client.fire({ id: "mA", channelId: "111", content: "<@1> A", mentionsBot: true });
    await h.flush();
    expect(h.started).toEqual(["A"]);
    // Called outside the admitted prompt: the origin reads run, so this post
    // does not count as the discord turn having replied.
    expect(await attempt(h.pi, "discord_reply", { channelId: "111", text: "run post" })).toBe("ok");
    h.release("A");
    await h.flush();
    await h.flush();
    expect(h.client.replies).toEqual([
      { channelId: "111", text: "run post", replyTo: undefined },
      { channelId: "111", text: "A::answer", replyTo: "mA" },
    ]);
  }, 10_000);

  it("bob's admission copies the origin, so readOrigin() during a turn is not the passed object", async () => {
    const admission = createTurnAdmission({ log: () => {} });
    const passed: TurnOrigin = { kind: "discord", channelId: "111" };
    let listener: ((event: { type: string; messages?: unknown[] }) => void) | undefined;
    let readInside: TurnOrigin | undefined;
    const session = {
      subscribe(l: (event: { type: string; messages?: unknown[] }) => void) {
        listener = l;
        return () => {};
      },
      async waitForIdle(): Promise<void> {},
      async prompt(): Promise<void> {
        readInside = admission.readOrigin();
        listener?.({
          type: "agent_end",
          messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }],
        });
      },
      dispose(): void {},
    };
    admission.bind(session as unknown as Parameters<typeof admission.bind>[0]);
    await admission.admitTurn(passed, "hi");
    // Same approved fields, a different object: admission copies the origin,
    // so the per-turn record uses its own token rather than this identity.
    expect(readInside).toEqual({ kind: "discord", channelId: "111" });
    expect(readInside).not.toBe(passed);
  }, 10_000);
});

// bob#478: the DM a Google policy reserves. The inbound and tool cases inject an
// allow-list that overlaps it, so the allow-list cannot be what refuses.
describe("wireDiscordCapability — protected channels (bob#478)", () => {
  const DM = "222222222222222222";
  const GUILD = "333333333333333333";
  const config = { channelIds: [DM, GUILD], dispatchAll: true };
  const protectedChannels = new Set([DM]);

  it("pinned-overlap: a config that lists the protected channel refuses before a client exists; a guild channel starts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bob-discord-overlap-"));
    const tokenFile = join(dir, "bot.token");
    writeFileSync(tokenFile, "not-a-real-token\n");
    const saved = { config: process.env[CONFIG_ENV_VAR], persistent: process.env.BOB_PERSISTENT };
    const connect = spyOn(DiscordJsClient.prototype, "connect").mockResolvedValue(undefined);
    // The client's constructor sets the REST token.
    const setToken = spyOn(REST.prototype, "setToken");
    const load = (channelIds: string[]) => {
      process.env[CONFIG_ENV_VAR] = JSON.stringify({ tokenFile, channelIds });
      process.env.BOB_PERSISTENT = "1";
      const admission = createTurnAdmission({ log: () => {} });
      const privateDm = { channelId: DM, principalId: GUILD, isCurrent: () => true };
      const events = runtimeEventBus({ admission, protectedChannels: [DM], privateDm });
      return discordExtension(Object.assign(new FakePi(), { events }) as never);
    };
    try {
      for (const listed of [DM, `0${DM}`]) {
        await expect(load([GUILD, listed]), listed).rejects.toThrow(
          /^discord: protected DM cannot appear in channelIds; remove it from the discord block's channelIds\.$/,
        );
      }
      expect(setToken).toHaveBeenCalledTimes(0);
      expect(connect).toHaveBeenCalledTimes(0);
      await load([GUILD]);
      // The REST managers of the client, of the private DM's answers and of its form notice.
      expect(setToken).toHaveBeenCalledTimes(3);
      expect(connect).toHaveBeenCalledTimes(1);
      const options = { partials: [Partials.Channel] };
      expect(connect.mock.contexts[0] as object).toMatchObject({ client: { options } });
    } finally {
      setToken.mockRestore();
      connect.mockRestore();
      if (saved.config === undefined) delete process.env[CONFIG_ENV_VAR];
      else process.env[CONFIG_ENV_VAR] = saved.config;
      if (saved.persistent === undefined) delete process.env.BOB_PERSISTENT;
      else process.env.BOB_PERSISTENT = saved.persistent;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pinned-inbound: a protected message is dropped; a guild message reaches the ordinary prompt", async () => {
    const { pi, client, logs, wired } = setup(config, { protectedChannels });
    client.fire({ channelId: DM, content: "protected text", mentionsBot: true });
    await pi.finishTurn("an answer");
    expect(pi.userMessages).toEqual([]);
    expect(client.typings).toEqual([]);
    expect(client.replies).toEqual([]);
    expect(logs).toEqual([]);

    client.fire({ channelId: GUILD, content: "guild text" });
    expect(pi.userMessages).toEqual(["guild text"]);
    expect(client.typings).toEqual([GUILD]);
    await pi.finishTurn("an answer");
    expect(client.replies).toEqual([{ channelId: GUILD, text: "an answer", replyTo: "m1" }]);
    await wired.stop();
  });

  const MESSAGE = "444444444444444444";
  const origins: Array<[string, TurnOrigin | undefined]> = [
    ["run", { kind: "run" }],
    ["cron", { kind: "cron", job: "morning" }],
    ["a guild turn", { kind: "discord", channelId: GUILD }],
    ["absent admission", undefined],
  ];
  for (const [name, args] of [
    ["discord_reply", { text: "x", replyTo: MESSAGE }],
    ["discord_react", { messageId: MESSAGE, emoji: "✅" }],
    ["discord_fetch", {}],
  ] as const) {
    for (const [label, origin] of origins) {
      it(`pinned-tools: ${name} refuses the protected channel (${label}) before any lookup and serves an allowed one`, async () => {
        const seen: string[] = [];
        const readOrigin = (): TurnOrigin => {
          seen.push("origin");
          return origin as TurnOrigin;
        };
        const { pi, client } = setup(config, {
          protectedChannels,
          ...(origin === undefined
            ? { admitTurn: undefined, readOrigin: undefined }
            : { readOrigin }),
        });
        client.messageChannels.set(MESSAGE, GUILD);
        const fetchMessage = client.fetchMessage.bind(client);
        client.fetchMessage = (channelId, id) => {
          seen.push("message");
          return fetchMessage(channelId, id);
        };
        const fetched: string[] = [];
        client.fetchRecent = async (channelId) => {
          fetched.push(channelId);
          return [];
        };
        const served = () => [
          ...client.replies.map((r) => r.channelId),
          ...client.reactions.map((r) => r.channelId),
          ...fetched,
        ];
        const call = async (channelId: string) => {
          const params = { channelId, ...args };
          expect(Value.Check(pi.tools.get(name)?.parameters ?? {}, params)).toBe(true);
          return pi.call(name, params);
        };
        await expect(call(DM)).rejects.toThrow(
          /^discord: protected DM unavailable; use an allow-listed channel\.$/,
        );
        expect(seen).toEqual([]);
        expect(served()).toEqual([]);
        await call(GUILD);
        expect(served()).toEqual([GUILD]);
        expect(seen.includes("origin")).toBe(origin !== undefined);
        expect(seen.includes("message")).toBe(
          origin?.kind === "discord" && name !== "discord_fetch",
        );
      });
    }
  }
});
