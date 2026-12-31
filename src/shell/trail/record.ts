// record.ts — the audit trail recorder (bob#625, step A).
//
// One process writes one chained file, <trail>/<agent>/<YYYY-MM>/<boot>.jsonl, where the
// month is that of its start, and at most one list of paths beside it, <boot>.files. The
// chained file has one JSON line per step, chained by SHA-256. A step
// is counted even when its line cannot be written; a `gap` line then comes before
// the next line that can be. No line holds a message, an answer, an argument or an error's
// text: each kind has a fixed table of fields, and each field a value of its type or the
// word that stands for one that does not fit: `unlisted` for the tool of a call or a job,
// `unknown` for a parent, `another name` for the owner of a memory, else `other`. The recorder
// deletes no file and no folder.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { AGENT_NAME } from "../agent-name.js";
import { readBuildInfo } from "../build-info.js";
import { THINKING_SETTINGS } from "../session-budget.js";
import { observe } from "./observe.js";

/** `tool` and `job` are names that must be known: a tool of the session, a job of
 *  bob.yaml. `name` is any text that fits NAME_RE; anything else is `other`. */
export type TrailFieldType =
  | "number"
  | "boolean"
  | "version"
  | "enum"
  | "host"
  | "name"
  | "memid"
  | "agent"
  | "tool"
  | "job"
  | "parent";

export interface TrailFieldSpec {
  type: TrailFieldType;
  /** The closed list for an `enum`. */
  values?: readonly string[];
}

export type TrailKindSpec = Record<string, TrailFieldSpec>;

export const TRAIL_ORGS = [
  "run",
  "mail",
  "cron",
  "discord",
  "discord-dm",
  "voice",
  "talk",
  "setup",
] as const;
export const TRAIL_RESULTS = [
  "ok",
  "failed",
  "refused",
  "given-up",
  "timeout",
  "limit",
  "cut-off",
] as const;
export const TRAIL_TOOL_WHY = [
  "role",
  "bad-arguments",
  "unknown-tool",
  "repeated",
  "limit",
  "cut-off",
  "given-up",
  "other",
] as const;
export const TRAIL_GAP_WHY = ["disk-full", "no-folder", "not-allowed", "other"] as const;
/** Why a message that arrived became no turn. */
export const TRAIL_IN_NO_WHY = [
  "not-allowed",
  "busy",
  "duplicate",
  "malformed",
  "stopping",
  "no-text",
  "failed",
  "other",
] as const;
/** What a request is for, by an option that pi gives to those that it makes for itself. An
 *  extension can give it to its own. */
export const TRAIL_MODEL_USES = ["summary", "refresh"] as const;
/** How a request to a model ended; `failed` is every other end. */
export const TRAIL_MODEL_RESULTS = [
  "ok",
  "capped",
  "cut-off",
  "limit",
  "payment",
  "not-included",
  "down",
  "failed",
] as const;
export const TRAIL_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "CONNECT",
  "other",
] as const;
export const TRAIL_NET_ERRORS = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  "EPROTO",
  "EACCES",
  "ENOENT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_ABORTED",
  "ABORT_ERR",
  "other",
] as const;
/** What a call to Flair did with memories; `start` is the context at a session's start. */
export const TRAIL_MEM_OPS = ["search", "get", "list", "write", "delete", "start", "soul"] as const;
/** How it ended for its caller; `refused` is an answer 401 or 403 that the client could read. */
export const TRAIL_MEM_RESULTS = ["ok", "not-found", "refused", "failed"] as const;
export const TRAIL_MEM_VIS = ["private", "shared", "unknown"] as const;
/** The reads bob makes at Google, by kind. A word stays here when the broker drops it:
 *  `bob audit` calls a line with a word that is not listed damaged. The one exception is
 *  `other`, which the recorder writes for a value that does not fit. */
