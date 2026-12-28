// discord.js binding for the shell's DiscordClient interface.
//
// Lives inside the discord capability because that is its only consumer. It was
// a separate package for as long as the capabilities were separately published;
// nothing else ever imported it.
//
// Importing this package pulls discord.js (~30MB of WS + REST). Agents
// that don't need Discord shouldn't depend on this package — keep the
// shell-only install slim.
//
// OUTBOUND vs INBOUND are decoupled (so a one-shot `bob run` stays minimal):
//   * OUTBOUND (reply/react/fetch) goes through `client.rest` — discord.js's
//     REST manager. It needs only the token (setToken in the constructor); it
//     does NOT require login()/a gateway connection. It still sends the correct
//     `User-Agent` and honors `Retry-After` on 429 (the @discordjs/rest
//     RequestManager hygiene — the thing the failed raw `curl` lacked). This is
//     NOT a raw fetch: it's the client's own REST path.
//   * INBOUND (the message listener) needs the gateway, so it requires
//     connect() (login). Only the PERSISTENT runtime calls connect(); a one-shot
//     run gets the outbound REST tools with no gateway, no duplicate login.

import {
  type APIDMChannel,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  type Message,
  MessageType,
  Options,
  Partials,
  type RESTOptions,
  Routes,
} from "discord.js";
import type { DiscordClient, DiscordMentions, DiscordMessage } from "../../shell/discord-types.js";
import { withTimeout } from "./capability.js";

// The REST request function this binding hands to discord.js, replacing
// @discordjs/rest's own strategy.
//
// @discordjs/rest returns a response built with `new Headers(res.headers)`.
// Under Node, its default strategy uses the `undici` package the lockfile
// pins, and undici negotiates HTTP/2 by default; Discord's edge serves h2, and
// Node's http2 client tags the response headers object with a
// `Symbol(sensitiveHeaders)` key. undici's Headers constructor rejects that
// symbol ("Key Symbol(sensitiveHeaders) in init is a symbol, which cannot be
// converted to a ByteString"), so EVERY REST call fails — the gateway never
// connects and no Discord message is sent or received.
//
// The runtime's global `fetch` does not go through the pinned `undici` package
// and has no such problem, so the capability performs the request itself. The
// REST manager builds the init: an uppercase `method`, a `body` (a JSON string
// for this binding's calls, or null for GET/HEAD), `headers` (a plain object of
// string values) and an `AbortSignal`. We forward exactly those, copying the
// headers by their OWN enumerable string keys only, so no symbol-keyed entry
// (the `sensitiveHeaders` one included) can reach a Headers constructor.
//
// Two things the manager offers are deliberately NOT forwarded:
//
//   * `dispatcher` / agent. @discordjs/rest only sets one when a caller gives
//     the manager an agent, and this binding never does (DiscordJsClient never
//     calls setAgent); in this capability the value is always absent. When a
//     caller did set one it is an npm-undici dispatcher, and Node's global
//     fetch rejects a foreign dispatcher ("invalid onRequestStart method"), so
//     forwarding it would fail every request — the same class of failure this
//     function exists to remove. We drop it instead of passing it through.
//
//   * redirects. A followed cross-origin redirect drops the Authorization
//     header, so an authenticated call could leave the process unauthenticated;
//     and the Discord API does not redirect. We ask fetch not to follow and turn
//     any 3xx into an error that names the status and the target host.
//
// Derive the host a redirect points at, for the error text. A missing or
// unparseable Location is named as such, never assumed benign.
function redirectTargetHost(location: string | null, base: string): string {
  if (!location) return "an unspecified location";
  try {
    return new URL(location, base).host;
  } catch {
    return "an unparseable location";
  }
}

/**
 * Copy the string-valued headers of any HeadersInit form: a Headers-like object
 * (anything with forEach, including another fetch implementation's Headers), an
 * array of [name, value] pairs, or a plain object. Only string names and values
 * are kept; a symbol-keyed entry (what undici attaches to raw response headers)
 * never reaches the runtime's Headers constructor.
 */
export function copyStringHeaders(source: unknown): Headers {
  const headers = new Headers();
  if (source == null) return headers;
  if (Array.isArray(source)) {
    for (const pair of source) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
        headers.append(pair[0], pair[1]);
      }
    }
  } else if (typeof (source as { forEach?: unknown }).forEach === "function") {
    (source as { forEach: (cb: (value: unknown, name: unknown) => void) => void }).forEach(
      (value, name) => {
        if (typeof name === "string" && typeof value === "string") headers.append(name, value);
      },
    );
  } else if (typeof source === "object") {
    for (const [name, value] of Object.entries(source as Record<string, unknown>)) {
      if (typeof value === "string") headers.set(name, value);
    }
  }
  return headers;
}

