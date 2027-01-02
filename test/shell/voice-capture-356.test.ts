// bob#356: `voice.capture: true` at the start of an agent, and the guard on its sessions.
//
// Real: bob.yaml on disk, bob's readers, startPersistent and the functions of the commands that
// start a session, with bob's own session factory, pi, and the built reachy extension. Not real:
// the agent's own model and Flair, a stubbed fetch, and the terminal. `reachy.mute` keeps the
// capability from looking for a sidecar.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { runAlign } from "../../src/shell/align.js";
import { writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { applyModelScaffold } from "../../src/shell/models.js";
import { runOnboard } from "../../src/shell/onboard.js";
import { defaultPersistentFactory, startPersistent } from "../../src/shell/persistent.js";
import {
  functionPropertyNames,
  isProvenanceGuardVerb,
  MODEL_RUNTIME_VERBS,
  type ProvenanceTag,
} from "../../src/shell/provenance-guard.js";
import { deriveOperatorVariable } from "../../src/shell/provider-custody.js";
import { loadProviderRegistry, type ProviderRegistry } from "../../src/shell/provider-registry.js";
import { createPiRunSession, type RunSession, runAgent, runLaunch } from "../../src/shell/run.js";
import { runInteractiveSession } from "../../src/shell/session.js";
import { basePolicy } from "./google-fake-478.js";

const AGENT = "listener";
const OWN = "https://own.example/v1";
const REGISTRY_YAML = `version: 1
providers:
  - id: own
    aliases: []
    runtime: own-runtime
    auth: bob/env
    endpoint: ${OWN}
    api: openai-completions
`;
const CHANNEL = { kind: "discord", channelId: "100", guildId: "900" } as const;
const PIN = "a".repeat(64);
/** The verbs the guard puts in place: the wrapped and the refused ones. */
const GUARD_VERB_COUNT = MODEL_RUNTIME_VERBS.wrapped.length + MODEL_RUNTIME_VERBS.refused.length;
const OWN_KEY = deriveOperatorVariable("own");
const ENV_KEYS = [OWN_KEY, "BOB_PERSISTENT", "BOB_CAP_REACHY", "BOB_CAP_FLAIR"];

/** bob.yaml of an agent that has everything `voice.capture: true` needs. */
const complete = () => ({
  agent: { id: AGENT, role: "reviewer" },
  provider: { name: "own", model: "own-model", context_window: 200_000 },
  capabilities: ["reachy"],
  reachy: {
    socket: "/nonexistent/voice.sock",
    sidecarVersion: "0.0.0",
    mute: true,
    wakeModelSha256: PIN as string | undefined,
    sttModelSha256: PIN as string | undefined,
    profile: undefined as string | undefined,
  },
  flair: undefined as object | undefined,
  voice: {
    capture: undefined as boolean | undefined,
    wakeName: undefined as string | undefined,
    provider: {
      name: "ollama",
      model: "voice-model",
      context_window: 65_536,
      base_url: "http://127.0.0.1:9/v1",
    } as object | undefined,
  },
  tools: { allow: ["read"] },
});
type Change = (agent: ReturnType<typeof complete>) => void;

let root: string;
let agentsRoot: string;
let hostRoot: string;
let registry: ProviderRegistry;
let own: string[];
let savedEnv: Array<[string, string | undefined]>;
const realFetch = globalThis.fetch;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-356-capture-"));
  agentsRoot = join(root, "agents");
  hostRoot = join(root, "host");
  savedEnv = ENV_KEYS.map((key) => [key, process.env[key]]);
  process.env[OWN_KEY] = "sk-fixture-own-NOT-A-SECRET";
  const path = join(root, "providers.yaml");
  writeFileSync(path, REGISTRY_YAML);
  registry = loadProviderRegistry({ path });
  own = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== `${OWN}/chat/completions`) throw new Error("nobody is there");
    own.push(String(init?.body));
    const choices = [{ index: 0, delta: { content: "noted" }, finish_reason: "stop" }];
    return new Response(`data: ${JSON.stringify({ id: "1", choices })}\n\ndata: [DONE]\n\n`);
  }) as typeof globalThis.fetch;
  mkdirSync(join(agentsRoot, AGENT, "work"), { recursive: true });
  mkdirSync(join(agentsRoot, AGENT, ".pi-agent"));
  writeAgent(false);
  applyModelScaffold(AGENT, agentsRoot, registry);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function writeAgent(capture: boolean, change: Change = () => {}): void {
  const agent = complete();
  agent.voice.capture = capture;
  change(agent);
  writeFileSync(join(agentsRoot, AGENT, "bob.yaml"), stringify(agent));
}

