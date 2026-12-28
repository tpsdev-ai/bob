// bob#625 step B, fix round 1: what the recorder and the model wrapper write.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import { auditTrail, formatReport, readTrail } from "../../src/shell/trail/audit.js";
import { recordModelStream } from "../../src/shell/trail/model-call.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-trail-round3-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function recorder(boot = "boot-a"): TrailRecorder {
  return new TrailRecorder({
    agent: "agent-a",
    home,
    boot,
    now: () => new Date(Date.UTC(2026, 11, 28, 9, 0, 0)),
    mono: () => 0,
  });
}

function lines(): Array<Record<string, unknown>> {
  return readTrail("agent-a", home).flatMap((file) => file.lines as never);
}

function message(fields: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "openai-completions",
    provider: "prov-a",
    model: "model-a",
    usage: undefined as never,
    stopReason: "stop",
    timestamp: Date.now(),
    ...fields,
  } as AssistantMessage;
}

/** pi's own usage object for a server that reported nothing: every count at zero. */
const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
} as never;

function fakeStream(
  result: Promise<AssistantMessage>,
  push: (event: AssistantMessageEvent) => void = () => {},
) {
  return {
    push,
    result: () => result,
  } as never;
}

const model = { provider: "prov-a", id: "model-a", baseUrl: "http://127.0.0.1:1" } as never;

describe("usage the server did not report", () => {
  it("leaves in, out and cached out when pi's own usage is all zeros", async () => {
    const rec = recorder();
    rec.setProviders(["prov-a/model-a"]);
    rec.start({ ver: "1.0.0", pid: 1 });
    const inner = (() =>
      Promise.resolve(fakeStream(Promise.resolve(message({ usage: ZERO_USAGE }))))) as never;
    const wrapped = recordModelStream(inner, rec, () => "turn");
    await wrapped(model, {} as never);
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.stop(0);
    rec.close();
    const end = lines().find((line) => line.k === "model.end");
    expect(end?.k).toBe("model.end");
    expect(Object.hasOwn(end ?? {}, "in")).toBe(false);
    expect(Object.hasOwn(end ?? {}, "out")).toBe(false);
    expect(Object.hasOwn(end ?? {}, "cached")).toBe(false);
    expect(Object.hasOwn(end ?? {}, "think")).toBe(false);
  });

  it("keeps a think of zero, which is a count pi did report", async () => {
    const rec = recorder();
    rec.setProviders(["prov-a/model-a"]);
    rec.start({ ver: "1.0.0", pid: 1 });
    const usage = { input: 4, output: 1, cacheRead: 0, reasoning: 0 } as never;
    const inner = (() => Promise.resolve(fakeStream(Promise.resolve(message({ usage }))))) as never;
    const wrapped = recordModelStream(inner, rec, () => "turn");
    await wrapped(model, {} as never);
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.stop(0);
    rec.close();
    const end = lines().find((line) => line.k === "model.end");
    expect(end?.in).toBe(4);
    expect(end?.cached).toBeUndefined();
    expect(end?.think).toBe(0);
  });
});

describe("a stream function that does not answer", () => {
  it("ends the model line as failed and throws the same error on", async () => {
    const rec = recorder();
    rec.setProviders(["prov-a/model-a"]);
    rec.start({ ver: "1.0.0", pid: 1 });
    const boom = new Error("the request could not be sent");
    const inner = (() => Promise.reject(boom)) as never;
    const wrapped = recordModelStream(inner, rec, () => "turn");
    await expect(wrapped(model, {} as never)).rejects.toBe(boom);
    rec.stop(0);
    rec.close();
    const end = lines().find((line) => line.k === "model.end");
    expect(end?.k).toBe("model.end");
    expect(end?.res).toBe("failed");
    expect(lines().filter((line) => line.k === "model")).toHaveLength(1);
  });
});

