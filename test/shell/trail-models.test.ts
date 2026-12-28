// bob#625 step B: the model-call lines, their reader text, and the terminal
// session's turn.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { withEmptyResponseRetry } from "../../src/shell/empty-response.js";
import type { StreamFunction } from "../../src/shell/model-budget.js";
import { markProviderRefusal } from "../../src/shell/provider-refusal.js";
import { auditTrail, formatReport } from "../../src/shell/trail/audit.js";
import { recordModelStream } from "../../src/shell/trail/model-call.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";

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
    const inner = (() => streamOf(Promise.resolve(message({ usage: usage(10, 4) })))) as never;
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
      out: 4,
      ms: 0,
      res: "ok",
      h: expect.any(String),
    });
  });

  it("leaves out counts that are not above zero and writes summary only when true", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const inner = (() => streamOf(Promise.resolve(message()))) as never;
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

  it("names a capped, a cut-off and a refused call", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const refused = message({ stopReason: "error", content: [] });
    markProviderRefusal(refused, { class: "payment", provider: "prov-a", model: "model-a" });
    const cases: Array<[AssistantMessage, string]> = [
      [message({ stopReason: "length" }), "capped"],
      [message({ stopReason: "aborted" }), "cut-off"],
      [refused, "payment"],
      [message({ stopReason: "error", content: [] }), "failed"],
    ];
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

describe("bob audit's model text", () => {
  it("groups a turn's calls by pair in first-call order, with tokens summed", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const turn = rec.record("turn", { org: "run" });
    const refused = message({ stopReason: "error", content: [] });
    markProviderRefusal(refused, { class: "limit", provider: "prov-a", model: "model-a" });
    const answers = [
      refused,
      message({ provider: "prov-b", model: "model-b", usage: usage(600, 40) }),
      message({ provider: "prov-b", model: "model-b", usage: usage(600, 40) }),
    ];
    const pairs = [
      { provider: "prov-a", id: "model-a" },
      { provider: "prov-b", id: "model-b" },
      { provider: "prov-b", id: "model-b" },
    ];
    let index = 0;
    const inner = (() => streamOf(Promise.resolve(answers[index++] as AssistantMessage))) as never;
    const wrapped = recordModelStream(inner, rec) as StreamFunction;
    for (let call = 0; call < answers.length; call += 1)
      await rec
        .runInTurn({ n: turn }, () => wrapped(pairs[call] as never, context))
        .then((s) => (s as AssistantMessageEventStream).result());
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.stop(0);
    const text = formatReport(auditTrail("agent-a", home)).join("\n");
    expect(text).toContain(
      "turn run: open — model prov-a/model-a: limit; prov-b/model-b: ok 2 (1200 in, 80 out)",
    );
  });

  it("gives a model line outside a turn and every in.no line one of their own", () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const n = rec.record("model", { prov: "prov-a", model: "model-a" });
    rec.record(
      "model.end",
      { prov: "prov-a", model: "model-a", in: 1200, out: 80, res: "ok" },
      { step: n },
    );
    rec.record("in.no", { org: "discord-dm", why: "not-allowed" });
    rec.stop(0);
    const text = formatReport(auditTrail("agent-a", home)).join("\n");
    expect(text).toContain("model prov-a/model-a: ok (1200 in, 80 out)");
    expect(text).toContain("not taken: discord-dm, not-allowed");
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
      "model prov-a/model-a: without an end",
    );
  });
});
