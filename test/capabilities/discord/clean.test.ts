import { describe, expect, it } from "bun:test";
import { cleanContent } from "../../../src/capabilities/discord/clean.js";
import type { DiscordMentions } from "../../../src/shell/discord-types.js";

const noMentions: DiscordMentions = { botUserId: null, users: {}, roles: {}, channels: {} };

describe("cleanContent", () => {
  it("(a) removes the bot's own mention in <@id> and <@!id> form", () => {
    const m: DiscordMentions = { ...noMentions, botUserId: "99" };
    expect(cleanContent("hi <@99> there", m)).toBe("hi there");
    expect(cleanContent("hi <@!99> there", m)).toBe("hi there");
  });

  it("(b) keeps another user's name in the issue's case", () => {
    const m: DiscordMentions = { ...noMentions, botUserId: "111", users: { "222": "Other" } };
    expect(cleanContent("<@111> can you see <@222> 's message?", m)).toBe(
      "can you see @Other 's message?",
    );
  });

  it("(c) renders resolved names and placeholders for unresolved ids", () => {
    const m: DiscordMentions = {
      botUserId: "99",
      users: { "1": "Alice" },
      roles: { "10": "Mods" },
      channels: { "100": "general" },
    };
    expect(cleanContent("<@1> <@2> <@&10> <@&20> <#100> <#200>", m)).toBe(
      "@Alice @unknown-user @Mods @unknown-role #general #unknown-channel",
    );
  });

  it("(d) inserts a display name containing a mention or replacement patterns literally", () => {
    const m: DiscordMentions = {
      ...noMentions,
      botUserId: "99",
      users: { "2": "<@99>", "3": "$& $1 $$" },
    };
    expect(cleanContent("<@99> hi <@2> and <@3>", m)).toBe("hi @<@99> and @$& $1 $$");
  });

  it("(e) with no bot id, renders every mention and removes none", () => {
    const m: DiscordMentions = { ...noMentions, users: { "1": "Alice" } };
    expect(cleanContent("<@1> hi <@!1>", m)).toBe("@Alice hi @Alice");
  });
});
