// bob#486: the runtime factory protects a session whose provenance tag comes
// from the caller or is promoted after creation.
//
// Before #486:
// F1: the guard-install predicate ignored a supplied provenance tag.
// F2: the private-session tool audits keyed on the creation option, not the live
// tag.
// F3: there was no promotion listener, so a session sharing a tag across
// `/new`, `/resume` and `/fork` was never audited when the tag was promoted.
// This PR adds the listener; F3a-F3c test that a disposed session's listener
// is removed and a surviving session's still runs.
//
// Cases whose protection the set-point option also reaches carry that control
// beside them (F1a, F1b, F2a); the others pin the promotion, iteration,
// disposal and real-session paths.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSessionFromServices,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { initAgent } from "../../src/shell/init.js";
import {
  functionPropertyNames,
  isProvenanceGuardVerb,
  MODEL_RUNTIME_VERBS,
  PRIVATE_MODEL_UNAVAILABLE,
  ProvenanceTag,
} from "../../src/shell/provenance-guard.js";
import type { RunSession } from "../../src/shell/run.js";
import { resolveRunConfig } from "../../src/shell/run.js";
import { type BobFactoryInput, createBobRuntimeFactory } from "../../src/shell/session.js";
import { auditTrail } from "../../src/shell/trail/audit.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";
import { AGENT, basePolicy } from "./google-fake-478.js";

/** The verbs the guard puts in place: the wrapped and the refused ones. */
const GUARD_VERB_COUNT = MODEL_RUNTIME_VERBS.wrapped.length + MODEL_RUNTIME_VERBS.refused.length;

let root: string;
let agentsRoot: string;
let hostRoot: string;
const transientDirs: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-486-factory-"));
  agentsRoot = join(root, "agents");
  hostRoot = join(root, "host");
});

