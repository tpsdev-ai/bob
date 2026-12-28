// observe.ts — connections, HTTP requests and started programs in the trail (bob#625).
// Node and undici announce them on diagnostics channels, but no program that is started
// by one of the three calls that wait for it (watchWaiting). The lines are written side
// by side: no request is matched to the line of its connection. Each one keeps the
// number of the turn that was open when it began, if there was one. An error in here
// stays in here, and no listener is added that Node counts to decide what to do:
// `errorMonitor` handles no error, and `upgrade` gets none.

import childProcess, { type ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { errorMonitor } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { isIP, type Socket } from "node:net";
import { basename } from "node:path";
import { types } from "node:util";
import type { TrailRecorder } from "./record.js";
import { type Told, trailChannel } from "./tell.js";

type Failure = { code?: unknown; name?: unknown } | null | undefined;
type Answer = { st: number | undefined } | { err: unknown };
interface Begun {
  /** The number that the open turn had then; a turn can be open before it has one. */
  turn: number | undefined;
  start: number;
}
/** What the result or the thrown value of a call says of the program's end. */
interface Ended {
  status?: number | null;
  signal?: string | null;
}
interface Request extends Begun {
  /** The connection that undici gave it. */
  socket?: object;
}
/** One attempt of a socket to connect, and the connection that comes of it. */
interface Attempt extends Begun {
  /** True until a microtask that was queued when Node announced it. */
  atOnce: boolean;
  /** The name that was looked up for it. */
  name?: string | undefined;
  place?: { host?: string; port?: number; unix?: true };
  stage?: "failed" | "connected" | "ended";
  step?: number | undefined;
  err?: unknown;
}

let trail: TrailRecorder;
let watching = false;
/** The kinds of line that bob's own modules tell (tell.ts), and no other: `stop` is not one. */
const TOLD: ReadonlySet<string> = new Set(["in.no", "mem", "mem.held"]);
const requests = new WeakMap<object, Request>();
/** The uses of memory that have begun. */
const uses = new WeakMap<object, Begun>();
/** The last attempt of each socket. */
const attempts = new WeakMap<object, Attempt>();

function quietly<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    return undefined;
  }
}

/** Every listener here is one of these: an error in it would end the process or reach the
 *  program that is watched. */
const quiet =
  <A extends unknown[]>(listener: (...args: A) => void) =>
  (...args: A): void =>
    quietly(() => listener(...args));

const hear = <T>(channel: string, listener: (message: T) => void): void =>
  subscribe(channel, quiet(listener as (message: unknown) => void));

const begin = (): Begun => ({ turn: trail.openTurn?.n, start: trail.ms() });

/** `AbortError` and `TimeoutError` have one code here, whatever theirs is. */
const codeOf = (error: Failure): unknown =>
  quietly(() =>
    error?.name === "AbortError" || error?.name === "TimeoutError" ? "ABORT_ERR" : error?.code,
  ) ?? "other";

/** The line of an attempt that made no connection. It has none without a place, when it ended
 *  before Node had told of a lookup or had tried an address. */
function failAttempt(at: Attempt): void {
  if (at.stage !== undefined) return;
  at.stage = "failed";
  if (at.place === undefined) return;
  trail.record("conn", { ...at.place, err: at.err ?? "other" }, { turn: at.turn });
}

function endAttempt(socket: Socket, at: Attempt): void {
  if (at.stage !== "connected") {
    failAttempt(at);
    return;
  }
  at.stage = "ended";
  const { step, turn, start, err } = at;
  const fields = { in: socket.bytesRead, out: socket.bytesWritten, ms: trail.ms() - start, err };
  trail.record("conn.end", fields, { step, turn });
}

/** Node announces a socket each time it is told to connect. */
function watchSocket(socket: Socket): void {
  const before = attempts.get(socket);
  if (before !== undefined) endAttempt(socket, before);
  const attempt: Attempt = { ...begin(), atOnce: true };
  attempts.set(socket, attempt);
  queueMicrotask(() => {
    attempt.atOnce = false;
  });
  if (before !== undefined) return;
  const on = <A extends unknown[]>(
    event: string | symbol,
    listener: (at: Attempt, ...args: A) => void,
  ): void => {
    const heard = (...args: A): void => listener(attempts.get(socket) as Attempt, ...args);
    // Before the program's own listeners: one of them can end the attempt.
    socket.prependListener(event as "close", quiet(heard as () => void));
  };
  on("lookup", (at, _err: unknown, address: string, _family: unknown, name: string) => {
    // One that is heard when the socket is not connecting is of a lookup that was given up.
    if (!socket.connecting) return;
    // undici answers at once when it connects to an address, and the name can then be the one in
    // the request's `Host` header. Such a name is left out, and so is an answer that is no address.
    const given = at.atOnce && address;
    at.name = given ? undefined : name;
    at.place = { host: given ? (isIP(given) ? given : "other") : name };
  });
  on("connectionAttempt", (at, address: string, port?: number) => {
    // For a local socket the address is a path, which no line may hold.
    at.place = port === undefined ? { unix: true } : { host: at.name ?? address, port };
  });
  on("connect", (at) => {
    at.stage = "connected";
    at.step = trail.record("conn", { ...at.place }, { turn: at.turn });
  });
  // An error or a close that is heard while it connects is not this attempt's.
  on(errorMonitor, (at, error: Failure) => {
    if (socket.connecting) return;
    at.err = codeOf(error);
    failAttempt(at);
  });
  on("close", (at) => {
    if (!socket.connecting) endAttempt(socket, at);
  });
}

