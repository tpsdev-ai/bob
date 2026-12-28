import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPersistent, startPersistent } from "../../src/shell/persistent.js";
import type { RunSession, RunSessionConfig, RunSessionFactory } from "../../src/shell/run.js";
import { contractBlockFor } from "../../src/shell/session.js";
import {
  keyResolver,
  mailRecord,
  signTestEnvelope,
  testKey,
  writeRecord,
} from "../capabilities/tps-mail/helpers.js";

// A fake warm AgentSession. Records every prompt, tracks idle/dispose, and
// emits canned assistant text via the documented agent_end-style flow. Lets us
// prove the session stays usable across MULTIPLE prompts without an LLM.
function fakeWarmSession(): {
  session: RunSession;
  prompts: string[];
  disposed: () => boolean;
} {
  const prompts: string[] = [];
  let disposed = false;
  const session: RunSession = {
    subscribe() {
      return () => {};
    },
    async prompt(text: string) {
      if (disposed) throw new Error("prompt() after dispose() — session was torn down");
      prompts.push(text);
    },
    dispose() {
      disposed = true;
    },
  };
  return {
    session,
    prompts,
    disposed: () => disposed,
  };
}

// A minimal on-disk agent so resolveRunConfig (bob.yaml + dirs) succeeds without
// touching ~/agents. No capabilities declared — the persistent path is exercised
// with the injected fake factory, so no real extension load.
function scaffoldAgent(root: string, name: string): void {
  const dir = join(root, name);
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"), { recursive: true });
  writeFileSync(
    join(dir, "bob.yaml"),
    [
      "agent:",
      `  id: ${name}`,
      `  name: ${name}`,
      // The persistent runtime resolves the tool policy like every other launch
      // path (role.json ceiling + bob.yaml), so the fixture needs both.
      "  role: coder",
      "",
      "provider:",
      "  name: anthropic",
      "  model: claude-x",
      "",
      "tools:",
      "  allow:",
      "    - read",
      "",
    ].join("\n"),
  );
}

