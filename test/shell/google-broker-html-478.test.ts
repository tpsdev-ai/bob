// bob#478: HTML mail as text, the choice of a multipart/alternative's branch,
// cutting and joining, and the bound on the encoded text a message may decode.

import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { Parser } from "htmlparser2";
import { DecodeRefusal, decodeMessagePayload } from "../../src/shell/google-broker/decoder.js";
import { htmlToText } from "../../src/shell/google-broker/html-text.js";
import { TASK_MAXIMA } from "../../src/shell/google-broker/policy.js";
import { b64url } from "./google-fake-478.js";

// The limits as numbers, not the source's constants.
const RAW_BOUND = 1_048_576;
const FLOOR = 4_096;
const OPEN_ELEMENTS = 256;
const PARSER_WRITE = 16_384;

const HEADERS = ["Subject"];
const BUDGET = { itemBytes: TASK_MAXIMA.itemBytes, remainingBytes: TASK_MAXIMA.decodedBytes };

afterEach(() => {
  mock.restore();
});

const leaf = (mimeType: string, body: string) => ({
  mimeType,
  filename: "",
  body: { size: Buffer.byteLength(body, "utf8"), data: b64url(body) },
});
const plain = (body: string) => leaf("text/plain", body);
const html = (body: string) => leaf("text/html", body);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const image = { mimeType: "image/png", filename: "", body: { size: 4, data: b64url(PNG) } };
const mixed = (...parts: unknown[]) => ({ mimeType: "multipart/mixed", parts });
const related = (...parts: unknown[]) => ({ mimeType: "multipart/related", parts });
const alternative = (...parts: unknown[]) => ({ mimeType: "multipart/alternative", parts });

/** The outcome of a decode, and how many bodies it base64-decoded. */
function observe(payload: unknown, budget = BUDGET, readText = true) {
  const from = spyOn(Buffer, "from");
  const decodes = () =>
    from.mock.calls.filter((call) => (call as unknown[])[1] === "base64url").length;
  try {
    const decoded = decodeMessagePayload(payload, budget, HEADERS, "full", readText);
    return { ...decoded, cut: decoded.cut ?? false, decodes: decodes() };
  } catch (err) {
    if (err instanceof DecodeRefusal) return { code: err.code, decodes: decodes() };
    throw err;
  } finally {
    from.mockRestore();
  }
}

describe("bob#478 HTML mail as text", () => {
  const rows: Array<[name: string, body: string, text: string]> = [
    [
      "inline elements and character references",
      "<div>Hello&nbsp;<b>world</b> &amp; &#8212; &#x1F600;</div>",
      "Hello world & \u2014 \u{1f600}",
    ],
    [
      "unknown, inherited and invalid character references",
      "&nosuch; &constructor; &#xD800; &#x110000; &#65foo;",
      "&nosuch; &constructor; \ufffd \ufffd Afoo;",
    ],
    [
      "links give their text, not their address",
      '<a href="https://example.net/x">example</a> <a href="mailto:a@example.net">write</a>',
      "example write",
    ],
    [
      "paragraphs and repeated breaks",
      "<p>a</p><p>b</p>c<br>d<br><br><br>e<p></p>",
      "a\n\nb\nc\nd\n\ne",
    ],
    [
      "list items and table cells",
      "<ul><li>one</li><li>two</li></ul><table><tr><td>1</td><td>2</td></tr><tr><td>3</td></tr></table>",
      "one\ntwo\n1 2\n3",
    ],
    [
      "dropped elements holding look-alike closing tags",
      'a<script>"</scripture>" x</script><style>/* </styles> */</style>' +
        '<head><!-- </head> --><title>t</title></head><template title="</template>">y</template>b',
      "ab",
    ],
    ["a script element", "a<script>let x = 1;</script>b", "ab"],
    ["a style element", "a<style>p { color: red; }</style>b", "ab"],
    ["a noscript element", "a<noscript>x</noscript>b", "ab"],
    ["a template element", "a<template><p>x</p></template>b", "ab"],
    ["a head element", "<head>x</head><body>ab</body>", "ab"],
    ["a title element", "<title>x</title>ab", "ab"],
    ["an iframe element", 'a<iframe src="x.html">x</iframe>b', "ab"],
    ["an svg element", "a<svg><text>x</text></svg>b", "ab"],
    ["a canvas element", "a<canvas>x</canvas>b", "ab"],
    ["an object element", 'a<object data="x.pdf">x</object>b', "ab"],
    ["the hidden attribute", "a<span hidden>x<b>y</b>z</span>b", "ab"],
    ["the aria-hidden attribute", 'a<span aria-hidden="true">x</span>b', "ab"],
    ["an inline display:none", 'a<span style="color: red; DISPLAY : none">x</span>b', "ab"],
    ["an inline visibility:hidden", 'a<span style="visibility: hidden">x</span>b', "ab"],
    ["a quoted > and a comment", 'a<img alt="x > y"><!-- <p>c</p> -->b 1 < 2', "ab 1 < 2"],
  ];
  for (const [name, body, text] of rows) {
    it(name, () => {
      expect(observe(html(body))).toMatchObject({ text, cut: false });
    });
  }
});

