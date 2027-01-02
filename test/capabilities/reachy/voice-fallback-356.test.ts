// bob#356 — an agent with the `reachy` capability starts with `provider.fallbacks`,
// and a turn that runs on a listed fallback speaks with `reachy_say` through the
// ONE sidecar link, the one the resident session opened.
//
// Real: startPersistent, the persistent runtime's own session factory, the BUILT
// reachy extension loaded in the resident session and in the session of each turn,
// a sidecar PROCESS on a real UNIX socket, and the primary, the listed fallback and
// `voice.provider` as local HTTP servers (as provider-switch-579 does). Not
// production: the models answer from a script, the sidecar is driven by the test,
// and Flair is flair-double.ts.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initAgent } from "../../../dist/shell/init.js";
import { applyModelScaffold } from "../../../dist/shell/models.js";
import {
  defaultPersistentFactory,
  type PersistentHandle,
  startPersistent,
} from "../../../dist/shell/persistent.js";
import { ProviderRefusedError } from "../../../dist/shell/provider-refusal.js";
import {
  loadProviderRegistry,
  type ProviderRegistry,
} from "../../../dist/shell/provider-registry.js";
import type { RunSession, RunSessionConfig } from "../../../src/shell/run.js";
import { type FlairDouble, startFlairDouble } from "./flair-double.js";
import { must, TEST_SIDECAR_VERSION } from "./handshake.js";

const REPO = join(import.meta.dirname, "..", "..", "..");
const DRIVEN = join(REPO, "test", "fixtures", "reachy-stub", "driven-sidecar.py");

const AGENT = "agent-voice";
const PRIMARY = "agent-a";
const SECOND = "agent-b";
const PRIMARY_MODEL = "model-a";
const SECOND_MODEL = "model-b";
const VOICE_MODEL = "voice-model";
const CONTEXT_WINDOW = 65_536;
const JOB = "standup";

const JOB_PROMPT = "JOB-PROMPT-6640: announce the standup";
const SPOKEN = "Standup now.";
const LATER_PROMPT = "JOB-PROMPT-9152: announce the retro";
const LATER_SPOKEN = "Retro now.";
const TRANSCRIPT = "jarvis, what time is it";

const RESET_SECONDS = Math.floor(Date.now() / 1000) + 341_361;
const LIMIT_BODY = JSON.stringify({
  error: {
    type: "usage_limit_reached",
    message: "The usage limit has been reached",
    resets_at: RESET_SECONDS,
    resets_in_seconds: 341_361,
  },
});

const servers: Server[] = [];
const handles: Array<{ shutdown(): Promise<void> }> = [];
let root: string;
let sidecar: ChildProcess | undefined;
let flair: FlairDouble | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rvfb356-"));
});
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.shutdown();
  sidecar?.kill();
  sidecar = undefined;
  flair?.close();
  flair = undefined;
  while (servers.length > 0) {
    const server = servers.pop();
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
  rmSync(root, { recursive: true, force: true });
});

// ── the models: local HTTP servers that answer from a script ────────────────

type Mode = "limit" | "speak" | "plain";

interface Seen {
  body: string;
}

function lastRole(body: string): string | undefined {
  const parsed = JSON.parse(body) as { messages?: Array<{ role?: string }> };
  return parsed.messages?.at(-1)?.role;
}

function lastUser(body: string): string {
  const parsed = JSON.parse(body) as {
    messages: Array<{ role: string; content: unknown }>;
  };
  const user = [...(parsed.messages ?? [])].reverse().find((m) => m.role === "user");
  const content = user?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        typeof block === "object" && block !== null && "text" in block
          ? String((block as { text?: unknown }).text ?? "")
          : "",
      )
      .join("");
  }
  return JSON.stringify(content);
}

function chunk(delta: unknown, finish: string | null): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-356",
    object: "chat.completion.chunk",
    created: 0,
    model: "fixture",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

