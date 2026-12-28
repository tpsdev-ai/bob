// record.ts — the audit trail recorder (bob#625, step A).
//
// One process writes one file, <trail>/<agent>/<YYYY-MM>/<boot>.jsonl, where the
// month is that of its start. One JSON line per step, chained by SHA-256. A step
// is counted even when its line cannot be written; a `gap` line then comes before
// the next line that can be. Nothing here holds a message, an answer, a path or an
// argument: each kind of line has a fixed table of fields with a fixed type, and a
// value that does not fit its type becomes `other` (`unlisted` for a name,
// `unknown` for a parent). The recorder deletes no file and no folder.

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

export type TrailFieldType = "number" | "boolean" | "version" | "enum" | "name" | "parent";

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
    job: { type: "name" },
    conv: { type: "number" },
  },
  "turn.end": {
    org: enumField(TRAIL_ORGS),
    owner: { type: "boolean" },
    job: { type: "name" },
    conv: { type: "number" },
    res: enumField(TRAIL_RESULTS),
    ms: { type: "number" },
  },
  tool: { name: { type: "name" }, bytes: { type: "number" } },
  "tool.end": {
    name: { type: "name" },
    bytes: { type: "number" },
    res: enumField(TRAIL_RESULTS),
    ms: { type: "number" },
  },
  "tool.no": { name: { type: "name" }, why: enumField(TRAIL_TOOL_WHY) },
  gap: {
    from: { type: "number" },
    to: { type: "number" },
    why: enumField(TRAIL_GAP_WHY),
  },
};

const NAME_RE = /^[A-Za-z0-9._:/-]{1,64}$/;
const VERSION_RE = /^[0-9]+(?:\.[0-9]+){0,3}$/;
const BOOT_RE = /^[0-9a-f]{16}$/;
/** A line's body, before the 71 bytes its hash adds and its line end. */
const MAX_BODY_BYTES = 828;

/** A version the kind table accepts; anything else becomes `other`. */
function cleanVersion(value: unknown): string {
  return typeof value === "string" && VERSION_RE.test(value) ? value : "other";
}

/** A NAME (agent, job, provider, model); anything else becomes `unlisted`. */
export function cleanName(value: unknown): string {
  return typeof value === "string" && NAME_RE.test(value) ? value : "unlisted";
}

function cleanField(spec: TrailFieldSpec, value: unknown): unknown {
  switch (spec.type) {
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? value : "other";
    case "boolean":
      return typeof value === "boolean" ? value : "other";
    case "version":
      return cleanVersion(value);
    case "enum":
      return typeof value === "string" && spec.values?.includes(value) === true ? value : "other";
    case "name":
      return cleanName(value);
    case "parent":
      return typeof value === "string" && BOOT_RE.test(value) ? value : "unknown";
  }
}

/** Keep only the table's fields, each with a value of the table's type. Tool
 *  names come only from the tools registered in this session, and a job only
 *  from this agent's bob.yaml; anything else is `unlisted`. */
