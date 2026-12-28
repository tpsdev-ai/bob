// bob#625 round 2: the talk's answers, the admission's trail, the persistent
// process, the setup session, `bob audit`'s filters and the reader's findings.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { initAgent } from "../../src/shell/init.js";
import { startPersistent } from "../../src/shell/persistent.js";
import type { AnswerQuestion } from "../../src/shell/private-answers.js";
import { markProviderRefusal } from "../../src/shell/provider-refusal.js";
import type { RunSession } from "../../src/shell/run.js";
import { resolveRunConfig, trailParentValue } from "../../src/shell/run.js";
import { runInteractiveSession, SETUP_TOOL_POLICY } from "../../src/shell/session.js";
import { converse } from "../../src/shell/talk.js";
import { auditTrail, formatReport, readTrail, runAudit } from "../../src/shell/trail/audit.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";
import { createBoundAdmission } from "./bound-admission.js";

let home: string;
const restores: Array<() => void> = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-trail-r2-"));
});

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  rmSync(home, { recursive: true, force: true });
});

function rec(agent: string, clock: { t: number }, write?: (fd: number, d: Buffer) => number) {
  return new TrailRecorder({
    agent,
    home,
    now: () => new Date(clock.t),
    mono: () => clock.t,
    ...(write !== undefined ? { write } : {}),
  });
}

function linesOf(agent: string) {
  return readTrail(agent, home).flatMap((f) => f.lines);
}

function monthFiles(agent: string, month: string): string[] {
  return readdirSync(join(home, ".bob", "trail", agent, month));
}

/** A fake session with a session tree, answering or refusing with a `limit`. */
function treeSession(entries: TreeEntry[], refused: boolean): RunSession {
  const error = { role: "assistant", stopReason: "error", content: [] };
  markProviderRefusal(error, { class: "limit", provider: "agent-a", model: "model-a" });
  const listeners = new Set<(event: unknown) => void>();
  let leaf = entries.at(-1)?.id ?? null;
  let branch = [...entries];
  return {
    subscribe(listener: (event: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt() {
      if (refused) {
        branch = [
          ...branch,
          { id: "u-refused", type: "message", parentId: leaf, message: { role: "user" } },
          { id: "e-refused", type: "message", parentId: "u-refused" },
        ];
        leaf = "e-refused";
        for (const listener of listeners) listener({ type: "agent_end", messages: [error] });
        return;
      }
      leaf = "answer";
      for (const listener of listeners)
        listener({
          type: "agent_end",
          messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }],
        });
    },
    sessionTree: {
      leafId: () => leaf,
      branch: () => branch,
      async navigate(targetId: string) {
        const entry = branch.find((candidate) => candidate.id === targetId);
        const toParent = entry?.type === "custom_message" || entry?.message?.role === "user";
        const at = branch.findIndex((candidate) => candidate.id === targetId);
        if (toParent) {
          leaf = branch[at]?.parentId ?? null;
          branch = branch.slice(0, at);
        } else {
          leaf = targetId;
          branch = branch.slice(0, at + 1);
        }
        return { cancelled: false };
      },
    },
    dispose() {},
  } as RunSession;
}

interface TreeEntry {
  id: string;
  type: string;
  parentId?: string | null;
  message?: { role?: string };
}

function fakeProviders(sessions: RunSession[]) {
  return {
    choose: (tried?: ReadonlySet<number>) =>
      tried?.has(1) ? undefined : { index: tried === undefined ? 0 : 1, probe: false },
    earliestTry: () => undefined,
    turnRefused: () => {},
    probeEnded: () => {},
    turnAnswered: () => {},
    session: async (index: number) => sessions[index] as RunSession,
    names: ["agent-a/model-a", "agent-b/model-b"],
  };
}

/** A minimal agent on disk for the persistent and setup paths. */
function scaffold(name: string): void {
  initAgent({
    name,
    role: "ea",
    provider: "ollama",
    model: "m",
    contextWindow: 262_144,
    baseUrl: "http://127.0.0.1:11434/v1",
    agentsRoot: home,
    flairKeysDir: join(home, ".flair", "keys"),
    skipFlair: true,
  });
}

function fakeSession(): RunSession {
  return {
    subscribe() {
      return () => {};
    },
    async prompt() {},
    dispose() {},
  } as RunSession;
}

