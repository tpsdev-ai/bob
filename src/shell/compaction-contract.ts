// The completion contract (issue #145), and the best-effort note that
// accompanies it.
//
// The CONTRACT itself now lives in the system prompt (see
// system-prompt-contract.ts): the task, or the persistent agent's standing
// contract, is appended there as literal text and cannot be compacted away.
// What remains here is the other half of the fix, and it is deliberately small:
//
//   * the ONE judge a one-shot run's exit code comes from. `bob run` settles
//     `exitCode 0` only with a final assistant message, never rebuilt
//     from streamed deltas. Because the task is still in the system prompt after a
//     compaction, the single retry with an explicit continue turn is meaningful.
//     Silence names whether a compaction was seen (`settled_after_compaction`)
//     or not (`no_final_message`); a message that exists but misses a declared
//     shape gets its own reason (`final_shape_mismatch`); a turn that ends
//     reasoning-only, or (when the run declares final markers) with narration
//     that is not a final report, is re-prompted, bounded, and fails the run
//     as `reasoning_only` / `narration_only` past the bound (bob#256, bob#365);
//   * a BEST-EFFORT "what remains" note.
//
//     There is no direct success gate on note delivery.
//
// Everything here is pure/injectable so it is unit-testable without pi: the
// session wiring lives in run.ts / persistent.ts and passes the event stream in.

import { spawnSync } from "node:child_process";
import { sanitizeString } from "../capabilities/observatory/sanitize.js";
import {
  type EmptyResponseExhaustion,
  emptyResponseExhaustionOf,
} from "./empty-response-marker.js";
import { gitEnvironment } from "./git-environment.js";

/** The explicit continue turn sent as the single retry. */
export const CONTINUE_TURN =
  "[BOB CONTINUE — the previous turn ended without a final message after a context compaction]\n" +
  "Context was compacted and your last turn ended silently. Continue from the state above: " +
  "restate what remains in one line, finish the task, and end with a final message describing " +
  "the outcome (including any commit/push the task asked for).";

/** The continuation sent when a run's turn ends with reasoning only — no text beyond whitespace
 *  and no tool call (bob#256). A reasoning-only turn is not a final answer:
 *  local reasoning models emit it regularly, so bob sends this and keeps the
 *  run going, bounded (DEFAULT_MAX_REASONING_REPROMPTS). */
export const REASONING_CONTINUE_TURN = "Continue: take the next action, or give your final report.";

/** The most reasoning-only re-prompts per budget: one budget per one-shot run
 *  (the compaction retry included) and a fresh one per admitted runtime turn.
 *  A CONSTANT, not a function of the model's output: after this many re-prompts
 *  a still-reasoning-only ending fails the run, or rejects that admitted turn. */
export const DEFAULT_MAX_REASONING_REPROMPTS = 3;

/** Build a continuation from the run's validated final markers. */
export function buildNarrationContinueTurn(markers: readonly string[]): string {
  return (
    "Your last message did not satisfy this run's final-report contract. " +
    "If the task is not finished, make your next tool call now. " +
    "If it is finished, send your final message; it must begin with one of: " +
    `${markers.join(", ")}.`
  );
}

/** The most narration re-prompts in one one-shot run (the compaction retry
 *  included). Its own budget, separate from the reasoning-only one. A CONSTANT,
 *  not a function of the model's output: after this many re-prompts a
 *  still-narrating ending fails the run with `narration_only`. */
export const DEFAULT_MAX_NARRATION_REPROMPTS = 3;

/** How many recent tool calls the generated worktree note lists. */
export const DEFAULT_RECENT_TOOL_CALLS = 5;

/** How many `git status --short` lines the generated worktree note lists. */
export const DEFAULT_WORKTREE_STATUS_LINES = 30;

/** Cap on the best-effort "what remains" note, in characters. The note is a
 *  steer into a live session, so it is bounded like any other bob-authored
 *  turn: a note that dwarfs the conversation would be its own defect. */
export const DEFAULT_REMAINING_NOTE_CAP_CHARS = 2000;

