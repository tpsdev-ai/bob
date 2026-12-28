// bob#579 slice 1 — collect a provider refusal's evidence at the HTTP boundary.
//
// pi hands the status and headers of every attempt to `onResponse`, and each
// parsed provider stream event to `onProviderStreamEvent`; both are options the
// caller sets on a request. pi reads a non-2xx body itself, so the typed fields
// are taken by passing the body through unchanged while at most the first
// 64 KiB is copied.
//
// Each attempt has its own object in the sink; the mark is built from the last
// one. The wrapper installed in installSessionBudget adds these observers to the
// options and leaves any callback the caller already set in place. It runs only
// inside an admitted turn: a request pi sends while idle leaves nothing behind.
import {
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  isContextOverflow,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { StreamFunction } from "./model-budget.js";
import {
  classifyProviderRefusal,
  isListedCode,
  markProviderRefusal,
  type ProviderRefusalEvidence,
  type ProviderRefusalMark,
} from "./provider-refusal.js";
import { withStreamTimeouts } from "./provider-request-policy.js";

/** The most of a non-2xx body bob keeps a copy of. */
export const MAX_ERROR_BODY_BYTES = 64 * 1024;

/** The option key a transport reads to route its own fetch through the reader. */
export const PROVIDER_EVIDENCE = Symbol.for("bob.providerRefusalEvidence");

/** The option key a probe sets: how long, in ms, its request may wait for headers or a body chunk. */
export const PROBE_IDLE_TIMEOUT = Symbol.for("bob.probeIdleTimeout");

/** A probe's limit, when `options` carries one. */
export function probeIdleTimeoutOf(options: unknown): number | undefined {
  return (options as { [PROBE_IDLE_TIMEOUT]?: number } | undefined)?.[PROBE_IDLE_TIMEOUT];
}

/** The fields one attempt can add. Nothing is shared between attempts. */
export interface ProviderEvidenceAttempt extends ProviderRefusalEvidence {
  status?: number;
  code?: string;
  type?: string;
  resetsAt?: number | string;
  noResponse?: boolean;
  bobTimeout?: boolean;
  unlistedCode?: boolean;
}

/** The per-request holder: `last` is the attempt the mark is built from. */
export interface ProviderEvidenceSink {
  last: ProviderEvidenceAttempt | undefined;
  /** Put a NEW empty object in `last` and return it. */
  startAttempt(): ProviderEvidenceAttempt;
  /** The options of a request that repeats this one, with evidence of its own. */
  renew?(options: object): object;
}

/** A sink whose attempts are never shared with an earlier one. */
export function createEvidenceSink(): ProviderEvidenceSink {
  const sink: ProviderEvidenceSink = {
    last: undefined,
    startAttempt() {
      const attempt: ProviderEvidenceAttempt = {};
      sink.last = attempt;
      return attempt;
    },
  };
  return sink;
}

/** Read `error.code`, `error.type` and `error.resets_at` from an error body. */
export function readErrorFields(body: string, attempt: ProviderEvidenceAttempt): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null) return;
  const error = (parsed as Record<string, unknown>).error;
  if (typeof error !== "object" || error === null) return;
  applyFields(error as Record<string, unknown>, attempt);
}

function applyFields(record: Record<string, unknown>, attempt: ProviderEvidenceAttempt): void {
  if (typeof record.code === "string") {
    if (isListedCode(record.code)) attempt.code = record.code;
    else attempt.unlistedCode = true;
  }
  if (typeof record.type === "string") attempt.type = record.type;
  if (typeof record.resets_at === "number" || typeof record.resets_at === "string") {
    attempt.resetsAt = record.resets_at;
  }
}

/**
 * Return a response with the same status, status text and headers whose body
 * passes every chunk on unchanged while copying at most the first 64 KiB. The
 * copy is parsed when the body ends, into THIS attempt's object.
 */
