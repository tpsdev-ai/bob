// model-call.ts — one `model` line before a request and one `model.end` line
// after it (bob#625, step B).
//
// The wrapper sits around the stream function a session's retries call, so an
// empty answer and its retry are two calls, and a summary or a talk is a call
// of its own. Nothing here keeps a prompt, an answer or an error: only the
// provider and model names, whether the endpoint is local, what the call was
// for, and the counts the server reported.

import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { StreamFunction } from "../model-budget.js";
import type { TrailRecorder } from "./record.js";

/** The event types that carry a text, a thinking or a tool call: the first
 *  one of them is the time to the first token. */
function isFirstContent(type: AssistantMessageEvent["type"]): boolean {
  return type === "text_start" || type === "thinking_start" || type === "toolcall_start";
}

export type ModelUse = "turn" | "summary" | "talk";

/** `local` for a loopback endpoint, `remote` otherwise. */
export function modelLocation(baseUrl: unknown): "local" | "remote" {
  if (typeof baseUrl !== "string" || baseUrl.length === 0) return "remote";
  try {
    const host = new URL(baseUrl).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]"
      ? "local"
      : "remote";
  } catch {
    return "remote";
  }
}

function resultOf(message: AssistantMessage): string {
  if (message.stopReason === "length") return "limit";
  if (message.stopReason === "error") return "failed";
  if (message.stopReason === "aborted") return "cut-off";
  return "ok";
}

/** The usage fields the server reported. pi starts every usage at zero, so a
 *  fresh count is not a report: a zero is left out, and so is one the server
 *  did not send. pi's `input` is without the cached tokens; `cacheRead` is
 *  counted apart. `think` is kept as pi gives it (absent when it did not). */
function usageFields(usage: AssistantMessage["usage"] | undefined): Record<string, number> {
  if (usage === undefined || usage === null) return {};
  const out: Record<string, number> = {};
  const put = (key: string, value: unknown): void => {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) out[key] = value;
  };
  put("in", (usage as { input?: unknown }).input);
  put("out", (usage as { output?: unknown }).output);
  put("cached", (usage as { cacheRead?: unknown }).cacheRead);
  const reasoning = (usage as { reasoning?: unknown }).reasoning;
  if (typeof reasoning === "number" && Number.isFinite(reasoning)) out.think = reasoning;
  return out;
}

/**
 * Record one direct model call (a talk's `completeSimple`): a `model` line, the
 * answer or failure, then `model.end`. There are no stream events here, so no
 * time to the first token is written.
 */
export function recordModelCall(
  recorder: TrailRecorder,
  model: { provider: string; id: string; baseUrl?: string },
  use: ModelUse,
  work: () => Promise<AssistantMessage>,
): Promise<AssistantMessage> {
  const fields = {
    prov: model.provider,
    model: model.id,
    loc: modelLocation(model.baseUrl),
    use,
  };
  const n = recorder.record("model", fields);
  const startedAt = performance.now();
  const refs = n !== undefined ? { step: n } : {};
  return work().then(
    (message) => {
      recorder.record(
        "model.end",
        {
          ...fields,
          ...usageFields(message.usage),
          capped: message.stopReason === "length",
          ms: Math.max(0, Math.round(performance.now() - startedAt)),
          res: resultOf(message),
        },
        refs,
      );
      return message;
    },
    (err: unknown) => {
      recorder.record(
        "model.end",
        {
          ...fields,
          ms: Math.max(0, Math.round(performance.now() - startedAt)),
          res: "failed",
        },
        refs,
      );
      throw err;
    },
  );
}

/**
 * Wrap a stream function so each request writes `model` before it is sent and
 * `model.end` when its answer settles. A process killed in the middle leaves
 * the `model` line open; `bob audit` reports it.
 */
export function recordModelStream(
  inner: StreamFunction,
  recorder: TrailRecorder,
  use: () => ModelUse,
): StreamFunction {
  const wrapped = async (
    model: Parameters<StreamFunction>[0],
    context: Parameters<StreamFunction>[1],
    options?: Parameters<StreamFunction>[2],
  ) => {
    const fields = {
      prov: model.provider,
      model: model.id,
      loc: modelLocation(model.baseUrl),
      use: use(),
    };
    const n = recorder.record("model", fields);
    const startedAt = performance.now();
    let firstTokenAt: number | undefined;
    const ms = (): number => Math.max(0, Math.round(performance.now() - startedAt));
    const refs = n !== undefined ? { step: n } : {};
    let out: Awaited<ReturnType<StreamFunction>>;
    try {
      out = await inner(model, context, options);
    } catch (err) {
      // The request never produced a stream: the `model` line still needs its
      // end, or the report reads it as a process that died.
      recorder.record("model.end", { ...fields, ms: ms(), res: "failed" }, refs);
      throw err;
    }
    const push = out.push.bind(out);
    out.push = (event: AssistantMessageEvent) => {
      // The first text, thinking or tool-call event; `start`, `done` and
      // `error` are not content, so a call without one has no `ttft`.
      if (firstTokenAt === undefined && isFirstContent(event.type)) firstTokenAt = ms();
      push(event);
    };
    const end = (message: AssistantMessage | undefined, res?: string): void => {
      recorder.record(
        "model.end",
        {
          ...fields,
          ...usageFields(message?.usage),
          ...(firstTokenAt !== undefined ? { ttft: firstTokenAt } : {}),
          capped: message?.stopReason === "length",
          ms: ms(),
          res: res ?? (message === undefined ? "failed" : resultOf(message)),
        },
        refs,
      );
    };
    void out.result().then(
      (message) => end(message),
      () => end(undefined),
    );
    return out;
  };
  return wrapped as StreamFunction;
}
