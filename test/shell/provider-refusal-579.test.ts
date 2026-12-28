// bob#579 slice 1 — the classifier table, the typed mark, the fixed lines and
// the bounded error-body read. The tests of the error body and of a refused
// redirect use loopback sockets; there is no other network and no session.
import { describe, expect, it } from "bun:test";
import { createServer } from "node:http";
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { installBaseUrlTransport } from "../../src/shell/base-url-transport.js";
import {
  createEvidenceSink,
  evidenceFetch,
  PROVIDER_EVIDENCE,
  providerRefusalMarkOf,
  readErrorFields,
  separateRefreshEvidence,
  withProviderRefusalEvidence,
} from "../../src/shell/provider-evidence.js";
import {
  classifyProviderRefusal,
  DOWN_STATUSES,
  formatResetAt,
  isListedCode,
  LIMIT_CODES,
  markProviderRefusal,
  NOT_INCLUDED_CODES,
  PAYMENT_CODES,
  type ProviderRefusalEvidence,
  ProviderRefusedError,
  providerRefusalLogLine,
  providerRefusalOf,
  providerRefusalReply,
} from "../../src/shell/provider-refusal.js";
import { guardedKeyedFetch, keyedTransport } from "../../src/shell/session.js";

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const IN_10_DAYS = Math.floor((NOW + 10 * 24 * 60 * 60 * 1000) / 1000);

function classify(evidence: ProviderRefusalEvidence) {
  return classifyProviderRefusal(evidence, NOW);
}