/** What the start says, and how many sessions it built. */
async function startOf(capture: boolean, change?: Change) {
  writeAgent(capture, change);
  let sessions = 0;
  const handle = await startPersistent({
    name: AGENT,
    agentsRoot,
    hostRoot,
    registry,
    installSignalHandlers: false,
    log: () => {},
    sessionFactory: async () => {
      sessions += 1;
      return { subscribe: () => () => {}, async prompt() {}, dispose() {} };
    },
  }).catch((err: Error) => err);
  if (handle instanceof Error) return { said: handle.message, sessions };
  await handle.shutdown();
  return { said: "started", sessions };
}

const STARTED = { said: "started", sessions: 1 };

/** With capture on the start is refused with `said` and builds no session; the same agent with
 *  capture off starts. */
async function refusedOnlyWithCapture(said: string, change?: Change): Promise<void> {
  expect(await startOf(true, change)).toEqual({
    said: `bob: voice.capture: true ${said} Or set voice.capture: false for ${AGENT}.`,
    sessions: 0,
  });
  expect(await startOf(false, change)).toEqual(STARTED);
}

describe("what voice.capture: true needs at the start (#356)", () => {
  it("starts an agent that has it all", async () => {
    expect(await startOf(true)).toEqual(STARTED);
  });

  const PIN_REMEDY =
    "the sha256 of the model that the sidecar has installed. Set it as sidecar/reachy-voice/RUNBOOK.md says.";
  it.each<[string, Change, string]>([
    [
      "voice.provider",
      (agent) => {
        agent.voice.provider = undefined;
      },
      `needs voice.provider, the local model that answers voice turns. Set it, then run bob models ${AGENT}.`,
    ],
    [
      "the reachy capability",
      (agent) => {
        agent.capabilities = [];
      },
      "needs the reachy capability. Add it to capabilities.",
    ],
    [
      "the voice profile",
      (agent) => {
        agent.reachy.profile = "reachy";
      },
      "needs reachy.profile: voice, not reachy. Change it.",
    ],
    [
      "the wake name jarvis",
      (agent) => {
        agent.voice.wakeName = "marvin";
      },
      "needs voice.wakeName: jarvis, not marvin. Change it.",
    ],
    [
      "the wake word model's pin",
      (agent) => {
        agent.reachy.wakeModelSha256 = undefined;
      },
      `needs reachy.wakeModelSha256, ${PIN_REMEDY}`,
    ],
    [
      "the speech-to-text model's pin",
      (agent) => {
        agent.reachy.sttModelSha256 = undefined;
      },
      `needs reachy.sttModelSha256, ${PIN_REMEDY}`,
    ],
  ])("refuses an agent without %s", async (_title, change, said) => {
    await refusedOnlyWithCapture(said, change);
  });

  const flairAt =
    (url: string): Change =>
    (agent) => {
      agent.capabilities = ["flair", "reachy"];
      agent.flair = { url, agentId: AGENT, keyFile: join(root, "flair.key") };
    };
  const LAN = "http://192.168.1.20:9";

  it.each([
    ["localhost", "http://localhost:9"],
    ["a name on the internet", "https://flair.example"],
    ["a private-network address that no policy lists", LAN],
  ])("refuses a Flair at %s, in the guard's words", async (_title, url) => {
    await refusedOnlyWithCapture(
      'needs a local Flair: the endpoint bound for "flair" is not loopback or a host-ratified address. flair.url takes http://127.0.0.1:<port>, not localhost, or a private-network address that the host\'s Google policy lists.',
      flairAt(url),
    );
  });

  it("takes a Flair at a loopback address, and at one that the host's Google policy lists for this agent", async () => {
    expect(await startOf(true, flairAt("http://127.0.0.1:9"))).toEqual(STARTED);
    expect(await startOf(true, flairAt("http://[::1]:9"))).toEqual(STARTED);
    writeGooglePolicy(hostRoot, basePolicy({ agent: "someone-else" }));
    expect((await startOf(true, flairAt(LAN))).sessions).toBe(0);
    writeGooglePolicy(hostRoot, basePolicy({ agent: AGENT }));
    expect(await startOf(true, flairAt(LAN))).toEqual(STARTED);
  });
});