function sseText(text: string): string {
  return `${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
}

function sseToolCall(name: string, args: Record<string, unknown>): string {
  return `${chunk(
    {
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id: "call_356",
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    null,
  )}${chunk({}, "tool_calls")}data: [DONE]\n\n`;
}

/** One listening provider address; `mode` may change between turns. */
async function serve(mode: () => Mode, seen: Seen[]): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (part) => {
      body += part;
    });
    req.on("end", () => {
      seen.push({ body });
      const current = mode();
      if (current === "limit") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(LIMIT_BODY);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (current === "plain" || lastRole(body) === "tool") {
        res.end(sseText("done"));
        return;
      }
      const text = lastUser(body).includes(LATER_PROMPT) ? LATER_SPOKEN : SPOKEN;
      res.end(sseToolCall("reachy_say", { text }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return `http://127.0.0.1:${port}/v1`;
}

// ── the sidecar process: one connection, and a count of every other one ─────

function startSidecar(socketPath: string) {
  const proc = spawn("python3", ["-I", DRIVEN, socketPath, TEST_SIDECAR_VERSION], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  sidecar = proc;
  let stdout = "";
  proc.stdout?.on("data", (b: Buffer) => {
    stdout += b.toString();
  });
  return {
    out: () => stdout,
    commands(name: string) {
      return stdout
        .split("\n")
        .slice(0, -1)
        .filter((line) => line.startsWith("CMD "))
        .map((line) => JSON.parse(line.slice(4)) as { command?: string; args?: { text?: string } })
        .filter((cmd) => cmd.command === name);
    },
    connections(): number {
      return stdout
        .split("\n")
        .filter((line) => line.startsWith("CONNECT "))
        .map((line) => Number(line.slice(8)))
        .reduce((max, n) => Math.max(max, n), 0);
    },
  };
}

async function waitFor(cond: () => boolean, what: string, ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ── the agent on disk: role jarvis (its ceiling allows reachy_say), a listed
// fallback at its own address, and a voice provider of its own ───────────────

function agentOnDisk(
  registry: ProviderRegistry,
  args: {
    flairUrl: string;
    keyFile: string;
    socket: string;
    primary: string;
    second: string;
    voice: string;
  },
): string {
  const agentsRoot = join(root, "agents");
  initAgent({
    name: AGENT,
    role: "jarvis",
    provider: PRIMARY,
    model: PRIMARY_MODEL,
    contextWindow: CONTEXT_WINDOW,
    agentsRoot,
    flairKeysDir: join(root, "keys"),
    skipFlair: true,
    registry,
  });
  writeFileSync(
    join(agentsRoot, AGENT, "bob.yaml"),
    [
      "agent:",
      `  id: ${AGENT}`,
      "  role: jarvis",
      "",
      "provider:",
      `  name: ${PRIMARY}`,
      `  model: ${PRIMARY_MODEL}`,
      `  context_window: ${CONTEXT_WINDOW}`,
      `  base_url: ${args.primary}`,
      "  fallbacks:",
      `    - name: ${SECOND}`,
      `      model: ${SECOND_MODEL}`,
      `      context_window: ${CONTEXT_WINDOW}`,
      `      base_url: ${args.second}`,
      "",
      "tools:",
      "  allow:",
      "    - reachy_say",
      "",
      "capabilities:",
      "  - flair",
      "  - reachy",
      "",
      "flair:",
      `  url: ${args.flairUrl}`,
      `  agentId: ${AGENT}`,
      `  keyFile: ${args.keyFile}`,
      "",
      "voice:",
      "  wakeName: jarvis",
      "  provider:",
      "    name: ollama",
      `    model: ${VOICE_MODEL}`,
      `    context_window: ${CONTEXT_WINDOW}`,
      `    base_url: ${args.voice}`,
      "",
      "reachy:",
      `  socket: ${args.socket}`,
      `  sidecarVersion: ${TEST_SIDECAR_VERSION}`,
      "  roomSpeechOrigins:",
      `    - "cron:${JOB}"`,
      "",
    ].join("\n"),
  );
  applyModelScaffold(AGENT, agentsRoot, registry);
  return agentsRoot;
}

interface World {
  handle: PersistentHandle;
  primary: Seen[];
  second: Seen[];
  voice: Seen[];
  room: ReturnType<typeof startSidecar>;
  fallbackSessions: { builds: number; disposals: number };
  primaryMode: { current: Mode };
  voiceMode: { current: Mode };
}

async function world(): Promise<World> {
  const primary: Seen[] = [];
  const second: Seen[] = [];
  const voice: Seen[] = [];
  const primaryMode = { current: "limit" as Mode };
  const secondMode = { current: "speak" as Mode };
  const voiceMode = { current: "limit" as Mode };
  const primaryBase = await serve(() => primaryMode.current, primary);
  const secondBase = await serve(() => secondMode.current, second);
  const voiceBase = await serve(() => voiceMode.current, voice);

  const registryPath = join(root, "providers.yaml");
  writeFileSync(
    registryPath,
    `version: 1
providers:
  - id: ${PRIMARY}
    aliases: []
    runtime: ${PRIMARY}-runtime
    auth: bob/none
    endpoint: ${primaryBase}
    api: openai-completions
    override: {}
  - id: ${SECOND}
    aliases: []
    runtime: ${SECOND}-runtime
    auth: bob/none
    endpoint: ${secondBase}
    api: openai-completions
    override: {}
`,
  );
  const registry = loadProviderRegistry({ path: registryPath });

  const key = generateKeyPairSync("ed25519").privateKey;
  flair = await startFlairDouble({ [AGENT]: key });
  const keyFile = join(root, `${AGENT}.key`);
  writeFileSync(keyFile, key.export({ type: "pkcs8", format: "pem" }));
  chmodSync(keyFile, 0o600);

  const socket = join(root, "v.sock");
  const room = startSidecar(socket);
  const agentsRoot = agentOnDisk(registry, {
    flairUrl: flair.url,
    keyFile,
    socket,
    primary: primaryBase,
    second: secondBase,
    voice: voiceBase,
  });

  // Observed, not driven: every session the runtime builds, and each fallback
  // session's disposal (a job's session is closed with the turn).
  const fallbackSessions = { builds: 0, disposals: 0 };
  const realFactory = defaultPersistentFactory(registry);
  const sessionFactory = async (config: RunSessionConfig): Promise<RunSession> => {
    const session = await realFactory(config);
    if (config.borrower === "fallback") {
      fallbackSessions.builds += 1;
      const dispose = session.dispose.bind(session);
      session.dispose = () => {
        fallbackSessions.disposals += 1;
        dispose();
      };
    }
    return session;
  };
  const handle = await startPersistent({
    name: AGENT,
    agentsRoot,
    registry,
    sessionFactory,
    installSignalHandlers: false,
    keepAlive: async () => {},
    log: () => {},
  });
  handles.push(handle);
  return { handle, primary, second, voice, room, fallbackSessions, primaryMode, voiceMode };
}

// ── the tests ────────────────────────────────────────────────────────────────

describe("bob#356 — a turn on a listed fallback speaks through the resident's one link", () => {
  it("the job's turn runs on the fallback and its say reaches the sidecar over the first connection; a later turn speaks too", async () => {
    const w = await world();
    await waitFor(() => w.room.out().includes("READY"), "the reachy-voice link");

    // The primary refuses this job's turn with a limit; the listed fallback answers
    // it with one `reachy_say`.
    await w.handle.admitTurn({ kind: "cron", job: JOB }, JOB_PROMPT);
    await waitFor(() => w.room.commands("say").length === 1, "the fallback turn's say");

    expect(w.room.commands("say").map((cmd) => cmd.args?.text)).toEqual([SPOKEN]);
    const asked = () =>
      w.second.filter((seen) => lastRole(seen.body) === "user").map((seen) => lastUser(seen.body));
    expect(asked()).toEqual([JOB_PROMPT]);
    // The say went over the link the resident session opened: one connection, ever.
    expect(w.room.connections()).toBe(1);
    expect(w.fallbackSessions).toEqual({ builds: 1, disposals: 1 });

    // The fallback's session is closed with its turn. A later turn opens another and
    // speaks too; the link still lives.
    await w.handle.admitTurn({ kind: "cron", job: JOB }, LATER_PROMPT);
    await waitFor(() => w.room.commands("say").length === 2, "the second turn's say");

    expect(w.room.commands("say").map((cmd) => cmd.args?.text)).toEqual([SPOKEN, LATER_SPOKEN]);
    expect(asked()).toEqual([JOB_PROMPT, LATER_PROMPT]);
    expect(w.room.connections()).toBe(1);
    expect(w.fallbackSessions).toEqual({ builds: 2, disposals: 2 });
  }, 90_000);

  it("a voice turn while the primary is refused asks voice.provider alone, and its own refusal marks no listed provider", async () => {
    const w = await world();
    await waitFor(() => w.room.out().includes("READY"), "the reachy-voice link");

    // Leave the primary refused, by a job's turn that ran on the fallback.
    await w.handle.admitTurn({ kind: "cron", job: JOB }, JOB_PROMPT);
    await waitFor(() => w.room.commands("say").length === 1, "the fallback turn's say");
    const primaryBefore = w.primary.length;
    const secondBefore = w.second.length;

    // The voice provider refuses a turn of its own (a limit of its own).
    const refusal = await w.handle
      .admitTurn(
        { kind: "voice", speakerVerified: false, utteranceId: "utt_1", correlationId: "corr_1" },
        TRANSCRIPT,
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(refusal instanceof ProviderRefusedError).toBe(true);
    expect((refusal as ProviderRefusedError).class).toBe("limit");

    // It asked `voice.provider` alone: the transcript reached no listed provider.
    const asked = w.voice.filter((seen) => JSON.stringify(seen.body).includes(TRANSCRIPT));
    expect(asked).toHaveLength(1);
    expect(w.primary.slice(primaryBefore).map((seen) => seen.body)).toEqual([]);
    expect(w.second.slice(secondBefore).map((seen) => seen.body)).toEqual([]);
    const tools = (
      JSON.parse(must(asked[0], "the voice request").body) as {
        tools?: Array<{ function?: { name?: string } }>;
      }
    ).tools;
    expect(tools?.map((tool) => tool.function?.name)).toEqual(["reachy_say"]);

    // Its refusal did not mark the listed fallback as refused: the next job's turn
    // still runs there, and speaks.
    await w.handle.admitTurn({ kind: "cron", job: JOB }, LATER_PROMPT);
    await waitFor(
      () => w.room.commands("say").length === 2,
      "the turn after the refused voice turn",
    );
    expect(w.room.commands("say").map((cmd) => cmd.args?.text)).toEqual([SPOKEN, LATER_SPOKEN]);
    expect(w.room.connections()).toBe(1);
  }, 90_000);
});