describe("classifyProviderRefusal (#579)", () => {
  it("maps every code and status of the exported table", () => {
    for (const code of LIMIT_CODES) {
      expect([code, classify({ code })?.class]).toEqual([code, "limit"]);
      expect([code, classify({ type: code })?.class]).toEqual([code, "limit"]);
      expect(isListedCode(code)).toBe(true);
    }
    for (const code of PAYMENT_CODES) {
      expect([code, classify({ code })?.class]).toEqual([code, "payment"]);
      expect([code, classify({ type: code })?.class]).toEqual([code, "payment"]);
      expect(isListedCode(code)).toBe(true);
    }
    for (const code of NOT_INCLUDED_CODES) {
      expect([code, classify({ code })?.class]).toEqual([code, "not-included"]);
      expect([code, classify({ type: code })?.class]).toEqual([code, "not-included"]);
      expect(isListedCode(code)).toBe(true);
    }
    for (const status of DOWN_STATUSES) {
      expect([status, classify({ status })?.class]).toEqual([status, "down"]);
    }
    expect(classify({ status: 429 })?.class).toBe("limit");
    // A listed code or type decides before the status.
    expect(classify({ status: 429, code: "usage_not_included" })?.class).toBe("not-included");
    expect(classify({ status: 429, type: "usage_not_included" })?.class).toBe("not-included");
    expect(classify({ status: 402 })?.class).toBe("payment");
    for (const status of [400, 401, 403, 404, 413, 422]) {
      expect([status, classify({ status })?.class]).toEqual([status, "other"]);
    }
    expect(classify({ status: 418, code: "teapot" })?.class).toBe("other");
    expect(classify({ noResponse: true })?.class).toBe("down");
    expect(classify({ bobTimeout: true })?.class).toBe("down");
  });

  it("does not count an overflow as a refusal", () => {
    expect(classify({ status: 429, overflow: true })).toBeUndefined();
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
  it("a source that throws ends the stream with an error message", async () => {
    const model = {
      id: "model-a",
      provider: "provider-a",
      api: "stub",
      contextWindow: 1000,
    } as Model<string>;
    const inner = (async () => ({
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            throw new Error("boom");
          },
        };
      },
      result: async () => undefined,
    })) as never;
    const wrapped = withProviderRefusalEvidence(inner, { isAdmitted: () => true });
    const stream = await wrapped(model, { messages: [] } as never, {} as never);
    const message = await stream.result();
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toBe("boom");
  });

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

  it("gives a request that pi repeats evidence of its own, whichever way a refusal comes", async () => {
    const model = {
      id: "model-a",
      provider: "provider-a",
      api: "stub",
      contextWindow: 1000,
    } as Model<string>;
    type Told = {
      onResponse(response: object, model: unknown): Promise<void>;
      onProviderStreamEvent(event: object, model: unknown): Promise<void>;
      fetch(url: string): Promise<Response>;
      [PROVIDER_EVIDENCE]: Parameters<typeof providerRefusalMarkOf>[2];
    };
    const [payment, limit] = ["insufficient_quota", "rate_limit_exceeded"];
    const ways: Array<(told: Told, code: string) => Promise<unknown>> = [
      (told, code) => told.onResponse({ status: code === payment ? 402 : 429 }, model),
      (told, code) => told.onProviderStreamEvent({ type: "error", error: { code } }, model),
      async (told, code) => (await told.fetch(`http://localhost/${code}`)).text(),
    ];
    // The options that mark a refresh, and whether they come with the first request already.
    const mark = { maxTokens: 1, disableContinuation: true };
    for (const [way, tell] of ways.entries())
      for (const first of [{}, mark]) {
        const seen: Array<string | undefined> = [];
        const called: unknown[] = [];
        const runtime = {
          streamSimple(_model: unknown, _context: unknown, options: Told & { code: string }) {
            const stream = createAssistantMessageEventStream();
            void (async () => {
              await tell(options, options.code);
              // The other request is refused before this one ends.
              await new Promise((resolve) => setTimeout(resolve, 5));
              const message = terminalError();
              seen.push(providerRefusalMarkOf(message, model, options[PROVIDER_EVIDENCE])?.class);
              stream.push({ type: "error", reason: "error", error: message });
              stream.end(message);
            })();
            return stream;
          },
        };
        separateRefreshEvidence(runtime as never);
        const both = (async (m: never, c: never, options: object) => {
          const own = runtime.streamSimple(m, c, { ...options, code: payment } as never);
          await runtime.streamSimple(m, c, { ...options, ...mark, code: limit } as never).result();
          return own;
        }) as never;
        const supplied = {
          ...first,
          onResponse: () => void called.push("response"),
          onProviderStreamEvent: () => void called.push("event"),
          fetch: async (url: string) => {
            called.push("fetch");
            const code = url.split("/").at(-1);
            return new Response(JSON.stringify({ error: { code } }), { status: 400 });
          },
        };
        const wrapped = withProviderRefusalEvidence(both, { isAdmitted: () => true });
        const stream = await wrapped(model, { messages: [] } as never, supplied as never);
        const own = providerRefusalOf(await stream.result())?.class;
        expect([way, own, seen]).toEqual([way, "payment", ["payment", "limit"]]);
        // Each still reaches what the caller had set.
        const name = ["response", "event", "fetch"][way];
        expect(called).toEqual([name, name]);
      }
  });

  it("leaves a second request with the same evidence alone when nothing marks it as a refresh", async () => {
    const evidence = createEvidenceSink();
    evidence.renew = () => ({ renewed: true });
    const seen: unknown[] = [];
    const runtime = {
      streamSimple: (_m: unknown, _c: unknown, options: unknown) => seen.push(options),
    };
    separateRefreshEvidence(runtime as never);
    // When pi has chosen for a virtual model, it asks its runtime again with new options for the
    // chosen one, which hold the same evidence.
    const options = { [PROVIDER_EVIDENCE]: evidence, maxTokens: 9_999 };
    const chosen = { ...options, maxTokens: 4_096 };
    for (const given of [options, chosen, undefined]) runtime.streamSimple({}, {}, given);
    expect(seen).toEqual([options, chosen, undefined]);
  });

  it("runs the caller's own callbacks once each, with the same arguments", async () => {
    const model = {
      id: "model-a",
      provider: "provider-a",
      api: "stub",
      contextWindow: 1000,
    } as Model<string>;
    const response = { status: 503, headers: {} };
    const event = { type: "error", status_code: 503, error: { type: "usage_limit_reached" } };
    const seenResponses: unknown[][] = [];
    const seenEvents: unknown[][] = [];
    const inner = (async (_m: unknown, _c: unknown, options?: Record<string, unknown>) => {
      const stream = createAssistantMessageEventStream();
      const message = terminalError();
      await (options?.onResponse as (r: unknown, m: unknown) => Promise<void> | undefined)?.(
        response,
        model,
      );
      await (
        options?.onProviderStreamEvent as (d: unknown, m: unknown) => Promise<void> | undefined
      )?.(event, model);
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      return stream;
    }) as never;
    const wrapped = withProviderRefusalEvidence(inner, { isAdmitted: () => true });
    await (
      await wrapped(
        model,
        { messages: [] } as never,
        {
          onResponse: (r: unknown, m: unknown) => {
            seenResponses.push([r, m]);
          },
          onProviderStreamEvent: (d: unknown, m: unknown) => {
            seenEvents.push([d, m]);
          },
        } as never,
      )
    ).result();
    expect(seenResponses).toEqual([[response, model]]);
    expect(seenEvents).toEqual([[event, model]]);
  });
});