function withErrorBodyCapture(response: Response, attempt: ProviderEvidenceAttempt): Response {
  const body = response.body;
  if (body === null) return response;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const capture = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (size < MAX_ERROR_BODY_BYTES) {
        const take = Math.min(chunk.byteLength, MAX_ERROR_BODY_BYTES - size);
        chunks.push(chunk.slice(0, take));
        size += take;
      }
      controller.enqueue(chunk);
    },
    flush() {
      const joined = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      readErrorFields(new TextDecoder().decode(joined), attempt);
    },
  });
  return new Response(body.pipeThrough(capture), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Whether a fetch rejected because the answer was a redirect and `redirect` was "error". */
export function isRefusedRedirect(err: unknown): boolean {
  try {
    const { message, cause } = err as { message?: unknown; cause?: { message?: unknown } };
    return /redirect/i.test(`${message ?? ""} ${cause?.message ?? ""}`);
  } catch {
    return false;
  }
}

/**
 * Wrap a fetch so the typed error fields in the first 64 KiB of a non-2xx body
 * land in this attempt's object once the caller has read the body to its end, and
 * a request that got no answer is recorded as such. Two failures leave no evidence:
 * a redirect that fetch refuses, which is an answer, and a request whose signal was
 * aborted (bob records its own timeouts as `bobTimeout`). A 2xx response is returned
 * as it is; any other has the same status, headers and bytes.
 */
export function evidenceFetch(
  base: typeof globalThis.fetch,
  sink: ProviderEvidenceSink,
): typeof globalThis.fetch {
  return (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    // A new attempt for every call: an earlier attempt's fields (or its late
    // body) can never decide this one.
    const attempt = sink.startAttempt();
    let response: Response;
    try {
      response = await base(input, init);
    } catch (err) {
      if (init?.signal?.aborted !== true && !isRefusedRedirect(err)) attempt.noResponse = true;
      throw err;
    }
    // A 2xx is not evidence.
    if (response.status < 200 || response.status >= 300) {
      attempt.status = response.status;
      return withErrorBodyCapture(response, attempt);
    }
    return response;
  }) as typeof globalThis.fetch;
}

/** Record one raw provider stream event (WebSocket and SSE transports). */
export function observeProviderStreamEvent(sink: ProviderEvidenceSink, data: unknown): void {
  if (typeof data !== "object" || data === null) return;
  const record = data as Record<string, unknown>;
  if (record.type !== "error") return;
  // A new attempt for every raw error event.
  const attempt = sink.startAttempt();
  if (typeof record.status_code === "number") attempt.status = record.status_code;
  const error = record.error;
  if (typeof error === "object" && error !== null) {
    applyFields(error as Record<string, unknown>, attempt);
  }
}

function hasEvidence(attempt: ProviderEvidenceAttempt | undefined): boolean {
  return (
    attempt !== undefined &&
    (attempt.status !== undefined ||
      attempt.code !== undefined ||
      attempt.type !== undefined ||
      attempt.noResponse === true ||
      attempt.bobTimeout === true)
  );
}

/** The mark for a terminal error message, or undefined when nothing was seen. */
export function providerRefusalMarkOf(
  message: AssistantMessage,
  model: Parameters<StreamFunction>[0],
  sink: ProviderEvidenceSink,
  now: () => number = Date.now,
): ProviderRefusalMark | undefined {
  const attempt = sink.last;
  const overflow = isContextOverflow(message, model.contextWindow);
  const refusal = classifyProviderRefusal({ ...attempt, overflow }, now());
  if (overflow) {
    return {
      class: "other",
      provider: model.provider,
      model: model.id,
      overflow: true,
    };
  }
  if (refusal === undefined && !hasEvidence(attempt)) return undefined;
  return {
    class: refusal?.class ?? "other",
    provider: model.provider,
    model: model.id,
    ...(attempt?.status !== undefined ? { status: attempt.status } : {}),
    ...(attempt?.code !== undefined ? { code: attempt.code } : {}),
    ...(attempt?.unlistedCode === true ? { unlistedCode: true } : {}),
    ...(refusal?.resetsAt !== undefined ? { resetsAt: refusal.resetsAt.getTime() } : {}),
  };
}

/**
 * bob#579 slice 4: `fetch` with the limit of the probe that `options` belong to, or
 * `fetch` itself. The limit covers the headers and every body chunk, and its end is
 * bob's own timeout. An adapter's timer covers the headers at most, and its abort
 * leaves no evidence. `keyedTransport` (session.ts) sends through a fetch of its own
 * and calls this too; base-url-transport.ts puts the limit into its row's policy.
 */
export function probeFetch(
  fetch: typeof globalThis.fetch,
  options: unknown,
  provider: string,
  sink: ProviderEvidenceSink,
): typeof globalThis.fetch {
  const idleTimeoutMs = probeIdleTimeoutOf(options);
  if (idleTimeoutMs === undefined) return fetch;
  const policy = { idleTimeoutMs, totalTimeoutMs: 0, maxRetries: 0 };
  return withStreamTimeouts(fetch, policy, provider, undefined, () => {
    (sink.last ?? sink.startAttempt()).bobTimeout = true;
  });
}

