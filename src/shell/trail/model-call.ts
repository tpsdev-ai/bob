// model-call.ts — a `model` line before each request to a model, a `model.end` line after it
// (bob#625). They name the provider and the model, count the tokens the server reported and
// say how the call ended; the prompt, the answer and an error's text are in neither. A
// process that is killed in between leaves a `model` line without its end.

import type { AssistantMessage, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { providerRefusalOf } from "../provider-refusal.js";
import type { TrailRecorder } from "./record.js";

const RESULTS: Record<string, string> = { length: "capped", aborted: "cut-off", error: "failed" };

type Named = { provider: string; id: string };
type Stream = AssistantMessageEventStream;
type Ask<M, C, O> = (model: M, context: C, options?: O) => Stream | Promise<Stream>;

/** `summary` says whether a request that starts now is the one that shortens a session. */
export function recordModelStream<M extends Named, C, O>(
  inner: Ask<M, C, O>,
  trail: TrailRecorder,
  summary: () => boolean = () => false,
): (model: M, context: C, options?: O) => Promise<Stream> {
  return async (model, context, options) => {
    const names = { prov: model.provider, model: model.id, summary: summary() || undefined };
    const start = trail.ms();
    const step = trail.record("model", names);
    const end = (answer?: AssistantMessage): void => {
      const refusal = providerRefusalOf(answer)?.class ?? "other";
      const how = answer ? (RESULTS[answer.stopReason] ?? "ok") : "failed";
      const res = refusal === "other" ? how : refusal;
      // pi starts each count at zero, so a zero is no report.
      const { input, cacheRead, output, reasoning } = answer?.usage ?? {};
      const tokens = {
        in: input || undefined,
        cached: cacheRead || undefined,
        out: output || undefined,
        think: reasoning || undefined,
      };
      trail.record("model.end", { ...names, ...tokens, ms: trail.ms() - start, res }, { step });
    };
    try {
      const stream = await inner(model, context, options);
      void stream.result().then(end, () => end());
      return stream;
    } catch (error) {
      end();
      throw error;
    }
  };
}
