// observe.ts — connections, HTTP requests and started programs in the trail (bob#625).
// Node announces them itself, except a program that bob waits for (watchWaiting). The lines
// are written side by side, no request is matched to a connection. Each one belongs to the
// turn that was open when it began. The watched program notices nothing: no error leaves a
// listener, `errorMonitor` handles none, and `upgrade` gets a listener only when the program
// has one, because Node treats such a request differently.

import childProcess, { type ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { errorMonitor } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { Socket } from "node:net";
import { basename } from "node:path";
import type { TrailRecorder } from "./record.js";
import { type Told, trailChannel } from "./tell.js";

type Failure = { code?: unknown; name?: unknown } | null | undefined;
type Ended = { status?: number | null; signal?: string | null };
type Undici = { method: string; origin: string };
interface Begun {
  /** The number that the open turn had then; a turn can be open before it has one. */
  turn: number | undefined;
  start: number;
  sent?: boolean;
}

let trail: TrailRecorder;
let watching = false;
/** The kinds that bob's own modules tell (tell.ts), and no other: `stop` is not one. */
const TOLD: ReadonlySet<string> = new Set(["in.no", "mem", "mem.held"]);
const requests = new WeakMap<object, Begun>();
/** The port that a socket reached; Node forgets it when the socket is destroyed. */
const reached = new WeakMap<object, number | undefined>();

/** Every listener here is one of these: an error in it would end the process or reach the
 *  program that is watched. */
const quiet =
  <A extends unknown[]>(listener: (...args: A) => void) =>
  (...args: A): void => {
    try {
      listener(...args);
    } catch {}
  };

const hear = <T>(channel: string, listener: (message: T) => void): void =>
  subscribe(channel, quiet(listener as (message: unknown) => void));

const begin = (): Begun => ({ turn: trail.openTurn?.n, start: trail.ms() });

/** A signal that gave up has a number as its code. */
const codeOf = (error: Failure): unknown =>
  error?.name === "AbortError" || error?.name === "TimeoutError"
    ? "ABORT_ERR"
    : (error?.code ?? "other");

function watchSocket(socket: Socket): void {
  const { turn, start } = begin();
  let place: { host?: string; port?: number; unix?: true } | undefined;
  let step: number | undefined;
  let err: unknown;
  let connected = false;
  // Without a place nothing was tried: the socket was given up first.
  const conn = (): void => {
    if (place !== undefined) step = trail.record("conn", { ...place, err }, { turn });
  };
  const lookup = (_err: Error, _address: string, _family: unknown, name: string): void => {
    place = { host: name };
  };
  socket.on("lookup", quiet(lookup));
  const attempt = (address: string, port?: number): void => {
    // For a local socket the address is a path, which no line may hold.
    place = port === undefined ? { unix: true } : { host: place?.host ?? address, port };
  };
  socket.on("connectionAttempt", quiet(attempt));
  const connect = (): void => {
    connected = true;
    reached.set(socket, place?.port);
    conn();
  };
  socket.once("connect", quiet(connect));
  const fail = (error: Failure): void => {
    err = codeOf(error);
    if (!connected) conn();
  };
  socket.on(errorMonitor, quiet(fail));
  const close = (): void => {
    if (!connected) return;
    const fields = { in: socket.bytesRead, out: socket.bytesWritten, ms: trail.ms() - start, err };
    trail.record("conn.end", fields, { step, turn });
  };
  socket.once("close", quiet(close));
}

function endRequest(request: object, fields: Record<string, unknown>): void {
  const begun = requests.get(request);
  if (begun === undefined) return;
  requests.delete(request);
  const { turn, start } = begun;
  trail.record("req", { ...fields, ms: trail.ms() - start }, { turn });
}

/** An answer to a node:http request, or its failure. It names its host only when it reached one. */
function endHttp(request: ClientRequest, fields: Record<string, unknown>): void {
  const port = reached.get(request.socket as Socket);
  const host = port === undefined ? undefined : request.host;
  endRequest(request, { m: request.method, host, port, ...fields });
}

/** An answer to a request by fetch or undici, or its failure. It names its host only when it was sent. */
function endUndici(request: Undici, answer: Record<string, unknown>): void {
  const place: { host?: string; port?: number } = {};
  if (requests.get(request)?.sent === true) {
    const url = new URL(request.origin);
    place.host = url.hostname.replace(/^\[|\]$/g, "");
    place.port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  }
  endRequest(request, { m: request.method, ...place, ...answer });
}

function endProgram(prog: string, begun: Begun, { status, signal }: Ended, step?: number): void {
  const res = signal ? "cut-off" : status === 0 ? "ok" : "failed";
  const fields = { prog, rc: status ?? undefined, res, ms: trail.ms() - begun.start };
  trail.record("proc.end", fields, { step, turn: begun.turn });
}

function watchProgram(child: ChildProcess): void {
  const begun = begin();
  let step: number | undefined;
  const prog = () => basename(child.spawnfile);
  const spawned = (): void => {
    step = trail.record("proc", { prog: prog(), cpid: child.pid }, { turn: begun.turn });
  };
  child.once("spawn", quiet(spawned));
  const exit = (status: number | null, signal: string | null): void =>
    endProgram(prog(), begun, { status, signal }, step);
  child.once("exit", quiet(exit));
  const fail = (): void => {
    if (child.pid === undefined) endProgram(prog(), begun, {});
  };
  child.on(errorMonitor, quiet(fail));
}

/** The program that a call of one of the three below starts: a shell when it asks for one. */
function programOf(name: string, args: unknown[]): string {
  const { shell = name === "execSync" } = Object(args.at(-1)) as { shell?: unknown };
  const file = shell ? (typeof shell === "string" ? shell : "sh") : args[0];
  return typeof file === "string" ? basename(file) : "other";
}

/** Node announces no program that it waits for, so these three are wrapped. */
function watchWaiting(name: "spawnSync" | "execFileSync" | "execSync"): void {
  const table = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = table[name];
  table[name] = (...args) => {
    const prog = programOf(name, args);
    const begun = begin();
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
      endProgram(prog, begun, ended, step);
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
  const told = ({ kind, fields, rows }: Told): void => {
    if (!TOLD.has(kind) || !fields) return;
    // The copies read every field before a line has its number, so that one which cannot be
    // read leaves no hole.
    const step = { ...fields };
    const found = (rows ?? []).map((row) => ({ ...row }));
    // An arrival is no step of a turn that happens to be open; a memory request is.
    const n = trail.record(kind, step, kind === "in.no" ? { turn: undefined } : {});
    // The rows of one request follow it, each naming its line, so no number travels back.
    if (kind !== "mem" || n === undefined) return;
    for (const row of found) trail.record("mem.row", row, { step: n });
  };
  trailChannel.subscribe(quiet(told as (message: unknown) => void));

  type Http = { request: ClientRequest; response: IncomingMessage; error: Failure };
  hear<Http>("http.client.request.created", ({ request }) => requests.set(request, begin()));
  hear<Http>("http.client.request.start", ({ request }) => {
    if (request.listenerCount("upgrade") === 0) return;
    const upgraded = (response: IncomingMessage): void =>
      endHttp(request, { m: "WS", st: response.statusCode });
    request.once("upgrade", quiet(upgraded));
  });
  // In spite of its name this comes with the head of the answer, not with its end.
  hear<Http>("http.client.response.finish", ({ request, response }) =>
    endHttp(request, { st: response.statusCode }),
  );
  hear<Http>("http.client.request.error", ({ request, error }) =>
    endHttp(request, { err: codeOf(error) }),
  );

  type Fetch = { request: Undici; response: { statusCode: number }; error: Failure };
  hear<Fetch>("undici:request:create", ({ request }) => requests.set(request, begin()));
  hear<Fetch>("undici:client:sendHeaders", ({ request }) => {
    const begun = requests.get(request);
    if (begun !== undefined) begun.sent = true;
  });
  hear<Fetch>("undici:request:headers", ({ request, response }) => {
    // Below 200 it is not the answer yet.
    if (response.statusCode >= 200) endUndici(request, { st: response.statusCode });
  });
  hear<Fetch>("undici:request:error", ({ request, error }) =>
    endUndici(request, { err: codeOf(error) }),
  );

  for (const name of ["spawnSync", "execFileSync", "execSync"] as const) watchWaiting(name);
  syncBuiltinESMExports();
}