describe("the time to the first token", () => {
  it("is the first text, thinking or tool-call event, not a start or a done", async () => {
    const rec = recorder();
    rec.setProviders(["prov-a/model-a"]);
    rec.start({ ver: "1.0.0", pid: 1 });
    const result = Promise.withResolvers<AssistantMessage>();
    const inner = (() => Promise.resolve(fakeStream(result.promise))) as never;
    const wrapped = recordModelStream(inner, rec, () => "turn");
    const out = (await wrapped(model, {} as never)) as {
      push: (event: AssistantMessageEvent) => void;
    };
    out.push({ type: "start", partial: message() } as never);
    out.push({ type: "text_start", contentIndex: 0, partial: message() } as never);
    result.resolve(message());
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.stop(0);
    rec.close();
    expect(typeof lines().find((line) => line.k === "model.end")?.ttft).toBe("number");
  });

  it("is left out of a call that only started and failed", async () => {
    const rec = recorder();
    rec.setProviders(["prov-a/model-a"]);
    rec.start({ ver: "1.0.0", pid: 1 });
    const result = Promise.withResolvers<AssistantMessage>();
    const inner = (() => Promise.resolve(fakeStream(result.promise))) as never;
    const wrapped = recordModelStream(inner, rec, () => "turn");
    const out = (await wrapped(model, {} as never)) as {
      push: (event: AssistantMessageEvent) => void;
    };
    out.push({ type: "start", partial: message() } as never);
    out.push({ type: "error", reason: "error", error: message({ stopReason: "error" }) } as never);
    result.resolve(message({ stopReason: "error" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.stop(0);
    rec.close();
    const end = lines().find((line) => line.k === "model.end");
    expect(end?.res).toBe("failed");
    expect(Object.hasOwn(end ?? {}, "ttft")).toBe(false);
  });
});

describe("after stop", () => {
  it("writes no line, and a model.end that settles later opens no file again", () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const turn = rec.record("turn", { org: "run" }) as number;
    rec.stop(0);
    const late = rec.record("model.end", { prov: "prov-a", model: "model-a", res: "ok" });
    expect(late).toBeUndefined();
    rec.close();
    const file = auditTrail("agent-a", home).files[0];
    expect(file?.lines.map((line) => line.k)).toEqual(["start", "turn", "stop"]);
    const text = readFileSync(file?.path ?? "", "utf8");
    expect(text.trim().split("\n")).toHaveLength(3);
    expect(auditTrail("agent-a", home).findings).toEqual([]);
    expect(turn).toBe(2);
  });
});

describe("a route's reasons and a model's names", () => {
  it("keeps not-included as its own reason", () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    rec.record("route", { ask: 0, used: "none", why: "not-included" });
    rec.stop(0);
    rec.close();
    expect(lines().find((line) => line.k === "route")?.why).toBe("not-included");
  });

  it("calls a provider/model pair outside this agent's configuration unlisted", () => {
    const rec = recorder();
    rec.setProviders(["prov-a/model-a"]);
    rec.start({ ver: "1.0.0", pid: 1 });
    rec.record("model", { prov: "prov-a", model: "model-a", loc: "remote", use: "turn" });
    rec.record("model", { prov: "prov-a", model: "model-b", loc: "remote", use: "turn" });
    rec.record("model", { prov: "prov-c", model: "model-a", loc: "remote", use: "turn" });
    rec.stop(0);
    rec.close();
    const models = lines().filter((line) => line.k === "model");
    expect(models[0]?.prov).toBe("prov-a");
    expect(models[0]?.model).toBe("model-a");
    expect(models[1]?.prov).toBe("unlisted");
    expect(models[1]?.model).toBe("unlisted");
    expect(models[2]?.prov).toBe("unlisted");
    expect(models[2]?.model).toBe("unlisted");
  });
});

describe("the report's model lines", () => {
  it("counts the calls of each provider and shows the cached sum apart", () => {
    const rec = recorder();
    rec.setProviders(["prov-a/model-a", "prov-b/model-b"]);
    rec.start({ ver: "1.0.0", pid: 1 });
    const turn = rec.record("turn", { org: "run" }) as number;
    rec.runInTurn(turn, () => {
      for (const [prov, modelId, n] of [
        ["prov-a", "model-a", 1],
        ["prov-a", "model-a", 2],
        ["prov-b", "model-b", 3],
      ] as const) {
        const n0 = rec.record("model", { prov, model: modelId, loc: "remote", use: "turn" });
        rec.record(
          "model.end",
          { prov, model: modelId, loc: "remote", use: "turn", in: 5, out: 2, cached: n },
          n0 !== undefined ? { step: n0 } : {},
        );
      }
    });
    rec.record("turn.end", { org: "run", res: "ok" }, { turn });
    rec.stop(0);
    rec.close();
    const text = formatReport(auditTrail("agent-a", home)).join("\n");
    expect(text).toContain("3 model calls (prov-a/model-a 2, prov-b/model-b 1)");
    expect(text).toContain("15 new in, 6 out, 6 cached");
  });

  it("says tokens were not reported when no call of the turn has a number", () => {
    const rec = recorder();
    rec.setProviders(["prov-a/model-a"]);
    rec.start({ ver: "1.0.0", pid: 1 });
    const turn = rec.record("turn", { org: "run" }) as number;
    rec.runInTurn(turn, () => {
      const n = rec.record("model", { prov: "prov-a", model: "model-a", use: "turn" });
      rec.record(
        "model.end",
        { prov: "prov-a", model: "model-a", res: "ok" },
        n !== undefined ? { step: n } : {},
      );
    });
    rec.record("turn.end", { org: "run", res: "ok" }, { turn });
    rec.stop(0);
    rec.close();
    const text = formatReport(auditTrail("agent-a", home)).join("\n");
    expect(text).toContain("1 model calls (prov-a/model-a 1), tokens not reported");
    expect(text).not.toContain("0 in, 0 out");
  });

  it("names the calls that belong to no turn", () => {
    const rec = recorder();
    rec.setProviders(["prov-a/model-a"]);
    rec.start({ ver: "1.0.0", pid: 1 });
    const n = rec.record("model", { prov: "prov-a", model: "model-a", use: "summary" });
    rec.record(
      "model.end",
      { prov: "prov-a", model: "model-a", use: "summary", in: 7, out: 3, res: "ok" },
      n !== undefined ? { step: n } : {},
    );
    rec.stop(0);
    rec.close();
    const text = formatReport(auditTrail("agent-a", home)).join("\n");
    expect(text).toContain("1 model call(s) outside a turn: 7 new in, 3 out.");
  });

  it("says there were no arrivals only when no in line exists", () => {
    const empty = recorder("boot-empty");
    empty.start({ ver: "1.0.0", pid: 1 });
    empty.stop(0);
    empty.close();
    const text = formatReport(auditTrail("agent-a", home)).join("\n");
    expect(text).toContain("no arrivals in these files.");
    expect(text).not.toContain("every arrival was taken.");
  });
});
