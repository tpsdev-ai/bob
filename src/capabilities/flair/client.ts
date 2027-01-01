// Ed25519-authenticated HTTP client for a Flair store, decoupled from the pi
// ExtensionAPI so it can be unit-tested with injected fetch/clock/key. This is
// the flair analog of the discord capability's DiscordJsClient, but the wire
// protocol is plain HTTP + a TPS-Ed25519 signature (no heavy dep), so it lives
// inline in the capability package.
//
// PROTOCOL (mirrors flair's canonical scripts/flair-client.mjs):
//   Authorization: TPS-Ed25519 <agentId>:<tsMs>:<nonce>:<sigB64>
//   signature = Ed25519( "<agentId>:<tsMs>:<nonce>:<METHOD>:<path>" )
//   - tsMs is Date.now() in MILLISECONDS (NOT seconds — a 1000x error → 401).
//   search: POST /SemanticSearch {agentId, q, limit} -> { results:[{id,content,createdAt,_score}] }
//   write : PUT  /Memory/<id> {id, agentId, content, durability, createdAt, supersedes?, visibility?,
//           metadata?, tags?, subject?, source?}
//   get   : GET  /Memory/<id>
//   soul  : PUT  /Soul/<agentId:key> {id, agentId, key, value, durability, createdAt}
//           GET  /Soul/<agentId:key>
//
// SECURITY: the private key is read from a FILE PATH once, parsed into a
// node KeyObject, and used only to sign. It is never logged, echoed, returned
// in a tool result, or placed in an error message.