describe("a talk records how each question ended", () => {
  it("writes ok for an answer, timeout for the time limit, and failed for the rest", async () => {
    const trail = new TrailRecorder({ agent: "agent-a", home });
    trail.start({ ver: "1.0.0", pid: process.pid });
    let current = true;
    const answer: AnswerQuestion = async (_admission, text, show) => {
      current = text !== "six"; // the grant is lost before the answer is shown
      trail.record("tool.no", { name: "read", why: "other" }); // a line from inside the question
      const reason = text === "two" ? "model error" : text === "three" ? "time limit" : undefined;
      show(text === "five" ? " " : reason === undefined ? "answered" : "no answer");
      return reason;
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const done = converse("agent-a", answer, () => current, trail, { input, output });
    input.write("one\ntwo\nthree\nfour\nfive\nsix\n");
    expect(await done).toBe(1); // the talk ends with the grant
    const ends = linesOf("agent-a").filter((line) => line.k === "turn.end");
    const wanted = ["ok", "failed", "timeout", "ok", "failed", "failed"];
    expect(ends.map((line) => line.res)).toEqual(wanted);
    const turns = linesOf("agent-a").filter((line) => line.k === "turn");
    const inside = linesOf("agent-a").filter((line) => line.k === "tool.no");
    for (const lines of [ends, inside])
      expect(lines.map((line) => line.turn)).toEqual(turns.map((line) => line.n));
  }, 20_000);

  it("writes cut-off before the stop when the talk ends during a question, and nothing after it", async () => {
    const trail = new TrailRecorder({ agent: "agent-a", home });
    trail.start({ ver: "1.0.0", pid: process.pid });
    let settle = (): void => {};
    const asked = Promise.withResolvers<void>();
    const answer: AnswerQuestion = (_admission, _text, show) => {
      asked.resolve();
      return new Promise((resolve) => {
        settle = () => {
          show("answered");
          resolve(undefined);
        };
      });
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const done = converse("agent-a", answer, () => true, trail, { input, output });
    input.write("one\n");
    await asked.promise;
    input.write("exit\n");
    expect(await done).toBe(0);
    trail.stop(0);
    trail.close();
    settle();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const lines = linesOf("agent-a");
    expect(lines.map((line) => line.k)).toEqual(["start", "in", "turn", "turn.end", "stop"]);
    expect(lines[3].res).toBe("cut-off");
  }, 20_000);
});

describe("an admitted turn's trail", () => {
  it("keeps ONE turn when the first provider refuses and the second answers", async () => {
    const trail = new TrailRecorder({ agent: "agent-a", home });
    const sessions = [treeSession([], true), treeSession([], false)];
    const admission = createBoundAdmission({
      providers: fakeProviders(sessions),
      trail,
      log: () => {},
    });
    admission.bind(sessions[0] as RunSession);
    try {
      await admission.admitTurn({ kind: "discord", channelId: "1", guildId: "2" }, "go");
    } finally {
      admission.close();
      await admission.drain();
    }
    const turns = linesOf("agent-a").filter((line) => line.k === "turn");
    const ends = linesOf("agent-a").filter((line) => line.k === "turn.end");
    expect(turns).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0].res).toBe("ok");
  }, 20_000);

  it("ends limit when every provider refuses with a limit", async () => {
    const trail = new TrailRecorder({ agent: "agent-a", home });
    const session = treeSession([], true);
    const providers = {
      ...fakeProviders([session]),
      choose: () => ({ index: 0, probe: false }),
      names: ["agent-a/model-a"],
    };
    const admission = createBoundAdmission({ providers, trail, log: () => {} });
    admission.bind(session);
    try {
      await expect(
        admission.admitTurn({ kind: "discord", channelId: "1", guildId: "2" }, "go"),
      ).rejects.toThrow();
    } finally {
      admission.close();
      await admission.drain();
    }
    const ends = linesOf("agent-a").filter((line) => line.k === "turn.end");
    expect(ends).toHaveLength(1);
    expect(ends[0].res).toBe("limit");
  }, 20_000);

  it("names a job, the owner and the two Discord shapes", async () => {
    const trail = new TrailRecorder({ agent: "agent-a", home });
    trail.setJobs(["nightly"]);
    const session = treeSession([], false);
    const admission = createBoundAdmission({ trail, log: () => {} });
    admission.bind(session);
    try {
      await admission.admitTurn({ kind: "cron", job: "nightly" }, "job");
      await admission.admitTurn(
        { kind: "discord", channelId: "1", guildId: "2", owner: true },
        "owner",
      );
      await admission.admitTurn({ kind: "discord", channelId: "3" }, "dm");
      await admission.admitTurn({ kind: "discord", channelId: "4", guildId: "5" }, "server");
    } finally {
      admission.close();
      await admission.drain();
    }
    const turns = linesOf("agent-a").filter((line) => line.k === "turn");
    expect(turns.map((line) => line.org)).toEqual(["cron", "discord", "discord-dm", "discord"]);
    expect(turns[0].job).toBe("nightly");
    expect(turns[1].owner).toBe(true);
  }, 20_000);
});

