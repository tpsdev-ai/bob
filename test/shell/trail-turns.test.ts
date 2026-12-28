// bob#625: which turns the trail has, and how each ended: a talk, an admitted turn, a
// one-shot run, the terminal sessions and the resident process.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runAlign } from "../../src/shell/align.js";
import { initAgent } from "../../src/shell/init.js";
import { runOnboard } from "../../src/shell/onboard.js";
import { startPersistent } from "../../src/shell/persistent.js";
import type { AnswerQuestion } from "../../src/shell/private-answers.js";
import { markProviderRefusal } from "../../src/shell/provider-refusal.js";
import {
  type RunSession,
  type RunSessionConfig,
  runAgent,
  runLaunch,
} from "../../src/shell/run.js";
import { converse } from "../../src/shell/talk.js";
import { auditTrail } from "../../src/shell/trail/audit.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";
import { createBoundAdmission } from "./bound-admission.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-trail-r2-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function linesOf(agent: string) {
  return auditTrail(agent, home).files.flatMap((file) => file.lines);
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
    let screen = "";
    output.on("data", (chunk) => {
      screen += chunk;
    });
    const done = converse("agent-a", answer, () => current, trail, { input, output });
    input.write("one\ntwo\nthree\nfour\nfive\nsix\n");
    expect(await done).toBe(1); // the talk ends with the grant
    for (const text of ["answered", "(empty answer)", "(model error)"])
      expect(screen).toContain(text);
    const lines = linesOf("agent-a");
    const ends = lines.filter((line) => line.k === "turn.end");
    const wanted = ["ok", "failed", "timeout", "ok", "failed", "failed"];
    expect(ends.map((line) => line.res)).toEqual(wanted);
    const turns = lines.filter((line) => line.k === "turn");
    const inside = lines.filter((line) => line.k === "tool.no");
    for (const group of [ends, inside])
      expect(group.map((line) => line.turn)).toEqual(turns.map((line) => line.n));
    expect(lines.map((line) => line.k)).toEqual([
      "start",
      ...wanted.flatMap(() => ["turn", "tool.no", "turn.end"]),
    ]);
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
    settle();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const lines = linesOf("agent-a");
    expect(lines.map((line) => line.k)).toEqual(["start", "turn", "turn.end", "stop"]);
    expect(lines[2].res).toBe("cut-off");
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

  it("writes how each kind of attempt ended", async () => {
    const trail = new TrailRecorder({ agent: "agent-a", home });
    const says = (message?: object | Error): RunSession => {
      const session = treeSession([], false);
      const listeners = new Set<(event: unknown) => void>();
      session.subscribe = (listener) => {
        listeners.add(listener as (event: unknown) => void);
        return () => listeners.delete(listener as (event: unknown) => void);
      };
      session.prompt = async () => {
        trail.record("tool.no", { name: "read", why: "other" }); // a line from inside the turn
        if (message instanceof Error) throw message;
        const messages = message === undefined ? [] : [{ role: "assistant", ...message }];
        for (const listener of listeners) listener({ type: "agent_end", messages });
      };
      return session;
    };
    const text = [{ type: "text", text: "ok" }];
    const overflow = { role: "assistant", stopReason: "error", content: text };
    markProviderRefusal(overflow, {
      class: "other",
      provider: "agent-a",
      model: "model-a",
      overflow: true,
    });
    const endings: Array<[RunSession, string]> = [
      [says({ content: text }), "ok"],
      [says({ content: text, stopReason: "aborted" }), "cut-off"],
      [says(overflow), "limit"],
      [says(), "failed"],
      [says({ content: text, stopReason: "error" }), "refused"],
      [says(new Error("no")), "failed"],
    ];
    const seen: unknown[] = [];
    for (const [session] of endings) {
      const admission = createBoundAdmission({ trail, log: () => {} });
      admission.bind(session);
      await admission.admitTurn({ kind: "discord", channelId: "1", guildId: "2" }, "go").then(
        () => {},
        () => {},
      );
      admission.close();
      await admission.drain();
      seen.push(linesOf("agent-a").at(-1)?.res);
    }
    expect(seen).toEqual(endings.map(([, res]) => res));
    expect(linesOf("agent-a").map(({ k, n, turn }) => [k, turn ?? n])).toEqual(
      endings.flatMap((_, i) => ["turn", "tool.no", "turn.end"].map((k) => [k, 3 * i + 1])),
    );
  }, 20_000);

  it("names a job, the owner and the two Discord shapes", async () => {
    const trail = new TrailRecorder({ agent: "agent-a", home, jobs: ["nightly"] });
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
    expect(turns.map(({ org, job, owner }) => ({ org, job, owner }))).toEqual([
      { org: "cron", job: "nightly", owner: undefined },
      { org: "discord", job: undefined, owner: true },
      { org: "discord-dm", job: undefined, owner: undefined },
      { org: "discord", job: undefined, owner: undefined },
    ]);
    // The job belongs to no conversation; the three channels are three of them.
    expect(turns.map((line) => line.conv)).toEqual([undefined, 1, 2, 3]);
  }, 20_000);

  it("leaves no turn or turn.end when preflight refuses, then records the next turn", async () => {
    const trail = new TrailRecorder({ agent: "agent-a", home });
    const session = treeSession([], false);
    const admission = createBoundAdmission({ trail, log: () => {} });
    admission.bind(session);
    try {
      await expect(
        admission.admitTurn({ kind: "discord", channelId: "1", guildId: "2" }, "muted", {
          beforeStart: () => "muted",
        }),
      ).rejects.toThrow("muted");
      expect(linesOf("agent-a").filter((line) => line.k !== "in.no")).toEqual([]);
      await admission.admitTurn({ kind: "discord", channelId: "1", guildId: "2" }, "go");
    } finally {
      admission.close();
      await admission.drain();
    }
    const lines = linesOf("agent-a");
    expect(lines.filter((line) => line.k === "turn")).toHaveLength(1);
    expect(lines.filter((line) => line.k === "turn.end")).toHaveLength(1);
  }, 20_000);

  it("numbers conversations across turns without putting channel ids in the file", async () => {
    const trail = new TrailRecorder({ agent: "agent-a", home });
    const session = treeSession([], false);
    const admission = createBoundAdmission({ trail, log: () => {} });
    admission.bind(session);
    const firstChannel = "900111222333444555";
    const secondChannel = "900222333444555666";
    const guildId = "900777888999000111";
    try {
      await admission.admitTurn({ kind: "discord", channelId: firstChannel, guildId }, "one");
      await admission.admitTurn({ kind: "discord", channelId: firstChannel, guildId }, "two");
      await admission.admitTurn({ kind: "discord", channelId: secondChannel, guildId }, "three");
    } finally {
      admission.close();
      await admission.drain();
    }
    const lines = linesOf("agent-a");
    const turns = lines.filter((line) => line.k === "turn");
    const ends = lines.filter((line) => line.k === "turn.end");
    expect(turns.map((line) => line.conv)).toEqual([1, 1, 2]);
    expect(ends.map((line) => line.conv)).toEqual([1, 1, 2]);
    const raw = readFileSync(auditTrail("agent-a", home).files[0].path, "utf8");
    expect(raw).not.toContain(firstChannel);
    expect(raw).not.toContain(secondChannel);
  }, 20_000);
});

