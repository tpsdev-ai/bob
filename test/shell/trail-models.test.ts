// bob#625: the lines of a request to a model and what `bob audit` makes of them.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { withEmptyResponseRetry } from "../../src/shell/empty-response.js";
import { markProviderRefusal } from "../../src/shell/provider-refusal.js";
import { installSessionBudget } from "../../src/shell/session.js";
import { auditTrail, formatReport } from "../../src/shell/trail/audit.js";
import { recordModelStream } from "../../src/shell/trail/model-call.js";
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

function lines() {
  return auditTrail("agent-a", home).files.flatMap((file) => file.lines);
}

describe("recordModelStream", () => {
  it("writes a model line and, after the answer, a model.end line with its step", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const inner = (() =>
      streamOf(
        Promise.resolve(
          message({ usage: { ...usage(6, 4), cacheRead: 3, cacheWrite: 4, reasoning: 2 } }),
        ),
      )) as never;
    const wrapped = recordModelStream(inner, rec);
    const out = await wrapped(model, context);
    await out.result();
    await new Promise((resolve) => setTimeout(resolve, 0));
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

  it("leaves out counts that are not above zero and writes summary only when true", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const none = { ...usage(-1, 0), reasoning: 0 };
    const inner = (() => streamOf(Promise.resolve(message({ usage: none })))) as never;
    await (await recordModelStream(inner, rec, () => true)(model, context)).result();
    await (await recordModelStream(inner, rec, () => false)(model, context)).result();
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.stop(0);
    const all = lines();
    const models = all.filter((line) => line.k === "model");
    const ends = all.filter((line) => line.k === "model.end");
    expect(models[0]?.summary).toBe(true);
    expect(Object.hasOwn(models[1] ?? {}, "summary")).toBe(false);
    expect(ends[0]?.summary).toBe(true);
    expect(Object.hasOwn(ends[1] ?? {}, "summary")).toBe(false);
    for (const end of ends)
      for (const key of ["in", "out", "cached", "think"])
        expect(Object.hasOwn(end, key)).toBe(false);
  });

  it("says how a call ended, with each word that the list has", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const refused = (why: "limit" | "payment" | "not-included" | "down" | "other") => {
      const answer = message({ stopReason: "error", content: [] });
      markProviderRefusal(answer, { class: why, provider: "prov-a", model: "model-a" });
      return answer;
    };
    const cases: Array<[AssistantMessage, string]> = [
      [message(), "ok"],
      [message({ stopReason: "toolUse" }), "ok"],
      [message({ stopReason: "length" }), "capped"],
      [message({ stopReason: "aborted" }), "cut-off"],
      [message({ stopReason: "pending" }), "failed"],
      [refused("limit"), "limit"],
      [refused("payment"), "payment"],
      [refused("not-included"), "not-included"],
      [refused("down"), "down"],
      [refused("other"), "failed"],
      [message({ stopReason: "error", content: [] }), "failed"],
    ];
    expect(new Set(cases.map(([, word]) => word))).toEqual(new Set(TRAIL_MODEL_RESULTS));
    for (const [answer] of cases) {
      const inner = (() => streamOf(Promise.resolve(answer))) as never;
      await (await recordModelStream(inner, rec)(model, context)).result();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.stop(0);
    expect(
      lines()
        .filter((line) => line.k === "model.end")
        .map((line) => line.res),
    ).toEqual(cases.map(([, res]) => res));
  });

  it("ends a call that never got a stream, and one whose stream broke, as failed", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const refuse = (() => {
      throw new Error("no stream");
    }) as never;
    await expect(recordModelStream(refuse, rec)(model, context)).rejects.toThrow("no stream");
    const failure = Promise.reject(new Error("broken"));
    const broken = { result: () => failure };
    const stream = await recordModelStream((() => broken) as never, rec)(model, context);
    expect(stream).toBe(broken as never);
    await expect(stream.result()).rejects.toThrow("broken");
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.stop(0);
    const names = { prov: "prov-a", model: "model-a" };
    expect(lines().slice(1, -1)).toMatchObject([
      { n: 2, k: "model", ...names },
      { n: 3, k: "model.end", ...names, step: 2, res: "failed" },
      { n: 4, k: "model", ...names },
      { n: 5, k: "model.end", ...names, step: 4, res: "failed" },
    ]);
  });

  it("records each retry after an empty answer as a call of its own", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    let calls = 0;
    const inner = (() => {
      calls += 1;
      return streamOf(
        Promise.resolve(
          calls === 1
            ? message({ content: [], usage: usage(0, 0) })
            : message({ usage: usage(3, 2) }),
        ),
      );
    }) as never;
    const wrapped = withEmptyResponseRetry(recordModelStream(inner, rec), { maxRetries: 1 });
    await (await wrapped(model, context)).result();
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.stop(0);
    const all = lines();
    expect(all.filter((line) => line.k === "model")).toHaveLength(2);
    expect(all.filter((line) => line.k === "model.end").map((line) => line.res)).toEqual([
      "ok",
      "ok",
    ]);
  });

  it("says how long the call took", async () => {
    let clockMs = 100;
    const rec = new TrailRecorder({ agent: "agent-a", home, mono: () => clockMs });
    const answer = Promise.withResolvers<AssistantMessage>();
    clockMs = 150;
    const stream = await recordModelStream((() => streamOf(answer.promise)) as never, rec)(
      model,
      context,
    );
    clockMs = 225;
    answer.resolve(message());
    await stream.result();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lines().map((line) => [line.k, line.mt, line.ms])).toEqual([
      ["model", 50, undefined],
      ["model.end", 125, 75],
    ]);
  });

  it("belongs to the turn it began in, also when that one is over or there was none", async () => {
    const rec = recorder();
    const answers = [0, 1, 2].map(() => Promise.withResolvers<AssistantMessage>());
    let index = 0;
    const inner = (() => streamOf(answers[index++]?.promise as never)) as never;
    const ask = async () => (await recordModelStream(inner, rec)(model, context)).result();
    const outside = ask();
    rec.sessionTurn = { n: rec.record("turn", { org: "launch" }) };
    const first = ask();
    rec.sessionTurn = { n: rec.record("turn", { org: "launch" }) };
    const second = rec.runInTurn({ n: 9 }, ask);
    for (const { resolve } of answers) resolve(message());
    await Promise.all([outside, first, second]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const seen = lines().filter((line) => line.k === "model" || line.k === "model.end");
    const turns = (k: string) => seen.filter((line) => line.k === k).map((line) => line.turn);
    expect(turns("model")).toEqual([undefined, 2, 9]);
    expect(turns("model.end")).toEqual([undefined, 2, 9]);
  });

  it("names a terminal session's turn without a ref", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    rec.sessionTurn = { n: rec.record("turn", { org: "setup" }) };
    const inner = (() => streamOf(Promise.resolve(message()))) as never;
    await (await recordModelStream(inner, rec)(model, context)).result();
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.sessionTurn = undefined;
    rec.stop(0);
    const all = lines();
    expect(
      all.filter((line) => line.k === "model" || line.k === "model.end").map((l) => l.turn),
    ).toEqual([2, 2]);
  });
});

