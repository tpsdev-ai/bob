// bob#234 — the notes about what scheduled jobs posted, and a job's turn in the real
// admission, with fake sessions. test/shell/job-conversations-234.test.ts runs both in
// the persistent runtime.
import { describe, expect, it } from "bun:test";
import { createJobPosts } from "../../src/shell/job-posts.js";
import type { RunSession } from "../../src/shell/run.js";
import { ToolLoopError } from "../../src/shell/tool-loop.js";
import { createTurnAdmission } from "../../src/shell/turn-admission.js";
import type { TurnOrigin } from "../../src/shell/turn-origin.js";
import { jobsOn } from "./job-session.js";

const CHANNEL: TurnOrigin = { kind: "discord", channelId: "111" };
const JOB: TurnOrigin = { kind: "cron", job: "job-a" };
const VOICE: TurnOrigin = {
  kind: "voice",
  speakerVerified: false,
  utteranceId: "u1",
  correlationId: "c1",
};
const at = new Date("2030-01-02T03:04:05.000Z");

function taking(...addNote: Array<(text: string) => void>): RunSession & { notes: string[] } {
  const notes: string[] = [];
  return {
    notes,
    subscribe: () => () => {},
    prompt: async () => {},
    dispose() {},
    addNote: async (text) => {
      addNote[0]?.(text);
      notes.push(text);
    },
  };
}

describe("the notes about a job's posts (#234)", () => {
  it("give each session each post once, as one line", async () => {
    const posts = createJobPosts(() => {});
    const [first, second] = [taking(), taking()];
    await posts.tell(first);
    posts.add({ job: "job-a", at, channelId: "111", text: 'a "b"\nc\u2028d' });
    await posts.tell(first);
    await posts.tell(first);
    posts.add({ job: "job-b", at, channelId: "222", text: "later" });
    await posts.tell(first);
    await posts.tell(second);
    const notes = [
      '[bob] Posted by your scheduled job job-a in Discord channel 111 at 2030-01-02T03:04:05.000Z. The text as sent, quoted: "a \\"b\\"\\nc\\u2028d"',
      '[bob] Posted by your scheduled job job-b in Discord channel 222 at 2030-01-02T03:04:05.000Z. The text as sent, quoted: "later"',
    ];
    expect(first.notes).toEqual(notes);
    expect(second.notes).toEqual(notes);
  });

  it("are the ten latest ones, with the number of those left out, and each text has a limit", async () => {
    const posts = createJobPosts(() => {});
    const [early, late] = [taking(), taking()];
    const add = (text: string) => posts.add({ job: "job-a", at, channelId: "111", text });
    const quoted = ({ notes }: { notes: string[] }) =>
      notes.map((note) => note.split("quoted: ").at(-1));
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
      add(`post-${n}`);
      if (n === 1) await posts.tell(early);
    }
    await posts.tell(late);
    const ten = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `"post-${n}"`);
    const left = (n: number) => `[bob] Earlier posts by scheduled jobs, not quoted here: ${n}.`;
    expect(quoted(late)).toEqual([left(2), ...ten]);
    await posts.tell(early);
    expect(quoted(early)).toEqual(['"post-1"', left(1), ...ten]);
    add("x".repeat(2_000));
    add("y".repeat(2_001));
    await posts.tell(late);
    expect(quoted(late).slice(11)).toEqual([`"${"x".repeat(2_000)}"`, `"${"y".repeat(2_000)}…"`]);
  });

  it.each([
    ["the count of the older ones", "not quoted here"],
    ["the first post", '"post-2"'],
    ["a later post", '"post-5"'],
  ])(
    "are each offered once, when %s cannot be added too; the log does not repeat the text",
    async (_which, fails) => {
      const logs: string[] = [];
      const posts = createJobPosts((line) => logs.push(line));
      const offered: string[] = [];
      const session = taking((note) => {
        offered.push(note);
        if (note.includes(fails)) throw new Error(`${note}\nsecond line`);
      });
      for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
        posts.add({ job: "job-a", at, channelId: "111", text: `post-${n}` });
      await posts.tell(session);
      await posts.tell(session);
      expect(offered).toHaveLength(11);
      expect(new Set(offered).size).toBe(11);
      expect(session.notes).toHaveLength(10);
      expect(logs).toEqual([
        "[bob] could not add every note about a scheduled job's posts to the conversation",
      ]);
    },
  );

  it("are one log line for a session that takes none", async () => {
    const logs: string[] = [];
    const posts = createJobPosts((line) => logs.push(line));
    const { addNote: _none, ...without } = taking();
    posts.add({ job: "job-a", at, channelId: "111", text: "the text" });
    await posts.tell(without);
    await posts.tell(without);
    expect(logs).toHaveLength(1);
  });
});