describe("runPersistent / startPersistent", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bob-persistent-"));
    scaffoldAgent(root, "pulse");
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps ONE session for a channel across its turns, and never prompts the resident one", async () => {
    const [resident, fake] = [fakeWarmSession(), fakeWarmSession()];
    const builds: Array<string | undefined> = [];
    const factory: RunSessionFactory = async (config) => {
      builds.push(config.borrower);
      return config.borrower === undefined ? resident.session : fake.session;
    };

    const handle = await startPersistent({
      name: "pulse",
      agentsRoot: root,
      sessionFactory: factory,
      log: () => {},
    });

    // No re-creation and no dispose between the turns.
    for (const text of ["first", "second", "third"])
      await handle.admitTurn({ kind: "discord", channelId: "100", guildId: "900" }, text);
    expect(fake.prompts).toEqual(["first", "second", "third"]);
    expect(builds).toEqual([undefined, "primary"]);
    expect([fake.disposed(), resident.disposed()]).toEqual([false, false]);

    await handle.shutdown();
    expect([fake.disposed(), resident.disposed()]).toEqual([true, true]);
    expect(resident.prompts).toEqual([]);
  });

  it("passes the resolved provider/model through", async () => {
    const fake = fakeWarmSession();
    let seen: RunSessionConfig | undefined;
    const factory: RunSessionFactory = async (config) => {
      seen = config;
      return fake.session;
    };
    const handle = await startPersistent({
      name: "pulse",
      agentsRoot: root,
      sessionFactory: factory,
      log: () => {},
    });
    expect(handle.provider).toBe("anthropic");
    expect(handle.model).toBe("claude-x");
    expect(seen?.provider).toBe("anthropic");
    await handle.shutdown();
  });

  it("a per-call model override wins over bob.yaml", async () => {
    const fake = fakeWarmSession();
    const factory: RunSessionFactory = async () => fake.session;
    const handle = await startPersistent({
      name: "pulse",
      agentsRoot: root,
      model: "claude-fast",
      sessionFactory: factory,
      log: () => {},
    });
    expect(handle.model).toBe("claude-fast");
    await handle.shutdown();
  });

  it("shutdown() awaits the turn that runs before disposing", async () => {
    const [resident, fake] = [fakeWarmSession(), fakeWarmSession()];
    let release = () => {};
    const running = new Promise<void>((resolve) => {
      const { prompt } = fake.session;
      fake.session.prompt = async (text) => {
        await prompt(text);
        const held = new Promise<void>((done) => {
          release = done;
        });
        resolve();
        await held;
      };
    });
    const factory: RunSessionFactory = async (config) =>
      config.borrower === undefined ? resident.session : fake.session;
    const handle = await startPersistent({
      name: "pulse",
      agentsRoot: root,
      sessionFactory: factory,
      log: () => {},
    });
    const turn = handle.admitTurn({ kind: "discord", channelId: "100" }, "hi");
    await running;
    const shutdown = handle.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([fake.disposed(), resident.disposed()]).toEqual([false, false]);
    release();
    await turn;
    await shutdown;
    expect([fake.disposed(), resident.disposed()]).toEqual([true, true]);
  });

  it("shutdown() is idempotent (a second SIGTERM doesn't double-dispose)", async () => {
    let disposeCount = 0;
    const session: RunSession = {
      subscribe: () => () => {},
      prompt: async () => {},
      waitForIdle: async () => {},
      dispose: () => {
        disposeCount += 1;
      },
    };
    const handle = await startPersistent({
      name: "pulse",
      agentsRoot: root,
      sessionFactory: async () => session,
      log: () => {},
    });
    await Promise.all([handle.shutdown(), handle.shutdown()]);
    await handle.shutdown();
    expect(disposeCount).toBe(1);
  });

  it("runPersistent returns once the injected keepAlive resolves, disposing the session", async () => {
    const fake = fakeWarmSession();
    let exited: number | undefined;
    await runPersistent({
      name: "pulse",
      agentsRoot: root,
      sessionFactory: async () => fake.session,
      installSignalHandlers: false, // don't touch real process signals in tests
      keepAlive: () => Promise.resolve(), // resolve immediately so the call returns
      exit: (c) => {
        exited = c;
      },
      log: () => {},
    });
    // No signal fired, so exit() not called; but the session is disposed on return.
    expect(exited).toBeUndefined();
    expect(fake.disposed()).toBe(true);
  });

  it("the default keepAlive holds NODE's event loop alive (ops-d7t1 restart-loop)", () => {
    // Regression for the systemd restart-loop. The keep-alive used to be a bare
    // `new Promise(() => {})`. On NODE that is NOT enough: with nothing else in
    // the loop (the persistent runtime's signal handlers are `process.once`,
    // which do not count as active handles) Node sees an empty loop and EXITS 0
    // → systemd Restart=always loops `bob run <name>` every few seconds, so the
    // agent never stays up to receive work.
    //
    // This MUST run under real `node` to catch the bug: bun blocks on a bare
    // never-resolving promise (the inverse trap), so a same-process bun test
    // can't distinguish the broken form from the fixed one. We spawn node on a
    // script that uses the SHIPPED default keep-alive (an active interval handle
    // inside a never-resolving promise) and assert the process is still running
    // after a grace window (timeout kills it → non-zero), vs. the old bare-
    // promise form which we assert exits ~immediately with code 0.
    const fixed = [
      'process.once("SIGTERM", () => process.exit(0));',
      "async function keepAlive(){ await new Promise(() => { setInterval(() => {}, 1 << 30); }); }",
      "keepAlive();",
    ].join("\n");
    const broken = [
      'process.once("SIGTERM", () => process.exit(0));',
      "async function keepAlive(){ await new Promise(() => {}); }",
      "keepAlive();",
    ].join("\n");

    // The fixed form stays alive → spawnSync's `timeout` kills it, reported as
    // `error.code === "ETIMEDOUT"`. The broken form exits on its own before the
    // window, so there is no timeout error.
    const runFixed = spawnSync(process.execPath, ["-e", fixed], { timeout: 1500 });
    const runBroken = spawnSync(process.execPath, ["-e", broken], { timeout: 1500 });

    // Broken: node exited on its own (no timeout kill) — the restart-loop bug.
    expect(runBroken.error).toBeUndefined();
    // Fixed: node was still alive at the timeout → killed by spawnSync.
    expect((runFixed.error as NodeJS.ErrnoException | undefined)?.code).toBe("ETIMEDOUT");
  });

  it("throws (fast) when the agent dir is missing — no silent under-equipped run", async () => {
    await expect(
      startPersistent({
        name: "ghost",
        agentsRoot: root,
        sessionFactory: async () => fakeWarmSession().session,
        log: () => {},
      }),
    ).rejects.toThrow(/agent dir not found/);
  });

  it("the SIGTERM handler triggers a graceful dispose then exit(0)", async () => {
    const fake = fakeWarmSession();
    let exited: number | undefined;
    let keepAliveResolve: (() => void) | undefined;
    const keepAlive = () =>
      new Promise<void>((resolve) => {
        keepAliveResolve = resolve;
      });

    const listenersBefore = new Set(process.rawListeners("SIGTERM"));
    const done = runPersistent({
      name: "pulse",
      agentsRoot: root,
      sessionFactory: async () => fake.session,
      installSignalHandlers: true,
      keepAlive,
      exit: (c) => {
        exited = c;
        // Release the keepAlive so runPersistent can return after the handler.
        keepAliveResolve?.();
      },
      log: () => {},
    });

    // Let startPersistent + handler registration settle.
    await new Promise((r) => setTimeout(r, 10));
    const onSignal = process
      .rawListeners("SIGTERM")
      .find((listener) => !listenersBefore.has(listener));
    expect(onSignal).toBeDefined();
    onSignal?.call(process);

    await done;
    expect(exited).toBe(0);
    expect(fake.disposed()).toBe(true);
  });

  it("shutdown closes admission before any later turn can start", async () => {
    const fake = fakeWarmSession();
    const handle = await startPersistent({
      name: "pulse",
      agentsRoot: root,
      sessionFactory: async () => fake.session,
      log: () => {},
    });
    await handle.shutdown();
    await expect(handle.admitTurn({ kind: "cron", job: "late" }, "late")).rejects.toThrow(
      "admission is closed",
    );
    expect(fake.prompts).toEqual([]);
  });
});

