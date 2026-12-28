// bob#625 — hears the requests this process makes and the programs it starts.
//
// Sources, chosen because the probe showed what each one can see:
//   * fetch and undici — undici's own request/client channels; body bytes are
//     not exposed, so `in`/`out` stay unset there;
//   * node:http and node:https — http.client.*; bodies are counted through the
//     request and response objects, so `in`/`out` are real byte counts;
//   * node:http2 — http2.client.stream.*; the response status is not on a
//     channel, so `st` stays unset;
//   * ws and Node's WebSocket — an HTTP request with `upgrade: websocket`; one
//     `net` line when the upgrade is accepted and `net.end` when the socket
//     closes. Node's WebSocket runs through undici, so it reaches the same
//     request path.
// A socket with no request behind it is one `net` line with `m: "other"`.
import * as dc from "node:diagnostics_channel";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

export type Refs = { turn?: number; step?: number };

export type Sink = {
  context(): Refs;
  record(kind: string, fields: Record<string, unknown>, refs: Refs): number | undefined;
};

export type Observer = {
  attach(sink?: Sink): void;
  stop(): void;
};

type Via = "direct" | "proxy" | "unix";
type Line = { kind: string; fields: Record<string, unknown>; refs: Refs };

const MAX_QUEUE = 200;
const HOST_RE = /^[A-Za-z0-9.:-]{1,253}$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT"]);
const CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_ABORTED",
  "ABORT_ERR",
]);
// Codes that mean a lookup or a connection was really started.
const CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const PROGS = new Set([
  "bash",
  "bun",
  "bunx",
  "curl",
  "gh",
  "git",
  "launchctl",
  "node",
  "npm",
  "pi",
  "ps",
  "python3",
  "security",
  "sh",
  "systemctl",
  "tps",
  "zsh",
]);

class Core {
  sink?: Sink;
  queue: Line[] = [];
  dropped = 0;
  errors = 0;

  push(kind: string, fields: Record<string, unknown>, refs: Refs): void {
    if (!this.sink) {
      if (this.queue.length < MAX_QUEUE) this.queue.push({ kind, fields, refs });
      else this.dropped += 1;
      return;
    }
    try {
      this.sink.record(kind, fields, refs);
    } catch {
      this.errors += 1;
    }
  }

  context(): Refs {
    if (!this.sink) return {};
    try {
      return this.sink.context() ?? {};
    } catch {
      this.errors += 1;
      return {};
    }
  }

  attach(sink?: Sink): void {
    if (!sink) {
      this.queue = [];
      this.dropped = 0;
      this.sink = undefined;
      return;
    }
    this.sink = sink;
    const queued = this.queue;
    this.queue = [];
    const dropped = this.dropped;
    this.dropped = 0;
    if (dropped > 0) this.push("gap-before", { count: dropped }, {});
    for (const line of queued) this.push(line.kind, line.fields, line.refs);
  }
}

function methodOf(method: string | undefined, upgrade?: unknown): string {
  if (typeof upgrade === "string" && /websocket/i.test(upgrade)) return "WS";
  const m = (method ?? "").toUpperCase();
  return METHODS.has(m) ? m : "other";
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && CODES.has(code)) return code;
  if (code === 20 || code === 23 || code === "ABORT_ERR") return "ABORT_ERR";
  return "other";
}

function hostOf(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) return "other";
  return HOST_RE.test(value) ? value : "other";
}

function portOf(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}

function progOf(file: unknown): string {
  if (typeof file !== "string") return "other";
  const base = basename(file);
  return PROGS.has(base) ? base : "other";
}

function bytesOf(body: unknown): number | undefined {
  if (typeof body === "string") return body.length > 0 ? Buffer.byteLength(body) : undefined;
  const length = (body as { byteLength?: unknown } | null)?.byteLength;
  return typeof length === "number" && length > 0 ? length : undefined;
}

function msSince(t: number): number {
  return Math.max(0, Date.now() - t);
}

function parseURL(origin: string, path: string): URL | undefined {
  try {
    return new URL(path, origin);
  } catch {
    return undefined;
  }
}

