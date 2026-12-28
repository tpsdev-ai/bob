// extension.ts — bob's own pi extension that records tool calls into the
// audit trail. It is registered after every extension that can refuse a tool
// call, so a call refused before this listener runs leaves no `tool` line; its
// `tool_execution_end` then becomes a `tool.no` with the gate's reason.
//
// A call that reached this listener is remembered even when its `tool` line
// could not be written, so its end is always a `tool.end` (with `step` only
// when the line has a number).
//
// `tool` says that bob let the call through, directly before pi runs it. pi can still
// drop a call in that moment, when the turn is cancelled: its `tool.end` is then
// `failed`, as for a tool that was cut off while it ran.
//
// In `piTurns` mode the extension also records one turn for each agent run, from
// `agent_start` to `agent_settled`, which pi awaits before it shuts down. That is how the
// terminal sessions (`bob launch` and the setup sessions) get their turn lines.

import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import type { TrailRecorder, TrailTurn } from "./record.js";
import type { ToolRefusals } from "./refusals.js";

interface ToolEvent {
  toolCallId: string;
  toolName: string;
}

interface ToolEndEvent extends ToolEvent {
  isError?: boolean;
  durationMs?: number;
  result?: { content?: { text?: string }[] };
}

/** The part of pi's extension interface that this file uses. */
interface TrailPi {
  on(event: "tool_call", handler: (event: ToolEvent) => void): void;
  on(event: "tool_execution_end", handler: (event: ToolEndEvent) => void): void;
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

export function createTrailExtension(
  recorder: TrailRecorder,
  refusals: ToolRefusals,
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
      /** The steps of the calls that were let through and have not ended, by call id. A model
       *  can give two calls one id, so each id has a queue. */
      const open = new Map<string, (number | undefined)[]>();
      /** The turn of a terminal session, and how pi's last message in it ended. */
      let piTurn: TrailTurn | undefined;
      let stopReason: string | undefined;
      pi.on("tool_call", ({ toolCallId: id, toolName: name }) => {
        recorder.setRegisteredTools(pi.getActiveTools());
        open.set(id, [
          ...(open.get(id) ?? []),
          recorder.record("tool", { name }, { turn: piTurn?.n }),
        ]);
      });
      pi.on("tool_execution_end", ({ toolCallId: id, toolName: name, ...event }) => {
        recorder.setRegisteredTools(pi.getActiveTools());
        const text = (event.result?.content ?? []).map((part) => part.text).join("");
        // Without a turn here the recorder takes the one that is open around this call.
        const turn = piTurn?.n;
        const steps = open.get(id) ?? [];
        if (steps.length === 0) {
          recorder.record(
            "tool.no",
            { name, why: refusals.take(id) ?? refusedWhy(text) },
            { turn },
          );
          return;
        }
        const step = steps.shift();
        const res = event.isError === true ? "failed" : "ok";
        const bytes = Buffer.byteLength(text);
        recorder.record("tool.end", { name, bytes, res, ms: event.durationMs }, { turn, step });
      });
      if (piTurns === undefined) return;
      // pi's `turn_start` comes once per MODEL REQUEST, so a prompt that needs two requests
      // would be two turns. A turn here is an agent run.
      pi.on("agent_start", () => {
        piTurn ??= { n: recorder.record("turn", { org: piTurns }) };
      });
      pi.on("turn_end", (event) => {
        stopReason = event.message?.stopReason;
      });
      pi.on("agent_settled", (event) => {
        const res = event.aborted === true ? "cut-off" : stopReason === "error" ? "failed" : "ok";
        recorder.record("turn.end", { org: piTurns, res }, { turn: piTurn?.n });
        piTurn = undefined;
      });
    }) as (pi: unknown) => void,
  };
}