describe("the persistent process's trail", () => {
  it("writes start and stop 0, and puts the parent back", async () => {
    scaffold("pulse");
    const trail = new TrailRecorder({ agent: "pulse", home });
    const previous = process.env.BOB_TRAIL_PARENT;
    restores.push(() => {
      if (previous === undefined) delete process.env.BOB_TRAIL_PARENT;
      else process.env.BOB_TRAIL_PARENT = previous;
    });
    process.env.BOB_TRAIL_PARENT = "before";
    let seen: string | undefined;
    const handle = await startPersistent({
      name: "pulse",
      agentsRoot: home,
      trail,
      log: () => {},
      sessionFactory: async () => {
        seen = process.env.BOB_TRAIL_PARENT;
        return fakeSession();
      },
    });
    expect(seen).toBe(`${trail.boot}:1`);
    expect(process.env.BOB_TRAIL_PARENT).toBe(`${trail.boot}:1`);
    await handle.shutdown();
    expect(process.env.BOB_TRAIL_PARENT).toBe("before");
    const lines = linesOf("pulse");
    expect(lines.map((line) => line.k)).toEqual(["start", "stop"]);
    expect(lines[1].rc).toBe(0);
  }, 30_000);

  it("writes stop 1, closes the file and puts the parent back when start-up throws", async () => {
    scaffold("pulse");
    const trail = new TrailRecorder({ agent: "pulse", home });
    const previous = process.env.BOB_TRAIL_PARENT;
    restores.push(() => {
      if (previous === undefined) delete process.env.BOB_TRAIL_PARENT;
      else process.env.BOB_TRAIL_PARENT = previous;
    });
    process.env.BOB_TRAIL_PARENT = "before";
    await expect(
      startPersistent({
        name: "pulse",
        agentsRoot: home,
        trail,
        log: () => {},
        sessionFactory: async () => {
          throw new Error("no session");
        },
      }),
    ).rejects.toThrow("no session");
    const lines = linesOf("pulse");
    expect(lines.map((line) => line.k)).toEqual(["start", "stop"]);
    expect(lines[1].rc).toBe(1);
    expect((trail as unknown as { fd?: number }).fd).toBeUndefined();
    expect(process.env.BOB_TRAIL_PARENT).toBe("before");
  }, 30_000);
});

describe("the parent a bob names", () => {
  it("accepts an existing boot and refuses a missing one, a wrong form and 13 digits", () => {
    const boot = "0123456789abcdef";
    mkdirSync(join(home, ".bob", "trail", "agent-a", "2026-12"), { recursive: true });
    writeFileSync(join(home, ".bob", "trail", "agent-a", "2026-12", `${boot}.jsonl`), "");
    const previous = process.env.BOB_TRAIL_PARENT;
    restores.push(() => {
      if (previous === undefined) delete process.env.BOB_TRAIL_PARENT;
      else process.env.BOB_TRAIL_PARENT = previous;
    });
    try {
      process.env.BOB_TRAIL_PARENT = `${boot}:1`;
      expect(trailParentValue(home)).toBe(`${boot}:1`);
      process.env.BOB_TRAIL_PARENT = `ffffffffffffffff:1`;
      expect(trailParentValue(home)).toBe("unknown");
      process.env.BOB_TRAIL_PARENT = "not-a-parent";
      expect(trailParentValue(home)).toBe("unknown");
      process.env.BOB_TRAIL_PARENT = `${boot}:${"1".repeat(13)}`;
      expect(trailParentValue(home)).toBe("unknown");
      delete process.env.BOB_TRAIL_PARENT;
      expect(trailParentValue(home)).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.BOB_TRAIL_PARENT;
      else process.env.BOB_TRAIL_PARENT = previous;
    }
  });
});

