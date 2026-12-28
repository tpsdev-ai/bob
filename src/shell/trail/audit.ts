// audit.ts — `bob audit <agent>`: read the trail, check it, and say in plain words
// what an agent did (bob#625, step A). It writes nothing.
//
// One file is one process (record.ts), so a file is read, checked and reported by
// itself: numbers, turns and tools of two processes never meet.

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { AGENT_NAME } from "../agent-name.js";
import { trailBase } from "./record.js";

export type TrailLine = Record<string, unknown>;

export interface Finding {
  file: string;
  /** The row in the file, from 1. */
  row?: number;
  message: string;
  /** false for a remark that is no fault of the file. */
  fatal: boolean;
}

export interface TrailFile {
  path: string;
  /** The rows that are whole trail lines, in the file's order. */
  lines: TrailLine[];
  findings: Finding[];
}

export interface AuditRead {
  files: TrailFile[];
  /** Everything found, also about folders and files that cannot be read. */
  findings: Finding[];
}

/** The recorder writes printable ASCII without a backslash, so no value that is printed from a
 *  row can move the cursor of a terminal. */
const ROW = /^[ -[\]-~]+,"h":"([0-9a-f]{64})"\}$/;

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) > 0;

/** One row as a trail line of this process, with its hash, or undefined when it is none. */
function parseRow(
  text: string,
  agent: string,
  boot: string,
): { line: TrailLine; hash: string } | undefined {
  const hash = ROW.exec(text)?.[1];
  let line: TrailLine | null;
  try {
    line = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (line?.v !== 1 || line.agent !== agent || line.boot !== boot) return undefined;
  if (hash === undefined || !isCount(line.n) || typeof line.k !== "string") return undefined;
  if (typeof line.t !== "string" || Number.isNaN(Date.parse(line.t))) return undefined;
  if (line.k === "gap") {
    const { from, to } = line;
    if (!isCount(from) || to !== line.n - 1 || from > to) return undefined;
  }
  return { line, hash };
}

function readFile(path: string, agent: string): TrailFile {
  const boot = basename(path, ".jsonl");
  const lines: TrailLine[] = [];
  const findings: Finding[] = [];
  const note = (row: number, message: string, fatal = true): void => {
    findings.push({ file: path, row, message, fatal });
  };
  // The recorder ends each line, so what follows the last line end is not one.
  const rows = readFileSync(path, "utf8").split("\n");
  const rest = rows.pop();
  /** The hash of the line before, or undefined when that row was damaged. */
  let prev: string | undefined = "";
  let last = 0;
  let stopped = false;
  rows.forEach((text, index) => {
    const row = index + 1;
    if (stopped) note(row, "a line after the stop");
    const parsed = parseRow(text, agent, boot);
    if (parsed === undefined) {
      note(row, "a damaged line");
      prev = undefined;
      last += 1;
      return;
    }
    const { line, hash } = parsed;
    lines.push(line);
    const body = `${text.slice(0, -(hash.length + ',"h":""}'.length))}}`;
    if (prev !== undefined && createHash("sha256").update(prev).update(body).digest("hex") !== hash)
      note(row, "changed, or a line before it was changed, added or removed");
    prev = hash;
    const n = line.n as number;
    const from = line.k === "gap" ? (line.from as number) : n;
    if (from !== last + 1) note(row, `the numbers do not go on: ${from} after ${last}`);
    last = n;
    if (line.k === "gap")
      note(row, `hole: steps ${from} to ${line.to} have no line (${String(line.why)})`);
    if (line.k === "stop") stopped = true;
  });
  if (rest !== "") note(rows.length + 1, "a last line without its end", stopped);
  return { path, lines, findings };
}

/** Read and check every trail file of one agent, oldest process first. */
export function auditTrail(agent: string, home?: string): AuditRead {
  const files: TrailFile[] = [];
  const findings: Finding[] = [];
  const entries = (folder: string): string[] => {
    try {
      // A link is not followed: the recorder writes through none.
      if (!lstatSync(folder).isDirectory()) throw new Error("not a folder");
      return readdirSync(folder);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT")
        findings.push({ file: folder, message: "cannot be read as a folder", fatal: true });
      return [];
    }
  };
  const base = trailBase(home);
  const root = join(base, agent);
  const months = entries(base).length > 0 ? entries(root) : [];
  for (const month of months.filter((name) => /^[0-9]{4}-[0-9]{2}$/.test(name))) {
    for (const name of entries(join(root, month)).filter((entry) => entry.endsWith(".jsonl"))) {
      const path = join(root, month, name);
      try {
        if (!lstatSync(path).isFile()) throw new Error("not a file");
        const file = readFile(path, agent);
        files.push(file);
        findings.push(...file.findings);
      } catch {
        findings.push({ file: path, message: "cannot be read as a file", fatal: true });
      }
    }
  }
  const begin = (file: TrailFile): number => (file.lines[0] ? lineTime(file.lines[0]) : 0);
  files.sort((a, b) => begin(a) - begin(b));
  return { files, findings };
}

export interface AuditOptions {
  agent: string;
  home?: string;
  from?: string;
  to?: string;
  json?: boolean;
  check?: boolean;
  now?: Date;
  write?: (text: string) => void;
}

/**
 * HH:MM is today; YYYY-MM-DD is that day's start; YYYY-MM-DDTHH:MM[:SS] is that time. All
 * are local time, or UTC with a Z after the last form. Anything else is undefined.
 */
export function parseTimeBound(text: string, now: Date = new Date()): number | undefined {
  const clock = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(text);
  if (clock !== null) return new Date(now).setHours(Number(clock[1]), Number(clock[2]), 0, 0);
  const parts =
    /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:T([01][0-9]|2[0-3]):([0-5][0-9])(?::([0-5][0-9]))?(Z)?)?$/.exec(
      text,
    );
  if (parts === null) return undefined;
  const [year, month, day, hour, minute, second] = parts
    .slice(1, 7)
    .map((part) => Number(part ?? 0));
  // Date takes February 31 as March 3: a day that is not there moves the month.
  const utc = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (utc.getUTCMonth() !== month - 1) return undefined;
  return parts[7] === "Z"
    ? utc.getTime()
    : new Date(year, month - 1, day, hour, minute, second).getTime();
}