import { createPrivateKey, type KeyObject, sign as signEd25519, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { normalizeEd25519PrivateKey } from "../../lib/ed25519-key.js";
import type { MemoryRow } from "../../shell/memory-source.js";
import { heldBack, memoryTold, memoryUse } from "../../shell/trail/tell.js";

// Thrown (as a plain Error) by signedFetch when a response exceeds the size
// bound a caller passed; bootstrap maps it to a typed FlairBootstrapError so no
// other call path sees a bootstrap-specific type.
const RESPONSE_TOO_LARGE_MARKER = "flair response exceeded the size bound";

/** UTF-8 byte length of `text` — the unit the response bound counts. */
function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * Read a response body as text, refusing it once its UTF-8 BYTES exceed
 * `maxBytes`. With a byte stream (`res.body`, which a real fetch response
 * carries) each chunk's bytes are checked BEFORE it is retained: once the total
 * passes the bound the stream is cancelled, and the earlier chunks — not the
 * whole body — are what was held. A fake without a stream falls back to
 * `text()`, whose complete body is received before its byte length is checked.
 * Throws RESPONSE_TOO_LARGE_MARKER past the bound.
 */
async function readBodyTextBounded(
  res: { text(): Promise<string>; body?: ResponseBody | null },
  maxBytes: number,
): Promise<string> {
  // `res` is the injected fetch result; a real fetch Response carries `body`, a
  // test fake may not. Read it if present.
  const body = res.body;
  if (body === undefined || body === null) {
    const text = await res.text();
    if (utf8ByteLength(text) > maxBytes) throw new Error(RESPONSE_TOO_LARGE_MARKER);
    return text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new Error(RESPONSE_TOO_LARGE_MARKER);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

export interface FlairSearchHit extends MemoryRow {
  id: string;
  content: string;
  createdAt?: string;
  score?: number;
}

export interface FlairMemory extends MemoryRow {
  id: string;
  content?: string;
  createdAt?: string;
  durability?: string;
  [k: string]: unknown;
}

// bob#254 — the session bootstrap (POST /BootstrapMemories). `context` is
// candidate content: Flair's rendered block, which bob may append under its own
// heading, or omit — a blank or web-session response yields nothing to append,
// and an over-budget one is replaced by a failure note. Its sections (an
// Identity section, "## Active Skills", predicted context) MAY appear, and a
// long Active Skills section can exceed Flair's own selection budget, so the
// CALLER bounds what it appends. `tokenEstimate` measures the whole response
// Flair serialized, optional because the caller does not rely on it.
export interface FlairBootstrap {
  context: string;
  tokenEstimate?: number;
}

// Default bounds on one bootstrap request: a host that accepts the request and
// never finishes cannot hold session start past the timeout, and an oversized
// body is refused rather than parsed and appended.
export const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 10_000;
export const DEFAULT_BOOTSTRAP_MAX_RESPONSE_BYTES = 1_000_000;

export interface FlairBootstrapOptions {
  // Flair's own cap on its CONTENT SELECTION (POST /BootstrapMemories
  // maxTokens). It does NOT bound the rendered context; the caller does.
  maxTokens?: number;
  channel?: string;
  surface?: string;
  // Whether Flair includes the soul. Left at Flair's default (true): with
  // `false` Flair also drops the skill-assignment scan that builds the "Active
  // Skills" section (resources/MemoryBootstrap.ts), so the manifest this
  // feature exists to load would vanish.
  includeSoul?: boolean;
  // Per-call overrides of the client's bounds (tests). Omitted → the client's
  // configured values, defaulting to the constants above.
  timeoutMs?: number;
  maxResponseBytes?: number;
}

// Why a bootstrap call produced no context. Code-owned, so a session's failure
// line can name the cause without ever echoing server text (which can carry a
// reflected credential).
export type FlairBootstrapFailure =
  | "unreachable"
  | "timeout"
  | "http_error"
  | "too_large"
  | "invalid_response";

export class FlairBootstrapError extends Error {
  readonly failure: FlairBootstrapFailure;
  readonly status?: number;
  constructor(failure: FlairBootstrapFailure, status?: number) {
    super(
      failure === "unreachable"
        ? "flair bootstrap: the request did not complete"
        : failure === "timeout"
          ? "flair bootstrap: the request timed out"
          : failure === "http_error"
            ? `flair bootstrap: HTTP ${status ?? "error"}`
            : failure === "too_large"
              ? "flair bootstrap: the response exceeded the size bound"
              : "flair bootstrap: the response carried no context",
    );
    this.name = "FlairBootstrapError";
    this.failure = failure;
    if (status !== undefined) this.status = status;
  }
}

export interface FlairSoulEntry {
  id: string;
  agentId?: string;
  key?: string;
  value: string;
  durability?: string;
  updatedAt?: string;
  [k: string]: unknown;
}

export type Durability = "ephemeral" | "standard" | "persistent" | "permanent";

// The presence activity enum. Mirrors PresenceActivity in capabilities/presence
// (the same five values); kept in sync by construction, defined here (not
// imported from the presence package) to avoid a circular dependency: the
// presence capability depends on this client, not the other way around.
export type PresenceActivity = "coding" | "reviewing" | "planning" | "debugging" | "idle";

export interface FlairWriteOptions {
  id?: string;
  durability?: Durability;
  supersedes?: string;
  visibility?: string;
  authorId?: string;
  // Flair's Memory.metadata is a String that can be null; anything else is refused. An
  // object is sent as its JSON (bob#497), a nonempty string unchanged; an empty one is omitted.
  metadata?: Record<string, unknown> | string;
  tags?: string[];
  subject?: string;
  // bob#604: the text of Flair's Memory `source` (shell/memory-source.ts).
  source?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface FlairReadOptions {
  // Per-call request bounds (bob#185 item 5). See FlairWriteOptions.
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface FlairListOptions extends FlairReadOptions {
  // Rows to skip (default 0), then the most rows one listing returns.
  offset?: number;
  limit: number;
}

export interface FlairOwnListOptions extends FlairReadOptions {
  // Only rows whose stored `createdAt` string is at or after this canonicalized
  // ISO-8601 bound; omitted means no lower bound.
  since?: string;
  // Rows to skip (default 0), then the most rows one listing returns.
  offset?: number;
  limit: number;
}

// Rows one page of a listing carries, and whether the server returned a row
// past it.
export interface FlairListPage {
  rows: FlairMemory[];
  more: boolean;
}

// A source listing's page may also count the rows it left out: private rows,
// or rows whose agentId is not `source`.
export interface FlairSourceList extends FlairListPage {
  dropped?: number;
}

export interface FlairClient {
  search(query: string, limit?: number): Promise<FlairSearchHit[]>;
  write(content: string, opts?: FlairWriteOptions): Promise<{ id: string }>;
  get(id: string, opts?: FlairReadOptions): Promise<FlairMemory | null>;
  listOwn(opts: FlairOwnListOptions): Promise<FlairMemory[]>;
  listOwnPage(opts: FlairOwnListOptions): Promise<FlairListPage>;
  listBySource(source: string, opts: FlairOwnListOptions): Promise<FlairSourceList>;
  bootstrap(opts?: FlairBootstrapOptions): Promise<FlairBootstrap>;
}

// The slice of a streaming body the bounded reader needs (structural, so no DOM
// lib type is required): a real fetch response carries one. Kept OFF FetchLike so
// the fetch seam every caller injects stays the minimal { ok, status, text() }
// shape; signedFetch reads the stream off the response object directly.
interface ResponseBodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(reason?: unknown): Promise<void>;
  releaseLock?(): void;
}
interface ResponseBody {
  getReader(): ResponseBodyReader;
}

// Minimal fetch shape we depend on (so tests pass a fake without DOM lib types).
// `signal` is passed for the bootstrap timeout; a fake that ignores it is fine
// because the timeout is also race-enforced by the caller. The size bound is
// counted off the response's byte stream when it has one (a real fetch
// response), else off the decoded text's UTF-8 byte length.
type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface FlairHttpClientOptions {
  url: string;
  agentId: string;
  // Path to the Ed25519 private key. Read once, lazily. The FILE BYTES go
  // through normalizeEd25519PrivateKey, which accepts the raw 32-byte seed that
  // `flair agent add` writes, base64 of that seed, base64 PKCS8 DER, and PEM
  // PKCS8 (the form `bob flair-pair` writes).
  keyFile: string;
  // Seams (tests). Production uses global fetch, Date.now, randomUUID, fs.
  fetchImpl?: FetchLike;
  now?: () => number;
  uuid?: () => string;
  // Returns the key file's raw BYTES — the normalizer needs the byte length to
  // tell a raw seed from text, so this seam must NOT decode to a string.
  readFile?: (path: string) => Buffer;
  // An outer cancellation signal (bob#319): when it aborts, a bounded request
  // (the per-PR memory get, list, write and delete) aborts too, alongside its
  // per-request timeout.
  signal?: AbortSignal;
  // Bounds on one bootstrap call (bob#254). Defaults: the constants above.
  bootstrapTimeoutMs?: number;
  bootstrapMaxResponseBytes?: number;
}

// ─── Signing primitives (exported for reuse by the shell) ───────────────────
//
// Bob signs Flair requests from this capability (the agent's memory tools at
// runtime) and the shell's read-only registration and Soul checks. Soul writes
// in onboard/align use operator Basic auth through the shell provisioning path.
// A second hand-rolled copy is how the tsMs-in-seconds 1000x defect called out
// at the top of this file gets reintroduced somewhere else.

// Parse an on-disk Flair private key into a node KeyObject. `bytes` are the raw
// file CONTENT and `path` is used only to name the file in an error. All shape
// handling lives in normalizeEd25519PrivateKey (raw 32-byte seed, base64 of the
// seed, base64 PKCS8 DER, PEM PKCS8); this only re-parses the DER it returns.
//
// SECURITY: takes the key MATERIAL, returns an opaque KeyObject. It never
// stringifies, logs or returns the input.
export function loadFlairPrivateKey(bytes: Buffer, path: string): KeyObject {
  return createPrivateKey({
    key: normalizeEd25519PrivateKey(bytes, path),
    format: "der",
    type: "pkcs8",
  });
}

// Build the `Authorization: TPS-Ed25519 …` header for one request. tsMs is in
// MILLISECONDS (a seconds value is a 1000x error the server answers with 401).
// The signature binds agentId + ts + nonce + METHOD + path, so a header cannot
// be replayed against a different route.
export function tpsEd25519AuthHeader(args: {
  agentId: string;
  key: KeyObject;
  method: string;
  path: string;
  tsMs: number;
  nonce: string;
}): string {
  const ts = String(args.tsMs);
  const payload = `${args.agentId}:${ts}:${args.nonce}:${args.method}:${args.path}`;
  // Ed25519 sign: the algorithm is the key, so the first arg MUST be null.
  // signEd25519 returns a Buffer (the 64-byte raw signature).
  const sig = signEd25519(null, Buffer.from(payload, "utf8"), args.key);
  return `TPS-Ed25519 ${args.agentId}:${ts}:${args.nonce}:${Buffer.from(sig).toString("base64")}`;
}

// The same agent-id rule the flair_list tool uses for `source`.
const AGENT_ID = /^[a-z0-9-]+$/;

// Harper's `limit(start,end)` window; the end index must stay an integer the
// server can represent.
function pageWindow(offset: number, limit: number): string {
  if (!Number.isSafeInteger(offset + limit))
    throw new Error("flair list page window exceeds the integer range");
  return offset === 0 ? `limit(${limit})` : `limit(${offset},${offset + limit})`;
}

// Both listings accept only an array of row objects, no longer than requested.
function listRows(r: unknown, limit: number): FlairMemory[] {
  if (
    !Array.isArray(r) ||
    r.length > limit ||
    r.some((row) => typeof row !== "object" || row === null || Array.isArray(row))
  )
    throw new Error("flair list returned an invalid body");
  return r as FlairMemory[];
}

/** A row in the audit trail: which memory and whose, and no word of it. */
function rowInTrail(row: unknown): Record<string, unknown> {
  const { id, agentId, visibility } = Object(row) as MemoryRow & { id?: unknown };
  const vis = visibility === "private" || visibility === "shared" ? visibility : "unknown";
  // A row that names no id is written as one with an id of another form.
  return { id: id ?? null, of: agentId === null ? undefined : agentId, vis };
}

/** The errors by which this client reports that Flair answered 401 or 403. */
const refusals = new WeakSet<object>();

/**
 * Make one call to Flair and tell the audit trail how it ended for its caller. `rowsOf` names
 * the rows that the call returned, wrote or deleted: `null` when the one asked for is not
 * there, `undefined` for the start context. The caller gets the call's own result or error.
 */
async function recorded<T>(
  op: string,
  call: () => Promise<T>,
  rowsOf: (answer: T) => readonly unknown[] | null | undefined,
): Promise<T> {
  const use = memoryUse();
  let res = "failed";
  let rows: readonly unknown[] | undefined;
  try {
    const answer = await call();
    const got = rowsOf(answer);
    res = got === null ? "not-found" : "ok";
    rows = got ?? (got === null ? [] : undefined);
    return answer;
  } catch (err) {
    if (refusals.has(err as object)) res = "refused";
    throw err;
  } finally {
    memoryTold(use, { op, res, rows: rows?.length }, (rows ?? []).map(rowInTrail));
  }
}

export class FlairHttpClient implements FlairClient {
  private readonly url: string;
  private readonly agentId: string;
  private readonly keyFile: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly signedAt: () => number;
  private readonly uuid: () => string;
  private readonly readFile: (path: string) => Buffer;
  private readonly signal: AbortSignal | undefined;
  private readonly bootstrapTimeoutMs: number;
  private readonly bootstrapMaxResponseBytes: number;
  // Parsed once; reused across requests.
  private keyObject?: KeyObject;

  constructor(opts: FlairHttpClientOptions, prMemorySeams?: { signedAt?: () => number }) {
    // Drop trailing slashes so `${url}${path}` never doubles them. A linear
    // loop (not a `/\/+$/` regex) — the regex form is a polynomial-ReDoS class
    // on uncontrolled (config) input that CodeQL rightly flags.
    let base = opts.url;
    while (base.endsWith("/")) base = base.slice(0, -1);
    this.url = base;
    this.agentId = opts.agentId;
    // Expand a leading ~/ so configs can use the ~/.flair/keys/<name>.key
    // convention (what `bob init` emits) without the caller pre-resolving it.
    this.keyFile = opts.keyFile.startsWith("~/")
      ? `${homedir()}/${opts.keyFile.slice(2)}`
      : opts.keyFile;
    this.fetchImpl = opts.fetchImpl ?? ((u, i) => fetch(u, i) as unknown as ReturnType<FetchLike>);
    this.now = opts.now ?? (() => Date.now());
    this.signedAt = prMemorySeams?.signedAt ?? this.now;
    this.uuid = opts.uuid ?? (() => webcrypto.randomUUID());
    this.readFile = opts.readFile ?? ((p) => readFileSync(p));
    this.signal = opts.signal;
    this.bootstrapTimeoutMs = opts.bootstrapTimeoutMs ?? DEFAULT_BOOTSTRAP_TIMEOUT_MS;
    this.bootstrapMaxResponseBytes =
      opts.bootstrapMaxResponseBytes ?? DEFAULT_BOOTSTRAP_MAX_RESPONSE_BYTES;
  }

  // Parse the on-disk private key into a node KeyObject. See
  // loadFlairPrivateKey (module scope) for the shape-handling rationale;
  // this only adds per-instance caching.
  private loadKey(): KeyObject {
    if (!this.keyObject) {
      this.keyObject = loadFlairPrivateKey(this.readFile(this.keyFile), this.keyFile);
    }
    return this.keyObject;
  }

  private async signedFetch(
    method: string,
    path: string,
    body?: unknown,
    // Reads may surface a bounded 404 response as null.
    nullOnStatus?: readonly number[],
    extra?: { signal?: AbortSignal; maxResponseBytes?: number },
    strictBody = false,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      Authorization: tpsEd25519AuthHeader({
        agentId: this.agentId,
        key: this.loadKey(),
        method,
        path,
        tsMs: this.signedAt(),
        nonce: this.uuid(),
      }),
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await this.fetchImpl(`${this.url}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(extra?.signal !== undefined ? { signal: extra.signal } : {}),
    });
    const text =
      extra?.maxResponseBytes !== undefined
        ? await readBodyTextBounded(res, extra.maxResponseBytes)
        : await res.text();
    if (!res.ok) {
      if (nullOnStatus?.includes(res.status)) return null;
      // The error names the method, path and status only; the response body is
      // not copied into it.
      const error = new Error(`flair ${method} ${path} -> ${res.status}`);
      if (res.status === 401 || res.status === 403) refusals.add(error);
      throw error;
    }
    if (text.trim() === "") {
      if (strictBody) throw new Error("flair read returned an empty body");
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return text;
    }
    if (parsed === null && strictBody) throw new Error("flair read returned null");
    return parsed;
  }

  // bob#185 item 5 — a signed request under optional bounds: an abort + a
  // deadline race, and a byte-bounded response read (past
  // `maxResponseBytes` the stream is cancelled and the call fails). With no
  // bounds it is exactly `signedFetch`.
  private async signedFetchWithBounds(
    method: string,
    path: string,
    body: unknown,
    bounds: { timeoutMs?: number; maxResponseBytes?: number },
    nullOnStatus?: readonly number[],
    strictBody = false,
  ): Promise<unknown> {
    if (bounds.timeoutMs === undefined) {
      // No deadline: still honor a byte bound and the outer signal by forwarding
      // them to signedFetch.
      return this.signedFetch(
        method,
        path,
        body,
        nullOnStatus,
        {
          ...(this.signal !== undefined ? { signal: this.signal } : {}),
          ...(bounds.maxResponseBytes !== undefined
            ? { maxResponseBytes: bounds.maxResponseBytes }
            : {}),
        },
        strictBody,
      );
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("flair request timed out"));
      }, bounds.timeoutMs);
    });
    // The request aborts on EITHER the per-request deadline OR the caller's own
    // signal, so a caller torn down mid-request cancels it immediately.
    const signal =
      this.signal !== undefined
        ? AbortSignal.any([controller.signal, this.signal])
        : controller.signal;
    try {
      const pending = this.signedFetch(
        method,
        path,
        body,
        nullOnStatus,
        {
          signal,
          ...(bounds.maxResponseBytes !== undefined
            ? { maxResponseBytes: bounds.maxResponseBytes }
            : {}),
        },
        strictBody,
      );
      pending.catch(() => {}); // the race below owns the rejection
      return await Promise.race([pending, timedOut]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async search(query: string, limit = 5): Promise<FlairSearchHit[]> {
    return recorded(
      "search",
      () => this.findMemories(query, limit),
      (hits) => hits,
    );
  }

  private async findMemories(query: string, limit: number): Promise<FlairSearchHit[]> {
    const r = (await this.signedFetch("POST", "/SemanticSearch", {
      agentId: this.agentId,
      q: query,
      limit,
    })) as { results?: Array<Record<string, unknown>> } | undefined;
    const results = r?.results ?? [];
    return results.map((x) => ({
      id: String(x.id ?? ""),
      content: typeof x.content === "string" ? x.content : "",
      createdAt: typeof x.createdAt === "string" ? x.createdAt : undefined,
      score: typeof x._score === "number" ? x._score : undefined,
      agentId: x.agentId,
      visibility: x.visibility,
      source: x.source,
    }));
  }

  async write(
    content: string,
    opts: FlairWriteOptions = {},
  ): Promise<{ id: string; createdAt: string }> {
    const { id, createdAt } = await recorded(
      "write",
      () => this.putMemory(content, opts),
      (row) => [row],
    );
    return { id, createdAt };
  }

  private async putMemory(content: string, opts: FlairWriteOptions) {
    // A record id is UNIQUE PER WRITE, across PROCESSES too: an explicit `id`,
    // else agent + a random UUID. NEVER a per-process counter and NEVER the
    // wall clock — two processes with the same agentId both started a counter at
    // 0, so their first records deterministically collided and overwrote each
    // other (bob#180 round 4).
    const id = opts.id ?? `${this.agentId}-${this.uuid()}`;
    const createdAt = new Date(this.now()).toISOString();
    const body: Record<string, unknown> & { id: string; createdAt: string } = {
      id,
      agentId: opts.authorId ?? this.agentId,
      content,
      durability: opts.durability ?? "standard",
      createdAt,
    };
    if (opts.supersedes) body.supersedes = opts.supersedes;
    // Optional provenance (reachy S3): visibility / author label / metadata.
    // The signature is still over the agent's own key — authorId is a label.
    if (opts.visibility) body.visibility = opts.visibility;
    if (opts.metadata) {
      body.metadata =
        typeof opts.metadata === "string" ? opts.metadata : JSON.stringify(opts.metadata);
    }
    if (opts.tags && opts.tags.length > 0) body.tags = opts.tags;
    if (opts.subject) body.subject = opts.subject;
    if (opts.source) body.source = opts.source;
    await this.signedFetchWithBounds("PUT", `/Memory/${encodeURIComponent(id)}`, body, opts);
    return body;
  }

  async get(id: string, opts: FlairReadOptions = {}): Promise<FlairMemory | null> {
    return recorded(
      "get",
      () => this.oneMemory(id, opts),
      (row) => row && [row],
    );
  }

  private async oneMemory(id: string, opts: FlairReadOptions): Promise<FlairMemory | null> {
    // A 404 within the response bound is absent history.
    const r = (await this.signedFetchWithBounds(
      "GET",
      `/Memory/${encodeURIComponent(id)}`,
      undefined,
      opts,
      [404],
      true,
    )) as FlairMemory | null | undefined;
    if (r === undefined || (r !== null && (typeof r !== "object" || Array.isArray(r))))
      throw new Error("flair read returned an invalid body");
    return r;
  }

  // bob#318 — request this agent's Memory rows matching `subject`, with
  // sort(-createdAt,-id) and the requested page window. Harper REST query:
  // `attr=value` is a strict-equality condition; `limit(start,end)` returns
  // rows [start, end). The signature covers the path and the query string.
  async listOwnBySubject(subject: string, opts: FlairListOptions): Promise<FlairMemory[]> {
    return recorded(
      "list",
      () => this.ownBySubject(subject, opts),
      (rows) => rows,
    );
  }

  private async ownBySubject(subject: string, opts: FlairListOptions): Promise<FlairMemory[]> {
    const offset = opts.offset === undefined ? 0 : opts.offset;
    if (!Number.isSafeInteger(opts.limit) || opts.limit < 1)
      throw new Error("flair list limit must be a positive integer");
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new Error("flair list offset must be a non-negative integer");
    const page = pageWindow(offset, opts.limit);
    const path =
      `/Memory/?agentId=${encodeURIComponent(this.agentId)}` +
      `&subject=${encodeURIComponent(subject)}&sort(-createdAt,-id)&${page}`;
    const r = await this.signedFetchWithBounds("GET", path, undefined, opts, undefined, true);
    return listRows(r, opts.limit);
  }

  // bob#534 — request this agent's Memory rows with sort(-createdAt,-id).
  // `opts.since` sets a string lower bound on stored `createdAt`.
  async listOwn(opts: FlairOwnListOptions): Promise<FlairMemory[]> {
    return (await this.listOwnPage(opts)).rows;
  }

  // One page of this agent's own rows plus its continuation signal. The server
  // answers the caller-scoped query, so every served row must be the caller's
  // own; a row with a missing or nonmatching agentId means the server answered
  // wrongly, and the page is refused.
  async listOwnPage(opts: FlairOwnListOptions): Promise<FlairListPage> {
    return recorded(
      "list",
      () => this.ownPage(opts),
      (page) => page.rows,
    );
  }

  private async ownPage(opts: FlairOwnListOptions): Promise<FlairListPage> {
    const limit = opts.limit;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error("flair list limit must be a positive integer");
    const offset = opts.offset === undefined ? 0 : opts.offset;
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new Error("flair list offset must be a non-negative integer");
    const fetched = await this.listMatching(this.agentId, {
      since: opts.since,
      offset,
      timeoutMs: opts.timeoutMs,
      maxResponseBytes: opts.maxResponseBytes,
      limit: limit + 1,
    });
    const foreign = fetched.filter((row) => row.agentId !== this.agentId).length;
    if (foreign > 0)
      throw new Error(
        `flair returned ${foreign} row(s) with a missing or nonmatching agentId for an own listing`,
      );
    return { rows: fetched.slice(0, limit), more: fetched.length > limit };
  }

  // bob#534 — request the Memory rows of `source` with the same lower bound and
  // sort as listOwn. The caller's own id uses the own page above; another
  // agent's id counts server rows: the client asks for one row past the page,
  // keeps only rows on the page whose agentId is `source`, and reports the
  // page's drop count and whether the server returned a row past the page.
  // Private rows are dropped for another id.
  async listBySource(source: string, opts: FlairOwnListOptions): Promise<FlairSourceList> {
    if (source === this.agentId && AGENT_ID.test(source)) return this.listOwnPage(opts);
    const use = memoryUse();
    const list = await recorded(
      "list",
      () => this.sourcePage(source, opts),
      (page) => page.rows,
    );
    if (list.dropped > 0) heldBack(use, list.dropped);
    return list;
  }

  private async sourcePage(source: string, opts: FlairOwnListOptions) {
    if (typeof source !== "string" || !AGENT_ID.test(source))
      throw new Error(`flair_list: source is not a valid agent id (must match ${AGENT_ID})`);
    const limit = opts.limit;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error("flair list limit must be a positive integer");
    const fetched = await this.listMatching(source, {
      since: opts.since,
      offset: opts.offset,
      timeoutMs: opts.timeoutMs,
      maxResponseBytes: opts.maxResponseBytes,
      limit: limit + 1,
    });
    const page = fetched.slice(0, limit);
    const rows = page.filter((row) => row.agentId === source && row.visibility !== "private");
    return { rows, dropped: page.length - rows.length, more: fetched.length > limit };
  }

  private async listMatching(agentId: string, opts: FlairOwnListOptions): Promise<FlairMemory[]> {
    const offset = opts.offset === undefined ? 0 : opts.offset;
    if (!Number.isSafeInteger(opts.limit) || opts.limit < 1)
      throw new Error("flair list limit must be a positive integer");
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new Error("flair list offset must be a non-negative integer");
    let since: string | undefined;
    if (opts.since !== undefined) {
      if (typeof opts.since !== "string" || opts.since.length === 0)
        throw new Error("flair list since must be a non-empty ISO-8601 time");
      const parsed = new Date(opts.since);
      if (Number.isNaN(parsed.getTime()))
        throw new Error("flair list since is not a valid ISO-8601 time");
      since = parsed.toISOString();
    }
    const page = pageWindow(offset, opts.limit);
    const sinceParam = since !== undefined ? `&createdAt=ge=${encodeURIComponent(since)}` : "";
    const path =
      `/Memory/?agentId=${encodeURIComponent(agentId)}` +
      `${sinceParam}&sort(-createdAt,-id)&${page}`;
    const r = await this.signedFetchWithBounds("GET", path, undefined, opts, undefined, true);
    return listRows(r, opts.limit);
  }

  // bob#318 — delete one Memory row. Flair answers `true` when it deleted the
  // row and `false` when no such row exists.
  async deleteMemory(id: string, opts: FlairReadOptions = {}): Promise<boolean> {
    return recorded(
      "delete",
      () => this.removeMemory(id, opts),
      (gone) => (gone ? [{ id }] : null),
    );
  }

  private async removeMemory(id: string, opts: FlairReadOptions): Promise<boolean> {
    const r = await this.signedFetchWithBounds(
      "DELETE",
      `/Memory/${encodeURIComponent(id)}`,
      undefined,
      opts,
      undefined,
      true,
    );
    if (typeof r !== "boolean") throw new Error("flair delete returned an invalid body");
    return r;
  }

  // ── Session bootstrap (POST /BootstrapMemories) ───────────────────────────
  //
  // Signed as this agent, like every other call. A non-2xx, a response that
  // never arrives (timeout), one over the size bound, or a body whose `context`
  // is missing or not a string is an ERROR (a typed FlairBootstrapError). A
  // `context` that is present but BLANK is a successful empty response; the
  // caller decides what to do with it (it appends nothing).
  async bootstrap(opts: FlairBootstrapOptions = {}): Promise<FlairBootstrap> {
    return recorded(
      "start",
      () => this.startContext(opts),
      () => undefined,
    );
  }

  private async startContext(opts: FlairBootstrapOptions): Promise<FlairBootstrap> {
    const body: Record<string, unknown> = { agentId: this.agentId };
    if (opts.maxTokens !== undefined) body.maxTokens = opts.maxTokens;
    if (opts.channel !== undefined) body.channel = opts.channel;
    if (opts.surface !== undefined) body.surface = opts.surface;
    if (opts.includeSoul !== undefined) body.includeSoul = opts.includeSoul;
    const timeoutMs = opts.timeoutMs ?? this.bootstrapTimeoutMs;
    const maxResponseBytes = opts.maxResponseBytes ?? this.bootstrapMaxResponseBytes;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Race-enforced as well as aborted: a fetch seam that ignores `signal`
    // (tests) still cannot hold the caller, and the real fetch is released by
    // the abort.
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new FlairBootstrapError("timeout"));
      }, timeoutMs);
    });
    let r: unknown;
    try {
      const pending = this.signedFetch("POST", "/BootstrapMemories", body, undefined, {
        signal: controller.signal,
        maxResponseBytes,
      });
      pending.catch(() => {}); // the race below owns the rejection
      r = await Promise.race([pending, timedOut]);
    } catch (err) {
      if (err instanceof FlairBootstrapError) throw err; // timeout
      // For an HTTP status error, signedFetch's message carries the status; the
      // status is parsed out and the message is not re-thrown.
      const message = err instanceof Error ? err.message : "";
      if (message.startsWith(RESPONSE_TOO_LARGE_MARKER)) {
        throw new FlairBootstrapError("too_large");
      }
      const m = /^flair POST \/BootstrapMemories -> (\d{3})/.exec(message);
      const error = m
        ? new FlairBootstrapError("http_error", Number(m[1]))
        : new FlairBootstrapError("unreachable");
      if (refusals.has(err as object)) refusals.add(error);
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (
      r === null ||
      typeof r !== "object" ||
      Array.isArray(r) ||
      typeof (r as { context?: unknown }).context !== "string"
    ) {
      throw new FlairBootstrapError("invalid_response");
    }
    const rec = r as { context: string; tokenEstimate?: unknown };
    return {
      context: rec.context,
      ...(typeof rec.tokenEstimate === "number" ? { tokenEstimate: rec.tokenEstimate } : {}),
    };
  }

  // ── Presence heartbeats (POST /Presence) ──────────────────────────────────
  //
  // A presence beat is a liveness + activity report for the roster. The body
  // carries ONLY { activity?, currentTask? }:
  //   * a beat with NEITHER field is a liveness-only beat — the server preserves
  //     the prior activity stamp (natural presence), so the beacon can't erase a
  //     busy stamp.
  //   * the fields are runtime-authored (a busy label, or "idle") — never a
  //     prompt, model output, or tool output. See the presence capability for the
  //     content-decision rationale.
  //
  // Verified against Flair's Presence.post: it reads exactly these two fields,
  // merges them into buildPresenceRecord, enforces the activity enum server-side,
  // caps currentTask at 200 chars, and only lets an agent write its OWN record
  // (403 cross-agent).
  async presenceBeat(opts: {
    activity?: PresenceActivity;
    currentTask?: string | null;
  }): Promise<void> {
    const body: Record<string, unknown> = {};
    if (opts.activity !== undefined) body.activity = opts.activity;
    // Send currentTask whenever the caller passes it — INCLUDING an explicit
    // `null`, which the idle beat uses to CLEAR the running task on the server.
    // Omit it ONLY when the caller did not pass it at all (the liveness-only
    // beacon), so an empty body (no currentTask key) is the only thing that
    // lets the server preserve the prior activity stamp (natural presence).
    // The prior `!= null && !== ""` guard dropped the explicit idle `null`, so
    // settled never cleared `currentTask` and the roster stayed "busy" until the
    // next turn started.
    if (opts.currentTask !== undefined) body.currentTask = opts.currentTask;
    await this.signedFetch("POST", "/Presence", body);
  }

  // ── Soul (per-identity persona/context entries) ───────────────────────────
  //
  // Soul rows are keyed `<agentId>:<key>` and are written by PUT on that id —
  // the Soul table resource has no collection POST, so a bare `POST /Soul`
  // 405s (flair#498). Current Flair refuses this agent-signed write with
  // soul_write_requires_operator. Provisioning uses a separate shell-only
  // operator write; no runtime tool calls this method.
  //
  // Durability defaults to `permanent` server-side: a soul entry is identity,
  // not working memory, and must not age out of bootstrap.

  soulEntryId(key: string): string {
    return `${this.agentId}:${key}`;
  }

  async soulSet(key: string, value: string): Promise<{ id: string }> {
    const { id } = await recorded(
      "soul",
      () => this.putSoulEntry(key, value),
      (entry) => [entry],
    );
    return { id };
  }

  private async putSoulEntry(key: string, value: string) {
    const id = this.soulEntryId(key);
    const path = `/Soul/${encodeURIComponent(id)}`;
    const entry = {
      id,
      agentId: this.agentId,
      key,
      value,
      durability: "permanent",
      createdAt: new Date(this.now()).toISOString(),
    };
    await this.signedFetch("PUT", path, entry);
    return entry;
  }

  async soulGet(key: string): Promise<FlairSoulEntry | null> {
    return recorded(
      "soul",
      () => this.soulEntry(key),
      (entry) => entry && [entry],
    );
  }

  private async soulEntry(key: string): Promise<FlairSoulEntry | null> {
    const id = this.soulEntryId(key);
    const r = (await this.signedFetch(
      "GET",
      `/Soul/${encodeURIComponent(id)}`,
      undefined,
      [404],
    )) as FlairSoulEntry | null | undefined;
    // A verified read of a missing row can come back as null, undefined, or an
    // empty object depending on the Harper version — treat all three as "absent"
    // rather than as an entry whose value happens to be undefined.
    if (!r || typeof r.value !== "string") return null;
    return r;
  }

  // ── Agent record read (GET /Agent/<name>) ─────────────────────────────────
  //
  // Read a Flair Agent record by id. A 404 (the record is not registered yet)
  // is an ordinary answer to a read, not a failure, so it is surfaced as null
  // via signedFetch's nullOnStatus. Used to verify the signing identity exists
  // before emitting presence beats (and exercised by the client's protocol test).
  async agentGet(name: string): Promise<Record<string, unknown> | null> {
    const r = (await this.signedFetch(
      "GET",
      `/Agent/${encodeURIComponent(name)}`,
      undefined,
      [404],
    )) as Record<string, unknown> | undefined;
    return r ?? null;
  }
}