describe("a session's stream function", () => {
  const withWindow = { ...(model as object), contextWindow: 100_000 };
  /** The one that `installSessionBudget` makes of `inner`, on what it needs of a session. */
  function inSession(inner: () => AssistantMessageEventStream, isCompacting = false) {
    const rec = recorder();
    const session = {
      agent: { streamFunction: inner as never },
      isCompacting,
      settingsManager: { getCompactionSettings: () => ({ enabled: false }) },
      steer: () => {},
      subscribe: () => () => {},
    };
    installSessionBudget(session, { trail: rec, isAdmittedTurn: () => true, log: () => {} });
    const stream = session.agent.streamFunction as unknown as (
      ...args: unknown[]
    ) => Promise<AssistantMessageEventStream>;
    return async (options: object = {}) => {
      const answer = await (await stream(withWindow, { messages: [] }, options)).result();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return answer;
    };
  }
  const answering = (answer: AssistantMessage) => () => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: answer });
    stream.push({ type: "done", reason: "stop", message: answer });
    return stream;
  };
  const brief = () =>
    lines().map(({ k, summary, step, out, res }) => ({ k, summary, step, out, res }));
  const start = { k: "model", summary: undefined, step: undefined, out: undefined, res: undefined };

  it("gives the second try after an empty answer lines of its own", async () => {
    let calls = 0;
    const empty = message({ content: [] });
    const ask = inSession(() =>
      answering(calls++ === 0 ? empty : message({ usage: usage(3, 2) }))(),
    );
    await ask();
    expect(calls).toBe(2);
    expect(brief()).toEqual([
      start,
      { ...start, k: "model.end", step: 1, res: "ok" },
      start,
      { ...start, k: "model.end", step: 3, out: 2, res: "ok" },
    ]);
  });

  it("marks the request that shortens the session", async () => {
    await inSession(answering(message({ usage: usage(3, 2) })), true)();
    expect(brief()).toEqual([
      { ...start, summary: true },
      { ...start, k: "model.end", summary: true, step: 1, out: 2, res: "ok" },
    ]);
  });

  it("has no count for an answer that bob itself cut off", async () => {
    const ask = inSession(() => {
      const stream = createAssistantMessageEventStream();
      const partial = message({ content: [{ type: "text", text: "" }] });
      stream.push({ type: "start", partial });
      stream.push({ type: "text_start", contentIndex: 0, partial });
      for (const delta of "abcdef")
        stream.push({ type: "text_delta", contentIndex: 0, delta, partial });
      stream.push({ type: "done", reason: "stop", message: message({ usage: usage(5, 6) }) });
      return stream;
    });
    const answer = await ask({ maxTokens: 3 });
    expect([answer.stopReason, answer.usage.output]).toEqual(["length", 3]);
    expect(brief()).toEqual([start, { ...start, k: "model.end", step: 1, res: "capped" }]);
  });
});