export const TRAIL_READ_OPS = [
  "messages.list",
  "threads.list",
  "messages.get",
  "threads.get",
  "events.list",
  "events.get",
  "users.getProfile",
  "calendarList.get",
  "users.labels.list",
  "unknown",
] as const;
/** How a read at Google ended: `ok`, a refusal of the broker, or a code of the setup's probes. */
export const TRAIL_READ_CODES = [
  "ok",
  "WRITE_ENDPOINT",
  "UNKNOWN_OPERATION",
  "INVALID_PARAMETER",
  "RESERVED_LABEL",
  "INBOX_REQUIRED",
  "QUERY_REFUSED",
  "NO_GRANT",
  "ORIGIN_NOT_ADMITTED",
  "NO_LIVE_ADMISSION",
  "POLICY_INVALID",
  "GRANT_STALE",
  "GRANT_REVOKED",
  "OPERATION_NOT_GRANTED",
  "PROBE_NOT_ADMITTED",
  "SERVICE_MISSING",
  "UNKNOWN_HANDLE",
  "UNKNOWN_LABEL",
  "UNKNOWN_CALENDAR",
  "CALENDAR_REFUSED",
  "HOSTILE_CURSOR",
  "BUDGET_EXHAUSTED",
  "DAILY_LIMIT",
  "RECEIPT_UNAVAILABLE",
  "RECONCILIATION_PENDING",
  "INVALID_REQUEST",
  "SERVICE_UNAVAILABLE",
  "REDIRECT_REFUSED",
  "RESPONSE_TOO_LARGE",
  "MALFORMED_RESPONSE",
  "UPSTREAM_FAILED",
  "DECODE_REFUSED",
  "PROBE_NOT_ALLOWED",
  "PROFILE_FIRST",
  "SETUP_BUDGET",
  "LABEL_NOT_FOUND",
  "LABEL_NOT_USER",
] as const;
export const TRAIL_PROGS = [
  "bash",
  "bun",
  "curl",
  "gh",
  "git",
  "launchctl",
  "node",
  "npm",
  "ps",
  "python3",
  "security",
  "sh",
  "systemctl",
  "tps",
  "zsh",
  "other",
] as const;

const enumField = (values: readonly string[]): TrailFieldSpec => ({ type: "enum", values });

/** The fields each kind may carry. Anything not here is dropped. */
export const TRAIL_KINDS: Record<string, TrailKindSpec> = {
  start: {
    ver: { type: "version" },
    pid: { type: "number" },
    parent: { type: "parent" },
  },
  stop: { rc: { type: "number" } },
  turn: {
    org: enumField(TRAIL_ORGS),
    owner: { type: "boolean" },
    job: { type: "job" },
    conv: { type: "number" },
  },
  "turn.end": {
    org: enumField(TRAIL_ORGS),
    owner: { type: "boolean" },
    job: { type: "job" },
    conv: { type: "number" },
    res: enumField(TRAIL_RESULTS),
    ms: { type: "number" },
  },
  tool: { name: { type: "tool" }, bytes: { type: "number" }, file: { type: "number" } },
  "tool.end": {
    name: { type: "tool" },
    bytes: { type: "number" },
    got: { type: "number" },
    rows: { type: "number" },
    res: enumField(TRAIL_RESULTS),
    ms: { type: "number" },
  },
  "tool.no": { name: { type: "tool" }, why: enumField(TRAIL_TOOL_WHY) },
  model: {
    prov: { type: "name" },
    model: { type: "name" },
    use: enumField(TRAIL_MODEL_USES),
  },
  "model.end": {
    prov: { type: "name" },
    model: { type: "name" },
    use: enumField(TRAIL_MODEL_USES),
    in: { type: "number" },
    out: { type: "number" },
    cached: { type: "number" },
    think: { type: "number" },
    ms: { type: "number" },
    res: enumField(TRAIL_MODEL_RESULTS),
  },
  conn: {
    host: { type: "host" },
    port: { type: "number" },
    unix: { type: "boolean" },
    err: enumField(TRAIL_NET_ERRORS),
  },
  "conn.end": {
    in: { type: "number" },
    out: { type: "number" },
    ms: { type: "number" },
    err: enumField(TRAIL_NET_ERRORS),
  },
  req: {
    m: enumField(TRAIL_METHODS),
    host: { type: "host" },
    port: { type: "number" },
    unix: { type: "boolean" },
    st: { type: "number" },
    err: enumField(TRAIL_NET_ERRORS),
    ms: { type: "number" },
  },
  proc: {
    prog: enumField(TRAIL_PROGS),
    cpid: { type: "number" },
  },
  "proc.end": {
    prog: enumField(TRAIL_PROGS),
    rc: { type: "number" },
    res: enumField(TRAIL_RESULTS),
    ms: { type: "number" },
  },
  gap: {
    from: { type: "number" },
    to: { type: "number" },
    why: enumField(TRAIL_GAP_WHY),
  },
  "in.no": {
    org: enumField(TRAIL_ORGS),
    conv: { type: "number" },
    job: { type: "job" },
    why: enumField(TRAIL_IN_NO_WHY),
  },
  mem: {
    op: enumField(TRAIL_MEM_OPS),
    res: enumField(TRAIL_MEM_RESULTS),
    rows: { type: "number" },
    ms: { type: "number" },
  },
  "mem.row": {
    id: { type: "memid" },
    of: { type: "agent" },
    vis: enumField(TRAIL_MEM_VIS),
  },
  "mem.held": { rows: { type: "number" } },
  set: {
    role: { type: "name" },
    prov: { type: "name" },
    model: { type: "name" },
    think: enumField(THINKING_SETTINGS),
    caps: { type: "number" },
    tools: { type: "number" },
  },
  "set.cap": { name: { type: "name" } },
  "set.tool": { name: { type: "name" } },
  read: { op: enumField(TRAIL_READ_OPS) },
  "read.end": {
    op: enumField(TRAIL_READ_OPS),
    res: enumField(TRAIL_READ_CODES),
    items: { type: "number" },
    filtered: { type: "number" },
    requests: { type: "number" },
  },
  "read.no": { op: enumField(TRAIL_READ_OPS), why: enumField(TRAIL_READ_CODES) },
};

