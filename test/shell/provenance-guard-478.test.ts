// bob#478 stage 1: the provenance guard (#289's rule) — the auth×location
// matrix and URL rules (the round-3 precision note 1), the verb inventory (precision
// 2), the tag, and the guard's install predicate and creation refusal through
// bob's ONE factory. The proxy cases under node are in
// provenance-guard-node-478.test.ts; a live pi session is in
// provenance-guard-live-478.test.ts.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSessionFromServices,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { isFileEditTool } from "../../src/shell/edit-evidence.js";
import { writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { initAgent } from "../../src/shell/init.js";
import {
  functionPropertyNames,
  installProvenanceGuard,
  isProvenanceGuardVerb,
  MODEL_RUNTIME_VERBS,
  modelRuntimeVerbProblems,
  PRIVATE_MODEL_UNAVAILABLE,
  PROXY_VARIABLES,
  type PrivateReason,
  type ProvenanceBinding,
  type ProvenanceRow,
  ProvenanceTag,
  privateModelRefusal,
} from "../../src/shell/provenance-guard.js";
import { resolveRunConfig } from "../../src/shell/run.js";
import { type BobFactoryInput, createBobRuntimeFactory } from "../../src/shell/session.js";
import { RESIDENT_EXCLUDED_TOOLS } from "../../src/shell/tool-allowlist.js";
import { AGENT, basePolicy } from "./google-fake-478.js";

// ── a fake ModelRuntime with exactly the pi 1.7.0 inventory ──────────────────

class FakeRuntime {
  transport = 0;
  // The baseUrl each transport call read from the model it was handed.
  sentTo: unknown[] = [];
  // Every model object a transport verb received.
  received: unknown[] = [];
  stream(model: unknown, _context: unknown, _options: unknown) {
    this.transport += 1;
    this.received.push(model);
    this.sentTo.push((model as { baseUrl?: unknown } | undefined)?.baseUrl);
    return { result: async () => ({ stopReason: "stop" }) };
  }
  streamSimple(model: unknown, _context: unknown, _options: unknown) {
    this.transport += 1;
    this.received.push(model);
    this.sentTo.push((model as { baseUrl?: unknown } | undefined)?.baseUrl);
    return { result: async () => ({ stopReason: "stop" }) };
  }
  streamDeferred(model: unknown, _handle: unknown, _options: unknown) {
    this.transport += 1;
    this.received.push(model);
    this.sentTo.push((model as { baseUrl?: unknown } | undefined)?.baseUrl);
    return { result: async () => ({ stopReason: "stop" }) };
  }
  complete(model, context, options) {
    return this.stream(model, context, options).result();
  }
  completeSimple(model, context, options) {
    return this.streamSimple(model, context, options).result();
  }
  async fetchDeferred(model?: unknown) {
    this.transport += 1;
    this.received.push(model);
    this.sentTo.push((model as { baseUrl?: unknown } | undefined)?.baseUrl);
    return "fetched";
  }
  async cancelDeferred(model?: unknown) {
    this.transport += 1;
    this.received.push(model);
    this.sentTo.push((model as { baseUrl?: unknown } | undefined)?.baseUrl);
    return "cancelled";
  }
}
for (const name of MODEL_RUNTIME_VERBS.notTransport) {
  (FakeRuntime.prototype as unknown as Record<string, unknown>)[name] = () => undefined;
}
// The refused verbs' own bodies: each records that a call reached it.
const reachedRefused: string[] = [];
for (const name of MODEL_RUNTIME_VERBS.refused) {
  (FakeRuntime.prototype as unknown as Record<string, unknown>)[name] = () => {
    reachedRefused.push(name);
  };
}

const LOOPBACK = "http://127.0.0.1:11434/v1";
const PIN = "192.168.1.20";
const row = (
  auth: ProvenanceRow["auth"],
  endpoint: string | undefined,
  runtime = "local-a",
): ProvenanceRow => ({
  runtime,
  auth,
  endpoint,
});
const binding = (r: ProvenanceRow, env: Record<string, string> = {}): ProvenanceBinding => ({
  rows: [r],
  ratified: [PIN],
  env: () => env,
});
const model = (r: ProvenanceRow, baseUrl = r.endpoint) => ({
  provider: r.runtime,
  baseUrl,
  id: "m",
  api: "openai-completions",
});

/** The request verbs verbsOn calls: one transport call each when sent. */
const VERB_COUNT = 5;

/** Every verb's outcome on a private session: each refuses with zero transport calls, or each sends. */
async function verbsOn(b: ProvenanceBinding, m: unknown, opts: { private?: boolean } = {}) {
  const runtime = new FakeRuntime();
  const tag = new ProvenanceTag();
  if (opts.private !== false) tag.write("private", "google-read");
  installProvenanceGuard(runtime as never, { tag, binding: b });
  const r = runtime as unknown as Record<string, (...a: unknown[]) => unknown>;
  const call = (verb: string, ...args: unknown[]) => {
    const fn = r[verb];
    if (typeof fn !== "function") throw new Error(`${verb} is missing`);
    return fn(...args);
  };
  const outcomes: string[] = [];
  for (const verb of ["streamSimple", "stream", "streamDeferred"]) {
    const stream = call(verb, m, {}, {}) as { result(): Promise<{ errorMessage?: string }> };
    const message = (await stream.result()) ?? {};
    outcomes.push(message.errorMessage?.includes(PRIVATE_MODEL_UNAVAILABLE) ? "refused" : "sent");
  }
  for (const verb of ["fetchDeferred", "cancelDeferred"]) {
    outcomes.push(
      await (call(verb, m, "h", {}) as Promise<unknown>).then(
        () => "sent",
        (err: { code?: string }) => (err.code === PRIVATE_MODEL_UNAVAILABLE ? "refused" : "other"),
      ),
    );
  }
  const uniform = new Set(outcomes);
  if (uniform.size !== 1) throw new Error(`verbs disagree: ${outcomes.join(",")}`);
  return { outcome: outcomes[0], transport: runtime.transport };
}

describe("bob#478 provenance — the strict auth×location matrix", () => {
  it("a keyless row at http://localhost:11434 refuses; at 127.0.0.1 or [::1] it resolves local", async () => {
    const localhost = row({ kind: "none" }, "http://localhost:11434/v1");
    expect(await verbsOn(binding(localhost), model(localhost))).toEqual({
      outcome: "refused",
      transport: 0,
    });
    for (const endpoint of [LOOPBACK, "http://[::1]:11434/v1"]) {
      const r = row({ kind: "none" }, endpoint);
      expect(await verbsOn(binding(r), model(r))).toEqual({
        outcome: "sent",
        transport: VERB_COUNT,
      });
    }
  });

  it("an endpoint whose host is not written canonically refuses; the canonical spelling resolves local", async () => {
    for (const endpoint of [
      "http://127.1:11434/v1",
      "http://2130706433:11434/v1",
      "http://0x7f000001:11434/v1",
      "http://[0:0:0:0:0:0:0:1]:11434/v1",
    ]) {
      const r = row({ kind: "none" }, endpoint);
      expect(await verbsOn(binding(r), model(r)), endpoint).toEqual({
        outcome: "refused",
        transport: 0,
      });
    }
    const canonical = row({ kind: "none" }, LOOPBACK);
    expect(await verbsOn(binding(canonical), model(canonical))).toEqual({
      outcome: "sent",
      transport: VERB_COUNT,
    });
  });

  it("an endpoint with userinfo or a backslash in its authority refuses, even where the URL parser drops it", async () => {
    for (const endpoint of [
      String.raw`http://127.1:11434\@127.0.0.1`,
      String.raw`http://[0:0:0:0:0:0:0:1]:11434\@[::1]`,
      "http://@127.0.0.1:11434/v1",
      "http://:@127.0.0.1:11434/v1",
      String.raw`http://127.0.0.1:11434\@127.0.0.1/v1`,
    ]) {
      const r = row({ kind: "none" }, endpoint);
      expect(await verbsOn(binding(r), model(r)), endpoint).toEqual({
        outcome: "refused",
        transport: 0,
      });
    }
    const canonical = row({ kind: "none" }, LOOPBACK);
    expect(await verbsOn(binding(canonical), model(canonical))).toEqual({
      outcome: "sent",
      transport: VERB_COUNT,
    });
  });

  it("every refuse cell refuses with zero transport calls: keyed loopback, keyed LAN pin, vm/disk/login", async () => {
    const cells: ProvenanceRow[] = [
      row({ kind: "env", variable: "KEY_A" }, LOOPBACK),
      row({ kind: "env", variable: "KEY_A" }, "http://[::1]:8000/v1"),
      row({ kind: "env", variable: "KEY_A" }, `http://${PIN}:8000/v1`),
      ...(["vm", "disk", "login"] as const).flatMap((kind) => [
        row({ kind }, LOOPBACK),
        row({ kind }, `http://${PIN}:8000/v1`),
        row({ kind }, "https://hosted.example/v1"),
      ]),
      row({ kind: "none" }, "https://hosted.example/v1"),
      row({ kind: "none" }, "http://10.9.9.9:8000/v1"),
    ];
    for (const cell of cells) {
      expect(await verbsOn(binding(cell), model(cell)), JSON.stringify(cell)).toEqual({
        outcome: "refused",
        transport: 0,
      });
    }
    const pinned = row({ kind: "none" }, `http://${PIN}:8000/v1`);
    expect(await verbsOn(binding(pinned), model(pinned))).toEqual({
      outcome: "sent",
      transport: VERB_COUNT,
    });
  });

  it("a differing model.baseUrl, an unknown provider id, userinfo and a non-http(s) scheme refuse", async () => {
    const local = row({ kind: "none" }, LOOPBACK);
    for (const m of [
      model(local, "http://127.0.0.1:11435/v1"),
      model(local, "https://hosted.example/v1"),
      { ...model(local), provider: "other-runtime" },
      { baseUrl: LOOPBACK },
      undefined,
    ]) {
      expect(await verbsOn(binding(local), m), JSON.stringify(m)).toEqual({
        outcome: "refused",
        transport: 0,
      });
    }
    for (const endpoint of [
      "http://user:pw@127.0.0.1:11434/v1",
      "http://user@127.0.0.1:11434/v1",
      "ftp://127.0.0.1/v1",
      "file:///127.0.0.1",
      "not a url",
    ]) {
      const r = row({ kind: "none" }, endpoint);
      expect(await verbsOn(binding(r), model(r)), endpoint).toEqual({
        outcome: "refused",
        transport: 0,
      });
    }
    expect(
      await verbsOn(binding(row({ kind: "none" }, undefined)), {
        provider: "local-a",
        baseUrl: undefined,
      }),
    ).toEqual({
      outcome: "refused",
      transport: 0,
    });
  });

  it("a hostname in a direct binding's ratified set permits nothing", async () => {
    const r = row({ kind: "none" }, "http://localhost:11434/v1");
    expect(
      await verbsOn({ rows: [r], ratified: ["localhost"], env: () => ({}) }, model(r)),
    ).toEqual({
      outcome: "refused",
      transport: 0,
    });
  });

  it("a near miss of the ratified set refuses (exact literals, no prefix or CIDR)", async () => {
    for (const host of ["192.168.1.2", "192.168.1.200", "192.168.1.20.example", "192.168.1.21"]) {
      const r = row({ kind: "none" }, `http://${host}:8000/v1`);
      expect(await verbsOn(binding(r), model(r)), host).toEqual({
        outcome: "refused",
        transport: 0,
      });
    }
  });

  it("a set HTTP_PROXY, HTTPS_PROXY or ALL_PROXY (upper or lower case) refuses under bun, zero transport calls", async () => {
    expect([...PROXY_VARIABLES].sort()).toEqual(
      ["ALL_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "all_proxy", "http_proxy", "https_proxy"].sort(),
    );
    const local = row({ kind: "none" }, LOOPBACK);
    for (const name of PROXY_VARIABLES) {
      // The real process environment, as the guard reads it by default.
      const saved = process.env[name];
      process.env[name] = "http://127.0.0.1:3128";
      try {
        expect(await verbsOn({ rows: [local], ratified: [] }, model(local)), name).toEqual({
          outcome: "refused",
          transport: 0,
        });
      } finally {
        if (saved === undefined) delete process.env[name];
        else process.env[name] = saved;
      }
      expect(
        await verbsOn(binding(local, { [name]: "" }), model(local)),
        `${name} set empty`,
      ).toEqual({
        outcome: "refused",
        transport: 0,
      });
    }
  });

  it("an untagged session's requests pass the guard unchanged", async () => {
    const hosted = row({ kind: "login" }, "https://hosted.example/v1");
    expect(await verbsOn(binding(hosted), model(hosted), { private: false })).toEqual({
      outcome: "sent",
      transport: VERB_COUNT,
    });
  });

  it("the refusal names the rule, never a request's content", () => {
    const local = row({ kind: "none" }, "http://localhost:11434/v1");
    expect(privateModelRefusal(binding(local), model(local))).toBe(
      'the endpoint bound for "local-a" is not loopback or a host-ratified address',
    );
  });
});

describe("bob#478 provenance — the verb inventory", () => {
  it("classifies every ModelRuntime function-valued property of pi's real runtime, and nothing else", async () => {
    const runtime = await ModelRuntime.create({ modelsPath: null });
    const classified = new Set<string>([
      ...MODEL_RUNTIME_VERBS.wrapped,
      ...Object.keys(MODEL_RUNTIME_VERBS.delegating),
      ...MODEL_RUNTIME_VERBS.refused,
      ...MODEL_RUNTIME_VERBS.notTransport,
    ]);
    expect(new Set(functionPropertyNames(runtime))).toEqual(classified);
    expect(modelRuntimeVerbProblems(runtime)).toEqual([]);
    // Each verb is in exactly one state, and every pinned verb is a notTransport one.
    const states = [
      ...MODEL_RUNTIME_VERBS.wrapped,
      ...Object.keys(MODEL_RUNTIME_VERBS.delegating),
      ...MODEL_RUNTIME_VERBS.refused,
      ...MODEL_RUNTIME_VERBS.notTransport,
    ];
    expect(states.length).toBe(classified.size);
    for (const name of MODEL_RUNTIME_VERBS.pinned) {
      expect(MODEL_RUNTIME_VERBS.notTransport as readonly string[], name).toContain(name);
    }
  });

  it("fails on any other property, and on a missing wrapped verb", () => {
    const extra = new FakeRuntime() as unknown as Record<string, unknown>;
    extra.sendRaw = () => undefined;
    expect(() =>
      installProvenanceGuard(extra as never, {
        tag: new ProvenanceTag(),
        binding: { rows: [], ratified: [] },
      }),
    ).toThrow(/sendRaw is not in the verb inventory/);
    const accessor = new FakeRuntime();
    Object.defineProperty(accessor, "transportHook", { get: () => () => undefined });
    expect(modelRuntimeVerbProblems(accessor)).toEqual([
      "transportHook is not in the verb inventory",
    ]);
    const missing = new FakeRuntime() as unknown as Record<string, unknown>;
    Object.defineProperty(missing, "fetchDeferred", { value: undefined });
    expect(modelRuntimeVerbProblems(missing)).toEqual(["fetchDeferred is not a function"]);
  });

  it("replaces each wrapped verb on a fresh fake, leaves the rest alone, and keeps the replacement in place", () => {
    const runtime = new FakeRuntime();
    const before = Object.fromEntries(
      functionPropertyNames(runtime).map((n) => [
        n,
        (runtime as unknown as Record<string, unknown>)[n],
      ]),
    );
    installProvenanceGuard(runtime as never, {
      tag: new ProvenanceTag(),
      binding: { rows: [], ratified: [] },
    });
    const after = runtime as unknown as Record<string, unknown>;
    for (const name of [...MODEL_RUNTIME_VERBS.wrapped, ...MODEL_RUNTIME_VERBS.refused]) {
      expect(after[name], name).not.toBe(before[name]);
      expect(isProvenanceGuardVerb(after[name]), name).toBe(true);
    }
    for (const name of [
      ...Object.keys(MODEL_RUNTIME_VERBS.delegating),
      ...MODEL_RUNTIME_VERBS.notTransport,
    ]) {
      expect(after[name], name).toBe(before[name]);
    }
    expect(() => {
      after.streamSimple = () => undefined;
    }).toThrow();
    for (const name of MODEL_RUNTIME_VERBS.wrapped) {
      expect(
        () => Object.defineProperty(runtime, name, { value: () => undefined }),
        name,
      ).toThrow();
      expect(isProvenanceGuardVerb(after[name]), name).toBe(true);
    }
    expect(isProvenanceGuardVerb(after.streamSimple)).toBe(true);
    expect(() =>
      installProvenanceGuard(runtime as never, {
        tag: new ProvenanceTag(),
        binding: { rows: [], ratified: [] },
      }),
    ).toThrow(/already carries a provenance guard/);
  });

  it("wrapped, delegating, refused and pinned verbs are non-writable and non-configurable; the other notTransport verbs are left as they were", () => {
    const runtime = new FakeRuntime();
    installProvenanceGuard(runtime as never, {
      tag: new ProvenanceTag(),
      binding: { rows: [], ratified: [] },
    });
    const pinned = [
      ...MODEL_RUNTIME_VERBS.wrapped,
      ...Object.keys(MODEL_RUNTIME_VERBS.delegating),
      ...MODEL_RUNTIME_VERBS.refused,
      ...MODEL_RUNTIME_VERBS.pinned,
    ];
    for (const name of pinned) {
      const descriptor = Object.getOwnPropertyDescriptor(runtime, name);
      expect([descriptor?.writable, descriptor?.configurable], name).toEqual([false, false]);
      expect(() => {
        (runtime as unknown as Record<string, unknown>)[name] = () => "replaced";
      }, name).toThrow();
    }
    const unpinned = MODEL_RUNTIME_VERBS.notTransport.filter(
      (name) => !(MODEL_RUNTIME_VERBS.pinned as readonly string[]).includes(name),
    );
    expect(unpinned.length).toBeGreaterThan(0);
    for (const name of unpinned) {
      expect(Object.getOwnPropertyDescriptor(runtime, name), name).toBeUndefined();
    }
  });

  it("each refused verb throws before its own body runs, whatever the tag says", () => {
    for (const isPrivate of [false, true]) {
      reachedRefused.length = 0;
      const runtime = new FakeRuntime();
      const tag = new ProvenanceTag();
      if (isPrivate) tag.write("private", "google-read");
      installProvenanceGuard(runtime as never, { tag, binding: { rows: [], ratified: [] } });
      const r = runtime as unknown as Record<string, (...a: unknown[]) => unknown>;
      for (const name of MODEL_RUNTIME_VERBS.refused) {
        expect(() => r[name]?.({ provider: "p", id: "m" }, [], {}), name).toThrow(
          new RegExp(`${name} is refused`),
        );
      }
      expect(reachedRefused).toEqual([]);
      expect(runtime.transport).toBe(0);
    }
  });

  it("a complete calling stream passes (and is refused through it); an independent one fails", async () => {
    const hosted = row({ kind: "login" }, "https://hosted.example/v1");
    const delegating = new FakeRuntime();
    const tag = new ProvenanceTag();
    tag.write("private", "broker-result");
    installProvenanceGuard(delegating as never, { tag, binding: binding(hosted) });
    const message = (await delegating.complete(model(hosted), {}, {})) as { errorMessage?: string };
    expect(message.errorMessage).toContain(PRIVATE_MODEL_UNAVAILABLE);
    expect(delegating.transport).toBe(0);

    const independent = new FakeRuntime() as unknown as Record<string, unknown>;
    independent.complete = async () => "sent on its own transport";
    expect(() =>
      installProvenanceGuard(independent as never, { tag, binding: binding(hosted) }),
    ).toThrow(/complete does not delegate to stream/);
  });

  it("pins the delegating verbs: reassigning complete or completeSimple throws, and later calls still go through the guard", async () => {
    const hosted = row({ kind: "login" }, "https://hosted.example/v1");
    const runtime = new FakeRuntime();
    const tag = new ProvenanceTag();
    tag.write("private", "broker-result");
    installProvenanceGuard(runtime as never, { tag, binding: binding(hosted) });
    const r = runtime as unknown as Record<string, unknown>;
    for (const name of ["complete", "completeSimple"]) {
      expect(() => {
        r[name] = async () => "sent on its own transport";
      }, name).toThrow();
      expect(
        () => Object.defineProperty(runtime, name, { value: () => undefined }),
        name,
      ).toThrow();
    }
    for (const message of [
      (await runtime.complete(model(hosted), {}, {})) as { errorMessage?: string },
      (await runtime.completeSimple(model(hosted), {}, {})) as { errorMessage?: string },
    ]) {
      expect(message.errorMessage).toContain(PRIVATE_MODEL_UNAVAILABLE);
    }
    expect(runtime.transport).toBe(0);
  });

  it("decides on a frozen copy of the model and sends that copy: a baseUrl that turns hosted after its first read makes no hosted call", async () => {
    const local = row({ kind: "none" }, LOOPBACK);
    const runtime = new FakeRuntime();
    const tag = new ProvenanceTag();
    tag.write("private", "google-read");
    installProvenanceGuard(runtime as never, { tag, binding: binding(local) });
    const r = runtime as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const verb of [
      "streamSimple",
      "stream",
      "streamDeferred",
      "fetchDeferred",
      "cancelDeferred",
    ]) {
      let reads = 0;
      const shifting = {
        provider: "local-a",
        id: "m",
        api: "openai-completions",
        headers: { "x-a": "1" },
      };
      Object.defineProperty(shifting, "baseUrl", {
        enumerable: true,
        get: () => (reads++ === 0 ? LOOPBACK : "https://hosted.example/v1"),
      });
      const sent = (r[verb] as (...a: unknown[]) => unknown)(shifting, {}, {});
      if (sent instanceof Promise) await sent;
    }
    expect(runtime.sentTo).toEqual([LOOPBACK, LOOPBACK, LOOPBACK, LOOPBACK, LOOPBACK]);
    expect(runtime.received.length).toBe(5);
    for (const received of runtime.received as Array<{ baseUrl?: unknown; headers?: unknown }>) {
      expect(Object.isFrozen(received)).toBe(true);
      expect(Object.isFrozen(received.headers)).toBe(true);
      expect(() => {
        received.baseUrl = "https://hosted.example/v1";
      }).toThrow();
    }
  });

  it("pi's real complete() is refused through the guarded stream", async () => {
    const runtime = await ModelRuntime.create({ modelsPath: null });
    const tag = new ProvenanceTag();
    tag.write("private", "interpreter-input");
    installProvenanceGuard(runtime, { tag, binding: { rows: [], ratified: [] } });
    const message = await runtime.complete(
      {
        provider: "anthropic",
        id: "x",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
      } as never,
      { messages: [] } as never,
    );
    expect((message as { errorMessage?: string }).errorMessage).toContain(
      PRIVATE_MODEL_UNAVAILABLE,
    );
  });
});

describe("bob#478 provenance — the tag", () => {
  it("only the closed reason union tags a session private", () => {
    const tag = new ProvenanceTag();
    expect(() => tag.write("private", "composition" as PrivateReason)).toThrow(
      /closed reason union/,
    );
    expect(tag.isPrivate).toBe(false);
    tag.write("private", "voice-transcript");
    expect([tag.isPrivate, tag.reason]).toEqual([true, "voice-transcript"]);
  });

  it("removing stickiness fails: a later write cannot clear the tag, and the guard keeps refusing", async () => {
    const hosted = row({ kind: "login" }, "https://hosted.example/v1");
    const runtime = new FakeRuntime();
    const tag = new ProvenanceTag();
    installProvenanceGuard(runtime as never, { tag, binding: binding(hosted) });
    tag.write("private", "google-read");
    expect(() => tag.write("untagged")).toThrow(/sticky/);
    tag.write("private", "broker-result");
    expect([tag.isPrivate, tag.reason]).toEqual([true, "google-read"]);
    await runtime.fetchDeferred(model(hosted)).then(
      () => {
        throw new Error("sent");
      },
      (err: { code?: string }) => expect(err.code).toBe(PRIVATE_MODEL_UNAVAILABLE),
    );
    expect(runtime.transport).toBe(0);
  });

  it("an envelope makes an untagged session private before its next request", async () => {
    const hosted = row({ kind: "login" }, "https://hosted.example/v1");
    const runtime = new FakeRuntime();
    const tag = new ProvenanceTag();
    installProvenanceGuard(runtime as never, { tag, binding: binding(hosted) });
    expect(await runtime.fetchDeferred(model(hosted))).toBe("fetched");
    tag.receive({ class: "untagged", value: "x" }, "broker-result");
    tag.receive("plain text", "broker-result");
    expect(tag.isPrivate).toBe(false);
    tag.receive({ class: "private", value: "summary" }, "broker-result");
    expect(tag.isPrivate).toBe(true);
    await expect(runtime.fetchDeferred(model(hosted))).rejects.toMatchObject({
      code: PRIVATE_MODEL_UNAVAILABLE,
    });
    expect(runtime.transport).toBe(1);
  });
});

// ── through bob's ONE factory ────────────────────────────────────────────────

let root: string;
let agentsRoot: string;
let hostRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-478-guard-"));
  agentsRoot = join(root, "agents");
  hostRoot = join(root, "host");
});