describe("bob#478 long, deep and unfinished HTML", () => {
  const fill = (unit: string) => unit.repeat(Math.floor((700 * 1024) / unit.length));
  const rows: Array<[name: string, body: string, text: string, cut: boolean]> = [
    ["elements open to the bound", `a${"<b>".repeat(OPEN_ELEMENTS)}b`, "ab", false],
    ["one open element more", `a${"<b>".repeat(OPEN_ELEMENTS + 1)}b`, "a", true],
    ["deep nesting", `a${fill("<div>")}b`, "a", true],
    ["wrong closing tags", `a${fill("</x>")}b`, "ab", false],
    [
      "repeated A&B past the item budget",
      fill("A&B "),
      "A&B ".repeat(TASK_MAXIMA.itemBytes / 4).trimEnd(),
      true,
    ],
    ["an unfinished quoted attribute", `a<p title="${fill("> ")}`, "a", false],
    ["an unfinished comment", `a<!-- ${fill("-> ")}`, "a", false],
    ["an unfinished script", `a<script>${fill("</scripture>")}`, "a", false],
  ];
  for (const [name, body, text, cut] of rows) {
    it(name, () => {
      expect(observe(html(body))).toMatchObject({ text, cut });
    });
  }
});

describe("bob#478 multipart/alternative and attachments", () => {
  const rich = html("<p>rich</p>");
  const calendar = leaf("text/calendar", "BEGIN:VCALENDAR");
  const attached = {
    ...plain("attached"),
    headers: [{ name: "Content-Disposition", value: "attachment" }],
  };
  const rows: Array<
    [name: string, payload: unknown, text: string, listed: string[], decodes: number]
  > = [
    ["plain and HTML", alternative(plain("plain"), rich), "plain", ["text/html"], 1],
    [
      "plain, then HTML with an image",
      alternative(plain("plain"), related(rich, image)),
      "plain",
      ["image/png", "text/html"],
      1,
    ],
    [
      "HTML with an image, then plain",
      alternative(related(rich, image), plain("plain")),
      "plain",
      ["image/png", "text/html"],
      1,
    ],
    [
      "a mixed branch holding the first plain text",
      alternative(mixed(plain("one"), rich, plain("two")), plain("other")),
      "one\n\nrich\n\ntwo",
      ["text/plain"],
      3,
    ],
    [
      "whitespace-only plain, then HTML with an image",
      alternative(plain(" \n\t "), related(rich, image)),
      "rich",
      ["image/png", "text/plain"],
      2,
    ],
    ["calendar and HTML", alternative(calendar, rich), "rich", ["text/calendar"], 1],
    ["calendar only", alternative(calendar), "BEGIN:VCALENDAR", [], 1],
    ["two HTML", alternative(rich, html("<p>later</p>")), "rich", ["text/html"], 1],
    [
      "two of another text type",
      alternative(calendar, leaf("text/enriched", "later")),
      "BEGIN:VCALENDAR",
      ["text/enriched"],
      1,
    ],
    [
      "HTML, then plain after a calendar",
      alternative(rich, mixed(calendar, plain("plain"))),
      "BEGIN:VCALENDAR\n\nplain",
      ["text/html"],
      2,
    ],
    [
      "calendar, then HTML after a calendar",
      alternative(calendar, mixed(calendar, rich)),
      "BEGIN:VCALENDAR\n\nrich",
      ["text/calendar"],
      2,
    ],
    [
      "plain, then a branch with two text leaves",
      alternative(plain("plain"), mixed(rich, calendar)),
      "plain",
      ["text/html", "text/calendar"],
      1,
    ],
    [
      "a named and a disposition-only text attachment",
      mixed(plain("plain"), { ...plain("named"), filename: "notes.txt" }, attached),
      "plain",
      ["text/plain", "text/plain"],
      1,
    ],
  ];
  for (const [name, payload, text, listed, decodes] of rows) {
    it(name, () => {
      const seen = observe(payload);
      expect(seen).toMatchObject({ text, cut: false, decodes });
      expect(seen.parts?.map((part) => part.mimeType)).toEqual(listed);
    });
  }

  it("without the text, no body is decoded; the headers and the image part come back", () => {
    const payload = {
      ...alternative(plain("plain"), related(rich, image)),
      headers: [{ name: "Subject", value: "kept" }],
    };
    expect(observe(payload, BUDGET, false)).toEqual({
      headers: { Subject: "kept" },
      text: "",
      parts: [{ filename: "", mimeType: "image/png", size: 4 }],
      decodedBytes: 0,
      cut: false,
      decodes: 0,
    });
  });
});

