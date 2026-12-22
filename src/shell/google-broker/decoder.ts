// bob#478: the broker's MIME decoder, over the Gmail API's message part tree.
// A test-time scan of src/ (test/shell/google-broker-imports-478.test.ts), a
// review guard and not a runtime boundary, flags direct import syntax that
// reaches this module from outside src/shell/google-broker/. Indirect loading,
// such as an aliased `require` or `createRequire`, is outside the scan.
//
// Text parts are decoded within the per-item and task budgets; an attachment
// (a filename or `Content-Disposition: attachment`), a part carrying an
// `attachmentId` (content stored outside the message, never fetched) and every
// non-text leaf part yield `{filename, mimeType, size}` only, their bytes never
// decoded. In a multipart/alternative the plain part is kept when it holds more
// than whitespace; the HTML part is then listed and not decoded. Otherwise the
// HTML part is reduced to text. HTML is reduced, not sanitised; all mail text is
// untrusted input. In full-format decoding, a tree past the depth or part-count
// bound, or a message whose encoded text parts pass the raw bound, refuses the
// message; text past a budget is cut and the message carries `cut: true`.

export const MAX_MIME_DEPTH = 8;
export const MAX_MIME_PARTS = 64;
/** Most encoded text bytes one message may decode (sum of the chosen leaves). */
export const MAX_RAW_BYTES = 1024 * 1024;
/** Least turn bytes left before any part is decoded. */
export const MIN_TURN_BYTES = 4 * 1024;
/** An appended link address keeps at most this many characters. */
const MAX_ADDRESS_CHARS = 300;

export interface PartSummary {
  readonly filename: string;
  readonly mimeType: string;
  readonly size: number;
}

export interface DecodedMessage {
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
  readonly parts: readonly PartSummary[];
  readonly decodedBytes: number;
  readonly cut?: true;
}

export type DecodeRefusalCode =
  | "MIME_TOO_DEEP"
  | "MIME_TOO_MANY_PARTS"
  | "RAW_TOO_LARGE"
  | "BUDGET_EXHAUSTED"
  | "MALFORMED_PART";

export class DecodeRefusal extends Error {
  readonly code: DecodeRefusalCode;
  constructor(code: DecodeRefusalCode) {
    super(`bob: the broker's decoder refused a message (${code})`);
    this.name = "DecodeRefusal";
    this.code = code;
  }
}

export interface DecodeBudget {
  /** Most kept text bytes one message may hold. */
  readonly itemBytes: number;
  /** Kept text bytes left in the task. */
  readonly remainingBytes: number;
}

