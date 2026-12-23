/** A half-open span of time in milliseconds; `end` is not part of the span. */
export interface Span {
  start: number;
  end: number;
}

/**
 * Returns the free time inside `window` that no span of `busy` covers, earliest first.
 */
export function freeSpans(busy: readonly Span[], window: Span, atLeast: number): Span[] {
  if (window.end <= window.start) {
    return [];
  }
  const clipped = busy
    .filter((s) => s.end > s.start)
    .map((s) => ({
      start: Math.max(s.start, window.start),
      end: Math.min(s.end, window.end),
    }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const free: Span[] = [];
  let cursor = window.start;
  for (const s of clipped) {
    if (s.start > cursor) {
      const length = s.start - cursor;
      if (length >= atLeast) {
        free.push({ start: cursor, end: s.start });
      }
    }
    if (s.end > cursor) {
      cursor = s.end;
    }
  }
  const tail = window.end - cursor;
  if (tail > 0 && tail >= atLeast) {
    free.push({ start: cursor, end: window.end });
  }
  return free;
}
