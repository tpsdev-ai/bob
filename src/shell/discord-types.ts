// Discord client + message interfaces — the seam between Bob and discord.js.
//
// These two types are the contract the discord.js binding (DiscordJsClient)
// implements and the discord capability (src/capabilities/discord)
// consumes. They live here (not in a serve module) so they survive the PR4
// cleanup that removed the per-message subprocess path (discord-serve.ts) and
// the DiscordBridge class — those were superseded by the persistent runtime +
// the discord capability, but the client/message shapes are still load-bearing.
//
// Built around an injected interface so callers (and tests) stay dep-free:
// the shell stays importable without discord.js for agents that don't need it —
// discord.js is only ever pulled in when the discord capability is loaded.

// The resolved mentions carried by a message, keyed by id to the text that
// should replace that mention. `botUserId` is the bot's own id (null until it
// resolves), so the cleaner can tell its own mention from everyone else's.
export interface DiscordMentions {
  botUserId: string | null;
  users: Record<string, string>;
  roles: Record<string, string>;
  channels: Record<string, string>;
}

export interface DiscordMessage {
  id: string;
  channelId: string;
  authorId: string;
  authorName: string;
  content: string;
  // Resolved mention display text for this message.
  mentions: DiscordMentions;
  // True if this message mentioned the agent (bot). The capability filters
  // these vs. ambient channel chatter unless dispatchAll is set.
  mentionsBot: boolean;
  // The guild the message arrived in, or undefined for a DIRECT MESSAGE. A DM
  // has no guild, so this is also how a consumer tells the two surfaces apart
  // (see DiscordTurn.isDM). Optional so a fake/test can omit it.
  guildId?: string;
  // bob#609: there when the owner's account wrote the message: true in a server channel. In a
  // direct message Discord is asked first whether bob may count it as the owner's; that never
  // rejects.
  fromOwner?: true | (() => Promise<boolean>);
}

export interface DiscordClient {
  on(event: "message", handler: (msg: DiscordMessage) => void): void;
  // Posts a message and resolves with the id Discord assigned it. `messageId`
  // is undefined when the transport returned no id; the post still happened.
  reply(
    channelId: string,
    text: string,
    opts?: { replyTo?: string },
  ): Promise<{ messageId?: string }>;
  // Add an emoji reaction to a message. `emoji` is a unicode emoji
  // (e.g. "✅") or a custom-emoji identifier ("name:id"). Used by the
  // discord capability's `discord_react` tool.
  react(channelId: string, messageId: string, emoji: string): Promise<void>;
  // Fetch the most recent messages on a channel (newest first, capped by
  // `limit`). Used by the discord capability's `discord_fetch` tool so the
  // agent can read recent context without an inbound event. Does not include
  // the bot filtering the gateway listener applies — it's a raw read.
  fetchRecent(channelId: string, limit: number): Promise<DiscordMessage[]>;
  // Fetch ONE message from a specific channel, or null when it is not there
  // (404). A message id alone does not carry its channel, so this is how the
  // capability checks that a quote-reply / reaction names a message in the
  // turn's own channel. A transport failure other than 404 is thrown, never
  // reported as "not found".
  fetchMessage(channelId: string, messageId: string): Promise<DiscordMessage | null>;
  // Fire the "<bot> is typing…" affordance on a channel — the signal that the
  // agent picked the message up and is working on it.
  //
  // This is a PULSE, not a switch. Discord displays the indicator for about ten
  // seconds and there is no "stop typing" endpoint: it expires on its own, and
  // posting a message clears it immediately. A caller that wants it visible for
  // a whole agent turn must therefore re-fire on a cadence — see the typing
  // heartbeat in the discord capability.
  //
  // Cosmetic by contract: callers treat a rejection as a non-event (the reply
  // still has to go out), so implementations need not be more reliable than the
  // underlying REST call.
  sendTyping(channelId: string): Promise<void>;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
}
