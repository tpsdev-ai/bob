// The testable core of the discord capability, decoupled from both discord.js
// and pi's real ExtensionAPI so it can be unit-tested with fakes (no live
// gateway, no real token, no LLM). `index.ts` is the thin pi-extension factory
// that constructs the real DiscordJsClient + adapts pi and calls this.
//
// What this wires:
//   1. Three outbound tools (discord_reply / discord_react / discord_fetch)
//      via pi.registerTool, each enforcing the channel allow-list and routing
//      through the injected DiscordClient (discord.js → correct UA + 429
//      retry-after).
//   2. An after_provider_response hook that surfaces 429s (per spec §3/§7).
//   3. An inbound gateway listener: on a message that passes the channel
//      allow-list + (optionally) mention filter, render mentions as clean.ts
//      describes, mint an IMMUTABLE turn identity for that message and call
//      bob's admitTurn(origin, cleaned). Route its returned final text back to THAT
//      turn's own channel and message. A message that arrives while a turn is
//      running is queued as its own turn (bob's FIFO admission), never merged
//      into the running turn's destination.
//   4. During a turn the outbound tools are BOUND to that turn's channel: the
//      reply tool refuses any other channel (even an allow-listed one) and the
//      fetch tool reads only the turn's channel. Only the origins that are NOT a
//      chat surface (run, cron/heartbeat) are exempt; any other origin kind
//      (mail, or an unknown one) is refused. Outside an admitted turn (a
//      one-shot `bob run`, no admission) the channel allow-list is the only
//      boundary, after the protected channels (bob#478), which each tool refuses
//      first. Each admitted channel, thread and ordinary direct message has a
//      conversation of its own, and so has a scheduled job's run (#234); all of
//      them get these tools from the resident session (index.ts).
//   5. A typing-indicator heartbeat spanning that turn, so the channel shows
//      "<bot> is typing…" for as long as the agent is actually working (see
//      typing.ts for why it has to repeat).

import { type TSchema, Type } from "typebox";
import type { DiscordClient, DiscordMessage } from "../../shell/discord-types.js";
import { EmptyResponseExhaustedError } from "../../shell/empty-response-marker.js";
import { encodeJsonLineString } from "../../shell/json-line.js";
import type { ProviderNoticeService } from "../../shell/provider-episode.js";
import { ProviderRefusedError, providerRefusalReply } from "../../shell/provider-refusal.js";
import { ReasoningOnlyExhaustedError } from "../../shell/reasoning-retry.js";
import {
  type AdmissionToken,
  SessionNotBuiltError,
  type TurnAdmission,
} from "../../shell/turn-admission.js";
import { UnrecoveredEmptyResponseError } from "../../shell/unrecovered-empty-response.js";
import { cleanContent } from "./clean.js";
import type { DiscordCapabilityConfig } from "./config.js";
import { createTypingHeartbeat } from "./typing.js";

// Display-name controls and line separators render as spaces to keep fetched
// messages on one line.
function renderAuthorName(name: string): string {
  let out = "";
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    out +=
      code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029
        ? " "
        : ch;
  }
  return out.trim() || "unknown-user";
}

// A pi assistant message, narrowed to what reply-routing reads. The real
// AgentMessage union (pi-ai) is wider; we only need the assistant role + its
// text content blocks. Declared structurally so a test fake and pi's real
// AgentMessage both satisfy it.
export interface AssistantMessageLike {
  role: string;
  // AssistantMessage.content is (TextContent | ThinkingContent | ToolCall)[];
  // we read only the text blocks. `unknown[]` keeps the fake + real type
  // compatible without importing pi-ai here.
  content: unknown;
  stopReason?: string;
}

// bob#480: the turns in which the model gave no answer, and what the person is told.
const NO_ANSWER = new ProviderRefusedError({ class: "other", provider: "", model: "" });
const NO_ANSWER_ERRORS = [
  EmptyResponseExhaustedError,
  ReasoningOnlyExhaustedError,
  SessionNotBuiltError,
  UnrecoveredEmptyResponseError,
];
// bob#234: what the person is told when the session for the turn could not be built.
const NOT_STARTED = "I can't answer right now. Something went wrong on my side.";
// The turns that added a reaction. That is an answer, so they may end without a text.
const reacted = new WeakSet<AdmissionToken>();

