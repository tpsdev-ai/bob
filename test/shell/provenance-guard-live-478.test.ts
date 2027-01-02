// bob#478 stage 1: the provenance guard on a REAL pi session through bob's ONE
// factory, with a keyless provider row served by a loopback stub that speaks
// the OpenAI chat-completions stream. Nothing here leaves the host.
//
//   1. compaction is pinned through the guard: pi's summary request (which does
//      not reach before_provider_request) is refused once the session is
//      private, and the stub never sees it;
//   2. an envelope makes an untagged session private before its next request;
//   3. a mid-turn setModel to a hosted URL refuses with zero transport calls;
//   4. pi 1.7.0's refused verbs (virtual-model routing and registration, image
//      generation, classification) and a direct deferred request refuse with
//      zero provider, router and credential calls, while a physical model's
//      streamSimple still sends;
//   5. a provider an extension captured from its model registry follows a
//      later promotion of the session's tag, and refuses a private session's
//      own local model, which the session's prompt still asks.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { initAgent } from "../../src/shell/init.js";
import {
  MODEL_RUNTIME_VERBS,
  PRIVATE_MODEL_UNAVAILABLE,
  ProvenanceTag,
} from "../../src/shell/provenance-guard.js";
import { resolveRunConfig } from "../../src/shell/run.js";
import {
  type BobFactoryInput,
  createBobRuntimeFactory,
  SETUP_TOOL_POLICY,
} from "../../src/shell/session.js";
import { AGENT, basePolicy } from "./google-fake-478.js";

const LIVE_TIMEOUT_MS = 60_000;
// The registry-capturing extension reaches the test through this key.
const REGISTRY_PROBE = Symbol.for("bob-test.provider-registry");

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

// Hands the session's model registry to the test.
const REGISTRY_CAPABILITY = `export default function (pi) {
  pi.on("before_agent_start", (_event, ctx) => {
    globalThis[Symbol.for("bob-test.provider-registry")].registry = ctx.modelRegistry;
  });
}
`;

