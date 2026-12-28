// bob#625 step B: arrivals, provider routes and model calls.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { RunSession } from "../../src/shell/run.js";
import { createArrivalRecorder } from "../../src/shell/trail/arrivals.js";
import { auditTrail, formatReport, readTrail } from "../../src/shell/trail/audit.js";
import { recordModelStream } from "../../src/shell/trail/model-call.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";
import { createTurnAdmission, type ProviderService } from "../../src/shell/turn-admission.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-trail-stepb-"));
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

function lines(_rec: TrailRecorder): Array<Record<string, unknown>> {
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

function fakeStream(
  result: Promise<AssistantMessage>,
  push?: (event: AssistantMessageEvent) => void,
) {
  return {
    push: (event: AssistantMessageEvent) => push?.(event),
    result: () => result,
  } as never;
}

describe("the recorder's arrival and route lines", () => {
  it("writes why only when the arrival was not taken, and a turn carries its step", () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const take = createArrivalRecorder(rec, () => 1);
    const taken = take({
      org: "discord-dm",
      state: "taken",
      why: "duplicate",
      origin: { kind: "discord", channelId: "100" },
    });
    take({
      org: "discord",
      state: "dropped",
      why: "not-addressed",
      origin: { kind: "discord", channelId: "100", guildId: "200" },
    });
    const turn = rec.record("turn", { org: "discord-dm", conv: 1 }, { step: taken });
    rec.stop(0);
    rec.close();
    const all = lines(rec);
    const arrival = all.find((line) => line.k === "in" && line.state === "taken");
    const dropped = all.find((line) => line.k === "in" && line.state === "dropped");
    const turnLine = all.find((line) => line.k === "turn");
    expect(arrival?.k).toBe("in");
    expect(arrival?.state).toBe("taken");
    expect(Object.hasOwn(arrival ?? {}, "why")).toBe(false);
    expect(arrival?.conv).toBe(1);
    expect(dropped?.why).toBe("not-addressed");
    expect(dropped?.conv).toBe(1);
    expect(turnLine?.step).toBe(taken);
    expect(turnLine?.n).toBe(turn);
  });

  it("writes an arrival's job and a route's provider names", () => {
    const rec = recorder();
    rec.setJobs(["brief"]);
    rec.setProviders(["prov-a/model-a", "prov-b/model-b"]);
    rec.start({ ver: "1.0.0", pid: 1 });
    const take = createArrivalRecorder(rec);
    take({
      org: "cron",
      state: "dropped",
      why: "malformed",
      origin: { kind: "cron", job: "brief" },
    });
    rec.record("route", { ask: 0, used: "prov-b/model-b", why: "limit" });
    rec.stop(0);
    rec.close();
    const all = lines(rec);
    const arrival = all.find((line) => line.k === "in");
    const route = all.find((line) => line.k === "route");
    expect(arrival?.job).toBe("brief");
    expect(route?.used).toBe("prov-b/model-b");
    expect(route?.why).toBe("limit");
  });

  it("keeps marker words out of the new lines", () => {
    const rec = recorder();
    rec.setProviders(["prov-a/model-a"]);
    rec.start({ ver: "1.0.0", pid: 1 });
    const MARK = "MARKER WORD";
    rec.record("in", { org: MARK, state: MARK, why: MARK, conv: MARK, job: MARK });
    rec.record("route", { ask: MARK, used: MARK, why: MARK });
    rec.record("model", { prov: MARK, model: MARK, loc: MARK, use: MARK });
    rec.stop(0);
    rec.close();
    const text = lines(rec)
      .map((line) => JSON.stringify(line))
      .join("\n");
    expect(text).not.toContain(MARK);
    expect(text).toContain('"used":"unlisted"');
  });
});