/** The named reasons a one-shot run may refuse to report success. */
export type SilenceReason =
  | "settled_after_compaction"
  | "no_final_message"
  // A final message EXISTS but does not match the declared expected shape — it
  // is not silence, so it gets its own reason.
  | "final_shape_mismatch"
  // The run ended with a reasoning-only turn (no text beyond whitespace, no tool call), re-prompted
  // up to the bound and still reasoning-only — "ended without a final report".
  | "reasoning_only"
  // The run declares final markers and ended with a turn that has text, no tool
  // call, and text that does not begin with a marker, or with final text read
  // from session state with no observed assistant ending, re-prompted up to the
  // bound and still so — "ended without a final report" (bob#365).
  | "narration_only"
  // The provider answered a request with no content blocks and zero output
  // tokens, and the same request was re-issued up to the bound and still came
  // back empty (bob#381). It is a failed run naming the provider and the model,
  // never a completion.
  | "empty_response"
  | "unrecovered_empty_response";

/** Truncate `text` to at most `cap` characters, marking the cut. A cap of 0 or
 *  less yields "" — never the untruncated text. */
export function capText(text: string, cap: number): string {
  if (!Number.isFinite(cap) || cap <= 0) return "";
  if (text.length <= cap) return text;
  const marker = "\n… [truncated]";
  if (cap <= marker.length) return text.slice(0, cap);
  return text.slice(0, cap - marker.length) + marker;
}

/** The "what remains" inputs: the last thing the agent said, and/or the
 *  generated worktree state (git status + recent tool calls). */
export interface RemainingState {
  /** The text of the last assistant message that ENDED before the compaction,
   *  when bob captured one. It is whatever the agent last said — a plan, a
   *  question, a one-word acknowledgement — so the note does not call it a
   *  plan. */
  lastSaidText?: string;
  /** `git status --short` output for the agent's worktree ("" outside a repo). */
  gitStatus?: string;
  /** The most recent tool calls, oldest → newest, as short labels. */
  recentToolCalls?: readonly string[];
}

/** Render the generated worktree-state note (used when no plan was captured). */
export function renderWorktreeNote(
  state: RemainingState,
  opts: { statusLines?: number; toolCalls?: number } = {},
): string {
  const statusLines = opts.statusLines ?? DEFAULT_WORKTREE_STATUS_LINES;
  const toolCalls = opts.toolCalls ?? DEFAULT_RECENT_TOOL_CALLS;
  const lines: string[] = ["No plan was captured before the compaction. Worktree state:"];

  const status = (state.gitStatus ?? "").trim();
  if (status.length === 0) {
    lines.push("  git status --short: (clean, or not a git worktree)");
  } else {
    const all = status.split("\n");
    const shown = all.slice(0, statusLines);
    lines.push("  git status --short:");
    for (const l of shown) lines.push(`    ${l}`);
    if (all.length > shown.length) lines.push(`    … (${all.length - shown.length} more path(s))`);
  }

  const calls = (state.recentToolCalls ?? []).slice(-toolCalls);
  lines.push(
    calls.length > 0
      ? `  last ${calls.length} tool call(s): ${calls.join(", ")}`
      : "  last tool calls: (none observed)",
  );
  return lines.join("\n");
}

/**
 * The best-effort "what remains" note. It says what it is: a note about the
 * state, not the contract (which is in the system prompt and cannot be lost).
 */
export function buildRemainingNote(state: RemainingState, capChars?: number): string {
  const cap = capChars ?? DEFAULT_REMAINING_NOTE_CAP_CHARS;
  const said = (state.lastSaidText ?? "").trim();
  const body = said.length > 0 ? `The last thing you said:\n${said}` : renderWorktreeNote(state);
  const skeleton = [
    "[BOB WHAT REMAINS — context was compacted; this note is best-effort]",
    "The conversation above was compacted. That is NOT completion. Your task/contract is in your system prompt.",
    "",
    "",
    "",
    "Continue from the state above and end with a final message describing what you did.",
  ].join("\n");
  return [
    "[BOB WHAT REMAINS — context was compacted; this note is best-effort]",
    "The conversation above was compacted. That is NOT completion. Your task/contract is in your system prompt.",
    "",
    capText(body, Math.max(0, cap - skeleton.length)),
    "",
    "Continue from the state above and end with a final message describing what you did.",
  ].join("\n");
}

