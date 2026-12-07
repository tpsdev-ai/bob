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
// capability can change), and is sent only when the
// row is keyless and the endpoint is loopback (`127.0.0.1`, `[::1]`) or a
// host-ratified literal; anything else is refused with PRIVATE_MODEL_UNAVAILABLE
// before the wrapped verb is called, with no fallback. pi's compaction and
// branch summaries call these verbs too, which is why the guard sits here and
// not on `before_provider_request` (summaries bypass that hook).
//
// Trust statement. The boundary shares a process and an OS user with hosted
// sessions, so it is only as strong as that process. It is deterministic code at
// the last verb before model bytes leave; it governs model transport only and
// sees the endpoint, not a local process's downstream, so an operator must not
// make a granted agent's local provider row a relay to a hosted endpoint.

import { lazyStream } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { lanModelPinProblem } from "./google-broker/policy.js";
import type { ProviderAuth } from "./provider-registry.js";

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
  /** Host-ratified private address literals, compared exactly (no CIDR, no prefix); an
   *  entry that is not a canonical private address literal permits nothing. */
  readonly ratified: readonly string[];
  /** The process environment the proxy check reads (test seam; default process.env). */
  readonly env?: () => Readonly<Record<string, string | undefined>>;
}

/**
 * Why a private session may not send this model's request, or undefined when
 * the request resolves local. Pure: reads the binding, the environment and the
 * model's provider id and baseUrl only.
 */
export function privateModelRefusal(
  binding: ProvenanceBinding,
  model: unknown,
): string | undefined {
  const candidate = (model ?? {}) as { provider?: unknown; baseUrl?: unknown };
  const row = binding.rows.find((r) => r.runtime === candidate.provider);
  if (row === undefined) return "the request's provider id is not a row bob bound for this session";
  if (row.endpoint === undefined) return `provider row "${row.runtime}" has no endpoint bob bound`;
  if (candidate.baseUrl !== row.endpoint) {
    return `the request's model.baseUrl differs from the endpoint bob bound for "${row.runtime}"`;
  }
  const env = (binding.env ?? (() => process.env))();
  const proxy = PROXY_VARIABLES.find((name) => env[name] !== undefined);
  if (proxy !== undefined) return `the proxy variable ${proxy} is set in this process`;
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
 * or credential: the guard pins them in place as it installs.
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
  ] as const),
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
    `^${name} ?\\( ?(\\w+), ?(\\w+), ?(\\w+) ?\\) ?\\{ ?return this\\.${target}\\( ?\\1, ?\\2, ?\\3 ?\\)\\.result\\(\\);? ?\\}$`,
  );
  return pattern.test(source);
}

/** Every inventory problem of a runtime: unclassified properties, a missing
 *  wrapped verb, and delegating verbs whose body is not a call to their wrapped
 *  verb. Empty when it holds. */
export function modelRuntimeVerbProblems(runtime: object): string[] {
  const known = new Set<string>([
    ...MODEL_RUNTIME_VERBS.wrapped,
    ...Object.keys(MODEL_RUNTIME_VERBS.delegating),
    ...MODEL_RUNTIME_VERBS.refused,
    ...MODEL_RUNTIME_VERBS.notTransport,
  ]);
  const problems: string[] = [];
  for (const name of functionPropertyNames(runtime)) {
    if (!known.has(name)) problems.push(`${name} is not in the verb inventory`);
  }
  const record = runtime as Record<string, unknown>;
  for (const name of [...MODEL_RUNTIME_VERBS.wrapped, ...MODEL_RUNTIME_VERBS.pinned]) {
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

const guardVerbs = new WeakSet<object>();
const guardedRuntimes = new WeakSet<object>();

/** True for a verb installProvenanceGuard put in place. */
export function isProvenanceGuardVerb(fn: unknown): boolean {
  return typeof fn === "function" && guardVerbs.has(fn);
}

/**
 * Wrap the request verbs and refuse the refused ones. Installed after bob's own
 * transport wrappers and before any extension loads; the wrapped, delegating,
 * refused and pinned verbs are then non-writable and non-configurable, so
 * nothing loaded later replaces them.
 * Each request is decided on a frozen plain copy of its model, and that copy is
 * what the wrapped verb receives (installKeyedComposedApiGuard's pattern).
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
