// bob#579 slice 1 — the classifier table, the typed mark, the fixed lines and
// the bounded error-body read. Pure inputs: no network, no session.
import { describe, expect, it } from "bun:test";
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import {
  evidenceFetch,
  MAX_ERROR_BODY_BYTES,
  readErrorFields,
  withProviderRefusalEvidence,
} from "../../src/shell/provider-evidence.js";
import {
  classifyProviderRefusal,
  formatResetAt,
  markProviderRefusal,
  type ProviderRefusalEvidence,
  ProviderRefusedError,
  providerRefusalLogLine,
  providerRefusalOf,
  providerRefusalReply,
} from "../../src/shell/provider-refusal.js";

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const IN_10_DAYS = Math.floor((NOW + 10 * 24 * 60 * 60 * 1000) / 1000);

function classify(evidence: ProviderRefusalEvidence) {
  return classifyProviderRefusal(evidence, NOW);
}

describe("classifyProviderRefusal (#579)", () => {
  it("maps every status and code of the table", () => {
    const rows: Array<[ProviderRefusalEvidence, string | undefined]> = [
      [{ status: 429 }, "limit"],
      [{ status: 429, code: "usage_limit_reached" }, "limit"],
      [{ status: 429, code: "rate_limit_exceeded" }, "limit"],
      [{ type: "usage_limit_reached" }, "limit"],
      [{ status: 429, code: "usage_not_included" }, "not-included"],
      [{ type: "usage_not_included" }, "not-included"],
      [{ status: 402 }, "payment"],
      [{ code: "insufficient_quota" }, "payment"],
      [{ status: 408 }, "down"],
      [{ status: 500 }, "down"],
      [{ status: 502 }, "down"],
      [{ status: 503 }, "down"],
      [{ status: 504 }, "down"],
      [{ status: 520 }, "down"],
      [{ status: 525 }, "down"],
      [{ status: 529 }, "down"],
      [{ noResponse: true }, "down"],
      [{ bobTimeout: true }, "down"],
      [{ status: 400 }, "other"],
      [{ status: 401 }, "other"],
      [{ status: 403 }, "other"],
      [{ status: 404 }, "other"],
      [{ status: 413 }, "other"],
      [{ status: 422 }, "other"],
      [{ status: 418, code: "teapot" }, "other"],
    ];
    for (const [evidence, expected] of rows) {
      expect([evidence, classify(evidence)?.class]).toEqual([evidence, expected]);
    }
  });

  it("does not count an overflow or an abort as a refusal", () => {
    expect(classify({ status: 429, overflow: true })).toBeUndefined();
    expect(classify({ status: 429, aborted: true })).toBeUndefined();
    expect(classify({})).toBeUndefined();
  });

  it("keeps a reset time only when it is finite seconds, ahead and within 40 days", () => {
    expect(classify({ status: 429, resetsAt: IN_10_DAYS })?.resetsAt?.getTime()).toBe(
      IN_10_DAYS * 1000,
    );
    expect(classify({ status: 429, resetsAt: Math.floor((NOW - 60_000) / 1000) })).toEqual({
      class: "limit",
    });
    const in41Days = Math.floor((NOW + 41 * 24 * 60 * 60 * 1000) / 1000);
    expect(classify({ status: 429, resetsAt: in41Days })).toEqual({ class: "limit" });
    expect(classify({ status: 429, resetsAt: "2026-12-26T21:58:00Z" })).toEqual({
      class: "limit",
    });
    expect(classify({ status: 429, resetsAt: IN_10_DAYS * 1000 })).toEqual({ class: "limit" });
  });

  it("builds a reply and a log line from typed fields only", () => {
    const limit = new ProviderRefusedError({
      class: "limit",
      provider: "provider-a",
      model: "model-a",
      status: 429,
      resetsAt: IN_10_DAYS * 1000,
    });
    expect(providerRefusalReply(limit)).toContain(
      "I can't answer right now: my model provider's usage limit is reached.",
    );
    expect(providerRefusalReply(limit)).toContain(" It resets on ");
    expect(providerRefusalLogLine(limit)).toBe(
      `[bob] turn failed: provider-a/model-a limit (429), resets ${new Date(IN_10_DAYS * 1000).toISOString()}`,
    );
    expect(formatResetAt(new Date(IN_10_DAYS * 1000))).toMatch(
      /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} (AM|PM) \S+$/,
    );
    const payment = new ProviderRefusedError({
      class: "payment",
      provider: "provider-a",
      model: "model-a",
      status: 402,
    });
    expect(providerRefusalReply(payment)).toBe(
      "I can't answer right now: my model provider refused the request for payment.",
    );
    expect(providerRefusalReply(payment)).not.toContain("reset");
    const unlisted = new ProviderRefusedError({
      class: "other",
      provider: "provider-a",
      model: "model-a",
      unlistedCode: true,
    });
    expect(providerRefusalLogLine(unlisted)).toBe(
      "[bob] turn failed: provider-a/model-a other (unlisted code)",
    );
    expect(providerRefusalLogLine(unlisted)).not.toContain("teapot");
    const bare = new ProviderRefusedError({
      class: "down",
      provider: "provider-a",
      model: "model-a",
    });
    expect(providerRefusalLogLine(bare)).toBe("[bob] turn failed: provider-a/model-a down");
    expect(providerRefusalReply(bare)).toBe(
      "I can't answer right now: my model provider is not answering.",
    );
  });

  it("reads a mark back off a message and reports the not-included line", () => {
    const message: Record<string, unknown> = { role: "assistant", stopReason: "error" };
    markProviderRefusal(message, {
      class: "not-included",
      provider: "provider-a",
      model: "model-a",
      code: "usage_not_included",
    });
    const mark = providerRefusalOf(message);
    expect(mark?.class).toBe("not-included");
    expect(
      providerRefusalReply(
        new ProviderRefusedError(
          mark ??
            (() => {
              throw new Error("missing mark");
            })(),
        ),
      ),
    ).toBe("I can't answer right now: my provider's plan does not include my model.");
    expect(providerRefusalOf({ role: "assistant" })).toBeUndefined();
  });
});

