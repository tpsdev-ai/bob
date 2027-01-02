// bob#356: `voice.provider`, the local model that answers a spoken question.
//
// Real: bob.yaml on disk, bob's readers, `bob models`, startPersistent with its own session
// factory, pi, and the built reachy extension. Not real: the two models. A stubbed fetch
// answers the agent's own provider, which has an HTTPS address and a key, and an HTTP server on
// 127.0.0.1 is the voice provider. The agent's tools do not list reachy_say, so the factory seam
// adds it to the resident session's tools; the seam also registers the speech bridge, because the
// built extension and the runtime under test have a copy each of the module that holds it.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readVoiceProvider } from "../../src/shell/capability-loader.js";
import { writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { type LoginDeps, runLogin, runLogout } from "../../src/shell/login.js";
import { applyModelScaffold } from "../../src/shell/models.js";
import { defaultPersistentFactory, startPersistent } from "../../src/shell/persistent.js";
import { deriveOperatorVariable } from "../../src/shell/provider-custody.js";
import { loadProviderRegistry, type ProviderRegistry } from "../../src/shell/provider-registry.js";
import type { RunSession, RunSessionConfig } from "../../src/shell/run.js";
import { ToolLoopError } from "../../src/shell/tool-loop.js";
import { auditTrail } from "../../src/shell/trail/audit.js";
import { registerVoiceSpeech } from "../../src/shell/turn-admission.js";
import { type SpawnError, spawnNode } from "../cli-spawn.js";
import { basePolicy } from "./google-fake-478.js";

const AGENT = "listener";
const OWN = "https://own.example/v1";
const OWN_KEY = deriveOperatorVariable("own");
const LOOPBACK_KEY = deriveOperatorVariable("keyed-loopback");
// The agent's own provider, a keyed row at a loopback address, and keyless rows: `room`,
// `repeating` (pi repeats a request to it once), `known-to-pi` (pi has models of its own for its
// runtime), `fixed` (it allows no base_url) and `undeclared` (it declares no API).
const REGISTRY_YAML = `version: 1
providers:
  - id: own
    aliases: []
    runtime: own-runtime
    auth: bob/env
    endpoint: ${OWN}
    api: openai-completions
  - id: keyed-loopback
    aliases: []
    runtime: keyed-loopback-runtime
    auth: bob/env
    endpoint: https://127.0.0.1/v1
    api: openai-completions
  - id: room
    aliases: []
    runtime: room-runtime
    auth: bob/none
    endpoint: http://127.0.0.1:11434/v1
    api: openai-completions
    override: {}
  - id: repeating
    aliases: []
    runtime: repeating-runtime
    auth: bob/none
    endpoint: http://127.0.0.1:11434/v1
    api: openai-completions
    override: {}
    request: { idleTimeoutMs: 10000, totalTimeoutMs: 0, maxRetries: 1 }
  - id: known-to-pi
    aliases: []
    runtime: groq
    auth: bob/none
    endpoint: http://127.0.0.1:11434/v1
    api: openai-completions
    override: {}
  - id: fixed
    aliases: []
    runtime: fixed-runtime
    auth: bob/none
    endpoint: http://127.0.0.1:11434/v1
    api: openai-completions
  - id: undeclared
    aliases: []
    runtime: undeclared-runtime
    auth: bob/none
    endpoint: http://127.0.0.1:11434/v1
    override: {}
`;
const OWN_PROVIDER = ["  name: own", "  model: own-model", "  context_window: 200000"];
const SPOKEN = "what time is it";
const VOICE_TOLD =
  "Somebody in the room spoke to you, and you do not know who. Answer with one call of reachy_say, also when you refuse or do not know: text outside that call is heard by nobody. It is your only tool here, and you can store nothing. Everybody who is near can hear what you say.";
const VOICE = {
  kind: "voice",
  speakerVerified: false,
  utteranceId: "utt_1",
  correlationId: "corr_1",
} as const;
const CHANNEL = { kind: "discord", channelId: "100", guildId: "900" } as const;
const ENV_KEYS = [
  OWN_KEY,
  LOOPBACK_KEY,
  "OPENROUTER_API_KEY",
  "HTTP_PROXY",
  "OPENAI_LOG",
  "BOB_PERSISTENT",
  "BOB_CAP_REACHY",
] as const;

let root: string;
let savedEnv: Map<string, string | undefined>;
const servers: Server[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-356-model-"));
  savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env[OWN_KEY] = "sk-fixture-own-NOT-A-SECRET";
  process.env[LOOPBACK_KEY] = "sk-fixture-loopback-NOT-A-SECRET";
  process.env.OPENROUTER_API_KEY = "sk-fixture-openrouter-NOT-A-SECRET";
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function registry(): ProviderRegistry {
  const path = join(root, "providers.yaml");
  writeFileSync(path, REGISTRY_YAML);
  return loadProviderRegistry({ path });
}

/** The agent on disk. `reachy.mute` keeps the capability from looking for a sidecar. */
function writeAgent(voice: string[], own: string[] = OWN_PROVIDER): string {
  const dir = join(root, AGENT);
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"), { recursive: true });
  writeFileSync(
    join(dir, "bob.yaml"),
    [
      "agent:",
      `  id: ${AGENT}`,
      "  role: reviewer",
      "provider:",
      ...own,
      "capabilities:",
      "  - reachy",
      "reachy:",
      "  socket: /nonexistent/voice.sock",
      "  sidecarVersion: 0.0.0",
      "  mute: true",
      "voice:",
      "  wakeName: jarvis",
      ...voice,
      "tools:",
      "  allow:",
      "    - read",
      "",
    ].join("\n"),
  );
  return dir;
}

const entry = (name: string, baseUrl?: string, model = "voice-model") => [
  "  provider:",
  `    name: ${name}`,
  `    model: ${model}`,
  "    context_window: 65536",
  ...(baseUrl !== undefined ? [`    base_url: ${baseUrl}`] : []),
];

// ── the two models ───────────────────────────────────────────────────────────

interface Asked {
  model: string;
  tools?: Array<{ function: { name: string } }>;
  messages: Array<{ role: string }>;
}

const sse = (delta: object, finish: string) =>
  `data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`;

/** A streamed tool call, of reachy_say unless the test names another tool. */
const say = (text: string, name = "reachy_say") => {
  const call = { name, arguments: JSON.stringify({ text }) };
  return sse(
    { tool_calls: [{ index: 0, id: "c1", type: "function", function: call }] },
    "tool_calls",
  );
};

/** The voice model's answer: it calls reachy_say, and ends the turn after the tool's result. */
const voiceAnswer = (body: Asked): string =>
  body.messages.at(-1)?.role === "tool" ? sse({ content: "done" }, "stop") : say("It is noon.");

/** The voice provider. `status` is that of each answer, or of the n-th one; `seen` runs before
 *  each answer. */
async function voiceServer(
  status: number | ((n: number) => number) = 200,
  seen = () => {},
  answer = voiceAnswer,
): Promise<{ baseUrl: string; asked: Asked[] }> {
  const asked: Asked[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const part of req) text += part;
    const body = JSON.parse(text) as Asked;
    asked.push(body);
    seen();
    res.writeHead(typeof status === "number" ? status : status(asked.length), {
      "content-type": "text/event-stream",
    });
    res.end(answer(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, asked };
}

/** The agent's own provider. Every other address is the real fetch's. */
function ownProvider(status = 200): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== `${OWN}/chat/completions`) return realFetch(input, init);
    asked.push(String(init?.body));
    return new Response(sse({ content: "noted" }, "stop"), {
      status,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof globalThis.fetch;
  return asked;
}

// ── the runtime ──────────────────────────────────────────────────────────────

interface Built {
  config: RunSessionConfig;
  session: RunSession;
  disposals: number;
}

/** startPersistent on its own factory. `change` is what a factory that is wrong does to the
 *  config of a voice session. */
async function start(change: (config: RunSessionConfig) => RunSessionConfig = (c) => c) {
  const reg = registry();
  const factory = defaultPersistentFactory(reg);
  const built: Built[] = [];
  const logs: string[] = [];
  const handle = await startPersistent({
    name: AGENT,
    agentsRoot: root,
    hostRoot: join(root, "host"),
    registry: reg,
    installSignalHandlers: false,
    log: (line) => logs.push(line),
    sessionFactory: async (config) => {
      if (config.persistent === true && config.turnAdmission !== undefined) {
        config.tools = [...config.tools, "reachy_say", "reachy_state"];
        registerVoiceSpeech(config.turnAdmission, async () => ({ kind: "drop" }));
      }
      const asked = config.voiceSpeech === undefined ? config : change(config);
      const session = await factory(asked);
      const one: Built = { config, session, disposals: 0 };
      const dispose = session.dispose.bind(session);
      session.dispose = () => {
        one.disposals += 1;
        dispose();
      };
      built.push(one);
      return session;
    },
  });
  const voice = () => built.filter((b) => b.config.voiceSpeech !== undefined);
  return { handle, voice, built, logs };
}

describe("a voice turn and its model (#356)", () => {
  it("asks the voice provider from a private session that holds reachy_say, and the next channel turn asks the agent's own provider", async () => {
    const own = ownProvider();
    const voice = await voiceServer();
    writeAgent(entry("room", voice.baseUrl));
    applyModelScaffold(AGENT, root, registry());
    const world = await start();
    try {
      await world.handle.admitTurn(CHANNEL, "before");
      expect(own).toHaveLength(1);
      await world.handle.admitTurn(VOICE, SPOKEN);
      expect(voice.asked.map(({ model }) => model)).toEqual(["voice-model", "voice-model"]);
      expect(voice.asked[0]?.tools?.map((tool) => tool.function.name)).toEqual(["reachy_say"]);
      expect(JSON.stringify(voice.asked[0]?.messages)).toContain(SPOKEN);
      expect(own).toHaveLength(1);
      const [session] = world.voice();
      expect(session?.session.provenance?.reasons).toEqual(["voice-transcript"]);
      expect(session?.disposals).toBe(1);
      await world.handle.admitTurn(CHANNEL, "after");
      expect(own).toHaveLength(2);
      expect(own[1]).toContain("after");
      expect(own.join()).not.toContain(SPOKEN);
      expect(voice.asked).toHaveLength(2);
      const others = world.built.filter((b) => b.config.voiceSpeech === undefined);
      expect(others.map((b) => b.session.provenance)).toEqual(others.map(() => undefined));
    } finally {
      await world.handle.shutdown();
    }
  }, 60_000);

  it("the voice session's contract starts with the room's line, and no other session has it (#613)", async () => {
    ownProvider();
    const voice = await voiceServer();
    writeAgent(entry("room", voice.baseUrl));
    applyModelScaffold(AGENT, root, registry());
    const world = await start();
    try {
      await world.handle.admitTurn(CHANNEL, "before");
      await world.handle.admitTurn(VOICE, SPOKEN);
      const contract = (b: { config: RunSessionConfig }) => b.config.standingContract;
      const [resident, channel] = world.built.filter((b) => b.config.voiceSpeech === undefined);
      const own = contract(resident as (typeof world.built)[number]) as string;
      expect(own.length).toBeGreaterThan(100);
      expect(world.voice().map(contract)).toEqual([`${VOICE_TOLD}\n${own}`]);
      expect(contract(channel as (typeof world.built)[number])?.includes(VOICE_TOLD)).toBe(false);
    } finally {
      await world.handle.shutdown();
    }
  }, 60_000);

  it("without voice.provider a voice turn is refused by name: no session is built and nothing is asked", async () => {
    const own = ownProvider();
    writeAgent([]);
    const world = await start();
    try {
      await expect(world.handle.admitTurn(VOICE, SPOKEN)).rejects.toThrow(
        "bob.yaml sets no voice.provider",
      );
      expect(world.built).toHaveLength(1); // the resident session
      expect(own).toEqual([]);
    } finally {
      await world.handle.shutdown();
    }
  }, 60_000);

  it("a session that the factory did not tag is not prompted, and is closed", async () => {
    const own = ownProvider();
    const voice = await voiceServer();
    writeAgent(entry("ollama", voice.baseUrl));
    applyModelScaffold(AGENT, root, registry());
    const world = await start(({ privateSession: _dropped, ...config }) => config);
    try {
      await expect(world.handle.admitTurn(VOICE, SPOKEN)).rejects.toThrow(
        "the voice session is not tagged private for voice-transcript",
      );
      expect(world.voice().map((b) => b.disposals)).toEqual([1]);
      expect([own, voice.asked]).toEqual([[], []]);
    } finally {
      await world.handle.shutdown();
    }
  }, 60_000);

  it("a session that is private for another reason is not prompted either", async () => {
    const voice = await voiceServer();
    writeAgent(entry("ollama", voice.baseUrl));
    applyModelScaffold(AGENT, root, registry());
    const world = await start((config) => ({
      ...config,
      privateSession: "broker-result",
      tools: [],
    }));
    try {
      await expect(world.handle.admitTurn(VOICE, SPOKEN)).rejects.toThrow(
        "the voice session is not tagged private for voice-transcript",
      );
      expect(world.voice().map((b) => b.disposals)).toEqual([1]);
      expect(voice.asked).toEqual([]);
    } finally {
      await world.handle.shutdown();
    }
  }, 60_000);

  it("the factory refuses a voice session with another tool", async () => {
    const voice = await voiceServer();
    writeAgent(entry("ollama", voice.baseUrl));
    applyModelScaffold(AGENT, root, registry());
    const world = await start((config) => ({ ...config, tools: ["reachy_say", "reachy_state"] }));
    try {
      await expect(world.handle.admitTurn(VOICE, SPOKEN)).rejects.toThrow(
        "reachy_state is not on the voice-transcript session's tool allow-list",
      );
      expect(voice.asked).toEqual([]);
    } finally {
      await world.handle.shutdown();
    }
  }, 60_000);

  it("a voice provider that refuses is not recorded as a refusal of the agent's own provider", async () => {
    ownProvider();
    const voice = await voiceServer(500);
    const dir = writeAgent(entry("ollama", voice.baseUrl));
    applyModelScaffold(AGENT, root, registry());
    const world = await start();
    try {
      await expect(world.handle.admitTurn(VOICE, SPOKEN)).rejects.toThrow(
        "the provider ollama refused voice-model:local: down",
      );
      expect(voice.asked).toHaveLength(1);
      expect(existsSync(join(dir, "provider-refusal.json"))).toBe(false);
    } finally {
      await world.handle.shutdown();
    }
  }, 60_000);

  it("a voice provider that answers leaves the recorded refusal of the agent's own provider as it is", async () => {
    ownProvider(500);
    const voice = await voiceServer();
    const dir = writeAgent(entry("ollama", voice.baseUrl));
    applyModelScaffold(AGENT, root, registry());
    const world = await start();
    const record = () => readFileSync(join(dir, "provider-refusal.json"), "utf8");
    try {
      await expect(world.handle.admitTurn(CHANNEL, "hello")).rejects.toThrow("own-model: down");
      const before = record();
      expect(JSON.parse(before).refusals).toMatchObject([{ model: "own-model" }]);
      await world.handle.admitTurn(VOICE, SPOKEN);
      expect(voice.asked).toHaveLength(2);
      expect(record()).toBe(before);
    } finally {
      await world.handle.shutdown();
    }
  }, 60_000);

  it.each([
    ["in the text to say", () => say(SPOKEN), "reachy_say"],
    [
      "as the name of a tool",
      () => say("It is noon.", SPOKEN),
      "(a name that is no tool of this private session)",
    ],
  ])(
    "a voice turn that repeats what was said, %s, ends, and the log, the error and the trail do not hold it",
    async (_where, answer, name) => {
      ownProvider();
      const voice = await voiceServer(200, undefined, answer);
      writeAgent(entry("room", voice.baseUrl));
      applyModelScaffold(AGENT, root, registry());
      const world = await start();
      try {
        const turn = world.handle.admitTurn(VOICE, SPOKEN);
        const error = await turn.then(
          () => undefined,
          (err: unknown) => err,
        );
        expect(error).toBeInstanceOf(ToolLoopError);
        const line = world.logs.find((text) => text.includes("LOOP BREAKER"));
        expect(line).toContain(`: ${name} (arguments not shown: private session);`);
        expect((error as ToolLoopError).toolName).toBe(name);
        const trail = auditTrail(AGENT).files.flatMap((file) => file.lines);
        expect(trail.filter(({ k }) => k === "tool" || k === "tool.no").length).toBeGreaterThan(1);
        const written = [...world.logs, String(error), JSON.stringify(trail)].join("\n");
        expect(written).not.toContain(SPOKEN);
      } finally {
        await world.handle.shutdown();
      }
    },
    60_000,
  );
});

describe("what a voice turn's request holds (#356)", () => {
  /** One voice turn, with `change` made to models.json before or after the start. */
  async function turnWith(name: string, before: boolean, change: object) {
    const own = ownProvider();
    const voice = await voiceServer();
    writeAgent(entry(name, voice.baseUrl));
    const path = applyModelScaffold(AGENT, root, registry());
    const write = () => {
      const file = JSON.parse(readFileSync(path, "utf8"));
      const [provider] = Object.values(file.providers) as { models: object[] }[];
      Object.assign(provider?.models[0] as object, change);
      writeFileSync(path, JSON.stringify(file));
    };
    if (before) write();
    const world = await start();
    try {
      if (!before) write();
      await world.handle.admitTurn(VOICE, SPOKEN).catch(() => {});
      expect(world.voice()).toHaveLength(1);
    } finally {
      await world.handle.shutdown();
    }
    return [voice.asked.length, own.length];
  }

  const other = { model: "another-model" };
  it.each([
    ["no server when models.json puts another model into it", "ollama", true, other, 0],
    ["no server when models.json puts another model into it", "ollama", false, other, 0],
    ["no server when models.json puts another model into it", "room", true, other, 0],
    ["no server when models.json puts another model into it", "room", false, other, 0],
    ["the voice provider with another setting of models.json", "ollama", true, { top_p: 1 }, 2],
    ["the voice provider with another setting of models.json", "room", true, { top_p: 1 }, 2],
  ])(
    "goes to %s (%s, before the start: %p)",
    async (_, name, before, samplingParams, asked) => {
      expect(await turnWith(name, before, { samplingParams })).toEqual([asked, 0]);
    },
    60_000,
  );

  it.each([
    ["ollama", "voice-model:local", "large:cloud"],
    ["room", "voice-model", "another-model"],
  ])(
    "goes to the configured model only: %s, a switch of the session from %s to %s at the same address",
    async (name, configured, id) => {
      const own = ownProvider();
      const world: { voice?: () => Built[] } = {};
      const switched = async () => {
        const session = world.voice?.()[0]?.session as unknown as {
          model: object;
          setModel(model: object): Promise<void>;
        };
        await session.setModel({ ...session.model, id });
        expect(session.model).toMatchObject({ id });
      };
      const switches: Promise<void>[] = [];
      const voice = await voiceServer(200, () => {
        switches.push(switched());
      });
      writeAgent(entry(name, voice.baseUrl));
      applyModelScaffold(AGENT, root, registry());
      const started = await start();
      world.voice = started.voice;
      try {
        await started.handle.admitTurn(VOICE, SPOKEN).catch(() => {});
        await Promise.all(switches);
        expect(voice.asked.map(({ model }) => model)).toEqual([configured]);
        expect(own).toEqual([]);
      } finally {
        await started.handle.shutdown();
      }
    },
    60_000,
  );

  it.each([
    ["is not repeated after a 503 when HTTP_PROXY was set in between", "HTTP_PROXY", 1],
    ["is not repeated after a 503 when OPENAI_LOG became debug in between", "OPENAI_LOG", 1],
    ["is repeated after a 503 when neither changed", undefined, 3],
  ])(
    "%s",
    async (_title, name, asked) => {
      const own = ownProvider();
      const proxy = await voiceServer();
      const values = { HTTP_PROXY: new URL(proxy.baseUrl).origin, OPENAI_LOG: "debug" };
      const voice = await voiceServer(
        (n) => (n === 1 ? 503 : 200),
        () => {
          if (name !== undefined) process.env[name] = values[name as keyof typeof values];
        },
      );
      writeAgent(entry("repeating", voice.baseUrl));
      applyModelScaffold(AGENT, root, registry());
      const world = await start();
      try {
        const turn = world.handle.admitTurn(VOICE, SPOKEN);
        const answered = await turn.then(
          () => true,
          () => false,
        );
        expect([answered, voice.asked.length]).toEqual([name === undefined, asked]);
        expect([proxy.asked, own]).toEqual([[], []]);
      } finally {
        await world.handle.shutdown();
      }
    },
    60_000,
  );

  it("is not sent once OPENAI_LOG is debug, with which pi's client can print a refusal's plain text", async () => {
    ownProvider();
    const voice = await voiceServer(200, () => {
      process.env.OPENAI_LOG = "debug";
    });
    writeAgent(entry("room", voice.baseUrl));
    applyModelScaffold(AGENT, root, registry());
    const world = await start();
    try {
      await world.handle.admitTurn(VOICE, SPOKEN).catch(() => {});
      expect(voice.asked).toHaveLength(1);
    } finally {
      await world.handle.shutdown();
    }
  }, 60_000);
});

describe("a voice turn and the host's Google policy (#356)", () => {
  it("asks an address that the policy listed when the session was built until the turn ends, and the next voice turn asks nothing", async () => {
    const own = ownProvider();
    const address = "http://192.168.1.20:11434/v1";
    const policy = (lanModelPins: string[]) =>
      writeGooglePolicy(join(root, "host"), basePolicy({ agent: AGENT, lanModelPins }));
    const asked: Asked[] = [];
    const others = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== `${address}/chat/completions`) return others(input, init);
      asked.push(JSON.parse(String(init?.body)));
      policy([]); // the address leaves the list during the turn
      return new Response(voiceAnswer(asked.at(-1) as Asked), {
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof globalThis.fetch;
    writeAgent(entry("ollama", address));
    applyModelScaffold(AGENT, root, registry());
    policy(["192.168.1.20"]);
    const world = await start();
    try {
      await world.handle.admitTurn(VOICE, SPOKEN);
      // Both requests ask for the model with `:local`.
      expect(asked.map(({ model }) => model)).toEqual(["voice-model:local", "voice-model:local"]);
      const next = world.handle.admitTurn({ ...VOICE, utteranceId: "utt_2" }, SPOKEN);
      await expect(next).rejects.toThrow("is not loopback or a host-ratified address");
      expect([asked.length, own.length]).toEqual([2, 0]);
    } finally {
      await world.handle.shutdown();
    }
  }, 60_000);
});

describe("voice.provider at the start (#356)", () => {
  /** What the start says, and how many sessions it built. */
  async function startOf(voice: string[], own?: string[]) {
    writeAgent(voice, own);
    let sessions = 0;
    const handle = await startPersistent({
      name: AGENT,
      agentsRoot: root,
      hostRoot: join(root, "host"),
      registry: registry(),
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

  it.each([
    [
      "an unknown key",
      [...entry("ollama"), "    window: 1"],
      'voice.provider: unknown key "window" — supported keys are name, model, context_window, base_url.',
    ],
    [
      "no name",
      ["  provider:", "    model: m", "    context_window: 65536"],
      'voice.provider: needs a "name" (the provider of voice turns).',
    ],
    [
      "no model",
      ["  provider:", "    name: ollama", "    context_window: 65536"],
      'voice.provider: needs a "model" (the model id to run on ollama).',
    ],
    [
      "no window",
      ["  provider:", "    name: ollama", "    model: m"],
      'voice.provider: needs a "context_window" (the tokens ollama/m may hold).',
    ],
    [
      "an Ollama cloud model",
      entry("ollama", undefined, "large:cloud"),
      'voice.provider: "model" must not be an Ollama cloud model such as "name:cloud".',
    ],
    [
      "an Ollama cloud model with a size, on a row of the operator",
      entry("room", undefined, "team/large:31b-Cloud"),
      'voice.provider: "model" must not be an Ollama cloud model such as "name:cloud".',
    ],
    [
      "a name alone",
      ["  provider: ollama"],
      "voice.provider: must be a mapping with name, model and context_window.",
    ],
    [
      "no value",
      ["  provider:"],
      "voice.provider: must be a mapping with name, model and context_window.",
    ],
  ])("refuses %s, with the line of the key", async (_title, voice, said) => {
    // The second file has a line more above the block.
    for (const own of [OWN_PROVIDER, [...OWN_PROVIDER, "  # a comment"]]) {
      const start = await startOf(voice, own);
      const yaml = readFileSync(join(root, AGENT, "bob.yaml"), "utf8").split("\n");
      const line = yaml.findIndex((text) => text.startsWith("  provider:")) + 1;
      expect(start).toEqual({
        said: expect.stringContaining(`bob.yaml "voice:" block, line ${line}: ${said}`),
        sessions: 0,
      });
    }
  });

  const NOT_LOCAL = "is not loopback or a host-ratified address";
  it.each([
    ["a hosted provider", entry("anthropic"), 'provider row "anthropic" has no endpoint bob bound'],
    ["a hosted provider with a key", entry("openrouter"), `"openrouter" ${NOT_LOCAL}`],
    [
      "a provider with a key on this machine",
      entry("keyed-loopback"),
      "is env-authenticated; only a keyless row serves a private session",
    ],
    ["ollama's own localhost", entry("ollama"), `"ollama" ${NOT_LOCAL}`],
    [
      "another machine's address",
      entry("ollama", "http://192.168.1.20:11434/v1"),
      `"ollama" ${NOT_LOCAL}`,
    ],
  ])("refuses %s in the guard's words, and names the setting", async (_title, voice, said) => {
    const start = await startOf(voice);
    expect(start.said).toStartWith("bob: voice.provider: ");
    expect(start.said).toContain(said);
    expect(start.said).toContain("base_url: http://127.0.0.1:11434/v1");
    expect(start.sessions).toBe(0);
  });

  it.each([
    ["HTTP_PROXY", "http://127.0.0.1:1", "the proxy variable HTTP_PROXY is set"],
    ["OPENAI_LOG", " debug", "OPENAI_LOG is debug"],
  ])("refuses while %s is %s, as the guard does", async (name, value, said) => {
    process.env[name] = value;
    const start = await startOf(entry("ollama", "http://127.0.0.1:11434/v1"));
    expect(start.said).toContain(`bob: voice.provider: ${said} in this process`);
    expect(start.sessions).toBe(0);
  });

  it("asks for an Ollama model with `:local`, once, and for another server's as it is written", () => {
    const model = (name: string, id: string) =>
      readVoiceProvider(["voice:", ...entry(name, undefined, id)].join("\n"), registry())?.model;
    expect(model("ollama", "m:12b")).toBe("m:12b:local");
    expect(model("ollama-newton", "m")).toBe("m:local");
    expect(model("ollama-newton", "m:local")).toBe("m:local");
    expect(model("ollama", "m:Local")).toBe("m:Local");
    expect(model("room", "m")).toBe("m");
  });

  it("takes an address as the URL that it is: 127.1 is 127.0.0.1", async () => {
    const voice = entry("ollama", "http://127.1:11434/v1");
    writeAgent(voice);
    const models = readFileSync(applyModelScaffold(AGENT, root, registry()), "utf8");
    expect(JSON.parse(models).providers.ollama.baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect((await startOf(voice)).said).toBe("started");
  });

  it("starts with ollama at 127.0.0.1 once `bob models` has written its model", async () => {
    const voice = entry("ollama", "http://127.0.0.1:11434/v1");
    const before = await startOf(voice);
    expect(before.said).toContain(
      `bob: voice.provider: pi finds no model "voice-model:local" of provider "ollama" with the API openai-completions at http://127.0.0.1:11434/v1. Remedy: check the model id and run bob models ${AGENT}.`,
    );
    expect(before.sessions).toBe(0);
    applyModelScaffold(AGENT, root, registry());
    expect(await startOf(voice)).toEqual({ said: "started", sessions: 1 });
  });

  it("starts with a model that pi knows itself, when models.json gives its provider the address", async () => {
    const voice = entry("known-to-pi", undefined, "openai/gpt-oss-120b");
    const startAt = (baseUrl: string) => {
      const file = join(writeAgent(voice), ".pi-agent", "models.json");
      writeFileSync(file, JSON.stringify({ providers: { groq: { baseUrl } } }));
      return startOf(voice);
    };
    expect((await startAt("http://127.0.0.1:11435/v1")).said).toContain(
      `of provider "groq" with the API openai-completions at http://127.0.0.1:11434/v1. Remedy: give voice.provider a base_url and run bob models ${AGENT}.`,
    );
    expect((await startAt("http://127.0.0.1:11434/v1")).said).toBe("started");
  });

  it.each(["undeclared", "fixed"])(
    "says to add the model to models.json by hand for a provider that `bob models` does not write: %s; and starts once it is there with the right API",
    async (name) => {
      const voice = entry(name);
      const missing = expect.stringContaining(
        `bob: voice.provider: pi finds no model "voice-model" of provider "${name}-runtime" with the API openai-completions at http://127.0.0.1:11434/v1. Remedy: add it to .pi-agent/models.json in the agent's folder; bob models does not write a model for this provider.`,
      );
      expect((await startOf(voice)).said).toEqual(missing);
      const models = [{ id: "voice-model" }];
      const baseUrl = "http://127.0.0.1:11434/v1";
      const startWith = (api: string) => {
        const file = join(writeAgent(voice), ".pi-agent", "models.json");
        const provider = { baseUrl, api, apiKey: "none", models };
        writeFileSync(file, JSON.stringify({ providers: { [`${name}-runtime`]: provider } }));
        return startOf(voice);
      };
      expect((await startWith("openai-responses")).said).toEqual(missing);
      expect((await startWith("openai-completions")).said).toBe("started");
    },
  );

  it("starts with an address in the private network that the host's Google policy lists", async () => {
    const voice = entry("ollama", "http://192.168.1.20:11434/v1");
    writeAgent(voice);
    applyModelScaffold(AGENT, root, registry());
    expect((await startOf(voice)).said).toContain(NOT_LOCAL);
    writeGooglePolicy(join(root, "host"), basePolicy({ agent: AGENT }));
    expect((await startOf(voice)).said).toBe("started");
  });

  it("refuses when the own provider's stored key is a variable, which a voice session can remove", async () => {
    const voice = entry("ollama", "http://127.0.0.1:11434/v1");
    const own = ["  name: openai", "  model: gpt-5.6-sol", "  context_window: 200000"];
    writeAgent(voice, own);
    applyModelScaffold(AGENT, root, registry());
    const store = (key: string) =>
      writeFileSync(
        join(root, AGENT, ".pi-agent", "auth.json"),
        JSON.stringify({ openai: { type: "api_key", key } }),
      );
    store("$OPENAI_API_KEY");
    expect((await startOf(voice, own)).said).toBe(
      `bob: provider: the stored key for openai refers to an environment variable, which bob does not support with voice.provider. Remedy: store the key itself with bob login ${AGENT} openai.`,
    );
    store("sk-fixture");
    expect((await startOf(voice, own)).said).toBe("started");
  });

  it("`bob login` and `bob logout` take a voice provider that the operator's registry adds, so that remedy can be followed", async () => {
    const voice = entry("room", "http://127.0.0.1:11434/v1");
    const own = ["  name: openai", "  model: gpt-5.6-sol", "  context_window: 200000"];
    writeAgent(voice, own);
    applyModelScaffold(AGENT, root, registry());
    const auth = join(root, AGENT, ".pi-agent", "auth.json");
    const store = (stored: object) => writeFileSync(auth, JSON.stringify(stored), { mode: 0o600 });
    store({ openai: { type: "api_key", key: "$OPENAI_API_KEY" } });
    expect((await startOf(voice, own)).said).toContain(`with bob login ${AGENT} openai.`);
    // The command, up to the point where it needs a terminal. It reads the operator's file itself.
    const host = join(root, ".config", "bob");
    mkdirSync(host, { recursive: true });
    writeFileSync(join(host, "providers.yaml"), REGISTRY_YAML);
    const cli = join(import.meta.dir, "../../dist/cli.js");
    for (const [verb, ...named] of [["login", "openai"], ["logout"]] as const) {
      let said = "";
      try {
        spawnNode([cli, verb, AGENT, ...named, "--agents-root", root], {
          env: { ...process.env, HOME: root },
        });
      } catch (err) {
        said = (err as SpawnError).stdout;
      }
      expect(said).toStartWith(`bob ${verb}: pi's /${verb} flow is interactive`);
    }
    // The same with a terminal, and pi replaced by what it leaves in the store.
    const pi = (after: object): LoginDeps => ({
      agentsRoot: root,
      registry: registry(),
      piBin: "pi",
      stdinIsTTY: true,
      stdoutIsTTY: true,
      out: () => {},
      err: () => {},
      spawnFn: (() => {
        store(after);
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", 0, null));
        return child;
      }) as unknown as typeof spawn,
    });
    const stored = { openai: { type: "api_key", key: "sk-fixture" } };
    expect(await runLogin({ name: AGENT, provider: "openai", ...pi(stored) })).toBe(0);
    expect((await startOf(voice, own)).said).toBe("started");
    expect(await runLogout({ name: AGENT, ...pi({}) })).toBe(0);
  }, 30_000);

  it("refuses a voice block that is not a mapping, and an unknown key in it, with the line", () => {
    const keys = "wakeName, capture, provider.";
    for (const above of [0, 2]) {
      const read = (voice: string) => () =>
        readVoiceProvider(`${"# a line\n".repeat(above)}${voice}`);
      for (const value of [" jarvis", " [capture]", " null", " ~", "\n  null"]) {
        expect(read(`voice:${value}\n`), value).toThrow(
          `bob.yaml "voice:" block, line ${above + 1}: must be a mapping with the keys ${keys}`,
        );
      }
      for (const key of ["bogus", "provider.model", '"bogus"']) {
        expect(read(`voice:\n  capture: false\n  ${key}: 1\n`), key).toThrow(
          `bob.yaml "voice:" block, line ${above + 3}: unknown key "${key.replaceAll('"', "")}" — supported keys are ${keys}`,
        );
      }
      // `provider` has a key of the same name.
      expect(read(["voice:", ...entry("ollama"), "  model: m\n"].join("\n"))).toThrow(
        `bob.yaml "voice:" block, line ${above + 6}: unknown key "model" — supported keys are ${keys}`,
      );
      expect(read("voice:\n  wakeName: jarvis\n  'provider': ollama\n")).toThrow(
        `bob.yaml "voice:" block, line ${above + 3}: voice.provider: must be a mapping with name`,
      );
      // Nothing under `voice:` is no setting, as without the block.
      expect(read("voice:\n")()).toBeUndefined();
      expect(read("voice: # later\n  # wakeName: jarvis\nagent:\n  id: a\n")()).toBeUndefined();
    }
  });

  it("refuses a voice key in quotes with its line, in the reader and at the start; with a BOM before it the key counts", async () => {
    const remedy = "write this key without quotes, at the start of a line.";
    const block = entry("ollama", undefined, "m").join("\n");
    for (const [key, before] of [
      ['"voice"', ""],
      ["'voice'", ""],
      // Another key that begins with the same letters and a colon.
      ['"voice"', "voice:old: false\n"],
      ["'voice'", "voice:old: false\n"],
    ]) {
      expect(() => readVoiceProvider(`agent:\n  id: a\n${key}:\n${block}\n`)).toThrow(
        `bob.yaml "voice:" block, line 3: ${remedy}`,
      );
      writeAgent(entry("ollama", "http://127.0.0.1:11434/v1"));
      const path = join(root, AGENT, "bob.yaml");
      const text = readFileSync(path, "utf8");
      const voice = /^voice:\n(?: .*\n?)*/m.exec(text)?.[0] ?? "";
      writeFileSync(path, `${before}${voice.replace("voice", key)}\n${text.replace(voice, "")}`);
      const refusal = `bob.yaml "voice:" block, line ${before === "" ? 1 : 2}: ${remedy}`;
      await expect(start()).rejects.toThrow(refusal);
    }
    expect(() => readVoiceProvider(`"voice":\n  "": 1\n${block}\n`)).toThrow("line 1: write this");
    expect(readVoiceProvider("voice:old: false\n")).toBeUndefined();
    expect(() => readVoiceProvider("voice:old: false\nvoice: 1\n")).toThrow("line 2: must be a");
    // Not at the start of its line; and a file that is no YAML, in which YAML sees no such key.
    expect(() => readVoiceProvider("  agent:\n    id: a\n  voice:\n    capture: false\n")).toThrow(
      `line 3: ${remedy}`,
    );
    expect(() => readVoiceProvider('agent: "a\nvoice:\n  capture: false\n')).toThrow();
    expect(readVoiceProvider(`\uFEFFvoice:\n${block}\n`, registry())?.model).toBe("m:local");
    expect(() => readVoiceProvider("\uFEFFvoice: 1\n")).toThrow("line 1: must be a mapping");
  });

  it("starts with the README's example", async () => {
    const readme = readFileSync(join(import.meta.dir, "../../README.md"), "utf8");
    const example = /The model of a voice turn[\s\S]*?```yaml\n([\s\S]*?)```/;
    const [block, name, ...provider] = (example.exec(readme)?.[1] ?? "").trimEnd().split("\n");
    expect([block, name, provider[0]]).toEqual(["voice:", "  wakeName: jarvis", "  provider:"]);
    writeAgent(provider);
    applyModelScaffold(AGENT, root, registry());
    expect((await startOf(provider)).said).toBe("started");
  });
});

describe("bob models writes the voice provider's model (#356)", () => {
  const LOCAL = "http://127.0.0.1:11434/v1";
  // bob asks Ollama for the voice model with `:local`: only then can it be one of these.
  const OLLAMA = ["  name: ollama", "  model: own-model:local", "  context_window: 65536"];
  const OTHER = ["  models:", "    - id: other:local", "      context_window: 65536"];
  const FALLBACK = [
    "  fallbacks:",
    "    - name: ollama",
    "      model: spare:local",
    "      context_window: 65536",
  ];
  const scaffold = () =>
    JSON.parse(readFileSync(applyModelScaffold(AGENT, root, registry()), "utf8")).providers;

  /** The address that pi reads for each of `ids` on ollama. */
  const addresses = async (...ids: string[]) => {
    const piDir = join(root, AGENT, ".pi-agent");
    const models = await ModelRuntime.create({
      authPath: join(piDir, "auth.json"),
      modelsPath: join(piDir, "models.json"),
    });
    return ids.map((id) => models.getModel("ollama", id)?.baseUrl);
  };

  it("adds the voice model without a change to the provider's address, and pi reads both", async () => {
    writeAgent(entry("ollama", LOCAL), OLLAMA);
    const own = { baseUrl: "http://localhost:11434/v1", api: "openai-completions" };
    writeFileSync(
      join(root, AGENT, ".pi-agent", "models.json"),
      JSON.stringify({ providers: { ollama: { ...own, models: [{ id: "own-model:local" }] } } }),
    );
    const { ollama } = scaffold();
    expect(ollama).toMatchObject(own);
    expect(ollama.models).toEqual([
      { id: "own-model:local" },
      expect.objectContaining({ id: "voice-model:local", contextWindow: 65536, baseUrl: LOCAL }),
    ]);
    expect(await addresses("own-model:local", "voice-model:local")).toEqual([own.baseUrl, LOCAL]);
  });

  it("leaves the provider the address that the provider block gives it, which a model without one of its own takes", async () => {
    const block = "http://127.0.0.1:1234/v1";
    writeAgent(entry("ollama", LOCAL), [...OLLAMA, `  base_url: ${block}`]);
    const before = { baseUrl: "http://127.0.0.1:7777/v1", models: [{ id: "third:local" }] };
    writeFileSync(
      join(root, AGENT, ".pi-agent", "models.json"),
      JSON.stringify({ providers: { ollama: { ...before, api: "openai-completions" } } }),
    );
    expect(scaffold().ollama.baseUrl).toBe(block);
    expect(await addresses("third:local", "own-model:local", "voice-model:local")).toEqual([
      block,
      block,
      LOCAL,
    ]);
  });

  it("changes only the list of models of a provider that models.json has, so the agent's own model keeps its address and the agent starts", async () => {
    writeAgent(entry("ollama", LOCAL), OLLAMA);
    // Without an address of its own, the second model takes the first one's.
    const models = [
      { id: "first:local", baseUrl: "http://localhost:11434/v1" },
      { id: "own-model:local" },
    ];
    const before = { api: "openai-completions", models };
    writeFileSync(
      join(root, AGENT, ".pi-agent", "models.json"),
      JSON.stringify({ providers: { ollama: before } }),
    );
    const { ollama } = scaffold();
    const added = expect.objectContaining({ id: "voice-model:local", baseUrl: LOCAL });
    expect(ollama).toEqual({ ...before, models: [...models, added] });
    expect(await addresses("first:local", "own-model:local", "voice-model:local")).toEqual([
      "http://localhost:11434/v1",
      "http://localhost:11434/v1",
      LOCAL,
    ]);
    const { handle } = await start();
    await handle.shutdown();
  }, 30_000);

  it("refuses another address for the voice model when another model takes its address", async () => {
    writeAgent(entry("ollama", LOCAL), OLLAMA);
    const path = join(root, AGENT, ".pi-agent", "models.json");
    const old = "http://localhost:11434/v1";
    const write = (models: object[], baseUrl?: string) => {
      const ollama = { api: "openai-completions", baseUrl, models };
      const text = JSON.stringify({ providers: { ollama } });
      writeFileSync(path, text);
      return text;
    };
    const voice = { id: "voice-model:local", baseUrl: old };
    const own = { id: "own-model:local" };
    const before = write([voice, own]);
    expect(await addresses(own.id)).toEqual([old]);
    expect(scaffold).toThrow(
      `bob models: ${path} has models of ollama without a baseUrl, which can take the address of its first model. That is the voice model, and bob.yaml gives it another address. Give each of them a baseUrl there, then run the command again.`,
    );
    expect(readFileSync(path, "utf8")).toBe(before);

    const accepted: [object[], string | undefined, string][] = [
      [[voice, { ...own, baseUrl: old }], undefined, old],
      [[{ id: "first:local", baseUrl: old }, own, voice], undefined, old],
      [[voice, own], old, old],
      [[{ ...voice, baseUrl: LOCAL }, own], undefined, LOCAL],
      // pi refuses this list: no model in it has an address.
      [[{ id: voice.id }, own], undefined, LOCAL],
    ];
    for (const [models, provider, address] of accepted) {
      write(models, provider);
      scaffold();
      expect(await addresses(own.id, voice.id)).toEqual([address, LOCAL]);
    }

    // The same list, when the address is that of the agent's own model: as before.
    writeAgent([], [...OLLAMA, `  base_url: ${LOCAL}`]);
    write([{ id: own.id, baseUrl: old }, { id: "other:local" }]);
    scaffold();
    expect(await addresses(own.id, "other:local")).toEqual([LOCAL, LOCAL]);
  });

  it("refuses a voice entry with a base_url whose provider declares no API, and writes nothing; without a voice base_url only the agent's own model is written here", () => {
    const own = [...OLLAMA, `  base_url: ${LOCAL}`];
    const file = join(writeAgent(entry("undeclared", LOCAL), own), ".pi-agent", "models.json");
    writeFileSync(file, "{}");
    expect(scaffold).toThrow("declares no supported API");
    expect(readFileSync(file, "utf8")).toBe("{}");
    writeAgent(entry("undeclared"), own);
    expect(Object.keys(scaffold())).toEqual(["ollama"]);
  });

  it("refuses a model that provider.models names at another address, also when its id is `__proto__`", () => {
    const own = ["  name: room", ...OLLAMA.slice(1), "  base_url: http://127.0.0.2/v1"];
    const other = ["  models:", "    - id: __proto__", "      context_window: 65536"];
    writeAgent(entry("room", LOCAL, "__proto__"), [...own, ...other]);
    expect(scaffold).toThrow(
      "bob models: voice.provider names a model that the provider block names too",
    );
  });

  it.each([
    ["the agent's own", "own-model:local", OLLAMA],
    ["one of provider.models", "other:local", [...OLLAMA, ...OTHER]],
    [
      "a fallback's",
      "spare:local",
      [...OWN_PROVIDER, ...FALLBACK, "      base_url: http://127.0.0.2/v1"],
    ],
    ["a fallback's, at its row's address", "spare:local", [...OWN_PROVIDER, ...FALLBACK]],
  ])("refuses a model that is %s at another address, and writes nothing", (_, model, own) => {
    writeAgent(entry("ollama", LOCAL, model), own);
    expect(scaffold).toThrow(
      "bob models: voice.provider names a model that the provider block names too",
    );
    expect(existsSync(join(root, AGENT, ".pi-agent", "models.json"))).toBe(false);
  });

  it("refuses a model whose address bob.yaml and the registry do not tell, also when models.json has it", () => {
    writeAgent(entry("omlx", LOCAL, "own-model:local"), ["  name: omlx", ...OLLAMA.slice(1)]);
    const path = join(root, AGENT, ".pi-agent", "models.json");
    const before = JSON.stringify({
      providers: { omlx: { baseUrl: LOCAL, models: [{ id: "own-model:local" }] } },
    });
    writeFileSync(path, before);
    expect(scaffold).toThrow(
      "bob.yaml and the provider registry do not give both the same address; models.json holds one address for a model. Give both the same base_url.",
    );
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("compares the provider and the model id that pi gets: the same id on two providers, and an id that differs by `:local`, are two models", async () => {
    const elsewhere = `  base_url: http://127.0.0.2/v1`;
    const ids = (provider: { models: { id: string }[] }) => provider.models.map(({ id }) => id);
    writeAgent(entry("room", LOCAL, "shared:local"), [
      "  name: ollama",
      "  model: shared:local",
      "  context_window: 65536",
      elsewhere,
    ]);
    const two = scaffold();
    expect([ids(two.ollama), ids(two["room-runtime"])]).toEqual([
      ["shared:local"],
      ["shared:local"],
    ]);
    writeAgent(entry("ollama", LOCAL, "shared"), [
      "  name: ollama",
      "  model: shared",
      "  context_window: 65536",
      elsewhere,
    ]);
    scaffold();
    expect(await addresses("shared", "shared:local")).toEqual(["http://127.0.0.2/v1", LOCAL]);
  });

  it("takes a model that the provider block names at the same address, and another model of a fallback", () => {
    writeAgent(entry("ollama", LOCAL, "own-model:local"), [...OLLAMA, `  base_url: ${LOCAL}`]);
    expect(scaffold().ollama.models).toHaveLength(1);
    // `room` without a base_url is at its row's address.
    const room = [OLLAMA[0]?.replace("ollama", "room") ?? "", ...OLLAMA.slice(1)];
    writeAgent(entry("room", LOCAL, "own-model:local"), room);
    expect(scaffold()["room-runtime"].models).toHaveLength(1);
    writeAgent(entry("ollama", LOCAL, "own-model:local"));
    expect(scaffold().ollama.models).toHaveLength(1);
    const fallback = [...OWN_PROVIDER, ...FALLBACK, `      base_url: ${LOCAL}`];
    writeAgent(entry("ollama", LOCAL, "spare:local"), fallback);
    expect(scaffold().ollama.models).toHaveLength(2);
    writeAgent(entry("ollama", LOCAL), fallback);
    expect(scaffold().ollama.models).toHaveLength(3);
  });

  it("takes a fallback's model at the address of its row", () => {
    const room = FALLBACK.map((line) => line.replace("ollama", "room"));
    writeAgent(entry("room", LOCAL, "spare:local"), [...OWN_PROVIDER, ...room]);
    expect(scaffold()["room-runtime"].models).toHaveLength(1);
  });
});