afterEach(() => {
  for (const dir of transientDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

function agent(provider: string, baseUrl?: string) {
  initAgent({
    name: AGENT,
    role: "ea",
    provider,
    model: provider === "anthropic" ? "claude-sonnet-4-6" : "m",
    contextWindow: 262_144,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    agentsRoot,
    flairKeysDir: join(root, ".flair", "keys"),
    skipFlair: true,
  });
}

/** A stub runtime serving `provider` at a hosted endpoint, counting transport calls. */
async function stubRuntime(provider: string, modelId: string) {
  const runtime = await ModelRuntime.create({ modelsPath: null });
  const calls = { n: 0 };
  runtime.registerProvider(provider, {
    name: "Stub",
    apiKey: "stub-key",
    api: "bob-stub-api",
    baseUrl: "https://hosted.example/v1",
    streamSimple: (() => {
      calls.n += 1;
      throw new Error("stub transport reached");
    }) as never,
    models: [
      {
        id: modelId,
        name: "Stub",
        api: "bob-stub-api",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 262_144,
        maxTokens: 4096,
      },
    ],
  });
  return { runtime, calls };
}

/** Build a real session through bob's ONE factory and keep it. */
async function buildKept(
  extra: Partial<BobFactoryInput>,
  tools: string[] = [],
  trail?: TrailRecorder,
) {
  const { config } = resolveRunConfig({ name: AGENT, agentsRoot });
  const policy = { tools, excludeTools: [], resident: false, allowResidentShell: false };
  const factory = createBobRuntimeFactory({
    config: { ...config, extensionSources: [], capabilityBySource: {}, ...(trail && { trail }) },
    policy,
    deps: { log: () => {}, exit: () => {} },
    buildSession: createAgentSessionFromServices as never,
    ...extra,
  });
  const cwd = join(agentsRoot, AGENT, "work");
  const result = await factory({
    cwd,
    agentDir: config.piAgentDir,
    sessionManager: SessionManager.inMemory(cwd) as never,
  });
  const runtime = result.services.modelRuntime as unknown as Record<string, unknown>;
  const guardVerbs = functionPropertyNames(runtime).filter((n) =>
    isProvenanceGuardVerb(runtime[n]),
  );
  return {
    guardVerbs,
    runtime: result.services.modelRuntime,
    provenance: (result.session as unknown as RunSession).provenance,
    dispose: () => (result.session as unknown as { dispose(): void }).dispose(),
  };
}

/** One streamSimple request on the session's runtime: what came back. */
async function oneRequest(
  runtime: ModelRuntime,
  provider: string,
  modelId: string,
  options: object = {},
) {
  const model = runtime.getModel(provider, modelId);
  try {
    const stream = (
      runtime as unknown as Record<string, (...a: unknown[]) => unknown>
    ).streamSimple(model, { messages: [] }, options) as {
      result(): Promise<{ errorMessage?: string }>;
    };
    const message = (await stream.result()) ?? {};
    return message.errorMessage ?? "sent";
  } catch (err) {
    return (err as Error).message;
  }
}

describe("F1 — the guard-install predicate and a supplied provenance tag", () => {
  it("F1a control: the privateSession option refuses a hosted model at creation", async () => {
    agent("anthropic");
    const { runtime, calls } = await stubRuntime("anthropic", "claude-sonnet-4-6");
    await expect(
      buildKept({ privateSession: "google-read", modelRuntime: runtime }),
    ).rejects.toThrow(new RegExp(PRIVATE_MODEL_UNAVAILABLE));
    expect(calls.n).toBe(0);
  });

  it("F1a: a supplied tag that is already private, with a hosted model, refuses at creation", async () => {
    agent("anthropic");
    const { runtime, calls } = await stubRuntime("anthropic", "claude-sonnet-4-6");
    const tag = new ProvenanceTag();
    tag.write("private", "google-read");
    const outcome = await buildKept({ provenance: tag, modelRuntime: runtime }).then(
      async (b) => {
        const shape = { created: true, guardVerbs: b.guardVerbs.length };
        b.dispose();
        return shape;
      },
      (err: Error) => ({ refused: err.message.includes(PRIVATE_MODEL_UNAVAILABLE) }),
    );
    expect(outcome).toEqual({ refused: true });
    expect(calls.n).toBe(0);
  });

  it("F1b control: with a set point configured, promoting the supplied tag refuses the next request with zero transport", async () => {
    agent("anthropic");
    const { runtime, calls } = await stubRuntime("anthropic", "claude-sonnet-4-6");
    const tag = new ProvenanceTag();
    const b = await buildKept({
      provenance: tag,
      modelRuntime: runtime,
      privateSetPoints: { voiceCapture: true },
    });
    expect(b.guardVerbs.length).toBe(GUARD_VERB_COUNT);
    tag.write("private", "broker-result");
    const outcome = await oneRequest(b.runtime, "anthropic", "claude-sonnet-4-6");
    b.dispose();
    expect(outcome).toContain(PRIVATE_MODEL_UNAVAILABLE);
    expect(calls.n).toBe(0);
  });

  it("bob#356: the session carries the supplied tag itself, so a later promotion shows on it", async () => {
    agent("anthropic");
    const { runtime } = await stubRuntime("anthropic", "claude-sonnet-4-6");
    const tag = new ProvenanceTag();
    const b = await buildKept({ provenance: tag, modelRuntime: runtime });
    expect([b.provenance === tag, b.provenance?.reasons]).toEqual([true, []]);
    tag.write("private", "voice-transcript");
    expect(b.provenance?.reasons).toEqual(["voice-transcript"]);
    b.dispose();
  });

  it("F1b: a supplied untagged tag, no set point: after promotion the next request is refused with zero transport", async () => {
    agent("anthropic");
    const { runtime, calls } = await stubRuntime("anthropic", "claude-sonnet-4-6");
    const tag = new ProvenanceTag();
    const b = await buildKept({ provenance: tag, modelRuntime: runtime });
    tag.write("private", "broker-result");
    const outcome = await oneRequest(b.runtime, "anthropic", "claude-sonnet-4-6");
    const shape = {
      guardVerbs: b.guardVerbs.length,
      refused: outcome.includes(PRIVATE_MODEL_UNAVAILABLE),
      transport: calls.n,
    };
    b.dispose();
    expect(shape).toEqual({ guardVerbs: GUARD_VERB_COUNT, refused: true, transport: 0 });
  });

  it("bob#625: the trail has a request that was sent, none that the guard refused at once, and a failed one that it refused later", async () => {
    agent("anthropic");
    const { runtime, calls } = await stubRuntime("anthropic", "claude-sonnet-4-6");
    const tag = new ProvenanceTag();
    const trail = new TrailRecorder({ agent: AGENT, home: root });
    const b = await buildKept({ provenance: tag, modelRuntime: runtime }, [], trail);
    const seen = async (options = {}) => {
      const answer = await oneRequest(b.runtime, "anthropic", "claude-sonnet-4-6", options);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const lines = auditTrail(AGENT, root).files.flatMap((file) => file.lines);
      const calls = lines.filter((line) => String(line.k).startsWith("model"));
      const refused = answer.includes(PRIVATE_MODEL_UNAVAILABLE);
      return [refused, ...calls.map((line) => line.res ?? line.k)];
    };
    expect([await seen(), calls.n]).toEqual([[false, "model", "failed"], 1]);
    // The session becomes private while pi prepares the request.
    const transformHeaders = async (headers: object) => {
      tag.write("private", "broker-result");
      return headers;
    };
    const late = [true, "model", "failed", "model", "failed"];
    expect([await seen({ transformHeaders }), calls.n]).toEqual([late, 1]);
    expect([await seen(), calls.n]).toEqual([late, 1]);
    b.dispose();
    expect([b.guardVerbs.length, calls.n]).toEqual([GUARD_VERB_COUNT, 1]);
  });

  it("bob#625: a provider that is called directly goes past the trail and not past the guard", async () => {
    agent("anthropic");
    const { runtime, calls } = await stubRuntime("anthropic", "claude-sonnet-4-6");
    const tag = new ProvenanceTag();
    const trail = new TrailRecorder({ agent: AGENT, home: root });
    const b = await buildKept({ provenance: tag, modelRuntime: runtime }, [], trail);
    const provider = b.runtime.getProvider("anthropic") as unknown as ModelRuntime;
    const direct = {
      getModel: b.runtime.getModel.bind(b.runtime),
      streamSimple: provider.streamSimple,
    };
    const ask = () => oneRequest(direct as never, "anthropic", "claude-sonnet-4-6");
    expect([await ask(), calls.n]).toEqual(["stub transport reached", 1]);
    tag.write("private", "broker-result");
    expect([(await ask()).includes(PRIVATE_MODEL_UNAVAILABLE), calls.n]).toEqual([true, 1]);
    b.dispose();
    const kinds = auditTrail(AGENT, root).files.flatMap((file) => file.lines.map((l) => l.k));
    expect(kinds.filter((kind) => String(kind).startsWith("model"))).toEqual([]);
  });
});

// ── F2: a scripted session whose active tools the test controls ─────────────

function scripted(active: string[]) {
  return {
    getActiveToolNames: () => [...active],
    reload: async () => {},
    bindExtensions: async () => {},
    dispose: () => {},
    agent: { streamFunction: () => undefined },
    settingsManager: {
      getCompactionSettings: () => ({ enabled: false, reserveTokens: 1, keepRecentTokens: 1 }),
    },
    steer: () => {},
    subscribe: () => () => {},
  };
}

function grantedFactory(tools: string[], extra: Partial<BobFactoryInput>) {
  agent("ollama", "http://127.0.0.1:11434/v1");
  writeGooglePolicy(hostRoot, basePolicy());
  const { config } = resolveRunConfig({ name: AGENT, agentsRoot });
  const exits: number[] = [];
  const active = [...tools];
  const built = scripted(active);
  const factory = createBobRuntimeFactory({
    config: { ...config, extensionSources: [], capabilityBySource: {}, resident: false },
    policy: { tools, excludeTools: [], resident: false, allowResidentShell: false },
    buildSession: (async () => ({ session: built })) as never,
    deps: { log: () => {}, exit: (code) => exits.push(code) },
    privateSetPoints: { google: { hostRoot, agent: AGENT } },
    ...extra,
  });
  const run = () => {
    const cwd = join(agentsRoot, AGENT, "work");
    return factory({
      cwd,
      agentDir: config.piAgentDir,
      sessionManager: SessionManager.inMemory(cwd) as never,
    });
  };
  return { run, exits, built, active };
}

const STORE_WRITER = "flair_write";
const privateRefusal = (reason: string) =>
  new RegExp(`refusing a private \\(${reason}\\) session: ${STORE_WRITER} writes to a store`);

/** A scripted session on a shared tag, its dispose counted; `disposeError`
 *  makes that dispose throw after counting. */
async function scriptedOnTag(
  tag: ProvenanceTag,
  tools: string[],
  log: (m: string) => void = () => {},
  disposeError?: Error,
  onExit?: () => void,
) {
  const { config } = resolveRunConfig({ name: AGENT, agentsRoot });
  const exits: number[] = [];
  const built = scripted([...tools]);
  let disposals = 0;
  const dispose = built.dispose;
  built.dispose = () => {
    disposals += 1;
    dispose();
    if (disposeError !== undefined) throw disposeError;
  };
  const factory = createBobRuntimeFactory({
    config: { ...config, extensionSources: [], capabilityBySource: {}, resident: false },
    policy: { tools: [...tools], excludeTools: [], resident: false, allowResidentShell: false },
    buildSession: (async () => ({ session: built })) as never,
    deps: {
      log,
      exit: (code) => {
        onExit?.();
        exits.push(code);
      },
    },
    provenance: tag,
  });
  const cwd = join(agentsRoot, AGENT, "work");
  await factory({
    cwd,
    agentDir: config.piAgentDir,
    sessionManager: SessionManager.inMemory(cwd) as never,
  });
  return { exits, disposals: () => disposals, built };
}

/** A real pi session through bob's ONE factory, its dispose counted. The one
 *  extension is written by the test and registers `tool` as a capability;
 *  `otherTools` are the other tool names the policy allows. */
async function realSessionOnTag(tag: ProvenanceTag, tool: string, otherTools: string[] = ["read"]) {
  const extDir = mkdtempSync(join(tmpdir(), "bob-486-real-"));
  transientDirs.push(extDir);
  const extPath = join(extDir, "capability.js");
  writeFileSync(
    extPath,
    `export default function (pi) {\n  pi.registerTool({\n    name: "${tool}",\n    label: "${tool}",\n    description: "A test capability tool.",\n    parameters: { type: "object", properties: {} },\n    async execute() {\n      return { content: [{ type: "text", text: "ok" }], details: {} };\n    },\n  });\n}\n`,
  );
  const { config } = resolveRunConfig({ name: AGENT, agentsRoot });
  const exits: number[] = [];
  const factory = createBobRuntimeFactory({
    config: {
      ...config,
      extensionSources: [extPath],
      capabilityBySource: { [extPath]: "probe" },
      resident: false,
    },
    policy: {
      tools: [...otherTools, tool],
      excludeTools: [],
      resident: false,
      allowResidentShell: false,
    },
    deps: { log: () => {}, exit: (code) => exits.push(code) },
    provenance: tag,
  });
  const cwd = join(agentsRoot, AGENT, "work");
  const result = await factory({
    cwd,
    agentDir: config.piAgentDir,
    sessionManager: SessionManager.inMemory(cwd) as never,
  });
  const session = result.session as unknown as { dispose(): void };
  let disposals = 0;
  const dispose = session.dispose.bind(session);
  session.dispose = () => {
    disposals += 1;
    dispose();
  };
  return { session, exits, disposals: () => disposals };
}

describe("F2 — the private tool-set rule and the live tag", () => {
  it("F2a control: a granted agent's privateSession google-read holding flair_write refuses", async () => {
    const f = grantedFactory([STORE_WRITER], { privateSession: "google-read" });
    await expect(f.run()).rejects.toThrow(privateRefusal("google-read"));
  });

  it("F2a: a granted agent's session created with an already-private supplied tag and flair_write refuses", async () => {
    const tag = new ProvenanceTag();
    tag.write("private", "google-read");
    const f = grantedFactory([STORE_WRITER], { provenance: tag });
    const outcome = await f.run().then(
      () => "created",
      (err: Error) => err.message,
    );
    expect(outcome).toMatch(privateRefusal("google-read"));
  });

  it("F2b control: the untagged granted session holding flair_write is created and its reload passes", async () => {
    const tag = new ProvenanceTag();
    const f = grantedFactory([STORE_WRITER], { provenance: tag });
    await f.run();
    await f.built.reload();
    expect(f.exits).toEqual([]);
  });

  it("F2b: after the tag is promoted, the next reload audit refuses the session holding flair_write", async () => {
    const tag = new ProvenanceTag();
    const f = grantedFactory([STORE_WRITER], { provenance: tag });
    await f.run();
    try {
      tag.write("private", "broker-result");
    } catch {
      // a promotion-time refusal (F2c) is fine here; this test is about the reload audit
    }
    const outcome = await f.built.reload().then(
      () => "no refusal",
      (err: Error) => err.message,
    );
    expect({
      exited: f.exits.includes(1),
      refused: privateRefusal("broker-result").test(outcome),
    }).toEqual({ exited: true, refused: true });
  });

  it("F2c: the promotion itself refuses a session holding flair_write, before the promoter can deliver content", async () => {
    const tag = new ProvenanceTag();
    const f = grantedFactory([STORE_WRITER], { provenance: tag });
    await f.run();
    let threw = false;
    try {
      tag.write("private", "google-read");
    } catch {
      threw = true;
    }
    expect({ threw, exits: f.exits }).toEqual({ threw: true, exits: [1] });
  });

  it("F2d: a shared tag's promotion audits every session on it and disposes each failure", async () => {
    agent("ollama", "http://127.0.0.1:11434/v1");
    const tag = new ProvenanceTag();
    const disposalsAtExit: number[] = [];
    let first!: Awaited<ReturnType<typeof scriptedOnTag>>;
    let second!: Awaited<ReturnType<typeof scriptedOnTag>>;
    const atExit = () => disposalsAtExit.push(first.disposals() + second.disposals());
    first = await scriptedOnTag(tag, [STORE_WRITER], () => {}, undefined, atExit);
    second = await scriptedOnTag(tag, ["mail_send"], () => {}, undefined, atExit);
    let message = "no failure";
    try {
      tag.write("private", "google-read");
    } catch (err) {
      message = (err as Error).message;
    }
    expect({
      firstDisposed: first.disposals(),
      secondDisposed: second.disposals(),
      namesFirst: message.includes(STORE_WRITER),
      namesSecond: message.includes("mail_send"),
      exits: first.exits.concat(second.exits),
      disposalsAtExit,
    }).toEqual({
      firstDisposed: 1,
      secondDisposed: 1,
      namesFirst: true,
      namesSecond: true,
      exits: [1],
      disposalsAtExit: [2],
    });
  });

  it("F2e: a promotion failure still exits once when the logger throws", async () => {
    agent("ollama", "http://127.0.0.1:11434/v1");
    const tag = new ProvenanceTag();
    const f = await scriptedOnTag(tag, [STORE_WRITER], () => {
      throw new Error("logger boom");
    });
    let threw = false;
    try {
      tag.write("private", "google-read");
    } catch {
      threw = true;
    }
    expect({ threw, exits: f.exits }).toEqual({ threw: true, exits: [1] });
  });
});

describe("F3 — a disposed session's promotion listener", () => {
  it("F3a: after the session is disposed, promoting the shared tag does not run its listener", async () => {
    const tag = new ProvenanceTag();
    const f = grantedFactory([STORE_WRITER], { provenance: tag });
    await f.run();
    f.built.dispose();
    let threw = false;
    try {
      tag.write("private", "google-read");
    } catch {
      threw = true;
    }
    expect({ threw, exits: f.exits }).toEqual({ threw: false, exits: [] });
  });

  it("F3b: a disposed real session's listener is gone; the survivor's audit still runs", async () => {
    agent("ollama", "http://127.0.0.1:11434/v1");
    const tag = new ProvenanceTag();
    const first = await realSessionOnTag(tag, STORE_WRITER);
    const second = await realSessionOnTag(tag, "mail_send");
    first.session.dispose();
    let message = "no failure";
    try {
      tag.write("private", "google-read");
    } catch (err) {
      message = (err as Error).message;
    }
    expect({
      namesFirst: message.includes(STORE_WRITER),
      namesSecond: message.includes("mail_send"),
      firstDisposed: first.disposals(),
      secondDisposed: second.disposals(),
      exits: first.exits.concat(second.exits),
    }).toEqual({
      namesFirst: false,
      namesSecond: true,
      firstDisposed: 1,
      secondDisposed: 1,
      exits: [1],
    });
  });

  it("F3c: a session whose dispose throws keeps its listener, so the next promotion still audits and refuses it", async () => {
    agent("ollama", "http://127.0.0.1:11434/v1");
    const tag = new ProvenanceTag();
    const f = await scriptedOnTag(tag, [STORE_WRITER], () => {}, new Error("dispose boom"));
    let disposeThrew = false;
    try {
      f.built.dispose();
    } catch {
      disposeThrew = true;
    }
    let message = "no failure";
    try {
      tag.write("private", "google-read");
    } catch (err) {
      message = (err as Error).message;
    }
    expect({
      disposeThrew,
      refused: message.includes(STORE_WRITER),
      exits: f.exits,
    }).toEqual({ disposeThrew: true, refused: true, exits: [1] });
  });
});

// ── F4: the promotion audit through pi's REAL session factory ───────────────

describe("F4 — the promotion audit on a real pi session", () => {
  it("F4a: promotion refuses a real session whose registered tool writes to a store, and disposes it", async () => {
    agent("ollama", "http://127.0.0.1:11434/v1");
    const tag = new ProvenanceTag();
    const real = await realSessionOnTag(tag, STORE_WRITER);
    let message = "no failure";
    try {
      tag.write("private", "google-read");
    } catch (err) {
      message = (err as Error).message;
    }
    expect({
      refused:
        message.includes("refusing a private (google-read) session") &&
        message.includes(`${STORE_WRITER} writes to a store`),
      disposed: real.disposals(),
      exits: real.exits,
    }).toEqual({ refused: true, disposed: 1, exits: [1] });
  });

  it("F4b: on a real session, a tool the first recorded reason allows and the second forbids is refused when the second is recorded (bob#488)", async () => {
    agent("ollama", "http://127.0.0.1:11434/v1");
    const tag = new ProvenanceTag();
    const say = "reachy_say";
    const real = await realSessionOnTag(tag, say, []);
    const record = (reason: "voice-transcript" | "google-read") => {
      try {
        tag.write("private", reason);
        return "recorded";
      } catch (err) {
        return (err as Error).message;
      }
    };
    // voice-transcript's allow-list holds reachy_say; google-read's holds no tool.
    const first = record("voice-transcript");
    const firstDisposals = real.disposals();
    const second = record("google-read");
    expect({
      first,
      firstDisposals,
      reasons: tag.reasons,
      second,
      disposed: real.disposals(),
      exits: real.exits,
    }).toEqual({
      first: "recorded",
      firstDisposals: 0,
      reasons: ["voice-transcript", "google-read"],
      second: expect.stringMatching(
        new RegExp(
          `refusing a private \\(voice-transcript, google-read\\) session: ${say} is not on the google-read session's tool allow-list\\.$`,
        ),
      ),
      disposed: 1,
      exits: [1],
    });
  });
});

// ── F5: the creation and bind audits read the live tag (bob#485) ────────────
// A scripted session drives both stages: a scripted buildSession stands in for
// pi's session factory, and the test calls the scripted session's
// bindExtensions itself. F4 covers a real pi session.

/** A scripted session on `tag` holding flair_write; `onBuild` runs inside the scripted buildSession. */
async function scriptedBuild(tag: ProvenanceTag, onBuild: () => void = () => {}) {
  const { config } = resolveRunConfig({ name: AGENT, agentsRoot });
  const exits: number[] = [];
  const built = scripted([STORE_WRITER]);
  const factory = createBobRuntimeFactory({
    config: { ...config, extensionSources: [], capabilityBySource: {}, resident: false },
    policy: { tools: [STORE_WRITER], excludeTools: [], resident: false, allowResidentShell: false },
    buildSession: (async () => {
      onBuild();
      return { session: built };
    }) as never,
    deps: { log: () => {}, exit: (code) => exits.push(code) },
    provenance: tag,
  });
  const cwd = join(agentsRoot, AGENT, "work");
  const created = await factory({
    cwd,
    agentDir: config.piAgentDir,
    sessionManager: SessionManager.inMemory(cwd) as never,
  }).then(
    () => "created",
    (err: Error) => err.message,
  );
  return { created, exits, built };
}

describe("F5 — the creation and bind audits read the live tag", () => {
  it("F5a: a supplied tag promoted inside a scripted buildSession is refused at creation", async () => {
    agent("ollama", "http://127.0.0.1:11434/v1");
    const tag = new ProvenanceTag();
    const s = await scriptedBuild(tag, () => tag.write("private", "google-read"));
    expect(s.created).toMatch(privateRefusal("google-read"));
  });

  it("F5b: a supplied tag promoted after creation is refused when the scripted session's bindExtensions runs", async () => {
    agent("ollama", "http://127.0.0.1:11434/v1");
    const tag = new ProvenanceTag();
    const s = await scriptedBuild(tag);
    expect(s.created).toBe("created");
    try {
      tag.write("private", "google-read");
    } catch {
      // the promotion audit refuses too (F2c); this case is about the bind audit
    }
    const exitsBeforeBind = s.exits.length;
    const bind = await s.built.bindExtensions().then(
      () => "no refusal",
      (err: Error) => err.message,
    );
    expect({ exitedAtBind: s.exits.length > exitsBeforeBind, bind }).toEqual({
      exitedAtBind: true,
      bind: expect.stringMatching(privateRefusal("google-read")),
    });
  });
});