const BASE64URL = /^[A-Za-z0-9_-]*={0,2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function headerValue(part: Record<string, unknown>, name: string): string | undefined {
  if (!Array.isArray(part.headers)) return undefined;
  for (const h of part.headers) {
    if (isRecord(h) && typeof h.name === "string" && h.name.toLowerCase() === name.toLowerCase()) {
      return typeof h.value === "string" ? h.value : undefined;
    }
  }
  return undefined;
}

/** UTF-8 length of one code point. */
function utf8Length(cp: number): number {
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

/**
 * A text buffer that stops at a byte limit on a code-point boundary. An
 * atomic push (a whole suffix) is taken in full or not at all.
 */
class KeptText {
  private readonly chunks: string[] = [];
  private trailingNewlines = 0;
  last = "";
  bytes = 0;
  stopped = false;
  constructor(private readonly limit: number) {}

  private append(chunk: string, width: number): boolean {
    if (this.bytes + width > this.limit) {
      this.stopped = true;
      return false;
    }
    this.chunks.push(chunk);
    this.bytes += width;
    this.last = chunk.endsWith("\n") ? "\n" : chunk.slice(-1) || this.last;
    if (chunk.endsWith("\n")) {
      let run = 0;
      for (let k = chunk.length - 1; k >= 0 && chunk[k] === "\n"; k -= 1) run += 1;
      this.trailingNewlines += run;
    } else {
      this.trailingNewlines = 0;
    }
    return true;
  }

  push(chunk: string): boolean {
    for (const ch of chunk) {
      if (this.stopped) return false;
      this.append(ch, utf8Length(ch.codePointAt(0) ?? 0));
    }
    return !this.stopped;
  }

  pushAtomic(chunk: string): boolean {
    if (this.stopped) return false;
    return this.append(chunk, Buffer.byteLength(chunk, "utf8"));
  }

  /** A line break; a run of blank lines collapses to one. */
  lineBreak(): void {
    if (this.stopped || this.bytes === 0) return;
    const want = Math.min(this.trailingNewlines + 1, 2);
    while (this.trailingNewlines < want && !this.stopped) this.append("\n", 1);
  }

  value(): string {
    return this.chunks.join("");
  }
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  hellip: "\u2026",
  mdash: "\u2014",
  ndash: "\u2013",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  laquo: "\u00ab",
  raquo: "\u00bb",
  times: "\u00d7",
  divide: "\u00f7",
  deg: "\u00b0",
  middot: "\u00b7",
  bull: "\u2022",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  sect: "\u00a7",
  para: "\u00b6",
  plusmn: "\u00b1",
  frac12: "\u00bd",
  frac14: "\u00bc",
  frac34: "\u00be",
  sup2: "\u00b2",
  sup3: "\u00b3",
  micro: "\u00b5",
  permil: "\u2030",
  larr: "\u2190",
  uarr: "\u2191",
  rarr: "\u2192",
  darr: "\u2193",
  harr: "\u2194",
  spades: "\u2660",
  clubs: "\u2663",
  hearts: "\u2665",
  diams: "\u2666",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  zwnj: "\u200c",
  zwj: "\u200d",
  shy: "\u00ad",
  iexcl: "\u00a1",
  iquest: "\u00bf",
  szlig: "\u00df",
  agrave: "\u00e0",
  aacute: "\u00e1",
  eacute: "\u00e9",
  egrave: "\u00e8",
  uuml: "\u00fc",
  ouml: "\u00f6",
  auml: "\u00e4",
  ccedil: "\u00e7",
  ntilde: "\u00f1",
};

function validCodePoint(cp: number): boolean {
  return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff);
}

/** One entity at `i` (a `&`). Returns the text and the index past it, or null. */
function decodeEntity(html: string, i: number): { text: string; next: number } | null {
  const semi = html.indexOf(";", i + 1);
  if (semi < 0 || semi - i > 12) return null;
  const body = html.slice(i + 1, semi);
  if (body.startsWith("#")) {
    const digits = body.slice(1);
    const hex = digits.startsWith("x") || digits.startsWith("X");
    const number = Number.parseInt(hex ? digits.slice(1) : digits, hex ? 16 : 10);
    if (!Number.isInteger(number) || !validCodePoint(number)) return null;
    return { text: String.fromCodePoint(number), next: semi + 1 };
  }
  const named = NAMED_ENTITIES[body];
  return named === undefined ? null : { text: named, next: semi + 1 };
}

const BLOCK_ELEMENTS = new Set([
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

const RAW_TEXT_ELEMENTS = new Set(["script", "style", "head", "title", "template"]);

interface Tag {
  readonly name: string;
  readonly href: string | null;
  readonly end: number;
}

/**
 * Read a tag at `i` (a `<`). Quoted attribute values may hold `>`; an
 * unterminated tag ends at EOF.
 */
function readTag(html: string, i: number): Tag {
  let j = i + 1;
  while (j < html.length && /[A-Za-z0-9]/.test(html[j] as string)) j += 1;
  const name = html.slice(i + 1, j).toLowerCase();
  let href: string | null = null;
  while (j < html.length) {
    const ch = html[j] as string;
    if (ch === ">") return { name, href, end: j + 1 };
    if (ch === '"' || ch === "'") {
      const close = html.indexOf(ch, j + 1);
      j = close < 0 ? html.length : close + 1;
      continue;
    }
    if (/[A-Za-z_:]/.test(ch)) {
      let k = j;
      while (k < html.length && !/[\s=>/]/.test(html[k] as string)) k += 1;
      const attribute = html.slice(j, k).toLowerCase();
      j = k;
      while (j < html.length && /\s/.test(html[j] as string)) j += 1;
      if (html[j] !== "=") continue;
      j += 1;
      while (j < html.length && /\s/.test(html[j] as string)) j += 1;
      let value: string;
      const quote = html[j];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, j + 1);
        value = html.slice(j + 1, close < 0 ? html.length : close);
        j = close < 0 ? html.length : close + 1;
      } else {
        const start = j;
        while (j < html.length && !/[\s>]/.test(html[j] as string)) j += 1;
        value = html.slice(start, j);
      }
      if (attribute === "href") href = value;
      continue;
    }
    j += 1;
  }
  return { name, href, end: html.length };
}

/** Skip a raw-text element's content, up to and including its closing tag. */
function skipRawText(html: string, from: number, name: string): number {
  let j = from;
  while (j < html.length) {
    const at = html.indexOf("<", j);
    if (at < 0) return html.length;
    if (html[at + 1] === "/" && html.slice(at + 2, at + 2 + name.length).toLowerCase() === name) {
      const end = html.indexOf(">", at);
      return end < 0 ? html.length : end + 1;
    }
    j = at + 1;
  }
  return html.length;
}

function decodeEntities(value: string): string {
  let out = "";
  let i = 0;
  while (i < value.length) {
    if (value[i] === "&") {
      const entity = decodeEntity(value, i);
      if (entity !== null) {
        out += entity.text;
        i = entity.next;
        continue;
      }
    }
    out += value[i];
    i += 1;
  }
  return out;
}

function closingName(html: string, i: number): { name: string; end: number } {
  let j = i + 2;
  const start = j;
  while (j < html.length && !/[\s>]/.test(html[j] as string)) j += 1;
  const name = html.slice(start, j).toLowerCase();
  const end = html.indexOf(">", j);
  return { name, end: end < 0 ? html.length : end + 1 };
}

function addressSuffix(visible: string, href: string | null): string {
  if (href === null) return "";
  const address = decodeEntities(href).trim();
  if (address === "" || address === visible) return "";
  const lower = address.toLowerCase();
  if (
    !lower.startsWith("http://") &&
    !lower.startsWith("https://") &&
    !lower.startsWith("mailto:")
  ) {
    return "";
  }
  const kept = Array.from(address).slice(0, MAX_ADDRESS_CHARS).join("");
  return ` (${kept})`;
}

/**
 * Reduce HTML to text in one pass, with explicit states: text, tag (quoted
 * attributes), comment, and the raw-text elements. Nothing is fetched and
 * hidden text is not detected.
 */
export function htmlToText(html: string, limit: number): { text: string; cut: boolean } {
  const out = new KeptText(limit);
  let i = 0;
  let linkVisible = "";
  let linkHref: string | null = null;
  let linkOpen = false;
  let pendingSpace = false;
  const emit = (ch: string): void => {
    if (pendingSpace) {
      pendingSpace = false;
      if (out.last !== "" && out.last !== "\n") {
        if (linkOpen) linkVisible += " ";
        out.push(" ");
      }
    }
    if (linkOpen) linkVisible += ch;
    out.push(ch);
  };
  const closeLink = (): void => {
    if (!linkOpen) return;
    linkOpen = false;
    pendingSpace = false;
    out.pushAtomic(addressSuffix(linkVisible.trim(), linkHref));
    linkVisible = "";
    linkHref = null;
  };
  while (i < html.length && !out.stopped) {
    const ch = html[i] as string;
    if (ch === "<") {
      if (html.startsWith("<!--", i)) {
        const end = html.indexOf("-->", i + 4);
        i = end < 0 ? html.length : end + 3;
        continue;
      }
      if (html[i + 1] === "!" || html[i + 1] === "?") {
        const end = html.indexOf(">", i + 2);
        i = end < 0 ? html.length : end + 1;
        continue;
      }
      if (html[i + 1] === "/") {
        const closing = closingName(html, i);
        if (closing.name === "a") closeLink();
        else if (BLOCK_ELEMENTS.has(closing.name)) {
          pendingSpace = false;
          out.lineBreak();
        }
        i = closing.end;
        continue;
      }
      if (html[i + 1] !== undefined && /[A-Za-z]/.test(html[i + 1] as string)) {
        const tag = readTag(html, i);
        i = tag.end;
        if (RAW_TEXT_ELEMENTS.has(tag.name)) {
          i = skipRawText(html, i, tag.name);
          continue;
        }
        if (BLOCK_ELEMENTS.has(tag.name)) {
          pendingSpace = false;
          out.lineBreak();
        }
        if (tag.name === "a") {
          linkOpen = true;
          linkVisible = "";
          linkHref = tag.href;
        }
        continue;
      }
      emit("<");
      i += 1;
      continue;
    }
    if (ch === "&") {
      const entity = decodeEntity(html, i);
      if (entity !== null) {
        for (const part of entity.text) emit(part);
        i = entity.next;
        continue;
      }
    }
    if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t" || ch === "\f") {
      pendingSpace = true;
      i += 1;
      continue;
    }
    emit(ch);
    i += 1;
  }
  closeLink();
  let text = out.value();
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1] as string)) end -= 1;
  text = text.slice(0, end);
  return { text, cut: out.stopped };
}

