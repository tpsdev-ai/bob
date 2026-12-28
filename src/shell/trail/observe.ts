// observe.ts — connections, HTTP requests and started programs in the trail (bob#625).
// Node announces them itself; the lines are written side by side, no request is matched to
// a connection. Each one belongs to the turn that began it. The watched program notices
// nothing: `errorMonitor` handles no error, and `upgrade` gets a listener only when the
// program has one, because Node treats such a request differently.

import { AsyncLocalStorage } from "node:async_hooks";
import childProcess, { type ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { errorMonitor } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { Socket } from "node:net";
import { basename } from "node:path";
import type { TrailRecorder } from "./record.js";
import { trailChannel } from "./tell.js";

type Coded = { code?: unknown };
type Ended = { status?: number | null; signal?: string | null };
type Undici = { method: string; origin: string };
interface Begun {
  here: ReturnType<typeof AsyncLocalStorage.snapshot>;
  start: number;
  sent?: boolean;
  st?: number;
}

let trail: TrailRecorder;
let watching = false;
/** The kinds bob's own modules tell (tell.ts); a later kind is added here by name. */
const TOLD = ["in.no"] as const;
const requests = new WeakMap<object, Begun>();
/** The port that a socket reached; Node forgets it when the socket is destroyed. */
const reached = new WeakMap<object, number | undefined>();

/** Node ends the process when a listener of a channel throws. */
function hear<T>(channel: string, listener: (message: T) => void): void {
  subscribe(channel, (message) => {
    try {
      listener(message as T);
    } catch {}
  });
}

const begin = (): Begun => ({ here: AsyncLocalStorage.snapshot(), start: trail.ms() });

/** A `DOMException` (a signal that gave up) has a number. */
const codeOf = ({ code }: Coded) => (typeof code === "number" ? "ABORT_ERR" : (code ?? "other"));

function watchSocket(socket: Socket): void {
  const { here, start } = begin();
  let place: { host?: string; port?: number; unix?: true } | undefined;
  let step: number | undefined;
  let err: unknown;
  let connected = false;
  // Without a place nothing was tried: the socket was given up first.
  const conn = (): void => {
    if (place !== undefined) step = here(() => trail.record("conn", { ...place, err }));
  };
  socket.on("lookup", (_err, _address, _family, name) => {
    place = { host: name };
  });
  socket.on("connectionAttempt", (address, port) => {
    // For a local socket the address is a path, which no line may hold.
    place = port === undefined ? { unix: true } : { host: place?.host ?? address, port };
  });
  socket.once("connect", () => {
    connected = true;
    reached.set(socket, place?.port);
    conn();
  });
  socket.on(errorMonitor, (error) => {
    err = codeOf(error);
    if (!connected) conn();
  });
  socket.once("close", () => {
    if (!connected) return;
    const fields = { in: socket.bytesRead, out: socket.bytesWritten, ms: trail.ms() - start, err };
    here(() => trail.record("conn.end", fields, { step }));
  });
}

function endRequest(request: object, fields: Record<string, unknown>): void {
  const begun = requests.get(request);
  if (begun === undefined) return;
  requests.delete(request);
  const { here, start, st } = begun;
  here(() => trail.record("req", { st, ...fields, ms: trail.ms() - start }));
}

/** An end of a node:http request. It names its host only when it reached one. */
function endHttp(request: ClientRequest, fields: Record<string, unknown>): void {
  const port = reached.get(request.socket as Socket);
  const host = port === undefined ? undefined : request.host;
  endRequest(request, { m: request.method, host, port, ...fields });
}

/** An end of a request by fetch or undici. It names its host only when it was sent. */
function endUndici(request: Undici, err?: unknown): void {
  const url = new URL(request.origin);
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  const place = { host: url.hostname.replace(/^\[|\]$/g, ""), port };
  const sent = requests.get(request)?.sent === true;
  endRequest(request, { m: request.method, ...(sent ? place : {}), err });
}

function endProgram(prog: string, start: number, { status, signal }: Ended, step?: number): void {
  const res = signal ? "cut-off" : status === 0 ? "ok" : "failed";
  trail.record(
    "proc.end",
    { prog, rc: status ?? undefined, res, ms: trail.ms() - start },
    { step },
  );
}

function watchProgram(child: ChildProcess): void {
  const { here, start } = begin();
  let step: number | undefined;
  const prog = () => basename(child.spawnfile);
  child.once("spawn", () => {
    step = here(() => trail.record("proc", { prog: prog(), cpid: child.pid }));
  });
  child.once("exit", (status, signal) => {
    here(() => endProgram(prog(), start, { status, signal }, step));
  });
  child.on(errorMonitor, () => {
    if (child.pid === undefined) here(() => endProgram(prog(), start, {}));
  });
}

/** Node announces no program that it waits for, so these three are wrapped. */
function watchWaiting(name: "spawnSync" | "execFileSync" | "execSync"): void {
  const table = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = table[name];
  table[name] = (...args) => {
    const prog = name === "execSync" ? "sh" : basename(String(args[0]));
    const start = trail.ms();
    const step = trail.record("proc", { prog });
    let ended: Ended = { status: 0 };
    try {
      const result = original(...args);
      if (name === "spawnSync") ended = result as Ended;
      return result;
    } catch (error) {
      ended = error as Ended;
      throw error;
    } finally {
      endProgram(prog, start, ended, step);
    }
  };
}

/** Write what this process connects to, requests and starts into `recorder`. */
export function observe(recorder: TrailRecorder): void {
  trail = recorder;
  if (watching) return;
  watching = true;
  hear<{ socket: Socket }>("net.client.socket", ({ socket }) => watchSocket(socket));
  hear<{ process: ChildProcess }>("child_process", ({ process }) => watchProgram(process));
  // bob's own modules publish on their channel; only a listed kind is a line, so nothing
  // told can write `stop`, `turn` or `tool`.
  trailChannel().subscribe((message) => {
    try {
      const told = message as { kind: string; fields: Record<string, unknown> };
      if ((TOLD as readonly string[]).includes(told.kind)) trail.record(told.kind, told.fields);
    } catch {}
  });

  type Http = { request: ClientRequest; response: IncomingMessage; error: Coded };
  hear<Http>("http.client.request.created", ({ request }) => requests.set(request, begin()));
  hear<Http>("http.client.request.start", ({ request }) => {
    if (request.listenerCount("upgrade") === 0) return;
    request.once("upgrade", (response) => endHttp(request, { m: "WS", st: response.statusCode }));
  });
  hear<Http>("http.client.response.finish", ({ request, response }) =>
    endHttp(request, { st: response.statusCode }),
  );
  hear<Http>("http.client.request.error", ({ request, error }) =>
    endHttp(request, { err: codeOf(error) }),
  );

  type Fetch = { request: Undici; response: { statusCode: number }; error: Coded };
  const note = (request: Undici, news: Partial<Begun>): void => {
    Object.assign(requests.get(request) ?? {}, news);
  };
  hear<Fetch>("undici:request:create", ({ request }) => requests.set(request, begin()));
  hear<Fetch>("undici:client:sendHeaders", ({ request }) => note(request, { sent: true }));
  hear<Fetch>("undici:request:headers", ({ request, response }) =>
    note(request, { st: response.statusCode }),
  );
  hear<Fetch>("undici:request:trailers", ({ request }) => endUndici(request));
  hear<Fetch>("undici:request:error", ({ request, error }) => endUndici(request, codeOf(error)));

  for (const name of ["spawnSync", "execFileSync", "execSync"] as const) watchWaiting(name);
  syncBuiltinESMExports();
}
