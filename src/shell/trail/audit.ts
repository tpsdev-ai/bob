// audit.ts — `bob audit <agent>`: read the trail, check the chain, and say in
// plain words what an agent did (bob#625, step A).

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface TrailLine {
  v?: unknown;
  agent?: unknown;
  boot?: unknown;
  n?: unknown;
  t?: unknown;
  mt?: unknown;
  turn?: unknown;
  step?: unknown;
  k?: unknown;
  h?: unknown;
  [key: string]: unknown;
}

export interface TrailFile {
  path: string;
  boot: string;
  month: string;
  lines: TrailLine[];
  /** Set when the file's last line is not valid JSON. */
  truncated: string | undefined;
}

export interface Finding {
  file: string;
  n?: number;
  kind?: string;
  message: string;
  /** false only for a report that does not break the chain (a half line). */
  fatal?: boolean;
}

export interface AuditRead {
  files: TrailFile[];
  findings: Finding[];
  lineCount: number;
}

const HASH_TAIL = /,"h":"([0-9a-f]{64})"\}$/;

function monthDirs(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^[0-9]{4}-[0-9]{2}$/.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** Read every month file of one agent, oldest month first. */
export function readTrail(agent: string, home?: string): TrailFile[] {
  const root = join(home ?? homedir(), ".bob", "trail", agent);
  const out: TrailFile[] = [];
  for (const month of monthDirs(root)) {
    const dir = join(root, month);
    let names: string[];
    try {
      names = readdirSync(dir)
        .filter((name) => name.endsWith(".jsonl"))
        .sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      const boot = name.slice(0, -".jsonl".length);
      let raw: string;
      try {
        raw = readFileSync(path, "utf8");
      } catch {
        continue;
      }
      if (raw.length === 0) continue;
      const parts = raw.split("\n");
      const last = parts[parts.length - 1] ?? "";
      const truncated = last.length > 0 ? last : undefined;
      if (truncated !== undefined) parts.pop();
      const lines: TrailLine[] = [];
      for (const text of parts) {
        if (text.length === 0) continue;
        try {
          const parsed = JSON.parse(text) as TrailLine;
          // Keep the exact bytes for the chain check, without showing `raw` in --json.
          Object.defineProperty(parsed, "raw", { value: text, enumerable: false });
          lines.push(parsed);
        } catch {
          // A malformed interior line is a changed line, reported by the chain
          // check; keep reading so the finding names it.
          lines.push({ raw: text });
        }
      }
      out.push({ path, boot, month, lines, truncated });
    }
  }
  return out;
}

function chainOf(file: TrailFile): Finding[] {
  const findings: Finding[] = [];
  let prev = "";
  let expectedN: number | undefined;
  let sawStop = false;
  file.lines.forEach((line, index) => {
    const n = typeof line.n === "number" ? line.n : undefined;
    const kind = typeof line.k === "string" ? line.k : undefined;
    if (sawStop) {
      findings.push({ file: file.path, n, kind, message: "added line after stop" });
      return;
    }
    const rawText = typeof line.raw === "string" ? line.raw : JSON.stringify(line);
    const tail = HASH_TAIL.exec(rawText);
    if (tail === null || typeof line.h !== "string") {
      findings.push({ file: file.path, n, kind, message: "changed line (no hash)" });
      prev = typeof line.h === "string" ? line.h : "";
      return;
    }
    const stored = tail[1];
    const body = `${rawText.slice(0, tail.index)}}`;
    const expected = createHash("sha256").update(prev).update(body).digest("hex");
    if (stored !== expected || line.h !== stored) {
      findings.push({ file: file.path, n, kind, message: "changed line (hash mismatch)" });
    }
    prev = stored;
    if (expectedN !== undefined && n !== undefined && n !== expectedN) {
      findings.push({
        file: file.path,
        n,
        kind,
        message: `removed or added line (expected n ${expectedN})`,
      });
    }
    if (n !== undefined) expectedN = n + 1;
    if (kind === "stop") sawStop = true;
    void index;
  });
  return findings;
}

/** Read, chain-check and join a boot's files. */
export function auditTrail(agent: string, home?: string): AuditRead {
  const files = readTrail(agent, home);
  const findings: Finding[] = [];
  let lineCount = 0;
  for (const file of files) {
    findings.push(...chainOf(file));
    lineCount += file.lines.length;
  }
  // A truncated tail is only reported when its process is gone: a live process
  // may be between write pieces.
  for (const file of files) {
    if (file.truncated === undefined) continue;
    if (processGone(file)) {
      findings.push({
        file: file.path,
        message: "half a line at the end (not a chain error)",
        fatal: false,
      });
    }
  }
  for (const file of files) {
    for (const line of file.lines) {
      if (line.k !== "gap") continue;
      const from = line.from;
      const to = line.to;
      findings.push({
        file: file.path,
        ...(typeof line.n === "number" ? { n: line.n } : {}),
        kind: "gap",
        message: `hole: steps ${String(from)}-${String(to)} were not written (${String(line.why)})`,
      });
    }
  }
  return { files, findings, lineCount };
}

function startLine(file: TrailFile): TrailLine | undefined {
  return file.lines.find((line) => line.k === "start");
}

/** True when the file's start names a pid that is no longer running. */
export function processGone(file: TrailFile): boolean {
  const pid = startLine(file)?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "EPERM";
  }
}

