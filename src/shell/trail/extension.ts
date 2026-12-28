// extension.ts — bob's own pi extension that records tool calls into the
// audit trail. It is registered after every extension that can refuse a tool
// call, so a call refused before this listener runs leaves no `tool` line; its
// `tool_execution_end` then becomes a `tool.no` with the gate's reason.
//
// A call that reached this listener is remembered even when its `tool` line
// could not be written, so its end is always a `tool.end` (with `step` only
// when the line has a number). A tool that ran is never a `tool.no`.
//
// In `piTurns` mode the extension also records one turn for each agent run,
// from `agent_start` to `agent_settled` (or to `session_shutdown`, if it is
// still open then); that is how an interactive `bob launch` session gets its
// turn lines.

import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import type { TrailRecorder } from "./record.js";
import { createToolRefusals, type ToolRefusals } from "./refusals.js";

interface TrailPiEvent {
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  durationMs?: number;
  result?: unknown;
  message?: unknown;
  aborted?: boolean;
}

interface TrailPi {
  on(event: "tool_call", handler: (event: TrailPiEvent) => unknown): void;
  on(event: "tool_execution_end", handler: (event: TrailPiEvent) => unknown): void;
  on(event: "turn_end", handler: (event: TrailPiEvent) => unknown): void;
  on(event: "agent_start", handler: (event: TrailPiEvent) => unknown): void;
  on(event: "agent_settled", handler: (event: TrailPiEvent) => unknown): void;
  on(event: "session_shutdown", handler: (event: TrailPiEvent) => unknown): void;
  getActiveTools?(): string[];
}

/** The result's text, never its shape. */
export function resultText(result: unknown): string {
  try {
    if (typeof result === "string") return result;
    if (result !== null && typeof result === "object") {
      const content = (result as { content?: unknown }).content;
      if (Array.isArray(content)) {
        let text = "";
        for (const part of content) {
          if (
            part !== null &&
            typeof part === "object" &&
            typeof (part as { text?: unknown }).text === "string"
          ) {
            text += (part as { text: string }).text;
          }
        }
        if (text.length > 0) return text;
      }
    }
    return JSON.stringify(result ?? "");
  } catch {
    return "";
  }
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
function refusedWhy(event: TrailPiEvent, noted: string | undefined): string {
  if (noted !== undefined) return noted;
  const text = resultText(event.result);
  // pi's own messages, compared by their fixed beginnings (or their fixed
  // whole shape when the tool's name sits in the middle).
  if (
    text.startsWith("Unknown tool name: ") ||
    /^Tool "[^"]*" not found$/.test(text) ||
    /^Tool \S+ not found$/.test(text)
  )
    return "unknown-tool";
  if (
    text.startsWith('Invalid arguments for tool "') ||
    text.startsWith('Validation failed for tool "')
  )
    return "bad-arguments";
  if (text === "aborted" || text === "Operation aborted" || text === "Request was aborted")
    return "cut-off";
  return "other";
}

/** The result of pi's own turn, for a turn line's `res`. */
function turnResult(message: unknown): string {
  const stop = (message as { stopReason?: unknown } | undefined)?.stopReason;
  if (stop === "error") return "failed";
  if (stop === "aborted") return "cut-off";
  return "ok";
}

export function createTrailExtension(
  recorder: TrailRecorder,
  opts: { piTurns?: boolean; refusals?: ToolRefusals } = {},
): InlineExtension {
  return {
    name: "bob-trail",
    hidden: true,
    factory: ((pi: TrailPi) => {
      // Without a recorder the session cannot be recorded: pi catches this, and
      // the factory refuses the session on the load error.
      if (typeof recorder?.record !== "function") {
        throw new Error("bob: the audit-trail extension has no recorder");
      }
      const refusals = opts.refusals ?? createToolRefusals();
      const open = new Map<string, number | undefined>();
      /** pi's turns, when the extension records them itself. */
      let piTurn: number | undefined;
      const rememberTools = (): void => {
        const names = pi.getActiveTools?.();
        if (names !== undefined) recorder.setRegisteredTools(names);
      };
      const turnOf = (): number | undefined => recorder.currentTurn() ?? piTurn;
      pi.on("tool_call", (event) => {
        rememberTools();
        const turn = turnOf();
        const n = recorder.record(
          "tool",
          { name: event.toolName },
          turn !== undefined ? { turn } : {},
        );
        if (event.toolCallId !== undefined) open.set(event.toolCallId, n);
        return undefined;
      });
      pi.on("tool_execution_end", (event) => {
        rememberTools();
        const id = event.toolCallId;
        const seen = id === undefined ? false : open.has(id);
        const step = id === undefined ? undefined : open.get(id);
        if (id !== undefined) open.delete(id);
        const turn = turnOf();
        if (!seen) {
          const noted = id === undefined ? undefined : refusals.take(id);
          recorder.record(
            "tool.no",
            { name: event.toolName, why: refusedWhy(event, noted) },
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
          { ...(turn !== undefined ? { turn } : {}), ...(step !== undefined ? { step } : {}) },
        );
      });
      if (opts.piTurns === true) {
        // pi's `turn_start` comes once per MODEL REQUEST, so a prompt that
        // needs two requests would be two turns. A turn here is an agent run:
        // it opens at the first `agent_start` and closes at `agent_settled`.
        let lastMessage: unknown;
        const close = (res: string): void => {
          const turn = piTurn;
          if (turn === undefined) return;
          piTurn = undefined;
          recorder.record("turn.end", { org: "run", res }, { turn });
        };
        pi.on("turn_end", (event) => {
          lastMessage = event.message;
          return undefined;
        });
        pi.on("agent_start", () => {
          rememberTools();
          if (piTurn === undefined) piTurn = recorder.record("turn", { org: "run" });
          lastMessage = undefined;
          return undefined;
        });
        pi.on("agent_settled", (event) => {
          close(event.aborted === true ? "cut-off" : turnResult(lastMessage));
          return undefined;
        });
        // A session that ends with a turn still open closes it here.
        pi.on("session_shutdown", () => {
          close("cut-off");
          return undefined;
        });
      }
    }) as (pi: unknown) => void,
  };
}
