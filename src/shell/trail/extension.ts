// extension.ts — bob's own pi extension that records tool calls into the
// audit trail. It is registered after every extension that can refuse a tool call.
//
// pi prepares the calls of a message one after the other: `tool_execution_start`, a check of
// the name and the arguments, then the `tool_call` handlers. A call that any of these stops
// ends before the next one starts, so an end that comes while a call is being prepared is
// that call's, whatever its id: it becomes `tool.no`. All others are calls that bob let
// through, and their end is a `tool.end`, with `step` when the `tool` line has a number.
//
// `tool` says that bob let the call through; pi runs it after that. pi can still drop
// the call, when the turn is cancelled before it runs: its `tool.end` is then `failed`,
// as for a tool that was cut off while it ran.
//
// In `piTurns` mode the extension also records one turn for each agent run, from
// `agent_start` to `agent_settled`. That is how the terminal sessions (`bob launch` and the
// setup sessions) get their turn lines.

import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import type { TrailRecorder } from "./record.js";

/** Where bob's gate says why it refused the call that pi is preparing. */
export interface ToolRefusal {
  why?: string | undefined;
}

interface ToolEvent {
  toolCallId: string;
  toolName: string;
  input?: unknown;
}

interface ToolEndEvent extends ToolEvent {
  isError?: boolean;
  durationMs?: number;
  result?: { content?: { text?: string }[] };
}

/** The part of pi's extension interface that this file uses. */
interface TrailPi {
  on(event: "tool_execution_start", handler: () => void): void;
  on(event: "tool_call", handler: (event: ToolEvent) => void): void;
  on(event: "tool_execution_end", handler: (event: ToolEndEvent) => void): void;
  on(event: "turn_start", handler: () => void): void;
  on(event: "turn_end", handler: (event: { message?: { stopReason?: string } }) => void): void;
  on(event: "agent_start", handler: () => void): void;
  on(event: "agent_settled", handler: (event: { aborted?: boolean }) => void): void;
  getActiveTools(): string[];
}

/** Why pi did not run a call, by pi's own fixed words. The text itself is never stored. */
function refusedWhy(text: string): string {
  if (/^Tool .+ not found$/.test(text)) return "unknown-tool";
  if (/^(Invalid arguments|Validation failed) for tool "/.test(text)) return "bad-arguments";
  return text === "Operation aborted" ? "cut-off" : "other";
}

/** The number of the `path` that a tool was given. The list has the path as it was given,
 *  because each tool has its own way to find the file: pi's know `~`, for example. */
function toolFile(recorder: TrailRecorder, input: unknown): number | undefined {
  try {
    const { path } = Object(input) as { path?: unknown };
    return typeof path === "string" && path !== "" ? recorder.fileNumber(path) : undefined;
  } catch {
    return undefined;
  }
}

export function createTrailExtension(
  recorder: TrailRecorder,
  refusal: ToolRefusal,
  piTurns?: "run" | "setup",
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
      /** Whether pi is preparing a call. */
      let preparing = false;
      /** The calls that were let through and have not ended, each with its step and its turn. A
       *  model can give two calls one id; when they are of the same tool too, the first end takes
       *  the first step. */
      const open: { id: string; name: string; step?: number; turn?: number }[] = [];
      /** How the last round of pi's loop in a terminal session ended. */
      let stopReason: string | undefined;
      pi.on("tool_execution_start", () => {
        preparing = true;
        refusal.why = undefined;
      });
      pi.on("tool_call", ({ toolCallId: id, toolName: name, input }) => {
        preparing = false;
        recorder.setRegisteredTools(pi.getActiveTools());
        const turn = recorder.openTurn?.n;
        const step = recorder.record("tool", { name, file: toolFile(recorder, input) });
        open.push({ id, name, turn, step });
      });
      pi.on("tool_execution_end", ({ toolCallId: id, toolName: name, ...event }) => {
        recorder.setRegisteredTools(pi.getActiveTools());
        const text = (event.result?.content ?? []).map((part) => part.text).join("");
        if (preparing) {
          preparing = false;
          recorder.record("tool.no", { name, why: refusal.why ?? refusedWhy(text) });
          return;
        }
        const at = open.findIndex((call) => call.id === id && call.name === name);
        const { step, turn } = at === -1 ? { turn: recorder.openTurn?.n } : open.splice(at, 1)[0];
        const res = event.isError === true ? "failed" : "ok";
        const bytes = Buffer.byteLength(text);
        recorder.record("tool.end", { name, bytes, res, ms: event.durationMs }, { step, turn });
      });
      if (piTurns === undefined) return;
      // pi's `turn_start` comes once for each round of its loop, and one prompt can have
      // several. A turn here is an agent run.
      pi.on("agent_start", () => {
        recorder.sessionTurn ??= { n: recorder.record("turn", { org: piTurns }) };
      });
      // Assume the current round failed until `turn_end` supplies its outcome.
      pi.on("turn_start", () => {
        stopReason = "error";
      });
      pi.on("turn_end", (event) => {
        stopReason = event.message?.stopReason;
      });
      pi.on("agent_settled", (event) => {
        const cut = event.aborted === true || stopReason === "aborted";
        const res = cut ? "cut-off" : stopReason === "error" ? "failed" : "ok";
        recorder.endTurn(recorder.sessionTurn ?? {}, { org: piTurns, res });
        recorder.sessionTurn = undefined;
      });
    }) as (pi: unknown) => void,
  };
}
