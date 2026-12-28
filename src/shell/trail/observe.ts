// observe.ts — record client sockets, HTTP requests and child processes (bob#625).
// Uses `errorMonitor` and attaches `upgrade` only when the caller already listens.

import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { type EventEmitter as Em, errorMonitor } from "node:events";
import type { ClientRequest } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import type { Socket } from "node:net";
import { basename } from "node:path";
import type { TrailRecorder } from "./record.js";

type Listener = (...a: unknown[]) => void;
type SyncFn = (...a: unknown[]) => unknown;
interface ReqState {
  trail: TrailRecorder;
  here: ReturnType<typeof AsyncLocalStorage.snapshot>;
  start: number;
  sent?: boolean;
  st?: number;
}

let current: TrailRecorder | undefined;
let installed = false;
const reqs = new WeakMap<object, ReqState>();

function quiet<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}
const safe =
  (fn: Listener) =>
  (...a: unknown[]) =>
    quiet(() => fn(...a));
const on = (t: unknown, e: string | symbol, f: Listener) => (t as Em).on(e, safe(f));
const once = (t: unknown, e: string | symbol, f: Listener) => (t as Em).once(e, safe(f));
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const stOf = (r: unknown) => num((r as { statusCode?: unknown } | undefined)?.statusCode);
const progOf = (f: unknown) => (typeof f === "string" && f !== "" ? basename(f) : "other");
const elapsed = (t: TrailRecorder, start: number) => Math.max(0, t.ms() - start);
const reqOf = (r: unknown) => (r !== null && typeof r === "object" ? reqs.get(r) : undefined);
const errCode = (e: unknown): string => {
  const c = (e as { code?: unknown } | undefined)?.code;
  return c === 20 || c === 23 ? "ABORT_ERR" : (str(c) ?? "other");
};

function hostPort(raw: unknown): { host?: string; port?: number } {
  const text = str(raw);
  if (text === undefined) return {};
  const m = /^\[([^\]]+)\](?::([0-9]+))?$|^([^:]+)(?::([0-9]+))?$/.exec(text);
  if (m === null) return { host: text };
  const p = Number(m[2] ?? m[4]);
  return { host: m[1] ?? m[3], port: p >= 1 && p <= 65535 ? p : undefined };
}
function finishReq(req: unknown, fields: Record<string, unknown>): void {
  const s = reqOf(req);
  if (s === undefined) return;
  reqs.delete(req as object);
  const m = str(fields.m)?.toUpperCase() ?? "other";
  s.here(() => s.trail.record("req", { st: s.st, ...fields, m, ms: elapsed(s.trail, s.start) }));
}
function onCh(name: string, fn: (msg: Record<string, unknown>) => void): void {
  subscribe(
    name,
    safe((m) => {
      if (m !== null && typeof m === "object") fn(m as Record<string, unknown>);
    }),
  );
}

function watchSocket({ socket }: Record<string, unknown>): void {
  const trail = current;
  const sock = socket as Socket | undefined;
  if (trail === undefined || sock === undefined) return;
  const here = AsyncLocalStorage.snapshot();
  const start = trail.ms();
  let lookupHost: string | undefined;
  let step: number | undefined;
  let connected = false;
  let wrote = false;
  let lastErr: string | undefined;
  const emitConn = (err?: unknown): void => {
    if (wrote) return;
    wrote = true;
    const e = err as { address?: unknown; port?: unknown } | undefined;
    const host = lookupHost ?? str(sock.remoteAddress) ?? str(e?.address);
    const port = num(sock.remotePort) ?? num(e?.port);
    const unix = err === undefined && !host && port === undefined ? true : undefined;
    step = here(() => trail.record("conn", { host, port, unix, err: lastErr }));
  };
  on(sock, "lookup", (_e, _a, _f, h) => {
    lookupHost = str(h) ?? lookupHost;
  });
  once(sock, "connect", () => {
    connected = true;
    emitConn();
  });
  on(sock, errorMonitor, (err) => {
    lastErr = errCode(err);
    emitConn(err);
  });
  once(sock, "close", () => {
    if (!connected) return;
    const ms = elapsed(trail, start);
    const fields = { in: sock.bytesRead, out: sock.bytesWritten, ms, err: lastErr };
    here(() => trail.record("conn.end", fields, { step }));
  });
}