describe("the model wrapper", () => {
  it("writes one model line per call and leaves unreported usage out", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const inner = (() =>
      Promise.resolve(
        fakeStream(Promise.resolve(message({ usage: undefined as never }))),
      )) as never;
    const wrapped = recordModelStream(inner, rec, () => "turn");
    await wrapped(
      { provider: "prov-a", id: "model-a", baseUrl: "http://127.0.0.1:1" } as never,
      {} as never,
    );
    await wrapped(
      { provider: "prov-a", id: "model-a", baseUrl: "http://127.0.0.1:1" } as never,
      {} as never,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.stop(0);
    rec.close();
    const all = lines(rec);
    expect(all.filter((line) => line.k === "model")).toHaveLength(2);
    const ends = all.filter((line) => line.k === "model.end");
    expect(ends).toHaveLength(2);
    for (const end of ends) {
      expect(Object.hasOwn(end, "in")).toBe(false);
      expect(Object.hasOwn(end, "out")).toBe(false);
      expect(end.loc).toBe("local");
      expect(end.use).toBe("turn");
      expect(end.capped).toBe(false);
    }
  });

  it("marks a cut answer as capped and keeps the reported counts", async () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 1 });
    const cut = message({
      stopReason: "length",
      usage: { input: 7, output: 3, cacheRead: 2, reasoning: 1, totalTokens: 10 } as never,
    });
    const inner = (() => Promise.resolve(fakeStream(Promise.resolve(cut)))) as never;
    const wrapped = recordModelStream(inner, rec, () => "summary");
    await wrapped(
      { provider: "prov-a", id: "model-a", baseUrl: "https://example.test" } as never,
      {} as never,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    rec.stop(0);
    rec.close();
    const end = lines(rec).find((line) => line.k === "model.end");
    expect(end?.capped).toBe(true);
    expect(end?.res).toBe("limit");
    expect(end?.in).toBe(7);
    expect(end?.out).toBe(3);
    expect(end?.cached).toBe(2);
    expect(end?.think).toBe(1);
    expect(end?.loc).toBe("remote");
    expect(end?.use).toBe("summary");
  });
});

describe("bob audit with arrivals, routes and models", () => {
  it("groups what was not taken and names a turn's provider, calls and tokens", () => {
    const rec = recorder();
    rec.setProviders(["prov-a/model-a", "prov-b/model-b"]);
    rec.start({ ver: "1.0.0", pid: 1 });
    const take = createArrivalRecorder(rec);
    take({ org: "discord", state: "dropped", why: "not-addressed" });
    take({ org: "discord", state: "dropped", why: "not-addressed" });
    take({ org: "cron", state: "refused", why: "malformed" });
    const turn = rec.record("turn", { org: "run" }) as number;
    rec.runInTurn(turn, () => {
      const n = rec.record("model", {
        prov: "prov-a",
        model: "model-a",
        loc: "remote",
        use: "turn",
      });
      rec.record(
        "model.end",
        {
          prov: "prov-a",
          model: "model-a",
          loc: "remote",
          use: "turn",
          in: 11,
          out: 4,
          ttft: 9,
          capped: false,
          ms: 20,
          res: "ok",
        },
        n !== undefined ? { step: n } : {},
      );
    });
    rec.record("route", { ask: 0, used: "prov-b/model-b", why: "limit" }, { turn });
    rec.record("turn.end", { org: "run", res: "ok" }, { turn });
    rec.stop(0);
    rec.close();
    const text = formatReport(auditTrail("agent-a", home)).join("\n");
    expect(text).toContain("3 arrival(s) not taken: discord not-addressed 2, cron malformed 1");
    expect(text).toContain("1 model calls (prov-a/model-a 1)");
    expect(text).toContain("11 new in, 4 out");
    expect(text).toContain("first token 9ms");
    expect(text).toContain("route prov-b/model-b (limit)");
    expect(text).toContain(
      "Still missing: requests, programs, memory, files; the lookups of a talk.",
    );
  });

  it("says an open model line was left when the process ended", () => {
    const rec = recorder();
    rec.start({ ver: "1.0.0", pid: 999999 });
    rec.record("model", { prov: "prov-a", model: "model-a", loc: "remote", use: "turn" });
    rec.close();
    const read = auditTrail("agent-a", home);
    const text = formatReport(read).join("\n");
    expect(text).toContain("1 model call(s) were still open when the process ended.");
    expect(read.findings.some((f) => f.message === "open model call (no model.end)")).toBe(true);
  });
});

// A session whose prompt ends with the given assistant message, observed the
// way the admission observes a real one.
function sessionFor(said: (text: string) => AssistantMessage): RunSession & { prompts: string[] } {
  const listeners: Array<(event: unknown) => void> = [];
  const prompts: string[] = [];
  let leaf = "leaf-1";
  return {
    prompts,
    subscribe(listener: (event: never) => void) {
      listeners.push(listener as (event: unknown) => void);
      return () => {};
    },
    async prompt(text: string) {
      prompts.push(text);
      const assistant = said(text);
      for (const listener of listeners) listener({ type: "agent_end", messages: [assistant] });
    },
    waitForIdle: async () => {},
    beginTurn() {},
    dispose() {},
    sessionTree: {
      leafId: () => leaf,
      branch: () => [
        { id: "leaf-1", parentId: null, type: "message", message: { role: "assistant" } },
      ],
      navigate: async () => {
        leaf = "leaf-1";
        return { cancelled: false };
      },
    },
  } as unknown as RunSession & { prompts: string[] };
}

