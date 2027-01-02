// bob#478 (#289's rule): the provenance guard on a session's model transport.
//
// A session is tagged `private` or `untagged` from evidence, with the reasons
// it was made private for, from a closed union (never read by the resolution below). The
// tag is held by the trusted code that creates the session; it can be promoted
// to private and cannot be cleared, and no declassifier exists. A private
// session's every request through the five ModelRuntime request verbs
// (`streamSimple`, `stream`, `streamDeferred`, `fetchDeferred`, `cancelDeferred`) resolves its
// provider row by id, takes auth and endpoint from the row and the endpoint bob
// bound it to (never from the per-call model object, whose `baseUrl` a
// capability can change), and is sent only when the model is the session's
// configured one, the row is keyless and the endpoint is loopback (`127.0.0.1`, `[::1]`) or a
// host-ratified literal; anything else is refused with PRIVATE_MODEL_UNAVAILABLE
// before the wrapped verb is called, with no fallback. pi's compaction and
// branch summaries call these verbs too, which is why the guard sits here and
// not on `before_provider_request` (summaries bypass that hook).
//
// Provider operations. The same decision is made on the provider objects the
// runtime owns. One provider guard is applied where the runtime composes,
// stores and registers them (composeProvider, recomposeProvider,
// models.setProvider, its provider maps and registered configs), so a
// recompose or refresh stores guarded objects; what is already stored when it
// installs is guarded then. A guarded object's request operations read the tag
// when they are called; once it is promoted, a request is refused unless its
// model names the provider it was called on and passes the decision above. The
// `models` collection's request verbs decide before they resolve a credential.
// Image generation and classification are refused through a provider object as
// well.
//
// Scope. Runtime-owned provider operations follow the session's model policy
// across lookup, composition and refresh. This is not containment of code
// running in bob's process, and credential material is outside it:
// runtime.config provider entries (apiKey, headers, baseUrl),
// runtime.credentials, getAuth and login, and registered config data.
//
// Trust statement. The boundary shares a process and an OS user with hosted
// sessions, so it is only as strong as that process. It is deterministic code on
// the runtime's request verbs and provider operations; it governs model
// transport only and sees the endpoint, not a local process's downstream, so an
// operator must not make a granted agent's local provider row a relay to a
// hosted endpoint.

import { lazyStream } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type GooglePolicy, lanModelPinProblem } from "./google-broker/policy.js";
import type { ProviderAuth, ProviderRecord } from "./provider-registry.js";

export const PRIVATE_REASONS = [
  "google-read",
  "broker-result",
  "interpreter-input",
  "voice-transcript",
] as const;
export type PrivateReason = (typeof PRIVATE_REASONS)[number];

export const PRIVATE_MODEL_UNAVAILABLE = "PRIVATE_MODEL_UNAVAILABLE";

export class PrivateModelUnavailableError extends Error {
  readonly code = PRIVATE_MODEL_UNAVAILABLE;
  constructor(detail: string) {
    super(`bob: ${PRIVATE_MODEL_UNAVAILABLE}: ${detail}`);
    this.name = "PrivateModelUnavailableError";
  }
}

/** A value that crossed from a private session. Receiving one tags the receiver. */
export interface PrivateEnvelope<T = unknown> {
  readonly class: "private";
  readonly value: T;
}

export function isPrivateEnvelope(value: unknown): value is PrivateEnvelope {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { class?: unknown }).class === "private" &&
    Object.hasOwn(value, "value")
  );
}

function assertReason(reason: unknown): asserts reason is PrivateReason {
  if (!(PRIVATE_REASONS as readonly unknown[]).includes(reason)) {
    throw new Error("bob: a private tag needs one reason from the closed reason union");
  }
}

/**
 * One session's promotion audit, registered on a tag the caller may share
 * across several live sessions.
 */
export interface PromotionAudit {
  /** How a failed promotion names this session. */
  readonly label: string;
  /** Throws when this session cannot hold private content. */
  audit(): void;
  /** Attempts to dispose this session after `audit` throws. */
  dispose(): void;
  /** Reports one failed promotion and ends the process; a test injects it. */
  fail(message: string): void;
}

function describeFailure(error: unknown): string {
  try {
    return error instanceof Error
      ? error.message
      : error === undefined
        ? "the failure arrived with no error value (rejected with undefined)"
        : error === null
          ? "the failure arrived with no error value (rejected with null)"
          : String(error);
  } catch {
    return "the failure arrived with a value that cannot be described";
  }
}

/**
 * One session's provenance tag, held by the trusted code that creates the
 * session; the guard reads it on every request. It can be promoted to private
 * but cannot be cleared.
 */
export class ProvenanceTag {
  #private = false;
  #reasons: PrivateReason[] = [];
  #onPrivate: PromotionAudit[] = [];

  /**
   * Audit this session synchronously when the tag is promoted to private, and
   * again when a private tag records another reason, after the tag changes.
   * Every registered audit runs even when an earlier one throws;
   * disposal is attempted for each failing session, and the promotion then
   * reports one error naming every failure. In production that report ends the process before the
   * promoter hands over the private value; a test injects `fail` and sees the
   * error thrown instead. Returns an unsubscribe.
   */
  onPrivate(audit: PromotionAudit): () => void {
    this.#onPrivate.push(audit);
    return () => {
      this.#onPrivate = this.#onPrivate.filter((a) => a !== audit);
    };
  }