// The minimal slice of pi's ExtensionAPI this core needs. Declared structurally
// so tests pass a tiny fake and the real ExtensionAPI satisfies it. Keeping it
// minimal also documents exactly which pi primitives the capability touches.
//
export interface PiLike {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: TSchema;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
    ) => Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown }>;
  }): void;
  on(
    event: "after_provider_response",
    handler: (event: { status: number; headers: Record<string, string> }) => void,
  ): void;
}

// Discord caps a single message at 2000 chars; we trim defensively below that.
const DISCORD_MAX_REPLY_CHARS = 1900;
// Cap on discord_fetch to keep a single read bounded.
const FETCH_MAX_LIMIT = 50;
const FETCH_DEFAULT_LIMIT = 20;
// Max time to wait for the gateway to connect before giving up. A hung connect
// (e.g. a rate-limited/blocked egress IP — the Cloudflare-1015 class that
// stalled Pulse on the old Portland VM) would otherwise never settle and freeze
// the persistent session at startup. index.ts's try/catch only catches
// rejections, not hangs — so we convert a hang into a rejection here.
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

// Race a promise against a timeout, rejecting with `message` on timeout. The
// caller (index.ts) catches the rejection + continues, so a stuck gateway no
// longer blocks startup — the outbound tools + session still come up.
export async function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  // If `p` settles (rejects) AFTER we've already timed out, nobody is awaiting
  // it — swallow that late rejection so it isn't an unhandled rejection.
  p.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Result of wiring — returned so the factory (and tests) can drive/inspect it.
export interface WiredCapability {
  // Connect the gateway + start listening. The factory awaits this.
  start(): Promise<void>;
  // Disconnect the gateway (for shutdown / tests).
  stop(): Promise<void>;
}

// A dispatched inbound message owns an IMMUTABLE turn identity: the reply
// destination (channel + message), the author and the surface kind. It is
// captured once, at dispatch, and the final reply is addressed to THIS identity
// — never to a shared "latest message" slot a later message could overwrite.
// `authorId` is #227 groundwork; nothing consumes it today. `guildId` is absent
// for a DM and goes into the turn's origin (bob#600); `isDM` is the explicit
// projection of that, and bob#622 uses it to leave the quote off a DM answer.
export interface DiscordTurn {
  readonly id: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly authorId: string; // #227 groundwork (unconsumed today)
  readonly guildId?: string;
  readonly isDM: boolean; // bob#622: a DM answer does not quote
}

// bob#622: a direct message's answer names no message to quote; a server
// channel's answer still quotes the turn's message.
function replyTarget(turn: DiscordTurn): { replyTo: string } | undefined {
  return turn.isDM ? undefined : { replyTo: turn.messageId };
}

// Build the immutable turn identity from the inbound message. `id` is a stable
// composite of the two ids that define the destination, so a turn is addressable
// and cannot collide with another turn on the same channel.
export function createDiscordTurn(msg: DiscordMessage): DiscordTurn {
  return {
    id: `${msg.channelId}:${msg.id}`,
    channelId: msg.channelId,
    messageId: msg.id,
    authorId: msg.authorId,
    ...(msg.guildId !== undefined ? { guildId: msg.guildId } : {}),
    isDM: msg.guildId === undefined,
  };
}

// bob#478: whether `channelId` is one of the protected channels. Leading zeros
// do not make an id another channel.
export function isProtectedChannel(
  protectedChannels: ReadonlySet<string>,
  channelId: string,
): boolean {
  const canonical = (id: string): string => id.replace(/^0+/, "");
  return [...protectedChannels].some((id) => canonical(id) === canonical(channelId));
}