describe("voice.capture: true is for one agent under the agents root (#356)", () => {
  const neighbour = () => join(agentsRoot, "other", "bob.yaml");
  const write = (text: string) => {
    mkdirSync(join(agentsRoot, "other"), { recursive: true });
    writeFileSync(neighbour(), text);
  };

  it("refuses when another agent has it too, and names that agent and its file", async () => {
    write("voice:\n  capture: true\n");
    await refusedOnlyWithCapture(
      `is for one agent under ${agentsRoot}, and "other" has it too. Set it to false in ${neighbour()}.`,
    );
  });

  it.each([
    ["capture off", "voice:\n  capture: false\n"],
    ["no voice block", "agent:\n  id: other\n"],
  ])("starts next to an agent with %s", async (_title, text) => {
    write(text);
    expect(await startOf(true)).toEqual(STARTED);
  });

  it("starts next to a folder without a bob.yaml, and next to a file", async () => {
    mkdirSync(join(agentsRoot, "other"));
    writeFileSync(join(agentsRoot, "a-file"), "");
    expect(await startOf(true)).toEqual(STARTED);
  });

  it.each<[string, () => void, () => string]>([
    [
      "is not valid YAML",
      () => write("voice: [\n"),
      () => 'bob.yaml "voice:" block, line 1: could not parse bob.yaml.',
    ],
    [
      "is a folder",
      () => mkdirSync(neighbour(), { recursive: true }),
      () =>
        `bob: ${neighbour()} is not a regular file. Put the agent's bob.yaml there as a text file, then run the command again.`,
    ],
  ])("refuses when another agent's bob.yaml %s, and names the file", async (_t, make, reason) => {
    make();
    await refusedOnlyWithCapture(
      `is for one agent under ${agentsRoot}, and bob cannot tell whether ${neighbour()} sets it too (${reason()}). Correct that file.`,
    );
  });
});