describe("provider operations — a live pi session through bob's factory", () => {
  it(
    "a provider an extension captured from ctx.modelRegistry obeys a later promotion of the tag: the refused call sends nothing",
    async () => {
      const stub = await loopback();
      const tag = new ProvenanceTag();
      const probe: { registry?: { getProvider(id: string): unknown } } = {};
      (globalThis as Record<symbol, unknown>)[REGISTRY_PROBE] = probe;
      try {
        // Untagged at creation on a `localhost` row, which a tagged session refuses.
        const session = await liveSession(
          `http://localhost:${stub.port}/v1`,
          { privateSetPoints: { voiceCapture: true }, provenance: tag },
          REGISTRY_CAPABILITY,
        );
        try {
          await session.prompt("capture the registry");
          expect(stub.requests.length).toBe(1);
          const registry = probe.registry;
          if (registry === undefined) throw new Error("the extension did not capture a registry");
          const provider = registry.getProvider("ollama") as {
            streamSimple(model: unknown, context: unknown, options: unknown): StreamResult;
          };
          const model = (session as unknown as { model: unknown }).model;
          const send = () =>
            provider.streamSimple(model, CONTEXT, { apiKey: "fixture-placeholder" });
          expect((await send().result()).errorMessage).toBeUndefined();
          expect(stub.requests.length).toBe(2);
          tag.receive({ class: "private", value: "broker-held summary" }, "broker-result");
          const after = await send().result();
          expect(stub.requests.length).toBe(2);
          expect(after.errorMessage ?? "").toContain(PRIVATE_MODEL_UNAVAILABLE);
        } finally {
          session.dispose();
        }
      } finally {
        delete (globalThis as Record<symbol, unknown>)[REGISTRY_PROBE];
      }
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    "a private session's own local model is refused on the registry's provider and on the models collection, after a refresh too, and the session's prompt asks it",
    async () => {
      const stub = await loopback();
      type Sends = {
        streamSimple(model: unknown, context: unknown, options: unknown): StreamResult;
      };
      const probe: { registry?: { getProvider(id: string): Sends } } = {};
      (globalThis as Record<symbol, unknown>)[REGISTRY_PROBE] = probe;
      try {
        const session = await liveSession(
          `http://127.0.0.1:${stub.port}/v1`,
          { privateSetPoints: { voiceCapture: true }, privateSession: "voice-transcript" },
          REGISTRY_CAPABILITY,
        );
        try {
          await session.prompt("hello");
          expect([lastError(session), stub.requests.length]).toEqual(["", 1]);
          const { model, modelRuntime } = session as unknown as {
            model: unknown;
            modelRuntime: { models: Sends; refresh(options: object): Promise<unknown> };
          };
          const registry = probe.registry;
          if (registry === undefined) throw new Error("the extension did not capture a registry");
          const captured = registry.getProvider("ollama");
          const said = async () => {
            const messages: unknown[] = [];
            for (const target of [captured, registry.getProvider("ollama"), modelRuntime.models]) {
              const sent = target.streamSimple(model, CONTEXT, { apiKey: "fixture-placeholder" });
              messages.push((await sent.result()).errorMessage);
            }
            return messages;
          };
          const refusal = expect.stringContaining(
            "a private session sends its requests only through the runtime",
          );
          expect(await said()).toEqual([refusal, refusal, refusal]);
          await modelRuntime.refresh({ allowNetwork: false });
          expect(await said()).toEqual([refusal, refusal, refusal]);
          expect(stub.requests.length).toBe(1);
          await session.prompt("again");
          expect([lastError(session), stub.requests.length]).toEqual(["", 2]);
        } finally {
          session.dispose();
        }
      } finally {
        delete (globalThis as Record<symbol, unknown>)[REGISTRY_PROBE];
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

// ── pi 1.7.0's refused verbs on a live runtime ──────────────────────────────

type Counts = { credential: number; provider: number; router: number };
type Verbs = Record<string, (...args: unknown[]) => unknown>;
type StreamResult = { result(): Promise<{ stopReason?: string; errorMessage?: string }> };

/** Call `name` on `target` as a method; a missing verb fails the test. */
function call(target: Verbs, name: string, ...args: unknown[]): unknown {
  const fn = target[name];
  if (typeof fn !== "function") throw new Error(`${name} is missing`);
  return fn.apply(target, args);
}

const STUB_MODEL = {
  id: "m-a",
  name: "Stub",
  api: "bob-stub-api",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 262_144,
  maxTokens: 4096,
};
const CONTEXT = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
// The extension below reaches the test through this key.
const EXTENSION_PROBE = Symbol.for("bob-test.refused-verbs-extension");

/**
 * The agent's real ModelRuntime, built as bob's factory builds it, with counters
 * installed BEFORE the factory wraps or pins anything: pi's credential entry
 * points (prepareRequest, getAuth), a second provider whose transport counts,
 * and a virtual model whose router counts.
 */
async function countedRuntime(piAgentDir: string) {
  const runtime = await ModelRuntime.create({
    authPath: join(piAgentDir, "auth.json"),
    modelsPath: join(piAgentDir, "models.json"),
  });
  const counts: Counts = { credential: 0, provider: 0, router: 0 };
  const verbs = runtime as unknown as Verbs;
  for (const name of ["prepareRequest", "getAuth"]) {
    const original = (verbs[name] as (...a: unknown[]) => unknown).bind(runtime);
    verbs[name] = (...args: unknown[]) => {
      counts.credential += 1;
      return original(...args);
    };
  }
  runtime.registerProvider("stub-a", {
    name: "Stub",
    apiKey: "fixture-placeholder",
    api: "bob-stub-api",
    baseUrl: "https://hosted.example/v1",
    streamSimple: (() => {
      counts.provider += 1;
      throw new Error("stub transport");
    }) as never,
    models: [STUB_MODEL],
  });
  runtime.registerVirtualModel({
    provider: "virtual-a",
    id: "v",
    name: "Virtual",
    route: async () => {
      counts.router += 1;
      return { model: { provider: "stub-a", id: "m-a" }, thinkingLevel: "off" };
    },
  } as never);
  return { runtime, counts };
}

async function liveRuntime(baseUrl: string, extra: Partial<BobFactoryInput>, capability?: string) {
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
  const { runtime, counts } = await countedRuntime(config.piAgentDir);
  const extensionSources: string[] = [];
  if (capability !== undefined) {
    const path = join(root, "cap-virtual-model.js");
    writeFileSync(path, capability);
    extensionSources.push(path);
  }
  const factory = createBobRuntimeFactory({
    config: { ...config, extensionSources, capabilityBySource: {} },
    policy: { tools: [], excludeTools: [], resident: false, allowResidentShell: false },
    deps: { log: () => {}, exit: () => {} },
    modelRuntime: runtime,
    ...extra,
  });
  const cwd = join(agentsRoot, AGENT, "work");
  const result = await factory({
    cwd,
    agentDir: config.piAgentDir,
    sessionManager: SessionManager.inMemory(cwd) as never,
  });
  const session = result.session as unknown as Live;
  const keyless = runtime.getModel("ollama", "m");
  if (keyless === undefined) throw new Error("no keyless model");
  return { runtime, verbs: runtime as unknown as Verbs, counts, session, keyless };
}

describe("bob#505 — pi 1.7.0's refused verbs on a live guarded runtime", () => {
  it(
    "resolveModel, generateImages, classify and the virtual-model verbs refuse with zero provider, router and credential calls; a physical model's streamSimple still sends",
    async () => {
      const stub = await loopback();
      const { runtime, verbs, counts, session, keyless } = await liveRuntime(
        `http://127.0.0.1:${stub.port}/v1`,
        // A guarded, untagged session: the refusals do not depend on the tag.
        { privateSetPoints: { voiceCapture: true } },
      );
      try {
        const virtual = runtime.getModel("virtual-a", "v");
        if (virtual === undefined) throw new Error("the virtual model was not registered");
        const stubModel = runtime.getModel("stub-a", "m-a");
        if (stubModel === undefined) throw new Error("no stub model");
        const baseline = { ...counts };

        // Routing: no router callback, directly or through a virtual model's stream.
        await expect(
          (async () =>
            call(verbs, "resolveModel", virtual, CONTEXT.messages, {
              reason: "direct",
              thinkingLevel: "off",
            }))(),
        ).rejects.toThrow(/resolveModel is refused/);
        const routed = await (
          call(verbs, "streamSimple", virtual, CONTEXT, {}) as StreamResult
        ).result();
        expect(routed.stopReason).toBe("error");
        expect(routed.errorMessage).toMatch(/resolveModel is refused/);
        // Image generation and classification, on models pi would accept.
        expect(() =>
          call(verbs, "generateImages", { ...stubModel, type: "image" }, { prompt: "a cat" }, {}),
        ).toThrow(/generateImages is refused/);
        expect(() =>
          call(verbs, "classify", { ...stubModel, type: "classifier" }, { input: "text" }, {}),
        ).toThrow(/classify is refused/);
        // A direct deferred request on the keyless row.
        const deferred = await (
          call(verbs, "streamDeferred", keyless, "handle", {}) as StreamResult
        ).result();
        expect(deferred.errorMessage).toMatch(/does not support deferred requests/);
        // Registration throws from the pinned runtime method.
        expect(() =>
          call(verbs, "registerVirtualModel", {
            provider: "virtual-b",
            id: "w",
            name: "W",
            route: async () => {
              counts.router += 1;
              return { model: { provider: "stub-a", id: "m-a" }, thinkingLevel: "off" };
            },
          }),
        ).toThrow(/registerVirtualModel is refused/);
        expect(() => call(verbs, "unregisterVirtualModel", "virtual-a", "v")).toThrow(
          /unregisterVirtualModel is refused/,
        );
        expect(runtime.getModel("virtual-b", "w")).toBeUndefined();
        expect(runtime.getModel("virtual-a", "v")).toBeDefined();

        expect(counts).toEqual(baseline);
        expect(counts.router).toBe(0);
        expect(counts.provider).toBe(0);
        expect(stub.requests).toEqual([]);

        // Positive controls: a physical model's streamSimple reaches pi's
        // credential entry points and its provider (so the counters can fire),
        // and the keyless row's streamSimple is answered.
        const physical = await (
          call(verbs, "streamSimple", stubModel, CONTEXT, {}) as StreamResult
        ).result();
        expect(physical.errorMessage).toContain("stub transport");
        expect(counts.provider).toBe(1);
        expect(counts.credential).toBeGreaterThan(baseline.credential);
        const answered = await (
          call(verbs, "streamSimple", keyless, CONTEXT, {}) as StreamResult
        ).result();
        expect(answered.errorMessage).toBeUndefined();
        expect(stub.requests).toEqual(["/v1/chat/completions"]);
      } finally {
        session.dispose();
      }
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    "the refused, wrapped, delegating and pinned verbs of the live runtime are non-writable and non-configurable",
    async () => {
      const stub = await loopback();
      const { runtime, session } = await liveRuntime(`http://127.0.0.1:${stub.port}/v1`, {
        privateSetPoints: { voiceCapture: true },
      });
      try {
        for (const name of [
          ...MODEL_RUNTIME_VERBS.wrapped,
          ...Object.keys(MODEL_RUNTIME_VERBS.delegating),
          ...MODEL_RUNTIME_VERBS.refused,
          ...MODEL_RUNTIME_VERBS.pinned,
        ]) {
          const descriptor = Object.getOwnPropertyDescriptor(runtime, name);
          expect([descriptor?.writable, descriptor?.configurable], name).toEqual([false, false]);
        }
      } finally {
        session.dispose();
      }
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    "an extension's virtual model is not registered, at load or later: pi's extension-facing functions only reach the refused runtime method",
    async () => {
      const stub = await loopback();
      const probe: { pi?: Verbs; router: number } = { router: 0 };
      (globalThis as Record<symbol, unknown>)[EXTENSION_PROBE] = probe;
      const capability = `export default function (pi) {
  const probe = globalThis[Symbol.for("bob-test.refused-verbs-extension")];
  probe.pi = pi;
  pi.registerVirtualModel({
    provider: "virtual-b",
    id: "w",
    name: "W",
    async route() {
      probe.router += 1;
      return { model: { provider: "stub-a", id: "m-a" }, thinkingLevel: "off" };
    },
  });
}
`;
      try {
        const { runtime, counts, session } = await liveRuntime(
          `http://127.0.0.1:${stub.port}/v1`,
          { privateSetPoints: { voiceCapture: true } },
          capability,
        );
        try {
          // The registration queued at load reached the refused method when the
          // runner bound, and nothing was registered.
          expect(runtime.getModel("virtual-b", "w")).toBeUndefined();
          const pi = probe.pi;
          if (pi === undefined) throw new Error("the extension did not load");
          expect(() =>
            call(pi, "registerVirtualModel", {
              provider: "virtual-c",
              id: "x",
              name: "X",
              route: async () => {
                probe.router += 1;
                return { model: { provider: "stub-a", id: "m-a" }, thinkingLevel: "off" };
              },
            }),
          ).toThrow(/registerVirtualModel is refused/);
          expect(() => call(pi, "unregisterVirtualModel", "virtual-a", "v")).toThrow(
            /unregisterVirtualModel is refused/,
          );
          expect(runtime.getModel("virtual-c", "x")).toBeUndefined();
          expect(runtime.getModel("virtual-a", "v")).toBeDefined();
          expect(probe.router + counts.router).toBe(0);
          expect(stub.requests).toEqual([]);
        } finally {
          session.dispose();
        }
      } finally {
        delete (globalThis as Record<symbol, unknown>)[EXTENSION_PROBE];
      }
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    "an unguarded session's keyless row refuses a direct deferred request before any credential or provider call",
    async () => {
      const stub = await loopback();
      const { verbs, counts, session, keyless } = await liveRuntime(
        `http://127.0.0.1:${stub.port}/v1`,
        {},
      );
      try {
        const baseline = { ...counts };
        const deferred = await (
          call(verbs, "streamDeferred", keyless, "handle", {}) as StreamResult
        ).result();
        expect(deferred.stopReason).toBe("error");
        expect(deferred.errorMessage).toMatch(
          /provider\.base_url does not support deferred requests/,
        );
        expect(counts).toEqual(baseline);
        expect(stub.requests).toEqual([]);
      } finally {
        session.dispose();
      }
    },
    LIVE_TIMEOUT_MS,
  );
});
