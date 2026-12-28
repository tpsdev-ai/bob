// bob#625: the lines of a request to a model and what `bob audit` makes of them.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  createEvidenceSink,
  PROVIDER_EVIDENCE,
  type ProviderEvidenceAttempt,
} from "../../src/shell/provider-evidence.js";
import { installSessionBudget } from "../../src/shell/session.js";
import { auditTrail, formatReport } from "../../src/shell/trail/audit.js";
import { recordModelCalls } from "../../src/shell/trail/model-call.js";
import { TRAIL_MODEL_RESULTS, TrailRecorder } from "../../src/shell/trail/record.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-trail-models-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const clock = Date.UTC(2026, 11, 28, 9, 0, 0);
function recorder(boot = "0123456789abcdef"): TrailRecorder {
  return new TrailRecorder({
    agent: "agent-a",
    home,
    boot,
    now: () => new Date(clock),
    mono: () => 0,
  });
}

function usage(input = 0, output = 0): AssistantMessage["usage"] {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function message(fields: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "openai-completions",
    provider: "prov-a",
    model: "model-a",
    usage: usage(),
    stopReason: "stop",
    timestamp: clock,
    ...fields,
  } as AssistantMessage;
}

function streamOf(result: Promise<AssistantMessage>): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  void result.then((value) => stream.end(value));
  return stream;
}

const model = { provider: "prov-a", id: "model-a" } as never;
const context = {} as never;