describe("the provenance guard on the sessions of an agent with voice.capture: true (#356)", () => {
  function guardVerbs(session: unknown): number {
    const runtime = (session as { modelRuntime: Record<string, unknown> }).modelRuntime;
    return functionPropertyNames(runtime).filter((name) => isProvenanceGuardVerb(runtime[name]))
      .length;
  }

  /** startPersistent on its own factory, with the sessions that it built. */
  async function running(capture: boolean) {
    // Without tools: a session that holds one is closed when it becomes private.
    writeAgent(capture, (agent) => {
      agent.tools.allow = [];
    });
    const factory = defaultPersistentFactory(registry);
    const sessions: RunSession[] = [];
    const handle = await startPersistent({
      name: AGENT,
      agentsRoot,
      hostRoot,
      registry,
      installSignalHandlers: false,
      log: () => {},
      sessionFactory: async (config) => {
        const session = await factory(config);
        sessions.push(session);
        return session;
      },
    });
    return { handle, sessions };
  }

  const OTHERS = [
    { kind: "discord", channelId: "200" }, // a direct message: no server
    { kind: "cron", job: "morning" },
  ] as const;

  it("on: the sessions of the resident, a channel, a direct message and a job have it, each turn asks the agent's own hosted provider, and once the channel's session is private the next turn there asks nobody", async () => {
    const { handle, sessions } = await running(true);
    try {
      await handle.admitTurn(CHANNEL, "hello");
      for (const origin of OTHERS) await handle.admitTurn(origin, "hello");
      expect(own).toHaveLength(3);
      expect(sessions.map(guardVerbs)).toEqual(Array(4).fill(GUARD_VERB_COUNT));
      expect(sessions.map((session) => session.provenance?.reasons)).toEqual([[], [], [], []]);
      const tag = sessions[1]?.provenance as ProvenanceTag | undefined;
      tag?.write("private", "broker-result");
      await expect(handle.admitTurn(CHANNEL, "again")).rejects.toThrow("refused own-model");
      expect(own).toHaveLength(3);
    } finally {
      await handle.shutdown();
    }
  }, 60_000);

  it("off: none of them has it, and each turn asks the agent's own provider", async () => {
    const { handle, sessions } = await running(false);
    try {
      for (const origin of [CHANNEL, ...OTHERS]) await handle.admitTurn(origin, "hello");
      expect(own).toHaveLength(3);
      expect(sessions.map(guardVerbs)).toEqual([0, 0, 0, 0]);
      expect(sessions.map((session) => session.provenance)).toEqual(Array(4).fill(undefined));
    } finally {
      await handle.shutdown();
    }
  }, 60_000);

  // The sessions outside a running agent, each by the function that its command calls. `seen` gets
  // the guard's verbs of the session that bob built.
  const at = () => ({ name: AGENT, agentsRoot, hostRoot, registry });
  const setup = () => {
    writeFileSync(join(agentsRoot, AGENT, "soul.md"), "You are a listener.\n");
    return { ...at(), agentDir: join(agentsRoot, AGENT) };
  };
  type Seen = (verbs: number) => void;
  const inTerminal =
    (seen: Seen) => (input: Omit<Parameters<typeof runInteractiveSession>[0], "modeFactory">) =>
      runInteractiveSession({
        ...input,
        modeFactory: (runtime) => ({
          run: async () => {
            seen(guardVerbs(runtime.session));
            await runtime.dispose();
          },
        }),
      });
  const oneShot = (seen: Seen, mailTurn: boolean) =>
    runAgent({
      ...at(),
      prompt: "hello",
      mailTurn,
      sessionFactory: async (config) => {
        const session = await createPiRunSession(config, undefined, registry);
        seen(guardVerbs(session));
        return session;
      },
    });

  it.each<[string, (seen: Seen) => Promise<unknown>]>([
    ["bob run", (seen) => oneShot(seen, false)],
    ["a mail turn", (seen) => oneShot(seen, true)],
    ["bob launch", (seen) => runLaunch({ ...at(), interactive: inTerminal(seen) })],
    [
      "bob onboard",
      (seen) =>
        runOnboard({
          ...setup(),
          role: "reviewer",
          provider: "own",
          model: "own-model",
          sessionRunner: inTerminal(seen),
        }),
    ],
    ["bob align", (seen) => runAlign({ ...setup(), sessionRunner: inTerminal(seen) })],
  ])(
    "%s: its session has it with capture on, and none with capture off",
    async (_title, run) => {
      const seen: number[] = [];
      for (const capture of [true, false]) {
        writeAgent(capture);
        process.env[OWN_KEY] = "sk-fixture-own-NOT-A-SECRET"; // a session takes it away
        await run((verbs) => seen.push(verbs));
      }
      expect(seen).toEqual([GUARD_VERB_COUNT, 0]);
    },
    60_000,
  );
});