describe("a job's turn in the admission (#234)", () => {
  it("is refused when the runtime gives it no session; the shared one gets no prompt", async () => {
    const admission = createTurnAdmission({ log: () => {} });
    const prompts: string[] = [];
    admission.bind({ ...taking(), prompt: async (text) => void prompts.push(text) });
    await expect(admission.admitTurn(JOB, "job")).rejects.toThrow("needs a session of its own");
    await admission.admitTurn(CHANNEL, "question");
    expect(prompts).toEqual(["question"]);
  });

  it("does not start a turn for the shared conversation's compaction observer, nor wait for that session", async () => {
    let started = 0;
    const admission = createTurnAdmission({
      log: () => {},
      onTurnStart: () => {
        started += 1;
      },
      jobSession: jobsOn(taking),
    });
    let idle = 0;
    admission.bind({
      ...taking(),
      waitForIdle: async () => {
        idle += 1;
      },
    });
    await admission.admitTurn(JOB, "job");
    expect([started, idle]).toEqual([0, 0]);
    await admission.admitTurn(CHANNEL, "question");
    expect([started, idle]).toEqual([1, 1]);
  });

  it("keeps only posts made in a job's turn", async () => {
    const shared = taking();
    const admission = createTurnAdmission({
      log: () => {},
      jobSession: async () => ({
        session: {
          ...taking(),
          prompt: async () => admission.jobPosted({ channelId: "111", text: "by the job" }),
        },
        close: () => {},
      }),
    });
    admission.bind({
      ...shared,
      prompt: async () => admission.jobPosted({ channelId: "111", text: "by the turn" }),
    });
    admission.jobPosted({ channelId: "111", text: "outside" });
    await admission.admitTurn(CHANNEL, "one");
    await admission.admitTurn(JOB, "job");
    expect(shared.notes).toEqual([]);
    await admission.admitTurn(CHANNEL, "two");
    await admission.admitTurn(CHANNEL, "three");
    expect(shared.notes).toHaveLength(1);
    expect(shared.notes[0]).toContain('"by the job"');
  });

  it("adds no note to a voice session", async () => {
    const [shared, voice] = [taking(), taking()];
    const admission = createTurnAdmission({
      log: () => {},
      voiceSession: async () => voice,
      jobSession: async () => ({
        session: {
          ...taking(),
          prompt: async () => admission.jobPosted({ channelId: "111", text: "by the job" }),
        },
        close: () => {},
      }),
    });
    admission.bind(shared);
    await admission.admitTurn(JOB, "job");
    await admission.admitTurn(VOICE, "spoken");
    await admission.admitTurn(CHANNEL, "question");
    expect([voice.notes.length, shared.notes.length]).toEqual([0, 1]);
  });

  it("whose stopped prompt goes on after the grace time holds neither its error nor the queue, and keeps its origin and its session until that prompt ends", async () => {
    const ends = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let runs = 0;
    const seen: unknown[] = [];
    let closed = 0;
    const shared = taking();
    const admission = createTurnAdmission({
      log: () => {},
      toolLoopLimit: 2,
      loopAbortGraceMs: 10,
      jobSession: async () => {
        const end = ends[runs++]?.promise;
        let listener = (_event: unknown) => {};
        const session = {
          ...taking(),
          subscribe: (to: typeof listener) => {
            listener = to;
            return () => {};
          },
          prompt: async () => {
            for (const toolCallId of ["1", "2"])
              listener({ type: "tool_execution_start", toolCallId, toolName: "read", args: {} });
            await end;
            seen.push(admission.readAdmittedOrigin(), admission.activeAdmission() !== undefined);
            admission.jobPosted({ channelId: "111", text: "late" });
          },
        } as RunSession;
        return {
          session,
          close: () => {
            closed += 1;
          },
        };
      },
    });
    const prompts: string[] = [];
    admission.bind({ ...shared, prompt: async (text) => void prompts.push(text) });
    for (const text of ["job", "another"]) {
      const late = new Promise((resolve) => setTimeout(resolve, 2_000));
      const ended = Promise.race([admission.admitTurn(JOB, text), late]);
      await expect(ended).rejects.toBeInstanceOf(ToolLoopError);
    }
    await admission.admitTurn(CHANNEL, "one");
    expect([prompts, closed]).toEqual([["one"], 0]);
    let drained = false;
    const drain = admission.drain().then(() => {
      drained = true;
    });
    ends[1]?.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect([seen, closed, drained]).toEqual([[JOB, true], 1, false]);
    ends[0]?.resolve();
    await drain;
    expect([seen, closed]).toEqual([[JOB, true, JOB, true], 2]);
    await admission.admitTurn(CHANNEL, "two");
    expect(shared.notes).toHaveLength(2);
  }, 10_000);
});