type Ask = (
  model: never,
  context: never,
  options?: object,
) => Pick<AssistantMessageEventStream, "result">;
/** `inner` as the `streamSimple` of a runtime whose requests `rec` records. */
function recorded(inner: Ask, rec: TrailRecorder): Ask {
  const runtime = { stream: inner, streamSimple: inner };
  recordModelCalls(runtime as never, rec);
  return runtime.streamSimple;
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

function lines() {
  return auditTrail("agent-a", home).files.flatMap((file) => file.lines);
}

describe("recordModelCalls", () => {
  it("writes a model line and, after the answer, a model.end line with its step", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const counts = { ...usage(6, 4), cacheRead: 3, cacheWrite: 4, reasoning: 2 };
    const inner = () => streamOf(Promise.resolve(message({ usage: counts })));
    await recorded(inner, rec)(model, context).result();
    await settled();
    rec.stop(0);
    const all = lines();
    const modelLine = all.find((line) => line.k === "model");
    const end = all.find((line) => line.k === "model.end");
    expect(modelLine).toEqual({
      v: 1,
      agent: "agent-a",
      boot: rec.boot,
      n: 2,
      t: "2026-12-28T09:00:00.000Z",
      mt: 0,
      k: "model",
      prov: "prov-a",
      model: "model-a",
      h: expect.any(String),
    });
    expect(end).toEqual({
      v: 1,
      agent: "agent-a",
      boot: rec.boot,
      n: 3,
      t: "2026-12-28T09:00:00.000Z",
      mt: 0,
      step: 2,
      k: "model.end",
      prov: "prov-a",
      model: "model-a",
      in: 10,
      cached: 3,
      out: 4,
      think: 2,
      ms: 0,
      res: "ok",
      h: expect.any(String),
    });
  });

  it("leaves out each count that is no number above zero", async () => {
    const rec = recorder();
    const odd = { toString: "no function" };
    const bad = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5", odd, null, undefined];
    for (const value of bad) {
      const every = { input: value, output: value, cacheRead: value, reasoning: value };
      const counts = { ...usage(), ...every, cacheWrite: 7 } as never;
      const inner = () => streamOf(Promise.resolve(message({ usage: counts })));
      await recorded(inner, rec)(model, context).result();
    }
    const none = () => streamOf(Promise.resolve(message({ usage: undefined })));
    await recorded(none, rec)(model, context).result();
    await settled();
    const ends = lines().filter((line) => line.k === "model.end");
    expect(ends.map((line) => [line.in, line.cached, line.out, line.think, line.res])).toEqual([
      ...bad.map(() => [7, undefined, undefined, undefined, "ok"]),
      [undefined, undefined, undefined, undefined, "ok"],
    ]);
  });

  it("says what a request is for by the option that pi gives to its summaries and refreshes", async () => {
    const rec = recorder();
    const ask = recorded(() => streamOf(Promise.resolve(message())), rec);
    const cases: Array<[object | undefined, string | undefined]> = [
      [{ cacheRetention: "none" }, "summary"],
      [{ maxTokens: 1, disableContinuation: true }, "refresh"],
      [{ cacheRetention: "short", disableContinuation: false }, undefined],
      [undefined, undefined],
    ];
    for (const [options] of cases) await ask(model, context, options).result();
    await settled();
    const seen = (k: string) =>
      lines()
        .filter((line) => line.k === k)
        .map((line) => line.use);
    expect(seen("model")).toEqual(cases.map(([, use]) => use));
    expect(seen("model.end")).toEqual(cases.map(([, use]) => use));
  });

  it("says how a request ended, with each word that the list has", async () => {
    const rec = recorder();
    /** A refusal as a resident turn sees it, with what bob kept of the provider's answer. */
    const refused = (attempt: ProviderEvidenceAttempt) => {
      const sink = createEvidenceSink();
      Object.assign(sink.startAttempt(), attempt);
      return { [PROVIDER_EVIDENCE]: sink };
    };
    const error = message({ stopReason: "error", content: [] });
    const cases: Array<[AssistantMessage, object | undefined, string]> = [
      [message(), undefined, "ok"],
      [message({ stopReason: "toolUse" }), refused({ status: 429 }), "ok"],
      [message({ stopReason: "length" }), undefined, "capped"],
      [message({ stopReason: "aborted" }), { signal: AbortSignal.abort() }, "cut-off"],
      [message({ stopReason: "pending" }), undefined, "failed"],
      [message({ stopReason: "deferred" }), undefined, "failed"],
      [error, refused({ status: 429 }), "limit"],
      [error, refused({ status: 402 }), "payment"],
      [error, refused({ code: "usage_not_included" }), "not-included"],
      [error, refused({ noResponse: true }), "down"],
      [error, refused({ status: 400 }), "failed"],
      [error, refused({}), "failed"],
      [error, undefined, "failed"],
    ];
    expect(new Set(cases.map(([, , word]) => word))).toEqual(new Set(TRAIL_MODEL_RESULTS));
    for (const [answer, options] of cases)
      await recorded(() => streamOf(Promise.resolve(answer)), rec)(
        model,
        context,
        options,
      ).result();
    await settled();
    const ends = lines().filter((line) => line.k === "model.end");
    expect(ends.map((line) => line.res)).toEqual(cases.map(([, , res]) => res));
  });

  it("records what goes through the runtime's `stream`", async () => {
    const rec = recorder();
    const inner = (stopReason: string) => () =>
      streamOf(Promise.resolve(message({ stopReason } as never)));
    const runtime = { stream: inner("stop"), streamSimple: inner("length") };
    recordModelCalls(runtime as never, rec);
    await (runtime.stream as Ask)(model, context, { cacheRetention: "none" }).result();
    await settled();
    expect(lines().map((line) => [line.k, line.use, line.res])).toEqual([
      ["model", "summary", undefined],
      ["model.end", "summary", "ok"],
    ]);
  });

  it("leaves pi's requests for pictures, classes and the fetching of a deferred answer alone", () => {
    const others = ["generateImages", "classify", "streamDeferred", "fetchDeferred"] as const;
    const inner = () => streamOf(Promise.resolve(message()));
    const runtime = { stream: inner, streamSimple: inner } as Record<string, unknown>;
    for (const name of others) runtime[name] = () => name;
    const before = others.map((name) => runtime[name]);
    recordModelCalls(runtime as never, recorder());
    expect(others.map((name) => runtime[name])).toEqual(before);
    expect(runtime.streamSimple).not.toBe(inner);
  });

  it("writes the first line before the request leaves", () => {
    const rec = recorder();
    let there: unknown[] = [];
    const inner = () => {
      there = lines().map((line) => [line.k, line.model]);
      return streamOf(Promise.resolve(message()));
    };
    recorded(inner, rec)(model, context);
    expect(there).toEqual([["model", "model-a"]]);
  });

  it("ends a request that never got a stream, and one whose stream broke, as failed", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const refuse = () => {
      throw new Error("no stream");
    };
    expect(() => recorded(refuse, rec)(model, context)).toThrow("no stream");
    const failure = Promise.reject(new Error("broken"));
    const broken = { result: () => failure };
    const stream = recorded(() => broken, rec)(model, context);
    expect(stream).toBe(broken);
    await expect(stream.result()).rejects.toThrow("broken");
    await settled();
    rec.stop(0);
    const names = { prov: "prov-a", model: "model-a" };
    expect(lines().slice(1, -1)).toMatchObject([
      { n: 2, k: "model", ...names },
      { n: 3, k: "model.end", ...names, step: 2, res: "failed" },
      { n: 4, k: "model", ...names },
      { n: 5, k: "model.end", ...names, step: 4, res: "failed" },
    ]);
  });

  it("says how long the call took", async () => {
    let clockMs = 100;
    const rec = new TrailRecorder({ agent: "agent-a", home, mono: () => clockMs });
    const answer = Promise.withResolvers<AssistantMessage>();
    clockMs = 150;
    const stream = recorded(() => streamOf(answer.promise), rec)(model, context);
    clockMs = 225;
    answer.resolve(message());
    await stream.result();
    await settled();
    expect(lines().map((line) => [line.k, line.mt, line.ms])).toEqual([
      ["model", 50, undefined],
      ["model.end", 125, 75],
    ]);
  });

  it("belongs to the turn it began in, also when that one is over or there was none", async () => {
    const rec = recorder();
    const answers = [0, 1, 2].map(() => Promise.withResolvers<AssistantMessage>());
    let index = 0;
    const inner = () => streamOf(answers[index++]?.promise as never);
    const ask = async () => recorded(inner, rec)(model, context).result();
    const outside = ask();
    rec.sessionTurn = { n: rec.record("turn", { org: "launch" }) };
    const first = ask();
    rec.sessionTurn = { n: rec.record("turn", { org: "launch" }) };
    const second = rec.runInTurn({ n: 9 }, ask);
    for (const { resolve } of answers) resolve(message());
    await Promise.all([outside, first, second]);
    await settled();
    const seen = lines().filter((line) => line.k === "model" || line.k === "model.end");
    const turns = (k: string) => seen.filter((line) => line.k === k).map((line) => line.turn);
    expect(turns("model")).toEqual([undefined, 2, 9]);
    expect(turns("model.end")).toEqual([undefined, 2, 9]);
  });

  it("belongs to no turn when the open one had no number yet", async () => {
    const rec = recorder();
    const answer = Promise.withResolvers<AssistantMessage>();
    const turn: { n?: number } = {};
    const asked = rec.runInTurn(turn, async () =>
      recorded(() => streamOf(answer.promise), rec)(model, context).result(),
    );
    turn.n = rec.record("turn", { org: "voice" });
    answer.resolve(message());
    await asked;
    await settled();
    expect(lines().map((line) => [line.k, line.turn])).toEqual([
      ["model", undefined],
      ["turn", undefined],
      ["model.end", undefined],
    ]);
  });

  it("has the names of the request on both lines, whatever the answer calls itself", async () => {
    const rec = recorder();
    const answer = message({ provider: "prov-z", model: "model-z" });
    await recorded(() => streamOf(Promise.resolve(answer)), rec)(model, context).result();
    await settled();
    expect(lines().map((line) => [line.k, line.prov, line.model])).toEqual([
      ["model", "prov-a", "model-a"],
      ["model.end", "prov-a", "model-a"],
    ]);
  });

  it("leaves out a count and a sum that are no positive safe integers", async () => {
    const rec = recorder();
    for (const [input, cacheWrite] of [
      [1e308, 1e308],
      [Number.MAX_SAFE_INTEGER, 1],
      [2 ** 53, 1],
      [1.5, 1],
      [1.5, 1.5],
    ]) {
      const counts = { ...usage(), input, cacheWrite } as never;
      const inner = () => streamOf(Promise.resolve(message({ usage: counts })));
      await recorded(inner, rec)(model, context).result();
    }
    await settled();
    const ends = lines().filter((line) => line.k === "model.end");
    expect(ends.map((line) => line.in)).toEqual([undefined, undefined, 1, 1, undefined]);
  });

  it("names a terminal session's turn without a ref", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    rec.sessionTurn = { n: rec.record("turn", { org: "setup" }) };
    await recorded(() => streamOf(Promise.resolve(message())), rec)(model, context).result();
    await settled();
    rec.sessionTurn = undefined;
    rec.stop(0);
    const all = lines();
    expect(
      all.filter((line) => line.k === "model" || line.k === "model.end").map((l) => l.turn),
    ).toEqual([2, 2]);
  });
});

