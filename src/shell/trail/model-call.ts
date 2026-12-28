// model-call.ts — one `model` line before a request and one `model.end` line
// after it (bob#625, step B).
//
// The wrapper sits outside the provider-evidence wrapper, so a refusal's class
// is on the settled message, and inside the empty-answer retry, so an empty
// answer and its retry are two calls. Nothing here keeps a prompt, an answer
// or an error: only the provider and model names, whether the call is a
// compaction's summary, the counts the server reported, and how it ended.

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { StreamFunction } from "../model-budget.js";
import { providerRefusalOf } from "../provider-refusal.js";
import type { TrailRecorder } from "./record.js";

/** The usage counts the server reported, each only above zero. pi starts every
 *  count at zero, so a zero is not a report. `input` excludes the cached tokens. */
function usageFields(usage: AssistantMessage["usage"] | undefined): Record<string, number> {
  if (usage === undefined || usage === null) return {};
  const out: Record<string, number> = {};
  const put = (key: string, value: unknown): void => {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) out[key] = value;
  };
  put("in", (usage as { input?: unknown }).input);
  put("out", (usage as { output?: unknown }).output);
  put("cached", (usage as { cacheRead?: unknown }).cacheRead);
  put("think", (usage as { reasoning?: unknown }).reasoning);
  return out;
}

/** How a settled call ended. An error is named by its refusal class when there is one. */
function resultOf(message: AssistantMessage): string {
  if (message.stopReason === "length") return "capped";
  if (message.stopReason === "aborted") return "cut-off";
  if (message.stopReason !== "error") return "ok";
  const cls = providerRefusalOf(message)?.class;
  if (cls === "limit" || cls === "payment" || cls === "not-included" || cls === "down") return cls;
  return "failed";
}

/**
 * Wrap a stream function so each request writes `model` before it is sent and
 * `model.end` when its answer settles. A process killed in the middle leaves
 * the `model` line open; `bob audit` reports it. `summary` is read when the
 * request starts: a compaction's request is the only one that is one.
 */
export function recordModelStream(
  inner: StreamFunction,
  trail: TrailRecorder,
  summary: () => boolean = () => false,
): StreamFunction {
  const wrapped = async (
    model: Parameters<StreamFunction>[0],
    context: Parameters<StreamFunction>[1],
    options?: Parameters<StreamFunction>[2],
  ) => {
    const fields = { prov: model.provider, model: model.id };
    const isSummary = summary();
    const startedAt = performance.now();
    const ms = (): number => Math.max(0, Math.round(performance.now() - startedAt));
    const n = trail.record("model", { ...fields, ...(isSummary ? { summary: true } : {}) });
    const refs = n === undefined ? {} : { step: n };
    let out: Awaited<ReturnType<StreamFunction>>;
    try {
      out = await inner(model, context, options);
    } catch (err) {
      const why = { ...fields, ...(isSummary ? { summary: true } : {}), ms: ms(), res: "failed" };
      trail.record("model.end", why, refs);
      throw err;
    }
    void out.result().then(
      (message) =>
        trail.record(
          "model.end",
          {
            ...fields,
            ...(isSummary ? { summary: true } : {}),
            ...usageFields(message.usage),
            ms: ms(),
            res: resultOf(message),
          },
          refs,
        ),
      () =>
        trail.record(
          "model.end",
          { ...fields, ...(isSummary ? { summary: true } : {}), ms: ms(), res: "failed" },
          refs,
        ),
    );
    return out;
  };
  return wrapped as StreamFunction;
}