type SockLike = {
  remoteAddress?: string;
  remotePort?: number;
  bytesRead?: number;
  bytesWritten?: number;
  on(event: string, cb: (...args: never[]) => void): unknown;
  once(event: string, cb: (...args: never[]) => void): unknown;
};

type ReqLike = {
  method?: string;
  origin?: string;
  path?: string;
  host?: string;
  headers?: Record<string, unknown>;
  body?: unknown;
  socket?: SockLike;
  socketPath?: string;
  getHeaders?(): Record<string, unknown>;
  write?(chunk: unknown, encoding?: unknown): unknown;
  end?(chunk?: unknown, encoding?: unknown): unknown;
  on(event: string, cb: (...args: never[]) => void): unknown;
};

type NetState = {
  host: string;
  port?: number;
  via: Via;
  m: string;
  st?: number;
  t: number;
  refs: Refs;
  sent: boolean;
  ws: boolean;
  started: boolean;
  ended: boolean;
  in?: number;
  out?: number;
  socket?: SockLike;
  baseRead?: number;
  baseWritten?: number;
};

const nets = new WeakMap<object, NetState>();
const socks = new WeakMap<object, { t: number; refs: Refs; owned: boolean }>();
const pending: NetState[] = [];
let recentSockets: SockLike[] = [];

function socketOf(state: NetState): SockLike | undefined {
  const socket = state.socket;
  if (socket) socks.set(socket, { t: state.t, refs: state.refs, owned: true });
  return socket;
}

function viaNow(state: NetState): Via {
  if (state.via === "unix") return "unix";
  const socket = state.socket;
  if (socket?.remotePort && state.port && socket.remotePort !== state.port) {
    const host = state.host;
    const ipv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    if (ipv4) return "proxy";
  }
  return state.via;
}

function netFields(state: NetState): Record<string, unknown> {
  const fields: Record<string, unknown> = { via: viaNow(state), m: state.m };
  if (state.via !== "unix") {
    fields.host = state.sent ? hostOf(state.host) : "not-sent";
    if (state.port !== undefined) fields.port = state.port;
  }
  return fields;
}

function endNet(core: Core, state: NetState, extra: Record<string, unknown> = {}): void {
  if (state.ended) return;
  state.ended = true;
  const at = pending.indexOf(state);
  if (at >= 0) pending.splice(at, 1);
  if (state.ws && state.started) {
    const fields: Record<string, unknown> = { ...extra, ms: msSince(state.t) };
    if (fields.in === undefined) delete fields.in;
    if (fields.out === undefined) delete fields.out;
    core.push("net.end", fields, state.refs);
    return;
  }
  const fields: Record<string, unknown> = { ...netFields(state), ...extra, ms: msSince(state.t) };
  if (fields.st === undefined) delete fields.st;
  if (fields.err === undefined) delete fields.err;
  if (fields.in === undefined) delete fields.in;
  if (fields.out === undefined) delete fields.out;
  core.push("net", fields, state.refs);
}

function startWS(core: Core, state: NetState, socket: SockLike, status: number): void {
  if (state.started) return;
  state.started = true;
  state.ws = true;
  state.socket = socketOf(state) ?? socket;
  state.baseRead = socket.bytesRead ?? 0;
  state.baseWritten = socket.bytesWritten ?? 0;
  core.push("net", { ...netFields(state), st: status }, state.refs);
  const done = () => {
    const read = (socket.bytesRead ?? 0) - (state.baseRead ?? 0);
    const written = (socket.bytesWritten ?? 0) - (state.baseWritten ?? 0);
    endNet(core, state, {
      in: read > 0 ? read : undefined,
      out: written > 0 ? written : undefined,
    });
  };
  if (socket.once) socket.once("close", done);
}

type Listener = (...args: unknown[]) => void;
type ProcLike = {
  pid?: number;
  spawnfile?: string;
  once(event: string, cb: Listener): unknown;
  on(event: string, cb: Listener): unknown;
};

