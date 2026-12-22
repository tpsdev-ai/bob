// bob#478: the broker's MIME decoder, over the Gmail API's message part tree.
// A test-time scan of src/ (test/shell/google-broker-imports-478.test.ts) flags
// direct import syntax that reaches this module from outside
// src/shell/google-broker/; indirect loading is outside the scan.
//
// An attachment, a part carrying an `attachmentId` (never fetched) and every
// non-text leaf yield `{filename, mimeType, size}` only, their bytes never
// decoded. Of a multipart/alternative one branch's text is kept: the first with
// plain text beyond whitespace, else the first with HTML, else the first with
// any text; the other branches' text leaves are listed. All mail text is
// untrusted input.
//
// A full decode refuses a message whose walked parts pass the depth or count
// bound, or whose text to decode passes the raw bound. Text past a budget is cut
// and the message carries `cut: true`; a cut can change what a message means.

import { htmlToText } from "./html-text.js";

export const MAX_MIME_DEPTH = 8;
export const MAX_MIME_PARTS = 64;
/** Most encoded text bytes decoded for one message; past it, RAW_TOO_LARGE (the broker answers DECODE_REFUSED). */
export const MAX_RAW_BYTES = 1024 * 1024;
/** A full decode refuses, before walking the parts, with fewer task bytes left. */
export const MIN_TURN_BYTES = 4 * 1024;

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

/** A text leaf; `text` is set once it is decoded. */
interface TextLeaf {
  readonly summary: PartSummary;
  readonly data: string;
  text?: string;
}

function declaredSize(body: Record<string, unknown>, data: string): number {
  const declared = body.size;
  if (typeof declared === "number" && Number.isInteger(declared) && declared >= 0) return declared;
  return Math.floor((data.replace(/=+$/, "").length * 3) / 4);
}

/** The longest start of `text` within `limit` UTF-8 bytes, ending on a whole code point. */
function cutToBytes(text: string, limit: number): string {
  return text.slice(0, new TextEncoder().encodeInto(text, new Uint8Array(limit)).read);
}

/**
 * Decode one message payload. `keepHeaders` names the top-level headers kept;
 * nothing else of the header block is retained. A `metadata` payload carries
 * headers only, so only they are read. With `readText` false a full payload
 * gives its headers and `parts`: no text leaf is decoded, kept or listed.
 */
export function decodeMessagePayload(
  payload: unknown,
  budget: DecodeBudget,
  keepHeaders: readonly string[],
  format: "metadata" | "full" = "full",
  readText = true,
): DecodedMessage {
  if (!isRecord(payload)) throw new DecodeRefusal("MALFORMED_PART");
  const headers: Record<string, string> = {};
  for (const name of keepHeaders) {
    const value = headerValue(payload, name);
    if (value !== undefined) headers[name] = value;
  }
  if (format !== "full") return { headers, text: "", parts: [], decodedBytes: 0 };
  if (budget.remainingBytes < MIN_TURN_BYTES) throw new DecodeRefusal("BUDGET_EXHAUSTED");

  const parts: PartSummary[] = [];
  let count = 0;
  let raw = 0;

  // Each leaf is decoded, and counted against the raw bound, at most once.
  const textOf = (leaf: TextLeaf): string => {
    if (leaf.text === undefined) {
      raw += leaf.data.length;
      if (raw > MAX_RAW_BYTES) throw new DecodeRefusal("RAW_TOO_LARGE");
      leaf.text = Buffer.from(leaf.data, "base64url").toString("utf8");
    }
    return leaf.text;
  };
  const isHtml = (leaf: TextLeaf) => leaf.summary.mimeType === "text/html";
  const isReadablePlain = (leaf: TextLeaf) =>
    leaf.summary.mimeType === "text/plain" && textOf(leaf).trim() !== "";

  // Returns the text leaves the message keeps from `part`, in order.
  const walk = (part: unknown, depth: number): TextLeaf[] => {
    if (depth > MAX_MIME_DEPTH) throw new DecodeRefusal("MIME_TOO_DEEP");
    count += 1;
    if (count > MAX_MIME_PARTS) throw new DecodeRefusal("MIME_TOO_MANY_PARTS");
    if (!isRecord(part)) throw new DecodeRefusal("MALFORMED_PART");
    const mimeType = typeof part.mimeType === "string" ? part.mimeType.toLowerCase() : "";
    const filename = typeof part.filename === "string" ? part.filename : "";
    const body = isRecord(part.body) ? part.body : {};
    if (body.attachmentId !== undefined) {
      parts.push({ filename, mimeType, size: declaredSize(body, "") });
      return [];
    }
    const disposition = (headerValue(part, "Content-Disposition") ?? "").trim().toLowerCase();
    const attachment = filename !== "" || disposition.startsWith("attachment");
    if (mimeType.startsWith("multipart/") && !attachment) {
      if (!Array.isArray(part.parts)) throw new DecodeRefusal("MALFORMED_PART");
      const branches = part.parts.map((child) => walk(child, depth + 1));
      if (mimeType !== "multipart/alternative" || !readText) return branches.flat();
      const chosen =
        branches.find((branch) => branch.some(isReadablePlain)) ??
        branches.find((branch) => branch.some(isHtml)) ??
        branches.find((branch) => branch.length > 0);
      for (const branch of branches) {
        if (branch !== chosen) parts.push(...branch.map((leaf) => leaf.summary));
      }
      return chosen ?? [];
    }
    const data = typeof body.data === "string" ? body.data : "";
    if (!BASE64URL.test(data)) throw new DecodeRefusal("MALFORMED_PART");
    // A final group of one symbol encodes no whole byte.
    if (data.replace(/=+$/, "").length % 4 === 1) throw new DecodeRefusal("MALFORMED_PART");
    const summary = { filename, mimeType, size: declaredSize(body, data) };
    if (!attachment && mimeType.startsWith("text/")) return [{ summary, data }];
    parts.push(summary);
    return [];
  };

  const leaves = walk(payload, 1);
  const limit = Math.min(budget.itemBytes, budget.remainingBytes);
  let text = "";
  let cut = false;
  for (const leaf of readText ? leaves : []) {
    const decoded = textOf(leaf);
    const next = isHtml(leaf) ? htmlToText(decoded, limit) : { text: decoded, cut: false };
    if (next.text !== "") text += (text === "" ? "" : "\n\n") + next.text;
    // Trailing whitespace goes at the end, so it does not count as text left out.
    cut = next.cut || Buffer.byteLength(text.trimEnd(), "utf8") > limit;
    if (cut) break;
  }
  text = cutToBytes(text, limit).trimEnd();
  const decodedBytes = Buffer.byteLength(text, "utf8");
  return { headers, text, parts, decodedBytes, ...(cut ? { cut } : {}) };
}
