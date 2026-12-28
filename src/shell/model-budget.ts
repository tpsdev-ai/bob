// bob#214 — the model's budget: its context window, its output cap, when to
// compact, and how much to think.
//
// What pi already has, and bob configures rather than reimplements:
//   * the COMPACTION trigger — pi's `shouldCompact(tokens, window, settings)` is
//     `tokens > window - reserveTokens`, and `reserveTokens` is a pi setting. A
//     threshold of 0.5 is therefore `reserveTokens = window - floor(window * 0.5)`
//     in the session's in-memory settings (`compactionSettingsFor`);
//   * the COMPACTION itself — pi's own threshold path (`_checkCompaction` →
//     `_runAutoCompaction`), with its events, session entries, extension hooks
//     and retry settings. bob never summarizes anything itself;
//   * the THINKING level — pi's session option `thinkingLevel`, which pi clamps
//     to what the model declares and hands each provider in that provider's own
//     request shape;
//   * the OUTPUT cap — pi sends `maxTokens` (clamped to the room left in the
//     window) on every request, from the model's `maxTokens`. That token count,
//     sent to the server, is the cap.
//
// What pi lacks, and bob adds as small hooks on pi's public surfaces:
//   * a RUNTIME override of a model's context window / output cap. pi reads them
//     from models.json or its catalog; bob wraps the model runtime's `getModel`
//     so the configured pair always resolves with the configured numbers
//     (`applyModelLimits`), including after pi refreshes the session's model;
//   * a CHECKPOINT for a compaction between model calls. pi compacts before the
//     next assistant response when its projected context is over the threshold
//     (the session's `prepareNextTurnWithContext`); bob wraps that hook and, on
//     the same projected estimate and threshold, builds a checkpoint note
//     saying the context was compacted and the task continues, then runs pi's
//     hook. When that hook completes a compaction, bob's compaction_end
//     listener calls steer with the note (`installMidRunCompaction`);
//   * a BACKSTOP for a provider that ignores the output cap. bob wraps the
//     agent's stream function and ends a stream after more streamed pieces than
//     the token cap pi sent (`capOutputStream`). It counts pieces, not tokens:
//     never early, possibly late (see there).

import { isDeepStrictEqual } from "node:util";
import {
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  parseStreamingJson,
} from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { shouldCompact } from "@earendil-works/pi-coding-agent";
import { boundedOutputCap } from "./provider-turn-budget.js";
import { ModelBudgetError, type ModelLimits, PI_KEEP_RECENT_TOKENS } from "./session-budget.js";

export {
  ModelBudgetError,
  type ModelLimits,
  PI_KEEP_RECENT_TOKENS,
  parseCompactionThreshold,
  parseSessionBudget,
  parseThinkingSetting,
  positiveTokens,
  SESSION_BUDGET_KEYS,
  type SessionBudget,
  THINKING_SETTINGS,
  type ThinkingSetting,
} from "./session-budget.js";

/**
 * pi's compaction settings for a threshold: pi compacts when
 * `contextTokens > window - reserveTokens`, so the threshold IS the reserve.
 * Refuses a threshold whose token count is at or below the tokens pi keeps
 * verbatim after a compaction (it could not shrink the context).
 */
export function compactionSettingsFor(
  contextWindow: number,
  threshold: number,
): { reserveTokens: number; thresholdTokens: number } {
  const thresholdTokens = Math.floor(contextWindow * threshold);
  if (thresholdTokens <= PI_KEEP_RECENT_TOKENS) {
    throw new ModelBudgetError(
      `bob: compaction_threshold ${threshold} of a ${contextWindow}-token context window is ${thresholdTokens} tokens, at or below the ${PI_KEEP_RECENT_TOKENS} tokens pi keeps verbatim after a compaction — a compaction could not shrink the context. Remedy: raise session.compaction_threshold (bob.yaml) or check provider.context_window.`,
    );
  }
  return { reserveTokens: contextWindow - thresholdTokens, thresholdTokens };
}

