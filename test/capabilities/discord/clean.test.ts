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

  it("leaves a mention inside inline code literal and renders the one outside", () => {
    const m: DiscordMentions = { ...noMentions, users: { "222": "Other" } };
    expect(cleanContent("see `<@222>` and <@222>", m)).toBe("see `<@222>` and @Other");
  });

  it("leaves mentions inside a fenced block literal and renders the same mentions outside", () => {
    const m: DiscordMentions = {
      ...noMentions,
      roles: { "444": "Mods" },
      channels: { "333": "general" },
    };
    const content = "```\n<#333> <@&444>\n```\n<#333> <@&444>";
    expect(cleanContent(content, m)).toBe("```\n<#333> <@&444>\n```\n#general @Mods");
  });

  it("leaves a mention inside a double-backtick span literal", () => {
    const m: DiscordMentions = { ...noMentions, users: { "1": "Alice" } };
    expect(cleanContent("``double `<@1>` span``", m)).toBe("``double `<@1>` span``");
  });

  it("keeps mentions literal in a three-backtick fence closed by four backticks", () => {
    const m: DiscordMentions = { ...noMentions, botUserId: "9", users: { "222": "Other" } };
    const content = "``` <@9> <@222> ````";
    expect(cleanContent(content, m)).toBe(content);
  });

  it("keeps mentions literal in a four-backtick fence closed by three backticks", () => {
    const m: DiscordMentions = { ...noMentions, botUserId: "9", users: { "222": "Other" } };
    const content = "```` <@9> <@222> ```";
    expect(cleanContent(content, m)).toBe(content);
  });

  it("opens an inline span at the remainder of a longer closing run", () => {
    const m: DiscordMentions = { ...noMentions, users: { "222": "Other", "333": "Third" } };
    expect(cleanContent("```x````<@222>` <@333> `b", m)).toBe("```x````<@222>` @Third `b");
  });

  it("renders a mention between escaped backticks", () => {
    const m: DiscordMentions = { ...noMentions, users: { "222": "Other" } };
    expect(cleanContent("\\`<@222>\\`", m)).toBe("\\`@Other\\`");
  });

  it("opens a span after an even number of backslashes", () => {
    const m: DiscordMentions = { ...noMentions, users: { "222": "Other" } };
    const content = "\\\\`<@222>`";
    expect(cleanContent(content, m)).toBe(content);
  });

  it("closes a span whose content ends with a backslash", () => {
    const m: DiscordMentions = { ...noMentions, users: { "222": "Other" } };
    expect(cleanContent("`x\\`<@222>`", m)).toBe("`x\\`@Other`");
  });

  it("pairs equal runs leftmost across an odd chain", () => {
    const m: DiscordMentions = { ...noMentions, users: { "222": "Other" } };
    expect(cleanContent("`a` <@222> `b", m)).toBe("`a` @Other `b");
  });

  it("renders a mention after an unmatched backtick", () => {
    const m: DiscordMentions = { ...noMentions, users: { "1": "Alice" } };
    expect(cleanContent("a ` b <@1>", m)).toBe("a ` b @Alice");
  });

  it("preserves leading and trailing whitespace when trim is false", () => {
    const m: DiscordMentions = { ...noMentions, users: { "222": "Other" } };
    expect(cleanContent(" <@222> ", m, { trim: false })).toBe(" @Other ");
    expect(cleanContent(" <@222> ", m)).toBe("@Other");
  });

  it("completes a 240,000-character alternating input", () => {
    const m: DiscordMentions = { ...noMentions, users: { "1": "Alice" } };
    const content = "`x<@1>".repeat(40_000);
    expect(cleanContent(content, m).length).toBeGreaterThan(0);
  });
});

describe("cleanContent renders the bot's own mention", () => {
  it("renders the bot's own mention alongside another user with its name", () => {
    const m: DiscordMentions = {
      ...noMentions,
      botUserId: "99",
      users: { "1": "AgentA", "99": "Rocky" },
    };
    expect(cleanContent("<@1> <@99> what's the plan", m)).toBe("@AgentA @Rocky what's the plan");
  });

  it("renders the bot's own mention alongside a role with its name", () => {
    const m: DiscordMentions = {
      ...noMentions,
      botUserId: "99",
      users: { "99": "Rocky" },
      roles: { "5": "Mods" },
    };
    expect(cleanContent("<@&5> <@99> hi", m)).toBe("@Mods @Rocky hi");
  });

  it("removes the bot's own mention when nothing else is mentioned", () => {
    const m: DiscordMentions = { ...noMentions, botUserId: "99", users: { "99": "Rocky" } };
    expect(cleanContent("<@99> hello", m)).toBe("hello");
  });

  it("removes the bot's own mention when users has no entry for it", () => {
    const m: DiscordMentions = { ...noMentions, botUserId: "99" };
    expect(cleanContent("<@99> hello", m)).toBe("hello");
  });

  it("counts only mentions outside code", () => {
    const m: DiscordMentions = { ...noMentions, botUserId: "99", users: { "99": "Rocky" } };
    expect(cleanContent("<@99> `<@1>` hi", m)).toBe("`<@1>` hi");
  });

  it("does not count a channel mention as another user or role", () => {
    const m: DiscordMentions = {
      ...noMentions,
      botUserId: "99",
      users: { "99": "Rocky" },
      channels: { "100": "general" },
    };
    expect(cleanContent("<@99> check <#100>", m)).toBe("check #general");
  });
});