function watchChild({ process: proc }: Record<string, unknown>): void {
  const trail = current;
  const child = proc as ChildProcess | undefined;
  if (trail === undefined || child === undefined) return;
  const here = AsyncLocalStorage.snapshot();
  const start = trail.ms();
  let step: number | undefined;
  let spawned = false;
  let ended = false;
  const end = (res: string, rc?: number): void => {
    if (ended) return;
    ended = true;
    const prog = progOf(child.spawnfile);
    here(() => trail.record("proc.end", { prog, rc, res, ms: elapsed(trail, start) }, { step }));
  };
  once(child, "spawn", () => {
    spawned = true;
    step = here(() => trail.record("proc", { prog: progOf(child.spawnfile), cpid: child.pid }));
  });
  once(child, "exit", (code, signal) => {
    const sig = str(signal) !== undefined;
    end(sig ? "cut-off" : code === 0 ? "ok" : "failed", sig ? undefined : num(code));
  });
  on(child, errorMonitor, () => {
    if (!spawned) end("failed");
  });
}

function endUndici(req: unknown, err?: string): void {
  const r = req as { method?: unknown; origin?: unknown } | undefined;
  const host = reqOf(r)?.sent ? hostPort(quiet(() => new URL(str(r?.origin) ?? "").host)) : {};
  finishReq(r, { m: r?.method, ...host, err });
}

function wrapSync(orig: SyncFn, shell: boolean, isSpawn: boolean) {
  return function (this: unknown, ...args: unknown[]): unknown {
    const trail = current;
    if (trail === undefined) return orig.apply(this, args);
    const prog = shell ? "sh" : progOf(args[0]);
    const start = quiet(() => trail.ms()) ?? 0;
    const step = quiet(() => trail.record("proc", { prog }));
    let out: { status?: unknown; signal?: unknown; error?: unknown } | undefined;
    try {
      const res = orig.apply(this, args);
      out = isSpawn ? ((res ?? {}) as typeof out) : { status: 0 };
      return res;
    } catch (err) {
      out = (err ?? {}) as typeof out;
      throw err;
    } finally {
      quiet(() => {
        const sig = str(out?.signal) !== undefined;
        const rc = !sig && !out?.error ? num(out?.status) : undefined;
        const res = sig ? "cut-off" : rc === 0 ? "ok" : "failed";
        trail.record("proc.end", { prog, rc, res, ms: elapsed(trail, start) }, { step });
      });
    }
  };
}

/** Observe network connections, HTTP requests and child processes for `trail`. */
export function observe(trail: TrailRecorder): void {
  current = trail;
  if (installed) return;
  installed = true;
  const save = ({ request }: Record<string, unknown>): void => {
    const t = current;
    if (t !== undefined && request !== null && typeof request === "object") {
      reqs.set(request, { trail: t, here: AsyncLocalStorage.snapshot(), start: t.ms() });
    }
  };
  const onReq = (ch: string, fn: (s: ReqState, m: Record<string, unknown>) => void) =>
    onCh(ch, (m) => {
      const s = reqOf(m.request);
      if (s !== undefined) fn(s, m);
    });
  onCh("net.client.socket", watchSocket);
  onCh("child_process", watchChild);
  onCh("undici:request:create", save);
  onReq("undici:client:sendHeaders", (s) => Object.assign(s, { sent: true }));
  onReq("undici:request:headers", (s, { response }) => Object.assign(s, { st: stOf(response) }));
  onCh("undici:request:trailers", ({ request }) => endUndici(request));
  onCh("undici:request:error", ({ request, error }) => endUndici(request, errCode(error)));
  onCh("http.client.request.created", save);
  onReq("http.client.request.start", (_s, { request }) => {
    const req = request as ClientRequest;
    if (req.listenerCount("upgrade") === 0) return;
    once(req, "upgrade", (res) =>
      finishReq(req, { m: "WS", ...hostPort(req.getHeader("host")), st: stOf(res) }),
    );
  });
  onCh("http.client.response.finish", ({ request, response }) => {
    const req = request as ClientRequest | undefined;
    finishReq(req, { m: req?.method, ...hostPort(req?.getHeader("host")), st: stOf(response) });
  });
  onCh("http.client.request.error", ({ request, error }) => {
    const req = request as ClientRequest | undefined;
    const host = str(req?.socket?.remoteAddress) ? hostPort(req?.getHeader("host")) : {};
    finishReq(req, { m: req?.method, ...host, err: errCode(error) });
  });
  quiet(() => {
    const cp = createRequire(import.meta.url)("node:child_process") as Record<string, SyncFn>;
    cp.spawnSync = wrapSync(cp.spawnSync, false, true);
    cp.execFileSync = wrapSync(cp.execFileSync, false, false);
    cp.execSync = wrapSync(cp.execSync, true, false);
    syncBuiltinESMExports();
  });
}