function hostFromHeader(value: unknown): { host: string; port?: number } {
  const text = typeof value === "string" ? value : "";
  const url = parseURL("http://placeholder", text.length > 0 ? `http://${text}` : "/");
  if (!url) return { host: "other" };
  return { host: hostOf(url.hostname), port: portOf(url.port) };
}

function onHttpStart(core: Core, msg: unknown): void {
  const req = (msg as { request?: ReqLike }).request;
  if (!req) return;
  const headers = req.getHeaders?.() ?? {};
  const upgrade = headers.upgrade ?? req.headers?.upgrade;
  const parsed = hostFromHeader(headers.host ?? req.host);
  const t = Date.now();
  const unix = typeof req.socketPath === "string" && req.socketPath.length > 0;
  const state: NetState = {
    host: parsed.host,
    port: parsed.port,
    via: unix ? "unix" : "direct",
    m: methodOf(req.method, upgrade),
    t,
    refs: core.context(),
    sent: !!req.socket,
    ws: false,
    started: false,
    ended: false,
  };
  nets.set(req, state);
  const socket = req.socket;
  if (socket) {
    state.socket = socket;
    socketOf(state);
  }
  req.on("upgrade", (...args) => {
    const res = args[0] as { statusCode?: number };
    const upSocket = args[1] as SockLike;
    state.m = "WS";
    startWS(core, state, upSocket, res.statusCode ?? 101);
  });
}

function onHttpFinish(core: Core, msg: unknown): void {
  const m = msg as { request?: ReqLike; response?: { statusCode?: number } };
  const req = m.request;
  const state = req && nets.get(req);
  if (!state || state.ws) return;
  const status = m.response?.statusCode;
  endNet(core, state, { st: status });
}

function onHttpError(core: Core, msg: unknown): void {
  const m = msg as { request?: ReqLike; error?: unknown };
  const req = m.request;
  if (!req) return;
  let state = nets.get(req);
  if (!state) {
    const headers = req.getHeaders?.() ?? {};
    const parsed = hostFromHeader(headers.host ?? req.host);
    state = {
      host: parsed.host,
      port: parsed.port,
      via: "direct",
      m: methodOf(req.method, headers.upgrade),
      t: Date.now(),
      refs: core.context(),
      sent: false,
      ws: false,
      started: false,
      ended: false,
    };
    nets.set(req, state);
    const free = recentSockets.filter((socket) => {
      const entry = socks.get(socket);
      return entry !== undefined && !entry.owned;
    });
    if (free.length === 1) {
      state.socket = free[0];
      socketOf(state);
    }
  }
  if (state.ws) return;
  const code = codeOf(m.error);
  if (CONNECT_CODES.has(code)) state.sent = true;
  endNet(core, state, { err: code });
}

function onUndiciCreate(core: Core, msg: unknown): void {
  const req = (msg as { request?: ReqLike }).request;
  if (!req?.origin || !req.path) return;
  const url = parseURL(req.origin, req.path);
  if (!url) return;
  const state: NetState = {
    host: url.hostname ? hostOf(url.hostname) : "other",
    port: portOf(url.port || (url.protocol === "https:" ? "443" : "80")),
    via: url.protocol === "unix:" ? "unix" : "direct",
    m: methodOf(req.method, req.headers?.upgrade),
    t: Date.now(),
    refs: core.context(),
    sent: false,
    ws: false,
    started: false,
    ended: false,
    out: bytesOf(req.body),
  };
  nets.set(req, state);
  pending.push(state);
}

function onUndiciSend(_core: Core, msg: unknown): void {
  const m = msg as { request?: ReqLike; socket?: SockLike };
  const req = m.request;
  const state = req && nets.get(req);
  if (!state) return;
  state.sent = true;
  if (m.socket) {
    state.socket = m.socket;
    socketOf(state);
  }
}

function onUndiciHeaders(core: Core, msg: unknown): void {
  const m = msg as { request?: ReqLike; response?: { statusCode?: number } };
  const req = m.request;
  const state = req && nets.get(req);
  if (!state) return;
  const status = m.response?.statusCode;
  if (status === 101) {
    if (state.socket) startWS(core, state, state.socket, 101);
    return;
  }
  state.st = status;
}