describe("a one-shot run's trail", () => {
  it("is open before the session, which gets it", async () => {
    scaffold("agent-a");
    const sessionFactory = async (config: RunSessionConfig): Promise<RunSession> => {
      const [file] = auditTrail("agent-a").files;
      expect(file.lines.map((line) => line.k)).toEqual(["start"]);
      expect(config.trail?.path).toBe(file.path);
      throw new Error("no session");
    };
    const run = { name: "agent-a", agentsRoot: home, prompt: "go", sessionFactory };
    await expect(runAgent(run)).rejects.toThrow("no session");
  }, 30_000);
});

describe("the terminal sessions", () => {
  it("each open a trail before the session, and return the session's exit code", async () => {
    const seen: unknown[] = [];
    const session = async ({ config }: { config: RunSessionConfig }): Promise<number> => {
      const file = auditTrail("agent-a").files.find(({ path }) => path === config.trail?.path);
      seen.push(file?.lines.map((line) => line.k));
      return 3;
    };
    scaffold("agent-a");
    const agentDir = join(home, "agent-a");
    const setup = { name: "agent-a", agentDir, sessionRunner: session };
    const codes = [
      await runLaunch({ name: "agent-a", agentsRoot: home, interactive: session }),
      (await runOnboard({ ...setup, role: "ea", provider: "ollama", model: "m" })).exitCode,
      (await runAlign(setup)).exitCode,
    ];
    expect(codes).toEqual([3, 3, 3]);
    expect(seen).toEqual([["start"], ["start"], ["start"]]);
    expect(auditTrail("agent-a").files).toHaveLength(3);
  }, 30_000);
});