function lineTime(line: TrailLine): number {
  return Date.parse(String(line.t));
}

/** The line's time on this computer's clock. */
function clockOf(line: TrailLine): string {
  const d = new Date(lineTime(line));
  const two = (value: number): string => String(value).padStart(2, "0");
  return (
    `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ` +
    `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
  );
}

/** "bash 2, read 1" */
function countNames(lines: readonly TrailLine[]): string {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(String(line.name), (counts.get(String(line.name)) ?? 0) + 1);
  return [...counts].map(([name, count]) => `${name} ${count}`).join(", ");
}

const countOf = (line: TrailLine, key: string): number => {
  const value = line[key];
  return typeof value === "number" && value > 0 ? value : 0;
};

/** The model calls of a turn, grouped by pair in the order of the first call. */
function modelText(models: readonly TrailLine[], ends: readonly TrailLine[]): string {
  const order: string[] = [];
  const groups = new Map<
    string,
    { calls: number; res: string; open: boolean; in: number; out: number }
  >();
  for (const line of models) {
    const key = `${String(line.prov)}/${String(line.model)}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = { calls: 0, res: "ok", open: false, in: 0, out: 0 };
      groups.set(key, group);
      order.push(key);
    }
    group.calls += 1;
    const end = ends.find((candidate) => candidate.step === line.n);
    if (end === undefined) group.open = true;
    else {
      group.res = String(end.res);
      group.in += countOf(end, "in");
      group.out += countOf(end, "out");
    }
  }
  return order
    .map((key) => {
      const group = groups.get(key) as NonNullable<ReturnType<typeof groups.get>>;
      const tokens: string[] = [];
      if (group.in > 0) tokens.push(`${group.in} in`);
      if (group.out > 0) tokens.push(`${group.out} out`);
      const res = group.open ? "without an end" : group.res;
      return `${key}: ${res}${group.calls > 1 ? ` ${group.calls}` : ""}${
        tokens.length > 0 ? ` (${tokens.join(", ")})` : ""
      }`;
    })
    .join("; ");
}

/** One turn with everything that names it, wherever it stands in the process's file. */
function turnText(file: TrailFile, turn: TrailLine): string {
  const own = file.lines.filter((line) => line.turn === turn.n);
  const kind = (k: string): TrailLine[] => own.filter((line) => line.k === k);
  const ended = kind("tool.end");
  const steps = new Set(ended.map((line) => line.step));
  const open = kind("tool").filter((line) => !steps.has(line.n));
  const refused = kind("tool.no");
  const models = kind("model");
  const modelEnds = kind("model.end");
  const bits: string[] = [];
  if (ended.length > 0) bits.push(`${ended.length} tools (${countNames(ended)})`);
  if (refused.length > 0) bits.push(`${refused.length} not run (${countNames(refused)})`);
  if (open.length > 0) bits.push(`${open.length} without an end (${countNames(open)})`);
  if (models.length > 0) bits.push(`model ${modelText(models, modelEnds)}`);
  const job = typeof turn.job === "string" ? ` ${turn.job}` : "";
  const res = String(kind("turn.end")[0]?.res ?? "open");
  return `turn ${String(turn.org)}${job}: ${res}${bits.length > 0 ? ` — ${bits.join(", ")}` : ""}`;
}