describe("a session's stream function on a recorded runtime", () => {
  const withWindow = { ...(model as object), contextWindow: 100_000 };
  /** What `installSessionBudget` makes of `inner`, on what it needs of a session. */
  function inSession(inner: Ask) {
    const session = {
      agent: { streamFunction: recorded(inner, recorder()) as never },
      settingsManager: { getCompactionSettings: () => ({ enabled: false }) },
      steer: () => {},
      subscribe: () => () => {},
    };
    installSessionBudget(session, { isAdmittedTurn: () => true, log: () => {} });
    const stream = session.agent.streamFunction as unknown as (
      ...args: unknown[]
    ) => Promise<AssistantMessageEventStream>;
    return async (options: object = {}) => {
      const answer = await (await stream(withWindow, { messages: [] }, options)).result();
      await settled();
      return answer;
    };
  }
  const brief = () =>
    lines().map(({ k, step, in: read, out, res }) => ({ k, step, read, out, res }));
  const start = { k: "model", step: undefined, read: undefined, out: undefined, res: undefined };

  it("gives the second try after an empty answer lines of its own", async () => {
    let calls = 0;
    const ask = inSession(() => {
      const answer = calls++ === 0 ? message({ content: [] }) : message({ usage: usage(3, 2) });
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: answer });
      stream.push({ type: "done", reason: "stop", message: answer });
      return stream;
    });
    await ask();
    expect(calls).toBe(2);
    expect(brief()).toEqual([
      start,
      { ...start, k: "model.end", step: 1, res: "ok" },
      start,
      { ...start, k: "model.end", step: 3, read: 3, out: 2, res: "ok" },
    ]);
  });

  /** An answer of six pieces, of which bob takes three; `ended` says how the request ends then. */
  async function tooLong(
    ended: (
      stream: AssistantMessageEventStream,
      signal: AbortSignal,
    ) => Pick<AssistantMessageEventStream, "result">,
  ) {
    const ask = inSession((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      const partial = message({ content: [{ type: "text", text: "" }] });
      stream.push({ type: "start", partial });
      stream.push({ type: "text_start", contentIndex: 0, partial });
      for (const delta of "abcdef")
        stream.push({ type: "text_delta", contentIndex: 0, delta, partial });
      return ended(stream, (options as { signal: AbortSignal }).signal);
    });
    const answer = await ask({ maxTokens: 3 });
    expect([answer.stopReason, answer.usage.input, answer.usage.output]).toEqual(["length", 0, 3]);
    return brief();
  }

  it("calls a request that bob breaks off at the output limit capped, with the server's own counts", async () => {
    const seen = await tooLong((stream, signal) => {
      signal.addEventListener("abort", () => {
        const error = message({ stopReason: "aborted", usage: usage(5, 0) });
        stream.push({ type: "error", reason: "aborted", error });
      });
      return stream;
    });
    expect(seen).toEqual([start, { ...start, k: "model.end", step: 1, read: 5, res: "capped" }]);
  });

  it("calls it capped too when the request then fails without an answer", async () => {
    const seen = await tooLong((stream, signal) => {
      const failed = new Promise<never>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("closed"))),
      );
      return Object.assign(stream, { result: () => failed });
    });
    expect(seen).toEqual([start, { ...start, k: "model.end", step: 1, res: "capped" }]);
  });

  it("calls it ok when the server had ended the answer before bob stopped reading", async () => {
    const seen = await tooLong((stream) => {
      stream.push({ type: "done", reason: "stop", message: message({ usage: usage(5, 6) }) });
      return stream;
    });
    expect(seen).toEqual([
      start,
      { ...start, k: "model.end", step: 1, read: 5, out: 6, res: "ok" },
    ]);
  });
});