function refusalMessage(provider: string, model: string): AssistantMessage {
  const m = message({ provider, model, stopReason: "error" });
  (m as unknown as Record<string, unknown>).bobProviderRefusal = {
    class: "limit",
    provider,
    model,
  };
  return m;
}

function providers(
  choose: ProviderService["choose"],
  sessions: RunSession[],
): ProviderService & { session(index: number): Promise<RunSession>; refused: number[] } {
  const refused: number[] = [];
  return {
    names: ["prov-a/model-a", "prov-b/model-b"],
    choose,
    earliestTry: () => undefined,
    turnRefused(index) {
      refused.push(index);
    },
    turnAnswered() {},
    probeEnded() {},
    async session(index) {
      return sessions[index] as RunSession;
    },
    refused,
  };
}

function admission(
  provider: ProviderService,
  targets: RunSession[],
  build?: (index: number) => Promise<{ session: RunSession; close: () => void }>,
) {
  const service = createTurnAdmission({
    trail: recorderFor(),
    providers: provider,
    ownSession:
      build ??
      (async (_origin: unknown, index: number) => ({
        session: targets[index] as RunSession,
        close: () => {},
      })),
  });
  service.start();
  return service;
}
function recorderFor(): TrailRecorder {
  const rec = new TrailRecorder({ agent: "agent-a", home });
  rec.setProviders(["prov-a/model-a", "prov-b/model-b"]);
  return rec;
}

describe("route lines from the provider loop", () => {
  it("records the change when the first provider refuses and the second answers", async () => {
    const first = sessionFor((text) =>
      text === "first" ? refusalMessage("prov-a", "model-a") : message(),
    );
    const second = sessionFor(() => message());
    const service = providers(
      (tried) => (tried === undefined ? { index: 0, probe: false } : { index: 1, probe: false }),
      [first, second],
    );
    const admissionService = admission(service, [first, second]);
    const turn = admissionService.admitTurn({ kind: "discord", channelId: "100" }, "first");
    // The bound session is the first provider's; the fallback comes from `providers`.
    await turn.catch(() => {});
    const all = readTrail("agent-a", home).flatMap((file) => file.lines as never[]);
    expect(all.filter((line) => line.k === "turn")).toHaveLength(1);
    const route = all.find((line) => line.k === "route");
    expect(route?.ask).toBe(0);
    expect(route?.used).toBe("prov-b/model-b");
    expect(route?.why).toBe("limit");
  });

  it("records used none when no provider takes the turn", async () => {
    const first = sessionFor(() => refusalMessage("prov-a", "model-a"));
    const second = sessionFor(() => refusalMessage("prov-b", "model-b"));
    const service = providers(
      (tried) =>
        tried === undefined
          ? { index: 0, probe: false }
          : tried.has(1)
            ? undefined
            : { index: 1, probe: false },
      [first, second],
    );
    const admissionService = admission(service, [first, second]);
    await admissionService
      .admitTurn({ kind: "discord", channelId: "100" }, "first")
      .catch(() => {});
    const all = readTrail("agent-a", home).flatMap((file) => file.lines as never[]);
    const routes = all.filter((line) => line.k === "route");
    expect(all.filter((line) => line.k === "turn")).toHaveLength(1);
    expect(routes.some((line) => line.used === "none")).toBe(true);
  });
});

