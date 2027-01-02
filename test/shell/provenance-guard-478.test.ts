// bob#478 stage 1: the provenance guard (#289's rule) — the auth×location
// matrix and URL rules (the round-3 precision note 1), the verb inventory (precision
// 2), the tag, and the guard's install predicate and creation refusal through
// bob's ONE factory; then the provider operations on pi's real runtime and
// their inventory. The proxy cases under node are in
// provenance-guard-node-478.test.ts; a live pi session is in
// provenance-guard-live-478.test.ts.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import {
  createAgentSessionFromServices,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { isFileEditTool } from "../../src/shell/edit-evidence.js";
import { writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { initAgent } from "../../src/shell/init.js";
import {
  functionPropertyNames,
  installProvenanceGuard,
  isOperationOrItsGuard,
  isProvenanceGuardVerb,
  isProviderOperationGuard,
  MODEL_RUNTIME_VERBS,
  modelRuntimeVerbProblems,
  PRIVATE_MODEL_UNAVAILABLE,
  PROVIDER_OPERATIONS,
  PROXY_VARIABLES,
  type PrivateReason,
  type ProvenanceBinding,
  type ProvenanceRow,
  ProvenanceTag,
  privateModelRefusal,
  providerConfigProblems,
  providerOperationProblems,
  providerStoreProblems,
} from "../../src/shell/provenance-guard.js";
import { resolveRunConfig } from "../../src/shell/run.js";
import { type BobFactoryInput, createBobRuntimeFactory } from "../../src/shell/session.js";
import { RESIDENT_EXCLUDED_TOOLS } from "../../src/shell/tool-allowlist.js";
import { AGENT, basePolicy } from "./google-fake-478.js";

// ── a fake ModelRuntime with exactly the pi 1.7.0 inventory ──────────────────

/** A provider collection with the pi-ai 1.7.0 `Models` inventory, holding none. */
class FakeModels {
  providers = new Map<string, unknown>();
  async complete(model, context, options) {
    return this.stream(model, context, options).result();
  }
  async completeSimple(model, context, options) {
    return this.streamSimple(model, context, options).result();
  }
  stream(_model: unknown, _context: unknown, _options: unknown) {
    return { result: async () => ({ stopReason: "stop" }) };
  }
  streamSimple(_model: unknown, _context: unknown, _options: unknown) {
    return { result: async () => ({ stopReason: "stop" }) };
  }
}
for (const name of [
  ...PROVIDER_OPERATIONS.models.request,
  ...PROVIDER_OPERATIONS.models.refused,
  ...PROVIDER_OPERATIONS.models.storage,
  ...PROVIDER_OPERATIONS.models.lookup,
  ...PROVIDER_OPERATIONS.models.other,
]) {
  if (name === "stream" || name === "streamSimple") continue;
  (FakeModels.prototype as unknown as Record<string, unknown>)[name] = () => undefined;
}

class FakeRuntime {
  transport = 0;
  // The provider stores the guard reads, empty.
  models = new FakeModels();
  defaultBuiltins = new Map<string, unknown>();
  builtins = new Map<string, unknown>();
  nativeExtensionProviders = new Map<string, unknown>();
  extensionProviders = new Map<string, unknown>();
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
  model: "m",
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

  it("another model than the session's configured one refuses at the same provider and address", async () => {
    const local = row({ kind: "none" }, LOOPBACK);
    for (const id of ["m2", "M", "", undefined]) {
      const other = { ...model(local), id };
      expect(await verbsOn(binding(local), other), String(id)).toEqual({
        outcome: "refused",
        transport: 0,
      });
      expect(await verbsOn(binding(local), other, { private: false }), String(id)).toEqual({
        outcome: "sent",
        transport: VERB_COUNT,
      });
    }
    expect(privateModelRefusal(binding(local), { ...model(local), id: "m2" })).toBe(
      "the request's model is not the one bob bound for this session",
    );
  });

  it("a hostname in a direct binding's ratified set permits nothing", async () => {
    const r = row({ kind: "none" }, "http://localhost:11434/v1");
    expect(
      await verbsOn({ rows: [r], model: "m", ratified: ["localhost"], env: () => ({}) }, model(r)),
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
        expect(
          await verbsOn({ rows: [local], model: "m", ratified: [] }, model(local)),
          name,
        ).toEqual({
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
        binding: { rows: [], model: "m", ratified: [] },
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

  it("requires both registration verbs: install refuses before anything is wrapped or pinned", () => {
    for (const name of MODEL_RUNTIME_VERBS.registration) {
      for (const value of [undefined, 42]) {
        const runtime = new FakeRuntime() as unknown as Record<string, unknown>;
        Object.defineProperty(runtime, name, { value, writable: true, configurable: true });
        const verbs = [
          ...MODEL_RUNTIME_VERBS.wrapped,
          ...MODEL_RUNTIME_VERBS.pinned,
          ...MODEL_RUNTIME_VERBS.refused,
          ...Object.keys(MODEL_RUNTIME_VERBS.delegating),
          ...MODEL_RUNTIME_VERBS.registration.filter((verb) => verb !== name),
        ];
        const before = new Map<string, unknown>(verbs.map((verb) => [verb, runtime[verb]]));
        // Each store holds one entry before install. An entry overwritten
        // under its own key keeps the store's names and size, so compare each
        // store's keys and each value's identity as well as the own members
        // and sizes below.
        const stores = (): Record<string, Map<unknown, unknown>> => ({
          defaultBuiltins: runtime.defaultBuiltins as Map<unknown, unknown>,
          builtins: runtime.builtins as Map<unknown, unknown>,
          nativeExtensionProviders: runtime.nativeExtensionProviders as Map<unknown, unknown>,
          extensionProviders: runtime.extensionProviders as Map<unknown, unknown>,
          "models.providers": (runtime.models as { providers: Map<unknown, unknown> }).providers,
        });
        const seeded = new Map(
          Object.entries(stores()).map(([key]) => [key, { seed: key }] as const),
        );
        for (const [key, store] of Object.entries(stores())) {
          store.set(`seed-${key}`, seeded.get(key));
        }
        const entriesBefore = Object.fromEntries(
          Object.entries(stores()).map(([key, store]) => [key, [...store.entries()]]),
        );
        const expectStoresUnchanged = (label: string): void => {
          for (const [key, store] of Object.entries(stores())) {
            const entries = entriesBefore[key];
            expect([...store.keys()], `${label} ${key} keys`).toEqual(
              entries.map(([entryKey]) => entryKey),
            );
            for (const [entryKey, entryValue] of entries) {
              expect(store.get(entryKey), `${label} ${key} ${String(entryKey)}`).toBe(entryValue);
            }
          }
        };
        // Own members of the runtime, its models collection and each provider
        // store, and each store's size: install adds its wrappers and pins as
        // own members.
        const holders = (): Record<string, object> => ({
          runtime,
          models: runtime.models as object,
          "models.providers": (runtime.models as { providers: object }).providers,
          defaultBuiltins: runtime.defaultBuiltins as object,
          builtins: runtime.builtins as object,
          nativeExtensionProviders: runtime.nativeExtensionProviders as object,
          extensionProviders: runtime.extensionProviders as object,
        });
        const ownNames = () =>
          Object.fromEntries(
            Object.entries(holders()).map(([key, holder]) => [
              key,
              {
                names: Object.getOwnPropertyNames(holder).sort(),
                size: holder instanceof Map ? holder.size : null,
              },
            ]),
          );
        const ownBefore = ownNames();
        expect(() =>
          installProvenanceGuard(runtime as never, {
            tag: new ProvenanceTag(),
            binding: { rows: [], model: "m", ratified: [] },
          }),
        ).toThrow(new RegExp(`${name} is not a function`));
        for (const verb of verbs) {
          expect(runtime[verb], verb).toBe(before.get(verb));
          expect(Object.getOwnPropertyDescriptor(runtime, verb), verb).toBeUndefined();
        }
        expect(ownNames(), `${name} ${String(value)}`).toEqual(ownBefore);
        expectStoresUnchanged(`${name} ${String(value)}`);
      }
    }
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
      binding: { rows: [], model: "m", ratified: [] },
    });
    const after = runtime as unknown as Record<string, unknown>;
    for (const name of [...MODEL_RUNTIME_VERBS.wrapped, ...MODEL_RUNTIME_VERBS.refused]) {
      expect(after[name], name).not.toBe(before[name]);
      expect(isProvenanceGuardVerb(after[name]), name).toBe(true);
    }
    const replaced: readonly string[] = [
      ...MODEL_RUNTIME_VERBS.composing,
      "registerNativeProvider",
      "registerProvider",
    ];
    for (const name of replaced) {
      expect(after[name], name).not.toBe(before[name]);
      expect(isProvenanceGuardVerb(after[name]), name).toBe(false);
    }
    for (const name of [
      ...Object.keys(MODEL_RUNTIME_VERBS.delegating),
      ...MODEL_RUNTIME_VERBS.notTransport.filter((n) => !replaced.includes(n)),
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
        binding: { rows: [], model: "m", ratified: [] },
      }),
    ).toThrow(/already carries a provenance guard/);
  });

  it("wrapped, delegating, refused and pinned verbs are non-writable and non-configurable; the other notTransport verbs are left as they were", () => {
    const runtime = new FakeRuntime();
    installProvenanceGuard(runtime as never, {
      tag: new ProvenanceTag(),
      binding: { rows: [], model: "m", ratified: [] },
    });
    const pinned = [
      ...MODEL_RUNTIME_VERBS.wrapped,
      ...Object.keys(MODEL_RUNTIME_VERBS.delegating),
      ...MODEL_RUNTIME_VERBS.refused,
      ...MODEL_RUNTIME_VERBS.pinned,
      "registerNativeProvider",
      "registerProvider",
    ];
    for (const name of pinned) {
      const descriptor = Object.getOwnPropertyDescriptor(runtime, name);
      expect([descriptor?.writable, descriptor?.configurable], name).toEqual([false, false]);
      expect(() => {
        (runtime as unknown as Record<string, unknown>)[name] = () => "replaced";
      }, name).toThrow();
    }
    const unpinned = MODEL_RUNTIME_VERBS.notTransport.filter(
      (name) => !(pinned as readonly string[]).includes(name),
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
      installProvenanceGuard(runtime as never, {
        tag,
        binding: { rows: [], model: "m", ratified: [] },
      });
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
    installProvenanceGuard(runtime, { tag, binding: { rows: [], model: "m", ratified: [] } });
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

  it("a keyed row's session is created with a caller-held tag, and its registered config and provider are guarded", async () => {
    agent("openrouter");
    const saved = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "fixture-not-a-key";
    try {
      const { config } = resolveRunConfig({ name: AGENT, agentsRoot });
      const runtime = await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsStore: new InMemoryModelsStore(),
        modelsPath: join(config.piAgentDir, "models.json"),
      });
      const { guardVerbs } = await build({
        provenance: new ProvenanceTag(),
        modelRuntime: runtime,
      });
      expect(guardVerbs.length).toBe(GUARD_VERB_COUNT);
      const registered = runtime.getRegisteredProviderConfig("openrouter");
      expect(isProviderOperationGuard(registered?.streamSimple)).toBe(true);
      expect(isProviderOperationGuard(runtime.getProvider("openrouter")?.streamSimple)).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = saved;
    }
  });
});

// ── provider operations on pi's real runtime ─────────────────────────────────

const STUB_API = "bob-provider-stub-api";
const STUB_SOURCE = "bob-provider-operations-test";
const HOSTED = "https://hosted.example/v1";
const CONTEXT = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
const HANDLE = { id: "handle-a" };
const STUB_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const STUB_MODEL = {
  id: "m",
  name: "M",
  api: STUB_API,
  reasoning: false,
  input: ["text"],
  cost: STUB_COST,
  contextWindow: 262_144,
  maxTokens: 4096,
};

/** Calls that reached a provider's own code, and calls of `models.getAuth`. */
type StubCounts = { provider: number; getAuth: number };
let stubCounts: StubCounts = { provider: 0, getAuth: 0 };
/** The models `answered` was called with. */
const received: unknown[] = [];

/** A completed response, counted as one provider call. */
function answered(model: unknown) {
  stubCounts.provider += 1;
  received.push(model);
  const named = (model ?? {}) as { provider?: unknown; id?: unknown };
  const stream = createAssistantMessageEventStream();
  stream.end({
    ...fauxAssistantMessage("ok"),
    provider: String(named.provider),
    model: String(named.id),
  });
  return stream;
}

/** A native provider whose request, image and classifier operations count as provider calls. */
function nativeStub(id: string, baseUrl: string) {
  return {
    id,
    name: id,
    baseUrl,
    auth: {
      apiKey: {
        name: "stub",
        check: async () => ({ source: "stub", type: "api_key" as const }),
        resolve: async () => ({ auth: { apiKey: "fixture-key" }, source: "stub" }),
      },
    },
    getModels: () => [{ ...STUB_MODEL, provider: id, baseUrl }],
    stream: (model: unknown) => answered(model),
    streamSimple: (model: unknown) => answered(model),
    fetchDeferred: (model: unknown) => answered(model),
    cancelDeferred: async () => {
      stubCounts.provider += 1;
    },
    generateImages: async () => {
      stubCounts.provider += 1;
      return {};
    },
    classify: async () => {
      stubCounts.provider += 1;
      return {};
    },
  };
}

/** A registered provider config whose streamSimple, image and classifier implementations count. */
function configStub(baseUrl: string) {
  return {
    name: "Stub config",
    apiKey: "fixture-key",
    api: STUB_API,
    baseUrl,
    streamSimple: ((model: unknown) => answered(model)) as never,
    images: {
      "bob-stub-images": {
        generateImages: async () => {
          stubCounts.provider += 1;
          return {};
        },
      },
    } as never,
    classifiers: {
      "bob-stub-classifier": {
        classify: async () => {
          stubCounts.provider += 1;
          return {};
        },
      },
    } as never,
    models: [STUB_MODEL] as never,
  };
}

const LOCAL_ROWS = ["local-a", "local-n", "local-x"] as const;

/**
 * pi's real runtime with three kinds of provider for each location: `-a` from
 * models.json (composed, served by the stub API), `-n` a native registration,
 * `-x` a registered config. `models.getAuth` counts its calls. Guarded with a
 * keyless loopback row for each `local-` provider; untagged unless `tagged`.
 */
async function providerRuntime(
  options: { tagged?: boolean; install?: boolean; tag?: ProvenanceTag } = {},
) {
  const dir = mkdtempSync(join(root, "provider-ops-"));
  const row = (baseUrl: string) => ({
    baseUrl,
    api: STUB_API,
    apiKey: "fixture-key",
    models: [STUB_MODEL],
  });
  writeFileSync(
    join(dir, "models.json"),
    JSON.stringify({ providers: { "local-a": row(LOOPBACK), "hosted-a": row(HOSTED) } }),
  );
  // In-memory credential and catalog stores: no auth or catalog file is written.
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: join(dir, "models.json"),
  });
  runtime.registerNativeProvider(nativeStub("local-n", LOOPBACK) as never);
  runtime.registerNativeProvider(nativeStub("hosted-n", HOSTED) as never);
  runtime.registerProvider("local-x", configStub(LOOPBACK));
  runtime.registerProvider("hosted-x", configStub(HOSTED));
  await runtime.refresh({ allowNetwork: false });
  const models = runtime.models as unknown as Record<string, (...a: unknown[]) => unknown>;
  const getAuth = models.getAuth.bind(models);
  models.getAuth = (...args: unknown[]) => {
    stubCounts.getAuth += 1;
    return getAuth(...args);
  };
  const tag = options.tag ?? new ProvenanceTag();
  if (options.tagged === true) tag.write("private", "google-read");
  if (options.install !== false) {
    installProvenanceGuard(runtime, {
      tag,
      binding: {
        rows: LOCAL_ROWS.map((id) => ({ runtime: id, auth: { kind: "none" }, endpoint: LOOPBACK })),
        model: "m",
        ratified: [],
        env: () => ({}),
      },
    });
    // As in a session: the services refresh after the guard installs.
    await runtime.refresh({ allowNetwork: false });
  }
  const modelOf = (provider: string) => {
    const found = runtime.getModel(provider, "m");
    if (found === undefined) throw new Error(`no model ${provider}/m`);
    return found;
  };
  return { runtime, tag, modelOf };
}

/**
 * How one call ended: `sent` (a stream or completion that ended without an
 * error, or a fulfilled promise with no message, as a cancellation is),
 * `refused` (PRIVATE_MODEL_UNAVAILABLE delivered through the returned stream
 * or promise), `failed` (any other error result or rejection) or `threw` (the
 * call threw before returning).
 */
type Outcome = {
  result: "sent" | "refused" | "failed" | "threw";
  provider: number;
  getAuth: number;
};

type Ending = { stopReason?: unknown; errorMessage?: unknown } | undefined;

/** How a call ended (see Outcome). */
async function endingOf(call: () => unknown): Promise<Outcome["result"]> {
  let returned: unknown;
  try {
    returned = call();
  } catch {
    return "threw";
  }
  try {
    const ending: Ending =
      returned !== null && typeof returned === "object" && "result" in returned
        ? await (returned as { result(): Promise<Ending> }).result()
        : ((await returned) as Ending);
    if (
      ending === undefined ||
      (ending.errorMessage === undefined && ending.stopReason !== "error")
    ) {
      return "sent";
    }
    return String(ending.errorMessage).includes(PRIVATE_MODEL_UNAVAILABLE) ? "refused" : "failed";
  } catch (error) {
    return (error as { code?: unknown }).code === PRIVATE_MODEL_UNAVAILABLE ? "refused" : "failed";
  }
}

/** What one call did, and the provider and getAuth calls it added. */
async function outcomeOf(call: () => unknown): Promise<Outcome> {
  const before = { ...stubCounts };
  const result = await endingOf(call);
  return {
    result,
    provider: stubCounts.provider - before.provider,
    getAuth: stubCounts.getAuth - before.getAuth,
  };
}

type Provider = Record<string, (...a: unknown[]) => unknown>;
type Raw = Record<string, Map<string, Provider> & { get(id: string): Provider }>;

/** Each acquisition route, as a call of `kind`'s provider for `model`'s provider id. */
async function routes(runtime: ModelRuntime, modelOf: (p: string) => unknown, kind: string) {
  const composed = modelOf(`${kind}-a`);
  const native = modelOf(`${kind}-n`);
  const config = modelOf(`${kind}-x`);
  const registry = new ModelRegistry(runtime);
  const raw = runtime as unknown as Raw;
  const models = runtime.models as unknown as Record<string, (...a: unknown[]) => unknown> & {
    providers: Map<string, Provider>;
  };
  const provider = (value: unknown) => value as Provider;
  // prepareRequest resolves the credential when called (credential material is
  // outside the policy); the counts below are taken after it returns.
  const prepared = await runtime.prepareRequest(composed as never);
  return {
    composeProvider: () =>
      provider(runtime.composeProvider(`${kind}-a`)).streamSimple(composed, CONTEXT),
    recomposeProvider: () =>
      provider(runtime.recomposeProvider(`${kind}-a`)).streamSimple(composed, CONTEXT),
    getProvider: () => provider(runtime.getProvider(`${kind}-a`)).streamSimple(composed, CONTEXT),
    getProviders: () =>
      provider(runtime.getProviders().find((p) => p.id === `${kind}-a`)).streamSimple(
        composed,
        CONTEXT,
      ),
    "ctx.modelRegistry.getProvider": () =>
      provider(registry.getProvider(`${kind}-a`)).streamSimple(composed, CONTEXT),
    "prepareRequest's provider": () =>
      provider(prepared.provider).streamSimple(prepared.model, CONTEXT, prepared.options),
    getRegisteredNativeProvider: () =>
      provider(runtime.getRegisteredNativeProvider(`${kind}-n`)).streamSimple(native, CONTEXT),
    "getRegisteredProviderConfig callback": () =>
      provider(runtime.getRegisteredProviderConfig(`${kind}-x`)).streamSimple(config, CONTEXT),
    "models.streamSimple": () => models.streamSimple(composed, CONTEXT),
    "models.providers": () => models.providers.get(`${kind}-a`)?.streamSimple(composed, CONTEXT),
    nativeExtensionProviders: () =>
      raw.nativeExtensionProviders.get(`${kind}-n`).streamSimple(native, CONTEXT),
    extensionProviders: () => raw.extensionProviders.get(`${kind}-x`).streamSimple(config, CONTEXT),
    "provider fetchDeferred": () =>
      provider(runtime.getProvider(`${kind}-n`)).fetchDeferred(native, HANDLE),
    "provider cancelDeferred": () =>
      provider(runtime.getProvider(`${kind}-n`)).cancelDeferred(native, HANDLE),
    "models.fetchDeferred": () => models.fetchDeferred(native, HANDLE),
    "models.cancelDeferred": () => models.cancelDeferred(native, HANDLE),
    "runtime fetchDeferred": () => runtime.fetchDeferred(native as never, HANDLE as never),
    "runtime cancelDeferred": () => runtime.cancelDeferred(native as never, HANDLE as never),
    "provider stream": () => provider(runtime.getProvider(`${kind}-a`)).stream(composed, CONTEXT),
    "models.stream": () => models.stream(composed, CONTEXT),
    "models.streamDeferred": () => models.streamDeferred(native, HANDLE),
    "models.complete": () => models.complete(composed, CONTEXT),
    "models.completeSimple": () => models.completeSimple(composed, CONTEXT),
    // Last: it replaces the stored provider for `${kind}-a`.
    "models.providers write": () => {
      const baseUrl = kind === "local" ? LOOPBACK : HOSTED;
      models.providers.set(`${kind}-a`, nativeStub(`${kind}-a`, baseUrl) as never);
      return models.providers.get(`${kind}-a`)?.streamSimple(composed, CONTEXT);
    },
  } as Record<string, () => unknown>;
}

/** Each route whose outcome differs from `expected(route)`, named with what it did. */
async function unexpectedOutcomes(
  table: Record<string, () => unknown>,
  expected: (route: string) => Outcome,
): Promise<string[]> {
  const unexpected: string[] = [];
  for (const [route, call] of Object.entries(table)) {
    const found = await outcomeOf(call);
    if (JSON.stringify(found) !== JSON.stringify(expected(route))) {
      unexpected.push(`${route}: ${JSON.stringify(found)}`);
    }
  }
  return unexpected;
}

describe("provider operations follow the session's model policy", () => {
  beforeEach(() => {
    stubCounts = { provider: 0, getAuth: 0 };
    registerApiProvider(
      {
        api: STUB_API,
        stream: ((model: unknown) => answered(model)) as never,
        streamSimple: ((model: unknown) => answered(model)) as never,
      },
      STUB_SOURCE,
    );
  });
  afterEach(() => {
    unregisterApiProviders(STUB_SOURCE);
  });

  it("a provider captured through the extension registry obeys later provenance promotion", async () => {
    const { runtime, tag, modelOf } = await providerRuntime();
    const hosted = modelOf("hosted-a");
    const captured = new ModelRegistry(runtime).getProvider("hosted-a") as unknown as Provider;
    const method = captured.streamSimple;
    expect(await outcomeOf(() => captured.streamSimple(hosted, CONTEXT))).toEqual({
      result: "sent",
      provider: 1,
      getAuth: 0,
    });
    tag.write("private", "google-read");
    for (const call of [
      () => captured.streamSimple(hosted, CONTEXT),
      () => method(hosted, CONTEXT),
    ]) {
      expect(await outcomeOf(call)).toEqual({ result: "refused", provider: 0, getAuth: 0 });
    }
  });

  it("a provider captured before rebuildProviders still refuses after the stored object was replaced, and so does the new one", async () => {
    const { runtime, tag, modelOf } = await providerRuntime();
    const hosted = modelOf("hosted-a");
    const before = runtime.getProvider("hosted-a") as unknown as Provider;
    expect((await outcomeOf(() => before.streamSimple(hosted, CONTEXT))).provider).toBe(1);
    runtime.rebuildProviders();
    const after = runtime.getProvider("hosted-a") as unknown as Provider;
    expect(after).not.toBe(before);
    tag.write("private", "voice-transcript");
    expect(await outcomeOf(() => before.streamSimple(hosted, CONTEXT))).toEqual({
      result: "refused",
      provider: 0,
      getAuth: 0,
    });
    expect(await outcomeOf(() => after.streamSimple(hosted, CONTEXT))).toEqual({
      result: "refused",
      provider: 0,
      getAuth: 0,
    });
  });

  it("the acquisition routes refuse a hosted request once the tag is promoted, with no provider or getAuth call", async () => {
    const { runtime, modelOf } = await providerRuntime({ tagged: true });
    const table = await routes(runtime, modelOf, "hosted");
    expect(Object.keys(table).length).toBe(24);
    const refused: Outcome = { result: "refused", provider: 0, getAuth: 0 };
    expect(await unexpectedOutcomes(table, () => refused)).toEqual([]);
  });

  it("the same routes send an untagged session's local request once each, with the credential resolved at most once", async () => {
    const { runtime, modelOf } = await providerRuntime();
    const table = await routes(runtime, modelOf, "local");
    // models.* and the runtime's verbs resolve the credential themselves.
    const resolving = new Set([
      "models.streamSimple",
      "models.fetchDeferred",
      "models.cancelDeferred",
      "runtime fetchDeferred",
      "runtime cancelDeferred",
      "models.stream",
      "models.streamDeferred",
      "models.complete",
      "models.completeSimple",
    ]);
    const sent = (route: string) => ({
      result: "sent" as const,
      provider: 1,
      getAuth: resolving.has(route) ? 1 : 0,
    });
    expect(await unexpectedOutcomes(table, sent)).toEqual([]);
    const local = modelOf("local-a");
    for (const verb of ["streamSimple", "stream"] as const) {
      expect(await outcomeOf(() => runtime[verb](local, CONTEXT as never)), verb).toEqual({
        result: "sent",
        provider: 1,
        getAuth: 1,
      });
    }
  });

  it("the same routes refuse a private session's request for its own local model, and say why", async () => {
    const { runtime, modelOf } = await providerRuntime({ tagged: true });
    const table = await routes(runtime, modelOf, "local");
    // The runtime's own verbs take the model and resolve the credential; without bob's
    // transport they end at a provider object.
    const resolving = new Set(["runtime fetchDeferred", "runtime cancelDeferred"]);
    const refused = (route: string) => ({
      result: "refused" as const,
      provider: 0,
      getAuth: resolving.has(route) ? 1 : 0,
    });
    expect(await unexpectedOutcomes(table, refused)).toEqual([]);
    const local = modelOf("local-a");
    for (const target of [runtime.getProvider("local-a"), runtime.models]) {
      const stream = (target as unknown as Provider).streamSimple(local, CONTEXT);
      const ending = await (stream as { result(): Promise<Ending> }).result();
      expect(ending?.errorMessage).toBe(
        "bob: PRIVATE_MODEL_UNAVAILABLE: a private session sends its requests only through the runtime",
      );
    }
  });

  it("generateImages and classify through a provider object, a registered config or the models collection refuse on a guarded runtime, whatever the tag", async () => {
    for (const tagged of [false, true]) {
      const { runtime } = await providerRuntime({ tagged });
      const models = runtime.models as unknown as Provider;
      const native = runtime.getProvider("local-n") as unknown as Provider;
      const composed = runtime.composeProvider("hosted-x") as unknown as Provider;
      const config = runtime.getRegisteredProviderConfig("hosted-x") as unknown as {
        images: Record<string, Provider>;
        classifiers: Record<string, Provider>;
      };
      const image = { ...STUB_MODEL, type: "image", api: "bob-stub-images", provider: "hosted-x" };
      const classifier = {
        ...STUB_MODEL,
        type: "classifier",
        api: "bob-stub-classifier",
        provider: "hosted-x",
      };
      const calls: Array<[RegExp, () => unknown]> = [
        [/generateImages is refused/, () => native.generateImages(image, { prompt: "a" })],
        [/classify is refused/, () => native.classify(classifier, { input: "a" })],
        [/generateImages is refused/, () => composed.generateImages(image, { prompt: "a" })],
        [/classify is refused/, () => composed.classify(classifier, { input: "a" })],
        [
          /generateImages is refused/,
          () => config.images["bob-stub-images"].generateImages(image, { prompt: "a" }),
        ],
        [
          /classify is refused/,
          () => config.classifiers["bob-stub-classifier"].classify(classifier, { input: "a" }),
        ],
        [/generateImages is refused/, () => models.generateImages(image, { prompt: "a" })],
        [/classify is refused/, () => models.classify(classifier, { input: "a" })],
      ];
      for (const [refusal, call] of calls) expect(call, `tagged ${tagged}`).toThrow(refusal);
      expect(stubCounts).toEqual({ provider: 0, getAuth: 0 });
    }
  });

  it("a guarded provider and a guarded config are frozen", async () => {
    const { runtime } = await providerRuntime();
    const config = runtime.getRegisteredProviderConfig("local-x") as unknown as {
      images: Record<string, object>;
    };
    const targets: Record<string, unknown> = {
      provider: runtime.getProvider("local-n"),
      config,
      "config.images": config.images,
      "config.images entry": config.images["bob-stub-images"],
    };
    for (const [name, target] of Object.entries(targets)) {
      expect(Object.isFrozen(target), name).toBe(true);
      expect(() => {
        (target as Record<string, unknown>).streamSimple = () => undefined;
      }, name).toThrow();
    }
  });

  it("a request is sent on one frozen copy of its model: a baseUrl that changes after its first read reaches the provider as the first value", async () => {
    const { runtime, modelOf } = await providerRuntime();
    // LOOPBACK on the first read, HOSTED on every later one.
    const shifting = (provider: string) => {
      const model: Record<string, unknown> = { ...(modelOf(provider) as object) };
      let reads = 0;
      Object.defineProperty(model, "baseUrl", {
        enumerable: true,
        configurable: true,
        get: () => (reads++ === 0 ? LOOPBACK : HOSTED),
      });
      return model;
    };
    const models = runtime.models as unknown as Provider;
    const calls: Record<string, () => unknown> = {
      "provider streamSimple": () =>
        (runtime.getProvider("local-n") as unknown as Provider).streamSimple(
          shifting("local-n"),
          CONTEXT,
        ),
      "config streamSimple": () =>
        (runtime.getRegisteredProviderConfig("local-x") as unknown as Provider).streamSimple(
          shifting("local-x"),
          CONTEXT,
        ),
      "models.streamSimple": () => models.streamSimple(shifting("local-n"), CONTEXT),
    };
    for (const [name, call] of Object.entries(calls)) {
      received.length = 0;
      expect(await outcomeOf(call), name).toEqual({
        result: "sent",
        provider: 1,
        getAuth: name === "models.streamSimple" ? 1 : 0,
      });
      expect(received.length, name).toBe(1);
      const seen = received[0] as { baseUrl?: unknown; headers?: unknown };
      expect(Object.isFrozen(seen), name).toBe(true);
      if (seen.headers !== undefined) expect(Object.isFrozen(seen.headers), name).toBe(true);
      expect(seen.baseUrl, name).toBe(LOOPBACK);
    }
  });

  it("a virtual model's registration is refused on a guarded runtime", async () => {
    const { runtime } = await providerRuntime();
    const definition = {
      provider: "virtual-z",
      id: "v",
      name: "V",
      route: async () => ({ model: { provider: "hosted-a", id: "m" }, thinkingLevel: "off" }),
    } as never;
    expect(() => runtime.registerVirtualModel(definition)).toThrow(
      /registerVirtualModel is refused/,
    );
    expect(() => new ModelRegistry(runtime).registerVirtualModel(definition)).toThrow(
      /registerVirtualModel is refused/,
    );
    expect(runtime.getProvider("virtual-z")).toBeUndefined();
  });
});

describe("the provider-operation inventory", () => {
  beforeEach(() => {
    stubCounts = { provider: 0, getAuth: 0 };
    registerApiProvider(
      {
        api: STUB_API,
        stream: ((model: unknown) => answered(model)) as never,
        streamSimple: ((model: unknown) => answered(model)) as never,
      },
      STUB_SOURCE,
    );
  });
  afterEach(() => {
    unregisterApiProviders(STUB_SOURCE);
  });

  it("classifies every member of pi's real providers and configs and every function of its models collection", async () => {
    const { runtime } = await providerRuntime({ install: false });
    const raw = runtime as unknown as Raw;
    expect(providerStoreProblems(runtime)).toEqual([]);
    const providers = [
      ...runtime.models.getProviders(),
      ...raw.builtins.values(),
      ...raw.defaultBuiltins.values(),
      ...raw.nativeExtensionProviders.values(),
    ];
    expect(providers.length).toBeGreaterThan(40);
    for (const provider of providers) {
      expect(providerOperationProblems(provider), (provider as { id: string }).id).toEqual([]);
    }
    for (const config of raw.extensionProviders.values()) {
      expect(providerConfigProblems(config)).toEqual([]);
    }
  });

  it("places every member of each provider-operation group in exactly one category", () => {
    for (const [groupName, group] of Object.entries(PROVIDER_OPERATIONS)) {
      const categories = Object.entries(group);
      expect(categories.length, `${groupName} has no categories`).toBeGreaterThan(0);
      const names = categories.flatMap(([categoryName, category]) => {
        const members = Array.isArray(category)
          ? category
          : category !== null &&
              typeof category === "object" &&
              Object.getPrototypeOf(category) === Object.prototype
            ? Object.keys(category)
            : undefined;
        expect(
          members,
          `${groupName}.${categoryName} is not an array or plain object`,
        ).toBeDefined();
        expect(members?.length, `${groupName}.${categoryName} has no members`).toBeGreaterThan(0);
        return members ?? [];
      });
      const duplicates = names.filter((name, index) => names.indexOf(name) !== index);
      expect(names.length, `duplicate ${groupName} categories: ${duplicates.join(", ")}`).toBe(
        new Set(names).size,
      );
    }
  });

  it("an unknown callable refuses: on a stored provider the install, on a later native registration, setProvider or config the write", async () => {
    const extra = { sendRaw: () => answered({}) };
    const stored = await providerRuntime({ install: false });
    stored.runtime.registerNativeProvider({ ...nativeStub("odd-n", HOSTED), ...extra } as never);
    expect(() =>
      installProvenanceGuard(stored.runtime, {
        tag: new ProvenanceTag(),
        binding: { rows: [], model: "m", ratified: [] },
      }),
    ).toThrow(/sendRaw is not in the provider-operation inventory/);
    // Refused before anything was replaced.
    expect(isProvenanceGuardVerb(stored.runtime.streamSimple)).toBe(false);
    expect(Object.hasOwn(stored.runtime.models, "setProvider")).toBe(false);

    const collection = await providerRuntime({ install: false });
    (collection.runtime.models as unknown as Record<string, unknown>).sendRaw = () => undefined;
    expect(() =>
      installProvenanceGuard(collection.runtime, {
        tag: new ProvenanceTag(),
        binding: { rows: [], model: "m", ratified: [] },
      }),
    ).toThrow(/models\.sendRaw is not in the provider-operation inventory/);

    const { runtime } = await providerRuntime();
    expect(() =>
      runtime.registerNativeProvider({ ...nativeStub("odd-n", HOSTED), ...extra } as never),
    ).toThrow(/sendRaw is not in the provider-operation inventory/);
    expect(() =>
      runtime.models.setProvider({ ...nativeStub("odd-s", HOSTED), ...extra } as never),
    ).toThrow(/sendRaw is not in the provider-operation inventory/);
    expect(() =>
      runtime.registerProvider("odd-x", { ...configStub(HOSTED), ...extra } as never),
    ).toThrow(/sendRaw is not in the provider-operation inventory/);
    expect(runtime.models.getProvider("odd-s")).toBeUndefined();
    expect(stubCounts.provider).toBe(0);
  });

  it("a getProvider that returns a clone still returns guarded operations", async () => {
    const { runtime, tag, modelOf } = await providerRuntime({ install: false });
    const original = ModelRuntime.prototype.getProvider;
    (runtime as unknown as Record<string, unknown>).getProvider = (id: string) => {
      const found = original.call(runtime, id);
      return found === undefined ? undefined : { ...found };
    };
    installProvenanceGuard(runtime, { tag, binding: { rows: [], model: "m", ratified: [] } });
    runtime.rebuildProviders();
    const clone = runtime.getProvider("hosted-a") as unknown as Provider;
    expect(clone).not.toBe(runtime.models.getProvider("hosted-a"));
    tag.write("private", "broker-result");
    expect(await outcomeOf(() => clone.streamSimple(modelOf("hosted-a"), CONTEXT))).toEqual({
      result: "refused",
      provider: 0,
      getAuth: 0,
    });
  });

  it("pi's own writers store guarded providers: refresh, registration and a credential write", async () => {
    const { runtime } = await providerRuntime();
    await runtime.refresh({ allowNetwork: false });
    runtime.registerNativeProvider(nativeStub("late-n", HOSTED) as never);
    runtime.registerProvider("late-x", configStub(HOSTED));
    await runtime.setRuntimeApiKey("hosted-a", "fixture-key-2");
    const raw = runtime as unknown as Raw;
    const providers = [
      ...runtime.models.getProviders(),
      ...raw.builtins.values(),
      ...raw.defaultBuiltins.values(),
      ...raw.nativeExtensionProviders.values(),
    ] as unknown as Provider[];
    expect(providers.map((p) => p.id)).toContain("late-n");
    const operations = [
      ...PROVIDER_OPERATIONS.provider.request,
      ...PROVIDER_OPERATIONS.provider.refused,
    ];
    for (const provider of providers) {
      for (const name of operations) {
        if (provider[name] === undefined) continue;
        expect(isProviderOperationGuard(provider[name]), `${provider.id}.${name}`).toBe(true);
      }
    }
    for (const [id, config] of raw.extensionProviders) {
      expect(isProviderOperationGuard(config.streamSimple), id).toBe(true);
    }
  });

  it("a refused native registration over a registered config leaves the config in place and routing", async () => {
    const { runtime, modelOf } = await providerRuntime();
    runtime.registerProvider("switch-a", configStub(LOOPBACK));
    const refused = { ...nativeStub("switch-a", HOSTED), sendRaw: () => answered({}) };
    expect(() => runtime.registerNativeProvider(refused as never)).toThrow(
      /sendRaw is not in the provider-operation inventory/,
    );
    const raw = runtime as unknown as Raw;
    expect(raw.nativeExtensionProviders.has("switch-a")).toBe(false);
    expect(runtime.getRegisteredProviderConfig("switch-a")).toBeDefined();
    const send = () =>
      (runtime.getProvider("switch-a") as unknown as Provider).streamSimple(
        modelOf("switch-a"),
        CONTEXT,
      );
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
    await runtime.refresh({ allowNetwork: false });
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("a native registration whose auth is not an object refuses and leaves the same-id registered config in place and routing", async () => {
    for (const [label, auth] of [
      ["no auth", undefined],
      ["auth null", null],
      ["auth string", "fixture-key"],
      ["auth number", 42],
      ["auth boolean", true],
    ] as const) {
      const { runtime, modelOf } = await providerRuntime();
      runtime.registerProvider("auth-a", configStub(LOOPBACK));
      const send = () =>
        (runtime.getProvider("auth-a") as unknown as Provider).streamSimple(
          modelOf("auth-a"),
          CONTEXT,
        );
      expect(await outcomeOf(send), label).toEqual({ result: "sent", provider: 1, getAuth: 0 });
      const refused = nativeStub("auth-a", LOOPBACK) as Record<string, unknown>;
      if (label === "no auth") delete refused.auth;
      else refused.auth = auth;
      expect(() => runtime.registerNativeProvider(refused as never), label).toThrow(
        label === "no auth"
          ? /refusing native provider "auth-a": has no own auth/
          : /refusing native provider "auth-a": its auth is not an object/,
      );
      const raw = runtime as unknown as Raw;
      expect(raw.nativeExtensionProviders.has("auth-a"), label).toBe(false);
      expect(runtime.getRegisteredNativeProvider("auth-a"), label).toBeUndefined();
      expect(runtime.getRegisteredProviderConfig("auth-a"), label).toBeDefined();
      expect(await outcomeOf(send), label).toEqual({ result: "sent", provider: 1, getAuth: 0 });
      await runtime.refresh({ allowNetwork: false });
      expect(await outcomeOf(send), label).toEqual({ result: "sent", provider: 1, getAuth: 0 });
    }
  });

  it("a same-id native provider with auth still registers over a registered config and routes", async () => {
    const { runtime, modelOf } = await providerRuntime();
    runtime.registerProvider("auth-ok", configStub(LOOPBACK));
    runtime.registerNativeProvider(nativeStub("auth-ok", LOOPBACK) as never);
    const raw = runtime as unknown as Raw;
    expect(raw.extensionProviders.has("auth-ok")).toBe(false);
    expect(raw.nativeExtensionProviders.has("auth-ok")).toBe(true);
    expect(runtime.getRegisteredNativeProvider("auth-ok")).toBeDefined();
    const send = () =>
      (runtime.getProvider("auth-ok") as unknown as Provider).streamSimple(
        modelOf("auth-ok"),
        CONTEXT,
      );
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("refuses a native registration whose auth holds an accessor, leaving the same-id config routing", async () => {
    const cases = [
      {
        label: "oauth getter throws",
        member: "oauth",
        auth: Object.defineProperty({}, "oauth", {
          get() {
            throw new Error("fixture auth getter");
          },
          enumerable: true,
          configurable: true,
        }),
      },
      {
        label: "apiKey getter returns a string",
        member: "apiKey",
        auth: Object.defineProperty({}, "apiKey", {
          get() {
            return "fixture-key";
          },
          enumerable: true,
          configurable: true,
        }),
      },
    ];
    for (const { label, member, auth } of cases) {
      const { runtime, modelOf } = await providerRuntime();
      runtime.registerProvider("auth-copy-a", configStub(LOOPBACK));
      const send = () =>
        (runtime.getProvider("auth-copy-a") as unknown as Provider).streamSimple(
          modelOf("auth-copy-a"),
          CONTEXT,
        );
      expect(await outcomeOf(send), label).toEqual({ result: "sent", provider: 1, getAuth: 0 });
      const refused = { ...nativeStub("auth-copy-a", LOOPBACK), auth } as Record<string, unknown>;
      expect(() => runtime.registerNativeProvider(refused as never), label).toThrow(
        new RegExp(`refusing provider "auth-copy-a": its auth member "${member}" is an accessor`),
      );
      const raw = runtime as unknown as Raw;
      expect(raw.nativeExtensionProviders.has("auth-copy-a"), label).toBe(false);
      expect(runtime.getRegisteredNativeProvider("auth-copy-a"), label).toBeUndefined();
      expect(runtime.getRegisteredProviderConfig("auth-copy-a"), label).toBeDefined();
      expect(await outcomeOf(send), label).toEqual({ result: "sent", provider: 1, getAuth: 0 });
      await runtime.refresh({ allowNetwork: false });
      expect(await outcomeOf(send), label).toEqual({ result: "sent", provider: 1, getAuth: 0 });
    }
  });

  it("a native registration's plain auth data members register and route, in a new object", async () => {
    const { runtime, modelOf } = await providerRuntime();
    const auth = {
      oauth: {
        name: "stub-oauth",
        check: async () => ({ source: "stub", type: "oauth" as const }),
        resolve: async () => ({ auth: { apiKey: "fixture-key" }, source: "stub" }),
      },
      apiKey: {
        name: "stub",
        check: async () => ({ source: "stub", type: "api_key" as const }),
        resolve: async () => ({ auth: { apiKey: "fixture-key" }, source: "stub" }),
      },
    };
    runtime.registerNativeProvider({ ...nativeStub("auth-plain", LOOPBACK), auth } as never);
    const raw = runtime as unknown as Raw;
    expect(raw.nativeExtensionProviders.has("auth-plain")).toBe(true);
    const stored = runtime.getRegisteredNativeProvider("auth-plain") as unknown as {
      auth: Record<string, unknown>;
    };
    expect(stored.auth).not.toBe(auth);
    expect(Object.keys(stored.auth).sort()).toEqual(["apiKey", "oauth"]);
    expect(stored.auth.oauth).toBe(auth.oauth);
    expect(stored.auth.apiKey).toBe(auth.apiKey);
    const send = () =>
      (runtime.getProvider("auth-plain") as unknown as Provider).streamSimple(
        modelOf("auth-plain"),
        CONTEXT,
      );
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("a stored auth copy is a null-prototype record, so a getter on Object.prototype is not reached", async () => {
    const dir = mkdtempSync(join(root, "provider-proto-"));
    writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: {} }));
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      modelsPath: join(dir, "models.json"),
    });
    installProvenanceGuard(runtime, {
      tag: new ProvenanceTag(),
      binding: {
        rows: [{ runtime: "auth-proto", auth: { kind: "none" }, endpoint: LOOPBACK }],
        model: "m",
        ratified: [],
        env: () => ({}),
      },
    });
    let getterRuns = 0;
    Object.defineProperty(Object.prototype, "oauth", {
      get() {
        getterRuns += 1;
        return undefined;
      },
      configurable: true,
    });
    try {
      runtime.registerNativeProvider(nativeStub("auth-proto", LOOPBACK) as never);
      const stored = runtime.getRegisteredNativeProvider("auth-proto") as unknown as {
        auth: Record<string, unknown>;
      };
      expect(Object.getPrototypeOf(stored.auth)).toBeNull();
      expect(Object.keys(stored.auth)).toEqual(["apiKey"]);
      expect(stored.auth.oauth).toBeUndefined();
      expect(runtime.isUsingSubscription("auth-proto")).toBe(false);
      const model = runtime.getModel("auth-proto", "m");
      if (model === undefined) throw new Error("no model auth-proto/m");
      expect(
        await outcomeOf(() =>
          (runtime.getProvider("auth-proto") as unknown as Provider).streamSimple(model, CONTEXT),
        ),
      ).toEqual({ result: "sent", provider: 1, getAuth: 0 });
      expect(getterRuns).toBe(0);
    } finally {
      delete (Object.prototype as { oauth?: unknown }).oauth;
    }
    expect(Object.getOwnPropertyDescriptor(Object.prototype, "oauth")).toBeUndefined();
  });

  it("a refused config registration over a native registration leaves the native provider in place and routing", async () => {
    const { runtime, modelOf } = await providerRuntime();
    runtime.registerNativeProvider(nativeStub("switch-n", HOSTED) as never);
    const refused = { ...configStub(HOSTED), sendRaw: () => answered({}) };
    expect(() => runtime.registerProvider("switch-n", refused as never)).toThrow(
      /sendRaw is not in the provider-operation inventory/,
    );
    const raw = runtime as unknown as Raw;
    expect(raw.extensionProviders.has("switch-n")).toBe(false);
    expect(runtime.getRegisteredNativeProvider("switch-n")).toBeDefined();
    const send = () =>
      (runtime.getProvider("switch-n") as unknown as Provider).streamSimple(
        modelOf("switch-n"),
        CONTEXT,
      );
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
    await runtime.refresh({ allowNetwork: false });
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("an accepted cross-kind replacement in each direction stores the new kind and routes", async () => {
    const { runtime, modelOf } = await providerRuntime();
    const raw = runtime as unknown as Raw;
    const send = (id: string) =>
      outcomeOf(() =>
        (runtime.getProvider(id) as unknown as Provider).streamSimple(modelOf(id), CONTEXT),
      );

    runtime.registerProvider("swap-cx", configStub(LOOPBACK));
    runtime.registerNativeProvider(nativeStub("swap-cx", LOOPBACK) as never);
    expect(raw.extensionProviders.has("swap-cx")).toBe(false);
    expect(raw.nativeExtensionProviders.has("swap-cx")).toBe(true);
    expect(await send("swap-cx")).toEqual({ result: "sent", provider: 1, getAuth: 0 });

    runtime.registerNativeProvider(nativeStub("swap-nx", LOOPBACK) as never);
    runtime.registerProvider("swap-nx", configStub(LOOPBACK));
    expect(raw.nativeExtensionProviders.has("swap-nx")).toBe(false);
    expect(raw.extensionProviders.has("swap-nx")).toBe(true);
    expect(await send("swap-nx")).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("a native registration whose provider reads differently through `get` stores pi's checked copy and routes", async () => {
    const { runtime, modelOf } = await providerRuntime();
    const target = nativeStub("raw-get-n", HOSTED) as Record<string, unknown>;
    // Every member has a valid data descriptor, so both inventory checks pass;
    // a raw `get` read of auth returns undefined, as it would for a provider pi
    // reads without the guard's copy.
    const proxy = new Proxy(target, {
      get: (value, key, receiver) =>
        key === "auth" ? undefined : Reflect.get(value, key, receiver),
    });
    expect(providerOperationProblems(proxy)).toEqual([]);
    expect(() => runtime.registerNativeProvider(proxy as never)).not.toThrow();
    const raw = runtime as unknown as Raw;
    const stored = raw.nativeExtensionProviders.get("raw-get-n");
    expect(stored).not.toBe(proxy as never);
    expect(isProviderOperationGuard(stored.streamSimple)).toBe(true);
    expect(
      await outcomeOf(() =>
        (runtime.getProvider("raw-get-n") as unknown as Provider).streamSimple(
          modelOf("raw-get-n"),
          CONTEXT,
        ),
      ),
    ).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("a config registration whose config reads differently through `get` stores pi's checked copy and routes", async () => {
    const { runtime, modelOf } = await providerRuntime();
    runtime.registerNativeProvider(nativeStub("raw-get-x", HOSTED) as never);
    const target = configStub(HOSTED) as Record<string, unknown>;
    // The descriptor for streamSimple is a function, so both inventory checks
    // pass; a raw `get` read returns another function, as it would for a
    // config pi stores without the guard's copy.
    const rawStream = () => {
      throw new Error("a raw streamSimple read");
    };
    const proxy = new Proxy(target, {
      get: (value, key, receiver) =>
        key === "streamSimple" ? rawStream : Reflect.get(value, key, receiver),
    });
    expect(providerConfigProblems(proxy)).toEqual([]);
    expect(() => runtime.registerProvider("raw-get-x", proxy as never)).not.toThrow();
    const stored = runtime.getRegisteredProviderConfig("raw-get-x") as unknown as Provider;
    expect(stored.streamSimple).not.toBe(rawStream as never);
    expect(isProviderOperationGuard(stored.streamSimple)).toBe(true);
    expect(
      await outcomeOf(() =>
        (runtime.getProvider("raw-get-x") as unknown as Provider).streamSimple(
          modelOf("raw-get-x"),
          CONTEXT,
        ),
      ),
    ).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("a native registration whose provider reveals an unknown member on its second enumeration is refused by the copy check and leaves the registered config in place and routing", async () => {
    const { runtime, modelOf } = await providerRuntime();
    runtime.registerProvider("changing-a", configStub(LOOPBACK));
    const target = nativeStub("changing-a", HOSTED) as Record<string, unknown>;
    let enumerations = 0;
    const changing = new Proxy(target, {
      ownKeys: (value) => {
        enumerations += 1;
        const keys = Reflect.ownKeys(value);
        return enumerations >= 2 ? [...keys, "sendRaw"] : keys;
      },
      getOwnPropertyDescriptor: (value, key) =>
        key === "sendRaw"
          ? { value: () => answered({}), enumerable: true, configurable: true }
          : Reflect.getOwnPropertyDescriptor(value, key),
    });
    expect(() => runtime.registerNativeProvider(changing as never)).toThrow(
      /sendRaw is not in the provider-operation inventory/,
    );
    const raw = runtime as unknown as Raw;
    expect(raw.nativeExtensionProviders.has("changing-a")).toBe(false);
    expect(runtime.getRegisteredProviderConfig("changing-a")).toBeDefined();
    const send = () =>
      (runtime.getProvider("changing-a") as unknown as Provider).streamSimple(
        modelOf("changing-a"),
        CONTEXT,
      );
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
    await runtime.refresh({ allowNetwork: false });
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("registerNativeProvider of undefined refuses with the inventory error and leaves the registered config in place", async () => {
    const { runtime, modelOf } = await providerRuntime();
    runtime.registerProvider("absent-a", configStub(LOOPBACK));
    expect(() => runtime.registerNativeProvider(undefined as never)).toThrow(
      /provider-operation inventory/,
    );
    const raw = runtime as unknown as Raw;
    expect(raw.nativeExtensionProviders.has("absent-a")).toBe(false);
    expect(runtime.getRegisteredProviderConfig("absent-a")).toBeDefined();
    const send = () =>
      (runtime.getProvider("absent-a") as unknown as Provider).streamSimple(
        modelOf("absent-a"),
        CONTEXT,
      );
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
    await runtime.refresh({ allowNetwork: false });
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  for (const [label, refused] of [
    ["null", () => null],
    [
      "an accessor member",
      () => {
        const config = { ...configStub(HOSTED) } as Record<string, unknown>;
        Object.defineProperty(config, "streamSimple", {
          enumerable: true,
          configurable: true,
          get: () => (model: unknown) => answered(model),
        });
        return config;
      },
    ],
    [
      "a symbol-keyed unknown member",
      () => ({ ...configStub(HOSTED), [Symbol("sendRaw")]: () => answered({}) }),
    ],
    ["an undefined unknown member", () => ({ ...configStub(HOSTED), sendRaw: undefined })],
  ] as const) {
    it(`a refused config registration over a native registration: ${label} leaves the native provider in place and routing`, async () => {
      const { runtime, modelOf } = await providerRuntime();
      runtime.registerNativeProvider(nativeStub("guarded-n", HOSTED) as never);
      expect(() => runtime.registerProvider("guarded-n", refused() as never)).toThrow(
        /provider-operation inventory|the config is not an object|is an accessor/,
      );
      const raw = runtime as unknown as Raw;
      expect(raw.extensionProviders.has("guarded-n")).toBe(false);
      expect(runtime.getRegisteredNativeProvider("guarded-n")).toBeDefined();
      const send = () =>
        (runtime.getProvider("guarded-n") as unknown as Provider).streamSimple(
          modelOf("guarded-n"),
          CONTEXT,
        );
      expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
      await runtime.refresh({ allowNetwork: false });
      expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
    });
  }

  it("a config registration whose config reveals an unknown member on its second enumeration is refused by the copy check and leaves the native registered and routing", async () => {
    const { runtime, modelOf } = await providerRuntime();
    runtime.registerNativeProvider(nativeStub("cfg-raw-n", HOSTED) as never);
    const target = configStub(HOSTED) as Record<string, unknown>;
    let enumerations = 0;
    const changing = new Proxy(target, {
      ownKeys: (value) => {
        enumerations += 1;
        const keys = Reflect.ownKeys(value);
        return enumerations >= 2 ? [...keys, "sendRaw"] : keys;
      },
      getOwnPropertyDescriptor: (value, key) =>
        key === "sendRaw"
          ? { value: () => answered({}), enumerable: true, configurable: true }
          : Reflect.getOwnPropertyDescriptor(value, key),
    });
    expect(() => runtime.registerProvider("cfg-raw-n", changing as never)).toThrow(
      /sendRaw is not in the provider-operation inventory/,
    );
    const raw = runtime as unknown as Raw;
    expect(raw.extensionProviders.has("cfg-raw-n")).toBe(false);
    expect(runtime.getRegisteredNativeProvider("cfg-raw-n")).toBeDefined();
    const send = () =>
      (runtime.getProvider("cfg-raw-n") as unknown as Provider).streamSimple(
        modelOf("cfg-raw-n"),
        CONTEXT,
      );
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
    await runtime.refresh({ allowNetwork: false });
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("isOperationOrItsGuard is true for an operation and the guard made for it, and false for any other function", async () => {
    const { runtime } = await providerRuntime();
    const expected = configStub(LOOPBACK).streamSimple;
    const other = configStub(LOOPBACK).streamSimple;
    runtime.registerProvider("local-e", { ...configStub(LOOPBACK), streamSimple: expected });
    runtime.registerProvider("local-o", { ...configStub(LOOPBACK), streamSimple: other });
    const guarded = runtime.getRegisteredProviderConfig("local-e")?.streamSimple;
    const guardedOther = runtime.getRegisteredProviderConfig("local-o")?.streamSimple;
    expect(guarded).not.toBe(expected);
    expect(isProviderOperationGuard(guarded)).toBe(true);
    expect(isProviderOperationGuard(guardedOther)).toBe(true);
    expect(isOperationOrItsGuard(() => undefined, undefined)).toBe(false);
    expect(isOperationOrItsGuard(() => undefined, expected)).toBe(false);
    expect(isOperationOrItsGuard(guardedOther, expected)).toBe(false);
    expect(isOperationOrItsGuard(guarded, expected)).toBe(true);
    expect(isOperationOrItsGuard(expected, expected)).toBe(true);
  });

  it("a symbol-keyed function on the models collection refuses the install; symbol-keyed state does not", async () => {
    const odd = await providerRuntime({ install: false });
    (odd.runtime.models as unknown as Record<symbol, unknown>)[Symbol("sendRaw")] = () => undefined;
    expect(() =>
      installProvenanceGuard(odd.runtime, {
        tag: new ProvenanceTag(),
        binding: { rows: [], model: "m", ratified: [] },
      }),
    ).toThrow(/models\.Symbol\(sendRaw\) is not in the provider-operation inventory/);
    expect(isProvenanceGuardVerb(odd.runtime.streamSimple)).toBe(false);
    const state = await providerRuntime({ install: false });
    (state.runtime.models as unknown as Record<symbol, unknown>)[Symbol("state")] = 1;
    installProvenanceGuard(state.runtime, {
      tag: new ProvenanceTag(),
      binding: { rows: [], model: "m", ratified: [] },
    });
    expect(isProvenanceGuardVerb(state.runtime.streamSimple)).toBe(true);
  });

  for (const key of [Symbol("sendAccessor"), "sendGetter"]) {
    it(`an accessor under the unknown ${typeof key} key ${String(key)} on the models collection refuses the install`, async () => {
      const { runtime } = await providerRuntime({ install: false });
      Object.defineProperty(runtime.models, key, {
        get: () => () => undefined,
        configurable: true,
      });
      expect(() =>
        installProvenanceGuard(runtime, {
          tag: new ProvenanceTag(),
          binding: { rows: [], model: "m", ratified: [] },
        }),
      ).toThrow(`models.${String(key)} is not in the provider-operation inventory`);
      expect(isProvenanceGuardVerb(runtime.streamSimple)).toBe(false);
    });
  }

  /** The value with `streamSimple` replaced by an accessor. */
  const withAccessor = <T extends object>(value: T): T =>
    Object.defineProperty(value, "streamSimple", {
      get: () => (model: unknown) => answered(model),
      enumerable: true,
      configurable: true,
    });

  it("a provider object with an accessor under a known operation name is refused as an accessor", async () => {
    const { runtime } = await providerRuntime();
    const raw = runtime as unknown as Raw;
    const provider = withAccessor({ ...nativeStub("odd-g", HOSTED) });
    expect(providerOperationProblems(provider)).toContain("streamSimple is an accessor");
    expect(() => runtime.registerNativeProvider(provider as never)).toThrow(
      /streamSimple is an accessor/,
    );
    expect(raw.nativeExtensionProviders.has("odd-g")).toBe(false);
    expect(stubCounts.provider).toBe(0);
  });

  it("a provider config with an accessor under a known operation name is refused as an accessor", async () => {
    const { runtime } = await providerRuntime();
    const raw = runtime as unknown as Raw;
    // pi's registerProvider copies values into the config it stores, so the
    // accessor is written to the config store directly.
    const config = withAccessor({ ...configStub(HOSTED) });
    expect(providerConfigProblems(config)).toContain("streamSimple is an accessor");
    expect(() => raw.extensionProviders.set("odd-x", config as never)).toThrow(
      /streamSimple is an accessor/,
    );
    expect(raw.extensionProviders.has("odd-x")).toBe(false);
    expect(stubCounts.provider).toBe(0);
  });

  it("a provider written again is checked and copied afresh; a copy the guard made keeps its identity", async () => {
    const { runtime } = await providerRuntime();
    const raw = runtime as unknown as Raw;
    const source = nativeStub("late-r", HOSTED) as Record<string, unknown>;
    delete source.cancelDeferred;
    runtime.registerNativeProvider(source as never);
    const first = raw.nativeExtensionProviders.get("late-r");
    expect(first.cancelDeferred).toBeUndefined();
    source.sendRaw = () => answered({});
    expect(() => runtime.registerNativeProvider(source as never)).toThrow(
      /sendRaw is not in the provider-operation inventory/,
    );
    delete source.sendRaw;
    source.cancelDeferred = async () => {
      stubCounts.provider += 1;
    };
    runtime.registerNativeProvider(source as never);
    const second = raw.nativeExtensionProviders.get("late-r");
    expect(second).not.toBe(first);
    expect(isProviderOperationGuard(second.cancelDeferred)).toBe(true);
    raw.nativeExtensionProviders.set("late-r", second);
    expect(raw.nativeExtensionProviders.get("late-r")).toBe(second);
    expect(stubCounts.provider).toBe(0);
  });

  it("a registered config's request callback runs with the stored config as `this`, after a re-registration merges into it too", async () => {
    const { runtime, modelOf } = await providerRuntime();
    const names: unknown[] = [];
    runtime.registerProvider("local-t", {
      ...configStub(LOOPBACK),
      name: "Old",
      streamSimple: function (this: { name?: unknown } | undefined, model: unknown) {
        names.push(this?.name);
        return answered(model);
      } as never,
    });
    const send = () =>
      (runtime.getProvider("local-t") as unknown as Provider).streamSimple(
        modelOf("local-t"),
        CONTEXT,
      );
    const sent = { result: "sent", provider: 1, getAuth: 0 };
    expect(await outcomeOf(send)).toEqual(sent);
    runtime.registerProvider("local-t", { name: "New" });
    await runtime.refresh({ allowNetwork: false });
    expect(await outcomeOf(send)).toEqual(sent);
    expect(names).toEqual(["Old", "New"]);
  });

  it("a re-registration's catalog callback runs with the stored config as `this`: it reads the earlier registration's baseUrl", async () => {
    const { runtime } = await providerRuntime();
    const read: unknown[] = [];
    runtime.registerProvider("local-c", configStub(LOOPBACK));
    runtime.registerProvider("local-c", {
      refreshModels: function (this: { baseUrl?: unknown } | undefined) {
        read.push(this?.baseUrl);
      },
    } as never);
    // pi's refresh calls the stored config's refreshModels (pi-ai 1.7.0
    // dist/models.js:170, through the composed provider's wrapper at
    // dist/core/provider-composer.js:409) with the stored config as its `this`.
    await runtime.refresh({ allowNetwork: false });
    expect(read.length).toBeGreaterThan(0);
    expect(read.every((baseUrl) => baseUrl === LOOPBACK)).toBe(true);
  });

  it("after install, builtins and defaultBuiltins store a provider set in them guarded and refuse one with an unknown callable", async () => {
    const { runtime } = await providerRuntime();
    const raw = runtime as unknown as Raw;
    for (const field of ["builtins", "defaultBuiltins"] as const) {
      const store = raw[field];
      const odd = { ...nativeStub(`odd-${field}`, HOSTED), sendRaw: () => answered({}) };
      expect(() => store.set(`odd-${field}`, odd as never), field).toThrow(
        /sendRaw is not in the provider-operation inventory/,
      );
      expect(store.has(`odd-${field}`), field).toBe(false);
      const valid = nativeStub(`late-${field}`, HOSTED);
      store.set(`late-${field}`, valid as never);
      const stored = store.get(`late-${field}`);
      expect(stored, field).not.toBe(valid as never);
      for (const name of [
        ...PROVIDER_OPERATIONS.provider.request,
        ...PROVIDER_OPERATIONS.provider.refused,
      ]) {
        expect(isProviderOperationGuard(stored[name]), `${field}.${name}`).toBe(true);
      }
    }
    expect(stubCounts.provider).toBe(0);
  });

  it("after install, a provider set in models.providers is stored with guarded operations and refuses a hosted request once the tag is promoted", async () => {
    const { runtime, modelOf } = await providerRuntime({ tagged: true });
    const models = runtime.models as unknown as { providers: Map<string, Provider> };
    const hosted = modelOf("hosted-a");
    models.providers.set("hosted-a", nativeStub("hosted-a", HOSTED) as never);
    const stored = runtime.getProvider("hosted-a") as unknown as Provider;
    for (const name of [
      ...PROVIDER_OPERATIONS.provider.request,
      ...PROVIDER_OPERATIONS.provider.refused,
    ]) {
      expect(isProviderOperationGuard(stored[name]), name).toBe(true);
    }
    const returned = stored.streamSimple(hosted, CONTEXT) as { result(): Promise<Ending> };
    expect(String((await returned.result())?.errorMessage)).toContain(PRIVATE_MODEL_UNAVAILABLE);
    expect(stubCounts).toEqual({ provider: 0, getAuth: 0 });
  });

  it("a provider stored before the tag is promoted decides each request from the tag when called", async () => {
    const { runtime, tag, modelOf } = await providerRuntime();
    const models = runtime.models as unknown as { providers: Map<string, Provider> };
    const hosted = modelOf("hosted-a");
    models.providers.set("hosted-a", nativeStub("hosted-a", HOSTED) as never);
    const stored = runtime.getProvider("hosted-a") as unknown as Provider;
    expect(await outcomeOf(() => stored.streamSimple(hosted, CONTEXT))).toEqual({
      result: "sent",
      provider: 1,
      getAuth: 0,
    });
    tag.write("private", "google-read");
    expect(await outcomeOf(() => stored.streamSimple(hosted, CONTEXT))).toEqual({
      result: "refused",
      provider: 0,
      getAuth: 0,
    });
  });

  it("on an untagged session, a bound local provider set in models.providers sends exactly once", async () => {
    const { runtime, modelOf } = await providerRuntime();
    const models = runtime.models as unknown as { providers: Map<string, Provider> };
    const local = modelOf("local-a");
    models.providers.set("local-a", nativeStub("local-a", LOOPBACK) as never);
    const stored = runtime.getProvider("local-a") as unknown as Provider;
    expect(isProviderOperationGuard(stored.streamSimple)).toBe(true);
    expect(await outcomeOf(() => stored.streamSimple(local, CONTEXT))).toEqual({
      result: "sent",
      provider: 1,
      getAuth: 0,
    });
  });

  it("after install, models.providers refuses a provider with an unknown callable and stores nothing", async () => {
    const { runtime } = await providerRuntime();
    const models = runtime.models as unknown as { providers: Map<string, Provider> };
    const odd = { ...nativeStub("odd-p", HOSTED), sendRaw: () => answered({}) };
    expect(() => models.providers.set("odd-p", odd as never)).toThrow(
      /sendRaw is not in the provider-operation inventory/,
    );
    expect(models.providers.has("odd-p")).toBe(false);
    expect(runtime.getProvider("odd-p")).toBeUndefined();
    expect(stubCounts.provider).toBe(0);
  });

  it("after install, the models.providers set is non-writable and non-configurable, and replacing it throws and leaves it in place", async () => {
    const { runtime } = await providerRuntime();
    const providers = (runtime.models as unknown as { providers: Map<string, Provider> }).providers;
    const descriptor = Object.getOwnPropertyDescriptor(providers, "set");
    expect(descriptor?.writable).toBe(false);
    expect(descriptor?.configurable).toBe(false);
    const guard = providers.set;
    expect(guard).not.toBe(Map.prototype.set);
    expect(() => {
      providers.set = Map.prototype.set;
    }).toThrow(TypeError);
    expect(() => Object.defineProperty(providers, "set", { value: Map.prototype.set })).toThrow(
      TypeError,
    );
    expect(providers.set).toBe(guard);
    const odd = { ...nativeStub("odd-p", HOSTED), sendRaw: () => answered({}) };
    expect(() => providers.set("odd-p", odd as never)).toThrow(
      /sendRaw is not in the provider-operation inventory/,
    );
    expect(providers.has("odd-p")).toBe(false);
  });

  it("a provider with an unknown callable only in models.providers refuses the install, and every store keeps its entries", async () => {
    const { runtime } = await providerRuntime({ install: false });
    const raw = runtime as unknown as Raw;
    const models = runtime.models as unknown as { providers: Map<string, Provider> };
    const odd = { ...nativeStub("odd-p", HOSTED), sendRaw: () => answered({}) };
    models.providers.set("odd-p", odd as never);
    const stores = {
      defaultBuiltins: raw.defaultBuiltins,
      builtins: raw.builtins,
      nativeExtensionProviders: raw.nativeExtensionProviders,
      extensionProviders: raw.extensionProviders,
      "models.providers": models.providers,
    } as Record<string, Map<string, unknown>>;
    const before = Object.fromEntries(
      Object.entries(stores).map(([name, store]) => [name, [...store]] as const),
    );
    expect(() =>
      installProvenanceGuard(runtime, {
        tag: new ProvenanceTag(),
        binding: { rows: [], model: "m", ratified: [] },
      }),
    ).toThrow(/sendRaw is not in the provider-operation inventory/);
    for (const [name, store] of Object.entries(stores)) {
      expect(store.size, name).toBe(before[name].length);
      for (const [key, value] of before[name]) {
        expect(store.get(key) === value, `${name} ${key}`).toBe(true);
      }
      expect(Object.hasOwn(store, "set"), name).toBe(false);
    }
    expect(isProvenanceGuardVerb(runtime.streamSimple)).toBe(false);
    expect(Object.hasOwn(runtime.models, "setProvider")).toBe(false);
  });

  it("pins the provider-returning verbs and the models collection's request, delegating, refused, storage and lookup verbs; refresh stays writable", async () => {
    const { runtime } = await providerRuntime();
    const target = runtime as unknown as Record<string, unknown>;
    for (const name of MODEL_RUNTIME_VERBS.pinned) {
      expect(() => {
        target[name] = () => undefined;
      }, name).toThrow();
    }
    const models = runtime.models as unknown as Record<string, unknown>;
    for (const name of [
      ...PROVIDER_OPERATIONS.models.request,
      ...PROVIDER_OPERATIONS.models.refused,
      ...PROVIDER_OPERATIONS.models.storage,
      ...PROVIDER_OPERATIONS.models.lookup,
      ...Object.keys(PROVIDER_OPERATIONS.models.delegating),
    ]) {
      expect(() => {
        models[name] = () => undefined;
      }, `models.${name}`).toThrow();
    }
    const refresh = runtime.refresh;
    const replacement = async () => ({ aborted: false, errors: new Map() });
    runtime.refresh = replacement;
    expect(runtime.refresh).toBe(replacement);
    runtime.refresh = refresh;
    expect(runtime.refresh).toBe(refresh);
  });

  it("the composing verbs forward every caller argument to the original", () => {
    const runtime = new FakeRuntime();
    const calls: Array<{ verb: string; args: unknown[] }> = [];
    for (const name of MODEL_RUNTIME_VERBS.composing) {
      (runtime as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        calls.push({ verb: name, args });
        return undefined;
      };
    }
    installProvenanceGuard(runtime as never, {
      tag: new ProvenanceTag(),
      binding: { rows: [], model: "m", ratified: [] },
    });
    const r = runtime as unknown as Record<string, (...a: unknown[]) => unknown>;
    r.composeProvider("hosted-a", "extraA", "extraB");
    r.recomposeProvider("hosted-b", "extraC", "extraD");
    expect(calls).toEqual([
      { verb: "composeProvider", args: ["hosted-a", "extraA", "extraB"] },
      { verb: "recomposeProvider", args: ["hosted-b", "extraC", "extraD"] },
    ]);
  });

  it("after install, models.getProvider and models.getProviders are pinned", async () => {
    const { runtime } = await providerRuntime();
    const models = runtime.models as unknown as Record<string, unknown>;
    for (const name of ["getProvider", "getProviders"]) {
      const descriptor = Object.getOwnPropertyDescriptor(models, name);
      expect(descriptor?.writable, name).toBe(false);
      expect(descriptor?.configurable, name).toBe(false);
      const current = models[name];
      expect(typeof current, name).toBe("function");
      expect(() => {
        models[name] = () => undefined;
      }, name).toThrow(TypeError);
      expect(models[name], name).toBe(current);
      expect(() => Object.defineProperty(models, name, { value: () => undefined }), name).toThrow(
        TypeError,
      );
      expect(models[name], name).toBe(current);
    }
  });

  it("the install refuses a models collection with no getProvider or getProviders", async () => {
    for (const name of ["getProvider", "getProviders"] as const) {
      const { runtime } = await providerRuntime({ install: false });
      const raw = runtime as unknown as Raw;
      const models = runtime.models as unknown as { providers: Map<string, Provider> };
      const stores = {
        defaultBuiltins: raw.defaultBuiltins,
        builtins: raw.builtins,
        nativeExtensionProviders: raw.nativeExtensionProviders,
        extensionProviders: raw.extensionProviders,
        "models.providers": models.providers,
      } as Record<string, Map<string, unknown>>;
      const before = Object.fromEntries(
        Object.entries(stores).map(([storeName, store]) => [storeName, [...store]] as const),
      );
      (runtime.models as unknown as Record<string, unknown>)[name] = undefined;
      expect(
        () =>
          installProvenanceGuard(runtime as never, {
            tag: new ProvenanceTag(),
            binding: { rows: [], model: "m", ratified: [] },
          }),
        name,
      ).toThrow(new RegExp(`models\\.${name} is not a function`));
      // Refused before anything was replaced.
      for (const [storeName, store] of Object.entries(stores)) {
        expect(store.size, storeName).toBe(before[storeName].length);
        for (const [key, value] of before[storeName]) {
          expect(store.get(key) === value, `${storeName} ${key}`).toBe(true);
        }
        expect(Object.hasOwn(store, "set"), storeName).toBe(false);
      }
      expect(isProvenanceGuardVerb(runtime.streamSimple), name).toBe(false);
      expect(Object.hasOwn(runtime.models, "setProvider"), name).toBe(false);
    }
  });

  it("after install, removing a runtime credential replaces the stored provider with a guarded one", async () => {
    const { runtime, tag, modelOf } = await providerRuntime();
    await runtime.setRuntimeApiKey("hosted-a", "fixture-key-2");
    const before = runtime.getProvider("hosted-a") as unknown as Provider;
    const authBefore = runtime.getProviderAuthStatus("hosted-a");
    await runtime.removeRuntimeApiKey("hosted-a");
    const stored = runtime.getProvider("hosted-a") as unknown as Provider;
    expect(runtime.getProviderAuthStatus("hosted-a")).not.toEqual(authBefore);
    expect(stored).not.toBe(before);
    let checked = 0;
    for (const name of [
      ...PROVIDER_OPERATIONS.provider.request,
      ...PROVIDER_OPERATIONS.provider.refused,
    ]) {
      const operation = stored[name];
      // fetchDeferred and cancelDeferred are present where the base provider
      // supplies them; a composed models.json provider carries stream and
      // streamSimple.
      if (operation === undefined) continue;
      checked += 1;
      expect(isProviderOperationGuard(operation), name).toBe(true);
    }
    expect(checked).toBeGreaterThanOrEqual(2);
    tag.write("private", "google-read");
    expect(await outcomeOf(() => stored.streamSimple(modelOf("hosted-a"), CONTEXT))).toEqual({
      result: "refused",
      provider: 0,
      getAuth: 0,
    });
  });
});

/** A tag that counts each `isPrivate` read, to see how many guards a request crosses. */
class CountingTag extends ProvenanceTag {
  reads = 0;
  override get isPrivate(): boolean {
    this.reads += 1;
    return super.isPrivate;
  }
}

describe("bob#478 round 2 — the guard's provider copy holds a frozen auth", () => {
  it("a native registration's stored auth is frozen and still routes before and after refresh", async () => {
    const { runtime, modelOf } = await providerRuntime();
    runtime.registerNativeProvider(nativeStub("auth-frozen", LOOPBACK) as never);
    const stored = runtime.getRegisteredNativeProvider("auth-frozen") as unknown as {
      auth: Record<string, unknown>;
    };
    expect(Object.isFrozen(stored.auth)).toBe(true);
    const descriptor = Object.getOwnPropertyDescriptor(stored, "auth");
    expect(descriptor?.get).toBeUndefined();
    const original = stored.auth.oauth;
    let getterRuns = 0;
    expect(() =>
      Object.defineProperty(stored.auth, "oauth", {
        get() {
          getterRuns += 1;
          return {};
        },
        enumerable: true,
        configurable: true,
      }),
    ).toThrow(TypeError);
    expect(getterRuns).toBe(0);
    expect(stored.auth.oauth).toBe(original);
    const send = () =>
      (runtime.getProvider("auth-frozen") as unknown as Provider).streamSimple(
        modelOf("auth-frozen"),
        CONTEXT,
      );
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
    await runtime.refresh({ allowNetwork: false });
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("the stored native provider is the guard's own copy: one policy read per send", async () => {
    const tag = new CountingTag();
    const { runtime, modelOf } = await providerRuntime({ tag });
    runtime.registerNativeProvider(nativeStub("one-guard", LOOPBACK) as never);
    const stored = runtime.getRegisteredNativeProvider("one-guard") as unknown as Provider;
    expect(isProviderOperationGuard(stored.streamSimple)).toBe(true);
    tag.reads = 0;
    expect(await outcomeOf(() => stored.streamSimple(modelOf("one-guard"), CONTEXT))).toEqual({
      result: "sent",
      provider: 1,
      getAuth: 0,
    });
    expect(tag.reads).toBe(1);
  });

  it("refuses a setter-only or symbol-keyed auth member by name, leaving the same-id config routing", async () => {
    const cases = [
      {
        label: "setter-only oauth",
        auth: Object.defineProperty({}, "oauth", {
          set() {
            throw new Error("fixture auth setter");
          },
          enumerable: true,
          configurable: true,
        }),
        pattern: /refusing provider "auth-refuse-c": its auth member "oauth" is an accessor/,
      },
      {
        label: "symbol-keyed member",
        auth: { [Symbol("extra")]: { name: "extra" } },
        pattern:
          /refusing provider "auth-refuse-c": its auth has a symbol-keyed member \(Symbol\(extra\)\)/,
      },
    ];
    for (const { label, auth, pattern } of cases) {
      const { runtime, modelOf } = await providerRuntime();
      runtime.registerProvider("auth-refuse-c", configStub(LOOPBACK));
      const send = () =>
        (runtime.getProvider("auth-refuse-c") as unknown as Provider).streamSimple(
          modelOf("auth-refuse-c"),
          CONTEXT,
        );
      expect(await outcomeOf(send), label).toEqual({ result: "sent", provider: 1, getAuth: 0 });
      const refused = { ...nativeStub("auth-refuse-c", LOOPBACK), auth } as Record<string, unknown>;
      expect(() => runtime.registerNativeProvider(refused as never), label).toThrow(pattern);
      const raw = runtime as unknown as Raw;
      expect(raw.nativeExtensionProviders.has("auth-refuse-c"), label).toBe(false);
      expect(runtime.getRegisteredNativeProvider("auth-refuse-c"), label).toBeUndefined();
      expect(runtime.getRegisteredProviderConfig("auth-refuse-c"), label).toBeDefined();
      expect(await outcomeOf(send), label).toEqual({ result: "sent", provider: 1, getAuth: 0 });
      await runtime.refresh({ allowNetwork: false });
      expect(await outcomeOf(send), label).toEqual({ result: "sent", provider: 1, getAuth: 0 });
    }
  });

  it("copies a nonenumerable data member of auth", async () => {
    const { runtime, modelOf } = await providerRuntime();
    const hidden = {
      name: "hidden",
      check: async () => ({ source: "stub", type: "api_key" as const }),
      resolve: async () => ({ auth: { apiKey: "fixture-key" }, source: "stub" }),
    };
    const auth: Record<string, unknown> = {};
    Object.defineProperty(auth, "apiKey", {
      value: hidden,
      enumerable: false,
      configurable: true,
    });
    runtime.registerNativeProvider({ ...nativeStub("auth-hidden", LOOPBACK), auth } as never);
    const stored = runtime.getRegisteredNativeProvider("auth-hidden") as unknown as {
      auth: Record<string, unknown>;
    };
    expect(stored.auth.apiKey).toBe(hidden);
    const send = () =>
      (runtime.getProvider("auth-hidden") as unknown as Provider).streamSimple(
        modelOf("auth-hidden"),
        CONTEXT,
      );
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("models.setProvider refuses an auth accessor and freezes a plain auth's copy", async () => {
    const { runtime, modelOf } = await providerRuntime();
    const accessor = Object.defineProperty({}, "oauth", {
      get() {
        throw new Error("fixture auth getter");
      },
      enumerable: true,
      configurable: true,
    });
    const refused = {
      ...nativeStub("set-auth-a", LOOPBACK),
      auth: accessor,
    } as Record<string, unknown>;
    expect(() => runtime.models.setProvider(refused as never)).toThrow(
      /refusing provider "set-auth-a": its auth member "oauth" is an accessor/,
    );
    expect(runtime.models.getProvider("set-auth-a")).toBeUndefined();

    runtime.models.setProvider(nativeStub("set-auth-a", LOOPBACK) as never);
    const stored = runtime.models.getProvider("set-auth-a") as unknown as {
      auth: Record<string, unknown>;
      streamSimple?: unknown;
    };
    expect(Object.isFrozen(stored.auth)).toBe(true);
    expect(
      await outcomeOf(() =>
        (runtime.getProvider("set-auth-a") as unknown as Provider).streamSimple(
          modelOf("set-auth-a"),
          CONTEXT,
        ),
      ),
    ).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("registers a Proxy auth from descriptor values even when its get trap throws", async () => {
    const { runtime, modelOf } = await providerRuntime();
    const oauth = { name: "stub-oauth" };
    const apiKey = { name: "stub-api-key" };
    const source = { oauth, apiKey };
    let getReads = 0;
    const auth = new Proxy(source, {
      get: () => {
        getReads += 1;
        throw new Error("fixture auth get trap");
      },
    });
    runtime.registerNativeProvider({ ...nativeStub("auth-proxy", LOOPBACK), auth } as never);
    const stored = runtime.getRegisteredNativeProvider("auth-proxy") as unknown as {
      auth: Record<string, unknown>;
    };
    expect(stored.auth).not.toBe(auth);
    expect(getReads).toBe(0);
    expect(Object.isFrozen(stored.auth)).toBe(true);
    expect(stored.auth.oauth).toBe(oauth);
    expect(stored.auth.apiKey).toBe(apiKey);
    const send = () =>
      (runtime.getProvider("auth-proxy") as unknown as Provider).streamSimple(
        modelOf("auth-proxy"),
        CONTEXT,
      );
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });

  it("copies auth data members from a prototype below Object.prototype and refuses a prototype accessor", async () => {
    const { runtime, modelOf } = await providerRuntime();
    runtime.registerProvider("auth-proto-g", configStub(LOOPBACK));
    const getterProto = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(getterProto, "oauth", {
      get() {
        throw new Error("fixture prototype auth getter");
      },
      enumerable: true,
      configurable: true,
    });
    const refusedAuth = Object.create(getterProto) as Record<string, unknown>;
    const refused = {
      ...nativeStub("auth-proto-g", LOOPBACK),
      auth: refusedAuth,
    } as Record<string, unknown>;
    expect(() => runtime.registerNativeProvider(refused as never)).toThrow(
      /refusing provider "auth-proto-g": its auth member "oauth" is an accessor/,
    );
    const raw = runtime as unknown as Raw;
    expect(raw.nativeExtensionProviders.has("auth-proto-g")).toBe(false);
    expect(runtime.getRegisteredProviderConfig("auth-proto-g")).toBeDefined();
    const send = () =>
      (runtime.getProvider("auth-proto-g") as unknown as Provider).streamSimple(
        modelOf("auth-proto-g"),
        CONTEXT,
      );
    expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });

    const apiKey = {
      name: "prototype",
      check: async () => ({ source: "stub", type: "api_key" as const }),
      resolve: async () => ({ auth: { apiKey: "fixture-key" }, source: "stub" }),
    };
    const dataProto = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(dataProto, "apiKey", {
      value: apiKey,
      enumerable: false,
      configurable: true,
    });
    const dataAuth = Object.create(dataProto) as Record<string, unknown>;
    runtime.registerNativeProvider({
      ...nativeStub("auth-proto-d", LOOPBACK),
      auth: dataAuth,
    } as never);
    const stored = runtime.getRegisteredNativeProvider("auth-proto-d") as unknown as {
      auth: Record<string, unknown>;
    };
    expect(stored.auth.apiKey).toBe(apiKey);
    expect(
      await outcomeOf(() =>
        (runtime.getProvider("auth-proto-d") as unknown as Provider).streamSimple(
          modelOf("auth-proto-d"),
          CONTEXT,
        ),
      ),
    ).toEqual({ result: "sent", provider: 1, getAuth: 0 });
  });
});

describe("bob#478 round 4 — the guard's copies own every member", () => {
  it("refuses a native registration with no own auth even when Object.prototype carries auth, leaving the same-id config routing", async () => {
    const { runtime, modelOf } = await providerRuntime();
    runtime.registerProvider("no-own-a", configStub(LOOPBACK));
    const setterCalls: unknown[] = [];
    Object.defineProperty(Object.prototype, "auth", {
      get() {
        return { apiKey: "proto" };
      },
      set(value) {
        setterCalls.push(value);
      },
      enumerable: false,
      configurable: true,
    });
    try {
      const refused = nativeStub("no-own-a", LOOPBACK) as Record<string, unknown>;
      delete refused.auth;
      expect(() => runtime.registerNativeProvider(refused as never)).toThrow(
        /refusing native provider "no-own-a": has no own auth/,
      );
      const raw = runtime as unknown as Raw;
      expect(raw.nativeExtensionProviders.has("no-own-a")).toBe(false);
      expect(runtime.getRegisteredNativeProvider("no-own-a")).toBeUndefined();
      expect(runtime.getRegisteredProviderConfig("no-own-a")).toBeDefined();
      const send = () =>
        (runtime.getProvider("no-own-a") as unknown as Provider).streamSimple(
          modelOf("no-own-a"),
          CONTEXT,
        );
      expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
      expect(setterCalls).toHaveLength(0);
    } finally {
      delete (Object.prototype as Record<string, unknown>).auth;
      expect(Object.hasOwn(Object.prototype, "auth")).toBe(false);
    }
  });

  it("stores a plain auth as the guard's own frozen null-prototype copy without running a prototype setter", async () => {
    const { runtime, modelOf } = await providerRuntime();
    const setterCalls: unknown[] = [];
    Object.defineProperty(Object.prototype, "auth", {
      get() {
        return { apiKey: "proto" };
      },
      set(value) {
        setterCalls.push(value);
      },
      enumerable: false,
      configurable: true,
    });
    try {
      runtime.registerNativeProvider(nativeStub("own-auth-b", LOOPBACK) as never);
      const stored = runtime.getRegisteredNativeProvider("own-auth-b") as unknown as {
        auth: Record<string, unknown>;
      };
      expect(Object.hasOwn(stored, "auth")).toBe(true);
      expect(Object.hasOwn(stored.auth, "apiKey")).toBe(true);
      expect(Object.getPrototypeOf(stored.auth)).toBeNull();
      expect(Object.isFrozen(stored.auth)).toBe(true);
      expect(setterCalls).toHaveLength(0);
      const send = () =>
        (runtime.getProvider("own-auth-b") as unknown as Provider).streamSimple(
          modelOf("own-auth-b"),
          CONTEXT,
        );
      expect(await outcomeOf(send)).toEqual({ result: "sent", provider: 1, getAuth: 0 });
    } finally {
      delete (Object.prototype as Record<string, unknown>).auth;
      expect(Object.hasOwn(Object.prototype, "auth")).toBe(false);
    }
  });

  it("re-registering over a config that owns apiKey stores the new apiKey as an own member without running a prototype setter", async () => {
    const { runtime } = await providerRuntime();
    runtime.registerProvider("own-config-c", configStub(LOOPBACK));
    const setterCalls: unknown[] = [];
    Object.defineProperty(Object.prototype, "apiKey", {
      get() {
        return undefined;
      },
      set(value) {
        setterCalls.push(value);
      },
      enumerable: false,
      configurable: true,
    });
    try {
      runtime.registerProvider("own-config-c", { apiKey: "fixture-key" } as never);
      const stored = runtime.getRegisteredProviderConfig("own-config-c") as unknown as Record<
        string,
        unknown
      >;
      expect(Object.hasOwn(stored, "apiKey")).toBe(true);
      expect(stored.apiKey).toBe("fixture-key");
      expect(setterCalls).toHaveLength(0);
    } finally {
      delete (Object.prototype as Record<string, unknown>).apiKey;
      expect(Object.hasOwn(Object.prototype, "apiKey")).toBe(false);
    }
  });
});