describe("bob audit's model text", () => {
  it("counts a turn's calls by model and how they ended, and adds up their tokens", () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const turn = rec.record("turn", { org: "run" });
    const ask = (letter: string, end?: object) => {
      const names = { prov: `prov-${letter}`, model: `model-${letter}` };
      const step = rec.record("model", names, { turn });
      if (end) rec.record("model.end", { ...names, ...end }, { step, turn });
    };
    ask("a", { res: "limit" });
    ask("c");
    ask("b", { in: 600, cached: 200, out: 40, res: "ok" });
    ask("b", { in: 600, out: 40, res: "ok" });
    rec.stop(0);
    const report = formatReport(auditTrail("agent-a", home));
    expect(report.filter((line) => line.includes("model calls"))).toHaveLength(1);
    expect(report.join("\n")).toContain(
      "turn run: open — 4 model calls (prov-a model-a limit 1, prov-b model-b ok 2, prov-c model-c without an end 1; 1400 tokens in, 80 out)",
    );
  });

  it("adds up positive safe integers exactly beyond that range, and no other number", () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const turn = rec.record("turn", { org: "run" });
    const names = { prov: "prov-a", model: "model-a", res: "ok" };
    const most = Number.MAX_SAFE_INTEGER;
    for (const count of [most, 2, 1e308, 1e308, -5, 0.5])
      rec.record("model.end", { ...names, in: count, cached: count, out: count }, { turn });
    rec.stop(0);
    const report = formatReport(auditTrail("agent-a", home)).join("\n");
    const once = BigInt(most) + 2n;
    expect(report).toContain(`ok 6; ${once * 2n} tokens in, ${once} out)`);
  });

  it("tells two models apart whose names differ only in where a slash stands", () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const turn = rec.record("turn", { org: "run" });
    for (const [prov, name] of [
      ["x/y", "z"],
      ["x", "y/z"],
    ])
      rec.record("model.end", { prov, model: name, res: "ok" }, { turn });
    rec.stop(0);
    expect(formatReport(auditTrail("agent-a", home)).join("\n")).toContain(
      "2 model calls (x/y z ok 1, x y/z ok 1; 0 tokens in, 0 out)",
    );
  });

  it("gives a call outside a turn a line of its own, at its end or while it has none", () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const names = { prov: "prov-a", model: "model-a" };
    const first = rec.record("model", names);
    // Another line about this step is not its end.
    rec.record("tool.end", { name: "read", res: "failed" }, { step: first });
    const second = rec.record("model", names);
    // A count that is no number stands as `other` and adds nothing.
    const counts = { in: 1200, cached: "many", out: 80 };
    rec.record("model.end", { ...names, ...counts, res: "ok" }, { step: second });
    rec.stop(0);
    const text = formatReport(auditTrail("agent-a", home));
    expect(
      text.filter((line) => line.includes("model calls")).map((line) => line.slice(20)),
    ).toEqual([
      "outside a turn: 1 model calls (prov-a model-a without an end 1; 0 tokens in, 0 out)",
      "outside a turn: 1 model calls (prov-a model-a ok 1; 1200 tokens in, 80 out)",
    ]);
  });

  it("counts a call whose first line could not be written by its end", () => {
    let full = false;
    const rec = new TrailRecorder({
      agent: "agent-a",
      home,
      write: (fd, data) => {
        if (full) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        return writeSync(fd, data);
      },
    });
    const call = (letter: string, end: object, turn?: number) => {
      const names = { prov: "p", model: letter };
      full = letter === "A";
      const step = rec.record("model", names, { turn });
      full = false;
      rec.record("model.end", { ...names, ...end, res: "ok" }, { step, turn });
    };
    const turn = rec.record("turn", { org: "run" });
    call("A", { in: 100, out: 50 }, turn);
    call("B", { in: 1, out: 3 }, turn);
    call("A", { in: 20, out: 5 });
    const text = formatReport(auditTrail("agent-a", home)).join("\n");
    expect(text).toContain("open — 2 model calls (p A ok 1, p B ok 1; 101 tokens in, 53 out)");
    expect(text).toContain("outside a turn: 1 model calls (p A ok 1; 20 tokens in, 5 out)");
  });

  it("reports a model call whose process was killed as without an end", () => {
    const child = join(home, "call-and-die.ts");
    const src = join(import.meta.dir, "../../src/shell/trail");
    writeFileSync(
      child,
      [
        `import { TrailRecorder } from "${src}/record.ts";`,
        `import { recordModelCalls } from "${src}/model-call.ts";`,
        `const rec = new TrailRecorder({ agent: "agent-a", home: process.argv[2], boot: "fedcba9876543210", now: () => new Date(0) });`,
        `rec.start({ ver: "1.0.0", pid: process.pid });`,
        // Killed while the request is being sent.
        `const send = () => process.kill(process.pid, "SIGKILL");`,
        `const runtime = { stream: send, streamSimple: send };`,
        `recordModelCalls(runtime as never, rec);`,
        `(runtime.streamSimple as any)({ provider: "prov-a", id: "model-a" }, {});`,
      ].join("\n"),
    );
    const run = spawnSync(process.execPath, [child, home], { encoding: "utf8", timeout: 20_000 });
    expect(run.signal).toBe("SIGKILL");
    const all = auditTrail("agent-a", home).files.flatMap((file) => file.lines);
    expect(all.filter((line) => line.k === "model")).toHaveLength(1);
    expect(all.filter((line) => line.k === "model.end")).toHaveLength(0);
    expect(formatReport(auditTrail("agent-a", home)).join("\n")).toContain(
      "1 model calls (prov-a model-a without an end 1; 0 tokens in, 0 out)",
    );
  });
});