const NAME_RE = /^[A-Za-z0-9._:/-]{1,64}$/;
const HOST_RE = /^[A-Za-z0-9.:-]{1,253}$/;
const AGENT_RE = /^[a-z0-9-]{1,64}$/;
/** The form of the ids that a line keeps, which bob's own have by default: a name of `a-z`, `0-9`
 *  and `-` with at most 64 characters, a hyphen and a UUID in small letters. */
const MEMID_RE = /^[a-z0-9-]{1,64}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const VERSION_RE = /^[0-9]{1,9}(?:\.[0-9]{1,9}){0,3}$/;
const BOOT_RE = /^[0-9a-f]{16}$/;
/** The names of tools and of jobs that a line may hold; any other one, and one without the
 *  form of a name, is written as `unlisted`. */
export type TrailNames = Record<"tool" | "job", ReadonlySet<string>>;

function hasType(spec: TrailFieldSpec, value: unknown): boolean {
  if (spec.type === "number") return Number.isFinite(value);
  if (spec.type === "boolean") return typeof value === "boolean";
  if (typeof value !== "string") return false;
  if (spec.type === "enum") return spec.values?.includes(value) === true;
  const forms: Record<string, RegExp> = {
    version: VERSION_RE,
    parent: BOOT_RE,
    host: HOST_RE,
    memid: MEMID_RE,
    agent: AGENT_RE,
  };
  return (forms[spec.type] ?? NAME_RE).test(value);
}

/** The word in a line for a value that does not fit. */
function wordFor({ type }: TrailFieldSpec): string {
  if (type === "tool" || type === "job") return "unlisted";
  // With a space, which no agent's name has: an agent can be named `other`.
  if (type === "agent") return "another name";
  return type === "parent" ? "unknown" : "other";
}

function cleanField(spec: TrailFieldSpec, value: unknown, names: TrailNames): unknown {
  const { type } = spec;
  const listed = type === "tool" || type === "job" ? names[type] : undefined;
  const fits = hasType(spec, value) && listed?.has(value as string) !== false;
  return fits ? value : wordFor(spec);
}

/** Whether a line of this kind can hold this field with this value. */
export function canHold(kind: string, key: string, value: unknown): boolean {
  const table = Object.hasOwn(TRAIL_KINDS, kind) ? TRAIL_KINDS[kind] : {};
  return Object.hasOwn(table, key) && (hasType(table[key], value) || value === wordFor(table[key]));
}

