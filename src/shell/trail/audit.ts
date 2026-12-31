// audit.ts — `bob audit <agent>`: read the trail, check it, and say in plain words
// what an agent did (bob#625, step A). It writes nothing.
//
// One file is one process (record.ts), so a file is read, checked and reported by
// itself: numbers, turns and tools of two processes never meet.

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from "node:fs";
import { basename, join } from "node:path";
import { AGENT_NAME } from "../agent-name.js";
import { canHold, MAX_PATH_LENGTH, MAX_PATHS, TRAIL_KINDS, trailBase } from "./record.js";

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
  /** The lines that name a turn, by its number. */
  turns: Map<number, TrailLine[]>;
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

/** A path as JSON, with control, format, line- and paragraph-separator characters escaped. */
const escaped = (path: string): string =>
  JSON.stringify(path).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
    char.replace(/[\s\S]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`),
  );

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) > 0;

const ENVELOPE = new Set(["v", "agent", "boot", "n", "t", "mt", "turn", "step", "k", "h"]);

const isTime = (value: unknown): boolean =>
  typeof value === "string" &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString() === value;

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
  // As the recorder writes it: no second field of one name, no other form of a time.
  if (JSON.stringify(line) !== text || !isTime(line.t)) return undefined;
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

/** No row of the recorder has more bytes: six for each unit of a path, and some for its number. */
const MAX_ROW = 6 * MAX_PATH_LENGTH + 16;

/** The paths of one process by their numbers. A row that is no such pair in UTF-8, or is over
 *  the recorder's limits, is passed over. When opening, reading or closing the list fails,
 *  it has none. */
export function readPaths(trail: string): Map<number, string> {
  const paths = new Map<number, string>();
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const take = (row: Buffer): void => {
    try {
      const pair: unknown = JSON.parse(utf8.decode(row));
      if (!Array.isArray(pair) || pair.length !== 2) return;
      const [n, path] = pair;
      if (!isCount(n) || n > MAX_PATHS || typeof path !== "string" || path === "") return;
      if (path.length <= MAX_PATH_LENGTH) paths.set(n, path);
    } catch {}
  };
  const readAll = (fd: number): void => {
    if (!fstatSync(fd).isFile()) return;
    const chunk = Buffer.alloc(1 << 16);
    /** The row that is not at its end yet, or undefined when it is too long already. */
    let row: Buffer | undefined = Buffer.alloc(0);
    const add = (part: Buffer): void => {
      if (row !== undefined)
        row = row.length + part.length > MAX_ROW ? undefined : Buffer.concat([row, part]);
    };
    // A list of the recorder has fewer bytes than this.
    for (let left = MAX_PATHS * MAX_ROW; left > 0; ) {
      const got = readSync(fd, chunk, 0, Math.min(chunk.length, left), null);
      if (got === 0) break;
      left -= got;
      let from = 0;
      for (let end = chunk.indexOf(10); end !== -1 && end < got; end = chunk.indexOf(10, from)) {
        add(chunk.subarray(from, end));
        if (row !== undefined) take(row);
        row = Buffer.alloc(0);
        from = end + 1;
      }
      add(chunk.subarray(from, got));
    }
  };
  try {
    const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;
    const fd = openSync(trail.replace(/\.jsonl$/, ".files"), O_NOFOLLOW | O_NONBLOCK | O_RDONLY);
    try {
      readAll(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    paths.clear();
  }
  return paths;
}

function readFile(path: string, agent: string): TrailFile {
  const boot = basename(path, ".jsonl");
  const lines: TrailLine[] = [];
  const rowOf = new Map<TrailLine, number>();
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
    rowOf.set(line, row);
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
  // Counted after every line is read, because the rows of a set follow it.
  const written = new Map<string, number>();
  for (const { k, step } of lines) {
    if (k !== "set.cap" && k !== "set.tool") continue;
    written.set(`${k} ${step}`, (written.get(`${k} ${step}`) ?? 0) + 1);
  }
  for (const line of lines) {
    if (line.k !== "set") continue;
    const caps = written.get(`set.cap ${line.n}`) ?? 0;
    const tools = written.get(`set.tool ${line.n}`) ?? 0;
    if (line.caps === caps && line.tools === tools) continue;
    const count = (value: unknown): number | string =>
      typeof value === "number" && Number.isFinite(value) ? value : "?";
    note(
      rowOf.get(line) ?? 0,
      `a settings line announces ${count(line.caps)} capabilities and ${count(line.tools)} tools, ${caps} and ${tools} have a line`,
    );
  }
  const turns = new Map<number, TrailLine[]>();
  for (const line of lines) {
    if (!isCount(line.turn)) continue;
    const own = turns.get(line.turn) ?? [];
    own.push(line);
    turns.set(line.turn, own);
  }
  return { path, lines, turns, findings };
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
        // One by one: a call takes only so many arguments.
        for (const finding of file.findings) findings.push(finding);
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

/** A time on this computer's clock, as `YYYY-MM-DD HH:MM:SS`. */
function localTime(d: Date): string {
  const two = (value: number): string => String(value).padStart(2, "0");
  return (
    `${String(d.getFullYear()).padStart(4, "0")}-${two(d.getMonth() + 1)}-${two(d.getDate())} ` +
    `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
  );
}