/**
 * The session's model must have a declared window, and the declaration must
 * describe the pair the session runs. Returns the limits; throws a named
 * refusal otherwise. There is no default: a window bob guessed can disagree
 * with the server, which is the defect this exists for.
 *
 * The remedy names the key that would declare THIS pair, from bob.yaml's own
 * provider/model (`yamlModel`, pi's provider id): `provider.context_window` for
 * bob.yaml's provider.model; a `provider.models` entry with the model's id for
 * any other model on that provider (a `--model` override); and, for a different
 * provider, that bob.yaml declares windows for its own provider only.
 */
export function requireModelLimits(input: {
  provider: string;
  model: string;
  limits: ModelLimits | undefined;
  bobYamlPath: string;
  /** bob.yaml's own provider (pi's id) and provider.model, when known. */
  yamlModel?: { provider: string; model: string };
}): ModelLimits {
  const { limits, yamlModel } = input;
  const pair = `${input.provider}/${input.model}`;
  if (limits === undefined) {
    const refusal = `bob: refusing to start a session for ${pair} without a declared context window — bob does not guess it (a model default can disagree with the server).`;
    const window = `set to the context length the server enforces for ${input.model}`;
    let remedy: string;
    if (yamlModel !== undefined && yamlModel.provider !== input.provider) {
      remedy = `${input.bobYamlPath} declares context windows only for its own provider, ${yamlModel.provider} (provider.name); this session runs ${input.provider}. Run on bob.yaml's provider, or set provider.name, provider.model and provider.context_window in bob.yaml to the pair this session runs.`;
    } else if (yamlModel !== undefined && yamlModel.model !== input.model) {
      remedy = `${input.model} is not bob.yaml's provider.model (${yamlModel.model}), so its window is a provider.models entry. Add one under "provider:" in ${input.bobYamlPath}: "models:", then "- id: ${input.model}" with "context_window: <tokens>", ${window}.`;
    } else if (yamlModel !== undefined) {
      remedy = `add "context_window: <tokens>" under "provider:" in ${input.bobYamlPath}, ${window}.`;
    } else {
      remedy = `in ${input.bobYamlPath}, add "context_window: <tokens>" under "provider:" when ${input.model} is provider.model, otherwise a provider.models entry ("- id: ${input.model}" with "context_window: <tokens>"), ${window}.`;
    }
    throw new ModelBudgetError(`${refusal} Remedy: ${remedy}`);
  }
  if (limits.provider !== input.provider || limits.model !== input.model) {
    // Unreachable from bob's entry paths, which resolve the limits for the pair
    // they run; a caller that changes provider/model after resolving is refused.
    throw new ModelBudgetError(
      `bob: the declared context window this session was given describes ${limits.provider}/${limits.model}, but this session runs ${pair}. Remedy: resolve the session's config for the model it runs (the way \`bob run --model\` does) instead of changing provider or model afterwards.`,
    );
  }
  if (limits.maxOutputTokens !== undefined && limits.maxOutputTokens >= limits.contextWindow) {
    throw new ModelBudgetError(
      `bob: provider.max_output_tokens (${limits.maxOutputTokens}) must be smaller than provider.context_window (${limits.contextWindow}) in ${input.bobYamlPath}.`,
    );
  }
  return limits;
}

/** The structural slice of pi's ModelRuntime this module wraps. */
interface ModelLookup {
  getModel(provider: string, modelId: string): unknown;
}

const LIMITS_MARK = Symbol.for("bob.modelLimits");

/**
 * Make the configured pair resolve with the configured window (and output cap)
 * everywhere pi looks it up: session creation, a restored session, and pi's
 * refresh after an extension registers a provider. Wraps the runtime's
 * `getModel` once; a second call replaces the limits it applies.
 *
 * bob#306: `turnOutputCap` is a keyless row's per-turn budget. The model's
 * `maxTokens` becomes the smaller of it and the output cap the model has
 * without it, when it has one (`provider.max_output_tokens`, else the model's
 * own `maxTokens`).
 */