export function cleanFields(
  kind: string,
  fields: Record<string, unknown>,
  known: { tools: ReadonlySet<string>; jobs: ReadonlySet<string> } = {
    tools: new Set(),
    jobs: new Set(),
  },
): Record<string, unknown> {
  const spec = TRAIL_KINDS[kind];
  if (spec === undefined) return {};
  const out: Record<string, unknown> = {};
  for (const [key, fieldSpec] of Object.entries(spec)) {
    if (!Object.hasOwn(fields, key)) continue;
    const value = fields[key];
    if (value === undefined) continue;
    if (fieldSpec.type === "name") {
      const allowed =
        kind === "tool" || kind === "tool.end" || kind === "tool.no"
          ? known.tools
          : key === "job"
            ? known.jobs
            : undefined;
      out[key] =
        allowed === undefined
          ? cleanName(value)
          : typeof value === "string" && allowed.has(value)
            ? cleanName(value)
            : "unlisted";
      continue;
    }
    out[key] = cleanField(fieldSpec, value);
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

function monthKey(now: Date): string {
  const y = now.getUTCFullYear().toString().padStart(4, "0");
  const m = (now.getUTCMonth() + 1).toString().padStart(2, "0");
  return `${y}-${m}`;
}

/** The folder with one folder for each agent: in BOB_STATE_DIR when that is set. */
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
  private readonly tools = new Set<string>();
  private jobs: ReadonlySet<string>;
  private n = 0;
  private prev = "";
  /** The first step without a line, and why; the next `gap` line names it. */
  private owed: { from: number; why: string } | undefined;
  private stopped = false;

  constructor(opts: RecorderOptions) {
    if (!AGENT_NAME.test(opts.agent)) {
      throw new Error(`trail: "${opts.agent}" is not a valid agent name`);
    }
    this.agent = opts.agent;
    this.boot = opts.boot ?? newBoot();
    this.now = opts.now ?? (() => new Date());
    this.mono = opts.mono ?? (() => performance.now());
    this.sink = opts.write ?? ((fd, data) => writeSync(fd, data));
    this.jobs = new Set(opts.jobs ?? []);
    this.startedAt = this.mono();
    const base = trailBase(opts.home);
    const month = join(base, opts.agent, monthKey(this.now()));
    this.folders = [base, join(base, opts.agent), month];
    this.path = join(month, `${this.boot}.jsonl`);
  }

  /** The names of the tools registered in this session, as pi declares them. */
  setRegisteredTools(names: readonly string[]): void {
    this.tools.clear();
    for (const name of names) this.tools.add(name);
  }

  /** The jobs this agent's bob.yaml declares; a job not here is `unlisted`. */
  setJobs(names: readonly string[]): void {
    this.jobs = new Set(names);
  }

  /** Milliseconds since the recorder was made, from the monotonic clock. */
  ms(): number {
    return Math.max(0, Math.round(this.mono() - this.startedAt));
  }

  currentTurn(): number | undefined {
    return this.turnContext.getStore()?.n;
  }

  /** Run work whose lines name this turn. */
  runInTurn<T>(turn: TrailTurn, work: () => T): T {
    return this.turnContext.run(turn, work);
  }

  start(fields: Record<string, unknown>): number | undefined {
    return this.record("start", fields);
  }

  /** The last line. Whatever is recorded after it is dropped. */
  stop(rc: number): number | undefined {
    const n = this.record("stop", { rc });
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
    const turn = refs.turn ?? (kind === "turn" ? undefined : this.currentTurn());
    if (this.owed !== undefined) {
      const gap = { from: this.owed.from, to: this.n, why: this.owed.why };
      this.n += 1;
      // While this fails, the number counts for the step that has no line.
      if (this.append(this.n, "gap", gap, {}) !== undefined) return undefined;
      this.owed = undefined;
    }
    this.n += 1;
    const why = this.append(this.n, kind, fields, { ...refs, turn });
    if (why === undefined) return this.n;
    this.owed = { from: this.n, why };
    return undefined;
  }

  /** The folders from the trail down, made if missing; a link is not one of them. */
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
    let fd: number | undefined;
    try {
      const { line, hash } = this.build(n, kind, fields, refs);
      const data = Buffer.from(`${line}\n`, "utf8");
      this.checkFolders();
      const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = fsConstants;
      fd = openSync(this.path, O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_WRONLY, 0o600);
      const before = fstatSync(fd);
      if (!before.isFile()) return "not-allowed";
      let why: string;
      try {
        if (this.sink(fd, data) === data.length) {
          this.prev = hash;
          return undefined;
        }
        why = "disk-full";
      } catch (err) {
        why = classifyWriteError(err);
      }
      // Part of the line can be there. Take it back: the next line needs a row of its own.
      ftruncateSync(fd, before.size);
      return why;
    } catch (err) {
      return classifyWriteError(err);
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // the line is written or taken back by now
        }
      }
    }
  }

  private build(
    n: number,
    kind: string,
    fields: Record<string, unknown>,
    refs: RefNumbers,
  ): { line: string; hash: string } {
    const base: Record<string, unknown> = {
      v: 1,
      agent: this.agent,
      boot: this.boot,
      n,
      t: this.now().toISOString(),
      mt: this.ms(),
    };
    if (refs.turn !== undefined) base.turn = refs.turn;
    if (refs.step !== undefined) base.step = refs.step;
    base.k = kind;
    Object.assign(base, cleanFields(kind, fields, { tools: this.tools, jobs: this.jobs }));
    let body = JSON.stringify(base);
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
      // The table's fields are small, so this only drops an oversized optional
      // value rather than refusing the step.
      for (const key of Object.keys(base)) {
        if (["v", "agent", "boot", "n", "t", "mt", "k"].includes(key)) continue;
        delete base[key];
        body = JSON.stringify(base);
        if (Buffer.byteLength(body) <= MAX_BODY_BYTES) break;
      }
    }
    const hash = createHash("sha256").update(this.prev).update(body).digest("hex");
    return { line: `${body.slice(0, -1)},"h":"${hash}"}`, hash };
  }
}

/** The recorders of this process that have no `stop` line yet. */
const running = new Set<TrailRecorder>();

/** Exported for the tests; the process calls it once, with its exit code. */
export function stopTrails(code: number): void {
  for (const trail of running) {
    // A trail that was removed meanwhile is not made again for its last line.
    if (existsSync(trail.path)) trail.stop(code);
  }
  running.clear();
}

/**
 * Open the trail of this process: `start` now, and `stop` with the exit code when the
 * process exits, whoever ends it. This is the only place that writes `stop`; pi's
 * terminal ends the process itself and returns to no caller. A bob that this process
 * starts finds this process's boot id in BOB_TRAIL_PARENT.
 */
export function openTrail(opts: RecorderOptions): TrailRecorder {
  const trail = new TrailRecorder(opts);
  const parent = process.env.BOB_TRAIL_PARENT;
  trail.start({
    ver: readBuildInfo().version,
    pid: process.pid,
    ...(parent !== undefined ? { parent } : {}),
  });
  process.env.BOB_TRAIL_PARENT = trail.boot;
  if (running.size === 0) process.once("exit", stopTrails);
  running.add(trail);
  return trail;
}