function onUndiciTrailers(core: Core, msg: unknown): void {
  const req = (msg as { request?: ReqLike }).request;
  const state = req && nets.get(req);
  if (!state || state.ws) return;
  endNet(core, state, { st: state.st, out: state.out });
}

function onUndiciError(core: Core, msg: unknown): void {
  const m = msg as { request?: ReqLike; error?: unknown };
  const req = m.request;
  const state = req && nets.get(req);
  if (!state) return;
  if (state.ws) {
    if (!state.started) endNet(core, state, { err: codeOf(m.error) });
    return;
  }
  const code = codeOf(m.error);
  if (CONNECT_CODES.has(code)) state.sent = true;
  endNet(core, state, { st: state.st, err: code, out: state.out });
}

function onH2Start(core: Core, msg: unknown): void {
  const m = msg as {
    stream?: object & { session?: { socket?: SockLike } };
    headers?: Record<string, unknown>;
  };
  const stream = m.stream;
  if (!stream) return;
  const headers = m.headers ?? {};
  const parsed = hostFromHeader(headers[":authority"]);
  const state: NetState = {
    host: parsed.host,
    port: parsed.port ?? portOf(headers[":authority"]?.toString().split(":").pop()),
    via: "direct",
    m: methodOf(headers[":method"] as string | undefined),
    t: Date.now(),
    refs: core.context(),
    sent: true,
    ws: false,
    started: false,
    ended: false,
  };
  if (stream.session?.socket) {
    state.socket = stream.session.socket;
    socketOf(state);
  }
  nets.set(stream, state);
}

function onH2Close(core: Core, msg: unknown): void {
  const stream = (msg as { stream?: object }).stream;
  const state = stream && nets.get(stream);
  if (!state) return;
  endNet(core, state, {});
}

function onH2Error(core: Core, msg: unknown): void {
  const m = msg as { stream?: object; error?: unknown };
  const state = m.stream && nets.get(m.stream);
  if (!state) return;
  endNet(core, state, { err: codeOf(m.error) });
}

function onSocket(core: Core, msg: unknown): void {
  const socket = (msg as { socket?: SockLike }).socket;
  if (!socket || socks.has(socket)) return;
  const entry = { t: Date.now(), refs: core.context(), owned: false };
  socks.set(socket, entry);
  recentSockets.push(socket);
  if (recentSockets.length > 50) recentSockets = recentSockets.slice(-50);
  const free = pending.filter((state) => !state.socket && !state.ended);
  if (free.length === 1) {
    free[0].socket = socket;
    socketOf(free[0]);
  }
  socket.once("close", () => {
    const latest = socks.get(socket);
    if (!latest || latest.owned) return;
    const fields: Record<string, unknown> = {
      via: "direct",
      m: "other",
      ms: msSince(latest.t),
    };
    if (socket.remoteAddress) {
      fields.host = hostOf(socket.remoteAddress);
      if (socket.remotePort) fields.port = socket.remotePort;
    }
    core.push("net", fields, latest.refs);
  });
}

let active: Core | null = null;

type SyncResult = {
  status?: number | null;
  signal?: string | null;
  pid?: number;
  error?: { code?: string; status?: number | null; signal?: string | null } | null;
};

function endSync(core: Core, prog: string, t: number, refs: Refs, result: SyncResult): void {
  const error = result.error;
  const rc = typeof result.status === "number" ? result.status : undefined;
  const signal = result.signal ?? error?.signal ?? undefined;
  const fields: Record<string, unknown> = { prog, ms: msSince(t) };
  const cpid = result.pid ?? undefined;
  if (cpid) fields.cpid = cpid;
  if (signal) fields.res = "cut-off";
  else {
    fields.res = rc === 0 ? "ok" : "failed";
    if (rc !== undefined) fields.rc = rc;
    else if (typeof error?.status === "number") fields.rc = error.status;
  }
  core.push("proc.end", fields, refs);
}