/** HH:MM is today, YYYY-MM-DD that day's midnight and YYYY-MM-DDTHH:MM that time, all on this
 *  computer's clock. For a midnight that the clock skips Date takes a time after it. Anything
 *  else is undefined. */
export function parseTimeBound(text: string, now: Date = new Date()): number | undefined {
  const full = /^[0-9]{2}:[0-9]{2}$/.test(text) ? `${localTime(now).slice(0, 10)}T${text}` : text;
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2})?$/.test(full)) return undefined;
  const time = new Date(full.length === 10 ? `${full}T00:00` : full);
  // Date moves a time that is not there: 31 February, or an hour that the clock skips.
  return localTime(time).startsWith(full.replace("T", " ")) ? time.getTime() : undefined;
}

function lineTime(line: TrailLine): number {
  return Date.parse(String(line.t));
}

/** The line's time on this computer's clock. */
function clockOf(line: TrailLine): string {
  return localTime(new Date(lineTime(line)));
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

/** The steps of this kind that have no end among these lines. */
function openOf(lines: readonly TrailLine[], kind: string): TrailLine[] {
  const ended = new Set(lines.filter((line) => line.k === `${kind}.end`).map((line) => line.step));
  return lines.filter((line) => line.k === kind && !ended.has(line.n));
}

/** How many calls each model had, by how they ended, and their tokens. A call is its
 *  `model.end` line, or its `model` line while it has no end. A name can hold a slash and
 *  no space, so a space tells the provider from the model. */
function modelText(calls: readonly TrailLine[]): string {
  const names = countNames(calls, (call) => {
    return `${String(call.prov)} ${String(call.model)} ${String(call.res ?? "without an end")}`;
  });
  const counts = (key: string) => calls.map((call) => call[key]).filter(isCount);
  // As a bigint, which is exact at every size.
  const sum = (...keys: string[]) =>
    keys.flatMap(counts).reduce((total, count) => total + BigInt(count), 0n);
  return `${calls.length} model calls (${names}; ${sum("in", "cached")} tokens in, ${sum("out")} out)`;
}

/** One `in.no` line: what arrived and became no turn, and why. */
function notTakenText(line: TrailLine): string {
  const job = typeof line.job === "string" ? ` ${line.job}` : "";
  return `not taken: ${String(line.org)}${job}, ${String(line.why)}`;
}

/** What these lines say of memory: the uses, whose memories they read, and what was kept back.
 *  The labels hold a space, which no agent's name does. */
function memoryText(lines: readonly TrailLine[]): string | undefined {
  const calls = lines.filter((line) => line.k === "mem");
  const reads = calls.filter((line) => ["search", "get", "list"].includes(String(line.op)));
  const steps = new Set(reads.map((line) => line.n));
  const rows = lines.filter((line) => line.k === "mem.row" && steps.has(line.step as number));
  const sum = (counted: readonly TrailLine[]): number =>
    counted.map((line) => line.rows).reduce((total: number, n) => total + (isCount(n) ? n : 0), 0);
  const read = sum(reads);
  const held = sum(lines.filter((line) => line.k === "mem.held"));
  const missing = read - rows.length;
  const how = countNames(calls, (line) =>
    line.res === "ok" ? String(line.op) : `${String(line.op)} ${String(line.res)}`,
  );
  const whose = [
    countNames(rows, (line) => {
      if (line.of === undefined) return "no owner";
      return line.of === line.agent ? "its own" : String(line.of);
    }),
    missing > 0 && `without a line ${missing}`,
  ];
  const parts = [
    how,
    read > 0 && `${read} read (${whose.filter(Boolean).join(", ")})`,
    held > 0 && `${held} held back`,
  ];
  const text = parts.filter(Boolean).join(", ");
  return text === "" ? undefined : `memory: ${text}`;
}

/** A step that belongs to no turn. A model call or a program that has an end is told there. */
function loneText(
  line: TrailLine,
  rows: ReadonlyMap<unknown, readonly TrailLine[]>,
  open: ReadonlySet<TrailLine>,
): string | undefined {
  const known = [line.host, line.port].filter((part) => part !== undefined).join(":");
  const place = line.unix === true ? "a local socket" : known;
  switch (line.k) {
    case "model":
    case "model.end":
      if (line.k === "model" && !open.has(line)) return undefined;
      return `outside a turn: ${modelText([line])}`;
    case "mem":
      return memoryText([line, ...(rows.get(line.n) ?? [])]);
    case "mem.held":
      return memoryText([line]);
    case "conn": {
      const why = line.err === undefined ? "" : ` failed (${String(line.err)})`;
      return `connection to ${place}${why}`;
    }
    case "req": {
      const to = place === "" && line.err === undefined ? "unknown host" : place;
      const words = [to, line.st, line.err].filter((word) => word !== undefined && word !== "");
      return `request ${String(line.m)}: ${words.join(" ")}`;
    }
    case "proc":
      return open.has(line) ? `program ${String(line.prog)}: open` : undefined;
    case "proc.end":
      return `program ${String(line.prog)}: ${String(line.res)}`;
    case "read":
      return `Google read ${String(line.op)}`;
    case "read.no":
      return `Google read ${String(line.op)}: ${String(line.why)}`;
    case "read.end":
      if (line.step !== undefined) return undefined;
      return `Google read ${String(line.op)} of an earlier question: ${String(line.res)}`;
  }
  return undefined;
}

/** "2 tools (read 2)", or with rows: "2 tools (calendar_events 2: 7 got, 5 for the model)". */
function toolText(ended: readonly TrailLine[]): string {
  const counts = new Map<string, { n: number; got: number; rows: number; has: boolean }>();
  const num = (value: unknown): number => (typeof value === "number" ? value : 0);
  for (const line of ended) {
    const name = String(line.name);
    const cur = counts.get(name) ?? { n: 0, got: 0, rows: 0, has: false };
    const has = typeof line.got === "number" || typeof line.rows === "number";
    counts.set(name, {
      n: cur.n + 1,
      got: cur.got + num(line.got),
      rows: cur.rows + num(line.rows),
      has: cur.has || has,
    });
  }
  const sep = [...counts.values()].some((t) => t.has) ? "; " : ", ";
  const text = [...counts].map(([name, t]) =>
    t.has ? `${name} ${t.n}: ${t.got} got, ${t.rows} for the model` : `${name} ${t.n}`,
  );
  return `${ended.length} tools (${text.join(sep)})`;
}

/** One turn with everything that names it, wherever it stands in the process's file. */
function turnText(
  file: TrailFile,
  turn: TrailLine,
  pathOf: (n: number) => string | undefined,
): string {
  const own = file.turns.get(turn.n as number) ?? [];
  const kind = (k: string): TrailLine[] => own.filter((line) => line.k === k);
  const ended = kind("tool.end");
  const open = openOf(own, "tool");
  const refused = kind("tool.no");
  const bits: string[] = [];
  if (ended.length > 0) bits.push(toolText(ended));
  if (refused.length > 0) bits.push(`${refused.length} not run (${countNames(refused)})`);
  if (open.length > 0) bits.push(`${open.length} without an end (${countNames(open)})`);
  const seen = [
    ...new Set(kind("tool").flatMap(({ file: n }) => (typeof n === "number" ? n : []))),
  ];
  if (seen.length > 0) {
    const names = seen.slice(0, 10).map((n) => {
      const path = pathOf(n);
      return path === undefined ? `file ${n}` : escaped(path);
    });
    const more = seen.length > 10 ? ` and ${seen.length - 10} more` : "";
    bits[bits.length - 1] += `; files: ${names.join(", ")}${more}`;
  }
  const reads = kind("read");
  if (reads.length > 0)
    bits.push(`${reads.length} Google reads (${countNames(reads, (line) => String(line.op))})`);
  const none = kind("read.no");
  if (none.length > 0)
    // Such a line can have come late, from an earlier question, and names no `read` line: it
    // says nothing of the reads counted before it.
    bits.push(
      `${none.length} refusals of this or an earlier question (${countNames(none, (line) => String(line.why))})`,
    );
  const calls = [...kind("model.end"), ...openOf(own, "model")];
  if (calls.length > 0) bits.push(modelText(calls));
  const requests = kind("req");
  if (requests.length > 0) {
    const place = (line: TrailLine) => (line.unix === true ? "local socket" : line.host);
    const names = countNames(requests, (line) => String(place(line) ?? line.err ?? "unknown host"));
    bits.push(`${requests.length} requests (${names})`);
  }
  const failed = kind("conn").filter((line) => line.err !== undefined);
  if (failed.length > 0) {
    const names = countNames(failed, (line) => String(line.host ?? "local socket"));
    bits.push(`${failed.length} connections failed (${names})`);
  }
  const programs = [...kind("proc.end"), ...openOf(own, "proc")];
  if (programs.length > 0) {
    const names = countNames(programs, (line) => String(line.prog));
    bits.push(`${programs.length} programs (${names})`);
  }
  const job = typeof turn.job === "string" ? ` ${turn.job}` : "";
  const memory = memoryText(own);
  if (memory !== undefined) bits.unshift(memory);
  const res = String(kind("turn.end")[0]?.res ?? "open");
  return `turn ${String(turn.org)}${job}: ${res}${bits.length > 0 ? ` — ${bits.join(", ")}` : ""}`;
}

/** One `set` line with the names that carry its step. Every part begins with its own word, and
 *  a recorded name holds no space and no comma, so two sets that were recorded whole read the
 *  same only when their recorded values are the same. When rows are missing it says how many are
 *  there; two sets that lost different rows can read the same. */
function settingsText(file: TrailFile, line: TrailLine): string {
  const list = (kind: string): string[] =>
    file.lines
      .filter((entry) => entry.k === kind && entry.step === line.n)
      .map((entry) => String(entry.name));
  const announced = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const text = (word: string, names: string[], count: number | undefined): string => {
    const named = names.length > 0 ? ` ${names.join(", ")}` : "";
    if (count === names.length) return `${word}${named}`;
    return `${word}${named} (${names.length} of ${count === undefined ? "?" : count} recorded)`;
  };
  const parts: string[] = [];
  if (typeof line.role === "string") parts.push(`role ${line.role}`);
  parts.push(`model ${String(line.prov)} ${String(line.model)}`);
  if (typeof line.think === "string") parts.push(`thinking ${line.think}`);
  const caps = list("set.cap");
  const capCount = announced(line.caps);
  // A set of no capabilities says nothing of them; one that lost rows says how many.
  if (capCount !== 0 || caps.length > 0) parts.push(text("capabilities", caps, capCount));
  const tools = list("set.tool");
  const toolCount = announced(line.tools);
  parts.push(toolCount === 0 && tools.length === 0 ? "no tools" : text("tools", tools, toolCount));
  return `session: ${parts.join(", ")}`;
}

/** How a process without a `stop` line stands. */
function endText(file: TrailFile): string {
  const start = file.lines.find((line) => line.k === "start");
  if (start === undefined) return "no stop line, and its start has no line";
  const { pid } = start;
  if (!isCount(pid)) return "no stop line, and its start names no process";
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return "ended without a stop line";
  }
  return `no stop line; a process ${pid} is running`;
}