/** Only the fields of the kind's table, each with a value of its type or the word for one
 *  that does not fit. */
export function cleanFields(
  kind: string,
  fields: Record<string, unknown>,
  names: TrailNames,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(TRAIL_KINDS[kind] ?? {})) {
    if (fields[key] !== undefined) out[key] = cleanField(spec, fields[key], names);
  }
  return out;
}

/** A 16-hex-character process id for one bob process. */
export function newBoot(): string {
  return randomBytes(8).toString("hex");
}

export interface RecorderOptions {
  agent: string;
  /** Home whose .bob/trail receives the files. Defaults to `trailBase()`. */
  home?: string;
  boot?: string;
  now?: () => Date;
  /** Monotonic milliseconds. Defaults to performance.now(). */
  mono?: () => number;
  /** Writes one line and returns how many bytes it wrote (tests put a failing one here). */
  write?: (fd: number, data: Buffer) => number;
  /** The jobs this agent's bob.yaml declares; a job not here is `unlisted`. */
  jobs?: readonly string[];
}

interface RefNumbers {
  turn?: number | undefined;
  step?: number | undefined;
}

/** The turn that some work belongs to. It has a number once its `turn` line is written. */
export interface TrailTurn {
  n?: number | undefined;
  /** The turn has ended, and `openTurn` does not return it any more. */
  over?: true;
}

/** What a session is made of: the fields of its `set` line, and its capabilities and tools. */
export interface TrailSettings {
  role?: string | undefined;
  prov: string;
  model: string;
  think?: string | undefined;
  caps: readonly string[];
  tools: readonly string[];
}

function monthKey(now: Date): string {
  const y = now.getUTCFullYear().toString().padStart(4, "0");
  const m = (now.getUTCMonth() + 1).toString().padStart(2, "0");
  return `${y}-${m}`;
}

/** The folder with one folder for each agent: in BOB_STATE_DIR when that is an absolute path. */
export function trailBase(home?: string): string {
  const state = process.env.BOB_STATE_DIR;
  if (home === undefined && state !== undefined && isAbsolute(state)) return join(state, "trail");
  return join(home ?? homedir(), ".bob", "trail");
}

function classifyWriteError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOSPC") return "disk-full";
  if (code === "ENOENT" || code === "ENOTDIR") return "no-folder";
  if (code === "EACCES" || code === "EPERM") return "not-allowed";
  return "other";
}

/** The limits of the list of paths: rows, and UTF-16 units in one path. */
export const MAX_PATHS = 10_000;
export const MAX_PATH_LENGTH = 4096;

/**
 * One process's recorder. After construction it never throws into its caller: a
 * step that cannot be written is counted, and named by a `gap` line when a later one can be.
 */
export class TrailRecorder {
  readonly agent: string;
  readonly boot: string;
  readonly path: string;
  private readonly filesPath: string;
  private readonly folders: readonly string[];
  private readonly now: () => Date;
  private readonly mono: () => number;
  private readonly sink: (fd: number, data: Buffer) => number;
  private readonly startedAt: number;
  private readonly turnContext = new AsyncLocalStorage<TrailTurn>();
  private readonly names: TrailNames;
  private readonly files = new Map<string, number>();
  /** The open list of paths, and whether it gets no more rows. */
  private list?: number;
  private listOver = false;
  /** The open turn of a terminal session; extension.ts sets it, no admission does. */
  sessionTurn?: TrailTurn;
  private n = 0;
  private prev = "";
  /** The first step without a line, and why; the next `gap` line names it. */
  private owed: { from: number; why: string } | undefined;
  private stopped = false;
  private made = false;
  /** The settings of the session before, when all their lines were written. */
  private lastSettings: string | undefined;
  private stopping = false;

  constructor(opts: RecorderOptions) {
    if (!AGENT_NAME.test(opts.agent)) {
      throw new Error(`trail: "${opts.agent}" is not a valid agent name`);
    }
    this.agent = opts.agent;
    this.boot = opts.boot ?? newBoot();
    this.now = opts.now ?? (() => new Date());
    this.mono = opts.mono ?? (() => performance.now());
    this.sink = opts.write ?? ((fd, data) => writeSync(fd, data));
    this.names = { tool: new Set(), job: new Set(opts.jobs) };
    this.startedAt = this.mono();
    const base = trailBase(opts.home);
    const month = join(base, opts.agent, monthKey(this.now()));
    this.folders = [base, join(base, opts.agent), month];
    this.path = join(month, `${this.boot}.jsonl`);
    this.filesPath = join(month, `${this.boot}.files`);
  }

