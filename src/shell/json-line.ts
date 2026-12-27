// A text as one JSON string on one line: also the line breaks that JSON leaves
// as they are become escapes.
export function encodeJsonLineString(text: string): string {
  return JSON.stringify(text)
    .replace(/\u0085/g, "\\u0085")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