/**
 * Wrap pi's stream function: observe one request's responses and raw events,
 * then mark the terminal error message with what they showed. Any callback the
 * caller already set still runs. Outside `isAdmitted()` the request is untouched.
 */
export function withProviderRefusalEvidence(
  inner: StreamFunction,
  deps: { isAdmitted: () => boolean; now?: () => number },
): StreamFunction {
  const wrapped = async (
    model: Parameters<StreamFunction>[0],
    context: Parameters<StreamFunction>[1],
    options?: Parameters<StreamFunction>[2],
  ): Promise<AssistantMessageEventStream> => {
    if (!deps.isAdmitted()) return inner(model, context, options);
    const supplied = (options ?? {}) as Record<string, unknown> & {
      onResponse?: (response: unknown, m: unknown) => unknown;
      onProviderStreamEvent?: (data: unknown, m: unknown) => unknown;
      fetch?: typeof globalThis.fetch;
    };
    const callerResponse = supplied.onResponse;
    const callerEvent = supplied.onProviderStreamEvent;
    const suppliedFetch = typeof supplied.fetch === "function" ? supplied.fetch : globalThis.fetch;
    const observed = (current: object) => {
      const sink = createEvidenceSink();
      sink.renew = observed;
      return {
        ...current,
        // The adapter's own timer would end a probe without evidence: see `probeFetch`.
        ...(probeIdleTimeoutOf(options) === undefined ? {} : { timeoutMs: 2_147_483_647 }),
        [PROVIDER_EVIDENCE]: sink,
        fetch: evidenceFetch(probeFetch(suppliedFetch, options, model.provider, sink), sink),
        onResponse: async (response: unknown, m: unknown) => {
          const status = (response as { status?: unknown }).status;
          // A 2xx status is not evidence.
          if (typeof status === "number" && (status < 200 || status >= 300)) {
            const attempt = sink.last ?? sink.startAttempt();
            attempt.status = status;
          }
          await callerResponse?.(response, m);
        },
        onProviderStreamEvent: async (data: unknown, m: unknown) => {
          observeProviderStreamEvent(sink, data);
          await callerEvent?.(data, m);
        },
      };
    };
    const nextOptions = observed(supplied);
    const sink = nextOptions[PROVIDER_EVIDENCE];
    const source = await inner(model, context, nextOptions as never);
    const out = createAssistantMessageEventStream();
    void (async () => {
      let terminal: AssistantMessage | undefined;
      try {
        for await (const event of source as AsyncIterable<AssistantMessageEvent>) {
          if (event.type === "done") terminal = event.message;
          else if (event.type === "error") terminal = event.error;
          // Mark BEFORE forwarding the terminal event: the consumer may read the
          // message as soon as it sees it.
          if (terminal !== undefined && terminal.stopReason === "error") {
            const mark = providerRefusalMarkOf(terminal, model, sink, deps.now);
            if (mark !== undefined) markProviderRefusal(terminal, mark);
          }
          out.push(event);
        }
        if (terminal === undefined) terminal = await source.result();
        out.end(terminal as AssistantMessage);
      } catch (err) {
        // The source failed outside its own event contract: end with an error
        // message rather than leaving the caller waiting or an unhandled
        // rejection behind.
        const message: AssistantMessage = {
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

/**
 * pi refreshes a provider's cache by repeating the agent's last request, while it may still be
 * open. It copies the options of that one, with bob's evidence in them, and sets some of its own,
 * among them `disableContinuation`. Give the repeated request evidence of its own, so that its
 * refusal is not taken for the agent's. The first request with
 * the same evidence is the agent's, whatever its options are.
 */
export function separateRefreshEvidence(runtime: Pick<ModelRuntime, "streamSimple">): void {
  const inner = runtime.streamSimple.bind(runtime);
  const sent = new WeakSet<ProviderEvidenceSink>();
  runtime.streamSimple = (model, context, options) => {
    const evidence = (options as { [PROVIDER_EVIDENCE]?: ProviderEvidenceSink } | undefined)?.[
      PROVIDER_EVIDENCE
    ];
    if (options === undefined || evidence === undefined) return inner(model, context, options);
    const refresh = sent.has(evidence) && options.disableContinuation === true;
    sent.add(evidence);
    return inner(model, context, (refresh && evidence.renew?.(options)) || options);
  };
}