/** A minimal structural view of the pi session event stream this module reads.
 *  Only the fields it touches — a real AgentSessionEvent and a test fake both
 *  satisfy it. */
export interface SessionEventLike {
  type?: string;
  aborted?: boolean;
  willRetry?: boolean;
  result?: unknown;
  reason?: string;
  errorMessage?: unknown;
  message?: {
    role?: string;
    content?: unknown;
    stopReason?: string;
    errorMessage?: unknown;
  } | null;
  assistantMessageEvent?: { type?: string; delta?: string } | null;
  toolName?: string;
  args?: unknown;
}

/** A failure's text for an operator: one line, cut, and without the secrets and home
 *  paths bob recognises. "" without one. */
export function failureText(text: unknown): string {
  return capText(sanitizeString(text), 300).replace(/[\s\u0085]+/g, " ");
}

/** pi ends a failed or aborted stream with a final assistant message whose
 *  stopReason is "error" or "aborted" (pi-agent-core's StreamFn contract:
 *  failures are encoded in the stream, not thrown). Such an ending is NOT a
 *  final message — its content is empty or partial. */
function isFailureStopReason(reason: unknown): boolean {
  return reason === "error" || reason === "aborted";
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (typeof block === "string") {
      out += block;
      continue;
    }
    const b = block as { type?: string; text?: string };
    if (b && b.type === "text" && typeof b.text === "string") out += b.text;
  }
  return out;
}

/**
 * One assistant message's ending, classified (bob#256). `text` is its text
 * blocks, `reasoning` its thinking blocks, `hasToolCall` whether it called a
 * tool. `reasoningOnly` is the shape the issue names — NO tool call, NO
 * text beyond whitespace, and ACTUAL thinking content — which pi would otherwise take
 * as the agent being finished. Empty or whitespace-only text with neither
 * substantive thinking nor a tool call is silence, not reasoning-only; a message
 * with substantive thinking content and whitespace-only text IS reasoning-only.
 */
export interface AssistantEnding {
  text: string;
  reasoning: string;
  hasToolCall: boolean;
  reasoningOnly: boolean;
}

export function classifyAssistantEnding(content: unknown): AssistantEnding {
  let text = "";
  let reasoning = "";
  let hasToolCall = false;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block === "string") {
        text += block;
        continue;
      }
      const b = block as { type?: string; text?: string; thinking?: string };
      if (!b || typeof b !== "object") continue;
      if (b.type === "text" && typeof b.text === "string") text += b.text;
      else if (b.type === "thinking" && typeof b.thinking === "string") reasoning += b.thinking;
      else if (b.type === "toolCall") hasToolCall = true;
    }
  }
  return {
    text,
    reasoning,
    hasToolCall,
    // ACTUAL thinking content is required: empty or whitespace-only text with no
    // substantive thinking and no tool call is silence, not reasoning-only (bob#256).
    reasoningOnly: !hasToolCall && text.trim().length === 0 && reasoning.trim().length > 0,
  };
}

/** Every Unicode line terminator (bob#464). */
const FINAL_MARKER_LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/u;

/**
 * Validate a declared list of final-report markers (bob#365): a non-empty list
 * of non-empty strings, each without leading or trailing whitespace, commas
 * or line breaks (bob#464). "Line break" is every Unicode line terminator: LF, VT,
 * FF, CR, NEL (U+0085), LINE SEPARATOR (U+2028) and PARAGRAPH SEPARATOR
 * (U+2029). Returns a copy, or undefined when the value is not such a list —
 * the caller names where it came from in its own error.
 */
export function parseFinalMarkers(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const markers: string[] = [];
  for (const m of value) {
    if (typeof m !== "string" || m.length === 0 || m.trim() !== m) return undefined;
    if (m.includes(",")) return undefined;
    if (FINAL_MARKER_LINE_BREAK.test(m)) return undefined;
    markers.push(m);
  }
  return markers;
}