describe("a setup session", () => {
  it("writes one turn when it is opened with a prompt and none without", async () => {
    for (const [agent, prompt] of [
      ["agent-a", "hire me"],
      ["agent-b", undefined],
    ] as const) {
      scaffold(agent);
      const resolved = resolveRunConfig({ name: agent, agentsRoot: home });
      const trail = new TrailRecorder({ agent, home });
      await runInteractiveSession({
        config: {
          ...resolved.config,
          trail,
          setupSoulPath: join(home, agent, "soul.md"),
        },
        policy: SETUP_TOOL_POLICY,
        ...(prompt !== undefined ? { initialMessage: prompt } : {}),
        modeFactory: (runtime) => ({
          run: async () => {
            await runtime.dispose();
          },
        }),
      });
      const kinds = linesOf(agent).map((line) => line.k);
      expect(kinds.filter((kind) => kind === "turn")).toHaveLength(prompt === undefined ? 0 : 1);
      expect(kinds.filter((kind) => kind === "turn.end")).toHaveLength(
        prompt === undefined ? 0 : 1,
      );
    }
  }, 30_000);
});

/** Three turns, one an hour apart, each with one read tool. */
function threeTurns(agent: string): { t2: number } {
  const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
  const r = rec(agent, clock);
  r.setRegisteredTools(["read"]);
  r.start({ ver: "1.0.0", pid: 999999 });
  const write = (): void => {
    const turn = r.record("turn", { org: "run" }) as number;
    const step = r.record("tool", { name: "read" }, { turn });
    r.record("tool.end", { name: "read", res: "ok" }, { turn, step });
    r.record("turn.end", { org: "run", res: "ok" }, { turn });
  };
  write();
  clock.t = Date.UTC(2026, 11, 27, 10, 0, 0);
  const t2 = r.record("turn", { org: "run" }) as number;
  const step = r.record("tool", { name: "read" }, { turn: t2 });
  r.record("tool.end", { name: "read", res: "ok" }, { turn: t2, step });
  r.record("turn.end", { org: "run", res: "ok" }, { turn: t2 });
  clock.t = Date.UTC(2026, 11, 27, 11, 0, 0);
  write();
  r.stop(0);
  r.close();
  return { t2 };
}

describe("bob audit's filters", () => {
  it("shows exactly the selected turns with their tools", () => {
    const { t2 } = threeTurns("agent-a");
    const read = auditTrail("agent-a", home);
    const one = formatReport(read, { turn: t2 }).join("\n");
    const shown = one.split("\n").filter((line) => line.includes(" run "));
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("1 tools (read 1)");
    expect(one).not.toContain("start pid");
    expect(one).not.toContain("stop rc");

    const from = formatReport(read, { from: "2026-12-27T09:30:00Z" }).join("\n");
    expect(from.split("\n").filter((line) => line.includes(" run "))).toHaveLength(2);
    const to = formatReport(read, { to: "2026-12-27T10:30:00Z" }).join("\n");
    expect(to.split("\n").filter((line) => line.includes(" run "))).toHaveLength(2);
  });

  it("--json prints the lines and never the field raw", () => {
    threeTurns("agent-a");
    const out: string[] = [];
    expect(runAudit({ agent: "agent-a", home, json: true, write: (t) => out.push(t) })).toBe(0);
    const parsed = JSON.parse(out.join("")) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(14);
    for (const line of parsed) expect(Object.hasOwn(line, "raw")).toBe(false);
  });

  it("is a usage error for a missing value and a bad turn, and refuses a path as a name", () => {
    const cli = join(import.meta.dir, "../../src/cli.ts");
    for (const args of [["--turn"], ["--from"], ["--to"], ["--turn", "0"], ["--turn", "abc"]]) {
      const run = spawnSync(process.execPath, [cli, "audit", "agent-a", ...args], {
        env: { ...process.env, HOME: home },
        encoding: "utf8",
        timeout: 20_000,
      });
      expect(run.status).toBe(2);
    }
    const out: string[] = [];
    expect(runAudit({ agent: "../etc", home, write: (t) => out.push(t) })).toBe(2);
    expect(out.join("\n")).toContain("not a valid agent name");
    expect(() => new TrailRecorder({ agent: "../etc", home })).toThrow(/not a valid agent name/);
  }, 40_000);
});