describe("a resident process's trail", () => {
  it("starts before the session and names the jobs of bob.yaml", async () => {
    scaffold("agent-a");
    const yaml = join(home, "agent-a", "bob.yaml");
    const job = '\ncron:\n  - name: nightly\n    schedule: "0 3 * * *"\n    prompt: "go"\n';
    writeFileSync(yaml, job, { flag: "a" });
    const seen: unknown[] = [];
    const handle = await startPersistent({
      name: "agent-a",
      agentsRoot: home,
      log: () => {},
      sessionFactory: async (config) => {
        const [file] = auditTrail("agent-a").files;
        seen.push([config.trail?.path === file.path, file.lines[0].k, file.lines[0].pid]);
        return treeSession([], false);
      },
    });
    try {
      await handle.admitTurn({ kind: "cron", job: "nightly" }, "go");
      await handle.admitTurn({ kind: "cron", job: "another" }, "go");
    } finally {
      await handle.shutdown();
    }
    // Every session of the process gets the one trail.
    expect(seen.length).toBeGreaterThan(0);
    for (const session of seen) expect(session).toEqual([true, "start", process.pid]);
    const read = auditTrail("agent-a");
    expect(read.files).toHaveLength(1);
    const stateDir = process.env.BOB_STATE_DIR as string;
    expect(read.files[0].path.startsWith(join(stateDir, "trail", "agent-a"))).toBe(true);
    expect(read.files[0].lines.map((l) => [l.k, l.job, l.res])).toEqual([
      ["start", undefined, undefined],
      ["turn", "nightly", undefined],
      ["turn.end", "nightly", "ok"],
      ["turn", "unlisted", undefined],
      ["turn.end", "unlisted", "ok"],
    ]);
  }, 30_000);

  it("has a line for each arrival that waits when its session cannot be opened", async () => {
    scaffold("agent-a");
    const boom = new Error("no such model");
    const turns: Promise<unknown>[] = [];
    const started = startPersistent({
      name: "agent-a",
      agentsRoot: home,
      log: () => {},
      sessionFactory: async (config) => {
        for (const channelId of ["1", "2", "3", "4"]) {
          const turn = config.turnAdmission?.admitTurn({ kind: "discord", channelId }, "hi");
          turns.push(Promise.resolve(turn).catch((err: Error) => err.message));
        }
        throw boom;
      },
    });
    const error = await started.then(
      () => undefined,
      (err: unknown) => err,
    );
    // Read at once: the process can end now.
    const [file] = auditTrail("agent-a").files;
    expect(error).toBe(boom);
    expect(file.lines.map(({ k, conv, why }) => [k, conv, why])).toEqual([
      ["start", undefined, undefined],
      ...[1, 2, 3, 4].map((conv) => ["in.no", conv, "stopping"]),
    ]);
    expect(await Promise.all(turns)).toEqual(Array(4).fill("bob: turn admission is closed"));
  }, 30_000);
});
