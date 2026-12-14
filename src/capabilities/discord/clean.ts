// Render a message's mentions outside code before handing the content to the
// agent: the bot's own @-mention renders with its resolved name only when its
// name is resolved and an out-of-code segment also names another user or role,
// and is removed otherwise; every other user, role and channel mention becomes
// readable text.
//
// Discord shows mention-shaped text inside code literally, so mentions are
// rendered only outside code. A fenced block opens with a run of three or more
// backticks and closes at the next run of three or more (a longer closing run
// closes at its first three). An inline span opens with a run of one or two
// backticks and closes at the next run of the same length; an unmatched run is
// ordinary text. Outside code an odd number of backslashes before a backtick
// makes it literal and opens nothing; inside code backslashes have no effect.
// The runs are found in one left-to-right pass and each run's closing run is
// resolved in a single backward pass, so splitting the content is linear.
//
// ReDoS note (CodeQL js/polynomial-redos): the mention regex is LINEAR. Each
// branch is anchored by literal `<@`/`<#` and a closing `>`, the optional sigil
// matches at most one character, `\d+` runs to the literal `>`, and the
// trailing `\s*` does not overlap any other quantifier. There is no ambiguous
// backtracking. We do NOT use a `(.+?)\s*$` / `\s*…\s*`-overlap shape.
import type { DiscordMentions } from "../../shell/discord-types.js";

const MENTION = /(<@([!&]?)(\d+)>|<#(\d+)>)(\s*)/g;
// Mention tokens without the trailing whitespace, for the own-mention gate.
const MENTION_TOKEN = /<@([!&]?)(\d+)>|<#(\d+)>/g;

// Whether an out-of-code segment names a user or role other than the bot.
function hasOtherMention(text: string, botUserId: string | null): boolean {
  for (const match of text.matchAll(MENTION_TOKEN)) {
    const sigil = match[1];
    const id = match[2];
    if (id === undefined) continue; // a channel mention is neither user nor role
    if (sigil === "&" || id !== botUserId) return true;
  }
  return false;
}

function renderMentions(text: string, mentions: DiscordMentions, renderOwn: boolean): string {
  return text.replace(MENTION, (_whole, _mention, sigil, id, channelId, trailing) => {
    if (channelId !== undefined) {
      return `#${mentions.channels[channelId] ?? "unknown-channel"}${trailing}`;
    }
    const isRole = sigil === "&";
    const name = isRole ? mentions.roles[id] : mentions.users[id];
    if (!isRole && id === mentions.botUserId) {
      return renderOwn && name !== undefined ? `@${name}${trailing}` : "";
    }
    return `@${name ?? (isRole ? "unknown-role" : "unknown-user")}${trailing}`;
  });
}

// Half-open [start, end) ranges of the content that sit inside a code span,
// one entry per opening run through its closing run.
function codeRanges(content: string): Array<[number, number]> {
  const starts: number[] = [];
  const lengths: number[] = [];
  const escapedFirst: boolean[] = [];
  let backslashes = 0;
  for (let i = 0; i < content.length; ) {
    if (content[i] === "`") {
      const start = i;
      while (i < content.length && content[i] === "`") i++;
      starts.push(start);
      lengths.push(i - start);
      escapedFirst.push(backslashes % 2 === 1);
      backslashes = 0;
      continue;
    }
    backslashes = content[i] === "\\" ? backslashes + 1 : 0;
    i++;
  }
  const inlineClose: number[] = new Array(starts.length).fill(-1);
  const inlineCloseAfterFirst: number[] = new Array(starts.length).fill(-1);
  const fenceClose: number[] = new Array(starts.length).fill(-1);
  const remainderClose: number[] = new Array(starts.length).fill(-1);
  const lastByLength = new Map<number, number>();
  let nextFence = -1;
  for (let i = starts.length - 1; i >= 0; i--) {
    inlineClose[i] = lastByLength.get(lengths[i]) ?? -1;
    inlineCloseAfterFirst[i] = lastByLength.get(lengths[i] - 1) ?? -1;
    remainderClose[i] = lastByLength.get(lengths[i] - 3) ?? -1;
    fenceClose[i] = nextFence;
    lastByLength.set(lengths[i], i);
    if (lengths[i] >= 3) nextFence = i;
  }
  const ranges: Array<[number, number]> = [];
  let i = 0;
  let consumed = 0;
  while (i < starts.length) {
    const escaped = consumed === 0 && escapedFirst[i];
    const start = starts[i] + consumed + (escaped ? 1 : 0);
    const length = lengths[i] - consumed - (escaped ? 1 : 0);
    if (length <= 0) {
      i++;
      consumed = 0;
      continue;
    }
    if (length >= 3) {
      const close = fenceClose[i];
      if (close === -1) {
        i++;
        consumed = 0;
        continue;
      }
      ranges.push([start, starts[close] + 3]);
      i = close;
      consumed = 3;
      continue;
    }
    const close =
      consumed > 0 ? remainderClose[i] : escaped ? inlineCloseAfterFirst[i] : inlineClose[i];
    if (close === -1) {
      i++;
      consumed = 0;
      continue;
    }
    ranges.push([start, starts[close] + lengths[close]]);
    i = close + 1;
    consumed = 0;
  }
  return ranges;
}

export function cleanContent(
  content: string,
  mentions: DiscordMentions,
  options: { trim?: boolean } = {},
): string {
  const ranges = codeRanges(content);
  const segments: Array<{ text: string; code: boolean }> = [];
  let at = 0;
  for (const [start, end] of ranges) {
    segments.push({ text: content.slice(at, start), code: false });
    segments.push({ text: content.slice(start, end), code: true });
    at = end;
  }
  segments.push({ text: content.slice(at), code: false });
  const renderOwn = segments.some(
    (segment) => !segment.code && hasOtherMention(segment.text, mentions.botUserId),
  );
  let out = "";
  for (const segment of segments) {
    out += segment.code ? segment.text : renderMentions(segment.text, mentions, renderOwn);
  }
  return (options.trim ?? true) ? out.trim() : out;
}
