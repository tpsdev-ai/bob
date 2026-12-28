// model-call.ts — a `model` line before each request that pi's model runtime streams from a chat
// model, and a `model.end` line after it (bob#625). The agent's requests, pi's summaries, its
// refreshes of a provider's cache and those of a talk all go through the runtime, so this is the
// one place that records them. The lines name the provider and the model, count the tokens the
// server reported and say how the request ended; the prompt, the answer and an error's text are
// in neither. What the provider's client repeats inside one request is one request here. A
// process that is killed in between leaves a `model` line without its end.

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { OutputBackstopError } from "../model-budget.js";
import {
  PROVIDER_EVIDENCE,
  type ProviderEvidenceSink,
  providerRefusalMarkOf,
} from "../provider-evidence.js";
import type { TrailRecorder } from "./record.js";

type StreamSimple = ModelRuntime["streamSimple"];
type Model = Parameters<StreamSimple>[0];
type Options = Parameters<StreamSimple>[2] & { [PROVIDER_EVIDENCE]?: ProviderEvidenceSink };

/** What a message's `stopReason` says; any other one is `failed`. */
const RESULTS = new Map([
  ["stop", "ok"],
  ["toolUse", "ok"],
  ["length", "capped"],
  ["aborted", "cut-off"],
]);

/** What a request of pi's own is for. pi gives these options to its refreshes and its
 *  summaries, and none of its other requests has them. */
function useOf(options: Options | undefined): string | undefined {
  if (options?.disableContinuation === true) return "refresh";
  return options?.cacheRetention === "none" ? "summary" : undefined;
}

function resultOf(model: Model, options: Options | undefined, answer?: AssistantMessage): string {
  const why = answer?.stopReason;
  if (why === "aborted" && options?.signal?.reason instanceof OutputBackstopError) return "capped";
  const evidence = options?.[PROVIDER_EVIDENCE];
  const refusal =
    why === "error" && evidence ? providerRefusalMarkOf(answer as never, model, evidence) : why;
  const known = typeof refusal === "object" && refusal.class !== "other";
  return known ? refusal.class : (RESULTS.get(why ?? "") ?? "failed");
}

/** The sum of the counts that are numbers above zero. pi puts zero for a count that the server
 *  did not send, and can hand on one that is no number. */
function count(...values: unknown[]): number | undefined {
  const good = values.filter((value) => Number.isFinite(value) && (value as number) > 0);
  return (good as number[]).reduce((sum, value) => sum + value, 0) || undefined;
}

/** Record each request that `runtime` streams from now on. */
export function recordModelCalls(
  runtime: Pick<ModelRuntime, "stream" | "streamSimple">,
  trail: TrailRecorder,
): void {
  const recorded = (inner: StreamSimple): StreamSimple => {
    return (model, context, options) => {
      const names = { prov: model.provider, model: model.id, use: useOf(options) };
      const start = trail.ms();
      const turn = trail.openTurn;
      const step = trail.record("model", names);
      const end = (answer?: AssistantMessage): void => {
        const usage = answer?.usage;
        const tokens = {
          // pi counts what a provider has put into its cache just now by itself.
          in: count(usage?.input, usage?.cacheWrite),
          cached: count(usage?.cacheRead),
          out: count(usage?.output),
          think: count(usage?.reasoning),
        };
        const res = resultOf(model, options, answer);
        const fields = { ...names, ...tokens, ms: trail.ms() - start, res };
        trail.record("model.end", fields, { step, turn: turn?.n });
      };
      try {
        const stream = inner(model, context, options);
        void stream
          .result()
          .then(end)
          .catch(() => end());
        return stream;
      } catch (error) {
        end();
        throw error;
      }
    };
  };
  runtime.streamSimple = recorded(runtime.streamSimple.bind(runtime));
  runtime.stream = recorded(runtime.stream.bind(runtime) as StreamSimple) as ModelRuntime["stream"];
}
