// bob#478: HTML mail to text, with htmlparser2's streaming parser (exactly
// pinned in package.json).
//
// Text inside a DROPPED element, or one hidden by `hidden`, `aria-hidden`,
// `display:none` or `visibility:hidden`, is left out. A link gives its visible
// text only. This reduces HTML, it does not sanitise it: the text can still hold
// what a mail client hides, such as text hidden by a stylesheet.

import { Parser } from "htmlparser2";

/** Reading stops past this many open elements. */
export const MAX_OPEN_ELEMENTS = 256;
/** UTF-16 units per parser write; reading stops at the end of a write. */
const CHUNK = 16 * 1024;

const DROPPED = new Set(
  "script style noscript template head title iframe svg canvas object embed".split(" "),
);
const BLOCK = new Set(
  (
    "address article aside blockquote br dd div dl dt fieldset figcaption figure footer form " +
    "h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tbody tfoot thead tr ul"
  ).split(" "),
);

function isHidden(attribs: Readonly<Record<string, string>>): boolean {
  if ("hidden" in attribs || attribs["aria-hidden"] === "true") return true;
  const style = (attribs.style ?? "").toLowerCase().replace(/\s+/g, "");
  return style.includes("display:none") || style.includes("visibility:hidden");
}

/**
 * The text of `html`, at most `maxBytes` UTF-8 bytes. `cut` says that visible
 * text did not fit, or that reading stopped past MAX_OPEN_ELEMENTS.
 */
export function htmlToText(html: string, maxBytes: number): { text: string; cut: boolean } {
  let open = 0;
  let dropped = 0;
  let text = "";
  let bytes = 0;
  let cut = false;
  // "", " ", "\n" or "\n\n": written only before the next visible character.
  let pending = "";

  const add = (data: string): void => {
    if (dropped > 0) return;
    for (const ch of data) {
      if (cut) return;
      if (/\s/.test(ch)) {
        if (pending === "") pending = " ";
        continue;
      }
      const next = text === "" ? ch : pending + ch;
      const width = Buffer.byteLength(next, "utf8");
      if (bytes + width > maxBytes) {
        cut = true;
        return;
      }
      text += next;
      bytes += width;
      pending = "";
    }
  };
  // A second break makes one blank line, except at a list item or a table row.
  const breakLine = (tag: string): void => {
    pending = pending.includes("\n") && tag !== "li" && tag !== "tr" ? "\n\n" : "\n";
  };

  const parser = new Parser({
    onopentag(tag, attribs) {
      open += 1;
      if (open > MAX_OPEN_ELEMENTS) cut = true;
      if (dropped > 0 || DROPPED.has(tag) || isHidden(attribs)) dropped += 1;
      else if (BLOCK.has(tag)) breakLine(tag);
      else if (tag === "td" || tag === "th") add(" ");
    },
    ontext: add,
    onclosetag(tag) {
      open -= 1;
      if (dropped > 0) dropped -= 1;
      else if (BLOCK.has(tag) && tag !== "br") breakLine(tag);
    },
  });
  for (let at = 0; at < html.length && !cut; ) {
    let end = at + CHUNK;
    // A chunk never ends between the halves of a surrogate pair.
    if (/[\ud800-\udbff]/.test(html.charAt(end - 1))) end += 1;
    parser.write(html.slice(at, end));
    at = end;
  }
  if (!cut) parser.end();
  return { text, cut };
}
