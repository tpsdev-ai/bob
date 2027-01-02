// bob#356: from the sidecar's `transcript` line to the `say` that answers it, for an agent with
// `voice.capture: true` in bob.yaml, and for the same agent with it off.
//
// Real: bob.yaml on disk, bob's loader, startPersistent with its own session factory, pi, the
// built reachy extension and bob's Flair client. The runtime comes from the build as well, so
// that the extension and the runtime share their modules. Not real: the sidecar, a UNIX socket
// that this file serves; the models, a stubbed fetch; Flair (flair-double.ts); and bob's
// monotonic clock, which the test moves on instead of waiting. No shipped role allows
// reachy_say, so the factory seam adds it to the resident session's tools.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
// `bun run build` runs before this lane.
import { applyModelScaffold } from "../../../dist/shell/models.js";
import { defaultPersistentFactory, startPersistent } from "../../../dist/shell/persistent.js";
import { loadProviderRegistry } from "../../../dist/shell/provider-registry.js";
import { runAudit } from "../../../dist/shell/trail/audit.js";
import { ROOMS } from "../../../src/shell/rooms.js";
import type { RunSessionConfig } from "../../../src/shell/run.js";
import { type FlairDouble, startFlairDouble } from "./flair-double.js";
import { AFTER_CONNECT_MS, TEST_SIDECAR_VERSION } from "./handshake.js";

const AGENT = "listener";
const OWN = "https://own.example/v1";
const VOICE = "http://127.0.0.1:9/v1";
const KEY = "BOB_PROVIDER_OWN_KEY";
const REGISTRY_YAML = `version: 1
providers:
  - id: own
    aliases: []
    runtime: own-runtime
    auth: bob/env
    endpoint: ${OWN}
    api: openai-completions
`;
const WAKE_PIN = "a".repeat(64);
const STT_PIN = "b".repeat(64);
const QUESTION = "what time is it";
const ANSWER = "It is noon.";
const SECOND_QUESTION = "and when is the standup";
const FAILURE = "the model is not loaded";
const ENV_KEYS = [KEY, "BOB_PERSISTENT", "BOB_CAP_REACHY", "BOB_CAP_FLAIR"];

let root: string;
let flair: FlairDouble;
let savedEnv: Array<[string, string | undefined]>;
const servers: Server[] = [];
const realFetch = globalThis.fetch;
const realNow = performance.now;
/** How far bob's monotonic clock is ahead. */
let ahead: number;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "rvc356-")); // short: the socket is in it
  savedEnv = ENV_KEYS.map((key) => [key, process.env[key]]);
  process.env[KEY] = "sk-fixture-own-NOT-A-SECRET";
  ahead = 0;
  performance.now = () => realNow.call(performance) + ahead;
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(
    join(root, "flair.key"),
    privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  );
  flair = await startFlairDouble({ [AGENT]: privateKey }, { bootstrap: "notes" });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  performance.now = realNow;
  for (const server of servers.splice(0)) server.close();
  flair.close();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