describe("bob#478 cutting and joining", () => {
  const wide = "\u{1f600}";
  // One UTF-16 code unit short of PARSER_WRITE: an emoji after it has its halves on either side.
  const chunk = "x".repeat(PARSER_WRITE - 1);
  const rows: Array<
    [name: string, payload: unknown, itemBytes: number, text: string, cut: boolean]
  > = [
    ["plain between code points", plain("\u00e9\u00e9\u00e9"), 5, "\u00e9\u00e9", true],
    ["plain that fits but for trailing whitespace", plain("abcd \n"), 4, "abcd", false],
    ["plain cut after whitespace", plain("ab  cd"), 4, "ab", true],
    ["HTML that fits exactly", html("<p>abcd</p>"), 4, "abcd", false],
    ["an HTML separator that fits", html("<p>ab</p><p>c</p>"), 5, "ab\n\nc", false],
    ["an HTML separator with no room", html("<p>ab</p><p>c</p>"), 4, "ab", true],
    ["an HTML emoji that fits", html(`<p>a${wide}</p>`), 5, `a${wide}`, false],
    ["an HTML emoji one byte over", html(`<p>a${wide}</p>`), 4, "a", true],
    ["an HTML reference one byte over", html("abc&mdash;d"), 5, "abc", true],
    ["an emoji over a parser write", html(chunk + wide), 16_387, chunk + wide, false],
    ["the same emoji one byte over", html(chunk + wide), 16_386, chunk, true],
    [
      "two leaves around empty ones",
      mixed(plain("a"), plain(""), html("<p></p>"), plain("b")),
      4,
      "a\n\nb",
      false,
    ],
    ["a second leaf with no room", mixed(plain("a"), plain("b")), 3, "a", true],
    ["plain whitespace inside the text", mixed(plain("a\n"), plain(" b\n")), 9, "a\n\n\n b", false],
    ["a whitespace-only last leaf", mixed(plain("abcd"), plain("\n ")), 4, "abcd", false],
    ["whitespace before a leaf left out", mixed(plain("abcd\n"), plain("e")), 4, "abcd", true],
    [
      "a whitespace-only leaf between two",
      mixed(plain("a"), plain("  "), plain("b")),
      8,
      "a\n\n  \n\nb",
      false,
    ],
    [
      "a link ending in whitespace, then text",
      html('<a href="https://example.net">https://x </a>next'),
      14,
      "https://x next",
      false,
    ],
  ];
  for (const [name, payload, itemBytes, text, cut] of rows) {
    it(name, () => {
      expect(observe(payload, { ...BUDGET, itemBytes })).toMatchObject({
        text,
        cut,
        decodedBytes: Buffer.byteLength(text, "utf8"),
      });
    });
  }

  it("a first leaf with no room for its first character ends the text before the next leaf", () => {
    const payload = mixed(html(wide), plain("ok"));
    expect(observe(payload, { ...BUDGET, itemBytes: 2 })).toEqual({
      headers: {},
      text: "",
      parts: [],
      decodedBytes: 0,
      cut: true,
      decodes: 1,
    });
  });

  it("the task's remaining bytes cut too; under the floor nothing is decoded and metadata still reads", () => {
    const long = plain("y".repeat(FLOOR + 1));
    const at = observe(long, { ...BUDGET, remainingBytes: FLOOR });
    expect(at).toMatchObject({ decodedBytes: FLOOR, cut: true });
    const under = { ...BUDGET, remainingBytes: FLOOR - 1 };
    expect(observe(long, under)).toEqual({ code: "BUDGET_EXHAUSTED", decodes: 0 });
    expect(decodeMessagePayload(long, under, HEADERS, "metadata").text).toBe("");
  });
});

