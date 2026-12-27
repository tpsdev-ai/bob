// bob#234 — the notes about what scheduled jobs posted, and a job's turn in the real
// admission, with fake sessions. test/shell/job-conversations-234.test.ts runs both in
// the persistent runtime.
import { describe, expect, it } from "bun:test";
import { createJobPosts } from "../../src/shell/job-posts.js";
import type { RunSession } from "../../src/shell/run.js";
import { ToolLoopError } from "../../src/shell/tool-loop.js";
import { createTurnAdmission as createAdmission } from "../../src/shell/turn-admission.js";
import type { TurnOrigin } from "../../src/shell/turn-origin.js";
import { createBoundAdmission as createTurnAdmission } from "./bound-admission.js";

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
  it("give each session each post to its channel once, as one line", async () => {
    const posts = createJobPosts(() => {});
    const [first, second, other] = [taking(), taking(), taking()];
    await posts.tell(first, "111");
    posts.add({ job: "job-a", at, channelId: "111", text: 'a "b"\nc\u2028d' });
    posts.add({ job: "job-a", at, channelId: "222", text: "elsewhere" });
    await posts.tell(first, "111");
    await posts.tell(first, "111");
    posts.add({ job: "job-b", at, channelId: "111", text: "later" });
    await posts.tell(first, "111");
    await posts.tell(second, "111");
    await posts.tell(other, "333");
    expect(other.notes).toEqual([]);
    await posts.tell(other, "222");
    expect(other.notes).toHaveLength(1);
    expect(other.notes[0]).toContain(
      'in Discord channel 222 at 2030-01-02T03:04:05.000Z. The text as sent, quoted: "elsewhere"',
    );
    const notes = [
      '[bob] Posted by your scheduled job job-a in Discord channel 111 at 2030-01-02T03:04:05.000Z. The text as sent, quoted: "a \\"b\\"\\nc\\u2028d"',
      '[bob] Posted by your scheduled job job-b in Discord channel 111 at 2030-01-02T03:04:05.000Z. The text as sent, quoted: "later"',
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
      // Another channel's posts neither take a place nor count.
      posts.add({ job: "job-a", at, channelId: "222", text: "elsewhere" });
      if (n === 1) await posts.tell(early, "111");
    }
    await posts.tell(late, "111");
    const ten = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `"post-${n}"`);
    const left = (n: number) => `[bob] Earlier posts by scheduled jobs, not quoted here: ${n}.`;
    expect(quoted(late)).toEqual([left(2), ...ten]);
    await posts.tell(early, "111");
    expect(quoted(early)).toEqual(['"post-1"', left(1), ...ten]);
    add("x".repeat(2_000));
    add("y".repeat(2_001));
    await posts.tell(late, "111");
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
      await posts.tell(session, "111");
      await posts.tell(session, "111");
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
    await posts.tell(without, "111");
    await posts.tell(without, "111");
    expect(logs).toHaveLength(1);
  });
});

describe("a job's turn in the admission (#234)", () => {
  it("is refused, as a channel's is, when the runtime builds no sessions", async () => {
    const admission = createAdmission({ log: () => {} });
    admission.start();
    for (const origin of [JOB, CHANNEL])
      await expect(admission.admitTurn(origin, "text")).rejects.toThrow(
        "needs a session of its own",
      );
  });

  it("starts a turn on its own session, not on a conversation's, nor does it wait for that one", async () => {
    const seen: string[] = [];
    const listed = (name: string) => ({
      ...taking(),
      beginTurn: () => void seen.push(`${name} begins`),
      waitForIdle: async () => void seen.push(`${name} waited for`),
    });
    const admission = createTurnAdmission({
      log: () => {},
      jobSession: async () => ({ session: listed("job"), close: () => {} }),
    });
    admission.bind(listed("channel"));
    await admission.admitTurn(JOB, "job");
    expect(seen.splice(0)).toEqual(["job begins"]);
    await admission.admitTurn(CHANNEL, "question");
    expect(seen).toEqual(["channel waited for", "channel begins"]);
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