async function until(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; !cond(); i++) {
    if (i > 1_000) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface Command {
  command: string;
  args: Record<string, unknown>;
}

/** A sidecar with healthy ears when bob asks for capture; it plays each `say` at once. */
async function startSidecar(path: string) {
  const commands: Command[] = [];
  let link: Socket | undefined;
  const send = (line: object) => link?.write(`${JSON.stringify(line)}\n`);
  const server = createServer((socket) => {
    link = socket;
    createInterface({ input: socket }).on("line", (text) => {
      const command = JSON.parse(text) as Command;
      commands.push(command);
      const { capture, generation, profile, protocol, wakeName, playbackId } = command.args;
      if (command.command === "configure") {
        send({
          type: "health",
          ...{ protocol, profile, generation, wakeName, capture },
          version: TEST_SIDECAR_VERSION,
          muted: false,
          ok: true,
          mode: capture ? "trained" : "off",
          trainedPhrase: capture ? wakeName : null,
          modelHash: capture ? WAKE_PIN : null,
          ears: {
            state: capture ? "listening" : "off",
            code: null,
            sttModelHash: capture ? STT_PIN : null,
          },
        });
      } else if (command.command === "say") {
        for (const phase of ["started", "ended"]) send({ type: "playback", playbackId, phase });
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, () => resolve()));
  return {
    commands,
    hear: (text: string) =>
      send({ type: "transcript", text, ts: new Date().toISOString(), wakeHeard: true }),
  };
}

const sse = (delta: object, finish: string) =>
  `data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`;

/** The models. The voice model says ANSWER to the first question and fails at the second, with
 *  the question in its error. Returns each request by its address. */
function stubModels() {
  const asked: Array<{ url: string; body: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = String(init?.body ?? "");
    asked.push({ url, body });
    if (url === `${OWN}/chat/completions`) return new Response(sse({ content: "noted" }, "stop"));
    if (url !== `${VOICE}/chat/completions`) return realFetch(input, init);
    if (body.includes(SECOND_QUESTION))
      return new Response(`${FAILURE}: ${SECOND_QUESTION}`, { status: 500 });
    const call = { name: "reachy_say", arguments: JSON.stringify({ text: ANSWER }) };
    const calls = [{ index: 0, id: "c1", type: "function", function: call }];
    return new Response(
      body.includes('"role":"tool"')
        ? sse({ content: "done" }, "stop")
        : sse({ tool_calls: calls }, "tool_calls"),
    );
  }) as typeof globalThis.fetch;
  return asked;
}

/** The agent on disk and running, past the wait after its connection to the sidecar. */
async function start(voice: string[]) {
  const agentsRoot = join(root, "agents");
  const dir = join(agentsRoot, AGENT);
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"));
  const socket = join(root, "v.sock");
  writeFileSync(
    join(dir, "bob.yaml"),
    `agent:
  id: ${AGENT}
  role: reviewer
provider:
  name: own
  model: own-model
  context_window: 200000
capabilities: [flair, reachy]
flair:
  url: ${flair.url}
  agentId: ${AGENT}
  keyFile: ${join(root, "flair.key")}
reachy:
  socket: ${socket}
  sidecarVersion: ${TEST_SIDECAR_VERSION}
  wakeModelSha256: ${WAKE_PIN}
  sttModelSha256: ${STT_PIN}
voice:
${voice.map((line) => `  ${line}\n`).join("")}  provider:
    name: ollama
    model: voice-model
    context_window: 65536
    base_url: ${VOICE}
tools:
  allow: [read]
`,
  );
  const path = join(root, "providers.yaml");
  writeFileSync(path, REGISTRY_YAML);
  const registry = loadProviderRegistry({ path });
  applyModelScaffold(AGENT, agentsRoot, registry);
  const room = await startSidecar(socket);
  const asked = stubModels();
  const logs: string[] = [];
  const stderr = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logs.push(args.join(" "));
  });
  const factory = defaultPersistentFactory(registry);
  const voiceTurns = { begun: 0, ended: 0 };
  const handle = await startPersistent({
    name: AGENT,
    agentsRoot,
    hostRoot: join(root, "host"),
    registry,
    installSignalHandlers: false,
    log: () => {},
    sessionFactory: async (config: RunSessionConfig) => {
      if (config.persistent === true) config.tools = [...config.tools, "reachy_say"];
      const session = await factory(config);
      if (config.voiceSpeech === undefined) return session;
      voiceTurns.begun += 1;
      const dispose = session.dispose.bind(session);
      session.dispose = () => {
        voiceTurns.ended += 1;
        dispose();
      };
      return session;
    },
  });
  const logged = (text: string) => until(text, () => logs.some((line) => line.includes(text)));
  await logged("reachy: sidecar link ready");
  ahead += AFTER_CONNECT_MS + 1;
  return {
    room,
    asked: (url: string) => asked.filter((request) => request.url.startsWith(url)),
    everyone: () => [...new Set(asked.map((request) => new URL(request.url).origin))].sort(),
    logged,
    voiceTurns,
    async stop() {
      await handle.shutdown();
      stderr.mockRestore();
    },
  };
}

describe("voice.capture from bob.yaml to the sidecar and back (#356)", () => {
  it("on: a transcript with the name is one voice turn on the voice provider, its say goes to the same sidecar, and the records in Flair hold no words and no error", async () => {
    const world = await start(["capture: true"]);
    try {
      const says = () => world.room.commands.filter(({ command }) => command === "say");
      expect(world.room.commands.map(({ command, args }) => [command, args.capture])).toEqual([
        ["configure", true],
      ]);
      world.room.hear(`Jarvis, ${QUESTION}`);
      await until("the say", () => says().length === 1);
      expect(says()[0]?.args.text).toBe(ANSWER);
      await until("the end of the turn", () => world.voiceTurns.ended === 1);
      expect(world.voiceTurns.begun).toBe(1);
      expect(world.asked(VOICE)).toHaveLength(2);
      expect(world.asked(VOICE)[0]?.body).toContain(QUESTION);
      expect(world.asked(VOICE)[0]?.body).toContain(ROOMS.voice.told as string);
      const report: string[] = [];
      runAudit({ agent: AGENT, write: (line) => report.push(line) });
      const turns = report.filter((line) => line.includes("turn voice: ok"));
      expect(turns.map((line) => line.includes("reachy_say 1"))).toEqual([true]);

      // bob has the end of the playback once it drops the line that comes after it.
      world.room.hear("a chair");
      await world.logged("reachy: dropped a");
      ahead += 60_001; // one voice turn in a minute
      world.room.hear(`Jarvis, ${SECOND_QUESTION}`);
      await until("the refusal", () => flair.audits.length === 2);
      expect(world.asked(VOICE)).toHaveLength(3);
      expect(says()).toHaveLength(1);
      expect(flair.audits.map(({ kind, summary }) => [kind, summary])).toEqual([
        ["reachy.say", "admitted say (confidence 1)"],
        ["reachy.refused", "refused voice: VOICE_ADMISSION_FAILED"],
      ]);
      const records = JSON.stringify(flair.memories);
      for (const words of [QUESTION, ANSWER, SECOND_QUESTION, FAILURE])
        expect(records).not.toContain(words);
      // Nobody else was asked anything: not the agent's own provider, and no other Flair.
      expect(world.everyone()).toEqual([new URL(VOICE).origin, flair.url].sort());
    } finally {
      await world.stop();
    }
  }, 60_000);

  it.each([
    ["off", ["capture: false"]],
    ["absent", []],
  ])(
    "%s: the same transcript from the same sidecar is no turn",
    async (_title, voice) => {
      const world = await start(voice);
      try {
        expect(world.room.commands.map(({ command, args }) => [command, args.capture])).toEqual([
          ["configure", false],
        ]);
        world.room.hear(`Jarvis, ${QUESTION}`);
        await world.logged("reachy: dropped a transcript (CAPTURE_OFF)");
        expect(world.room.commands).toHaveLength(1);
        expect(world.voiceTurns.begun).toBe(0);
        expect(world.everyone()).toEqual([flair.url]); // the bootstrap of the resident session
        expect(flair.audits).toEqual([]);
      } finally {
        await world.stop();
      }
    },
    60_000,
  );
});