/** What the report says of a line, or undefined when it has no line of its own there. */
function lineText(
  line: TrailLine,
  file: TrailFile,
  rows: ReadonlyMap<unknown, readonly TrailLine[]>,
  open: ReadonlySet<TrailLine>,
  settings: Set<string>,
  pathOf: (n: number) => string | undefined,
): string | undefined {
  switch (line.k) {
    case "start": {
      const parent = typeof line.parent === "string" ? `, parent ${line.parent}` : "";
      return `start, version ${String(line.ver)}, process ${String(line.pid)}${parent}`;
    }
    case "stop":
      return `stop, exit code ${String(line.rc)}`;
    case "turn":
      return turnText(file, line, pathOf);
    case "gap": {
      const steps = `${String(line.from)} to ${String(line.to)}`;
      return `hole: steps ${steps} have no line (${String(line.why)})`;
    }
    case "in.no":
      // A line of its own, also when it falls inside a turn's time.
      return notTakenText(line);
    case "set": {
      // Each description once in this report, whichever process wrote the line.
      const text = settingsText(file, line);
      if (settings.has(text)) return undefined;
      settings.add(text);
      return text;
    }
  }
  return line.turn === undefined ? loneText(line, rows, open) : undefined;
}

/** The report for a person. Without a time range it also says how each process stands whose
 *  file has a whole line and no stop line. */