describe("the request collector (#579)", () => {
  it("leaves an idle request's message unmarked", async () => {
    const model = {
      id: "model-a",
      provider: "provider-a",
      api: "stub",
      contextWindow: 1000,
    } as Model<string>;
    const inner = (async (_m: unknown, _c: unknown, options?: Record<string, unknown>) => {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant",
        content: [],
        api: "stub",
        provider: "provider-a",
        model: "model-a",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "error",
        errorMessage: "failed",
        timestamp: Date.now(),
      } as AssistantMessage;
      await (options?.onResponse as (r: unknown, m: unknown) => Promise<void> | undefined)?.(
        { status: 429, headers: {} },
        model,
      );
      stream.push({ type: "error", reason: "error", error: message as never });
      stream.end(message);
      return stream;
    }) as never;
    const wrapped = withProviderRefusalEvidence(inner, { isAdmitted: () => false });
    const source = await wrapped(model, { messages: [] } as never, {} as never);
    const message = await source.result();
    expect(providerRefusalOf(message)).toBeUndefined();
  });
});

describe("the bounded error-body read (#579)", () => {
  it("takes error.code, error.type and error.resets_at and drops an unlisted code", () => {
    const sink: Parameters<typeof readErrorFields>[1] = {};
    readErrorFields(
      JSON.stringify({ error: { type: "usage_limit_reached", resets_at: IN_10_DAYS } }),
      sink,
    );
    expect(sink).toEqual({ type: "usage_limit_reached", resetsAt: IN_10_DAYS });
    const unlisted: Parameters<typeof readErrorFields>[1] = {};
    readErrorFields(JSON.stringify({ error: { code: "teapot", type: "weird" } }), unlisted);
    expect(unlisted).toEqual({ type: "weird", unlistedCode: true });
  });

  it("reads at most 64 KiB of the body and returns the response unchanged", async () => {
    const padding = `"pad":"${"x".repeat(MAX_ERROR_BODY_BYTES)}"`;
    const body = `{${padding},"error":{"code":"insufficient_quota"}}`;
    const sink: Parameters<typeof readErrorFields>[1] = {};
    const response = new Response(body, {
      status: 402,
      headers: { "content-type": "application/json" },
    });
    let asked = "";
    const fetchImpl = evidenceFetch(
      (async (input: unknown) => {
        asked = String(input);
        return response;
      }) as typeof globalThis.fetch,
      sink,
    );
    const seen = await fetchImpl("https://provider-a.example/v1/chat/completions");
    expect(asked).toBe("https://provider-a.example/v1/chat/completions");
    expect(seen).toBe(response);
    expect(await seen.text()).toBe(body);
    expect(sink.status).toBe(402);
    // The code sits beyond the 64 KiB window, so only the status was learned.
    expect(sink.code).toBeUndefined();
  });

  it("records a request that got no response at all", async () => {
    const sink: Parameters<typeof readErrorFields>[1] = {};
    const fetchImpl = evidenceFetch(
      (async () => {
        throw new Error("connection refused");
      }) as typeof globalThis.fetch,
      sink,
    );
    await expect(fetchImpl("https://provider-a.example/v1")).rejects.toThrow("connection refused");
    expect(sink.noResponse).toBe(true);
  });
});
