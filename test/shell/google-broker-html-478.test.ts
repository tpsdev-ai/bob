// bob#478: HTML mail as text, the choice of a multipart/alternative's branch,
// cutting and joining, and the bound on the encoded text a message may decode.

import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import {
  DecodeRefusal,
  decodeMessagePayload,
  MAX_RAW_BYTES,
  MIN_TURN_BYTES,
} from "../../src/shell/google-broker/decoder.js";
import { MAX_OPEN_ELEMENTS } from "../../src/shell/google-broker/html-text.js";
import { TASK_MAXIMA } from "../../src/shell/google-broker/policy.js";
import { b64url } from "./google-fake-478.js";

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
const image = { mimeType: "image/png", filename: "", body: { size: 4, data: b64url("\x89PNG") } };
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
      "links give their visible text",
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
    [
      "elements hidden by an attribute or an inline style",
      'a<div hidden>v</div><p style="DISPLAY : none">w<b>x</b></p>' +
        '<i aria-hidden="true">y</i><b style="visibility:hidden">z</b>b',
      "ab",
    ],
    ["a quoted > and a comment", 'a<img alt="x > y"><!-- <p>c</p> -->b 1 < 2', "ab 1 < 2"],
  ];
  for (const [name, body, text] of rows) {
    it(name, () => {
      expect(observe(html(body))).toMatchObject({ text, cut: false });
    });
  }
});

describe("bob#478 hostile HTML", () => {
  const fill = (unit: string) => unit.repeat(Math.floor((700 * 1024) / unit.length));
  const rows: Array<[name: string, body: string, text: string, cut: boolean]> = [
    ["elements open to the bound", `a${"<b>".repeat(MAX_OPEN_ELEMENTS)}b`, "ab", false],
    ["one open element more", `a${"<b>".repeat(MAX_OPEN_ELEMENTS + 1)}b`, "a", true],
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

describe("bob#478 multipart/alternative", () => {
  const rich = html("<p>rich</p>");
  const calendar = leaf("text/calendar", "BEGIN:VCALENDAR");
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
  ];
  for (const [name, payload, text, listed, decodes] of rows) {
    it(name, () => {
      const seen = observe(payload);
      expect(seen).toMatchObject({ text, cut: false, decodes });
      expect(seen.parts?.map((part) => part.mimeType)).toEqual(listed);
    });
  }

  it("without the text, no leaf is decoded or listed; headers and other parts come back", () => {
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
  // One UTF-16 unit short of a parser write, so an emoji after it crosses the write's end.
  const chunk = "x".repeat(16 * 1024 - 1);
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

  it("the task's remaining bytes cut too; under the floor nothing is decoded and metadata still reads", () => {
    const long = plain("y".repeat(MIN_TURN_BYTES + 1));
    const at = observe(long, { ...BUDGET, remainingBytes: MIN_TURN_BYTES });
    expect(at).toMatchObject({ decodedBytes: MIN_TURN_BYTES, cut: true });
    const under = { ...BUDGET, remainingBytes: MIN_TURN_BYTES - 1 };
    expect(observe(long, under)).toEqual({ code: "BUDGET_EXHAUSTED", decodes: 0 });
    expect(decodeMessagePayload(long, under, HEADERS, "metadata").text).toBe("");
  });
});

describe("bob#478 the raw bound", () => {
  // `bytes` of text encode to ceil(bytes * 4 / 3) characters; "x" and " " encode to two.
  const text = (bytes: number) => "x".repeat(bytes);
  const REST_AT = ((MAX_RAW_BYTES - 4) * 3) / 4 + 1;
  const HALF = (MAX_RAW_BYTES * 3) / 8;
  const zip = { ...leaf("application/zip", text(2 * MAX_RAW_BYTES)), filename: "bundle.zip" };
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
      "attachments and unchosen leaves do not count",
      mixed(alternative(plain("hi"), html(text(2 * MAX_RAW_BYTES))), zip),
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
    expect([encoded(REST_AT), encoded(REST_AT + 1)]).toEqual([MAX_RAW_BYTES, MAX_RAW_BYTES + 1]);
  });
});