describe("route lines when a provider has no session", () => {
  it("says no-session for provider 0 when its session cannot be built", async () => {
    const service = providers(
      (tried) => (tried === undefined ? { index: 0, probe: false } : undefined),
      [],
    );
    const admissionService = admission(service, [], async () => {
      throw new Error("no key for this provider");
    });
    await admissionService
      .admitTurn({ kind: "discord", channelId: "100" }, "first")
      .catch(() => {});
    const all = readTrail("agent-a", home).flatMap((file) => file.lines as never[]);
    const routes = all.filter((line) => line.k === "route");
    expect(routes).toHaveLength(1);
    expect(routes[0]?.ask).toBe(0);
    expect(routes[0]?.used).toBe("none");
    expect(routes[0]?.why).toBe("no-session");
    expect(all.filter((line) => line.k === "turn")).toHaveLength(1);
  });

  it("says no-session for a job too", async () => {
    const service = providers(
      (tried) => (tried === undefined ? { index: 0, probe: false } : undefined),
      [],
    );
    const admissionService = admission(service, [], async () => {
      throw new Error("no key for this provider");
    });
    await admissionService.admitTurn({ kind: "cron", job: "brief" }, "job").catch(() => {});
    const all = readTrail("agent-a", home).flatMap((file) => file.lines as never[]);
    const routes = all.filter((line) => line.k === "route");
    expect(routes).toHaveLength(1);
    expect(routes[0]?.why).toBe("no-session");
    expect(all.filter((line) => line.k === "turn")).toHaveLength(1);
  });

  it("says no-session for a session that keeps no session tree", async () => {
    const target = sessionFor(() => message());
    (target as unknown as Record<string, unknown>).sessionTree = undefined;
    const service = providers(
      (tried) => (tried === undefined ? { index: 0, probe: false } : undefined),
      [target],
    );
    const admissionService = admission(service, [target]);
    await admissionService
      .admitTurn({ kind: "discord", channelId: "100" }, "first")
      .catch(() => {});
    const routes = readTrail("agent-a", home)
      .flatMap((file) => file.lines as never[])
      .filter((line) => line.k === "route");
    expect(routes).toHaveLength(1);
    expect(routes[0]?.used).toBe("none");
    expect(routes[0]?.why).toBe("no-session");
  });

  it("marks a probe route before the probe runs, and still answers once", async () => {
    const first = sessionFor(() => message());
    let probed = false;
    (first as unknown as Record<string, unknown>).beginProbe = () => {
      probed = true;
      return () => {};
    };
    const service = providers(
      (tried) => (tried === undefined ? { index: 0, probe: true } : undefined),
      [first],
    );
    const admissionService = admission(service, [first]);
    await admissionService.admitTurn({ kind: "discord", channelId: "100" }, "first");
    expect(probed).toBe(true);
    const all = readTrail("agent-a", home).flatMap((file) => file.lines as never[]);
    const routes = all.filter((line) => line.k === "route");
    expect(routes).toHaveLength(1);
    expect(routes[0]?.used).toBe("prov-a/model-a");
    expect(routes[0]?.why).toBe("probe");
    expect(all.filter((line) => line.k === "turn")).toHaveLength(1);
  });
});

describe("the order of the route lines", () => {
  it("keeps one line per change, in the order the turn tried them", async () => {
    const first = sessionFor(() => refusalMessage("prov-a", "model-a"));
    const second = sessionFor(() => {
      const m = message({ provider: "prov-b", model: "model-b", stopReason: "error" });
      (m as unknown as Record<string, unknown>).bobProviderRefusal = {
        class: "payment",
        provider: "prov-b",
        model: "model-b",
      };
      return m;
    });
    const third = sessionFor(() => message({ provider: "prov-c", model: "model-c" }));
    const service = {
      names: ["prov-a/model-a", "prov-b/model-b", "prov-c/model-c"],
      choose: (tried?: ReadonlySet<number>) =>
        tried === undefined
          ? { index: 0, probe: false }
          : tried.has(1)
            ? { index: 2, probe: false }
            : { index: 1, probe: false },
      earliestTry: () => undefined,
      turnRefused: () => {},
      turnAnswered: () => {},
      probeEnded: () => {},
    } as unknown as ProviderService;
    const rec = new TrailRecorder({ agent: "agent-a", home });
    rec.setProviders(["prov-a/model-a", "prov-b/model-b", "prov-c/model-c"]);
    const admissionService = createTurnAdmission({
      trail: rec,
      providers: service,
      ownSession: async (_origin, index) => ({
        session: [first, second, third][index] as RunSession,
        close: () => {},
      }),
    });
    admissionService.start();
    await admissionService.admitTurn({ kind: "discord", channelId: "100" }, "first");
    const all = readTrail("agent-a", home).flatMap((file) => file.lines as never[]);
    expect(all.filter((line) => line.k === "turn")).toHaveLength(1);
    const routes = all.filter((line) => line.k === "route");
    expect(routes.map((line) => [line.ask, line.used, line.why])).toEqual([
      [0, "prov-b/model-b", "limit"],
      [1, "prov-c/model-c", "payment"],
    ]);
    expect(all.filter((line) => line.k === "turn.end")).toHaveLength(1);
  });
});