export async function makeDiscordRestRequest(
  url: string,
  init: Parameters<RESTOptions["makeRequest"]>[1],
): Promise<Response> {
  const headers = copyStringHeaders(init.headers);
  const res = await fetch(url, {
    method: init.method ?? "GET",
    headers,
    body: (init.body ?? undefined) as NonNullable<Parameters<typeof fetch>[1]>["body"],
    signal: init.signal ?? undefined,
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    // Attempt to cancel the unread body before rejecting the redirect; a failed
    // cancel must not replace the redirect error below.
    await res.body?.cancel().catch(() => {});
    throw new Error(
      `discord REST: refusing to follow a redirect (HTTP ${res.status} to ${redirectTargetHost(
        res.headers.get("location"),
        url,
      )})`,
    );
  }
  return res;
}

/** bob#609: the longest that the owner's direct message waits for the check of its channel. */
const OWNER_CHECK_MS = 2_000;

export interface DiscordJsClientOptions {
  // Bot token. Read from a secret file in production; passed inline in
  // tests is OK.
  token: string;
  // The bot's user ID. Needed to determine whether a message
  // @-mentioned us. If unset, we accept anything that contains the
  // configured bot's user ID once the gateway READY event arrives.
  botUserId?: string;
  /** bob#609: the owner's user id. `fromOwner` of their new message or reply is true in a
   *  server, and in a direct message once Discord has confirmed that the DM is theirs. */
  ownerUserId?: string;
  // bob#625 step B: where a message that is dropped here is recorded. Absent in
  // a one-shot run; bob's own messages write nothing.
  recordArrival?: import("../../shell/trail/arrivals.js").ArrivalRecorder;
}

// Whether `ids` is the human alone, or the human and this bot in either order. The bot itself
// as the human matches no DM.
const isOneToOne = (ids: readonly string[] | undefined, human: string, bot: string): boolean =>
  human !== bot &&
  ids?.includes(human) === true &&
  (ids.length === 1 || (ids.length === 2 && ids.includes(bot)));

// bob#609: whether the owner's account wrote the message: that id, no bot, no webhook, and a new
// message or a reply. A forward is a plain message with a reference; who wrote its text is not
// known.
const isOwnersMessage = (m: Message, owner: string): boolean =>
  m.author.id === owner &&
  m.author.bot === false &&
  m.webhookId === null &&
  (m.type === MessageType.Reply || (m.type === MessageType.Default && m.reference === null));

// Whether the gateway listener should process an inbound message. We skip ONLY
// the agent's OWN messages (self-loop guard), keyed on the resolved bot user id.
// We deliberately do NOT skip all bots: an EA like Pulse must hear hand-offs
// from the other TPS agents (Flint/Anvil), and the reply routes back as a
// quote-reply — never an @mention — so there is no bot↔bot mention loop. Until
// the gateway READY event resolves our own id, ownBotId is undefined and we let
// the message through (messages only arrive post-READY in practice, so the id
// is set by then; this just keeps the predicate total).
export function shouldProcessMessage(authorId: string, ownBotId: string | undefined): boolean {
  return !ownBotId || authorId !== ownBotId;
}

// The slice of a raw Discord API message (REST GET /channels/:id/messages) that
// fetchRecent reads. (Raw API uses snake_case + a mentions ARRAY — not the
// discord.js Message object.)
interface RawApiMessage {
  id: string;
  channel_id: string;
  author: { id: string; username: string; global_name?: string | null };
  content: string;
  mentions?: Array<{ id: string; username: string; global_name?: string | null }>;
  mention_channels?: Array<{ id: string; name?: string | null }>;
  guild_id?: string;
}

// Map a discord.js Message's resolved mentions to the shell's id -> text shape.
function messageMentions(m: Message, botUserId: string | undefined): DiscordMentions {
  const users: Record<string, string> = {};
  for (const [id, user] of m.mentions.users) {
    users[id] = m.mentions.members?.get(id)?.displayName ?? user.globalName ?? user.username;
  }
  const roles: Record<string, string> = {};
  for (const [id, role] of m.mentions.roles) roles[id] = role.name;
  const channels: Record<string, string> = {};
  for (const [id, channel] of m.mentions.channels) {
    const name = (channel as { name?: unknown }).name;
    if (typeof name === "string") channels[id] = name;
  }
  for (const [id, channel] of m.mentions.crosspostedChannels) {
    if (id in channels) continue;
    const name = (channel as { name?: unknown }).name;
    if (typeof name === "string") channels[id] = name;
  }
  return { botUserId: botUserId ?? null, users, roles, channels };
}

// A fetch names at most this many uncached channels through the REST manager;
// the remaining `<#id>` tokens keep the placeholder. Results are shared by
// every message of one fetch call.
const MAX_CHANNEL_LOOKUPS = 10;

// The channel ids in a message's `<#id>` tokens, in occurrence order.
function mentionedChannelIds(content: string): string[] {
  const ids: string[] = [];
  for (const match of content.matchAll(/<#(\d+)>/g)) {
    const id = match[1];
    if (id !== undefined) ids.push(id);
  }
  return ids;
}

// The REST payload resolves mentioned users to an id plus a username/global
// name, and mentioned channels through `mention_channels`. Roles are not
// resolved on this path.
function restMentions(m: RawApiMessage, botUserId: string | undefined): DiscordMentions {
  const users: Record<string, string> = {};
  for (const u of m.mentions ?? []) users[u.id] = u.global_name ?? u.username;
  const channels: Record<string, string> = {};
  for (const channel of m.mention_channels ?? []) {
    if (typeof channel.name === "string") channels[channel.id] = channel.name;
  }
  return { botUserId: botUserId ?? null, users, roles: {}, channels };
}

export class DiscordJsClient implements DiscordClient {
  private readonly client: Client;
  private readonly token: string;
  private resolvedBotUserId?: string;
  private messageHandler?: (msg: DiscordMessage) => void;
  private directDropLogged = false; // bob#612
  // bob#609: the checks of the owner's direct messages, by channel id; a failed one is removed.
  private readonly ownerDms = new Map<string, Promise<boolean>>();
  // bob#625 step B: drops that happen in the gateway listener.
  private readonly recordArrival:
    | import("../../shell/trail/arrivals.js").ArrivalRecorder
    | undefined;

  constructor(opts: DiscordJsClientOptions) {
    this.token = opts.token;
    this.recordArrival = opts.recordArrival;
    const owner = opts.ownerUserId;
    // bob#612: whether bob takes messages of a direct message channel that is not cached.
    const direct = owner !== undefined;
    this.resolvedBotUserId = opts.botUserId;
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
      ],
      // Give the REST manager a request path that never builds a Headers from an
      // h2-tagged response (see makeDiscordRestRequest). Without this, the
      // capability cannot make ANY REST call under Node.
      rest: { makeRequest: makeDiscordRestRequest as unknown as RESTOptions["makeRequest"] },
      // With an owner: deliver a DM whose channel is not cached; keep no message of a DM or a group.
      partials: direct ? [Partials.Channel] : [],
      makeCache: Options.cacheWithLimits({
        ...Options.DefaultMakeCacheSettings,
        ...(direct ? { DMMessageManager: 0, PartialGroupDMMessageManager: 0 } : {}),
      }),
    });
    // Enable the REST manager WITHOUT logging in — outbound works in a one-shot
    // run with no gateway connection. (login() also sets the token; doing it
    // here makes REST usable before/without connect().)
    this.client.rest.setToken(this.token);

    this.client.on(Events.ClientReady, (c) => {
      // Pin the bot user ID for mention detection once the gateway is live.
      this.resolvedBotUserId ??= c.user.id;
    });

    this.client.on(Events.MessageCreate, (m: Message) => {
      const inServer = m.guildId !== null;
      // Partials.Channel also delivers messages of uncached server channels, which the
      // ordinary path never got. Such a channel has no name.
      if (direct && inServer && (m.channel as { name?: unknown }).name === undefined) return;
      if (!this.messageHandler) return;
      // Skip ONLY our own messages (self-loop guard) — NOT all bots. See
      // shouldProcessMessage: other agents must be able to reach the EA.
      if (!shouldProcessMessage(m.author.id, this.resolvedBotUserId)) return;
      const fromOwner = owner !== undefined && isOwnersMessage(m, owner);
      if (owner === undefined || inServer) this.deliver(m, fromOwner ? { fromOwner } : {});
      // A group is nobody's own DM: its messages end here, without a question to Discord.
      else if (fromOwner && m.channel?.type !== ChannelType.GroupDM)
        void this.isOwnerDm(m.channelId, owner).then((confirmed) => {
          if (confirmed) {
            this.deliver(m, { fromOwner, ownerDm: true });
            return;
          }
          // The line belongs to this message, not to the shared check: several
          // can wait for one answer.
          this.recordArrival?.({
            org: "discord-dm",
            state: "dropped",
            why: "not-allowed",
            origin: { kind: "discord", channelId: m.channelId },
          });
        });
      else {
        // A group DM, or a DM of somebody who is not the owner: this agent does
        // not take it. One line each time, under the DM's conversation; the
        // console note only the first time.
        this.recordArrival?.({
          org: "discord-dm",
          state: "dropped",
          why: "not-allowed",
          origin: { kind: "discord", channelId: m.channelId },
        });
        if (!this.directDropLogged) {
          this.directDropLogged = true;
          console.error(
            "discord: dropped a direct message; bob takes only its owner's own new messages and replies in their one-to-one DM. Further ones of this kind are dropped without a line.",
          );
        }
      }
    });
  }

  private deliver(m: Message, author: Pick<DiscordMessage, "fromOwner" | "ownerDm">): void {
    const mentionsBot = this.resolvedBotUserId
      ? m.mentions.users.has(this.resolvedBotUserId)
      : false;
    this.messageHandler?.({
      id: m.id,
      channelId: m.channelId,
      authorId: m.author.id,
      authorName: m.member?.displayName ?? m.author.globalName ?? m.author.username,
      content: m.content,
      mentionsBot,
      mentions: messageMentions(m, this.resolvedBotUserId),
      ...(m.guildId !== null ? { guildId: m.guildId } : {}),
      ...author,
    });
  }

  // Throws unless the channel, as Discord has it, is the one-to-one DM of `human` and this bot.
  // The raw response is the evidence: discord.js adds message authors to a cached DM's recipients.
  private async checkOneToOneDm(channelId: string, human: string, signal: AbortSignal) {
    const route = Routes.channel(channelId);
    const raw = (await this.client.rest.get(route, { signal })) as Partial<APIDMChannel>;
    const ids = raw.recipients?.map((r) => r.id);
    const bot = this.client.user?.id;
    const dm = raw.id === channelId && raw.type === ChannelType.DM;
    if (!bot || !dm || !isOneToOne(ids, human, bot)) throw new Error("not the DM");
  }

  // bob#609: whether the channel is the owner's own DM with this bot. A DM's two users do not
  // change, so a success is kept. After a failure, which includes no answer in time, the next
  // call asks again.
  private isOwnerDm(channelId: string, owner: string): Promise<boolean> {
    const known = this.ownerDms.get(channelId);
    if (known !== undefined) return known;
    const checked = this.checkOneToOneDm(channelId, owner, AbortSignal.timeout(OWNER_CHECK_MS));
    // The signal ends the request, but not a wait for Discord's rate limit.
    const check = withTimeout(checked, OWNER_CHECK_MS, "no answer").then(
      () => true,
      () => {
        this.ownerDms.delete(channelId);
        console.error(
          "discord: a direct message could not be confirmed as the owner's and was dropped.",
        );
        return false;
      },
    );
    this.ownerDms.set(channelId, check);
    return check;
  }

  on(_event: "message", handler: (msg: DiscordMessage) => void): void {
    this.messageHandler = handler;
  }

  // Open the gateway (login). INBOUND-only — outbound already works via REST.
  // The persistent runtime calls this; a one-shot run does not.
  async connect(): Promise<void> {
    await this.client.login(this.token);
  }

  async disconnect(): Promise<void> {
    await this.client.destroy();
  }

  // --- OUTBOUND (REST, no gateway needed) -------------------------------

  async reply(
    channelId: string,
    text: string,
    opts?: { replyTo?: string },
  ): Promise<{ messageId?: string }> {
    const sent = (await this.client.rest.post(Routes.channelMessages(channelId), {
      body: {
        content: text,
        // Raw API reply shape. fail_if_not_exists:false → if the referenced
        // message is gone, post a normal message instead of erroring.
        message_reference: opts?.replyTo
          ? { message_id: opts.replyTo, fail_if_not_exists: false }
          : undefined,
      },
    })) as { id?: unknown } | undefined;
    return { messageId: typeof sent?.id === "string" && sent.id.length > 0 ? sent.id : undefined };
  }

  async react(channelId: string, messageId: string, emoji: string): Promise<void> {
    // PUT /channels/:c/messages/:m/reactions/:emoji/@me — emoji must be URL-
    // encoded (unicode glyph or a "name:id" custom-emoji ref).
    await this.client.rest.put(
      Routes.channelMessageOwnReaction(channelId, messageId, encodeURIComponent(emoji)),
    );
  }

  async sendTyping(channelId: string): Promise<void> {
    // POST /channels/:c/typing — no body. Discord shows "<bot> is typing…" for
    // ~10s and then it silently expires; there is no stop endpoint. Anything
    // that outlives that window re-fires on a cadence (the capability's typing
    // heartbeat) rather than calling this once.
    await this.client.rest.post(Routes.channelTyping(channelId));
  }

  // Name the `<#id>` channels a fetched message mentions but its payload does
  // not: first from the gateway channel cache, then through the REST manager,
  // sharing each lookup across the messages of this call. A lookup that fails
  // leaves its id unnamed (the placeholder renders) and never fails the fetch.
  private async nameMentionedChannels(
    raw: RawApiMessage[],
    mentions: DiscordMentions[],
  ): Promise<void> {
    const tokens = raw.map((m) => mentionedChannelIds(m.content));
    const unnamed = new Set<string>();
    for (let i = 0; i < tokens.length; i++) {
      for (const id of tokens[i] ?? []) {
        if (!(id in (mentions[i]?.channels ?? {}))) unnamed.add(id);
      }
    }
    if (unnamed.size === 0) return;

    const resolved: Record<string, string> = {};
    const lookups: string[] = [];
    for (const id of unnamed) {
      const cached = (this.client.channels?.cache?.get(id) as { name?: unknown } | undefined)?.name;
      if (typeof cached === "string") resolved[id] = cached;
      else if (lookups.length < MAX_CHANNEL_LOOKUPS) lookups.push(id);
    }

    await Promise.all(
      lookups.map(async (id) => {
        try {
          const channel = (await this.client.rest.get(Routes.channel(id))) as { name?: unknown };
          if (typeof channel.name === "string") resolved[id] = channel.name;
        } catch {
          // A failed lookup leaves the id unnamed; the fetch still returns.
        }
      }),
    );

    for (let i = 0; i < tokens.length; i++) {
      const channels = mentions[i]?.channels;
      if (channels === undefined) continue;
      for (const id of tokens[i] ?? []) {
        const name = resolved[id];
        if (name !== undefined && !(id in channels)) channels[id] = name;
      }
    }
  }

  async fetchRecent(channelId: string, limit: number): Promise<DiscordMessage[]> {
    const raw = (await this.client.rest.get(Routes.channelMessages(channelId), {
      query: new URLSearchParams({ limit: String(limit) }),
    })) as RawApiMessage[];
    const mentions = raw.map((m) => restMentions(m, this.resolvedBotUserId));
    await this.nameMentionedChannels(raw, mentions);
    return raw.map((m, i) => ({
      id: m.id,
      channelId: m.channel_id,
      authorId: m.author.id,
      authorName: m.author.global_name ?? m.author.username,
      content: m.content,
      mentionsBot: this.resolvedBotUserId
        ? (m.mentions ?? []).some((u) => u.id === this.resolvedBotUserId)
        : false,
      mentions: mentions[i] as DiscordMentions,
      ...(m.guild_id !== undefined ? { guildId: m.guild_id } : {}),
    }));
  }

  async fetchMessage(channelId: string, messageId: string): Promise<DiscordMessage | null> {
    try {
      const m = (await this.client.rest.get(
        Routes.channelMessage(channelId, messageId),
      )) as RawApiMessage;
      const mentions = restMentions(m, this.resolvedBotUserId);
      await this.nameMentionedChannels([m], [mentions]);
      return {
        id: m.id,
        channelId: m.channel_id,
        authorId: m.author.id,
        authorName: m.author.global_name ?? m.author.username,
        content: m.content,
        mentionsBot: this.resolvedBotUserId
          ? (m.mentions ?? []).some((u) => u.id === this.resolvedBotUserId)
          : false,
        mentions,
        ...(m.guild_id !== undefined ? { guildId: m.guild_id } : {}),
      };
    } catch (err) {
      // 404 = the message is not in THIS channel. Any other failure (a 401/403,
      // a 5xx, a transport error) is a REAL failure and is rethrown, never
      // reported as "not found" — the caller refuses on null, so a lookup that
      // failed must not read as "absent" either (it refuses either way, but the
      // real error is what reaches the operator).
      if ((err as { status?: number }).status === 404) return null;
      throw err;
    }
  }
}
