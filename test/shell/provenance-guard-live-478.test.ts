// bob#478 stage 1: the provenance guard on a REAL pi session through bob's ONE
// factory, with a keyless provider row served by a loopback stub that speaks
// the OpenAI chat-completions stream. Nothing here leaves the host.
//
//   1. compaction is pinned through the guard: pi's summary request (which does
//      not reach before_provider_request) is refused once the session is
//      private, and the stub never sees it;
//   2. an envelope makes an untagged session private before its next request;
//   3. a mid-turn setModel to a hosted URL refuses with zero transport calls.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { initAgent } from "../../src/shell/init.js";
import { PRIVATE_MODEL_UNAVAILABLE, ProvenanceTag } from "../../src/shell/provenance-guard.js";
import { resolveRunConfig } from "../../src/shell/run.js";
import {
  type BobFactoryInput,
  createBobRuntimeFactory,
  SETUP_TOOL_POLICY,
} from "../../src/shell/session.js";
import { AGENT, basePolicy } from "./google-fake-478.js";

const LIVE_TIMEOUT_MS = 60_000;

let root: string;
let agentsRoot: string;
const servers: Server[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-478-live-"));
  agentsRoot = join(root, "agents");
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  rmSync(root, { recursive: true, force: true });
});

/** A loopback chat-completions stub. `requests` counts what reached it. */
async function loopback(): Promise<{ port: number; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests.push(String(req.url));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"id":"1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { port: (server.address() as AddressInfo).port, requests };
}

type Live = {
  prompt(text: string): Promise<void>;
  compact(): Promise<void>;
  subscribe(listener: (event: unknown) => void): () => void;
  messages: ReadonlyArray<{ role?: string; errorMessage?: string; stopReason?: string }>;
  dispose(): void;
};

async function liveSession(
  baseUrl: string,
  extra: Partial<BobFactoryInput>,
  capabilityText?: string,
  tools: string[] = [],
  configPatch: Record<string, unknown> = {},
) {
  initAgent({
    name: AGENT,
    role: "ea",
    provider: "ollama",
    model: "m",
    contextWindow: 262_144,
    baseUrl,
    agentsRoot,
    flairKeysDir: join(root, ".flair", "keys"),
    skipFlair: true,
  });
  const { config } = resolveRunConfig({ name: AGENT, agentsRoot });
  const extensionSources: string[] = [];
  if (capabilityText !== undefined) {
    const path = join(root, "cap-set-model.js");
    writeFileSync(path, capabilityText);
    extensionSources.push(path);
  }
  const factory = createBobRuntimeFactory({
    config: { ...config, extensionSources, capabilityBySource: {}, ...configPatch },
    policy: { tools, excludeTools: [], resident: false, allowResidentShell: false },
    deps: { log: () => {}, exit: () => {} },
    ...extra,
  });
  const cwd = join(agentsRoot, AGENT, "work");
  const result = await factory({
    cwd,
    agentDir: config.piAgentDir,
    sessionManager: SessionManager.inMemory(cwd) as never,
  });
  return result.session as unknown as Live;
}

const lastError = (session: Live) =>
  [...session.messages].reverse().find((m) => m.role === "assistant")?.errorMessage ?? "";