export interface AuditOptions {
  agent: string;
  home?: string;
  from?: string;
  to?: string;
  turn?: number;
  json?: boolean;
  check?: boolean;
  now?: Date;
  write?: (text: string) => void;
}

/** HH:MM means today in local time; anything else is an ISO time. */
export function parseTimeBound(text: string, now: Date = new Date()): number | undefined {
  const hhmm = /^([0-9]{2}):([0-9]{2})$/.exec(text);
  if (hhmm !== null) {
    const d = new Date(now);
    d.setHours(Number(hhmm[1]), Number(hhmm[2]), 0, 0);
    return d.getTime();
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function lineTime(line: TrailLine): number {
  if (typeof line.t !== "string") return 0;
  const parsed = Date.parse(line.t);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function selected(line: TrailLine, from?: number, to?: number, turn?: number): boolean {
  if (turn !== undefined) {
    const refs = [line.turn, line.step, line.n];
    if (!refs.includes(turn)) return false;
  }
  const t = lineTime(line);
  if (from !== undefined && t < from) return false;
  if (to !== undefined && t > to) return false;
  return true;
}

function clock(line: TrailLine): string {
  return typeof line.t === "string" ? line.t.slice(11, 19) : "??:??:??";
}

function nameOf(line: TrailLine): string {
  return typeof line.name === "string" ? line.name : "unlisted";
}

/** The human report. */
export function formatReport(read: AuditRead, opts: Partial<AuditOptions> = {}): string[] {
  const from = opts.from === undefined ? undefined : parseTimeBound(opts.from, opts.now);
  const to = opts.to === undefined ? undefined : parseTimeBound(opts.to, opts.now);
  const lines = read.files
    .flatMap((file) => file.lines)
    .filter((line) => selected(line, from, to, opts.turn));
  const out: string[] = [];

  const turns = lines.filter((line) => line.k === "turn");
  for (const turn of turns) {
    const n = typeof turn.n === "number" ? turn.n : undefined;
    const end = lines.find((line) => line.k === "turn.end" && line.turn === n);
    const org = typeof turn.org === "string" ? turn.org : "other";
    const res = typeof end?.res === "string" ? end.res : "open";
    const tools = lines.filter((line) => line.k === "tool.end" && line.turn === n);
    const refused = lines.filter((line) => line.k === "tool.no" && line.turn === n);
    const ended = new Set(tools.map((line) => line.step));
    const openTools = lines.filter(
      (line) => line.k === "tool" && line.turn === n && !ended.has(line.n),
    );
    const counts = new Map<string, number>();
    for (const tool of tools) counts.set(nameOf(tool), (counts.get(nameOf(tool)) ?? 0) + 1);
    const toolText = [...counts].map(([name, count]) => `${name} ${count}`).join(", ");
    const refusedNames = refused.map(nameOf);
    const parts = [`${clock(turn)} ${org}`];
    parts.push(res === "ok" ? "ok" : res);
    if (tools.length > 0 || refused.length > 0 || openTools.length > 0) {
      const bits: string[] = [];
      if (toolText.length > 0) bits.push(`${tools.length} tools (${toolText})`);
      if (refused.length > 0) bits.push(`${refused.length} refused (${refusedNames.join(", ")})`);
      if (openTools.length > 0) bits.push(`open tool ${openTools.map(nameOf).join(", ")}`);
      parts.push(`— ${bits.join(", ")}`);
    }
    out.push(parts.join(" "));
  }

  for (const line of lines) {
    if (line.k === "start") {
      const parent = typeof line.parent === "string" ? ` parent ${line.parent}` : "";
      out.push(`${clock(line)} start pid ${String(line.pid)} ver ${String(line.ver)}${parent}`);
    } else if (line.k === "stop") {
      out.push(`${clock(line)} stop rc ${String(line.rc)}`);
    } else if (line.k === "gap") {
      out.push(
        `${clock(line)} hole: steps ${String(line.from)}-${String(line.to)} not written (${String(line.why)})`,
      );
    }
  }

  // One line per boot that is gone without a stop line.
  const boots = new Map<string, { file: TrailFile; hasStop: boolean; lines: TrailLine[] }>();
  for (const file of read.files) {
    const boot = file.boot;
    const entry = boots.get(boot) ?? { file, hasStop: false, lines: [] };
    entry.file = file;
    entry.lines.push(...file.lines);
    entry.hasStop ||= file.lines.some((line) => line.k === "stop");
    boots.set(boot, entry);
  }
  for (const [boot, entry] of boots) {
    if (entry.hasStop) continue;
    if (!processGone(entry.file)) continue;
    const start = entry.lines.find((line) => line.k === "start");
    out.push(`${start ? clock(start) : "????"} boot ${boot} ended without a stop line`);
  }

  out.push(`${read.lineCount} lines.`);
  out.push(
    read.findings.some((f) => f.fatal !== false)
      ? `chain broken: ${read.findings.filter((f) => f.fatal !== false).length} finding(s).`
      : "chain whole.",
  );
  out.push(
    "Not recorded yet: arrivals, model calls, requests, programs, memory, files; the lookups of a talk.",
  );
  out.push("The agent's own account writes this file.");
  return out;
}

/** Run `bob audit`; returns the process exit code. */
export function runAudit(opts: AuditOptions): number {
  const write = opts.write ?? ((text: string) => process.stdout.write(`${text}\n`));
  const read = auditTrail(opts.agent, opts.home);
  if (opts.check === true) {
    for (const finding of read.findings) {
      const where = finding.n === undefined ? finding.file : `${finding.file}:${finding.n}`;
      write(`${where}: ${finding.message}`);
    }
    return read.findings.some((f) => f.fatal !== false) ? 1 : 0;
  }
  if (opts.json === true) {
    const from = opts.from === undefined ? undefined : parseTimeBound(opts.from, opts.now);
    const to = opts.to === undefined ? undefined : parseTimeBound(opts.to, opts.now);
    const lines = read.files
      .flatMap((file) => file.lines)
      .filter((line) => selected(line, from, to, opts.turn));
    write(JSON.stringify(lines));
    return 0;
  }
  for (const text of formatReport(read, opts)) write(text);
  return 0;
}
