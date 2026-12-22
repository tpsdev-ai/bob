// bob#478 stage 1: the broker's MIME decoder fixtures (the design's round-5 security review, §3(e):
// the decoder stays in stage 1 because these fixtures are in the denial matrix;
// the import-boundary half is google-broker-imports-478.test.ts).

import { describe, expect, it } from "bun:test";
import {
  DecodeRefusal,
  decodeMessagePayload,
  MAX_MIME_DEPTH,
  MAX_MIME_PARTS,
} from "../../src/shell/google-broker/decoder.js";
import { TASK_MAXIMA } from "../../src/shell/google-broker/policy.js";
import { b64url } from "./google-fake-478.js";

const BUDGET = { itemBytes: TASK_MAXIMA.itemBytes, remainingBytes: TASK_MAXIMA.decodedBytes };
const HEADERS = ["From", "To", "Subject", "Date"];

const text = (body: string) => ({
  mimeType: "text/plain",
  filename: "",
  body: { size: body.length, data: b64url(body) },
});

function refusal(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof DecodeRefusal) return err.code;
    throw err;
  }
  return undefined;
}

describe("bob#478 decoder fixtures", () => {
  it("an attachmentId part yields {filename, mimeType, size} only, and the rest of the message still decodes", () => {
    const decoded = decodeMessagePayload(
      {
        mimeType: "multipart/mixed",
        parts: [
          text("hello"),
          {
            mimeType: "application/pdf",
            filename: "a.pdf",
            body: { size: 9000, attachmentId: "ANGjdJ8" },
          },
          // A text part whose content is stored outside the message: never fetched.
          { mimeType: "text/plain", filename: "", body: { size: 9, attachmentId: "x" } },
          text(" world"),
        ],
      },
      BUDGET,
      HEADERS,
    );
    expect(decoded.text).toBe("hello\n\n world");
    expect(decoded.parts).toEqual([
      { filename: "a.pdf", mimeType: "application/pdf", size: 9000 },
      { filename: "", mimeType: "text/plain", size: 9 },
    ]);
    expect(JSON.stringify(decoded)).not.toContain("ANGjdJ8");
  });

  it("attachment-disposition and non-text parts yield {filename, mimeType, size} only", () => {
    const decoded = decodeMessagePayload(
      {
        mimeType: "multipart/mixed",
        headers: [
          { name: "Subject", value: "the subject" },
          { name: "X-Internal", value: "never kept" },
        ],
        parts: [
          text("visible text"),
          // A text part sent as an attachment: metadata only, by its disposition.
          {
            mimeType: "text/plain",
            filename: "",
            headers: [{ name: "Content-Disposition", value: "attachment; filename=notes.txt" }],
            body: { size: 13, data: b64url("attached-text") },
          },
          {
            mimeType: "text/csv",
            filename: "sheet.csv",
            body: { size: 12, data: b64url("named-csv,1") },
          },
          { mimeType: "image/png", filename: "", body: { size: 4, data: b64url("\x89PNG") } },
          {
            mimeType: "application/octet-stream",
            filename: "",
            body: { size: 7, data: b64url("binary!") },
          },
        ],
      },
      BUDGET,
      HEADERS,
    );
    expect(decoded.text).toBe("visible text");
    expect(decoded.headers).toEqual({ Subject: "the subject" });
    expect(decoded.parts).toEqual([
      { filename: "", mimeType: "text/plain", size: 13 },
      { filename: "sheet.csv", mimeType: "text/csv", size: 12 },
      { filename: "", mimeType: "image/png", size: 4 },
      { filename: "", mimeType: "application/octet-stream", size: 7 },
    ]);
    for (const part of decoded.parts)
      expect(Object.keys(part).sort()).toEqual(["filename", "mimeType", "size"]);
    const all = JSON.stringify(decoded);
    for (const absent of ["attached-text", "named-csv", "PNG", "binary!", "never kept"]) {
      expect(all).not.toContain(absent);
    }
  });

  it("an attached multipart part is metadata only: its children are not read", () => {
    const decoded = decodeMessagePayload(
      {
        mimeType: "multipart/mixed",
        parts: [
          text("outer"),
          {
            mimeType: "multipart/alternative",
            filename: "forwarded.eml",
            body: { size: 120 },
            parts: [text("inner-secret")],
          },
          {
            mimeType: "multipart/related",
            filename: "",
            headers: [{ name: "Content-Disposition", value: "attachment" }],
            body: { size: 30 },
            parts: [text("inner-two")],
          },
        ],
      },
      BUDGET,
      HEADERS,
    );
    expect(decoded.text).toBe("outer");
    expect(decoded.parts).toEqual([
      { filename: "forwarded.eml", mimeType: "multipart/alternative", size: 120 },
      { filename: "", mimeType: "multipart/related", size: 30 },
    ]);
  });

  it("a 64 KiB attachment yields metadata only", () => {
    const bytes = Buffer.alloc(64 * 1024, 0x42);
    const decoded = decodeMessagePayload(
      {
        mimeType: "multipart/mixed",
        parts: [
          text("short note"),
          {
            mimeType: "application/zip",
            filename: "bundle.zip",
            body: { size: bytes.length, data: b64url(bytes) },
          },
        ],
      },
      BUDGET,
      HEADERS,
    );
    expect(decoded.parts).toEqual([
      { filename: "bundle.zip", mimeType: "application/zip", size: 65536 },
    ]);
    expect(decoded.text).toBe("short note");
    expect(decoded.decodedBytes).toBe("short note".length);
  });

  it("nested multipart past the depth bound fails closed; at the bound it decodes", () => {
    const nest = (levels: number): unknown =>
      levels === 1 ? text("deep") : { mimeType: "multipart/mixed", parts: [nest(levels - 1)] };
    expect(decodeMessagePayload(nest(MAX_MIME_DEPTH), BUDGET, HEADERS).text).toBe("deep");
    expect(refusal(() => decodeMessagePayload(nest(MAX_MIME_DEPTH + 1), BUDGET, HEADERS))).toBe(
      "MIME_TOO_DEEP",
    );
  });

  it("a tree of exactly MAX_MIME_PARTS parts (the container counts) decodes; one more refuses", () => {
    const tree = (parts: number) => ({
      mimeType: "multipart/mixed",
      parts: Array.from({ length: parts - 1 }, () => text("x")),
    });
    expect(decodeMessagePayload(tree(MAX_MIME_PARTS), BUDGET, HEADERS).text).toBe(
      Array.from({ length: MAX_MIME_PARTS - 1 }, () => "x").join("\n\n"),
    );
    expect(refusal(() => decodeMessagePayload(tree(MAX_MIME_PARTS + 1), BUDGET, HEADERS))).toBe(
      "MIME_TOO_MANY_PARTS",
    );
  });

  it("text past the per-item bound is cut there; a full decode with under 4 KiB left refuses", () => {
    const big = "x".repeat(TASK_MAXIMA.itemBytes + 1);
    const cut = decodeMessagePayload(text(big), BUDGET, HEADERS);
    expect(cut.text.length).toBe(TASK_MAXIMA.itemBytes);
    expect(cut.cut).toBe(true);
    expect(cut.decodedBytes).toBe(TASK_MAXIMA.itemBytes);
    expect(
      refusal(() =>
        decodeMessagePayload(
          text("x".repeat(100)),
          { itemBytes: 1000, remainingBytes: 99 },
          HEADERS,
        ),
      ),
    ).toBe("BUDGET_EXHAUSTED");
    const exact = decodeMessagePayload(text("x".repeat(TASK_MAXIMA.itemBytes)), BUDGET, HEADERS);
    expect(exact.text.length).toBe(TASK_MAXIMA.itemBytes);
    expect(exact.cut).toBeUndefined();
  });

  it("a base64url body with an incomplete final group refuses; padded and unpadded whole groups decode", () => {
    expect(
      refusal(() =>
        decodeMessagePayload(
          { mimeType: "text/plain", body: { data: "aGVsbG8AA" } },
          BUDGET,
          HEADERS,
        ),
      ),
    ).toBe("MALFORMED_PART");
    for (const data of ["aGVsbG8", "aGVsbG8="]) {
      expect(
        decodeMessagePayload({ mimeType: "text/plain", body: { data } }, BUDGET, HEADERS).text,
      ).toBe("hello");
    }
  });

  it("the byte budget counts the text kept: invalid UTF-8 widens into replacement characters", () => {
    const invalid = { mimeType: "text/plain", body: { data: b64url(Buffer.from([0xff])) } };
    expect(
      decodeMessagePayload(invalid, { itemBytes: 3, remainingBytes: 4096 }, HEADERS),
    ).toMatchObject({ text: "\ufffd", decodedBytes: 3 });
    expect(
      decodeMessagePayload(invalid, { itemBytes: 2, remainingBytes: 4096 }, HEADERS),
    ).toMatchObject({ text: "", decodedBytes: 0, cut: true });
    expect(
      decodeMessagePayload(text("a"), { itemBytes: 1000, remainingBytes: 4096 }, HEADERS).text,
    ).toBe("a");
  });

  it("a metadata payload yields headers only", () => {
    const decoded = decodeMessagePayload(
      { mimeType: "multipart/mixed", headers: [{ name: "From", value: "sender-a@example.net" }] },
      BUDGET,
      HEADERS,
      "metadata",
    );
    expect(decoded).toEqual({
      headers: { From: "sender-a@example.net" },
      text: "",
      parts: [],
      decodedBytes: 0,
    });
  });
});