  /** The names of the tools registered in this session, as pi declares them. */
  setRegisteredTools(names: readonly string[]): void {
    this.names.tool = new Set(names);
  }

  /** Write what this session is made of, a line for each name, unless the session before it in
   *  this process had the same settings and all their lines were written. */
  recordSettings({ caps, tools, ...set }: TrailSettings): void {
    const rows = (kind: string, names: readonly string[]) =>
      names
        .map((name) => String(cleanFields(kind, { name }, this.names).name))
        .sort()
        .map((name) => ({ kind, name }));
    const capRows = rows("set.cap", caps);
    const toolRows = rows("set.tool", tools);
    const lists = [...capRows, ...toolRows];
    const counts = { caps: capRows.length, tools: toolRows.length };
    const settings = JSON.stringify([cleanFields("set", { ...set, ...counts }, this.names), lists]);
    if (settings === this.lastSettings) return;
    this.lastSettings = undefined;
    const step = this.record("set", { ...set, ...counts });
    if (step === undefined) return;
    const written = lists.map(({ kind, name }) => this.record(kind, { name }, { step }));
    if (!written.includes(undefined)) this.lastSettings = settings;
  }

  /** Milliseconds since the recorder was made, from the monotonic clock. */
  ms(): number {
    return Math.max(0, Math.round(this.mono() - this.startedAt));
  }

  /** Run work whose lines name this turn. */
  runInTurn<T>(turn: TrailTurn, work: () => T): T {
    return this.turnContext.run(turn, work);
  }

  /** The end of a turn. The turn is over also when the line could not be written. */
  endTurn(turn: TrailTurn, fields: Record<string, unknown>): void {
    this.record("turn.end", fields, { turn: turn.n });
    turn.over = true;
  }

  /** The turn that is open here. Work that can outlive it keeps its number and names that in
   *  `refs`. */
  get openTurn(): TrailTurn | undefined {
    const turn = this.turnContext.getStore() ?? this.sessionTurn;
    return turn?.over ? undefined : turn;
  }

  start(fields: Record<string, unknown>): number | undefined {
    return this.record("start", fields);
  }

  /** The last line. Whatever is recorded after it is dropped. A trail that was removed
   *  meanwhile is not made again for it; one that could not be made until now is. */
  stop(rc: number): number | undefined {
    this.stopping = true;
    const n = this.record("stop", { rc });
    this.stopped = true;
    const { list } = this;
    // Forgotten before it is closed: its number can soon stand for another file.
    this.list = undefined;
    try {
      if (list !== undefined) closeSync(list);
    } catch {}
    return n;
  }

  /** Record one step. Returns its number, or undefined when it has no line. */
  record(
    kind: string,
    fields: Record<string, unknown> = {},
    refs: RefNumbers = {},
  ): number | undefined {
    if (this.stopped) return undefined;
    if (this.owed !== undefined) {
      const gap = { from: this.owed.from, to: this.n, why: this.owed.why };
      this.n += 1;
      // While this fails, the number counts for the step that has no line.
      if (this.append(this.n, "gap", gap, {}) !== undefined) return undefined;
      this.owed = undefined;
    }
    this.n += 1;
    const why = this.append(this.n, kind, fields, {
      step: refs.step,
      turn: "turn" in refs ? refs.turn : this.openTurn?.n,
    });
    if (why === undefined) return this.n;
    this.owed = { from: this.n, why };
    return undefined;
  }

  /** The number of a path in this process, from 1. A new path first gets its row in
   *  `<boot>.files`; without that row it has no number. */
  fileNumber(path: string): number | undefined {
    if (this.stopped || path.length > MAX_PATH_LENGTH) return undefined;
    const known = this.files.get(path);
    if (known !== undefined) return known;
    if (this.listOver || this.files.size >= MAX_PATHS) return undefined;
    const n = this.files.size + 1;
    if (!this.addRow(JSON.stringify([n, path]))) return undefined;
    this.files.set(path, n);
    return n;
  }

