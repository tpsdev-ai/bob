// Render a message's mentions before handing the content to the agent: strip
// the bot's own @-mention (the agent doesn't need to see its own ID) and turn
// every other user, role and channel mention outside code into readable text.
//
// Discord shows mention-shaped text inside code literally, so mentions are
// rendered only outside code. A code span is a run of N backticks up to the
// next run of exactly N backticks (this covers `inline`, ``double`` and
// ```fenced``` forms); an unmatched backtick run is ordinary text. The runs are
// found in one left-to-right pass and each run's closing run is resolved in a
// single backward pass, so splitting the content is linear.
//
// ReDoS note (CodeQL js/polynomial-redos): the mention regex is LINEAR. Each
// branch is anchored by literal `<@`/`<#` and a closing `>`, the optional sigil
// matches at most one character, `\d+` runs to the literal `>`, and the
// trailing `\s*` does not overlap any other quantifier. There is no ambiguous
// backtracking. We do NOT use a `(.+?)\s*$` / `\s*…\s*`-overlap shape.
import type { DiscordMentions } from "../../shell/discord-types.js";

const MENTION = /(<@([!&]?)(\d+)>|<#(\d+)>)(\s*)/g;

function renderMentions(text: string, mentions: DiscordMentions): string {
  return text.replace(MENTION, (_whole, _mention, sigil, id, channelId, trailing) => {
    if (channelId !== undefined) {
      return `#${mentions.channels[channelId] ?? "unknown-channel"}${trailing}`;
    }
    const isRole = sigil === "&";
    if (!isRole && mentions.botUserId !== null && id === mentions.botUserId) {
      return "";
    }
    const name = isRole ? mentions.roles[id] : mentions.users[id];
    return `@${name ?? (isRole ? "unknown-role" : "unknown-user")}${trailing}`;
  });
}

// Half-open [start, end) ranges of the content that sit inside a code span,
// one entry per opening run through its closing run.
function codeRanges(content: string): Array<[number, number]> {
  const starts: number[] = [];
  const lengths: number[] = [];
  for (let i = 0; i < content.length; ) {
    if (content[i] !== "`") {
      i++;
      continue;
    }
    const start = i;
    while (i < content.length && content[i] === "`") i++;
    starts.push(start);
    lengths.push(i - start);
  }
  const next: number[] = new Array(starts.length).fill(-1);
  const lastByLength = new Map<number, number>();
  for (let i = starts.length - 1; i >= 0; i--) {
    next[i] = lastByLength.get(lengths[i]) ?? -1;
    lastByLength.set(lengths[i], i);
  }
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < starts.length; ) {
    const close = next[i];
    if (close === -1) {
      i++;
      continue;
    }
    ranges.push([starts[i], starts[close] + lengths[close]]);
    i = close + 1;
  }
  return ranges;
}

export function cleanContent(
  content: string,
  mentions: DiscordMentions,
  options: { trim?: boolean } = {},
): string {
  const ranges = codeRanges(content);
  let out = "";
  let at = 0;
  for (const [start, end] of ranges) {
    out += renderMentions(content.slice(at, start), mentions);
    out += content.slice(start, end);
    at = end;
  }
  out += renderMentions(content.slice(at), mentions);
  return (options.trim ?? true) ? out.trim() : out;
}
