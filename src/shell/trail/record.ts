// record.ts — the audit trail recorder (bob#625, step A).
//
// One JSON line per step, chained by SHA-256, written to
// <home>/.bob/trail/<agent>/<YYYY-MM>/<boot>.jsonl. A step is counted even
// when its line cannot be written; the next successful line is preceded by a
// `gap` line. Nothing here holds a message, an answer, a path, an argument or
// any other text: each kind of line has a fixed table of fields with a fixed
// type, and a value that does not fit its type becomes `other` (`unlisted` for
// a name, `unknown` for a parent).

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_NAME } from "../agent-name.js";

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
export const TRAIL_ARRIVAL_STATES = ["taken", "dropped", "refused", "late"] as const;
export const TRAIL_ARRIVAL_WHY = [
  "not-allowed",
  "not-addressed",
  "too-old",
  "busy",
  "duplicate",
  "malformed",
  "stopping",
  "no-text",
] as const;
export const TRAIL_ROUTE_WHY = [
  "limit",
  "payment",
  "down",
  "probe",
  "no-session",
  "all-refused",
  "not-included",
] as const;
export const TRAIL_MODEL_LOC = ["local", "remote"] as const;
export const TRAIL_MODEL_USE = ["turn", "summary", "talk"] as const;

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
  in: {
    org: enumField(TRAIL_ORGS),
    conv: { type: "number" },
    job: { type: "name" },
    state: enumField(TRAIL_ARRIVAL_STATES),
    why: enumField(TRAIL_ARRIVAL_WHY),
  },
  route: {
    ask: { type: "number" },
    used: { type: "name" },
    why: enumField(TRAIL_ROUTE_WHY),
  },
  model: {
    prov: { type: "name" },
    model: { type: "name" },
    loc: enumField(TRAIL_MODEL_LOC),
    use: enumField(TRAIL_MODEL_USE),
  },
  "model.end": {
    prov: { type: "name" },
    model: { type: "name" },
    loc: enumField(TRAIL_MODEL_LOC),
    use: enumField(TRAIL_MODEL_USE),
    in: { type: "number" },
    out: { type: "number" },
    cached: { type: "number" },
    think: { type: "number" },
    ttft: { type: "number" },
    capped: { type: "boolean" },
    ms: { type: "number" },
    res: enumField(TRAIL_RESULTS),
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
const PARENT_RE = /^[0-9a-f]{16}:[0-9]{1,12}$/;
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
      return typeof value === "string" && PARENT_RE.test(value) ? value : "unknown";
  }
}

/** Keep only the table's fields, each with a value of the table's type. Tool
 *  names come only from the tools registered in this session, and a job only
 *  from this agent's bob.yaml; anything else is `unlisted`. */
export function cleanFields(
  kind: string,
  fields: Record<string, unknown>,
  known: {
    tools: ReadonlySet<string>;
    jobs: ReadonlySet<string>;
    providers: ReadonlySet<string>;
  } = {
    tools: new Set(),
    jobs: new Set(),
    providers: new Set(),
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
      // A model call names one row of this agent's configuration; a pair that is
      // not a row there is `unlisted`.
      if ((kind === "model" || kind === "model.end") && (key === "prov" || key === "model")) {
        const prov = fields.prov;
        const model = fields.model;
        const row = typeof prov === "string" && typeof model === "string" ? `${prov}/${model}` : "";
        out[key] = row.length > 0 && known.providers.has(row) ? cleanName(value) : "unlisted";
        continue;
      }
      const allowed =
        kind === "tool" || kind === "tool.end" || kind === "tool.no"
          ? known.tools
          : key === "job"
            ? known.jobs
            : kind === "route" && key === "used"
              ? known.providers
              : undefined;
      if (key === "used" && value === "none") {
        out[key] = "none";
        continue;
      }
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
  /** Home whose .bob/trail receives the files. Defaults to homedir(). */
  home?: string;
  boot?: string;
  now?: () => Date;
  /** Monotonic milliseconds. Defaults to performance.now(). */
  mono?: () => number;
  /** The write seam (tests inject a refusing or short write here). A number
   *  is the count of bytes the sink wrote. */
  write?: (fd: number, data: Buffer) => number | void;
  /** The jobs this agent's bob.yaml declares; a job not here is `unlisted`. */
  jobs?: readonly string[];
}

interface RefNumbers {
  turn?: number;
  step?: number;
}

function monthKey(now: Date): string {
  const y = now.getUTCFullYear().toString().padStart(4, "0");
  const m = (now.getUTCMonth() + 1).toString().padStart(2, "0");
  return `${y}-${m}`;
}

function olderMonth(now: Date, months: number): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1));
  return monthKey(d);
}

