// bob#579 slice 1 — collect a provider refusal's evidence at the HTTP boundary.
//
// pi hands the status and headers of every attempt to `onResponse`, and each
// parsed provider stream event to `onProviderStreamEvent`; both are options the
// caller sets on a request. pi folds a non-2xx body into an error text of its
// own, so the typed fields are read from a CLONE of that response by a wrapped
// fetch — the response the SDK consumes is untouched.
//
// The wrapper installed in installSessionBudget adds these observers to the
// options and leaves any callback the caller already set in place. It runs only
// inside an admitted turn: a request pi sends while idle leaves nothing behind.
import {
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  isContextOverflow,
} from "@earendil-works/pi-ai";
import type { StreamFunction } from "./model-budget.js";
import {
  classifyProviderRefusal,
  isListedCode,
  markProviderRefusal,
  type ProviderRefusalEvidence,
  type ProviderRefusalMark,
} from "./provider-refusal.js";

/** The most of a non-2xx body bob reads. */
export const MAX_ERROR_BODY_BYTES = 64 * 1024;

/** The option key a transport reads to route its own fetch through the reader. */
export const PROVIDER_EVIDENCE = Symbol.for("bob.providerRefusalEvidence");

export interface ProviderEvidenceSink extends ProviderRefusalEvidence {
  status?: number;
  code?: string;
  type?: string;
  resetsAt?: number | string;
  noResponse?: boolean;
  bobTimeout?: boolean;
  unlistedCode?: boolean;
}

/** Read `error.code`, `error.type` and `error.resets_at` from an error body. */
export function readErrorFields(body: string, sink: ProviderEvidenceSink): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null) return;
  const error = (parsed as Record<string, unknown>).error;
  const record = (
    typeof error === "object" && error !== null ? error : (parsed as Record<string, unknown>)
  ) as Record<string, unknown>;
  applyFields(record, sink);
}

function applyFields(record: Record<string, unknown>, sink: ProviderEvidenceSink): void {
  if (typeof record.code === "string") {
    if (isListedCode(record.code)) sink.code = record.code;
    else sink.unlistedCode = true;
  }
  if (typeof record.type === "string") sink.type = record.type;
  if (typeof record.resets_at === "number" || typeof record.resets_at === "string") {
    sink.resetsAt = record.resets_at;
  }
}

async function readErrorBody(response: Response, sink: ProviderEvidenceSink): Promise<void> {
  if (response.status >= 200 && response.status < 300) return;
  const body = response.clone().body;
  if (body === null) return;
  // A bounded read: a provider cannot make bob buffer an unbounded body.
  if (typeof body.getReader !== "function") {
    const text = await response.clone().text();
    readErrorFields(text.slice(0, MAX_ERROR_BODY_BYTES), sink);
    return;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {}
  }
  const joined = new Uint8Array(Math.min(size, MAX_ERROR_BODY_BYTES));
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= joined.length) break;
    const take = Math.min(chunk.byteLength, joined.length - offset);
    joined.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  readErrorFields(new TextDecoder().decode(joined), sink);
}

/**
 * Wrap a fetch so every non-2xx response's typed error fields land in `sink`
 * and a request that never got a response is recorded as such. The response is
 * returned unchanged.
 */
export function evidenceFetch(
  base: typeof globalThis.fetch,
  sink: ProviderEvidenceSink,
): typeof globalThis.fetch {
  return (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    let response: Response;
    try {
      response = await base(input, init);
    } catch (err) {
      if (!(init?.signal?.aborted === true)) sink.noResponse = true;
      throw err;
    }
    sink.status = response.status;
    try {
      await readErrorBody(response, sink);
    } catch {}
    return response;
  }) as typeof globalThis.fetch;
}

/** Record one raw provider stream event (WebSocket and SSE transports). */
export function observeProviderStreamEvent(sink: ProviderEvidenceSink, data: unknown): void {
  if (typeof data !== "object" || data === null) return;
  const record = data as Record<string, unknown>;
  if (record.type !== "error") return;
  if (typeof record.status_code === "number") sink.status = record.status_code;
  const error = record.error;
  if (typeof error === "object" && error !== null) {
    applyFields(error as Record<string, unknown>, sink);
  }
}

function hasEvidence(sink: ProviderEvidenceSink): boolean {
  return (
    sink.status !== undefined ||
    sink.code !== undefined ||
    sink.type !== undefined ||
    sink.noResponse === true ||
    sink.bobTimeout === true
  );
}

/** The mark for a terminal error message, or undefined when nothing was seen. */
export function providerRefusalMarkOf(
  message: AssistantMessage,
  model: Parameters<StreamFunction>[0],
  sink: ProviderEvidenceSink,
  now: () => number = Date.now,
): ProviderRefusalMark | undefined {
  const overflow = isContextOverflow(message, model.contextWindow);
  const refusal = classifyProviderRefusal({ ...sink, overflow }, now());
  if (overflow) {
    return {
      class: "other",
      provider: model.provider,
      model: model.id,
      overflow: true,
    };
  }
  if (refusal === undefined && !hasEvidence(sink)) return undefined;
  return {
    class: refusal?.class ?? "other",
    provider: model.provider,
    model: model.id,
    ...(sink.status !== undefined ? { status: sink.status } : {}),
    ...(sink.code !== undefined ? { code: sink.code } : {}),
    ...(sink.unlistedCode === true ? { unlistedCode: true } : {}),
    ...(refusal?.resetsAt !== undefined ? { resetsAt: refusal.resetsAt.getTime() } : {}),
  };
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
    const sink: ProviderEvidenceSink = {};
    const supplied = (options ?? {}) as Record<string, unknown> & {
      onResponse?: (response: unknown, m: unknown) => unknown;
      onProviderStreamEvent?: (data: unknown, m: unknown) => unknown;
      fetch?: typeof globalThis.fetch;
    };
    const callerResponse = supplied.onResponse;
    const callerEvent = supplied.onProviderStreamEvent;
    const callerFetch = typeof supplied.fetch === "function" ? supplied.fetch : globalThis.fetch;
    const nextOptions = {
      ...supplied,
      [PROVIDER_EVIDENCE]: sink,
      fetch: evidenceFetch(callerFetch, sink),
      onResponse: async (response: unknown, m: unknown) => {
        const status = (response as { status?: unknown }).status;
        if (typeof status === "number") sink.status = status;
        await callerResponse?.(response, m);
      },
      onProviderStreamEvent: async (data: unknown, m: unknown) => {
        observeProviderStreamEvent(sink, data);
        await callerEvent?.(data, m);
      },
    } as never;
    const source = await inner(model, context, nextOptions);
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
      } finally {
        out.end(terminal as AssistantMessage);
      }
    })();
    return out;
  };
  return wrapped as StreamFunction;
}
