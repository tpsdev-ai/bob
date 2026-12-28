// model-call.ts — a `model` line before each request that pi's model runtime streams from a chat
// model, and a `model.end` line after it (bob#625). The agent's requests, pi's summaries, its
// refreshes of a provider's cache and those of a talk all go through the runtime, so this is the
// one place that records them. The lines name the provider and the model, count the tokens the
// server reported and say how the request ended; the prompt, the answer and an error's text are
// in neither. What the provider's client repeats inside one request is one request here. When a
// process is killed in between, the `model` line that it could write is there without its end.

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

/** `api` of a model that stands for a choice between others. */
const VIRTUAL_MODEL_API = "pi-virtual";

/** What a request is for, as far as one option tells: `refresh` when `disableContinuation` is
 *  `true`, else `summary` when `cacheRetention` is `none`. pi gives the first to its refreshes,
 *  the second to its summaries and neither to its other requests; an extension can give them to
 *  its own. */
function useOf(options: Options | undefined): string | undefined {
  if (options?.disableContinuation === true) return "refresh";
  return options?.cacheRetention === "none" ? "summary" : undefined;
}

function resultOf(model: Model, options: Options | undefined, answer?: AssistantMessage): string {
  const how = RESULTS.get(answer?.stopReason ?? "") ?? "failed";
  if (options?.signal?.reason instanceof OutputBackstopError) return "capped";
  const evidence = options?.[PROVIDER_EVIDENCE];
  if (answer?.stopReason !== "error" || evidence === undefined) return how;
  const refusal = providerRefusalMarkOf(answer, model, evidence)?.class ?? "other";
  return refusal === "other" ? how : refusal;
}

/** The sum of the counts that are positive safe integers, when it is one too; pi hands on what
 *  a server sent. */
function count(...values: unknown[]): number | undefined {
  const good = values.filter((value) => Number.isSafeInteger(value) && (value as number) > 0);
  const sum = (good as number[]).reduce((total, value) => total + value, 0);
  return Number.isSafeInteger(sum) && sum > 0 ? sum : undefined;
}

/** Record each request that `runtime` streams from now on. */
export function recordModelCalls(
  runtime: Pick<ModelRuntime, "stream" | "streamSimple">,
  trail: TrailRecorder,
): void {
  const recorded = (inner: StreamSimple): StreamSimple => {
    return (model, context, options) => {
      // pi routes a virtual model by asking the runtime again, with the model it chose.
      if (model.api === VIRTUAL_MODEL_API) return inner(model, context, options);
      const names = { prov: model.provider, model: model.id, use: useOf(options) };
      const start = trail.ms();
      // The number now: a turn can be open before it has one.
      const turn = trail.openTurn?.n;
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
        trail.record("model.end", fields, { step, turn });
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