export interface WireOptions {
  // bob#478: the channels the runtime protects (getProtectedChannels). No turn
  // or tool here serves one, even when `config.channelIds` lists it.
  protectedChannels?: ReadonlySet<string>;
  // Required for inbound service; a one-shot run only registers outbound tools.
  admitTurn?: TurnAdmission["admitTurn"];
  // The runtime's current-turn origin reader (bob's turn admission). While a
  // turn is admitted it names that turn for the WHOLE prompt — the admission
  // keeps it current from admission until the prompt settles (it is NOT cleared
  // at agent_end, which fires mid-prompt) — and the outbound tools use it to
  // bind to the turn's channel. Absent in a one-shot `bob run`, where the
  // channel allow-list is the only boundary, after the protected channels.
  readOrigin?: TurnAdmission["readOrigin"];
  // The caller's own admission token (see TurnAdmission.activeAdmission).
  activeAdmission?: TurnAdmission["activeAdmission"];
  // bob#579 slice 4: the admission's ONE "already replied" set, shared by the
  // resident and every fallback session.
  markReplied?: TurnAdmission["markReplied"];
  hasReplied?: TurnAdmission["hasReplied"];
  // bob#234: told of each successful discord_reply.
  jobPosted?: TurnAdmission["jobPosted"];
  isClosed?: TurnAdmission["isClosed"]; // bob#612
  // bob#579 slice 2: the runtime's provider-notice hand-over. When present,
  // this session becomes its one sender; a rebuilt session replaces it.
  notice?: ProviderNoticeService;
  pi: PiLike;
  client: DiscordClient;
  config: DiscordCapabilityConfig;
  // Logger seam — defaults to console. Tests inject a capture. NOTHING here
  // ever logs the token (it lives only inside the client).
  log?: (msg: string) => void;
  // Max ms to wait for the gateway connect before giving up (default 15s).
  // Tests inject a small value to exercise the hang path quickly.
  connectTimeoutMs?: number;
  // Re-fire cadence for the typing indicator (default 8s — just inside
  // Discord's ~10s expiry). Tests inject a few ms to exercise the heartbeat
  // without waiting.
  typingIntervalMs?: number;
  // Ceiling on a single typing heartbeat (default 5min) — the backstop for a
  // turn that never emits agent_end.
  typingMaxMs?: number;
}

function ok(
  text: string,
  details: unknown = {},
): { content: Array<{ type: "text"; text: string }>; details: unknown } {
  return { content: [{ type: "text", text }], details };
}

// Extract the final assistant text from the messages a prompt produced. We take
// the LAST assistant message's text blocks (the agent's concluding answer after
// any tool calls) — pi's AssistantMessage.content is an array of
// (text | thinking | toolCall) blocks; we keep only `text`, dropping thinking +
// tool calls. Returns "" when there's no assistant text (a tool-only turn).
function finalAssistantText(messages: AssistantMessageLike[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant") continue;
    return assistantContentToText(msg.content).trim();
  }
  return "";
}

function assistantContentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (typeof block === "string") {
      out += block;
      continue;
    }
    const b = block as { type?: string; text?: string };
    if (b && b.type === "text" && typeof b.text === "string") out += b.text;
  }
  return out;
}

// --- 429 surfacing (spec §3/§7) ---------------------------------------
// discord.js already honors retry-after on the REST path; this hook surfaces
// the model-provider's 429s (the after_provider_response event exposes HTTP
// status + headers) so a rate-limited agent turn is visible in logs.
export function logProviderRateLimits(
  pi: Pick<PiLike, "on">,
  log: (msg: string) => void = (m) => console.error(m),
): void {
  pi.on("after_provider_response", (event) => {
    if (event.status === 429) {
      const retryAfter = event.headers["retry-after"] ?? "?";
      log(`discord: provider returned 429 (retry-after: ${retryAfter}s)`);
    }
  });
}