/** An answer to a request, or its failure, with the place that its connection reached when the
 *  socket is one that is known here. */
function endRequest(
  request: { method: string },
  socket: object | null | undefined,
  answer: Answer,
): void {
  const begun = requests.get(request);
  if (begun === undefined) return;
  requests.delete(request);
  const at = attempts.get(socket as object);
  const reached = at?.stage === "connected" || at?.stage === "ended" ? at.place : undefined;
  const fields = { m: request.method, ...reached, ...answer, ms: trail.ms() - begun.start };
  trail.record("req", fields, { turn: begun.turn });
}

function watchRequest(request: ClientRequest): void {
  requests.set(request, begin());
  const fail = (error: Failure): void =>
    endRequest(request, request.socket, { err: codeOf(error) });
  request.on(errorMonitor, quiet(fail));
  // Node's announcement of an answer leaves out those that give the connection over (101, or any
  // to CONNECT), and some requests that are given up early close without an error.
  const close = (): void => {
    const { res } = request as { res?: IncomingMessage };
    const answer = res ? { st: res.statusCode } : { err: request.aborted ? "ABORT_ERR" : "other" };
    endRequest(request, request.socket, answer);
  };
  request.once("close", quiet(close));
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
  child.once(errorMonitor, quiet(fail));
}

/** The program as one of the three below names it; `execSync` gets a command line. The options
 *  are the caller's, and nothing of them is read here. */
function programOf(name: string, file: unknown): string {
  if (name === "execSync") return "sh";
  return typeof file === "string" && !/\s/.test(file) ? basename(file) : "other";
}

/** How the program ended, from what the call has thrown. That can be a value of the caller, so
 *  only own fields without code behind them are read. A call that throws is never `ok`. */
function thrown(error: unknown): Ended {
  if (types.isProxy(error)) return {};
  const own = (key: string) => Object.getOwnPropertyDescriptor(Object(error), key)?.value;
  return { status: own("status") || null, signal: own("signal") };
}

/** Node announces no program that these three start, so they are wrapped. */
function watchWaiting(name: "spawnSync" | "execFileSync" | "execSync"): void {
  const table = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = table[name];
  const start = (file: unknown) => {
    const prog = programOf(name, file);
    const begun = begin();
    const step = trail.record("proc", { prog });
    return (ended: Ended) => endProgram(prog, begun, ended, step);
  };
  const waiting = (...args: unknown[]): unknown => {
    const end = quietly(() => start(args[0]));
    let ended: Ended = {};
    try {
      const result = original(...args);
      ended = name === "spawnSync" ? (result as Ended) : { status: 0 };
      return result;
    } catch (error) {
      ended = quietly(() => thrown(error)) ?? {};
      throw error;
    } finally {
      quietly(() => end?.(ended));
    }
  };
  const { length } = original;
  table[name] = Object.defineProperties(waiting, {
    name: { value: name },
    length: { value: length },
  });
}

/** Write what this process connects to, requests and starts from now on into `recorder`. */
export function observe(recorder: TrailRecorder): void {
  trail = recorder;
  if (watching) return;
  watching = true;
  hear<{ socket: Socket }>("net.client.socket", ({ socket }) => watchSocket(socket));
  hear<{ process: ChildProcess }>("child_process", ({ process }) => watchProgram(process));
  const told = ({ kind, fields, use, rows }: Told): void => {
    if (kind === "mem.use" && use) uses.set(use, begin());
    if (!TOLD.has(kind) || !fields) return;
    // An arrival is no step of a turn that happens to be open. A use of memory is one of the
    // turn in which it began, also when it ends after that turn.
    const begun = use && uses.get(use);
    const turn = begun?.turn;
    // The copies read their own fields before a line has its number, so that one which cannot
    // be read leaves no hole.
    const step = { ...fields, ...(kind === "mem" && begun && { ms: trail.ms() - begun.start }) };
    const found = (rows ?? []).map((row) => ({ ...row }));
    const n = trail.record(kind, step, { turn });
    // The rows of one use follow it, each naming its line, so no number travels back.
    if (kind !== "mem" || n === undefined) return;
    for (const row of found) trail.record("mem.row", row, { step: n, turn });
  };
  trailChannel.subscribe(quiet(told as (message: unknown) => void));

  type Http = { request: ClientRequest; response: IncomingMessage };
  hear<Http>("http.client.request.created", ({ request }) => watchRequest(request));
  // In spite of its name this comes with the head of the answer, not with its end.
  hear<Http>("http.client.response.finish", ({ request, response }) =>
    endRequest(request, request.socket, { st: response.statusCode }),
  );

  type Undici = { method: string };
  type Fetch = { request: Undici; response: { statusCode: number }; error: Failure };
  const endFetch = (request: Undici, answer: Answer): void =>
    endRequest(request, requests.get(request)?.socket, answer);
  hear<Fetch>("undici:request:create", ({ request }) => requests.set(request, begin()));
  hear<{ request: Undici; socket: object }>("undici:client:sendHeaders", ({ request, socket }) => {
    const begun = requests.get(request);
    if (begun !== undefined) begun.socket = socket;
  });
  hear<Fetch>("undici:request:headers", ({ request, response }) => {
    // One below 200 has no line, `101` included.
    if (response.statusCode >= 200) endFetch(request, { st: response.statusCode });
  });
  hear<Fetch>("undici:request:error", ({ request, error }) =>
    endFetch(request, { err: codeOf(error) }),
  );

  for (const name of ["spawnSync", "execFileSync", "execSync"] as const) watchWaiting(name);
  syncBuiltinESMExports();
}