function wrapSync<A extends unknown[], R>(original: (...args: A) => R): (...args: A) => R {
  return function (this: unknown, ...args: A): R {
    const core = active;
    if (!core) return original.apply(this, args);
    const t = Date.now();
    const refs = core.context();
    const prog = progOf(args[0]);
    core.push("proc", { prog }, refs);
    try {
      const result = original.apply(this, args);
      if (result && typeof result === "object") endSync(core, prog, t, refs, result as SyncResult);
      else endSync(core, prog, t, refs, { status: 0 });
      return result;
    } catch (error) {
      endSync(core, prog, t, refs, (error ?? {}) as SyncResult);
      throw error;
    }
  };
}

function onChild(core: Core, msg: unknown): void {
  const proc = (msg as { process?: ProcLike }).process;
  if (!proc) return;
  const t = Date.now();
  const refs = core.context();
  const reported = { done: false, started: false };
  const start = () => {
    if (reported.started) return;
    reported.started = true;
    core.push("proc", { prog: progOf(proc.spawnfile), cpid: proc.pid }, refs);
  };
  const finish = (code: unknown, signal: unknown) => {
    if (reported.done) return;
    reported.done = true;
    start();
    const fields: Record<string, unknown> = { prog: progOf(proc.spawnfile), ms: msSince(t) };
    if (typeof proc.pid === "number") fields.cpid = proc.pid;
    if (typeof signal === "string" && signal.length > 0) fields.res = "cut-off";
    else {
      const rc = typeof code === "number" ? code : undefined;
      fields.res = rc === 0 ? "ok" : "failed";
      if (rc !== undefined) fields.rc = rc;
    }
    core.push("proc.end", fields, refs);
  };
  proc.once("close", finish);
  proc.once("error", start);
  proc.once("exit", finish);
  proc.once("spawn", start);
}

const CHANNELS: Array<[string, (core: Core, msg: unknown) => void]> = [
  ["undici:request:create", onUndiciCreate],
  ["undici:client:sendHeaders", onUndiciSend],
  ["undici:request:headers", onUndiciHeaders],
  ["undici:request:trailers", onUndiciTrailers],
  ["undici:request:error", onUndiciError],
  ["http.client.request.start", onHttpStart],
  ["http.client.response.finish", onHttpFinish],
  ["http.client.request.error", onHttpError],
  ["http2.client.stream.start", onH2Start],
  ["http2.client.stream.close", onH2Close],
  ["http2.client.stream.error", onH2Error],
  ["net.client.socket", onSocket],
  ["child_process", onChild],
];

let installed: Array<[string, (msg: unknown) => void]> = [];
let syncWrapped = false;

function install(): void {
  if (installed.length > 0) return;
  for (const [channel, handler] of CHANNELS) {
    const listener = (msg: unknown) => {
      const core = active;
      if (!core) return;
      try {
        handler(core, msg);
      } catch {
        core.errors += 1;
      }
    };
    dc.subscribe(channel, listener);
    installed.push([channel, listener]);
  }
}

function uninstall(): void {
  for (const [channel, listener] of installed) dc.unsubscribe(channel, listener);
  installed = [];
}

function wrapModuleSyncs(): void {
  if (syncWrapped) return;
  syncWrapped = true;
  const require = createRequire(import.meta.url);
  const cp = require("node:child_process") as Record<string, unknown>;
  for (const name of ["spawnSync", "execFileSync", "execSync"]) {
    const original = cp[name] as (...args: unknown[]) => unknown;
    if (typeof original === "function") cp[name] = wrapSync(original);
  }
  syncBuiltinESMExports();
}

export function observe(): Observer {
  const core = new Core();
  active = core;
  wrapModuleSyncs();
  install();
  let stopped = false;
  const end = () => {
    if (stopped) return;
    stopped = true;
    core.attach(undefined);
    uninstall();
    if (active === core) active = null;
  };
  return {
    attach(sink?: Sink): void {
      if (stopped) return;
      if (!sink) {
        end();
        return;
      }
      core.attach(sink);
    },
    stop(): void {
      end();
    },
  };
}