export function wireDiscordCapability(opts: WireOptions): WiredCapability {
  const { pi, client, config } = opts;
  const log = opts.log ?? ((m: string) => console.error(m));
  const allowed = new Set(config.channelIds);

  // bob#579 slice 2: one sender slot. The runtime owns it; this session replaces
  // whatever was there, so a notice is never sent twice.
  const notice = opts.notice;
  notice?.setSender((text) => client.reply(notice.channelId, text));

  // bob#527: a mention turn that posted to its own channel through
  // discord_reply does not also post its final text. bob#579 slice 4: the
  // ADMISSION keeps the tokens of those turns, so a fallback session's
  // discord_reply and the resident inbound handler share one answer.
  const hasReplied = (token: AdmissionToken | undefined): boolean =>
    token !== undefined && opts.hasReplied?.(token) === true;

  const isProtected = (channelId: string): boolean =>
    isProtectedChannel(opts.protectedChannels ?? new Set(), channelId);
  // bob#478: each tool checks this first, whatever the turn's origin.
  const requireUnprotected = (channelId: string): void => {
    if (isProtected(channelId))
      throw new Error("discord: protected DM unavailable; use an allow-listed channel.");
  };

  const requireAllowed = (channelId: string): void => {
    if (!allowed.has(channelId)) {
      // Channel allow-list is the trust boundary. Refuse out-of-list channels
      // on the OUTBOUND side too (not just inbound) so the agent can't be
      // tricked into posting somewhere it shouldn't.
      throw new Error(
        `discord: channel ${channelId} is not in the configured allow-list; refusing.`,
      );
    }
  };

  // A turn is bound to ONE channel. While a discord turn is running, the
  // outbound tools may touch only that channel; a different one is refused, even
  // if it is on the allow-list (the allow-list is the trust boundary, the turn
  // binding is the routing boundary). Only the origins that are NOT a chat
  // surface — a bare `run`, and a `cron`/heartbeat turn — are EXEMPT: they have
  // no turn channel to bind to. Any OTHER origin kind (a `mail` turn, or an
  // unknown one) is refused, rather than defaulting to allow.
  const requireTurnChannel = (channelId: string): void => {
    const origin = opts.readOrigin?.();
    // No admission at all (a one-shot `bob run`): the allow-list is the boundary.
    if (origin === undefined) return;
    switch (origin.kind) {
      case "discord":
        if (origin.channelId !== channelId) {
          throw new Error(
            `discord: this turn is bound to channel ${origin.channelId}; refusing to use channel ${channelId}.`,
          );
        }
        return;
      // bob#478: the protected DM is served by no tool in this release.
      case "discord-dm":
        throw new Error(
          `discord: refusing to use channel ${channelId} from a discord-dm turn: the protected DM is not served by these tools.`,
        );
      case "run":
      case "cron":
        return; // not a chat surface: no turn channel to bind to
      default:
        throw new Error(
          `discord: refusing to use channel ${channelId} from a ${origin.kind} turn: only a discord turn may act on a channel.`,
        );
    }
  };

  // While a turn is bound, a quoted reply (discord_reply.replyTo) or a reaction
  // (discord_react.messageId) must name a message in the turn's OWN channel. A
  // message id does not carry its channel, so the client is asked; a message
  // that is not in the turn's channel (not found) is refused. Outside a bound
  // discord turn there is nothing to bind to.
  const requireTurnMessage = async (messageId: string): Promise<void> => {
    const origin = opts.readOrigin?.();
    if (origin?.kind !== "discord") return;
    const found = await client.fetchMessage(origin.channelId, messageId);
    if (found === null || found.channelId !== origin.channelId) {
      throw new Error(
        `discord: refusing message ${messageId}: it cannot be shown to belong to this turn's channel ${origin.channelId}.`,
      );
    }
  };

  // --- Outbound tool: discord_reply -------------------------------------
  pi.registerTool({
    name: "discord_reply",
    label: "Discord Reply",
    description:
      "Post a message to an allow-listed Discord channel. Reports the channel ID and, when available, the posted message ID; otherwise reports that the message ID is unavailable. Optionally reply to a specific message by id.",
    parameters: Type.Object({
      channelId: Type.String({ pattern: "^[0-9]+$", description: "Target channel id." }),
      text: Type.String({ minLength: 1, description: "Message text." }),
      replyTo: Type.Optional(
        Type.String({ pattern: "^[0-9]+$", description: "Message id to quote-reply to." }),
      ),
    }),
    async execute(_id, params) {
      const channelId = params.channelId as string;
      const text = params.text as string;
      const replyTo = params.replyTo as string | undefined;
      requireUnprotected(channelId);
      requireAllowed(channelId);
      requireTurnChannel(channelId);
      if (replyTo !== undefined) await requireTurnMessage(replyTo);
      const trimmed =
        text.length <= DISCORD_MAX_REPLY_CHARS
          ? text
          : `${text.slice(0, DISCORD_MAX_REPLY_CHARS)}…`;
      const sent = await client.reply(channelId, trimmed, replyTo ? { replyTo } : undefined);
      const origin = opts.readOrigin?.();
      const token = opts.activeAdmission?.();
      if (origin?.kind === "discord" && origin.channelId === channelId && token !== undefined) {
        opts.markReplied?.(token);
      }
      opts.jobPosted?.({ channelId, text: trimmed });
      const messageId = sent?.messageId;
      return !messageId
        ? ok(`posted to ${channelId}; message id unavailable`, { channelId })
        : ok(`posted to ${channelId} as message ${messageId}`, { channelId, messageId });
    },
  });

  // --- Outbound tool: discord_react -------------------------------------
  pi.registerTool({
    name: "discord_react",
    label: "Discord React",
    description: "Add an emoji reaction to a message in an allow-listed channel.",
    parameters: Type.Object({
      channelId: Type.String({ pattern: "^[0-9]+$", description: "Channel of the message." }),
      messageId: Type.String({ pattern: "^[0-9]+$", description: "Message to react to." }),
      emoji: Type.String({
        minLength: 1,
        description: "Unicode emoji (e.g. ✅) or a custom-emoji ref (name:id).",
      }),
    }),
    async execute(_id, params) {
      const channelId = params.channelId as string;
      const messageId = params.messageId as string;
      const emoji = params.emoji as string;
      requireUnprotected(channelId);
      requireAllowed(channelId);
      requireTurnChannel(channelId);
      await requireTurnMessage(messageId);
      await client.react(channelId, messageId, emoji);
      const token = opts.activeAdmission?.();
      if (token !== undefined) reacted.add(token);
      return ok(`reacted ${emoji} on ${messageId}`);
    },
  });

  // --- Outbound tool: discord_fetch -------------------------------------
  pi.registerTool({
    name: "discord_fetch",
    label: "Discord Fetch",
    description:
      'Fetch the most recent messages from an allow-listed channel (newest first). Each message is one line, `[id] "<name>": "<content>"`, with the normalized display name and cleaned content encoded as JSON strings.',
    parameters: Type.Object({
      channelId: Type.String({ pattern: "^[0-9]+$", description: "Channel to read." }),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: FETCH_MAX_LIMIT,
          description: `How many recent messages (1-${FETCH_MAX_LIMIT}, default ${FETCH_DEFAULT_LIMIT}).`,
        }),
      ),
    }),
    async execute(_id, params) {
      const channelId = params.channelId as string;
      const limit = Math.min(
        (params.limit as number | undefined) ?? FETCH_DEFAULT_LIMIT,
        FETCH_MAX_LIMIT,
      );
      requireUnprotected(channelId);
      requireAllowed(channelId);
      requireTurnChannel(channelId);
      const messages = await client.fetchRecent(channelId, limit);
      const rendered = messages
        .map(
          (m) =>
            `[${m.id}] ${encodeJsonLineString(renderAuthorName(m.authorName))}: ${encodeJsonLineString(cleanContent(m.content, { ...m.mentions, botUserId: null }, { trim: false }))}`,
        )
        .join("\n");
      return ok(rendered.length > 0 ? rendered : "(no messages)");
    },
  });

  logProviderRateLimits(pi, log);

  // Each inbound request owns its reply target and typing heartbeat until its
  // admission settles. No latest-sender slot can route a cron reply to Discord.
  const typings = new Set<ReturnType<typeof createTypingHeartbeat>>();
  client.on("message", (msg: DiscordMessage) => {
    // bob#478: a protected DM never becomes an ordinary turn.
    if (isProtected(msg.channelId)) return;
    if (!allowed.has(msg.channelId)) return;
    // bob#612: in the owner's confirmed DM nobody else can be meant.
    if (!config.dispatchAll && !msg.mentionsBot && !msg.ownerDm) return;
    const cleaned = cleanContent(msg.content, msg.mentions);
    if (cleaned.length === 0) return;
    // The destination is captured HERE, at dispatch. The reply below is
    // addressed to THIS turn's channel/message, so a later inbound message on
    // another channel can never move where this turn's answer lands.
    const turn = createDiscordTurn(msg);
    // bob#612: the check of an owner's direct message can outlast the runtime.
    if (msg.ownerDm && opts.isClosed?.()) {
      log("discord: a direct message was not answered: bob is shutting down.");
      return;
    }
    const typing = createTypingHeartbeat({
      client,
      intervalMs: opts.typingIntervalMs,
      maxMs: opts.typingMaxMs,
      log,
    });
    typings.add(typing);
    typing.start(turn.channelId);
    void (async () => {
      // bob#527: the turn's own admission token, handed to beforeStart. Declared
      // outside the try so a refusal's catch can tell whether it already replied.
      let turnToken: AdmissionToken | undefined;
      let replied = (): void => {};
      try {
        if (!opts.admitTurn) throw new Error("bob turn admission is unavailable");
        const messages = await opts.admitTurn(
          {
            kind: "discord",
            channelId: turn.channelId,
            ...(turn.guildId !== undefined ? { guildId: turn.guildId } : {}),
            ...(msg.fromOwner ? { owner: msg.fromOwner } : {}), // bob#609
          },
          cleaned,
          {
            beforeStart: (token) => {
              turnToken = token;
              return null;
            },
            // bob#234: settled below, once the reply went out or none will.
            replied: new Promise<void>((resolve) => {
              replied = resolve;
            }),
          },
        );
        const text = finalAssistantText(messages as AssistantMessageLike[]);
        if (text.length === 0) {
          // bob#480: a turn that a context overflow ended returns its messages.
          const said = (messages as AssistantMessageLike[]).filter((m) => m?.role === "assistant");
          if (said.at(-1)?.stopReason !== "error") return;
          log(`discord: turn on channel ${turn.channelId} ended in a context overflow`);
          throw NO_ANSWER;
        }
        if (hasReplied(turnToken)) {
          log(
            `discord: turn on channel ${turn.channelId} already posted through discord_reply; not posting its final text (length ${text.length})`,
          );
          return;
        }
        const trimmed =
          text.length <= DISCORD_MAX_REPLY_CHARS
            ? text
            : `${text.slice(0, DISCORD_MAX_REPLY_CHARS)}…`;
        await client.reply(turn.channelId, trimmed, replyTarget(turn));
      } catch (err) {
        // bob#579: a refused turn gets ONE fixed reply in the channel it came
        // from. A turn that already posted through discord_reply gets none;
        // a failed reply is logged, never repeated.
        const refused = err instanceof ProviderRefusedError;
        if (!refused) {
          const reason = err instanceof Error ? err.message : "inbound turn failed";
          log(`discord: inbound turn/reply failed for ${turn.channelId}: ${reason}`);
        }
        const answered = turnToken !== undefined && reacted.has(turnToken);
        if (refused || (!answered && NO_ANSWER_ERRORS.some((type) => err instanceof type))) {
          if (!hasReplied(turnToken)) {
            try {
              const fixed =
                err instanceof SessionNotBuiltError
                  ? NOT_STARTED
                  : providerRefusalReply(refused ? err : NO_ANSWER);
              await client.reply(turn.channelId, fixed, replyTarget(turn));
            } catch (replyErr) {
              const replyReason = replyErr instanceof Error ? replyErr.message : "reply failed";
              log(
                `discord: could not reply to the refused turn on channel ${turn.channelId}: ${replyReason}`,
              );
            }
          }
        }
      } finally {
        typing.stop();
        typings.delete(typing);
        replied();
      }
    })();
  });

  const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  return {
    async start() {
      if (!opts.admitTurn) throw new Error("discord: bob turn admission is unavailable");
      await withTimeout(
        client.connect(),
        connectTimeoutMs,
        `discord gateway connect timed out after ${connectTimeoutMs}ms`,
      );
    },
    async stop() {
      // Clear any live heartbeat BEFORE dropping the gateway — a shutdown must
      // not leave an interval poking a channel we're no longer connected to.
      for (const typing of typings) typing.stop();
      typings.clear();
      await client.disconnect();
    },
  };
}
