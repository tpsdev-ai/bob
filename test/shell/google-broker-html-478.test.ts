// bob#478: HTML mail is reduced to text (M1, M2) and long text is cut (M4) with
// a raw-encoded bound per message (M5) and a floor on the turn's bytes (M6).

import { describe, expect, it } from "bun:test";
import {
  DecodeRefusal,
  decodeMessagePayload,
  MAX_RAW_BYTES,
} from "../../src/shell/google-broker/decoder.js";
import { TASK_MAXIMA } from "../../src/shell/google-broker/policy.js";
import { b64url } from "./google-fake-478.js";

const HEADERS = ["Subject"];
const BUDGET = { itemBytes: TASK_MAXIMA.itemBytes, remainingBytes: TASK_MAXIMA.decodedBytes };

const leaf = (mimeType: string, body: string) => ({
  mimeType,
  filename: "",
  body: { size: Buffer.byteLength(body, "utf8"), data: b64url(body) },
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

const RICH_HTML = [
  "<div>Hello&nbsp;<b>world</b> &amp; &#8212; &#x1F600;</div>",
  '<a href="https://example.net/x?a=1&amp;b=2">example</a>',
  '<a href="mailto:a@example.net">a@example.net</a>',
  '<a href="https://example.net/page">Page</a>',
  '<a href="ftp://example.net/f">ftp</a>',
  "<!-- hidden comment -->",
  "<script>var x = 1 < 2;</script>",
  "<style>p{color:red}</style>",
  '<img alt="a > b">',
  "<p>tail &lt;ok&gt;</p>",
  '<div class="unterminated',
].join("\n");

describe("bob#478 HTML mail", () => {
  it("alternative-plain: the plain part is kept and the HTML part is listed, not decoded", () => {
    const html = "<p>html <b>body</b></p>";
    const decoded = decodeMessagePayload(
      {
        mimeType: "multipart/alternative",
        parts: [leaf("text/plain", "plain body"), leaf("text/html", html)],
      },
      BUDGET,
      HEADERS,
    );
    expect(decoded.text).toBe("plain body");
    expect(decoded.parts).toEqual([
      { filename: "", mimeType: "text/html", size: Buffer.byteLength(html, "utf8") },
    ]);
    expect(decoded.decodedBytes).toBe("plain body".length);
  });

  it("alternative-plain: a plain part holding only whitespace falls back to the HTML part", () => {
    const decoded = decodeMessagePayload(
      {
        mimeType: "multipart/alternative",
        parts: [leaf("text/plain", " \n\t "), leaf("text/html", "<p>html body</p>")],
      },
      BUDGET,
      HEADERS,
    );
    expect(decoded.text).toBe("html body");
    expect(decoded.parts.map((p) => p.mimeType)).toEqual(["text/plain"]);
  });

  it("low-budget: under 4 KiB left of the turn's bytes refuses as a budget, before decoding", () => {
    const small = leaf("text/plain", "hi");
    expect(
      refusal(() =>
        decodeMessagePayload(
          small,
          { itemBytes: TASK_MAXIMA.itemBytes, remainingBytes: 4095 },
          HEADERS,
        ),
      ),
    ).toBe("BUDGET_EXHAUSTED");
    expect(
      decodeMessagePayload(
        small,
        { itemBytes: TASK_MAXIMA.itemBytes, remainingBytes: 4096 },
        HEADERS,
      ).text,
    ).toBe("hi");
  });

  it("html-only: blocks, entities, link forms, raw-text elements, a quoted > and an unterminated tag", () => {
    const decoded = decodeMessagePayload(leaf("text/html", RICH_HTML), BUDGET, HEADERS);
    expect(decoded.text).toBe(
      "Hello\u00a0world & \u2014 \u{1f600}\n" +
        "example (https://example.net/x?a=1&b=2) a@example.net (mailto:a@example.net) " +
        "Page (https://example.net/page) ftp\n" +
        "tail <ok>",
    );
    expect(decoded.text).not.toContain("hidden");
    expect(decoded.text).not.toContain("var x");
    expect(decoded.text).not.toContain("color:red");
    expect(decoded.text).not.toContain("ftp://");
    expect(decoded.cut).toBeUndefined();
  });
  it("cut: text is cut on a code-point boundary and the kept size is charged", () => {
    const budget = { itemBytes: 4, remainingBytes: 4096 };
    const multi = decodeMessagePayload(leaf("text/plain", "\u00e9\u00e9\u00e9"), budget, HEADERS);
    expect(multi.text).toBe("\u00e9\u00e9");
    expect(multi.decodedBytes).toBe(4);
    expect(multi.cut).toBe(true);

    const entity = decodeMessagePayload(leaf("text/html", "<p>abc&amp;def</p>"), budget, HEADERS);
    expect(entity.text).toBe("abc&");
    expect(entity.cut).toBe(true);

    const link = decodeMessagePayload(
      leaf("text/html", '<a href="https://example.net/a-long-address">x</a>'),
      { itemBytes: 6, remainingBytes: 4096 },
      HEADERS,
    );
    expect(link.text).toBe("x");
    expect(link.cut).toBe(true);

    const turn = decodeMessagePayload(
      leaf("text/plain", "y".repeat(5000)),
      { itemBytes: TASK_MAXIMA.itemBytes, remainingBytes: 4096 },
      HEADERS,
    );
    expect(turn.decodedBytes).toBe(4096);
    expect(turn.cut).toBe(true);
  });

  it("raw-bound: chosen text past 1 MiB of encoded bytes refuses; attachments do not count", () => {
    expect(
      refusal(() =>
        decodeMessagePayload(leaf("text/plain", "x".repeat(MAX_RAW_BYTES + 1)), BUDGET, HEADERS),
      ),
    ).toBe("RAW_TOO_LARGE");
    const attachment = {
      mimeType: "application/zip",
      filename: "bundle.zip",
      body: { size: 2 * 1024 * 1024, data: b64url("z".repeat(2 * 1024 * 1024)) },
    };
    const decoded = decodeMessagePayload(
      { mimeType: "multipart/mixed", parts: [leaf("text/plain", "hi"), attachment] },
      BUDGET,
      HEADERS,
    );
    expect(decoded.text).toBe("hi");
  });

  it("linear: a 1 MiB encoded text part of unclosed constructs finishes within a generous factor of plain text", () => {
    const chunk = '<div title="a>b"><!-- c --><a href="https://example.net/x">text &amp; more ';
    const tail = "<script>unclosed";
    const body = chunk.repeat(Math.floor((768 * 1024 - tail.length) / chunk.length));
    const html = body + "x".repeat(768 * 1024 - tail.length - body.length) + tail;
    const plainText = "x".repeat(768 * 1024);
    expect(b64url(html).length).toBe(MAX_RAW_BYTES);
    const budget = { itemBytes: 2 * 1024 * 1024, remainingBytes: 2 * 1024 * 1024 };

    decodeMessagePayload(leaf("text/html", html), budget, HEADERS);
    decodeMessagePayload(leaf("text/plain", plainText), budget, HEADERS);
    const plainStart = performance.now();
    decodeMessagePayload(leaf("text/plain", plainText), budget, HEADERS);
    const plainMs = performance.now() - plainStart;
    const htmlStart = performance.now();
    const decoded = decodeMessagePayload(leaf("text/html", html), budget, HEADERS);
    const htmlMs = performance.now() - htmlStart;

    expect(htmlMs).toBeLessThanOrEqual(plainMs * 20);
    expect(decoded.text).toContain("text & more");
    expect(decoded.text).not.toContain("unclosed");
    expect(decoded.cut).toBeUndefined();
  });
});
