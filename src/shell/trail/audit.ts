// audit.ts — `bob audit <agent>`: read the trail, check it, and say in plain words
// what an agent did (bob#625, step A). It writes nothing.
//
// One file is one process (record.ts), so a file is read, checked and reported by
// itself: numbers, turns and tools of two processes never meet.

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { AGENT_NAME } from "../agent-name.js";
import { canHold, TRAIL_KINDS, trailBase } from "./record.js";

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

const ENVELOPE = new Set(["v", "agent", "boot", "n", "t", "mt", "turn", "step", "k", "h"]);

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
  if (!Number.isSafeInteger(line.mt) || Number(line.mt) < 0) return undefined;
  if (!Object.hasOwn(TRAIL_KINDS, line.k)) return undefined;
  for (const [key, value] of Object.entries(line)) {
    if ((key === "turn" || key === "step") && !isCount(value)) return undefined;
    if (!ENVELOPE.has(key) && !canHold(line.k, key, value)) return undefined;
  }
  if (line.k === "gap") {
    const { from, to, why } = line;
    if (!isCount(from) || to !== line.n - 1 || from > to || why === undefined) return undefined;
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

/** Read and check every trail file of one agent, in the order of their first whole lines. */
export function auditTrail(agent: string, home?: string): AuditRead {
  const files: TrailFile[] = [];
  const findings: Finding[] = [];
  const entries = (folder: string): string[] => {
    try {
      // A folder that is a link is refused, as the recorder refuses one.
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

/** HH:MM is today; YYYY-MM-DD is that day's start; YYYY-MM-DDTHH:MM is that time, all on
 *  this computer's clock. Anything else is undefined. */
export function parseTimeBound(text: string, now: Date = new Date()): number | undefined {
  const clock = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(text);
  if (clock !== null) return new Date(now).setHours(Number(clock[1]), Number(clock[2]), 0, 0);
  const parts = /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:T([01][0-9]|2[0-3]):([0-5][0-9]))?$/.exec(
    text,
  );
  if (parts === null) return undefined;
  const [year, month, day, hour, minute] = parts.slice(1).map((part) => Number(part ?? 0));
  const time = new Date(year, month - 1, day, hour, minute);
  // Date takes February 31 as March 3: a day that is not there moves the month.
  return time.getMonth() === month - 1 ? time.getTime() : undefined;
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
function countNames(
  lines: readonly TrailLine[],
  nameOf = (line: TrailLine): string => String(line.name),
): string {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(nameOf(line), (counts.get(nameOf(line)) ?? 0) + 1);
  return [...counts].map(([name, count]) => `${name} ${count}`).join(", ");
}

const endOf = (line: TrailLine, lines: readonly TrailLine[]): TrailLine | undefined =>
  lines.find((end) => end.k === `${line.k}.end` && end.step === line.n);

/** How many calls each model had, by how they ended, and their tokens. */
function modelText(calls: readonly TrailLine[], lines: readonly TrailLine[]): string {
  const names = countNames(calls, (call) => {
    const res = endOf(call, lines)?.res ?? "without an end";
    return `${String(call.prov)}/${String(call.model)} ${String(res)}`;
  });
  const sum = (key: string): number =>
    calls.reduce((total, call) => total + (Number(endOf(call, lines)?.[key]) || 0), 0);
  const read = sum("in") + sum("cached");
  return `${calls.length} model calls (${names}; ${read} tokens in, ${sum("out")} out)`;
}

/** One `in.no` line: what arrived and became no turn, and why. */
function notTakenText(line: TrailLine): string {
  const job = typeof line.job === "string" ? ` ${line.job}` : "";
  return `not taken: ${String(line.org)}${job}, ${String(line.why)}`;
}

/** One turn's memory requests, the memories they returned, and the rows it kept out. */
function memoryText(
  agent: unknown,
  mems: readonly TrailLine[],
  lines: readonly TrailLine[],
  held: number,
): string | undefined {
  if (mems.length === 0) return undefined;
  const done = mems.filter((line) => line.res === "ok" || line.res === "not-found");
  const failed = mems.filter((line) => line.res !== "ok" && line.res !== "not-found");
  const reads = done.filter(
    (line) => line.op === "search" || line.op === "get" || line.op === "list",
  );
  const steps = new Set(reads.map((line) => line.n));
  const rows = lines.filter((line) => line.k === "mem.row" && steps.has(line.step));
  const parts: string[] = [];
  if (reads.length > 0) {
    const own = rows.filter((row) => row.of === agent).length;
    const others = new Map<string, number>();
    for (const row of rows)
      if (typeof row.of === "string" && row.of !== agent)
        others.set(row.of, (others.get(row.of) ?? 0) + 1);
    const who: string[] = [];
    if (own > 0) who.push(`${own} own`);
    for (const [name, count] of others) who.push(`${count} of ${name}`);
    const unnamed = rows.length - own - [...others.values()].reduce((n, v) => n + v, 0);
    if (unnamed > 0) who.push(`${unnamed} without an owner`);
    const text = countNames(reads, (line) => String(line.op));
    const seen = `${rows.length} memories${who.length > 0 ? `: ${who.join(", ")}` : ""}`;
    parts.push(rows.length > 0 ? `${text} (${seen})` : text);
  }
  const asked = done.filter((line) => !steps.has(line.n));
  if (asked.length > 0) parts.push(countNames(asked, (line) => String(line.op)));
  if (failed.length > 0) parts.push(countNames(failed, (line) => `${String(line.op)} failed`));
  if (held > 0) parts.push(`held back ${held}`);
  return parts.length > 0 ? `memory: ${parts.join(", ")}` : undefined;
}

/** A step that belongs to no turn. */
function loneText(line: TrailLine, lines: readonly TrailLine[]): string | undefined {
  const place = [line.host, line.port].filter((part) => part !== undefined).join(":");
  switch (line.k) {
    case "model":
      return `outside a turn: ${modelText([line], lines)}`;
    case "mem":
      return memoryText(line.agent, [line], lines, 0);
    case "conn": {
      const why = line.err === undefined ? "" : ` failed (${String(line.err)})`;
      return `connection to ${place === "" ? "a local socket" : place}${why}`;
    }
    case "req": {
      const to = place === "" && line.err === undefined ? "local socket" : place;
      const words = [to, line.st, line.err].filter((word) => word !== undefined && word !== "");
      return `request ${String(line.m)}: ${words.join(" ")}`;
    }
    case "proc":
      return endOf(line, lines) ? undefined : `program ${String(line.prog)}: open`;
    case "proc.end":
      return `program ${String(line.prog)}: ${String(line.res)}`;
  }
  return undefined;
}

/** One turn with everything that names it, wherever it stands in the process's file. */
function turnText(file: TrailFile, turn: TrailLine): string {
  const own = file.lines.filter((line) => line.turn === turn.n);
  const kind = (k: string): TrailLine[] => own.filter((line) => line.k === k);
  const ended = kind("tool.end");
  const steps = new Set(ended.map((line) => line.step));
  const open = kind("tool").filter((line) => !steps.has(line.n));
  const refused = kind("tool.no");
  const bits: string[] = [];
  if (ended.length > 0) bits.push(`${ended.length} tools (${countNames(ended)})`);
  if (refused.length > 0) bits.push(`${refused.length} not run (${countNames(refused)})`);
  if (open.length > 0) bits.push(`${open.length} without an end (${countNames(open)})`);
  const calls = kind("model");
  if (calls.length > 0) bits.push(modelText(calls, own));
  const requests = kind("req");
  if (requests.length > 0) {
    const names = countNames(requests, (line) => String(line.host ?? line.err ?? "local socket"));
    bits.push(`${requests.length} requests (${names})`);
  }
  const failed = kind("conn").filter((line) => line.err !== undefined);
  if (failed.length > 0) {
    const names = countNames(failed, (line) => String(line.host ?? "local socket"));
    bits.push(`${failed.length} connections failed (${names})`);
  }
  const programs = [...kind("proc.end"), ...kind("proc").filter((line) => !endOf(line, own))];
  if (programs.length > 0) {
    const names = countNames(programs, (line) => String(line.prog));
    bits.push(`${programs.length} programs (${names})`);
  }
  const job = typeof turn.job === "string" ? ` ${turn.job}` : "";
  const held = kind("mem.held").reduce(
    (n, line) => n + (typeof line.rows === "number" ? line.rows : 0),
    0,
  );
  const memory = memoryText(turn.agent, kind("mem"), own, held);
  if (memory !== undefined) bits.unshift(memory);
  const res = String(kind("turn.end")[0]?.res ?? "open");
  return `turn ${String(turn.org)}${job}: ${res}${bits.length > 0 ? ` — ${bits.join(", ")}` : ""}`;
}

/** One `set` line with the two lists that carry its step. */
function settingsText(file: TrailFile, line: TrailLine): string {
  const list = (kind: string): string[] =>
    file.lines
      .filter((entry) => entry.k === kind && entry.step === line.n)
      .flatMap((entry) => (Array.isArray(entry.names) ? entry.names.map(String) : []));
  const parts: string[] = [];
  if (typeof line.role === "string") parts.push(`role ${line.role}`);
  parts.push(`${String(line.prov)}/${String(line.model)}`);
  if (typeof line.think === "string") parts.push(`thinking ${line.think}`);
  const caps = list("set.caps");
  if (caps.length > 0) parts.push(`capabilities ${caps.join(", ")}`);
  const tools = list("set.tools");
  parts.push(tools.length > 0 ? `tools ${tools.join(", ")}` : "no tools");
  return `session: ${parts.join(", ")}`;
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
  const settings = new Set<string>();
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
      } else if (line.k === "in.no") {
        // A line of its own, also when it falls inside a turn's time.
        out.push(`${clockOf(line)} ${notTakenText(line)}`);
      } else if (line.k === "set") {
        // Once for each set of settings this report prints, whichever process wrote it.
        const text = settingsText(file, line);
        if (!settings.has(text)) {
          settings.add(text);
          out.push(`${clockOf(line)} ${text}`);
        }
      } else if (line.turn === undefined) {
        const text = loneText(line, file.lines);
        if (text !== undefined) out.push(`${clockOf(line)} ${text}`);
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
      ? "No faults found in the files."
      : `The files have ${faults} fault(s); --check lists them.`,
  );
  out.push("Not recorded yet: files; the lookups of a talk.");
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
  const none = read.files.length === 0 && read.findings.length === 0;
  const missing = none && opts.check === true;
  const code = missing || read.findings.some((finding) => finding.fatal) ? 1 : 0;
  if (opts.json === true) {
    const lines = read.files
      .flatMap((file) => file.lines)
      .filter((line) => lineTime(line) >= from && lineTime(line) <= to);
    write(JSON.stringify(lines));
    return code;
  }
  if (none) {
    write(`There is no trail for ${opts.agent} in ${trailBase(opts.home)}.`);
    return code;
  }
  if (opts.check === true) {
    for (const { file, row, message } of read.findings)
      write(`${file}${row === undefined ? "" : `:${row}`}: ${message}`);
    return code;
  }
  for (const text of formatReport(read, from, to)) write(text);
  return code;
}
