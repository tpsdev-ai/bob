// The extractor (bob#245 — web spec v3, slice R1b): the content types the fetch
// core accepts, the text it returns for each, and the text limit.
//
// TYPES. HTML, plain text, Markdown, JSON, XML and the RSS/Atom types. Anything
// else is refused by the caller, naming the type (fetch.ts).
//
// TEXT. HTML is parsed with htmlparser2 (exactly pinned in package.json) and
// walked: script, style, noscript, template, head, iframe, svg, canvas, object
// and embed subtrees are dropped, an element that is hidden (the `hidden`
// attribute, `display: none`, `visibility: hidden`, `aria-hidden="true"`) is
// dropped with its subtree, only the tags in BLOCK_TAGS add line breaks, and a
// link is kept inline as `text (resolved url)` when its href resolves against
// the page URL (otherwise its text alone is kept). Every other allowed type is
// decoded as UTF-8 and trimmed: the core does not restructure JSON, XML, RSS
// or Markdown.
//
// LIMIT. truncateText cuts to the character limit the caller resolved (the
// operator's ceiling, or a lower value the model asked for) and says whether it
// cut. It never ends on half of a surrogate pair.

import { ElementType, parseDocument } from "htmlparser2";
import { extractUrls } from "./provenance.js";

// The subset of htmlparser2's parsed node shape this file walks. Declared here
// rather than imported from domhandler (htmlparser2's own dependency, which
// this package does not depend on directly): the walker reads only these
// fields, and the parse is cast to this shape once.
interface HtmlNode {
  type: string;
  name: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: HtmlNode[];
}

// The allowed media types, lowercased, without parameters.
export const ALLOWED_CONTENT_TYPES: readonly string[] = Object.freeze([
  "text/html",
  "text/plain",
  "text/markdown",
  "application/json",
  "application/xml",
  "text/xml",
  "application/rss+xml",
  "application/atom+xml",
]);

// The media type of a content-type header value: lowercased, parameters
// (charset and the rest) dropped. Undefined when the value is absent or empty.
export function mediaTypeOf(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const media = value.split(";")[0].trim().toLowerCase();
  return media === "" ? undefined : media;
}

export function allowedContentType(media: string): boolean {
  return ALLOWED_CONTENT_TYPES.includes(media);
}

// Subtrees whose text is never returned.
const DROPPED_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "head",
  "iframe",
  "svg",
  "canvas",
  "object",
  "embed",
]);

// Elements that end the line they are on.
const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

function isHidden(element: HtmlNode): boolean {
  const attribs = element.attribs ?? {};
  if ("hidden" in attribs) return true;
  if (attribs["aria-hidden"] === "true") return true;
  const style = (attribs.style ?? "").toLowerCase().replace(/\s+/g, "");
  return style.includes("display:none") || style.includes("visibility:hidden");
}

// Walk a subtree with an explicit stack of frames instead of recursion: the
// page decides how deep its tags nest, so a call per level would overflow the
// call stack. `visit` runs for each visible child in document order; returning
// true descends into a tag child (text and CDATA are never descended). `exit`
// runs when a tag's whole subtree is done, after its descendants (never for
// the root or non-tag nodes).
function walkSubtree(
  element: HtmlNode,
  visit: (child: HtmlNode) => boolean,
  exit?: (node: HtmlNode) => void,
): void {
  const stack: Array<{ node: HtmlNode; index: number }> = [{ node: element, index: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const children = frame.node.children ?? [];
    if (frame.index >= children.length) {
      stack.pop();
      if (exit !== undefined && frame.node.type === ElementType.Tag) exit(frame.node);
      continue;
    }
    const child = children[frame.index++];
    if (child.type === ElementType.Text || child.type === ElementType.CDATA) {
      visit(child);
      continue;
    }
    if (child.type !== ElementType.Tag) continue;
    const tag = child.name.toLowerCase();
    if (DROPPED_TAGS.has(tag) || isHidden(child)) continue;
    if (visit(child)) stack.push({ node: child, index: 0 });
  }
}

function textOf(element: HtmlNode): string {
  const parts: string[] = [];
  walkSubtree(element, (child) => {
    if (child.type === ElementType.Text || child.type === ElementType.CDATA) {
      parts.push(child.data ?? "");
      return false;
    }
    return true;
  });
  return parts.join("");
}

// Resolve a link against the page it appeared on. A link that cannot be
// resolved is dropped (the text stays).
function resolveLink(href: string | undefined, baseUrl: string): string | undefined {
  if (href === undefined) return undefined;
  try {
    return new URL(href, baseUrl).href;
  } catch {
    return undefined;
  }
}

function htmlToDocument(html: string, baseUrl: string): ExtractedDocument {
  const document = parseDocument(html) as unknown as HtmlNode;
  const parts: string[] = [];
  const resolvedLinks: string[] = [];

  walkSubtree(
    document,
    (child) => {
      if (child.type === ElementType.Text || child.type === ElementType.CDATA) {
        parts.push(child.data ?? "");
        return false;
      }
      const tag = child.name.toLowerCase();
      if (tag === "a") {
        const text = textOf(child);
        const resolved = resolveLink(child.attribs?.href, baseUrl);
        if (resolved !== undefined) resolvedLinks.push(resolved);
        parts.push(resolved === undefined ? text : `${text} (${resolved})`);
        return false;
      }
      const block = BLOCK_TAGS.has(tag);
      if (block) parts.push("\n");
      return true;
    },
    (node) => {
      if (BLOCK_TAGS.has(node.name.toLowerCase())) parts.push("\n");
    },
  );

  // Join, then trim every line and collapse the blank ones.
  const lines = parts
    .join("")
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t\f\v\u00a0]+/g, " ").trim());
  const kept: string[] = [];
  for (const line of lines) {
    if (line === "" && (kept.length === 0 || kept[kept.length - 1] === "")) continue;
    kept.push(line);
  }
  while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
  return { text: kept.join("\n"), links: absoluteHttpLinks(resolvedLinks) };
}

// The complete absolute http(s) links in a set of resolved hrefs, fragment
// stripped and de-duplicated in first-seen order.
function absoluteHttpLinks(hrefs: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const href of hrefs) {
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    url.hash = "";
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    out.push(url.href);
  }
  return out;
}

// A document's returned text and recorded URLs.
export interface ExtractedDocument {
  text: string;
  // Retained, resolvable HTTP(S) anchors for HTML; scanned absolute URLs for
  // other media. Extracted before display-text truncation.
  links: string[];
}

// The text of an allowed body and the links it carries. `media` has already
// passed allowedContentType.
export function extractDocument(media: string, body: string, baseUrl: string): ExtractedDocument {
  if (media === "text/html") return htmlToDocument(body, baseUrl);
  return { text: body.trim(), links: extractUrls(body) };
}

// The text of an allowed body. `media` has already passed allowedContentType.
export function extractText(media: string, body: string, baseUrl: string): string {
  return extractDocument(media, body, baseUrl).text;
}

export interface TruncatedText {
  text: string;
  truncated: boolean;
}

// Cut to `maxChars` characters, saying whether anything was cut. Never ends on
// the high half of a surrogate pair.
export function truncateText(text: string, maxChars: number): TruncatedText {
  if (text.length <= maxChars) return { text, truncated: false };
  let cut = text.slice(0, maxChars);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { text: cut, truncated: true };
}