interface Candidate {
  readonly filename: string;
  readonly mimeType: string;
  readonly size: number;
  readonly data: string;
  readonly html: boolean;
}

function declaredSize(body: Record<string, unknown>, data: string): number {
  const declared = body.size;
  if (typeof declared === "number" && Number.isInteger(declared) && declared >= 0) return declared;
  return Math.floor((data.replace(/=+$/, "").length * 3) / 4);
}

/**
 * Decode one message payload. `keepHeaders` names the top-level headers kept;
 * nothing else of the header block is retained. A `metadata` payload carries
 * headers only, so only they are read.
 */
export function decodeMessagePayload(
  payload: unknown,
  budget: DecodeBudget,
  keepHeaders: readonly string[],
  format: "metadata" | "full" = "full",
): DecodedMessage {
  if (!isRecord(payload)) throw new DecodeRefusal("MALFORMED_PART");
  const headers: Record<string, string> = {};
  for (const name of keepHeaders) {
    const value = headerValue(payload, name);
    if (value !== undefined) headers[name] = value;
  }
  if (format !== "full") return { headers, text: "", parts: [], decodedBytes: 0 };
  if (budget.remainingBytes < MIN_TURN_BYTES) throw new DecodeRefusal("BUDGET_EXHAUSTED");

  const limit = Math.min(budget.itemBytes, budget.remainingBytes);
  const leaves: Candidate[] = [];
  const parts: PartSummary[] = [];
  let count = 0;

  // Collects leaves to decode; a candidate the caller lists is not decoded.
  const walk = (part: unknown, depth: number): Candidate | undefined => {
    if (depth > MAX_MIME_DEPTH) throw new DecodeRefusal("MIME_TOO_DEEP");
    count += 1;
    if (count > MAX_MIME_PARTS) throw new DecodeRefusal("MIME_TOO_MANY_PARTS");
    if (!isRecord(part)) throw new DecodeRefusal("MALFORMED_PART");
    const mimeType = typeof part.mimeType === "string" ? part.mimeType.toLowerCase() : "";
    const filename = typeof part.filename === "string" ? part.filename : "";
    const body = isRecord(part.body) ? part.body : {};
    if (body.attachmentId !== undefined) {
      parts.push({ filename, mimeType, size: declaredSize(body, "") });
      return undefined;
    }
    const disposition = (headerValue(part, "Content-Disposition") ?? "").trim().toLowerCase();
    const attachment = filename !== "" || disposition.startsWith("attachment");
    if (mimeType.startsWith("multipart/") && !attachment) {
      if (!Array.isArray(part.parts)) throw new DecodeRefusal("MALFORMED_PART");
      if (mimeType !== "multipart/alternative") {
        for (const child of part.parts) {
          const leaf = walk(child, depth + 1);
          if (leaf !== undefined) leaves.push(leaf);
        }
        return undefined;
      }
      const candidates: Candidate[] = [];
      for (const child of part.parts) {
        const leaf = walk(child, depth + 1);
        if (leaf !== undefined) candidates.push(leaf);
      }
      let chosen: Candidate | undefined;
      let previewed = 0;
      for (const candidate of candidates) {
        if (candidate.mimeType !== "text/plain") continue;
        previewed += candidate.data.length;
        if (previewed > MAX_RAW_BYTES) throw new DecodeRefusal("RAW_TOO_LARGE");
        // More than whitespace: the plain part is kept and the HTML listed.
        if (Buffer.from(candidate.data, "base64url").toString("utf8").trim() !== "") {
          chosen = candidate;
          break;
        }
      }
      if (chosen === undefined) {
        chosen = candidates.find((candidate) => candidate.mimeType === "text/html");
      }
      for (const candidate of candidates) {
        if (candidate === chosen) continue;
        parts.push({
          filename: candidate.filename,
          mimeType: candidate.mimeType,
          size: candidate.size,
        });
      }
      return chosen;
    }
    const data = typeof body.data === "string" ? body.data : "";
    if (!BASE64URL.test(data)) throw new DecodeRefusal("MALFORMED_PART");
    // A final group of one symbol encodes no whole byte.
    if (data.replace(/=+$/, "").length % 4 === 1) throw new DecodeRefusal("MALFORMED_PART");
    if (attachment || !mimeType.startsWith("text/")) {
      parts.push({ filename, mimeType, size: declaredSize(body, data) });
      return undefined;
    }
    return {
      filename,
      mimeType,
      size: declaredSize(body, data),
      data,
      html: mimeType === "text/html",
    };
  };

  const root = walk(payload, 1);
  if (root !== undefined) leaves.push(root);

  const out = new KeptText(limit);
  let seen = 0;
  for (const leaf of leaves) {
    seen += leaf.data.length;
    if (seen > MAX_RAW_BYTES) throw new DecodeRefusal("RAW_TOO_LARGE");
    if (out.bytes > 0 && !out.pushAtomic("\n\n")) break;
    const decoded = Buffer.from(leaf.data, "base64url").toString("utf8");
    if (leaf.html) {
      const reduced = htmlToText(decoded, limit - out.bytes);
      if (!out.pushAtomic(reduced.text) || reduced.cut) out.stopped = true;
    } else {
      out.push(decoded);
    }
    if (out.stopped) break;
  }
  let text = out.value();
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1] as string)) end -= 1;
  text = text.slice(0, end);
  const decodedBytes = Buffer.byteLength(text, "utf8");
  return {
    headers,
    text,
    parts,
    decodedBytes,
    ...(out.stopped ? { cut: true as const } : {}),
  };
}
