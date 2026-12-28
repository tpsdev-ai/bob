// record.ts — the audit trail recorder (bob#625, step A).
//
// One process writes one file, <trail>/<agent>/<YYYY-MM>/<boot>.jsonl, where the
// month is that of its start. One JSON line per step, chained by SHA-256. A step
// is counted even when its line cannot be written; a `gap` line then comes before
// the next line that can be. No line holds a message, an answer, a path or an argument:
// each kind has a fixed table of fields, and each field a value of its type or the word
// that stands for one that does not fit: `other`, `unlisted` for a name, `unknown` for a
// parent. The recorder deletes no file and no folder.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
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
  | "names"
  | "memid"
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
  "other",
] as const;
/** How a model call ended; `failed` is an error that no other word names. */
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
  "WS",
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
/** What a request to Flair's memory asked for. */
export const TRAIL_MEM_OPS = [
  "search",
  "get",
  "list",
  "write",
  "delete",
  "start",
  "soul",
  "other",
] as const;
/** How it ended; `refused` is 401 or 403. */
export const TRAIL_MEM_RESULTS = ["ok", "not-found", "refused", "failed"] as const;
export const TRAIL_MEM_VIS = ["private", "shared", "unknown"] as const;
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
  tool: { name: { type: "tool" }, bytes: { type: "number" } },
  "tool.end": {
    name: { type: "tool" },
    bytes: { type: "number" },
    res: enumField(TRAIL_RESULTS),
    ms: { type: "number" },
  },
  "tool.no": { name: { type: "tool" }, why: enumField(TRAIL_TOOL_WHY) },
  model: {
    prov: { type: "name" },
    model: { type: "name" },
    summary: { type: "boolean" },
  },
  "model.end": {
    prov: { type: "name" },
    model: { type: "name" },
    summary: { type: "boolean" },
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
    st: { type: "number" },
    rows: { type: "number" },
    ms: { type: "number" },
  },
  "mem.row": {
    id: { type: "memid" },
    of: { type: "name" },
    vis: enumField(TRAIL_MEM_VIS),
  },
  "mem.held": { rows: { type: "number" } },
  set: {
    role: { type: "name" },
    prov: { type: "name" },
    model: { type: "name" },
    think: enumField(THINKING_SETTINGS),
  },
  "set.caps": { names: { type: "names" } },
  "set.tools": { names: { type: "names" } },
};

const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._:/-]{0,63}$/;
/** The most names one `set.caps` or `set.tools` line may hold. */
const MAX_NAMES = 8;
const HOST_RE = /^[A-Za-z0-9.:-]{1,253}$/;
/** An id of bob's own making: an agent's name, a hyphen and a random UUID. */
const MEMID_RE = /^[a-z0-9][a-z0-9-]{0,63}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const VERSION_RE = /^[0-9]{1,9}(?:\.[0-9]{1,9}){0,3}$/;
const BOOT_RE = /^[0-9a-f]{16}$/;
/** The names that a line may hold; any other one is written as `unlisted`. */
export type TrailNames = Record<"tool" | "job", ReadonlySet<string>>;

const isName = (value: unknown): boolean => typeof value === "string" && NAME_RE.test(value);

/** A list of 1 to 8 names; `other` stands for one that does not fit. */
const isNames = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length >= 1 &&
  value.length <= MAX_NAMES &&
  value.every((item) => item === "other" || isName(item));

function hasType(spec: TrailFieldSpec, value: unknown): boolean {
  if (spec.type === "names") return isNames(value);
  if (spec.type === "number") return Number.isFinite(value);
  if (spec.type === "boolean") return typeof value === "boolean";
  if (typeof value !== "string") return false;
  if (spec.type === "enum") return spec.values?.includes(value) === true;
  const forms = { version: VERSION_RE, parent: BOOT_RE, host: HOST_RE, memid: MEMID_RE } as Record<
    string,
    RegExp
  >;
  return (forms[spec.type] ?? NAME_RE).test(value);
}

/** The word in a line for a value that does not fit. */
function wordFor({ type }: TrailFieldSpec): string {
  if (type === "tool" || type === "job") return "unlisted";
  return type === "parent" ? "unknown" : "other";
}

/** A `names` value: at most 8, each a name or `other`; an empty or unusable list
 *  becomes the one word `other`, because a line holds at least one. */
function cleanNames(value: unknown): string[] {
  const list = Array.isArray(value) ? value.slice(0, MAX_NAMES) : [];
  const out = list.map((item) => (isName(item) ? item : "other"));
  return out.length > 0 ? out : ["other"];
}

function cleanField(spec: TrailFieldSpec, value: unknown, names: TrailNames): unknown {
  const { type } = spec;
  if (type === "names") return cleanNames(value);
  const listed = type === "tool" || type === "job" ? names[type] : undefined;
  const fits = hasType(spec, value) && listed?.has(value as string) !== false;
  return fits ? value : wordFor(spec);
}

/** Whether a line of this kind can hold this field with this value. */
export function canHold(kind: string, key: string, value: unknown): boolean {
  const table = Object.hasOwn(TRAIL_KINDS, kind) ? TRAIL_KINDS[kind] : {};
  if (!Object.hasOwn(table, key)) return false;
  const spec = table[key];
  return spec.type === "names" ? isNames(value) : hasType(spec, value) || value === wordFor(spec);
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
}