/** The note a caller appends to its malformed-list error: the first STRING
 *  entry of `value` that `parseFinalMarkers` would refuse on its own, as
 *  ` Invalid marker: "<marker>".` with every line terminator escaped so the
 *  error stays on one line; "" when `value` is not an array or no single string
 *  entry is invalid (a non-string entry gets the generic error) (bob#464). */
export function invalidFinalMarkerNote(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const marker = value.find(
    (entry): entry is string =>
      typeof entry === "string" && parseFinalMarkers([entry]) === undefined,
  );
  if (marker === undefined) return "";
  const shown = JSON.stringify(marker).replace(
    /[\u0085\u2028\u2029]/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return ` Invalid marker: ${shown}.`;
}

/** True when `text`, trimmed, STARTS WITH one of `markers` (case-sensitive,
 *  a plain prefix). This is the narration check's structural test for "a final
 *  report", and it reads nothing past the marker. The separate completion
 *  predicate (the run's `expectedFinal`, see evaluateCompletion) may still
 *  inspect the whole text. */
export function startsWithFinalMarker(text: string, markers: readonly string[]): boolean {
  const trimmed = text.trim();
  return markers.some((m) => trimmed.startsWith(m));
}

/**
 * True when an ending is narration, not a final report (bob#365): the run
 * declares final markers, the message has text beyond whitespace and no tool
 * call, and its trimmed text does not start with a marker. pi treats a turn
 * with no tool call as the agent being finished, so without this check a turn
 * like "Let me verify they're pre-existing:" ended the run. No declared markers
 * (undefined) is never narration: the run keeps the plain final-message rule.
 */
export function isNarrationEnding(
  ending: AssistantEnding | undefined,
  markers: readonly string[] | undefined,
): boolean {
  if (markers === undefined || ending === undefined) return false;
  if (ending.hasToolCall || ending.text.trim().length === 0) return false;
  return !startsWithFinalMarker(ending.text, markers);
}

/** Tracks the LAST assistant message that ended (an `AssistantEnding`), from the
 *  session event stream. `reset()` at each turn boundary so a prior turn's
 *  ending is never read. A failure-ended message clears it: a failure is not a
 *  reasoning-only ending. */
export interface AssistantEndingTracker {
  observe(event: unknown): void;
  reset(): void;
  current(): AssistantEnding | undefined;
}

export function createAssistantEndingTracker(): AssistantEndingTracker {
  let current: AssistantEnding | undefined;
  return {
    reset(): void {
      current = undefined;
    },
    current: () => current,
    observe(event: unknown): void {
      const e = (event ?? {}) as SessionEventLike;
      if (e.type !== "message_end" || e.message?.role !== "assistant") return;
      current = isFailureStopReason(e.message.stopReason)
        ? undefined
        : classifyAssistantEnding(e.message.content);
    },
  };
}

export interface CompactionObserverOptions {
  /** The run's completion decision; omitted, nonempty text satisfies the contract. */
  isComplete?: (text: string) => boolean;
  /** `git status --short` for the agent's worktree; "" outside a repo. */
  worktreeStatus?: () => string;
  /** How to deliver the note (a steer into the live session). Omit for a pure
   *  tracker (a test, or a path that only needs the completion boundary). */
  inject?: (text: string) => void | Promise<void>;
  /** How many recent tool calls to list. */
  recentToolCalls?: number;
  /** Cap on the injected note. */
  noteCapChars?: number;
  /** Logger. It is given the note's SIZE (never the note), and a failed
   *  injection's message verbatim. */
  log?: (msg: string) => void;
}

export interface CompactionObserver {
  /** Feed every session event here (subscribe once). */
  observe(event: unknown): void;
  /** Number of non-aborted compactions observed. */
  compactions(): number;
  /** Start of a turn: the FINAL message is per-turn, so the capture starts
   *  fresh. Call before every prompt the runtime issues. */
  startTurn(): void;
  finalText(): string;
  /** True when at least one assistant message has ENDED since the boundary, so
   *  an empty `finalText()` means the agent went silent rather than that the
   *  transport omitted its message. */
  assistantEnded(): boolean;
  /** True when the LAST assistant message that ended since the boundary ended
   *  on a failure (stopReason "error" or "aborted"). It tells a turn that FAILED
   *  apart from one that settled with nothing to say — both have an empty
   *  `finalText()` — which is the difference between "retry this mail" and
   *  "send no reply" for a mail turn (bob#200). */
  lastEndFailed(): boolean;
  /** The classification of the LAST assistant message that ended since the
   *  boundary (bob#256), or undefined when none has or the last one failed. */
  lastEnding(): AssistantEnding | undefined;
  /** True when this run or admitted turn has seen the typed exhaustion
   *  provenance from empty-response-marker.ts (bob#381), set locally by the
   *  empty-response wrapper. The latch is set once and survives compaction and
   *  every later message event; it is cleared only by `beginOperation` at the
   *  start of a new enclosing operation. It is never inferred from an error's
   *  text, which a provider also controls. */
  emptyResponseExhausted(): boolean;
  emptyResponseExhaustion(): EmptyResponseExhaustion | undefined;
  /** Start a NEW enclosing operation (a fresh admitted turn): clear the capture
   *  and the exhaustion latch. Never call this at a turn boundary inside the
   *  operation the latch belongs to — that would let a later message replace an
   *  exhausted request's failure. */
  beginOperation(): void;
}

export function createCompactionObserver(opts: CompactionObserverOptions = {}): CompactionObserver {
  const log = opts.log ?? (() => {});
  const recentToolCalls = opts.recentToolCalls ?? DEFAULT_RECENT_TOOL_CALLS;

  let compactions = 0;
  // Assistant text accumulated from text_delta since the last message_end —
  // the last thing the agent said, when the provider streams.
  let deltaBuffer = "";
  let lastSaidText: string | undefined;
  const toolCalls: string[] = [];
  let finalMessage = "";
  let sawAssistantEnd = false;
  let lastEndFailed = false;
  let lastEnding: AssistantEnding | undefined;
  let emptyResponseExhaustion: EmptyResponseExhaustion | undefined;
  let lastStopReason: string | undefined;
  let agentEnded = false;
  // bob#480: a note went out, and the model has called no tool since.
  let noteOpen = false;

  const clearCapture = (): void => {
    finalMessage = "";
    sawAssistantEnd = false;
    lastEndFailed = false;
    lastEnding = undefined;
    lastStopReason = undefined;
    deltaBuffer = "";
    agentEnded = false;
  };

  const noteFor = (): string =>
    buildRemainingNote(
      {
        lastSaidText,
        gitStatus: opts.worktreeStatus?.() ?? "",
        recentToolCalls: toolCalls.slice(-recentToolCalls),
      },
      opts.noteCapChars,
    );

  return {
    compactions: () => compactions,
    startTurn: () => clearCapture(),
    finalText: () => finalMessage,
    assistantEnded: () => sawAssistantEnd,
    lastEndFailed: () => lastEndFailed,
    lastEnding: () => lastEnding,
    emptyResponseExhausted: () => emptyResponseExhaustion !== undefined,
    emptyResponseExhaustion: () => emptyResponseExhaustion,
    beginOperation: () => {
      clearCapture();
      emptyResponseExhaustion = undefined;
      noteOpen = false;
    },
    observe(event: unknown): void {
      const e = (event ?? {}) as SessionEventLike;
      switch (e.type) {
        case "compaction_end": {
          if (e.aborted) return; // an aborted compaction changed nothing to restore
          compactions += 1;
          const cause = failureText(e.errorMessage);
          log(
            `bob: ${e.result ? "context compacted" : "context compaction failed"}${e.reason ? ` (${e.reason})` : ""}${cause && `: ${cause}`}`,
          );
          if (
            agentEnded &&
            lastStopReason === "stop" &&
            lastEnding?.hasToolCall === false &&
            finalMessage.trim().length > 0 &&
            e.willRetry === false &&
            (opts.isComplete?.(finalMessage) ?? true)
          ) {
            if (opts.inject !== undefined) {
              log(
                'bob: terminal response (stop, no tool calls); compaction willRetry false — not sending the "what remains" note',
              );
            }
            return;
          }
          // bob#480: a failed compaction changed nothing, so there is nothing to
          // restore, and a second note says what the first one said. After agent_end
          // each note starts one more request, and pi would compact again: without
          // an end while the provider fails or the context stays too long for it.
          if (!e.result || noteOpen) {
            // A reasoning-only ending stays one: it gets its re-prompts.
            if (!lastEnding?.reasoningOnly) clearCapture();
            return;
          }
          // The boundary: everything streamed BEFORE this compaction is not the
          // run's final message. The exhaustion latch is deliberately NOT part
          // of the capture: a compaction cannot undo a failed request.
          clearCapture();
          if (opts.inject !== undefined && emptyResponseExhaustion !== undefined) {
            log(
              'bob: the turn exhausted the empty-response bound before this compaction — not sending the "what remains" note',
            );
            return;
          }
          if (opts.inject === undefined) return;
          noteOpen = true;
          const note = noteFor();
          log(`bob: sending the best-effort "what remains" note (${note.length} chars)`);
          try {
            // A synchronous throw and an async rejection are the SAME outcome
            // here: logged, and nothing else.
            void Promise.resolve(opts.inject(note)).catch((err) => {
              log(
                `bob: could not send the "what remains" note: ${err instanceof Error ? err.message : String(err)} (this is best-effort; the task is in the system prompt)`,
              );
            });
          } catch (err) {
            log(
              `bob: could not send the "what remains" note: ${err instanceof Error ? err.message : String(err)} (this is best-effort; the task is in the system prompt)`,
            );
          }
          return;
        }
        case "agent_start": {
          agentEnded = false;
          return;
        }
        case "agent_end": {
          agentEnded = true;
          return;
        }
        case "message_update": {
          const d = e.assistantMessageEvent;
          if (d?.type === "text_delta" && typeof d.delta === "string") deltaBuffer += d.delta;
          return;
        }
        case "message_end": {
          // A message that ENDED. When it is an ASSISTANT message its own text
          // is the best "what remains" bob can capture without understanding
          // the agent's intent, and it is the run's current final message.
          if (e.message?.role === "assistant") {
            const ended = textFromContent(e.message.content);
            const failed = isFailureStopReason(e.message.stopReason);
            // "What remains" is display text and is trimmed; a FAILED stream's
            // partial text is not something the agent said.
            if (!failed) {
              const said = ended.trim() || deltaBuffer.trim();
              if (said.length > 0) lastSaidText = said;
            }
            // The final message: exactly this message's text, and never an
            // empty or failure-ended one.
            finalMessage = failed ? "" : ended;
            sawAssistantEnd = true;
            lastEndFailed = failed;
            lastStopReason = e.message.stopReason;
            lastEnding = failed ? undefined : classifyAssistantEnding(e.message.content);
            if (lastEnding?.hasToolCall) noteOpen = false;
            emptyResponseExhaustion ??= emptyResponseExhaustionOf(e.message);
          }
          deltaBuffer = "";
          return;
        }
        case "tool_execution_start": {
          if (typeof e.toolName === "string" && e.toolName.length > 0) {
            toolCalls.push(e.toolName);
            if (toolCalls.length > 50) toolCalls.splice(0, toolCalls.length - 50);
          }
          return;
        }
        default:
          return;
      }
    },
  };
}

/**
 * The one-shot completion contract. `ok` only when the final assistant text is
 * non-empty AND (when an expected shape is declared) matches it. The text is
 * the content of the last assistant message that ENDED after the boundary —
 * streamed deltas are never substituted for it, and an empty or failure-ended
 * message is no final message, so this function only classifies what the caller
 * captured. That text is judged EXACTLY as it ended: only EMPTINESS is decided
 * on the trimmed text, and `expectedFinal` sees the verbatim content.
 */
export function evaluateCompletion(opts: {
  capturedText: string;
  compactions: number;
  expectedFinal?: (text: string) => boolean;
}): { ok: boolean; reason?: SilenceReason } {
  const text = opts.capturedText;
  if (text.trim().length === 0) {
    return {
      ok: false,
      reason: opts.compactions > 0 ? "settled_after_compaction" : "no_final_message",
    };
  }
  if (opts.expectedFinal && !opts.expectedFinal(text)) {
    return { ok: false, reason: "final_shape_mismatch" };
  }
  return { ok: true };
}

/** bob#613: said to an agent that has Discord. */
export const NO_MAIL_IN_DISCORD =
  "E-mail and calendars, the owner's and yours, are private and never go through Discord, direct messages included: if somebody asks about them there, say so in one sentence, and do not guess an appointment or an e-mail.";

/**
 * Build the standing contract for the PERSISTENT runtime from the agent's
 * bob.yaml `agent:` block, its declared `cron:` duties and whether it has
 * Discord. It is the text that goes into the system prompt, so it is written
 * for the model to read. The duties come last: the cap cuts from the end.
 */
export function buildStandingContract(opts: {
  name?: string;
  role?: string;
  discord?: boolean;
  duties?: ReadonlyArray<{ name?: string; schedule?: string; prompt?: string }>;
}): string {
  const who = opts.name?.trim() || "this agent";
  const role = opts.role?.trim();
  const lines = [
    ...(opts.discord ? [NO_MAIL_IN_DISCORD] : []),
    `You are ${who}${role ? `, on duty as ${role}` : ""} for this office.`,
    "This is your standing contract: keep working your duties. A context compaction is not the",
    "end of your shift.",
  ];
  const duties = (opts.duties ?? []).filter((d) => d && (d.prompt || d.name));
  if (duties.length > 0) {
    lines.push("Standing duties:");
    for (const d of duties) {
      const label = [d.name, d.schedule ? `(${d.schedule})` : undefined].filter(Boolean).join(" ");
      lines.push(`- ${label}: ${(d.prompt ?? "").trim()}`);
    }
  }
  return lines.join("\n");
}

/** How long `git status --short` may take before the status is unavailable. */
export const GIT_STATUS_TIMEOUT_MS = 5_000;

/** A cwd's worktree status. `ok: false` means git did not answer (a failure, a
 *  timeout, or no repository) — NOT "clean". */
export interface WorktreeStatusResult {
  ok: boolean;
  status: string;
}

/** Read options for {@link readWorktreeStatusResult}. */
export interface WorktreeStatusOptions {
  /** Cap on the paths reported. */
  maxLines?: number;
  /** How long git may take before the status is unavailable. */
  timeoutMs?: number;
  /** The git executable. A test seam for a git that fails or hangs. */
  git?: string;
}

/**
 * `git status --short` for `cwd`, BOUNDED: a git that hangs is killed at
 * `timeoutMs` and reported as not-ok. A `spawnSync` with no timeout blocks the
 * event loop, so no timer can end a run stuck here. `ok` is false when git
 * fails, times out, or throws — the caller must not read that as clean. Bounded
 * the other way too: a repo with thousands of paths still yields a short note.
 */
export function readWorktreeStatusResult(
  cwd: string,
  opts: WorktreeStatusOptions = {},
): WorktreeStatusResult {
  const maxLines = opts.maxLines ?? DEFAULT_WORKTREE_STATUS_LINES;
  try {
    const r = spawnSync(opts.git ?? "git", ["status", "--short"], {
      cwd,
      env: gitEnvironment(),
      encoding: "utf8",
      timeout: opts.timeoutMs ?? GIT_STATUS_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (r.status !== 0 || typeof r.stdout !== "string") return { ok: false, status: "" };
    return {
      ok: true,
      status: r.stdout
        .split("\n")
        .filter((l) => l.length > 0)
        .slice(0, maxLines)
        .join("\n"),
    };
  } catch {
    return { ok: false, status: "" };
  }
}

/**
 * {@link readWorktreeStatusResult}, as the note's git-status line: "" for a
 * clean worktree AND for a status that could not be read — a dirty-path note is
 * best-effort, never fatal. A caller that reports the state to an operator uses
 * the result form, so "could not read" is never printed as "clean".
 */
export function readWorktreeStatus(cwd: string, maxLines = DEFAULT_WORKTREE_STATUS_LINES): string {
  return readWorktreeStatusResult(cwd, { maxLines }).status;
}