  /** Append one row to the list of paths. This process makes that file itself and keeps it open,
   *  so nothing is written to a file or a link that stands in its place. */
  private addRow(row: string): boolean {
    try {
      if (this.list === undefined) {
        this.checkFolders();
        const { O_APPEND, O_CREAT, O_EXCL, O_WRONLY } = fsConstants;
        this.list = openSync(this.filesPath, O_APPEND | O_CREAT | O_EXCL | O_WRONLY, 0o600);
      }
      const data = Buffer.from(`${row}\n`, "utf8");
      const { size } = fstatSync(this.list);
      try {
        if (this.sink(this.list, data) === data.length) return true;
      } catch {}
      // The next row needs a line of its own: when the part cannot be taken back, there is none.
      this.listOver = true;
      ftruncateSync(this.list, size);
      this.listOver = false;
    } catch {}
    return false;
  }

  /** Whether a folder or file that is not there is made. */
  private get create(): boolean {
    return !this.stopping || !this.made;
  }

  /** Go through the folders from the trail down, and refuse one that is a link. */
  private checkFolders(): void {
    for (const folder of this.folders) {
      if (this.create) mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (!lstatSync(folder).isDirectory())
        throw Object.assign(new Error("not a folder"), { code: "ENOTDIR" });
    }
  }

  /** Append one line in one write. Returns why it is not there, or undefined. */
  private append(
    n: number,
    kind: string,
    fields: Record<string, unknown>,
    refs: RefNumbers,
  ): string | undefined {
    try {
      const { line, hash } = this.build(n, kind, fields, refs);
      const data = Buffer.from(`${line}\n`, "utf8");
      this.checkFolders();
      const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = fsConstants;
      const flags = O_APPEND | O_NOFOLLOW | O_NONBLOCK | O_WRONLY;
      const fd = openSync(this.path, this.create ? flags | O_CREAT : flags, 0o600);
      this.made = true;
      try {
        const { size } = fstatSync(fd);
        const wrote = this.sink(fd, data);
        if (wrote !== data.length) {
          // Take the part back if the disk allows it: the next line needs a row of its own.
          ftruncateSync(fd, size);
          return "disk-full";
        }
      } finally {
        closeSync(fd);
      }
      this.prev = hash;
      return undefined;
    } catch (err) {
      return classifyWriteError(err);
    }
  }

  private build(
    n: number,
    kind: string,
    fields: Record<string, unknown>,
    refs: RefNumbers,
  ): { line: string; hash: string } {
    const body = JSON.stringify({
      v: 1,
      agent: this.agent,
      boot: this.boot,
      n,
      t: this.now().toISOString(),
      mt: this.ms(),
      turn: refs.turn,
      step: refs.step,
      k: kind,
      ...cleanFields(kind, fields, this.names),
    });
    const hash = createHash("sha256").update(this.prev).update(body).digest("hex");
    return { line: `${body.slice(0, -1)},"h":"${hash}"}`, hash };
  }
}

/** The trails that `openTrail` opened: one in a process, more only in tests. */
const running: TrailRecorder[] = [];

process.once("exit", (code) => {
  for (const trail of running) trail.stop(code);
});

/**
 * Open the trail of this process: try to write `start` now, and `stop` with the exit code at
 * Node's `exit` event, unless the file was removed and is still gone. The event does not come
 * when a signal without a handler ends the process. This is the only place that writes `stop`; pi's terminal ends the process itself and returns to no
 * caller. A bob that is started with this process's environment finds this process's boot id
 * in BOB_TRAIL_PARENT.
 */
export function openTrail(opts: RecorderOptions): TrailRecorder {
  const trail = new TrailRecorder(opts);
  const { version: ver } = readBuildInfo();
  trail.start({ ver, pid: process.pid, parent: process.env.BOB_TRAIL_PARENT });
  observe(trail);
  process.env.BOB_TRAIL_PARENT = trail.boot;
  running.push(trail);
  return trail;
}
