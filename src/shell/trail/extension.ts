// extension.ts — bob's own pi extension that records tool calls into the
// audit trail. It is registered AFTER every other extension, so a gate that
// refuses a call before this listener runs leaves no `tool` line; its
// `tool_execution_end` then becomes a `tool.no` with the gate's reason.

import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import type { TrailRecorder } from "./record.js";
import { takeToolRefusal } from "./refusals.js";

interface TrailPiEvent {
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  durationMs?: number;
  result?: unknown;
}

interface TrailPi {
  on(event: "tool_call", handler: (event: TrailPiEvent) => unknown): void;
  on(event: "tool_execution_end", handler: (event: TrailPiEvent) => unknown): void;
}

/** The result's size in UTF-8 bytes, never its text. */
export function resultBytes(result: unknown): number {
  try {
    if (typeof result === "string") return Buffer.byteLength(result);
    if (result !== null && typeof result === "object") {
      const content = (result as { content?: unknown }).content;
      if (Array.isArray(content)) {
        let total = 0;
        for (const part of content) {
          if (
            part !== null &&
            typeof part === "object" &&
            typeof (part as { text?: unknown }).text === "string"
          ) {
            total += Buffer.byteLength((part as { text: string }).text);
          }
        }
        if (total > 0) return total;
      }
    }
    return Buffer.byteLength(JSON.stringify(result ?? ""));
  } catch {
    return 0;
  }
}

/** A reason label from the fixed list; the text itself is never stored. */
function refusedWhy(event: TrailPiEvent): string {
  if (event.toolCallId !== undefined) {
    const noted = takeToolRefusal(event.toolCallId);
    if (noted !== undefined) return noted;
  }
  const text = (() => {
    try {
      return JSON.stringify(event.result ?? "").toLowerCase();
    } catch {
      return "";
    }
  })();
  if (text.includes("unknown tool") || text.includes("not found")) return "unknown-tool";
  if (text.includes("argument") || text.includes("invalid") || text.includes("validation"))
    return "bad-arguments";
  if (text.includes("cut off") || text.includes("aborted")) return "cut-off";
  return "other";
}

export function createTrailExtension(recorder: TrailRecorder): InlineExtension {
  return {
    name: "bob-trail",
    hidden: true,
    factory: ((pi: TrailPi) => {
      const open = new Map<string, number>();
      pi.on("tool_call", (event) => {
        const turn = recorder.currentTurn();
        const n = recorder.record(
          "tool",
          { name: event.toolName },
          turn !== undefined ? { turn } : {},
        );
        if (event.toolCallId !== undefined) {
          if (n !== undefined) open.set(event.toolCallId, n);
        }
        return undefined;
      });
      pi.on("tool_execution_end", (event) => {
        const id = event.toolCallId;
        const n = id === undefined ? undefined : open.get(id);
        if (id !== undefined) open.delete(id);
        const turn = recorder.currentTurn();
        if (n === undefined) {
          recorder.record(
            "tool.no",
            { name: event.toolName, why: refusedWhy(event) },
            turn !== undefined ? { turn } : {},
          );
          return;
        }
        recorder.record(
          "tool.end",
          {
            name: event.toolName,
            bytes: resultBytes(event.result),
            res: event.isError === true ? "failed" : "ok",
            ...(typeof event.durationMs === "number" ? { ms: event.durationMs } : {}),
          },
          { ...(turn !== undefined ? { turn } : {}), step: n },
        );
      });
    }) as (pi: unknown) => void,
  };
}