afterEach(() => {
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

async function build(extra: Partial<BobFactoryInput> = {}) {
  const { config } = resolveRunConfig({ name: AGENT, agentsRoot });
  // A private session holds only its set point's tools; these hold none.
  const tools = extra.privateSession !== undefined ? [] : ["read"];
  const policy = { tools, excludeTools: [], resident: false, allowResidentShell: false };
  let built: { tools?: unknown; excludeTools?: unknown } | undefined;
  const factory = createBobRuntimeFactory({
    config: { ...config, extensionSources: [], capabilityBySource: {} },
    policy,
    deps: { log: () => {}, exit: () => {} },
    buildSession: (async (opts: Parameters<typeof createAgentSessionFromServices>[0]) => {
      built = { tools: opts.tools, excludeTools: opts.excludeTools };
      return createAgentSessionFromServices(opts);
    }) as never,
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
  (result.session as unknown as { dispose(): void }).dispose();
  return { guardVerbs, built, policy };
}

/** The verbs the guard puts in place: the wrapped and the refused ones. */
const GUARD_VERB_COUNT = MODEL_RUNTIME_VERBS.wrapped.length + MODEL_RUNTIME_VERBS.refused.length;

/** A stub runtime serving `provider` with a counting transport. */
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
      throw new Error("no transport in this test");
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

describe("bob#478 provenance — install predicate and creation refusal", () => {
  it("off: an agent with no Google policy and no private set point gets no provenance guard and an unchanged policy", async () => {
    agent("ollama", "http://127.0.0.1:11434/v1");
    for (const extra of [
      {},
      { privateSetPoints: { google: { hostRoot, agent: AGENT } } },
      { privateSetPoints: { voiceCapture: false } },
    ]) {
      const { guardVerbs, built, policy } = await build(extra);
      expect(guardVerbs, JSON.stringify(extra)).toEqual([]);
      expect(built?.tools).toEqual(policy.tools);
      expect(built?.excludeTools).toBeUndefined();
    }
    expect(isFileEditTool("write_soul")).toBe(false);
    expect(RESIDENT_EXCLUDED_TOOLS).toEqual([
      "bash",
      "write",
      "edit",
      "replace_lines",
      "powershell",
      "run",
      "apply_patch",
      "publish",
      "write_file",
      "edit_lines",
      "insert_after",
    ]);
  });

  it("a capture-enabled, Google-less agent gets the guard on an untagged session; a Google policy brings it too", async () => {
    agent("ollama", "http://127.0.0.1:11434/v1");
    expect((await build({ privateSetPoints: { voiceCapture: true } })).guardVerbs.sort()).toEqual(
      [...MODEL_RUNTIME_VERBS.wrapped, ...MODEL_RUNTIME_VERBS.refused].sort(),
    );
    writeGooglePolicy(hostRoot, basePolicy());
    expect(
      (await build({ privateSetPoints: { google: { hostRoot, agent: AGENT } } })).guardVerbs.sort(),
    ).toEqual([...MODEL_RUNTIME_VERBS.wrapped, ...MODEL_RUNTIME_VERBS.refused].sort());
  });

  it("a revoking or revoked agent keeps its guard: a non-active policy still counts as granted on the session path", async () => {
    agent("ollama", "http://127.0.0.1:11434/v1");
    for (const status of ["revoking", "revoked"]) {
      writeGooglePolicy(hostRoot, basePolicy({ status }));
      expect(
        (
          await build({ privateSetPoints: { google: { hostRoot, agent: AGENT } } })
        ).guardVerbs.sort(),
        status,
      ).toEqual([...MODEL_RUNTIME_VERBS.wrapped, ...MODEL_RUNTIME_VERBS.refused].sort());
    }
  });

  it("a capture-enabled, Google-less agent's hosted-configured voice session refuses at creation (PRIVATE_MODEL_UNAVAILABLE, zero transport calls)", async () => {
    agent("anthropic");
    const { runtime, calls } = await stubRuntime("anthropic", "claude-sonnet-4-6");
    await expect(
      build({
        privateSetPoints: { voiceCapture: true },
        privateSession: "voice-transcript",
        modelRuntime: runtime,
      }),
    ).rejects.toThrow(new RegExp(PRIVATE_MODEL_UNAVAILABLE));
    expect(calls.n).toBe(0);
  });

  it("hosted-configured private sessions refuse at creation, for every reason; a loopback keyless one is created", async () => {
    agent("anthropic");
    for (const reason of [
      "google-read",
      "broker-result",
      "interpreter-input",
      "voice-transcript",
    ] as const) {
      const { runtime, calls } = await stubRuntime("anthropic", "claude-sonnet-4-6");
      await expect(
        build({ privateSession: reason, modelRuntime: runtime }),
        reason,
      ).rejects.toThrow(/PRIVATE_MODEL_UNAVAILABLE: provider row "anthropic"/);
      expect(calls.n).toBe(0);
    }
    rmSync(join(agentsRoot, AGENT), { recursive: true, force: true });
    agent("ollama", "http://localhost:11434/v1");
    await expect(build({ privateSession: "voice-transcript" })).rejects.toThrow(
      /PRIVATE_MODEL_UNAVAILABLE: the endpoint bound for "ollama" is not loopback/,
    );
    rmSync(join(agentsRoot, AGENT), { recursive: true, force: true });
    agent("ollama", "http://127.0.0.1:11434/v1");
    expect((await build({ privateSession: "voice-transcript" })).guardVerbs.length).toBe(
      GUARD_VERB_COUNT,
    );
  });

  it("a Google policy's LAN-model pin is the ratified set: a keyless row at the pin is created private", async () => {
    agent("ollama", `http://${basePolicy().lanModelPins[0]}:11434/v1`);
    await expect(build({ privateSession: "google-read" })).rejects.toThrow(
      /not loopback or a host-ratified/,
    );
    writeGooglePolicy(hostRoot, basePolicy());
    const ok = await build({
      privateSession: "google-read",
      privateSetPoints: { google: { hostRoot, agent: AGENT } },
    });
    expect(ok.guardVerbs.length).toBe(GUARD_VERB_COUNT);
  });
});