export function applyModelLimits(
  runtime: object,
  limits: ModelLimits,
  turnOutputCap?: number,
): void {
  const target = runtime as ModelLookup & {
    [LIMITS_MARK]?: { limits: ModelLimits; turnOutputCap: number | undefined };
  };
  const existing = target[LIMITS_MARK];
  if (existing) {
    existing.limits = limits;
    existing.turnOutputCap = turnOutputCap;
    return;
  }
  const state = { limits, turnOutputCap };
  target[LIMITS_MARK] = state;
  const original = target.getModel.bind(target);
  target.getModel = (provider: string, modelId: string) => {
    const model = original(provider, modelId);
    const l = state.limits;
    if (model === undefined || model === null || provider !== l.provider || modelId !== l.model) {
      return model;
    }
    const modelCap = l.maxOutputTokens ?? (model as { maxTokens?: unknown }).maxTokens;
    const maxTokens =
      state.turnOutputCap === undefined
        ? l.maxOutputTokens
        : typeof modelCap === "number" && Number.isFinite(modelCap) && modelCap > 0
          ? Math.min(state.turnOutputCap, modelCap)
          : state.turnOutputCap;
    return {
      ...(model as object),
      contextWindow: l.contextWindow,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    };
  };
}

// ─── Compaction between model calls ─────────────────────────────────────────

/** The note bob passes to steer when pi reports a completed compaction during
 *  next-turn preparation. It states plainly that the task is not over. */
export function checkpointText(input: {
  contextTokens: number;
  thresholdTokens: number;
  contextWindow: number;
}): string {
  return [
    "[BOB CONTEXT CHECKPOINT — the context was compacted between model calls]",
    `The conversation reached ${input.contextTokens} tokens, over this session's compaction threshold (${input.thresholdTokens} of a ${input.contextWindow}-token context window).`,
    "This is not the end of the task. Continue from the state above.",
  ].join("\n");
}

/** What the mid-run check needs from a pi AgentSession (structural, so a test
 *  can drive it without pi). */
export interface MidRunCompactionSession {
  agent: {
    prepareNextTurnWithContext?: (turn: NextTurnContext, signal?: AbortSignal) => unknown;
  };
  settingsManager: {
    getCompactionSettings(model?: { provider: string; id: string }): {
      enabled: boolean;
      reserveTokens: number;
      keepRecentTokens: number;
    };
  };
  readonly model: { contextWindow?: number; provider: string; id: string } | undefined;
  /** pi's projected context size: the last valid usage plus estimated trailing messages. */
  getContextUsage(): { tokens: number | null } | undefined;
  steer(text: string): Promise<void>;
  subscribe(listener: (event: never) => void): () => void;
}

/** The fields of pi-agent-core's PrepareNextTurnContext this reads. */
export interface NextTurnContext {
  message: { stopReason?: string };
  toolResults: ReadonlyArray<unknown>;
}

/**
 * bob#225: the ONE rule for a token count that may count as evidence of the
 * context's size, for re-arming the checkpoint or for a checkpoint itself: a
 * finite number greater than zero. Anything else is "no evidence". The lower
 * bound is pi's own: its compaction code skips an assistant message whose
 * usage's `calculateContextTokens` is not above zero ("all-zero usage", in its
 * words) as having no valid usage data. The finite requirement is bob's.
 */
function validTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Checkpoint a compaction BETWEEN model calls. bob wraps the session's
 * `prepareNextTurnWithContext`, the hook in which pi compacts before the next
 * assistant response. After every turn that ended in tool calls, pi's projected
 * context size (`getContextUsage`, when valid under `validTokenCount`) is
 * compared with pi's own `shouldCompact` under the session's compaction settings
 * for its model. Over the threshold, bob builds a checkpoint note and runs pi's
 * hook; when that hook completes a compaction, bob's compaction_end listener
 * calls steer with the note.
 *
 * Fails SAFE, i.e. toward pi's unchanged behaviour: if the steer cannot be
 * queued, or the check itself throws, pi's hook still runs. If pi did not
 * compact after a checkpoint (it declined, or the compaction failed), further
 * checkpoints are off until a compaction succeeds.
 *
 * After a checkpoint, the check does not checkpoint again for the same
 * threshold until it re-arms. A compaction can succeed yet leave the context
 * over the threshold; without this rule, each following tool turn still over it
 * would queue another checkpoint. Two readings re-arm the check, and each must
 * be valid under `validTokenCount` (a finite number above zero): a tool turn
 * evaluated here whose projected size is at or below the threshold, and a
 * successful compaction whose `estimatedTokensAfter` is at or below the current
 * threshold. A tool turn with no valid projected size neither re-arms the check
 * nor checkpoints. A compaction result with no valid estimate, or an estimate
 * above the threshold, leaves the check suppressed.
 */