  write(state: "private", reason: PrivateReason): void;
  write(state: "untagged"): void;
  write(state: "private" | "untagged", reason?: PrivateReason): void {
    if (state === "untagged") {
      if (this.#private) {
        throw new Error("bob: a private session's tag is sticky; refusing to clear it");
      }
      return;
    }
    if (state !== "private") throw new Error("bob: a session's tag is private or untagged");
    assertReason(reason);
    if (this.#reasons.includes(reason)) return;
    this.#private = true;
    this.#reasons = [...this.#reasons, reason];
    this.#auditEverySession();
  }

  // A shared tag's promotion audits EVERY registered session before it reports
  // anything: one failing audit must not leave a later session unaudited; the
  // promotion attempts disposal of every failing session, including later ones.
  // Failures are collected, and the promotion then reports one error naming
  // each failed session.
  #auditEverySession(): void {
    const registered = [...this.#onPrivate];
    const failed: Array<{ audit: PromotionAudit; error: unknown }> = [];
    for (const audit of registered) {
      try {
        audit.audit();
      } catch (error) {
        failed.push({ audit, error });
      }
    }
    for (const { audit } of failed) {
      try {
        audit.dispose();
      } catch {
        // The audit failure is the error that matters; a dispose failure here
        // must not replace it.
      }
    }
    if (failed.length === 0) return;
    const message = [
      `bob: ${failed.length} session${failed.length === 1 ? "" : "s"} cannot hold private content; disposing each and ending the process before another turn can run.`,
      ...failed.map(({ audit, error }) => `  ${audit.label}: ${describeFailure(error)}`),
    ].join("\n");
    try {
      failed[0].audit.fail(message);
    } catch {
      // The promotion failure is the error that matters.
    }
    throw new Error(message);
  }

  /** A received `{class: "private", value}` envelope makes this session private. */
  receive(value: unknown, reason: PrivateReason): void {
    if (isPrivateEnvelope(value)) this.write("private", reason);
  }

  get isPrivate(): boolean {
    return this.#private;
  }

  /** The first reason this tag was made private for. */
  get reason(): PrivateReason | undefined {
    return this.#reasons[0];
  }

  /** Every reason this tag was made private for, in the order received. */
  get reasons(): readonly PrivateReason[] {
    return [...this.#reasons];
  }
}

/** The proxy variables whose presence in the process refuses a private session's request. */
export const PROXY_VARIABLES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

/** A provider row as the guard reads it: its runtime id, its auth kind and the
 *  endpoint bob bound it to (undefined when bob bound none). */
export interface ProvenanceRow {
  readonly runtime: string;
  readonly auth: ProviderAuth;
  readonly endpoint: string | undefined;
}

export interface ProvenanceBinding {
  readonly rows: readonly ProvenanceRow[];
  /** The id of the session's configured model, the only one it may ask once it is private. */
  readonly model: string;
  /** Host-ratified private address literals, compared exactly (no CIDR, no prefix); an
   *  entry that is not a canonical private address literal permits nothing. */
  readonly ratified: readonly string[];
  /** The process environment the proxy check reads (test seam; default process.env). */
  readonly env?: () => Readonly<Record<string, string | undefined>>;
}

/**
 * What the guard of a session on `row` and `model` reads. A keyless row is bound at `baseUrl`
 * when the session has one; the ratified addresses are those of the host's Google policy.
 */
export function provenanceBinding(
  row: ProviderRecord | undefined,
  model: string,
  baseUrl: string | undefined,
  policy: GooglePolicy | undefined,
): ProvenanceBinding {
  const endpoint = row?.auth.kind === "none" ? (baseUrl ?? row.endpoint) : row?.endpoint;
  return {
    rows: row === undefined ? [] : [{ runtime: row.runtime, auth: row.auth, endpoint }],
    model,
    ratified: policy?.lanModelPins ?? [],
  };
}

/**
 * Why a private session may not send this model's request, or undefined when
 * the request resolves local. Pure: reads the binding, the environment and the
 * model's provider id, baseUrl and id only.
 */
export function privateModelRefusal(
  binding: ProvenanceBinding,
  model: unknown,
): string | undefined {
  const candidate = (model ?? {}) as { provider?: unknown; baseUrl?: unknown; id?: unknown };
  const row = binding.rows.find((r) => r.runtime === candidate.provider);
  if (row === undefined) return "the request's provider id is not a row bob bound for this session";
  if (row.endpoint === undefined) return `provider row "${row.runtime}" has no endpoint bob bound`;
  if (candidate.baseUrl !== row.endpoint) {
    return `the request's model.baseUrl differs from the endpoint bob bound for "${row.runtime}"`;
  }
  if (candidate.id !== binding.model) {
    return "the request's model is not the one bob bound for this session";
  }
  const env = (binding.env ?? (() => process.env))();
  const proxy = PROXY_VARIABLES.find((name) => env[name] !== undefined);
  if (proxy !== undefined) return `the proxy variable ${proxy} is set in this process`;
  // The OpenAI client then prints a refusal's text, which can repeat the question.
  if (env.OPENAI_LOG?.trim() === "debug") return "OPENAI_LOG is debug in this process";
  let url: URL;
  try {
    url = new URL(row.endpoint);
  } catch {
    return `the endpoint bound for "${row.runtime}" is not a URL`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return `the endpoint bound for "${row.runtime}" is not http or https`;
  }
  // Userinfo refuses, and so does an `@` or `\` anywhere in the authority as
  // written, even where the URL parser drops it or ends the authority there.
  const authority = /^[a-z][a-z0-9+.-]*:[/\\]*([^/?#]*)/i.exec(row.endpoint)?.[1] ?? "";
  if (url.username !== "" || url.password !== "" || /[@\\]/.test(authority)) {
    return `the endpoint bound for "${row.runtime}" carries userinfo or a backslash in its authority`;
  }
  // The host as written must already be canonical and come right after the
  // scheme, so a spelling such as 127.1 or 2130706433, which the URL parser
  // normalizes to loopback, refuses.
  const written = /^https?:\/\/(\[[^\]]+\]|[^:/?#\\@]+)(?:[:/?#]|$)/i.exec(row.endpoint)?.[1];
  if (written !== url.hostname) {
    return `the endpoint bound for "${row.runtime}" does not write its host in canonical form`;
  }
  const host = url.hostname;
  const located =
    host === "127.0.0.1" ||
    host === "[::1]" ||
    binding.ratified.some((pin) => pin === host && lanModelPinProblem(pin) === undefined);
  if (!located) {
    return `the endpoint bound for "${row.runtime}" is not loopback or a host-ratified address`;
  }
  if (row.auth.kind !== "none") {
    return `provider row "${row.runtime}" is ${row.auth.kind}-authenticated; only a keyless row serves a private session`;
  }
  return undefined;
}

/** Refuse at creation: a private session whose configured model does not resolve local. */
export function assertPrivateModel(binding: ProvenanceBinding, model: unknown): void {
  const refusal = privateModelRefusal(binding, model);
  if (refusal !== undefined) throw new PrivateModelUnavailableError(refusal);
}

// ── the verb inventory ───────────────────────────────────────────────────────

/**
 * Every function-valued ModelRuntime property, classified (pi 1.7.0). `wrapped`
 * are the request verbs the guard replaces; `delegating` are verbs whose whole
 * body calls a wrapped verb on the same runtime; `refused` are verbs the guard
 * replaces with a refusal (virtual-model routing, image generation,
 * classification); `notTransport` send no model request. A property in none of
 * them refuses the install, as bob refuses other pi contract drift.
 * `pinned` names the notTransport verbs that decide a request's provider, model
 * or credential, or return provider objects: the guard pins them in place as it
 * installs. `composing` names the notTransport verbs the guard replaces with
 * versions that apply the provider guard to the provider they return.
 * `registration` names the notTransport verbs that store a registration: the
 * install check requires them, so it refuses before any verb is wrapped or
 * pinned when one is missing, and the guard wraps and pins both.
 */
export const MODEL_RUNTIME_VERBS = Object.freeze({
  wrapped: Object.freeze([
    "streamSimple",
    "stream",
    "streamDeferred",
    "fetchDeferred",
    "cancelDeferred",
  ] as const),
  delegating: Object.freeze({ complete: "stream", completeSimple: "streamSimple" } as const),
  refused: Object.freeze([
    "resolveModel",
    "registerVirtualModel",
    "unregisterVirtualModel",
    "generateImages",
    "classify",
  ] as const),
  pinned: Object.freeze([
    "prepareRequest",
    "getAuth",
    "checkAuth",
    "getModel",
    "composeProvider",
    "recomposeProvider",
    "rebuildProviders",
    "getProvider",
    "getProviders",
    "getRegisteredProviderConfig",
    "getRegisteredNativeProvider",
  ] as const),
  composing: Object.freeze(["composeProvider", "recomposeProvider"] as const),
  registration: Object.freeze(["registerNativeProvider", "registerProvider"] as const),
  notTransport: Object.freeze([
    "configureRadiusProviders",
    "providerIds",
    "recomposeProvider",
    "rebuildProviders",
    "updateModelSnapshot",
    "runAvailabilityRefresh",
    "queueAvailabilityRefresh",
    "refreshProviderAvailability",
    "getProviders",
    "getProvider",
    "getModels",
    "getModel",
    "checkAuth",
    "getAvailable",
    "getAvailableSnapshot",
    "getError",
    "getRegisteredProviderConfig",
    "getRegisteredProviderIds",
    "getRegisteredNativeProvider",
    "getCompatibilityRequestConfig",
    "isUsingOAuth",
    "isUsingSubscription",
    "hasConfiguredAuth",
    "getAuth",
    "enqueueCredentialOperation",
    "synchronizeCredentialState",
    "setRuntimeApiKey",
    "removeRuntimeApiKey",
    "listCredentials",
    "getProviderAuthStatus",
    "prepareRequest",
    "login",
    "logout",
    "refresh",
    "registerNativeProvider",
    "registerProvider",
    "unregisterProvider",
    "composeProvider",
    "getAllAvailable",
    "getAllModels",
    "getAvailableOfType",
    "getModelOfType",
    "getModelsOfType",
    "getPhysicalModel",
    "markProvisionallyConfigured",
    "settleCredentialWrites",
  ] as const),
});

/** Every function-valued property name of a runtime, own and inherited. */
export function functionPropertyNames(runtime: object): string[] {
  const names = new Set<string>();
  for (
    let level: object | null = runtime;
    level !== null && level !== Object.prototype;
    level = Object.getPrototypeOf(level)
  ) {
    for (const name of Object.getOwnPropertyNames(level)) {
      if (name === "constructor") continue;
      const descriptor = Object.getOwnPropertyDescriptor(level, name);
      if (descriptor === undefined) continue;
      // An accessor is not classifiable by its value: it is reported as one.
      if (descriptor.get !== undefined || descriptor.set !== undefined) names.add(name);
      else if (typeof descriptor.value === "function") names.add(name);
    }
  }
  return [...names];
}

function delegatesTo(fn: unknown, name: string, target: string): boolean {
  if (typeof fn !== "function") return false;
  const source = Function.prototype.toString.call(fn).replace(/\s+/g, " ").trim();
  const pattern = new RegExp(
    `^(?:async )?${name} ?\\( ?(\\w+), ?(\\w+), ?(\\w+) ?\\) ?\\{ ?return this\\.${target}\\( ?\\1, ?\\2, ?\\3 ?\\)\\.result\\(\\);? ?\\}$`,
  );
  return pattern.test(source);
}

/** Every inventory problem of a runtime: unclassified properties, a wrapped,
 *  pinned or registration verb that is missing or not a function, and
 *  delegating verbs whose body is not a call to their wrapped verb. Empty when
 *  it holds. */
export function modelRuntimeVerbProblems(runtime: object): string[] {
  const known = new Set<string>([
    ...MODEL_RUNTIME_VERBS.wrapped,
    ...Object.keys(MODEL_RUNTIME_VERBS.delegating),
    ...MODEL_RUNTIME_VERBS.refused,
    ...MODEL_RUNTIME_VERBS.notTransport,
    ...MODEL_RUNTIME_VERBS.registration,
  ]);
  const problems: string[] = [];
  for (const name of functionPropertyNames(runtime)) {
    if (!known.has(name)) problems.push(`${name} is not in the verb inventory`);
  }
  const record = runtime as Record<string, unknown>;
  for (const name of [
    ...MODEL_RUNTIME_VERBS.wrapped,
    ...MODEL_RUNTIME_VERBS.pinned,
    ...MODEL_RUNTIME_VERBS.registration,
  ]) {
    if (typeof record[name] !== "function") problems.push(`${name} is not a function`);
  }
  for (const [name, target] of Object.entries(MODEL_RUNTIME_VERBS.delegating)) {
    if (record[name] === undefined) continue;
    if (!delegatesTo(record[name], name, target)) {
      problems.push(`${name} does not delegate to ${target}`);
    }
  }
  return problems;
}

// ── the provider-operation inventory ─────────────────────────────────────────

/**
 * Every member of a provider object (pi-ai 1.7.0 `Provider`) and of a provider
 * config an extension registers (pi 1.7.0 `ProviderConfigInput`), and every
 * function-valued member of the runtime's `models` collection (pi-ai 1.7.0
 * `Models`), classified. `request` members send a model request and follow the
 * session's model policy; `refused` members refuse on a guarded runtime;
 * `catalog` members read or refresh model lists; `data` members are values
 * (`auth` and `oauth` hold credential operations, which are outside this guard).
 * On `models`, `delegating` members call the named `request` member, `storage`
 * members store a provider, `lookup` members return stored providers, and
 * `other` members are its remaining functions.
 * A member in none of them refuses the guard. `stores` names the runtime fields
 * that hold provider objects and registered configs.
 */
export const PROVIDER_OPERATIONS = Object.freeze({
  provider: Object.freeze({
    request: Object.freeze(["stream", "streamSimple", "fetchDeferred", "cancelDeferred"] as const),
    refused: Object.freeze(["generateImages", "classify"] as const),
    catalog: Object.freeze([
      "getModels",
      "getAllModels",
      "refreshModels",
      "filterModels",
      "filterAllModels",
    ] as const),
    data: Object.freeze(["id", "name", "baseUrl", "headers", "auth", "refreshModelsAuth"] as const),
  }),
  config: Object.freeze({
    request: Object.freeze(["streamSimple"] as const),
    refused: Object.freeze({ images: "generateImages", classifiers: "classify" } as const),
    catalog: Object.freeze(["refreshModels"] as const),
    data: Object.freeze([
      "name",
      "baseUrl",
      "apiKey",
      "api",
      "headers",
      "authHeader",
      "oauth",
      "models",
    ] as const),
  }),
  models: Object.freeze({
    request: Object.freeze([
      "streamSimple",
      "stream",
      "streamDeferred",
      "fetchDeferred",
      "cancelDeferred",
    ] as const),
    delegating: Object.freeze({ complete: "stream", completeSimple: "streamSimple" } as const),
    refused: Object.freeze(["generateImages", "classify"] as const),
    storage: Object.freeze(["setProvider"] as const),
    lookup: Object.freeze(["getProvider", "getProviders"] as const),
    other: Object.freeze([
      "deleteProvider",
      "clearProviders",
      "getModels",
      "getAllModels",
      "getModelsOfType",
      "getModel",
      "getModelOfType",
      "supersedeProviderRefresh",
      "beginProviderRefresh",
      "publishProviderModels",
      "runProviderRefreshPhase",
      "refresh",
      "resolveNetworkRefresh",
      "resolveRefreshCredential",
      "readCredential",
      "checkProviderAuth",
      "checkAuth",
      "getAuthenticatedProviders",
      "getAvailable",
      "getAvailableOfType",
      "getAllAvailable",
      "getAuth",
      "login",
      "logout",
      "requireProvider",
      "requireChatProvider",
      "applyAuth",
    ] as const),
  }),
  stores: Object.freeze({
    providers: Object.freeze(["defaultBuiltins", "builtins", "nativeExtensionProviders"] as const),
    configs: Object.freeze(["extensionProviders"] as const),
  }),
});

type Operation = (...args: unknown[]) => unknown;

/** Each effective own or inherited property name of an object, with its
 *  nearest descriptor (Object.prototype and a prototype's `constructor`
 *  excluded). */
function membersOf(value: object): Map<string | symbol, PropertyDescriptor> {
  const found = new Map<string | symbol, PropertyDescriptor>();
  for (
    let level: object | null = value;
    level !== null && level !== Object.prototype;
    level = Object.getPrototypeOf(level)
  ) {
    for (const key of Reflect.ownKeys(level)) {
      if ((key === "constructor" && level !== value) || found.has(key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(level, key);
      if (descriptor !== undefined) found.set(key, descriptor);
    }
  }
  return found;
}

/** The inventory problems of one object's members: an unknown member, an
 *  accessor, a defined operation with a nonfunction value, a data member
 *  that is a function. */
function memberProblems(
  value: object,
  operations: readonly string[],
  data: readonly string[],
): string[] {
  const problems: string[] = [];
  for (const [key, descriptor] of membersOf(value)) {
    const name = String(key);
    const operation = typeof key === "string" && operations.includes(key);
    if (!operation && !(typeof key === "string" && data.includes(key))) {
      problems.push(`${name} is not in the provider-operation inventory`);
    } else if (descriptor.get !== undefined || descriptor.set !== undefined) {
      problems.push(`${name} is an accessor`);
    } else if (
      operation &&
      typeof descriptor.value !== "function" &&
      descriptor.value !== undefined
    ) {
      problems.push(`${name} is not a function`);
    } else if (!operation && typeof descriptor.value === "function") {
      problems.push(`${name} is a function`);
    }
  }
  return problems;
}

/** Every inventory problem of a provider object. Empty when it holds. */
export function providerOperationProblems(provider: unknown): string[] {
  if (provider === null || typeof provider !== "object") return ["the provider is not an object"];
  const inventory = PROVIDER_OPERATIONS.provider;
  const problems = memberProblems(
    provider,
    [...inventory.request, ...inventory.refused, ...inventory.catalog],
    inventory.data,
  );
  const id = (provider as { id?: unknown }).id;
  if (typeof id !== "string" || id === "") problems.push("the provider has no string id");
  return problems;
}

/** Every inventory problem of a registered provider config. Empty when it holds. */
export function providerConfigProblems(config: unknown): string[] {
  if (config === null || typeof config !== "object") return ["the config is not an object"];
  const inventory = PROVIDER_OPERATIONS.config;
  const problems = memberProblems(
    config,
    [...inventory.request, ...inventory.catalog],
    [...inventory.data, ...Object.keys(inventory.refused)],
  );
  for (const [field, operation] of Object.entries(inventory.refused)) {
    const table = (config as Record<string, unknown>)[field];
    if (table === undefined) continue;
    if (table === null || typeof table !== "object") {
      problems.push(`${field} is not an object`);
      continue;
    }
    for (const [api, descriptor] of membersOf(table)) {
      const implementation = descriptor.value;
      if (implementation === null || typeof implementation !== "object") {
        problems.push(`${field}.${String(api)} is not an object`);
        continue;
      }
      for (const problem of memberProblems(implementation, [operation], [])) {
        problems.push(`${field}.${String(api)}.${problem}`);
      }
    }
  }
  return problems;
}

/** Every inventory problem of a runtime's provider stores: its `models`
 *  collection's function-valued and accessor members (symbol keys included),
 *  and the maps the stores name. */
export function providerStoreProblems(runtime: object): string[] {
  const record = runtime as Record<string, unknown>;
  const models = record.models;
  if (models === null || typeof models !== "object") return ["models is not an object"];
  const inventory = PROVIDER_OPERATIONS.models;
  const known = new Set<string>([
    ...inventory.request,
    ...Object.keys(inventory.delegating),
    ...inventory.refused,
    ...inventory.storage,
    ...inventory.lookup,
    ...inventory.other,
  ]);
  const problems: string[] = [];
  for (const [key, descriptor] of membersOf(models)) {
    const callable =
      descriptor.get !== undefined ||
      descriptor.set !== undefined ||
      typeof descriptor.value === "function";
    if (callable && !(typeof key === "string" && known.has(key))) {
      problems.push(`models.${String(key)} is not in the provider-operation inventory`);
    }
  }
  const collection = models as Record<string, unknown>;
  for (const name of [...inventory.request, ...inventory.refused, ...inventory.storage]) {
    if (typeof collection[name] !== "function") problems.push(`models.${name} is not a function`);
  }
  for (const name of inventory.lookup) {
    if (typeof collection[name] !== "function") problems.push(`models.${name} is not a function`);
  }
  for (const [name, target] of Object.entries(inventory.delegating)) {
    if (!delegatesTo(collection[name], name, target)) {
      problems.push(`models.${name} does not delegate to ${target}`);
    }
  }
  if (!(collection.providers instanceof Map)) problems.push("models.providers is not a Map");
  for (const field of [
    ...PROVIDER_OPERATIONS.stores.providers,
    ...PROVIDER_OPERATIONS.stores.configs,
  ]) {
    if (!(record[field] instanceof Map)) problems.push(`${field} is not a Map`);
  }
  return problems;
}

/** A frozen deep copy of a model: what a request is decided on and sent with. */
function frozenCopy(model: unknown): unknown {
  const copy = structuredClone(model);
  const freeze = (value: unknown): void => {
    if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  };
  freeze(copy);
  return copy;
}

/** A refused request in the shape its operation returns: a stream that ends
 *  in the error, or a rejected promise. */
function refusedRequest(shape: "stream" | "promise", checked: unknown, reason: string): unknown {
  if (shape === "promise") return Promise.reject(new PrivateModelUnavailableError(reason));
  // pi builds the error message from the model object, so a malformed one is
  // replaced by an empty object rather than failing the refusal.
  const shown = checked !== null && typeof checked === "object" ? checked : {};
  return lazyStream(shown as never, async () => {
    throw new PrivateModelUnavailableError(reason);
  });
}

const guardVerbs = new WeakSet<object>();
const guardedRuntimes = new WeakSet<object>();
const operationGuards = new WeakSet<object>();
const guardedOperations = new WeakMap<object, unknown>();

/** True for a verb installProvenanceGuard put in place. */
export function isProvenanceGuardVerb(fn: unknown): boolean {
  return typeof fn === "function" && guardVerbs.has(fn);
}

/** True for a request or refused operation installProvenanceGuard put in place. */
export function isProviderOperationGuard(fn: unknown): boolean {
  return typeof fn === "function" && operationGuards.has(fn);
}

/** True when `candidate` is `operation`, or the guard put in its place in a
 *  registered config. */
export function isOperationOrItsGuard(candidate: unknown, operation: unknown): boolean {
  return (
    candidate === operation ||
    (typeof candidate === "function" &&
      guardedOperations.has(candidate) &&
      guardedOperations.get(candidate) === operation)
  );
}

/**
 * Apply the session's model policy to the runtime's provider operations: one
 * provider guard (`guardProvider`) is applied to the providers stored when it
 * installs, to what composeProvider and recomposeProvider return, to what
 * models.setProvider stores and to what is set in models.providers and the
 * runtime's provider maps;
 * registered configs get the same decision through `guardConfig`. A guarded
 * provider is a frozen copy whose request operations decide each call on a
 * frozen copy of its model, read the tag when called, and pass that copy on;
 * its refused operations throw. When its `auth` is an object, the copy holds a
 * new frozen null-prototype `auth` whose own data members are the data members
 * `membersOf` returns (for each name, the nearest descriptor on `auth` or a
 * prototype below Object.prototype; an inherited `constructor` is skipped); an
 * accessor or symbol-keyed member among them is refused naming the provider id
 * and member. The `models` collection's request verbs are
 * decided the same way before they resolve a credential. Every provider,
 * config and store is checked against the inventory before anything changes.
 */
function installProviderGuard(
  modelRuntime: ModelRuntime,
  input: { tag: ProvenanceTag; binding: ProvenanceBinding },
): void {
  const runtime = modelRuntime as unknown as Record<string, unknown>;
  const storeProblems = providerStoreProblems(modelRuntime);
  if (storeProblems.length > 0) {
    throw new Error(
      `bob: refusing to guard a model runtime outside the pi 1.7.0 provider-operation inventory (${storeProblems.join("; ")}); a provider operation would not follow the session's model policy`,
    );
  }
  const { tag, binding } = input;
  // Decided when an operation is called: the live tag, the provider the
  // operation belongs to (undefined for the `models` collection, which
  // dispatches by the model's provider id) and the bound rows.
  const refusalFor = (providerId: string | undefined, checked: unknown): string | undefined => {
    if (!tag.isPrivate) return undefined;
    const named = (checked ?? {}) as { provider?: unknown };
    if (providerId !== undefined && named.provider !== providerId) {
      return `the request's provider id is not the provider "${providerId}" it was sent through`;
    }
    return privateModelRefusal(binding, checked);
  };
  const ownGuards = new WeakSet<object>();
  const requestOperation = (
    providerId: string | undefined,
    shape: "stream" | "promise",
    send: (checked: unknown, rest: unknown[], thisArg: unknown) => unknown,
  ): Operation => {
    const operation = function (this: unknown, model: unknown, ...rest: unknown[]): unknown {
      const checked = frozenCopy(model);
      const reason = refusalFor(providerId, checked);
      return reason === undefined
        ? send(checked, rest, this)
        : refusedRequest(shape, checked, reason);
    };
    operationGuards.add(operation);
    ownGuards.add(operation);
    return operation;
  };
  const refusedOperation = (name: string): Operation => {
    const operation = (): never => {
      throw new Error(`bob: ${name} is refused on a provenance-guarded model runtime`);
    };
    operationGuards.add(operation);
    ownGuards.add(operation);
    return operation;
  };
  const forward =
    (source: object, name: string): Operation =>
    (...args: unknown[]) =>
      Reflect.apply(Reflect.get(source, name) as Operation, source, args);

  const inventory = PROVIDER_OPERATIONS.provider;
  const guardedProviders = new WeakSet<object>();
  // The guard's `auth` copy: a frozen null-prototype record holding the data
  // members `membersOf` returns (for each name, the nearest descriptor on
  // `auth` or a prototype below Object.prototype; an inherited `constructor`
  // is skipped). An accessor or symbol-keyed member among them is refused
  // naming the provider id and member.
  const copyProviderAuth = (providerId: string, auth: object): Record<string, unknown> => {
    const copy = Object.create(null) as Record<string, unknown>;
    for (const [key, descriptor] of membersOf(auth)) {
      if (typeof key === "symbol") {
        throw new Error(
          `bob: refusing provider "${providerId}": its auth has a symbol-keyed member (${key.toString()}); pi reads provider.auth.oauth after the provider is stored`,
        );
      }
      if (descriptor.get !== undefined || descriptor.set !== undefined) {
        throw new Error(
          `bob: refusing provider "${providerId}": its auth member "${key}" is an accessor; pi reads provider.auth.oauth after the provider is stored`,
        );
      }
      Object.defineProperty(copy, key, {
        value: descriptor.value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return Object.freeze(copy);
  };
  // The one provider guard. A copy it made is returned as it is; any other
  // provider is checked against the inventory and copied afresh, with a new
  // frozen null-prototype `auth` when its `auth` is an object, holding the data
  // members `membersOf` returns (the nearest descriptor on `auth` or a
  // prototype below Object.prototype, an inherited `constructor` skipped); an
  // accessor or symbol-keyed member among them is refused naming the provider
  // id and member.
  const guardProvider = (provider: unknown): unknown => {
    if (provider === undefined) return provider;
    if (provider !== null && typeof provider === "object" && guardedProviders.has(provider)) {
      return provider;
    }
    const problems = providerOperationProblems(provider);
    if (problems.length > 0) {
      throw new Error(
        `bob: refusing a provider outside the pi 1.7.0 provider-operation inventory (${problems.join("; ")}); its operations would not follow the session's model policy`,
      );
    }
    const source = provider as { id: string };
    const guarded: Record<string, unknown> = {};
    for (const [key, descriptor] of membersOf(source)) {
      const name = key as string;
      const value: unknown = descriptor.value;
      let member: unknown;
      if (name === "auth" && value !== null && typeof value === "object") {
        member = copyProviderAuth(source.id, value);
      } else if (typeof value !== "function") {
        member = value;
      } else if ((inventory.request as readonly string[]).includes(name)) {
        member = requestOperation(
          source.id,
          name === "cancelDeferred" ? "promise" : "stream",
          (checked, rest) => forward(source, name)(checked, ...rest),
        );
      } else if ((inventory.refused as readonly string[]).includes(name)) {
        member = refusedOperation(name);
      } else {
        member = forward(source, name);
      }
      Object.defineProperty(guarded, name, {
        value: member,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    Object.freeze(guarded);
    const copyProblems = providerOperationProblems(guarded);
    if (copyProblems.length > 0) {
      throw new Error(
        `bob: refusing a provider outside the pi 1.7.0 provider-operation inventory (${copyProblems.join("; ")}); its operations would not follow the session's model policy`,
      );
    }
    guardedProviders.add(guarded);
    return guarded;
  };

  const guardedConfigs = new WeakSet<object>();
  // A registered config: its streamSimple decided like a provider's, its
  // image and classifier implementations refused.
  const guardConfig = (providerId: unknown, config: unknown): unknown => {
    if (config !== null && typeof config === "object" && guardedConfigs.has(config)) return config;
    const problems = providerConfigProblems(config);
    if (problems.length > 0) {
      throw new Error(
        `bob: refusing a provider config for "${String(providerId)}" outside the pi 1.7.0 provider-operation inventory (${problems.join("; ")}); its operations would not follow the session's model policy`,
      );
    }
    const source = config as Record<string, unknown>;
    const refused = PROVIDER_OPERATIONS.config.refused as Readonly<Record<string, string>>;
    const guarded: Record<string, unknown> = {};
    for (const [key, descriptor] of membersOf(source)) {
      const name = key as string;
      const value: unknown = descriptor.value;
      let member: unknown;
      if (name === "streamSimple" && typeof value === "function") {
        if (ownGuards.has(value)) {
          member = value;
        } else {
          // Called with its own call-time `this`, as pi calls it: a method of
          // the stored config, including one merged from a re-registration.
          const operation = requestOperation(
            String(providerId),
            "stream",
            (checked, rest, thisArg) =>
              Reflect.apply(value as Operation, thisArg, [checked, ...rest]),
          );
          guardedOperations.set(operation, value);
          member = operation;
        }
      } else if (refused[name] !== undefined && value !== undefined) {
        const operation = refused[name];
        member = Object.freeze(
          Object.fromEntries(
            [...membersOf(value as object).keys()].map((api) => [
              api,
              Object.freeze({ [operation]: refusedOperation(operation) }),
            ]),
          ),
        );
      } else if (typeof value === "function") {
        // Called with its own call-time `this`, as pi calls it: a method of the
        // stored config, including one merged from a re-registration.
        const method = value as Operation;
        member = function (this: unknown, ...args: unknown[]) {
          return Reflect.apply(method, this, args);
        };
      } else {
        member = value;
      }
      Object.defineProperty(guarded, name, {
        value: member,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    Object.freeze(guarded);
    const copyProblems = providerConfigProblems(guarded);
    if (copyProblems.length > 0) {
      throw new Error(
        `bob: refusing a provider config for "${String(providerId)}" outside the pi 1.7.0 provider-operation inventory (${copyProblems.join("; ")}); its operations would not follow the session's model policy`,
      );
    }
    guardedConfigs.add(guarded);
    return guarded;
  };

  // Plan every store's guarded entries first: a provider or config outside the
  // inventory refuses the install before anything is replaced.
  const setEntry = Map.prototype.set;
  const steps: Array<() => void> = [];
  const guardStore = (
    map: Map<unknown, unknown>,
    guard: (key: unknown, value: unknown) => unknown,
  ): void => {
    const entries = [...map].map(([key, value]) => [key, guard(key, value)] as const);
    steps.push(() => {
      for (const [key, value] of entries) setEntry.call(map, key, value);
      Object.defineProperty(map, "set", {
        value: (key: unknown, value: unknown) => setEntry.call(map, key, guard(key, value)),
        writable: false,
        configurable: false,
        enumerable: false,
      });
    });
  };
  for (const field of PROVIDER_OPERATIONS.stores.providers) {
    guardStore(runtime[field] as Map<unknown, unknown>, (_key, value) => guardProvider(value));
  }
  for (const field of PROVIDER_OPERATIONS.stores.configs) {
    guardStore(runtime[field] as Map<unknown, unknown>, guardConfig);
  }
  const models = runtime.models as Record<string, unknown>;
  guardStore(models.providers as Map<unknown, unknown>, (_key, value) => guardProvider(value));
  for (const step of steps) step();

  const pin = (target: object, name: string, value: unknown): void => {
    Object.defineProperty(target, name, {
      value,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  };
  const collection = PROVIDER_OPERATIONS.models;
  for (const name of collection.lookup) pin(models, name, models[name]);
  {
    const original = (models.setProvider as Operation).bind(models);
    pin(models, "setProvider", (provider: unknown) => original(guardProvider(provider)));
  }
  for (const name of collection.request) {
    const original = (models[name] as Operation).bind(models);
    const shape = name === "fetchDeferred" || name === "cancelDeferred" ? "promise" : "stream";
    pin(
      models,
      name,
      requestOperation(undefined, shape, (checked, rest) => original(checked, ...rest)),
    );
  }
  for (const name of collection.refused) pin(models, name, refusedOperation(name));
  for (const name of Object.keys(collection.delegating)) pin(models, name, models[name]);
  for (const name of MODEL_RUNTIME_VERBS.composing) {
    const original = (runtime[name] as Operation).bind(modelRuntime);
    pin(modelRuntime, name, (...args: unknown[]) => guardProvider(original(...args)));
  }
  // The registration verbs delete the other kind's previous registration
  // before the store write. Each verb checks the incoming provider or config
  // first and passes pi the checked copy; registerNativeProvider also refuses a
  // provider whose `auth` is not a non-null object. When a provider's `auth`
  // is an object, the guard's provider copy already holds a frozen
  // null-prototype `auth` with the data members
  // `membersOf` returns (the nearest descriptor on `auth` or a prototype below
  // Object.prototype, an inherited `constructor` skipped); an accessor or
  // symbol-keyed member among them is refused naming the provider id and
  // member. All of these checks run before pi changes a store, so a
  // registration they refuse changes none.
  {
    const original = (runtime.registerNativeProvider as Operation).bind(modelRuntime);
    pin(modelRuntime, "registerNativeProvider", (...args: unknown[]) => {
      const [provider, ...rest] = args;
      const guarded = guardProvider(provider === undefined ? null : provider) as {
        id: string;
        auth?: unknown;
      };
      if (!Object.hasOwn(guarded, "auth")) {
        throw new Error(`bob: refusing native provider "${guarded.id}": has no own auth`);
      }
      if (guarded.auth === null || typeof guarded.auth !== "object") {
        throw new Error(
          `bob: refusing native provider "${guarded.id}": its auth is not an object; pi reads provider.auth.oauth after it replaces the stored registration`,
        );
      }
      // pi deletes the same-id config, stores this copy and later reads
      // `provider.auth.oauth` and `.apiKey`. The provider copy is the guard's
      // own frozen object. Its own `auth` is a frozen null-prototype record, so
      // reads of those two members find own data values or nothing and cannot
      // run a getter.
      return original(guarded, ...rest);
    });
  }
  {
    const original = (runtime.registerProvider as Operation).bind(modelRuntime);
    pin(modelRuntime, "registerProvider", (...args: unknown[]) => {
      const [providerId, config, ...rest] = args;
      const guarded = guardConfig(providerId, config);
      return original(providerId, guarded, ...rest);
    });
  }
}

/**
 * Wrap the request verbs and refuse the refused ones. Installed after bob's own
 * transport wrappers and before any extension loads; the wrapped, delegating,
 * refused and pinned verbs are then non-writable and non-configurable, so
 * nothing loaded later replaces them.
 * Each request is decided on a frozen plain copy of its model, and that copy is
 * what the wrapped verb receives (installKeyedComposedApiGuard's pattern).
 * The provider guard is installed first (installProviderGuard); a provider,
 * config or store outside the provider-operation inventory refuses the install
 * before anything is replaced.
 */
export function installProvenanceGuard(
  modelRuntime: ModelRuntime,
  input: { tag: ProvenanceTag; binding: ProvenanceBinding },
): void {
  const runtime = modelRuntime as unknown as Record<string, unknown>;
  if (guardedRuntimes.has(modelRuntime)) {
    throw new Error("bob: this model runtime already carries a provenance guard");
  }
  const problems = modelRuntimeVerbProblems(modelRuntime);
  if (problems.length > 0) {
    throw new Error(
      `bob: refusing to guard a model runtime outside the pi 1.7.0 verb inventory (${problems.join("; ")}); a private session would have an unguarded request path`,
    );
  }
  installProviderGuard(modelRuntime, input);
  const { tag, binding } = input;
  const refusalFor = (model: unknown): string | undefined =>
    tag.isPrivate ? privateModelRefusal(binding, model) : undefined;
  const snapshot = (model: unknown): unknown => {
    const copy = structuredClone(model);
    const freeze = (value: unknown): void => {
      if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
      Object.freeze(value);
      for (const child of Object.values(value)) freeze(child);
    };
    freeze(copy);
    return copy;
  };
  const define = (name: string, fn: (...args: unknown[]) => unknown): void => {
    guardVerbs.add(fn);
    Object.defineProperty(modelRuntime, name, {
      value: fn,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  };
  for (const name of ["streamSimple", "stream"] as const) {
    const original = (runtime[name] as (...args: unknown[]) => unknown).bind(modelRuntime);
    define(name, (model: unknown, context: unknown, options: unknown) => {
      const checked = snapshot(model);
      const refusal = refusalFor(checked);
      if (refusal === undefined) return original(checked, context, options);
      // pi builds the error message from the model object, so a malformed one
      // is replaced by an empty object rather than failing the refusal.
      const shown = checked !== null && typeof checked === "object" ? checked : {};
      return lazyStream(shown as never, async () => {
        throw new PrivateModelUnavailableError(refusal);
      });
    });
  }
  {
    const original = (runtime.streamDeferred as (...args: unknown[]) => unknown).bind(modelRuntime);
    define("streamDeferred", (model: unknown, handle: unknown, options: unknown) => {
      const checked = snapshot(model);
      const refusal = refusalFor(checked);
      if (refusal === undefined) return original(checked, handle, options);
      const shown = checked !== null && typeof checked === "object" ? checked : {};
      return lazyStream(shown as never, async () => {
        throw new PrivateModelUnavailableError(refusal);
      });
    });
  }
  for (const name of ["fetchDeferred", "cancelDeferred"] as const) {
    const original = (runtime[name] as (...args: unknown[]) => unknown).bind(modelRuntime);
    define(name, (model: unknown, handle: unknown, options: unknown) => {
      const checked = snapshot(model);
      const refusal = refusalFor(checked);
      if (refusal === undefined) return original(checked, handle, options);
      return Promise.reject(new PrivateModelUnavailableError(refusal));
    });
  }
  // A refused verb throws before it reaches a router, a provider or a
  // credential, whatever the tag says.
  for (const name of MODEL_RUNTIME_VERBS.refused) {
    define(name, () => {
      throw new Error(`bob: ${name} is refused on a provenance-guarded model runtime`);
    });
  }
  // The delegating verbs and the pinned notTransport verbs are pinned in place
  // as well, so a later replacement cannot route around the wrapped verbs or
  // change a request's provider, model or credential.
  for (const name of [
    ...Object.keys(MODEL_RUNTIME_VERBS.delegating),
    ...MODEL_RUNTIME_VERBS.pinned,
  ]) {
    const fn = runtime[name];
    if (typeof fn !== "function") continue;
    Object.defineProperty(modelRuntime, name, {
      value: fn,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  }
  guardedRuntimes.add(modelRuntime);
}
