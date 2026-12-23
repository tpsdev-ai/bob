import { describe, expect, it } from "bun:test";
import { freeSpans, type Span } from "../../src/shell/free-time.js";

const MINUTE = 60_000;
/** A span in minutes after 9:00 AM on a fixed day. */
const span = (start: number, end: number): Span => {
  const nine = Date.UTC(2026, 11, 22, 9);
  return { start: nine + start * MINUTE, end: nine + end * MINUTE };
};
const DAY = span(0, 480);

describe("freeSpans", () => {
  const rows: Array<[string, Span[], number, Span[]]> = [
    ["no event leaves the whole window", [], 30, [DAY]],
    ["an event in the middle splits it", [span(60, 90)], 30, [span(0, 60), span(90, 480)]],
    [
      "events out of order",
      [span(300, 360), span(60, 90)],
      30,
      [span(0, 60), span(90, 300), span(360, 480)],
    ],
    ["overlapping events", [span(60, 180), span(120, 240)], 30, [span(0, 60), span(240, 480)]],
    ["an event inside another", [span(60, 240), span(90, 120)], 30, [span(0, 60), span(240, 480)]],
    ["events that touch", [span(60, 120), span(120, 180)], 1, [span(0, 60), span(180, 480)]],
    ["an event that began before the window", [span(-60, 60)], 30, [span(60, 480)]],
    ["an event that ends after the window", [span(420, 600)], 30, [span(0, 420)]],
    ["an event over the whole window", [span(-10, 500)], 1, []],
    ["events outside the window", [span(-60, -10), span(500, 540)], 30, [DAY]],
    ["a gap of exactly the wanted length", [span(0, 60), span(90, 480)], 30, [span(60, 90)]],
    ["a gap one minute too short", [span(0, 60), span(89, 480)], 30, []],
    ["an event without a length", [span(60, 60)], 30, [DAY]],
    ["an event that ends before it starts", [span(90, 60)], 30, [DAY]],
  ];
  for (const [name, busy, minutes, free] of rows) {
    it(name, () => {
      expect(freeSpans(busy, DAY, minutes * MINUTE)).toEqual(free);
    });
  }

  it("a window without a length has no free time", () => {
    expect(freeSpans([], span(60, 60), 0)).toEqual([]);
    expect(freeSpans([], span(60, 0), 0)).toEqual([]);
  });

  it("leaves its arguments as they were", () => {
    const busy = [span(300, 360), span(60, 90)];
    const window = { ...DAY };
    const before = structuredClone({ busy, window });
    freeSpans(busy, window, 30 * MINUTE);
    expect({ busy, window }).toEqual(before);
  });
});