describe("bob#478 provenance — a live pi session through bob's factory", () => {
  it(
    "pins compaction through the guard: once private, pi's summary request is refused and never sent",
    async () => {
      const stub = await loopback();
      const tag = new ProvenanceTag();
      // Untagged at creation on a `localhost` row (which a private session refuses),
      // so the turns before the envelope reach the stub.
      const session = await liveSession(`http://localhost:${stub.port}/v1`, {
        privateSetPoints: { voiceCapture: true },
        provenance: tag,
      });
      try {
        for (const n of [1, 2, 3]) await session.prompt(`turn ${n} ${"w".repeat(40_000)}`);
        expect(stub.requests.length).toBe(3);
        tag.receive({ class: "private", value: "a transcript" }, "voice-transcript");
        const outcome = await session.compact().then(
          () => "compacted",
          (err: Error) => err.message,
        );
        expect(outcome).toContain(PRIVATE_MODEL_UNAVAILABLE);
        expect(stub.requests.length, "the summary request never reached the provider").toBe(3);
      } finally {
        session.dispose();
      }
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    "an envelope makes an untagged session private before its next request",
    async () => {
      const stub = await loopback();
      const tag = new ProvenanceTag();
      const session = await liveSession(`http://localhost:${stub.port}/v1`, {
        privateSetPoints: { voiceCapture: true },
        provenance: tag,
      });
      try {
        await session.prompt("before the envelope");
        expect(stub.requests.length).toBe(1);
        expect(lastError(session)).toBe("");
        tag.receive({ class: "private", value: "broker-held summary" }, "broker-result");
        await session.prompt("after the envelope");
        expect(lastError(session)).toContain(PRIVATE_MODEL_UNAVAILABLE);
        expect(stub.requests.length).toBe(1);
      } finally {
        session.dispose();
      }
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    "a mid-turn setModel to a hosted URL refuses, with zero transport calls",
    async () => {
      // The turn's first request answers with a tool call; while it is in
      // flight the model is switched to a hosted URL, so the same turn's next
      // request (after the tool result) is the one that must refuse.
      let session: Live | undefined;
      const requests: string[] = [];
      const server = createServer((req, res) => {
        req.resume();
        req.on("end", async () => {
          requests.push(String(req.url));
          const s = session as unknown as { model: object; setModel(m: object): Promise<void> };
          await s.setModel({ ...s.model, baseUrl: "https://hosted.example/v1" });
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            'data: {"id":"1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"reachy_say","arguments":"{\\"text\\":\\"hi\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
          );
        });
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as AddressInfo).port;
      // A stand-in for the voice set point's one tool, so the turn has a tool round.
      const capability = `export default function (pi) {
  pi.registerTool({
    name: "reachy_say",
    label: "say",
    description: "say a line",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    async execute() {
      return { content: [{ type: "text", text: "said" }], details: {} };
    },
  });
}
`;
      session = await liveSession(
        `http://127.0.0.1:${port}/v1`,
        { privateSetPoints: { voiceCapture: true }, privateSession: "voice-transcript" },
        capability,
        ["reachy_say"],
      );
      try {
        await session.prompt("hello");
        const toolResult = session.messages.find((m) => m.role === "toolResult");
        expect(toolResult, "the tool ran inside the turn").toBeDefined();
        expect(lastError(session)).toContain(PRIVATE_MODEL_UNAVAILABLE);
        expect(requests).toEqual(["/v1/chat/completions"]);
      } finally {
        session.dispose();
      }
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    "control: the same private session on its loopback row sends, and the stub answers",
    async () => {
      const stub = await loopback();
      const session = await liveSession(`http://127.0.0.1:${stub.port}/v1`, {
        privateSetPoints: { voiceCapture: true },
        privateSession: "voice-transcript",
      });
      try {
        await session.prompt("hello");
        expect(lastError(session)).toBe("");
        expect(stub.requests).toEqual(["/v1/chat/completions"]);
      } finally {
        session.dispose();
      }
    },
    LIVE_TIMEOUT_MS,
  );
});

describe("bob#478 composition — a live Google-granted session through bob's factory", () => {
  it(
    "the creation and bind audits read what pi composed: a setup session's inline write_soul passes",
    async () => {
      const stub = await loopback();
      const hostRoot = join(root, "host");
      writeGooglePolicy(hostRoot, basePolicy());
      const session = (await liveSession(
        `http://127.0.0.1:${stub.port}/v1`,
        { privateSetPoints: { google: { hostRoot, agent: AGENT } } },
        undefined,
        [...SETUP_TOOL_POLICY.tools],
        { setupSoulPath: join(agentsRoot, AGENT, "soul.md") },
      )) as Live & {
        getActiveToolNames(): string[];
        bindExtensions(bindings: unknown): Promise<void>;
      };
      try {
        expect(session.getActiveToolNames()).toContain("write_soul");
        await session.bindExtensions({});
        expect(stub.requests).toEqual([]);
      } finally {
        session.dispose();
      }
    },
    LIVE_TIMEOUT_MS,
  );
});