export function installMidRunCompaction(
  session: MidRunCompactionSession,
  deps: { log?: (message: string) => void } = {},
): () => void {
  const log = deps.log ?? (() => {});
  // idle: may checkpoint; waiting: a checkpoint is waiting for pi's compaction;
  // suppressed: pi did not compact after the last checkpoint.
  let state: "idle" | "waiting" | "suppressed" = "idle";
  // The threshold the last checkpoint fired for, until the check re-arms (see
  // the note above). While it is set, a tool turn over that same threshold does
  // not checkpoint again.
  let checkpointedThreshold: number | null = null;
  let suppressLogged = false;
  // This hook's checkpoint note, until the hook completes.
  let pendingNote: string | undefined;
  // Whether a successful compaction's result puts the context at or below the
  // CURRENT threshold, by pi's own post-compaction estimate
  // (`estimatedTokensAfter`). An estimate above the threshold, one that is not
  // valid under `validTokenCount` (missing, non-numeric, non-finite, zero or
  // negative), or a threshold that cannot be computed is "not known to be at or
  // below": the suppression stays.
  const compactedAtOrBelowThreshold = (result: unknown): boolean => {
    try {
      const after = validTokenCount(
        result !== null && typeof result === "object"
          ? (result as { estimatedTokensAfter?: unknown }).estimatedTokensAfter
          : undefined,
      );
      if (after === undefined) return false;
      const contextWindow = session.model?.contextWindow ?? 0;
      if (contextWindow <= 0) return false;
      const { reserveTokens } = session.settingsManager.getCompactionSettings(session.model);
      return after <= contextWindow - reserveTokens;
    } catch {
      return false;
    }
  };
  const unsubscribe = session.subscribe(((event: { type?: string; result?: unknown }) => {
    if (event?.type !== "compaction_end") return;
    if (event.result !== undefined) {
      // Queue the hook's pending note as its compaction completes.
      if (pendingNote !== undefined) {
        const note = pendingNote;
        pendingNote = undefined;
        try {
          void Promise.resolve(session.steer(note)).catch((err) => {
            log(
              `bob: the context checkpoint could not be queued (${err instanceof Error ? err.message : String(err)})`,
            );
          });
        } catch (err) {
          log(
            `bob: the context checkpoint could not be queued (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }
      state = "idle";
      if (compactedAtOrBelowThreshold(event.result)) {
        // pi's estimate of the compacted context is valid and at or below the
        // threshold, so re-arm.
        checkpointedThreshold = null;
        suppressLogged = false;
      }
    } else if (state === "waiting") {
      state = "suppressed";
      log(
        "bob: the compaction after a context checkpoint did not complete; mid-run checkpoints are off until a compaction succeeds",
      );
    }
  }) as never);

  const checkpoint = async (turn: NextTurnContext): Promise<string | undefined> => {
    try {
      if (turn.message.stopReason !== "toolUse" || turn.toolResults.length === 0) return;
      if (state === "waiting") {
        // No compaction_end since the last checkpoint: pi declined to compact.
        state = "suppressed";
        log(
          "bob: pi did not compact after a context checkpoint; mid-run checkpoints are off until a compaction succeeds",
        );
        return;
      }
      if (state === "suppressed") return;
      const settings = session.settingsManager.getCompactionSettings(session.model);
      const contextWindow = session.model?.contextWindow ?? 0;
      if (!settings.enabled || contextWindow <= 0) return;
      // No valid projected size is no evidence of the context's size either
      // way: it neither re-arms nor checkpoints.
      const contextTokens = validTokenCount(session.getContextUsage()?.tokens);
      if (contextTokens === undefined) return;
      const thresholdTokens = contextWindow - settings.reserveTokens;
      if (!shouldCompact(contextTokens, contextWindow, settings)) {
        // At or below the threshold: re-arm, so a later tool turn over it may
        // checkpoint again.
        checkpointedThreshold = null;
        suppressLogged = false;
        return;
      }
      if (checkpointedThreshold === thresholdTokens) {
        // A checkpoint already fired for this threshold and no valid reading
        // has been at or below it since. Do not checkpoint again yet.
        if (!suppressLogged) {
          suppressLogged = true;
          log(
            `bob: the context is still over the compaction threshold (${thresholdTokens} of ${contextWindow}) after a checkpoint and a compaction; not checkpointing again for this threshold until a tool turn's projected size or a compaction's valid estimate is at or below it`,
          );
        }
        return;
      }
      const note = checkpointText({ contextTokens, thresholdTokens, contextWindow });
      checkpointedThreshold = thresholdTokens;
      // A new checkpoint starts a new cycle: its own later suppression is logged.
      suppressLogged = false;
      state = "waiting";
      log(
        `bob: context ${contextTokens} tokens is over the compaction threshold (${thresholdTokens} of ${contextWindow}); compacting between model calls`,
      );
      return note;
    } catch (err) {
      log(
        `bob: the mid-run compaction check failed (${err instanceof Error ? err.message : String(err)}); pi's own compaction check still runs`,
      );
    }
  };
  const previous = session.agent.prepareNextTurnWithContext;
  session.agent.prepareNextTurnWithContext = async (turn, signal) => {
    pendingNote = await checkpoint(turn);
    try {
      return await previous?.(turn, signal);
    } finally {
      // A note never outlives its hook.
      pendingNote = undefined;
    }
  };
  return () => {
    unsubscribe();
    session.agent.prepareNextTurnWithContext = previous;
  };
}

// ─── Output cap backstop ────────────────────────────────────────────────────

/** pi's stream-function shape (pi-agent-core StreamFn), derived from the
 *  session so bob does not import pi-agent-core directly. */
export type StreamFunction = AgentSession["agent"]["streamFunction"];

/** Marker bob sets on a message whose stream its backstop ended. */
export const OUTPUT_CAP_MARK = "bobOutputCap";
/** Why bob itself aborted a request: it went past its output cap. */
export class OutputBackstopError extends Error {}

/** A delta event that carries generated output: one streamed PIECE. */
function isOutputDelta(
  event: AssistantMessageEvent,
): event is Extract<AssistantMessageEvent, { delta: string }> {
  return (
    (event.type === "text_delta" ||
      event.type === "thinking_delta" ||
      event.type === "toolcall_delta") &&
    typeof event.delta === "string" &&
    event.delta.length > 0
  );
}

/**
 * The output cap pi sends for this request, in tokens: the caller's
 * `maxTokens`, else the model's, clamped to the room left in the window —
 * pi-ai's own `clampMaxTokensToContext`, applied to the same inputs its
 * providers use. Undefined when no positive cap applies (then pi sends none and
 * bob's backstop does nothing).
 *
 * bob#306: with `budget` (a keyless row's), the requested cap is
 * `boundedOutputCap`; the keyless transport holds the request bodies it sends
 * to the row to the same clamped cap.
 */
export function effectiveOutputCap(
  model: Parameters<StreamFunction>[0],
  context: Parameters<StreamFunction>[1],
  options: Parameters<StreamFunction>[2],
  budget?: number,
): number | undefined {
  const requested =
    budget === undefined
      ? (options?.maxTokens ?? model.maxTokens)
      : boundedOutputCap(budget, model.maxTokens, options?.maxTokens);
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) {
    return undefined;
  }
  const cap = clampMaxTokensToContext(model, context, requested);
  return Number.isFinite(cap) && cap > 0 ? cap : undefined;
}

/**
 * A BACKSTOP for a server that ignores the output cap it was sent. The cap is
 * the token count pi SENDS (`max_completion_tokens`/`max_tokens` on the
 * OpenAI-compatible path); a server that honours it stops there, and this never
 * fires. bob cannot count tokens in a stream, so the backstop counts streamed
 * PIECES (text, thinking and tool-call deltas with content) and, once more
 * pieces than the token cap have arrived, aborts the request and ends the
 * message with stopReason "length".
 *
 * Pieces are not tokens. A streaming server sends a piece only after it has
 * generated at least one token, so the backstop is never early: more pieces
 * than the cap means more tokens than the cap. It can be late: a piece that
 * carries several tokens counts once, so a server that packs tokens into pieces
 * is ended past its cap, or not at all when its whole answer arrives in no more
 * pieces than the cap. (A server or proxy that split one token across pieces
 * would break the "never early" premise; bob does not tokenize, so it cannot
 * detect that.)
 *
 * End-event backfills count once per block (bob#225 item 5): longer text or
 * thinking, or tool-call arguments differing from the accepted buffer's parse.
 *
 * What the wrapper forwards is built from the pieces it accepted, never copied
 * from pi-ai's shared partial: pi-ai emits every event with ONE mutable partial
 * message, and events queue ahead of their reader, so by the time an event is
 * read the partial can already hold output from later events — past the cut.
 * The wrapper therefore keeps its own message (`acceptedMessage`), forwards it
 * as each event's `partial`, and ends a cut stream with a copy of it: text and
 * thinking from accepted pieces, tool-call arguments parsed from accepted
 * pieces. OUTPUT_CAP_MARK is set so the run log can say bob cut it.
 *
 * The cut message's usage is ASSIGNED, not measured: the server's final count
 * never arrives, and bob does not count tokens. `usage.output` is the cap — by
 * the premise above a lower bound on the tokens the kept pieces carry — because
 * pi reads it to tell a length stop AT the requested cap (kept, as from a server
 * that honoured it) from one cut short by context pressure, which pi answers by
 * dropping the message, compacting and retrying (`isRecoverableLength`). The
 * prompt counts are 0 (unknown).
 */
export function capOutputStream(
  inner: StreamFunction,
  deps: { log?: (message: string) => void; outputBudget?: number } = {},
): StreamFunction {
  const log = deps.log ?? (() => {});
  const wrapped = async (
    model: Parameters<StreamFunction>[0],
    context: Parameters<StreamFunction>[1],
    options?: Parameters<StreamFunction>[2],
  ): Promise<AssistantMessageEventStream> => {
    const cap = effectiveOutputCap(model, context, options, deps.outputBudget);
    if (cap === undefined) return await inner(model, context, options);

    // bob's own abort, linked to the caller's: the caller aborting still aborts
    // the request, and the backstop can abort it without touching the caller's
    // signal.
    const controller = new AbortController();
    const upstream = options?.signal;
    if (upstream) {
      if (upstream.aborted) controller.abort(upstream.reason);
      else
        upstream.addEventListener("abort", () => controller.abort(upstream.reason), { once: true });
    }
    const source = await inner(model, context, { ...options, signal: controller.signal });
    const out = createAssistantMessageEventStream();
    const accepted = acceptedMessage(model);

    void (async () => {
      let pieces = 0;
      try {
        for await (const event of source) {
          // Count the end event's backfill, then a streamed piece.
          pieces += accepted.backfillPieces(event);
          if (isOutputDelta(event)) pieces += 1;
          if (pieces > cap) {
            // The piece that crossed the cap is neither applied nor forwarded.
            const message = accepted.cut(cap);
            controller.abort(
              new OutputBackstopError(`bob: output backstop: more than ${cap} streamed pieces`),
            );
            log(
              `bob: the provider streamed more than ${cap} pieces against the ${cap}-token output cap it was sent; bob ended the stream (stopReason "length")`,
            );
            out.push({ type: "done", reason: "length", message });
            out.end(message);
            return;
          }
          out.push(accepted.forward(event));
          if (event.type === "done") {
            out.end(event.message);
            return;
          }
          if (event.type === "error") {
            out.end(event.error);
            return;
          }
        }
        out.end(await source.result());
      } catch (err) {
        // The source failed outside its own event contract: end with an error
        // message rather than leaving the caller waiting.
        const message: AssistantMessage = {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: noUsage(),
          stopReason: "error",
          errorMessage: err instanceof Error ? err.message : String(err),
          timestamp: Date.now(),
        };
        out.push({ type: "error", reason: "error", error: message });
        out.end(message);
      }
    })();
    return out;
  };
  return wrapped as StreamFunction;
}

function noUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

type Block = AssistantMessage["content"][number];

/** A block's IDENTITY — the fields that name it, never its generated output —
 *  whitelisted per type. */
function identityOf(live: unknown, type: Block["type"]): Record<string, unknown> {
  const b = (live ?? {}) as Record<string, unknown>;
  const keys =
    type === "text"
      ? ["textSignature"]
      : type === "thinking"
        ? ["thinkingSignature", "redacted"]
        : ["id", "name", "thoughtSignature", "namespace"];
  const out: Record<string, unknown> = {};
  for (const k of keys) if (b[k] !== undefined) out[k] = b[k];
  return out;
}

/**
 * The message the backstop owns: the output it has ACCEPTED, and nothing else.
 *
 * Built only from each event's own values — a delta string, a `*_end` event's
 * final text, a finished tool call — in the order the wrapper forwards them.
 * The only reads of pi-ai's shared partial are a block's IDENTITY when an event
 * introduces or ends that block (a tool call's id and name, a signature), and
 * the request's start time on `start`; never its text, thinking or arguments.
 * The one object is forwarded as every event's `partial`, as pi-ai does with its
 * own, so a listener can be ahead of the event it handles but never sees a piece
 * the wrapper did not forward.
 */
function acceptedMessage(model: Parameters<StreamFunction>[0]): {
  forward(event: AssistantMessageEvent): AssistantMessageEvent;
  backfillPieces(event: AssistantMessageEvent): number;
  cut(cap: number): AssistantMessage;
} {
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: noUsage(),
    stopReason: "pending",
    timestamp: Date.now(),
  };
  // The accepted argument text of each tool call, by content index.
  const toolArgs = new Map<number, string>();
  const liveBlock = (event: { partial: AssistantMessage; contentIndex: number }): unknown =>
    event.partial?.content?.[event.contentIndex];

  const at = <T extends Block["type"]>(
    index: number,
    type: T,
  ): Extract<Block, { type: T }> | undefined => {
    const b = message.content[index];
    return b?.type === type ? (b as Extract<Block, { type: T }>) : undefined;
  };
  const text = (index: number, live: unknown) => {
    const existing = at(index, "text");
    if (existing) return existing;
    const block = { ...identityOf(live, "text"), type: "text", text: "" } as Extract<
      Block,
      { type: "text" }
    >;
    message.content[index] = block;
    return block;
  };
  const thinking = (index: number, live: unknown) => {
    const existing = at(index, "thinking");
    if (existing) return existing;
    const block = { ...identityOf(live, "thinking"), type: "thinking", thinking: "" } as Extract<
      Block,
      { type: "thinking" }
    >;
    message.content[index] = block;
    return block;
  };
  const toolCall = (index: number, live: unknown) => {
    const existing = at(index, "toolCall");
    if (existing) {
      // A call's id and name can arrive after its first piece; identity only.
      const id = identityOf(live, "toolCall");
      if (!existing.id && typeof id.id === "string") existing.id = id.id;
      if (!existing.name && typeof id.name === "string") existing.name = id.name;
      return existing;
    }
    toolArgs.set(index, "");
    const block = {
      id: "",
      name: "",
      ...identityOf(live, "toolCall"),
      type: "toolCall",
      arguments: {},
    } as Extract<Block, { type: "toolCall" }>;
    message.content[index] = block;
    return block;
  };

  return {
    forward(event) {
      switch (event.type) {
        case "start":
          // The request's start time, stamped once by the provider when it
          // creates the message (the usage record measures from it).
          if (typeof event.partial?.timestamp === "number") {
            message.timestamp = event.partial.timestamp;
          }
          break;
        case "text_start":
          text(event.contentIndex, liveBlock(event));
          break;
        case "text_delta":
          text(event.contentIndex, liveBlock(event)).text += event.delta;
          break;
        case "text_end":
          message.content[event.contentIndex] = {
            ...identityOf(liveBlock(event), "text"),
            type: "text",
            text: event.content,
          } as Block;
          break;
        case "thinking_start":
          thinking(event.contentIndex, liveBlock(event));
          break;
        case "thinking_delta":
          thinking(event.contentIndex, liveBlock(event)).thinking += event.delta;
          break;
        case "thinking_end":
          message.content[event.contentIndex] = {
            ...identityOf(liveBlock(event), "thinking"),
            type: "thinking",
            thinking: event.content,
          } as Block;
          break;
        case "toolcall_start":
          toolCall(event.contentIndex, liveBlock(event));
          break;
        case "toolcall_delta": {
          const block = toolCall(event.contentIndex, liveBlock(event));
          const args = (toolArgs.get(event.contentIndex) ?? "") + event.delta;
          toolArgs.set(event.contentIndex, args);
          block.arguments = parseStreamingJson(args);
          break;
        }
        case "toolcall_end":
          // The finished call, as the event itself carries it.
          message.content[event.contentIndex] = {
            ...identityOf(event.toolCall, "toolCall"),
            type: "toolCall",
            arguments: structuredClone(event.toolCall.arguments ?? {}),
          } as Block;
          break;
        default:
          // done / error carry the provider's own final message: forwarded as is.
          return event;
      }
      return { ...event, partial: message };
    },
    backfillPieces(event) {
      if (event.type === "text_end") {
        const acceptedText = at(event.contentIndex, "text")?.text ?? "";
        return event.content.length > acceptedText.length ? 1 : 0;
      }
      if (event.type === "thinking_end") {
        const acceptedThinking = at(event.contentIndex, "thinking")?.thinking ?? "";
        return event.content.length > acceptedThinking.length ? 1 : 0;
      }
      if (event.type === "toolcall_end") {
        // End events expose parsed arguments, so formatting-only backfills are invisible.
        const acceptedArgs = parseStreamingJson(toolArgs.get(event.contentIndex) ?? "");
        return isDeepStrictEqual(event.toolCall.arguments ?? {}, acceptedArgs) ? 0 : 1;
      }
      return 0;
    },
    cut(cap) {
      // A copy, so the final message shares nothing with the forwarded partial.
      const content = structuredClone(message.content.filter((b) => b !== undefined));
      // Assigned, not measured: see capOutputStream.
      return {
        ...message,
        content,
        usage: { ...noUsage(), output: cap, totalTokens: cap },
        stopReason: "length",
        [OUTPUT_CAP_MARK]: true,
      } as AssistantMessage;
    },
  };
}