export function formatReport(read: AuditRead, from = -Infinity, to = Infinity): string[] {
  const out: string[] = [];
  const settings = new Set<string>();
  for (const file of read.files) {
    const within = file.lines.filter((line) => !(lineTime(line) < from || lineTime(line) > to));
    // Outside a turn, one that begins in the time range and ends after it is told as open.
    const open = new Set(["model", "proc"].flatMap((kind) => openOf(within, kind)));
    // From the whole file: a use at the end of the time range can have rows after it.
    const rows = new Map<unknown, TrailLine[]>();
    for (const line of file.lines) {
      if (line.k !== "mem.row") continue;
      const same = rows.get(line.step);
      if (same === undefined) rows.set(line.step, [line]);
      else same.push(line);
    }
    let paths: Map<number, string> | undefined;
    const pathOf = (n: number): string | undefined => {
      paths ??= readPaths(file.path);
      return paths.get(n);
    };
    // The run of connections and requests that the report is in: an equal one is counted where
    // the first was told.
    const run = new Map<string, { at: number; said: string; count: number }>();
    for (const line of within) {
      const text = lineText(line, file, rows, open, settings, pathOf);
      if (text === undefined) continue;
      const folds = line.k === "conn" || line.k === "req";
      if (!folds) run.clear();
      const first = run.get(text);
      if (first !== undefined) {
        first.count += 1;
        out[first.at] = `${first.said}, ${first.count} times until ${clockOf(line)}`;
        continue;
      }
      const said = `${clockOf(line)} ${text}`;
      if (folds) run.set(text, { at: out.length, said, count: 1 });
      out.push(said);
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
  out.push("What a program does that a tool starts is not recorded.");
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