/** How a process without a `stop` line stands. */
function endText(file: TrailFile): string {
  const pid = file.lines.find((line) => line.k === "start")?.pid;
  if (!isCount(pid)) return "no stop line, and its start has no line";
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return "ended without a stop line";
  }
  return `no stop line; a process ${pid} is running`;
}

/** The report for a person. Without a time range it also says how each process stands. */
export function formatReport(read: AuditRead, from = -Infinity, to = Infinity): string[] {
  const out: string[] = [];
  for (const file of read.files) {
    for (const line of file.lines) {
      if (lineTime(line) < from || lineTime(line) > to) continue;
      if (line.k === "start") {
        const parent = typeof line.parent === "string" ? `, started by ${line.parent}` : "";
        const text = `start, version ${String(line.ver)}, process ${String(line.pid)}${parent}`;
        out.push(`${clockOf(line)} ${text}`);
      } else if (line.k === "stop") {
        out.push(`${clockOf(line)} stop, exit code ${String(line.rc)}`);
      } else if (line.k === "turn") {
        out.push(`${clockOf(line)} ${turnText(file, line)}`);
      } else if (line.k === "gap") {
        const steps = `${String(line.from)} to ${String(line.to)}`;
        out.push(`${clockOf(line)} hole: steps ${steps} have no line (${String(line.why)})`);
      } else if (line.k === "model" && line.turn === undefined) {
        const end = file.lines.find((other) => other.k === "model.end" && other.step === line.n);
        out.push(`${clockOf(line)} model ${modelText([line], end === undefined ? [] : [end])}`);
      } else if (line.k === "in.no") {
        out.push(`${clockOf(line)} not taken: ${String(line.org)}, ${String(line.why)}`);
      }
    }
    const last = file.lines.at(-1);
    const stopped = file.lines.some((line) => line.k === "stop");
    if (last !== undefined && !stopped && from === -Infinity && to === Infinity)
      out.push(`${clockOf(last)} last line; ${endText(file)}`);
  }
  const faults = read.findings.filter((finding) => finding.fatal).length;
  out.push(
    faults === 0
      ? "The files are whole."
      : `The files have ${faults} fault(s); --check lists them.`,
  );
  out.push("Not recorded yet: requests, programs, memory, files; the lookups of a talk.");
  out.push("The agent's own account writes these files.");
  return out;
}

/** Run `bob audit`. Returns the exit code: 1 when a file has a fault, in every mode. */
export function runAudit(opts: AuditOptions): number {
  const write = opts.write ?? ((text: string) => process.stdout.write(`${text}\n`));
  if (!AGENT_NAME.test(opts.agent)) {
    write(`bob audit: '${opts.agent}' is not a valid agent name`);
    return 2;
  }
  const bounds = { from: -Infinity, to: Infinity };
  for (const flag of ["from", "to"] as const) {
    const text = opts[flag];
    if (text === undefined) continue;
    const bound = parseTimeBound(text, opts.now);
    if (bound === undefined) {
      write(
        `bob audit: --${flag} '${text}' is not a time I can read (HH:MM or YYYY-MM-DD[THH:MM])`,
      );
      return 2;
    }
    bounds[flag] = bound;
  }
  const { from, to } = bounds;
  const read = auditTrail(opts.agent, opts.home);
  const code = read.findings.some((finding) => finding.fatal) ? 1 : 0;
  if (opts.json === true) {
    const lines = read.files
      .flatMap((file) => file.lines)
      .filter((line) => lineTime(line) >= from && lineTime(line) <= to);
    write(JSON.stringify(lines));
    return code;
  }
  if (read.files.length === 0 && read.findings.length === 0) {
    write(`There is no trail for ${opts.agent} in ${trailBase(opts.home)}.`);
    return opts.check === true ? 1 : 0;
  }
  if (opts.check === true) {
    for (const { file, row, message } of read.findings)
      write(`${file}${row === undefined ? "" : `:${row}`}: ${message}`);
    return code;
  }
  for (const text of formatReport(read, from, to)) write(text);
  return code;
}
