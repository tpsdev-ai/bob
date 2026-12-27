// bob#244 (web spec v3, slice R1a): bob's own "what remains" note (#145) is an
// injection into a running session, and it carries workspace data (git
// status). In a web session it is refused — the observer logs the refusal and
// the run carries on — while any other session still gets it. Driven through
// runAgent with a scripted session, so the wiring in run.ts is what is tested.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPersistent } from "../../src/shell/persistent.js";
import { type RunSession, type RunSessionConfig, runAgent } from "../../src/shell/run.js";

let root: string;
let agentsRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-web-note-"));
  agentsRoot = join(root, "agents");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeAgent(capabilities: string[]): void {
  const agentDir = join(agentsRoot, "notebot");
  mkdirSync(join(agentDir, ".pi-agent"), { recursive: true });
  mkdirSync(join(agentDir, "work"), { recursive: true });
  writeFileSync(
    join(agentDir, "bob.yaml"),
    [
      "agent:",
      "  id: notebot",
      "  role: ea",
      "",
      "provider:",
      "  name: anthropic",
      "  model: claude-sonnet-4-6",
      "  context_window: 200000",
      "",
      "tools:",
      "  allow:",
      "",
      "capabilities:",
      ...capabilities.map((c) => `  - ${c}`),
      "",
    ].join("\n"),
  );
}

// A session whose one turn compacts and then ends; any steer is recorded (a
// one-shot run queues the note with steer()).
function compactingSession(steers: string[]): RunSession {
  const listeners: Array<(event: unknown) => void> = [];
  return {
    subscribe(listener: (event: unknown) => void) {
      listeners.push(listener);
      return () => {};
    },
    async prompt(text: string, options?: { streamingBehavior?: string }) {
      if (options?.streamingBehavior !== undefined) {
        steers.push(text);
        return;
      }
      for (const listener of listeners) {
        listener({ type: "compaction_end", reason: "threshold", result: {} });
        listener({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            stopReason: "stop",
          },
        });
      }
    },
    async steer(text: string) {
      steers.push(text);
    },
    dispose() {},
  } as unknown as RunSession;
}

async function run(capabilities: string[]) {
  writeAgent(capabilities);
  const steers: string[] = [];
  let seen: RunSessionConfig | undefined;
  const stderr: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const res = await runAgent({
      name: "notebot",
      prompt: "do the thing",
      agentsRoot,
      sessionFactory: async (config) => {
        seen = config;
        return compactingSession(steers);
      },
    });
    return { res, steers, seen, stderr: stderr.join("") };
  } finally {
    process.stderr.write = write;
  }
}

describe("bob's compaction note and the web composition rule", () => {
  it("a web session gets NO note: the injection is refused and logged, and the run still settles", async () => {
    const { res, steers, seen, stderr } = await run(["web"]);
    expect(Object.values(seen?.capabilityBySource ?? {})).toEqual(["web"]);
    expect(res.exitCode).toBe(0);
    expect(steers).toEqual([]);
    expect(stderr).toContain("not sending the compaction-note into a web session");
  });

  it("the control: the same agent without web gets the note as a steer", async () => {
    const { res, steers } = await run(["fixture"]);
    expect(res.exitCode).toBe(0);
    expect(steers).toHaveLength(1);
    expect(steers[0]).toContain("WHAT REMAINS");
  });
});

describe("the persistent runtime's compaction note", () => {
  // A session whose events the test fires directly. bob#234: the note is only queued.
  function scriptedSession() {
    const steers: string[] = [];
    const listeners: Array<(event: unknown) => void> = [];
    const session = {
      subscribe(listener: (event: unknown) => void) {
        listeners.push(listener);
        return () => {};
      },
      async prompt() {},
      async steer(text: string) {
        steers.push(text);
      },
      async waitForIdle() {},
      dispose() {},
    } as unknown as RunSession;
    const emit = (event: unknown) => {
      for (const listener of listeners) listener(event);
    };
    return { session, emit, steers };
  }

  async function persistentNote(capabilities: string[]) {
    writeAgent(capabilities);
    const logs: string[] = [];
    const [resident, conversation] = [scriptedSession(), scriptedSession()];
    const handle = await startPersistent({
      name: "notebot",
      agentsRoot,
      installSignalHandlers: false,
      log: (m) => logs.push(m),
      sessionFactory: async ({ borrower }) =>
        (borrower === undefined ? resident : conversation).session,
    });
    try {
      await handle.admitTurn({ kind: "discord", channelId: "100" }, "hi");
      for (const { emit } of [resident, conversation])
        emit({ type: "compaction_end", reason: "threshold", result: {} });
      // The refusal and the send both settle on a later microtask.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const refusals = logs.filter((line) =>
        line.includes("not sending the compaction-note into a web session"),
      );
      return { resident: resident.steers, steers: conversation.steers, refusals };
    } finally {
      await handle.shutdown();
    }
  }

  it("a web session gets no note, and the refusal is logged", async () => {
    const { resident, steers, refusals } = await persistentNote(["web"]);
    expect([resident, steers]).toEqual([[], []]);
    expect(refusals).toHaveLength(1);
  });

  it("the control: without web the channel's session gets the note, and the resident one none", async () => {
    const { resident, steers, refusals } = await persistentNote(["fixture"]);
    expect([resident, refusals]).toEqual([[], []]);
    expect(steers).toHaveLength(1);
    expect(steers[0]).toContain("WHAT REMAINS");
  });
});