describe("a short write", () => {
  it("is one hole and nothing else", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    let first = true;
    const r = rec("agent-a", clock, (fd, data) => {
      if (first && data.includes('"k":"turn"')) {
        first = false;
        const part = data.subarray(0, 20);
        writeFileSync(fd, part);
        return part.length;
      }
      writeFileSync(fd, data);
      return data.length;
    });
    r.start({ ver: "1.0.0", pid: 999998 });
    expect(r.record("turn", { org: "run" })).toBeUndefined();
    expect(r.record("turn.end", { org: "run", res: "ok" })).toBe(4);
    r.close();
    const findings = auditTrail("agent-a", home).findings;
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("hole: steps");
  });

  it("treats bytes without a line end after stop as a finding and exit 1", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-a", clock);
    r.start({ ver: "1.0.0", pid: 999997 });
    r.stop(0);
    r.close();
    const path = readTrail("agent-a", home)[0].path;
    writeFileSync(path, `${readFileSync(path, "utf8")}{"v":1,`);
    const out: string[] = [];
    expect(runAudit({ agent: "agent-a", home, check: true, write: (t) => out.push(t) })).toBe(1);
    expect(out.some((line) => line.includes("bytes after stop without a line end"))).toBe(true);
  });

  it("stays a remark and exit 0 before a stop from a process that is gone", () => {
    const clock = { t: Date.UTC(2026, 11, 27, 9, 0, 0) };
    const r = rec("agent-b", clock);
    r.start({ ver: "1.0.0", pid: 999996 });
    r.close();
    const path = readTrail("agent-b", home)[0].path;
    writeFileSync(path, `${readFileSync(path, "utf8")}{"v":1,`);
    const out: string[] = [];
    expect(runAudit({ agent: "agent-b", home, check: true, write: (t) => out.push(t) })).toBe(0);
    expect(out.some((line) => line.includes("half a line at the end"))).toBe(true);
  });

  it("reports a folder that cannot be read and exits 1", () => {
    mkdirSync(join(home, ".bob", "trail"), { recursive: true });
    writeFileSync(join(home, ".bob", "trail", "agent-c"), "not a folder");
    const out: string[] = [];
    expect(runAudit({ agent: "agent-c", home, check: true, write: (t) => out.push(t) })).toBe(1);
    expect(out.some((line) => line.includes("folder cannot be read"))).toBe(true);
  });
});

describe("the numbers between a boot's month files", () => {
  /** January n1,n2; February n3; March n4. */
  function threeMonths(agent: string): void {
    const clock = { t: Date.UTC(2026, 0, 31, 23, 0, 0) };
    const r = rec(agent, clock);
    r.start({ ver: "1.0.0", pid: 999995 });
    r.record("turn", { org: "run" });
    clock.t = Date.UTC(2026, 1, 1, 0, 1, 0);
    r.record("turn.end", { org: "run", res: "ok" });
    clock.t = Date.UTC(2026, 2, 1, 0, 1, 0);
    r.stop(0);
    r.close();
  }

  it("is a finding when the middle file is deleted", () => {
    threeMonths("agent-a");
    expect(monthFiles("agent-a", "2026-02")).toHaveLength(1);
    rmSync(join(home, ".bob", "trail", "agent-a", "2026-02"), { recursive: true });
    const out: string[] = [];
    expect(runAudit({ agent: "agent-a", home, check: true, write: (t) => out.push(t) })).toBe(1);
    expect(out.some((line) => line.includes("numbers do not continue between files"))).toBe(true);
  });

  it("is not a finding when the oldest file is deleted", () => {
    threeMonths("agent-b");
    rmSync(join(home, ".bob", "trail", "agent-b", "2026-01"), { recursive: true });
    expect(runAudit({ agent: "agent-b", home, check: true, write: () => {} })).toBe(0);
  });

  it("continues across a month with no folder at all", () => {
    const clock = { t: Date.UTC(2026, 0, 31, 23, 0, 0) };
    const r = rec("agent-c", clock);
    r.start({ ver: "1.0.0", pid: 999994 });
    r.record("turn", { org: "run" });
    clock.t = Date.UTC(2026, 2, 1, 0, 1, 0);
    r.record("turn.end", { org: "run", res: "ok" });
    r.stop(0);
    r.close();
    expect(readdirSync(join(home, ".bob", "trail", "agent-c")).sort()).toEqual([
      "2026-01",
      "2026-03",
    ]);
    expect(runAudit({ agent: "agent-c", home, check: true, write: () => {} })).toBe(0);
  });
});
