import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  lazyStream,
  normalizeContext,
} from "@earendil-works/pi-ai";
import {
  stream as openaiStream,
  streamSimple as openaiStreamSimple,
} from "@earendil-works/pi-ai/api/openai-completions";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  evidenceFetch,
  PROVIDER_EVIDENCE,
  type ProviderEvidenceSink,
  probeIdleTimeoutOf,
} from "./provider-evidence.js";
import {
  type ProviderRequestPolicy,
  ProviderRequestTimeoutError,
  type ProviderStreamIdleTimeoutError,
  withStreamTimeouts,
} from "./provider-request-policy.js";
import {
  boundedOutputCap,
  boundPayloadCap,
  type ProviderTurnBudget,
  plainBody,
} from "./provider-turn-budget.js";

type PayloadHook = (payload: unknown, model: unknown) => unknown;

export const BASE_URL_PLACEHOLDER = "bob-base-url-placeholder-not-a-secret";

export function installBaseUrlTransport(
  runtime: ModelRuntime,
  provider: string,
  baseUrl: string,
  rowRequest?: ProviderRequestPolicy,
  budget?: ProviderTurnBudget,
  /** What the endpoint asks for; the row's server asks for nothing. */
  key = BASE_URL_PLACEHOLDER,
  /** Runs right before every fetch, a retry's too, with the request's model. It throws to refuse. */
  beforeFetch: (model: unknown) => void = () => {},
): void {
  const originalAuth = runtime.getAuth.bind(runtime);
  runtime.getAuth = (async (selected, options) => {
    const selectedProvider = typeof selected === "string" ? selected : selected.provider;
    if (selectedProvider === provider) {
      return { auth: { apiKey: BASE_URL_PLACEHOLDER }, source: "bob" };
    }
    return originalAuth(selected as never, options);
  }) as ModelRuntime["getAuth"];
  // pi's prompt() checks for configured auth before it sends; the keyless
  // row's auth is supplied here, not by a stored credential.
  const originalCheckAuth = runtime.checkAuth.bind(runtime);
  runtime.checkAuth = async (providerId, options) =>
    providerId === provider
      ? { type: "api_key", source: "bob" }
      : originalCheckAuth(providerId, options);
  const originalRefresh = runtime.refresh.bind(runtime);
  runtime.refresh = (options) => originalRefresh({ ...options, allowNetwork: false });
  const baseFetch = globalThis.fetch;
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  // The guard wraps whatever fetch it is given; the evidence reader goes
  // INSIDE it, so a request the guard refuses before sending leaves no
  // `noResponse` behind.
  const guardedFetchFor =
    (fetchImpl: typeof globalThis.fetch, model: unknown): typeof globalThis.fetch =>
    async (url, init) => {
      if ((typeof url !== "string" && !(url instanceof URL)) || String(url) !== endpoint) {
        throw new Error("bob: refusing a provider.base_url request outside the scaffold endpoint");
      }
      beforeFetch(model);
      const response = await fetchImpl(url, {
        ...init,
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          authorization: `Bearer ${key}`,
        },
        redirect: "error",
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error("bob: refusing a provider.base_url redirect");
      }
      return response;
    };
  const send = (
    delegate: typeof openaiStreamSimple,
    model: Parameters<ModelRuntime["streamSimple"]>[0],
    context: Parameters<ModelRuntime["streamSimple"]>[1],
    options: object | undefined,
  ) => {
    if (model.baseUrl !== baseUrl || model.api !== "openai-completions") {
      throw new Error("bob: run bob models <agent> to apply provider.base_url");
    }
    // The caller keeps the model object and can change it while the request is prepared.
    const asked = model.id;
    // pi's API implementations take a TranscriptContext; pi's own runtime
    // verbs build it from the caller's Context with normalizeContext.
    const transcript = normalizeContext(context);
    const controller = new AbortController();
    const supplied = (options ?? {}) as Record<string, unknown>;
    // bob#579 slice 4: a probe's request is sent once, whatever the row allows, and
    // has the probe's limit, which is the row's own where it has one.
    const probeIdleMs = probeIdleTimeoutOf(options);
    const request: ProviderRequestPolicy | undefined =
      probeIdleMs === undefined
        ? rowRequest
        : { totalTimeoutMs: 0, ...rowRequest, idleTimeoutMs: probeIdleMs, maxRetries: 0 };
    // bob#579: the admission's evidence sink, when this request belongs to an
    // admitted turn. This transport's fetch then reports to it.
    const sink = (supplied as Record<PropertyKey, unknown>)[PROVIDER_EVIDENCE] as
      | ProviderEvidenceSink
      | undefined;
    const baseGuardedFetch = guardedFetchFor(
      sink === undefined ? baseFetch : evidenceFetch(baseFetch, sink),
      model,
    );
    const callerSignal = supplied.signal as AbortSignal | undefined;
    const stream = createAssistantMessageEventStream();
    let finished = false;
    let partial: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "pending",
      timestamp: Date.now(),
    };
    let deadlineHandle: ReturnType<typeof setTimeout> | undefined;
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    const cleanup = () => {
      finished = true;
      if (deadlineHandle !== undefined) clearTimeout(deadlineHandle);
      callerSignal?.removeEventListener("abort", onCallerAbort);
      stream.end();
    };
    const onTimeout = (error: ProviderStreamIdleTimeoutError | ProviderRequestTimeoutError) => {
      if (finished) return;
      if (sink !== undefined) (sink.last ?? sink.startAttempt()).bobTimeout = true;
      const message = structuredClone(partial);
      message.stopReason = "error";
      message.errorMessage = `${error.name}: ${error.message}`;
      stream.push({ type: "error", reason: "error", error: message });
      cleanup();
      controller.abort(error);
    };
    if (request !== undefined) {
      if (callerSignal?.aborted) onCallerAbort();
      else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    }
    const totalTimeoutMs = request?.totalTimeoutMs ?? 0;
    const deadlineMs =
      totalTimeoutMs > 0 && request !== undefined && request.maxRetries > 0
        ? Date.now() + totalTimeoutMs
        : undefined;
    if (deadlineMs !== undefined) {
      deadlineHandle = setTimeout(() => {
        onTimeout(new ProviderRequestTimeoutError(provider, totalTimeoutMs));
      }, totalTimeoutMs);
    }
    const requestFetch =
      request === undefined
        ? baseGuardedFetch
        : withStreamTimeouts(baseGuardedFetch, request, provider, undefined, onTimeout, deadlineMs);
    // bob#185 item 2: the row's per-turn budget sets the request's thinking
    // level and names `max_tokens` as its output-cap field. The row's keyless
    // model is scaffolded non-reasoning, so a budget marks it reasoning-capable
    // for pi to send the level.
    // bob#306: with a budget, the request body's output cap is at most
    // boundedOutputCap clamped to the room left in the context window, the cap
    // bob's backstop counts against. It is applied to the final body, after the
    // caller's sampling parameters and payload hook (boundPayloadCap).
    const maxTokens =
      budget === undefined
        ? undefined
        : clampMaxTokensToContext(
            model,
            transcript,
            boundedOutputCap(budget.maxOutputTokens, model.maxTokens, supplied.maxTokens),
          );
    const callerPayload = supplied.onPayload as PayloadHook | undefined;
    const delegateModel =
      budget === undefined
        ? { ...model, headers: undefined }
        : {
            ...model,
            headers: undefined,
            reasoning: budget.reasoning !== "off",
            compat: {
              ...((model as { compat?: Record<string, unknown> }).compat ?? {}),
              supportsDeveloperRole: false,
              supportsReasoningEffort: true,
              maxTokensField: "max_tokens",
            },
          };
    const source = delegate(delegateModel as never, transcript, {
      ...supplied,
      ...(request !== undefined
        ? { timeoutMs: 2_147_483_647, maxRetries: request.maxRetries, signal: controller.signal }
        : {}),
      ...(budget !== undefined && maxTokens !== undefined
        ? {
            maxTokens,
            reasoning: budget.reasoning,
            reasoningEffort: budget.reasoning === "off" ? undefined : budget.reasoning,
          }
        : {}),
      onPayload: async (payload: unknown, payloadModel: unknown) => {
        const returned = await callerPayload?.(payload, payloadModel);
        const body = returned === undefined ? payload : returned;
        const sent = maxTokens === undefined ? plainBody(body) : boundPayloadCap(body, maxTokens);
        // bob#356: `samplingParams` in models.json or a payload hook can put another model into
        // the request.
        if (sent.model !== asked) {
          throw new Error("bob: refusing a request for another model than the session's");
        }
        return sent;
      },
      apiKey: BASE_URL_PLACEHOLDER,
      headers: undefined,
      env: {},
      fetch: requestFetch,
    } as never);
    if (request === undefined) return source;
    void (async () => {
      try {
        for await (const event of source) {
          if (finished) break;
          if ("partial" in event) partial = event.partial;
          stream.push(event);
          if (event.type === "done" || event.type === "error") cleanup();
        }
      } finally {
        cleanup();
      }
    })();
    return stream;
  };

  // These request verbs survive pi's provider recomposition during refresh.
  const originalSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) =>
    model.provider === provider || model.baseUrl === baseUrl
      ? lazyStream(model, async () => send(openaiStreamSimple, model, context, options))
      : originalSimple(model, context, options);
  const originalStream = runtime.stream.bind(runtime);
  runtime.stream = (model, context, options) =>
    model.provider === provider || model.baseUrl === baseUrl
      ? lazyStream(model, async () =>
          send(openaiStream as typeof openaiStreamSimple, model, context, options),
        )
      : originalStream(model, context, options);
  const originalStreamDeferred = runtime.streamDeferred.bind(runtime);
  runtime.streamDeferred = (model, handle, options) =>
    model.provider === provider || model.baseUrl === baseUrl
      ? lazyStream(model, async () => {
          throw new Error("bob: provider.base_url does not support deferred requests");
        })
      : originalStreamDeferred(model, handle, options);
  const originalFetchDeferred = runtime.fetchDeferred.bind(runtime);
  runtime.fetchDeferred = async (model, handle, options) => {
    if (model.provider === provider || model.baseUrl === baseUrl) {
      throw new Error("bob: provider.base_url does not support deferred requests");
    }
    return originalFetchDeferred(model, handle, options);
  };
  const originalCancelDeferred = runtime.cancelDeferred.bind(runtime);
  runtime.cancelDeferred = async (model, handle, options) => {
    if (model.provider === provider || model.baseUrl === baseUrl) {
      throw new Error("bob: provider.base_url does not support deferred requests");
    }
    return originalCancelDeferred(model, handle, options);
  };
}