describe("startPersistent — the standing contract", () => {
  it("tells an agent with Discord that e-mail and calendars, the owner's and its own, do not go through it, also when its duties are longer than the contract may be; one without Discord is not told (#613)", async () => {
    const root = mkdtempSync(join(tmpdir(), "bob-persistent-contract-"));
    try {
      writeFileSync(join(root, "bot.token"), "synthetic");
      const discord = `capabilities:\n  - discord\ndiscord:\n  tokenFile: ${join(root, "bot.token")}\n  channelIds:\n    - "111"\n`;
      const cron = `cron:\n  - name: long\n    schedule: "0 6 * * *"\n    prompt: "${"a duty ".repeat(1_000)}"\n`;
      for (const [name, more, told, truncated, agentName] of [
        ["agent-a", discord, true, false, undefined],
        ["agent-b", `${cron}${discord}`, true, true, undefined],
        ["agent-c", cron, false, true, undefined],
        ["agent-d", discord, true, true, "a".repeat(5_500)],
      ] as const) {
        scaffoldAgent(root, name);
        const yamlPath = join(root, name, "bob.yaml");
        if (agentName !== undefined) {
          writeFileSync(
            yamlPath,
            readFileSync(yamlPath, "utf8").replace(`  name: ${name}`, `  name: ${agentName}`),
          );
        }
        appendFileSync(yamlPath, more);
        const blocks: string[] = [];
        const handle = await startPersistent({
          name,
          agentsRoot: root,
          sessionFactory: async (config) => {
            blocks.push(contractBlockFor(config) ?? "");
            return fakeWarmSession().session;
          },
          log: () => {},
        });
        await handle.shutdown();
        expect(blocks).toHaveLength(1);
        expect(blocks[0]?.includes("[truncated:"), name).toBe(truncated);
        for (const phrase of [
          "E-mail and calendars, the owner's and yours, are private and never go through Discord, direct messages included",
          "if somebody asks about them there, say so in one sentence",
          "do not guess an appointment or an e-mail",
        ]) {
          expect(blocks[0]?.includes(phrase), `${name}: ${phrase}`).toBe(told);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ─── bob#200: the persistent runtime runs the tps-mail consumer ─────────────
describe("startPersistent — the tps-mail consumer", () => {
  let root: string;
  let home: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bob-persistent-mail-"));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
    scaffoldAgent(root, "rocky");
    const yamlPath = join(root, "rocky", "bob.yaml");
    writeFileSync(
      yamlPath,
      [
        readFileSync(yamlPath, "utf8"),
        "capabilities:",
        "  - tps-mail",
        "",
        "tps-mail:",
        `  inbox: ${join(root, "inbox")}`,
        "  senders:",
        "    - flint",
        "",
        "flair:",
        "  url: http://127.0.0.1:19926",
        "  agentId: rocky",
        "  keyFile: ~/.flair/keys/rocky.key",
        "",
      ].join("\n"),
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const mailSeams = {
    resolveKey: async () => null,
    runTurn: async () => ({ kind: "silent" as const }),
    sendReply: async () => ({ ok: true as const }),
    pollIntervalMs: 60_000,
    log: () => {},
  };

  it("starts the consumer (lock taken) and stops it on shutdown (lock released)", async () => {
    const fake = fakeWarmSession();
    const handle = await startPersistent({
      name: "rocky",
      agentsRoot: root,
      sessionFactory: async () => fake.session,
      installSignalHandlers: false,
      log: () => {},
      mailHome: home,
      mailConsumer: mailSeams,
    });
    const lock = join(home, ".bob", "rocky.lock");
    expect(handle.mailConsumer).toBeDefined();
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    expect(existsSync(join(root, "inbox", "refused"))).toBe(true);
    await handle.shutdown();
    expect(existsSync(lock)).toBe(false);
    expect(fake.disposed()).toBe(true);
  });

  it("a consumer lock held by a LIVE pid fails the runtime BEFORE the warm session starts", async () => {
    mkdirSync(join(home, ".bob"), { recursive: true });
    // A live pid (this test process) holds it: a second runtime for the agent.
    writeFileSync(join(home, ".bob", "rocky.lock"), String(process.pid));
    let factoryCalls = 0;
    await expect(
      startPersistent({
        name: "rocky",
        agentsRoot: root,
        sessionFactory: async () => {
          factoryCalls += 1;
          return fakeWarmSession().session;
        },
        installSignalHandlers: false,
        log: () => {},
        mailHome: home,
        mailConsumer: mailSeams,
      }),
    ).rejects.toThrow(/already running/);
    expect(factoryCalls).toBe(0);
  });

  it("a session that fails to start releases the consumer lock", async () => {
    await expect(
      startPersistent({
        name: "rocky",
        agentsRoot: root,
        sessionFactory: async () => {
          throw new Error("model not found");
        },
        installSignalHandlers: false,
        log: () => {},
        mailHome: home,
        mailConsumer: mailSeams,
      }),
    ).rejects.toThrow(/model not found/);
    expect(existsSync(join(home, ".bob", "rocky.lock"))).toBe(false);
  });

  it("a mail turn never enters the warm session or its admission (bob#200 §1 with bob#147)", async () => {
    const flint = testKey();
    const inbox = join(root, "inbox");
    writeRecord(
      inbox,
      "1.json",
      mailRecord(
        signTestEnvelope({ from: "flint", to: "rocky", body: "ping", messageId: "m1" }, flint),
      ),
    );
    const fake = fakeWarmSession();
    const turns: unknown[] = [];
    const replies: unknown[] = [];
    const handle = await startPersistent({
      name: "rocky",
      agentsRoot: root,
      sessionFactory: async () => fake.session,
      installSignalHandlers: false,
      log: () => {},
      mailHome: home,
      mailConsumer: {
        ...mailSeams,
        resolveKey: keyResolver({ flint }),
        runTurn: async (input) => {
          turns.push(input);
          return { kind: "final", text: "pong" };
        },
        sendReply: async (r) => {
          replies.push(r);
          return { ok: true };
        },
      },
    });
    await handle.mailConsumer?.poll();
    expect(turns).toEqual([{ sender: "flint", messageId: "m1", body: "ping" }]);
    expect(replies).toEqual([{ to: "flint", inReplyTo: "m1", body: "pong" }]);
    // The warm session saw no prompt: the mail went through its own turn.
    expect(fake.prompts).toEqual([]);
    // The admission is still the warm session's alone, and still serves it.
    await handle.admitTurn({ kind: "cron", job: "after-mail" }, "tick");
    expect(fake.prompts).toEqual(["tick"]);
    await handle.shutdown();
    expect(existsSync(join(home, ".bob", "rocky.lock"))).toBe(false);
  });

  it("shutdown stops the mail consumer after closing the admission, then drains", async () => {
    const fake = fakeWarmSession();
    const handle = await startPersistent({
      name: "rocky",
      agentsRoot: root,
      sessionFactory: async () => fake.session,
      installSignalHandlers: false,
      log: () => {},
      mailHome: home,
      mailConsumer: mailSeams,
    });
    await handle.shutdown();
    await expect(handle.admitTurn({ kind: "cron", job: "late" }, "late")).rejects.toThrow(
      "admission is closed",
    );
    expect(existsSync(join(home, ".bob", "rocky.lock"))).toBe(false);
    expect(fake.disposed()).toBe(true);
  });

  it("refuses to start without the agent's Flair identity (it verifies and signs with it)", async () => {
    const yamlPath = join(root, "rocky", "bob.yaml");
    writeFileSync(yamlPath, readFileSync(yamlPath, "utf8").split("flair:")[0]);
    await expect(
      startPersistent({
        name: "rocky",
        agentsRoot: root,
        sessionFactory: async () => fakeWarmSession().session,
        installSignalHandlers: false,
        log: () => {},
        mailHome: home,
        mailConsumer: mailSeams,
      }),
    ).rejects.toThrow(/needs the agent's Flair identity/);
  });
});
