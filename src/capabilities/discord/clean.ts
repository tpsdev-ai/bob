// Render a message's mentions before handing the content to the agent: strip
// the bot's own @-mention (the agent doesn't need to see its own ID) and turn
// every other user, role and channel mention into readable text.
//
// ReDoS note (CodeQL js/polynomial-redos): this regex is LINEAR. Each branch is
// anchored by literal `<@`/`<#` and a closing `>`, the optional sigil matches at
// most one character, `\d+` runs to the literal `>`, and the trailing `\s*`
// does not overlap any other quantifier. There is no ambiguous backtracking. We
// then `.trim()` once. We do NOT use a `(.+?)\s*$` / `\s*…\s*`-overlap shape.
import type { DiscordMentions } from "../../shell/discord-types.js";

const MENTION = /(<@([!&]?)(\d+)>|<#(\d+)>)(\s*)/g;

export function cleanContent(content: string, mentions: DiscordMentions): string {
  return content
    .replace(MENTION, (_whole, _mention, sigil, id, channelId, trailing) => {
      if (channelId !== undefined) {
        return `#${mentions.channels[channelId] ?? "unknown-channel"}${trailing}`;
      }
      const isRole = sigil === "&";
      if (!isRole && mentions.botUserId !== null && id === mentions.botUserId) {
        return "";
      }
      const name = isRole ? mentions.roles[id] : mentions.users[id];
      return `@${name ?? (isRole ? "unknown-role" : "unknown-user")}${trailing}`;
    })
    .trim();
}