const MODEL = {
  id: "model-a",
  provider: "provider-a",
  api: "stub",
  contextWindow: 1000,
} as Model<string>;

function terminalError(): AssistantMessage {
  return {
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
  };
}

type Step = { thrown: true } | { status: number; body?: unknown };

async function markAfter(steps: Step[]) {
  const sink = createEvidenceSink();
  let index = 0;
  const fetchImpl = evidenceFetch(
    (async () => {
      const step = steps[index++];
      if (step === undefined) throw new Error("no step");
      if ("thrown" in step) throw new Error("connection refused");
      return new Response(JSON.stringify(step.body ?? {}), {
        status: step.status,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch,
    sink,
  );
  for (let n = 0; n < steps.length; n++) {
    try {
      const response = await fetchImpl("https://provider-a.example/v1");
      await response.text();
    } catch {}
  }
  return providerRefusalMarkOf(terminalError(), MODEL, sink);
}

describe("one object per attempt (#579)", () => {
  it("decides from the last attempt only", async () => {
    const cases: Array<[string, Step[], string]> = [
      [
        "a 429 with a listed type, then a 400",
        [
          { status: 429, body: { error: { type: "usage_limit_reached" } } },
          { status: 400, body: { error: { message: "bad request" } } },
        ],
        "other",
      ],
      ["a thrown fetch, then a 400", [{ thrown: true }, { status: 400 }], "other"],
      [
        "a thrown fetch, then a 429",
        [{ thrown: true }, { status: 429, body: { error: { type: "usage_limit_reached" } } }],
        "limit",
      ],
    ];
    for (const [title, steps, expected] of cases) {
      const mark = await markAfter(steps);
      expect([title, mark?.class]).toEqual([title, expected]);
      // Nothing of the earlier attempt survives: the last attempt's status wins
      // and its body carries no code.
      expect([title, mark?.status]).toEqual([title, (steps.at(-1) as { status?: number }).status]);
      expect([title, mark?.code]).toEqual([title, undefined]);
    }
  });
});

async function withServer(
  handler: Parameters<typeof createServer>[1],
  run: (base: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("the error body over a real socket (#579)", () => {
  it("a 300 KiB body returns at once and reaches the caller unchanged", async () => {
    const body = JSON.stringify({
      pad: "x".repeat(300 * 1024),
      error: { code: "insufficient_quota" },
    });
    await withServer(
      (_req, res) => {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(body);
      },
      async (base) => {
        const sink = createEvidenceSink();
        const started = Date.now();
        const response = await evidenceFetch(globalThis.fetch, sink)(`${base}/v1/chat/completions`);
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(response.status).toBe(400);
        expect(await response.text()).toBe(body);
        expect(sink.last?.status).toBe(400);
        // The code sat beyond the 64 KiB window, so only the status was learned.
        expect(sink.last?.code).toBeUndefined();
      },
    );
  }, 10_000);

  it("a body that never ends still returns at once", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(400, { "content-type": "application/json" });
        res.write('{"error":{"type":"rate_limit_exceeded","pad":"');
        const timer = setInterval(() => res.write("x"), 10);
        res.on("close", () => clearInterval(timer));
      },
      async (base) => {
        const sink = createEvidenceSink();
        const controller = new AbortController();
        const started = Date.now();
        const response = await evidenceFetch(globalThis.fetch, sink)(`${base}/v1`, {
          signal: controller.signal,
        });
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(response.status).toBe(400);
        expect(sink.last?.status).toBe(400);
        controller.abort();
        await response.body?.cancel().catch(() => undefined);
      },
    );
  }, 10_000);

  it("records a small body's type once the caller has read it", async () => {
    const body = JSON.stringify({ error: { type: "usage_limit_reached" } });
    await withServer(
      (_req, res) => {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(body);
      },
      async (base) => {
        const sink = createEvidenceSink();
        const response = await evidenceFetch(globalThis.fetch, sink)(`${base}/v1`);
        expect(await response.text()).toBe(body);
        expect(sink.last?.type).toBe("usage_limit_reached");
      },
    );
  }, 10_000);
});

describe("readErrorFields (#579)", () => {
  it("reads error.* only and drops an unlisted code", () => {
    const attempt = {};
    readErrorFields(
      JSON.stringify({ error: { type: "usage_limit_reached", resets_at: IN_10_DAYS } }),
      attempt,
    );
    expect(attempt).toEqual({ type: "usage_limit_reached", resetsAt: IN_10_DAYS });
    const unlisted = {};
    readErrorFields(JSON.stringify({ error: { code: "teapot", type: "weird" } }), unlisted);
    expect(unlisted).toEqual({ type: "weird", unlistedCode: true });
  });

  it("ignores top-level fields", () => {
    const attempt = {};
    readErrorFields(JSON.stringify({ code: "insufficient_quota" }), attempt);
    expect(attempt).toEqual({});
  });

  it("records a request that got no response at all", async () => {
    const sink = createEvidenceSink();
    const fetchImpl = evidenceFetch(
      (async () => {
        throw new Error("connection refused");
      }) as typeof globalThis.fetch,
      sink,
    );
    await expect(fetchImpl("https://provider-a.example/v1")).rejects.toThrow("connection refused");
    expect(sink.last?.noResponse).toBe(true);
  });
});

describe("the reader sits inside the guard (#579)", () => {
  it("a redirect the keyed guard refuses leaves no evidence", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(302, { location: "/elsewhere" });
        res.end();
      },
      async (base) => {
        const sink = createEvidenceSink();
        // The guard allows only the row's https address, so its request goes to the
        // local server here, with the options the guard set.
        const toServer = ((_url: unknown, init?: RequestInit) =>
          globalThis.fetch(base, init)) as typeof globalThis.fetch;
        const row = { id: "keyed-fixture", endpoint: "https://keyed-fixture.example/v1" };
        const send = guardedKeyedFetch(row, evidenceFetch(toServer, sink));
        await expect(send(`${row.endpoint}/chat/completions`)).rejects.toThrow("refusing redirect");
        expect(sink.last).toEqual({});
      },
    );
  }, 10_000);

  // The transport's endpoint check reads `baseUrl` first; the adapter then sees a
  // foreign URL, which the guard refuses before it calls the base fetch.
  async function sendElsewhere(streamSimple: unknown, provider: string, endpoint: string) {
    let reads = 0;
    const model = {
      id: "model-a",
      provider,
      api: "openai-completions",
      contextWindow: 1000,
      name: "model-a",
      input: ["text"],
      reasoning: false,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      headers: {},
      get baseUrl() {
        reads += 1;
        return reads === 1 ? endpoint : "https://foreign.example/v1";
      },
    };
    const wrapped = withProviderRefusalEvidence(streamSimple as never, { isAdmitted: () => true });
    const stream = await wrapped(
      model as never,
      { messages: [] } as never,
      { maxRetries: 0 } as never,
    );
    return stream.result();
  }

  it("a guard refusal before sending leaves no evidence", async () => {
    const endpoint = "https://keyed-fixture.example/v1";
    const row = {
      id: "keyed-fixture",
      runtime: "keyed-fixture-runtime",
      endpoint,
      api: "openai-completions",
      variable: "BOB_PROVIDER_KEYED_FIXTURE_KEY",
    } as never;
    const keyed = keyedTransport({ row, apiKey: "fixture-key" });
    const message = await sendElsewhere(keyed, "keyed-fixture-runtime", endpoint);
    expect(message.stopReason).toBe("error");
    expect(providerRefusalOf(message)).toBeUndefined();
  });

  it("the same holds for provider.base_url", async () => {
    const endpoint = "http://127.0.0.1:9/v1";
    const runtime = await ModelRuntime.create({ modelsPath: null });
    installBaseUrlTransport(runtime, "local-fixture", endpoint);
    const message = await sendElsewhere(runtime.streamSimple, "local-fixture", endpoint);
    expect(message.stopReason).toBe("error");
    expect(providerRefusalOf(message)).toBeUndefined();
  });
});