describe("bob#478 htmlToText, read directly", () => {
  const long = "y".repeat(3 * PARSER_WRITE);
  const rows: Array<
    [name: string, body: string, maxBytes: number, text: string, cut: boolean, writes: number[]]
  > = [
    ["text at its byte bound", "<p>ab</p>", 2, "ab", false, [9]],
    ["text one byte over", "<p>abc</p>", 2, "ab", true, [10]],
    ["no write after a byte cut", long, 2, "yy", true, [PARSER_WRITE]],
    [
      "no write after a depth cut",
      `a${"<b>".repeat(OPEN_ELEMENTS + 1)}${long}`,
      RAW_BOUND,
      "a",
      true,
      [PARSER_WRITE],
    ],
    [
      "one code unit more over a surrogate pair",
      `${"y".repeat(PARSER_WRITE - 1)}\u{1f600}${"y".repeat(PARSER_WRITE + 1)}`,
      RAW_BOUND,
      `${"y".repeat(PARSER_WRITE - 1)}\u{1f600}${"y".repeat(PARSER_WRITE + 1)}`,
      false,
      [PARSER_WRITE + 1, PARSER_WRITE, 1],
    ],
  ];
  for (const [name, body, maxBytes, text, cut, writes] of rows) {
    it(name, () => {
      const write = spyOn(Parser.prototype, "write");
      expect(htmlToText(body, maxBytes)).toEqual({ text, cut });
      expect(write.mock.calls.map(([chunk]) => chunk.length)).toEqual(writes);
    });
  }
});

describe("bob#478 the raw bound", () => {
  // `bytes` of text encode to ceil(bytes * 4 / 3) characters; "x" and " " encode to two.
  const text = (bytes: number) => "x".repeat(bytes);
  const REST_AT = ((RAW_BOUND - 4) * 3) / 4 + 1;
  const HALF = (RAW_BOUND * 3) / 8;
  const zip = { ...leaf("application/zip", text(2 * RAW_BOUND)), filename: "bundle.zip" };
  const refused = (decodes: number) => ({ code: "RAW_TOO_LARGE", decodes });
  const rows: Array<[name: string, payload: unknown, seen: Record<string, unknown>]> = [
    ["two leaves at the bound", mixed(plain("x"), plain(text(REST_AT))), { cut: true, decodes: 2 }],
    ["two leaves one over", mixed(plain("x"), plain(text(REST_AT + 1))), refused(1)],
    [
      "a blank plain and its HTML at the bound",
      alternative(plain(" "), html(text(REST_AT))),
      { cut: true, decodes: 2 },
    ],
    [
      "a blank plain and its HTML one over",
      alternative(plain(" "), html(text(REST_AT + 1))),
      refused(1),
    ],
    [
      "one alternative over half the bound",
      alternative(plain(text(HALF + 1)), html("x")),
      { cut: true, decodes: 1 },
    ],
    [
      "two alternatives together over it",
      mixed(
        alternative(plain(text(HALF + 1)), html("x")),
        alternative(plain(text(HALF + 1)), html("x")),
      ),
      refused(1),
    ],
    [
      "an attachment and the HTML beside a chosen plain text do not count",
      mixed(alternative(plain("hi"), html(text(2 * RAW_BOUND))), zip),
      { text: "hi", cut: false, decodes: 1 },
    ],
  ];
  for (const [name, payload, seen] of rows) {
    it(name, () => {
      expect(observe(payload)).toMatchObject(seen);
    });
  }

  it("the first two rows encode to the bound and to one character more", () => {
    const encoded = (bytes: number) => b64url("x").length + b64url(text(bytes)).length;
    expect([encoded(REST_AT), encoded(REST_AT + 1)]).toEqual([RAW_BOUND, RAW_BOUND + 1]);
  });
});