function classifyWriteError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOSPC") return "disk-full";
  if (code === "ENOENT" || code === "ENOTDIR") return "no-folder";
  if (code === "EACCES" || code === "EPERM") return "not-allowed";
  return "other";
}

/**
 * One process's recorder. It never throws into its caller: a refused write is
 * remembered and reported as a `gap` line when writing works again.
 */
export class TrailRecorder {
  readonly agent: string;
  readonly boot: string;
  private readonly trailRoot: string;
  private readonly now: () => Date;
  private readonly mono: () => number;
  private readonly sink: (fd: number, data: Buffer) => number | void;
  private readonly startedAt: number;
  private readonly turnContext = new AsyncLocalStorage<{ turn: number }>();
  private readonly tools = new Set<string>();
  private jobs: ReadonlySet<string>;
  private providers: ReadonlySet<string> = new Set();
  private n = 0;
  private prev = "";
  private month: string | undefined;
  private fd: number | undefined;
  private failedFrom: number | undefined;
  private failureWhy = "other";
  /** A short write left a row without its line end; the next line starts anew. */
  private torn = false;
  /** Set by `stop()`: no later step is written, not even one that settles late. */
  private stopped = false;
  private pendingStart: { n: number; fields: Record<string, unknown> } | undefined;

  constructor(opts: RecorderOptions) {
    if (!AGENT_NAME.test(opts.agent)) {
      throw new Error(`trail: "${opts.agent}" is not a valid agent name`);
    }
    this.agent = opts.agent;
    this.boot = opts.boot ?? newBoot();
    this.trailRoot = join(opts.home ?? homedir(), ".bob", "trail", opts.agent);
    this.now = opts.now ?? (() => new Date());
    this.mono = opts.mono ?? (() => performance.now());
    this.sink = opts.write ?? ((fd, data) => writeSync(fd, data));
    this.jobs = new Set(opts.jobs ?? []);
    this.startedAt = this.mono();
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

  /** The provider rows this agent's bob.yaml lists, as `provider/model`; a
   *  route's `used` value not here is `unlisted` (`none` stays). */
  setProviders(names: readonly string[]): void {
    this.providers = new Set(names);
  }

  /** Milliseconds since the recorder started, from the monotonic clock. */
  ms(): number {
    return Math.max(0, Math.round(this.mono() - this.startedAt));
  }

  currentTurn(): number | undefined {
    return this.turnContext.getStore()?.turn;
  }

  /** Run work with the turn line's number as the ambient turn. */
  runInTurn<T>(turn: number, work: () => T): T {
    return this.turnContext.run({ turn }, work);
  }

  /** Retain 13 months, then write `start`. */
  start(fields: Record<string, unknown>): number | undefined {
    this.retain();
    return this.record("start", fields);
  }

  stop(rc: number): number | undefined {
    const n = this.record("stop", { rc });
    this.stopped = true;
    return n;
  }

  close(): void {
    if (this.fd === undefined) return;
    try {
      closeSync(this.fd);
    } catch {
      // closing is best-effort
    }
    this.fd = undefined;
  }

  private retain(): void {
    try {
      const cutoff = olderMonth(this.now(), 13);
      for (const entry of readdirSync(this.trailRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (!/^[0-9]{4}-[0-9]{2}$/.test(entry.name)) continue;
        if (entry.name < cutoff)
          rmSync(join(this.trailRoot, entry.name), { recursive: true, force: true });
      }
    } catch {
      // retention is best-effort; a missing folder is opened later
    }
  }

  /**
   * Record one step. Returns its number, or undefined when the line could not
   * be written (the step is still counted). Never throws.
   */
  record(
    kind: string,
    fields: Record<string, unknown> = {},
    refs: RefNumbers = {},
  ): number | undefined {
    // After `stop` there is no step to count and no line to write: a `model.end`
    // that settles later must not open the file again.
    if (this.stopped) return undefined;
    if (this.failedFrom !== undefined) {
      if (!this.recover()) {
        const cur = this.n + 1;
        this.n = cur;
        return undefined;
      }
    }
    const turn = refs.turn ?? (kind === "turn" ? undefined : this.currentTurn());
    const n = this.n + 1;
    this.n = n;
    if (this.tryWrite(n, kind, fields, { ...refs, ...(turn !== undefined ? { turn } : {}) }))
      return n;
    if (this.failedFrom === undefined) this.failedFrom = n;
    if (kind === "start") this.pendingStart = { n, fields };
    return undefined;
  }

  /** Write anything owed after a refusal; false while writing still fails. */
  private recover(): boolean {
    const pending = this.pendingStart;
    if (pending !== undefined) {
      if (!this.tryWrite(pending.n, "start", pending.fields, {})) {
        this.failedFrom = Math.min(this.failedFrom ?? pending.n, pending.n);
        return false;
      }
      this.pendingStart = undefined;
      // The kept start is written: its own number is no longer a hole, so a
      // gap can only begin at the next step.
      if (this.failedFrom !== undefined && this.failedFrom <= pending.n)
        this.failedFrom = pending.n + 1;
    }
    const from = this.failedFrom;
    if (from === undefined) return true;
    if (from > this.n) {
      this.failedFrom = undefined;
      return true;
    }
    const gapN = this.n + 1;
    if (!this.tryWrite(gapN, "gap", { from, to: this.n, why: this.failureWhy }, {})) {
      this.failedFrom = Math.min(this.failedFrom ?? from, from);
      return false;
    }
    this.n = gapN;
    this.failedFrom = undefined;
    return true;
  }

  private ensureOpen(): boolean {
    const current = monthKey(this.now());
    // The month that is open is remembered even when the next month's file
    // cannot be opened: a clock that goes back never opens an earlier month.
    const month = this.month !== undefined && current < this.month ? this.month : current;
    if (this.fd !== undefined && this.month === month) return true;
    if (this.fd !== undefined) this.close();
    this.month = month;
    try {
      const dir = join(this.trailRoot, month);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const flags =
        fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW | fsConstants.O_WRONLY;
      this.fd = openSync(join(dir, `${this.boot}.jsonl`), flags, 0o600);
      this.prev = "";
      return true;
    } catch (err) {
      this.failureWhy = classifyWriteError(err);
      this.fd = undefined;
      return false;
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
    Object.assign(
      base,
      cleanFields(kind, fields, {
        tools: this.tools,
        jobs: this.jobs,
        providers: this.providers,
      }),
    );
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

  private tryWrite(
    n: number,
    kind: string,
    fields: Record<string, unknown>,
    refs: RefNumbers,
  ): boolean {
    if (!this.ensureOpen()) return false;
    const { line, hash } = this.build(n, kind, fields, refs);
    // A short write is a failed write; the next line must start on a new row.
    const text = this.torn ? `\n${line}\n` : `${line}\n`;
    const data = Buffer.from(text, "utf8");
    try {
      const wrote = this.sink(this.fd as number, data);
      if (typeof wrote === "number" && wrote < data.length) {
        this.torn = true;
        this.failureWhy = "disk-full";
        return false;
      }
      this.torn = false;
      this.prev = hash;
      return true;
    } catch (err) {
      this.failureWhy = classifyWriteError(err);
      return false;
    }
  }
}