describe("bob audit's model text", () => {
  it("counts a turn's calls by model and how they ended, and adds up their tokens", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const turn = rec.record("turn", { org: "run" });
    const refused = message({ stopReason: "error", content: [] });
    markProviderRefusal(refused, { class: "limit", provider: "prov-a", model: "model-a" });
    const answers = [
      refused,
      message({ usage: { ...usage(600, 40), cacheRead: 200 } }),
      message({ usage: usage(600, 40) }),
    ];
    const pairs = [
      { provider: "prov-a", id: "model-a" },
      { provider: "prov-b", id: "model-b" },
      { provider: "prov-b", id: "model-b" },
    ];
    let index = 0;
    const inner = (() => streamOf(Promise.resolve(answers[index++] as AssistantMessage))) as never;
    const wrapped = recordModelStream(inner, rec);
    for (let call = 0; call < answers.length; call += 1)
      await rec
        .runInTurn({ n: turn }, () => wrapped(pairs[call] as never, context))
        .then((s) => (s as AssistantMessageEventStream).result());
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.stop(0);
    const report = formatReport(auditTrail("agent-a", home));
    expect(report.filter((line) => line.includes("model calls"))).toHaveLength(1);
    expect(report.join("\n")).toContain(
      "turn run: open — 3 model calls (prov-a/model-a limit 1, prov-b/model-b ok 2; 1400 tokens in, 80 out)",
    );
  });

  it("gives a call outside a turn a line of its own", () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const n = rec.record("model", { prov: "prov-a", model: "model-a" });
    // Neither another line about this step nor another call's end belongs to it.
    rec.record("tool.end", { name: "read", res: "failed" }, { step: n });
    rec.record("model.end", { prov: "prov-a", model: "model-a", in: 5, res: "ok" }, { step: 99 });
    rec.record(
      "model.end",
      // A count that is no number stands as `other` and adds nothing.
      { prov: "prov-a", model: "model-a", in: 1200, cached: "many", out: 80, res: "ok" },
      { step: n },
    );
    rec.stop(0);
    const text = formatReport(auditTrail("agent-a", home)).join("\n");
    expect(text).toContain(
      "outside a turn: 1 model calls (prov-a/model-a ok 1; 1200 tokens in, 80 out)",
    );
  });

  it("reports a model call whose process was killed as without an end", () => {
    const child = join(home, "call-and-die.ts");
    const src = join(import.meta.dir, "../../src/shell/trail");
    writeFileSync(
      child,
      [
        `import { TrailRecorder } from "${src}/record.ts";`,
        `import { recordModelStream } from "${src}/model-call.ts";`,
        `const rec = new TrailRecorder({ agent: "agent-a", home: process.argv[2], boot: "fedcba9876543210", now: () => new Date(0) });`,
        `rec.start({ ver: "1.0.0", pid: process.pid });`,
        `const never = new Promise(() => {});`,
        `await recordModelStream((() => ({ push() {}, result: () => never })) as never, rec)({ provider: "prov-a", id: "model-a" } as never, {} as never);`,
        `process.kill(process.pid, "SIGKILL");`,
      ].join("\n"),
    );
    const run = spawnSync(process.execPath, [child, home], { encoding: "utf8", timeout: 20_000 });
    expect(run.signal).toBe("SIGKILL");
    const all = auditTrail("agent-a", home).files.flatMap((file) => file.lines);
    expect(all.filter((line) => line.k === "model")).toHaveLength(1);
    expect(all.filter((line) => line.k === "model.end")).toHaveLength(0);
    expect(formatReport(auditTrail("agent-a", home)).join("\n")).toContain(
      "1 model calls (prov-a/model-a without an end 1; 0 tokens in, 0 out)",
    );
  });
});
