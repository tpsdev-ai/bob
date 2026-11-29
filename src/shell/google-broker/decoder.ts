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
// decoded; the rest of the message still decodes. In full-format decoding, a
// tree past the depth or part-count bound, or text past a budget, refuses the
// message; a metadata read returns headers only and is not walked.

export const MAX_MIME_DEPTH = 8;
export const MAX_MIME_PARTS = 64;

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
}

export type DecodeRefusalCode =
  | "MIME_TOO_DEEP"
  | "MIME_TOO_MANY_PARTS"
  | "DECODED_TOO_LARGE"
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
  /** Most decoded bytes one message may keep. */
  readonly itemBytes: number;
  /** Decoded bytes left in the task. */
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
  const limit = Math.min(budget.itemBytes, budget.remainingBytes);
  let used = 0;
  let count = 0;
  let text = "";
  const parts: PartSummary[] = [];
  const headers: Record<string, string> = {};
  for (const name of keepHeaders) {
    const value = headerValue(payload, name);
    if (value === undefined) continue;
    used += Buffer.byteLength(value, "utf8");
    if (used > limit) throw new DecodeRefusal("DECODED_TOO_LARGE");
    headers[name] = value;
  }

  const walk = (part: unknown, depth: number): void => {
    if (depth > MAX_MIME_DEPTH) throw new DecodeRefusal("MIME_TOO_DEEP");
    count += 1;
    if (count > MAX_MIME_PARTS) throw new DecodeRefusal("MIME_TOO_MANY_PARTS");
    if (!isRecord(part)) throw new DecodeRefusal("MALFORMED_PART");
    const mimeType = typeof part.mimeType === "string" ? part.mimeType.toLowerCase() : "";
    const filename = typeof part.filename === "string" ? part.filename : "";
    const body = isRecord(part.body) ? part.body : {};
    // Content stored outside the message: metadata only, never decoded or fetched.
    if (body.attachmentId !== undefined) {
      const declared = body.size;
      const size =
        typeof declared === "number" && Number.isInteger(declared) && declared >= 0 ? declared : 0;
      parts.push({ filename, mimeType, size });
      return;
    }
    // An attachment is metadata only, a multipart one included: its children are not read.
    const disposition = (headerValue(part, "Content-Disposition") ?? "").trim().toLowerCase();
    const attachment = filename !== "" || disposition.startsWith("attachment");
    if (mimeType.startsWith("multipart/") && !attachment) {
      if (!Array.isArray(part.parts)) throw new DecodeRefusal("MALFORMED_PART");
      for (const child of part.parts) walk(child, depth + 1);
      return;
    }
    const data = typeof body.data === "string" ? body.data : "";
    if (!BASE64URL.test(data)) throw new DecodeRefusal("MALFORMED_PART");
    // A final group of one symbol encodes no whole byte.
    if (data.replace(/=+$/, "").length % 4 === 1) throw new DecodeRefusal("MALFORMED_PART");
    if (attachment || !mimeType.startsWith("text/")) {
      const declared = body.size;
      const size =
        typeof declared === "number" && Number.isInteger(declared) && declared >= 0
          ? declared
          : Math.floor((data.replace(/=+$/, "").length * 3) / 4);
      parts.push({ filename, mimeType, size });
      return;
    }
    // Bound before decoding: base64 decodes to at most 3/4 of its length.
    if (used + Math.floor((data.length * 3) / 4) > limit + 3) {
      throw new DecodeRefusal("DECODED_TOO_LARGE");
    }
    // Count the text that is kept: invalid UTF-8 becomes wider replacement characters.
    const decoded = Buffer.from(data, "base64url").toString("utf8");
    used += Buffer.byteLength(decoded, "utf8");
    if (used > limit) throw new DecodeRefusal("DECODED_TOO_LARGE");
    text += decoded;
  };

  if (format === "full") walk(payload, 1);
  return { headers, text, parts, decodedBytes: used };
}