/** What a session is made of: the fields of a `set` line and its two lists. */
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

/**
 * One process's recorder. After construction it never throws into its caller: a
 * step that cannot be written is counted and named by a later `gap` line.
 */
export class TrailRecorder {
  readonly agent: string;
  readonly boot: string;
  readonly path: string;
  private readonly folders: readonly string[];
  private readonly now: () => Date;
  private readonly mono: () => number;
  private readonly sink: (fd: number, data: Buffer) => number;
  private readonly startedAt: number;
  private readonly turnContext = new AsyncLocalStorage<TrailTurn>();
  private readonly names: TrailNames;
  /** The open turn of a terminal session; extension.ts sets it, no admission does. */
  sessionTurn?: TrailTurn;
  private n = 0;
  private prev = "";
  /** The first step without a line, and why; the next `gap` line names it. */
  private owed: { from: number; why: string } | undefined;
  private stopped = false;
  private made = false;
  /** The settings written last; the same ones write nothing again in this process. */
  private lastSettings: string | undefined;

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
  }

  /** The names of the tools registered in this session, as pi declares them. */
  setRegisteredTools(names: readonly string[]): void {
    this.names.tool = new Set(names);
  }

  /** How many names of up to 64 characters one `set.*` line of this trail can hold
   *  within 900 bytes; at most 8. */
  namesPerLine(): number {
    // The line is this body with the empty list replaced by its names, plus the hash
    // and the line end: fixed + 70 + (67 names - 1) bytes.
    const fixed = Buffer.byteLength(
      JSON.stringify({
        v: 1,
        agent: this.agent,
        boot: this.boot,
        n: Number.MAX_SAFE_INTEGER,
        t: "2026-12-27T09:00:00.000Z",
        mt: Number.MAX_SAFE_INTEGER,
        turn: Number.MAX_SAFE_INTEGER,
        step: Number.MAX_SAFE_INTEGER,
        k: "set.tools",
        names: [],
      }),
    );
    return Math.max(1, Math.min(MAX_NAMES, Math.floor((831 - fixed) / 67)));
  }

  /** Write what this session is made of, once for each set of settings in this process,
   *  and again when they change. Nothing here may stop a session. */
  recordSettings(settings: TrailSettings): void {
    try {
      const order = (a: string, b: string): number =>
        (isName(a) ? a : "other").localeCompare(isName(b) ? b : "other");
      const caps = [...settings.caps].sort(order);
      const tools = [...settings.tools].sort(order);
      const key = JSON.stringify([
        settings.role,
        settings.prov,
        settings.model,
        settings.think,
        caps,
        tools,
      ]);
      if (key === this.lastSettings) return;
      let whole = true;
      const step = this.record("set", {
        role: settings.role,
        prov: settings.prov,
        model: settings.model,
        think: settings.think,
      });
      if (step === undefined) whole = false;
      const per = Math.min(MAX_NAMES, this.namesPerLine());
      for (const [kind, list] of [
        ["set.caps", caps],
        ["set.tools", tools],
      ] as const) {
        for (let i = 0; i < list.length; i += per) {
          if (this.record(kind, { names: list.slice(i, i + per) }, { step }) === undefined)
            whole = false;
        }
      }
      if (whole) this.lastSettings = key;
    } catch {
      // A record of the settings never decides whether a session runs.
    }
  }

  /** Milliseconds since the recorder was made, from the monotonic clock. */
  ms(): number {
    return Math.max(0, Math.round(this.mono() - this.startedAt));
  }

  /** Run work whose lines name this turn. */
  runInTurn<T>(turn: TrailTurn, work: () => T): T {
    return this.turnContext.run(turn, work);
  }

  /** The turn that is open here. Work that can outlive it keeps this and names it in `refs`. */
  get openTurn(): TrailTurn | undefined {
    return this.turnContext.getStore() ?? this.sessionTurn;
  }

  start(fields: Record<string, unknown>): number | undefined {
    return this.record("start", fields);
  }

  /** The last line. Whatever is recorded after it is dropped. A trail that was removed
   *  meanwhile is not made again for it; one that could not be made until now is. */
  stop(rc: number): number | undefined {
    const removed = this.made && !existsSync(this.path);
    const n = removed ? undefined : this.record("stop", { rc });
    this.stopped = true;
    return n;
  }

  /** Record one step. Returns its number, or undefined when it has no line. */
  record(
    kind: string,
    fields: Record<string, unknown> = {},
    refs: RefNumbers = {},
  ): number | undefined {
    if (this.stopped) return undefined;
    if ((kind === "set.caps" || kind === "set.tools") && Array.isArray(fields.names))
      fields = { ...fields, names: fields.names.slice(0, this.namesPerLine()) };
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

  /** Make the folders from the trail down if they are missing, and refuse one that is a link. */
  private checkFolders(): void {
    for (const folder of this.folders) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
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
      const flags = O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_WRONLY;
      const fd = openSync(this.path, flags, 0o600);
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
 * Open the trail of this process: `start` now, and `stop` with the exit code when the
 * process exits. This is the only place that writes `stop`; pi's terminal ends the
 * process itself and returns to no caller. A bob that is started with this process's
 * environment finds this process's boot id in BOB_TRAIL_PARENT.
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
