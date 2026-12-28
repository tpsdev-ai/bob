// audit.ts — `bob audit <agent>`: read the trail, check the chain, and say in
// plain words what an agent did (bob#625, step A).

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_NAME } from "../agent-name.js";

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

function monthDirs(root: string): { months: string[]; findings: Finding[] } {
  try {
    return {
      months: readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^[0-9]{4}-[0-9]{2}$/.test(e.name))
        .map((e) => e.name)
        .sort(),
      findings: [],
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { months: [], findings: [] };
    return {
      months: [],
      findings: [{ file: root, message: "folder cannot be read", fatal: true }],
    };
  }
}

/** Read every month file of one agent, oldest month first. */
export function readTrailWithFindings(
  agent: string,
  home?: string,
): { files: TrailFile[]; findings: Finding[] } {
  const root = join(home ?? homedir(), ".bob", "trail", agent);
  const out: TrailFile[] = [];
  const findings: Finding[] = [];
  const { months, findings: rootFindings } = monthDirs(root);
  findings.push(...rootFindings);
  for (const month of months) {
    const dir = join(root, month);
    let names: string[];
    try {
      names = readdirSync(dir)
        .filter((name) => name.endsWith(".jsonl"))
        .sort();
    } catch {
      findings.push({ file: dir, message: "folder cannot be read", fatal: true });
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      const boot = name.slice(0, -".jsonl".length);
      let raw: string;
      try {
        raw = readFileSync(path, "utf8");
      } catch {
        findings.push({ file: path, message: "file cannot be read", fatal: true });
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
  return { files: out, findings };
}

/** Read every month file of one agent, oldest month first. */
export function readTrail(agent: string, home?: string): TrailFile[] {
  return readTrailWithFindings(agent, home).files;
}

function gapCoverage(file: TrailFile): Set<number> {
  const covered = new Set<number>();
  for (const line of file.lines) {
    if (line.k !== "gap") continue;
    const from = typeof line.from === "number" ? line.from : undefined;
    const to = typeof line.to === "number" ? line.to : undefined;
    if (from === undefined || to === undefined || to < from) continue;
    // A gap is a range of steps; keep the set small even on a damaged file.
    for (let n = from; n <= to && n < from + 10_000; n++) covered.add(n);
  }
  return covered;
}

function chainOf(file: TrailFile): Finding[] {
  const findings: Finding[] = [];
  const covered = gapCoverage(file);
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
      // A torn row at the end of a short write is explained by the gap after
      // it: only the hole is reported. The recorder chained the gap to the
      // last whole line, so `prev` stays as it is. Our recorder only writes a
      // row that starts with `{"v":1,`; anything else is a changed line.
      const explained = file.lines[index + 1]?.k === "gap" && rawText.startsWith('{"v":1,');
      if (!explained) {
        findings.push({ file: file.path, n, kind, message: "changed line (no hash)" });
        prev = typeof line.h === "string" ? line.h : "";
      }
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
      // A gap explains its own hole: only the hole is reported, not also a
      // removed or added line.
      let explained = n > expectedN;
      if (explained) for (let x = expectedN; x < n; x++) if (!covered.has(x)) explained = false;
      if (!explained)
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
  const { files, findings: readFindings } = readTrailWithFindings(agent, home);
  const findings: Finding[] = [...readFindings];
  let lineCount = 0;
  for (const file of files) {
    findings.push(...chainOf(file));
    lineCount += file.lines.length;
  }
  const boots = bootGroups(files);
  // R18: between two files of one boot the numbers must go on. The oldest month
  // may be missing (deleted after 13 months), so only the join is checked.
  for (const entry of boots.values()) {
    const covered = new Set<number>();
    for (const file of entry.files) for (const n of gapCoverage(file)) covered.add(n);
    for (let i = 1; i < entry.files.length; i++) {
      const before = entry.files[i - 1];
      const after = entry.files[i];
      const last = lastNumber(before);
      const first = firstNumber(after);
      if (last === undefined || first === undefined) continue;
      if (first === last + 1) continue;
      let explained = first > last + 1;
      if (explained) for (let x = last + 1; x < first; x++) if (!covered.has(x)) explained = false;
      if (!explained) {
        findings.push({
          file: after.path,
          n: first,
          message: `numbers do not continue between files (previous file ended at n ${last})`,
        });
      }
    }
  }
  // R21: bytes without a line end after `stop` are a finding; before a stop,
  // from a process that is gone, they stay a remark. A live process may be
  // between write pieces.
  for (const file of files) {
    if (file.truncated === undefined) continue;
    const entry = boots.get(file.boot);
    const hasStop = entry?.files.some((f) => f.lines.some((line) => line.k === "stop")) === true;
    if (hasStop) {
      findings.push({
        file: file.path,
        message: "bytes after stop without a line end",
        fatal: true,
      });
      continue;
    }
    if (entry !== undefined && bootGone(entry.files)) {
      findings.push({
        file: file.path,
        message: "half a line at the end (not a chain error)",
        fatal: false,
      });
    }
  }
  // bob#625 step B: a model call that was still open when its process ended.
  for (const entry of boots.values()) {
    const bootLines = entry.files.flatMap((file) => file.lines);
    if (bootLines.some((line) => line.k === "stop")) continue;
    if (!bootGone(entry.files)) continue;
    const ended = new Set(
      bootLines.filter((line) => line.k === "model.end").map((line) => line.step),
    );
    for (const line of bootLines) {
      if (line.k !== "model" || ended.has(line.n)) continue;
      findings.push({
        file: entry.files[0]?.path ?? "",
        ...(typeof line.n === "number" ? { n: line.n } : {}),
        kind: "model",
        message: "open model call (no model.end)",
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

function bootGroups(files: TrailFile[]): Map<string, { files: TrailFile[] }> {
  const boots = new Map<string, { files: TrailFile[] }>();
  for (const file of files) {
    const entry = boots.get(file.boot) ?? { files: [] };
    entry.files.push(file);
    boots.set(file.boot, entry);
  }
  return boots;
}

function firstNumber(file: TrailFile): number | undefined {
  const n = file.lines.find((line) => typeof line.n === "number")?.n;
  return typeof n === "number" ? n : undefined;
}

function lastNumber(file: TrailFile): number | undefined {
  for (let i = file.lines.length - 1; i >= 0; i--) {
    const n = file.lines[i].n;
    if (typeof n === "number") return n;
  }
  return undefined;
}

function bootStart(files: TrailFile[]): TrailLine | undefined {
  for (const file of files) {
    const start = file.lines.find((line) => line.k === "start");
    if (start !== undefined) return start;
  }
  return undefined;
}

/** True when a boot's start names a pid that is no longer running. */
export function bootGone(files: TrailFile[]): boolean {
  const pid = bootStart(files)?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "EPERM";
  }
}

/** True when the ONE file's start names a pid that is no longer running. */
export function processGone(file: TrailFile): boolean {
  return bootGone([file]);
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

/** The tokens the server reported for these calls. pi's `input` counts only
 *  new tokens; the cached ones are reported with `cacheRead` and summed apart. */
function tokenText(ends: TrailLine[]): string {
  let tin: number | undefined;
  let tout: number | undefined;
  let cached: number | undefined;
  for (const end of ends) {
    if (typeof end.in === "number") tin = (tin ?? 0) + end.in;
    if (typeof end.out === "number") tout = (tout ?? 0) + end.out;
    if (typeof end.cached === "number") cached = (cached ?? 0) + end.cached;
  }
  const bits: string[] = [];
  if (tin !== undefined) bits.push(`${tin} new in`);
  if (tout !== undefined) bits.push(`${tout} out`);
  if (cached !== undefined) bits.push(`${cached} cached`);
  return bits.length > 0 ? bits.join(", ") : "tokens not reported";
}

/** The providers these model lines name, each with its count, as the tools are counted. */
function providerText(models: TrailLine[]): string {
  const counts = new Map<string, number>();
  for (const model of models) {
    const key = `${String(model.prov)}/${String(model.model)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => `${name} ${count}`).join(", ");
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

  // R15: turn, turn.end, tool, tool.end and tool.no are paired within ONE boot.
  // Every process starts at 1, so two processes' numbers do not name each other.
  const boots = bootGroups(read.files);
  for (const entry of boots.values()) {
    const bootLines = entry.files.flatMap((file) => file.lines);
    const turns = bootLines.filter(
      (line) => line.k === "turn" && selected(line, from, to, opts.turn),
    );
    for (const turn of turns) {
      const n = typeof turn.n === "number" ? turn.n : undefined;
      const end = bootLines.find((line) => line.k === "turn.end" && line.turn === n);
      const org = typeof turn.org === "string" ? turn.org : "other";
      const res = typeof end?.res === "string" ? end.res : "open";
      const tools = bootLines.filter((line) => line.k === "tool.end" && line.turn === n);
      const refused = bootLines.filter((line) => line.k === "tool.no" && line.turn === n);
      const ended = new Set(tools.map((line) => line.step));
      const openTools = bootLines.filter(
        (line) => line.k === "tool" && line.turn === n && !ended.has(line.n),
      );
      const counts = new Map<string, number>();
      for (const tool of tools) counts.set(nameOf(tool), (counts.get(nameOf(tool)) ?? 0) + 1);
      const toolText = [...counts].map(([name, count]) => `${name} ${count}`).join(", ");
      const refusedNames = refused.map(nameOf);
      // bob#625 step B: the models, tokens and routes this turn used.
      const models = bootLines.filter((line) => line.k === "model" && line.turn === n);
      const ends = bootLines.filter((line) => line.k === "model.end" && line.turn === n);
      const endedModels = new Set(ends.map((line) => line.step));
      const openModels = models.filter((line) => !endedModels.has(line.n));
      const routes = bootLines.filter((line) => line.k === "route" && line.turn === n);
      const parts = [`${clock(turn)} ${org}`];
      parts.push(res === "ok" ? "ok" : res);
      if (models.length > 0) {
        let ttft: number | undefined;
        for (const end of ends) {
          if (ttft === undefined && typeof end.ttft === "number") ttft = end.ttft;
        }
        const bits = [`${models.length} model calls (${providerText(models)})`, tokenText(ends)];
        if (ttft !== undefined) bits.push(`first token ${ttft}ms`);
        if (openModels.length > 0) bits.push(`open model ${openModels.length}`);
        parts.push(`— ${bits.join(", ")}`);
      }
      if (routes.length > 0) {
        const changes = routes.map((line) => `${String(line.used)} (${String(line.why)})`);
        parts.push(`— route ${changes.join(", ")}`);
      }
      if (tools.length > 0 || refused.length > 0 || openTools.length > 0) {
        const bits: string[] = [];
        if (toolText.length > 0) bits.push(`${tools.length} tools (${toolText})`);
        if (refused.length > 0) bits.push(`${refused.length} refused (${refusedNames.join(", ")})`);
        if (openTools.length > 0) bits.push(`open tool ${openTools.map(nameOf).join(", ")}`);
        parts.push(`— ${bits.join(", ")}`);
      }
      out.push(parts.join(" "));
    }
  }

  // bob#625 step B: model calls that belong to no turn (a summary while idle).
  const outside = lines.filter((line) => line.k === "model" && line.turn === undefined);
  if (outside.length > 0) {
    const steps = new Set(outside.map((line) => line.n));
    const outsideEnds = lines.filter(
      (line) => line.k === "model.end" && line.turn === undefined && steps.has(line.step),
    );
    const done = new Set(outsideEnds.map((line) => line.step));
    const open = outside.filter((line) => !done.has(line.n)).length;
    const openText = open > 0 ? `, ${open} open` : "";
    out.push(
      `${outside.length} model call(s) outside a turn: ${tokenText(outsideEnds)}${openText}.`,
    );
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

  // One line per boot that is gone without a stop line. The start and its pid
  // may be in another file of the same boot (the month changed). A filtered
  // report says nothing about a boot beyond the lines it selected.
  for (const entry of from === undefined && to === undefined && opts.turn === undefined
    ? boots.values()
    : []) {
    const bootLines = entry.files.flatMap((file) => file.lines);
    if (bootLines.some((line) => line.k === "stop")) continue;
    if (!bootGone(entry.files)) continue;
    const start = bootLines.find((line) => line.k === "start");
    out.push(
      `${start ? clock(start) : "????"} boot ${entry.files[0]?.boot ?? "?"} ended without a stop line`,
    );
    const endedModels = new Set(
      bootLines.filter((line) => line.k === "model.end").map((line) => line.step),
    );
    const openModels = bootLines.filter((line) => line.k === "model" && !endedModels.has(line.n));
    if (openModels.length > 0)
      out.push(`${openModels.length} model call(s) were still open when the process ended.`);
  }

  out.push(`${read.lineCount} lines in the files.`);
  // bob#625 step B: what arrived and was not taken, grouped by origin and reason.
  const arrivals = lines.filter((line) => line.k === "in");
  if (arrivals.length === 0) {
    out.push("no arrivals in these files.");
  } else {
    const notTaken = arrivals.filter((line) => line.state !== "taken");
    if (notTaken.length === 0) {
      out.push("every arrival was taken.");
    } else {
      const groups = new Map<string, number>();
      for (const line of notTaken) {
        const key = `${String(line.org)} ${String(line.why)}`;
        groups.set(key, (groups.get(key) ?? 0) + 1);
      }
      const text = [...groups].map(([key, count]) => `${key} ${count}`).join(", ");
      out.push(`${notTaken.length} arrival(s) not taken: ${text}.`);
    }
  }
  out.push(
    read.findings.some((f) => f.fatal !== false)
      ? `chain broken: ${read.findings.filter((f) => f.fatal !== false).length} finding(s).`
      : "chain whole.",
  );
  out.push("Still missing: requests, programs, memory, files; the lookups of a talk.");
  out.push("The agent's own account writes this file.");
  return out;
}

/** Run `bob audit`; returns the process exit code. */
export function runAudit(opts: AuditOptions): number {
  const write = opts.write ?? ((text: string) => process.stdout.write(`${text}\n`));
  if (!AGENT_NAME.test(opts.agent)) {
    write(`bob audit: '${opts.agent}' is not a valid agent name`);
    return 2;
  }
  const from = opts.from === undefined ? undefined : parseTimeBound(opts.from, opts.now);
  const to = opts.to === undefined ? undefined : parseTimeBound(opts.to, opts.now);
  if (opts.from !== undefined && from === undefined) {
    write(`bob audit: --from '${opts.from}' is not a time I can read`);
    return 2;
  }
  if (opts.to !== undefined && to === undefined) {
    write(`bob audit: --to '${opts.to}' is not a time I can read`);
    return 2;
  }
  const read = auditTrail(opts.agent, opts.home);
  if (opts.check === true) {
    for (const finding of read.findings) {
      const where = finding.n === undefined ? finding.file : `${finding.file}:${finding.n}`;
      write(`${where}: ${finding.message}`);
    }
    return read.findings.some((f) => f.fatal !== false) ? 1 : 0;
  }
  if (opts.json === true) {
    const lines = read.files
      .flatMap((file) => file.lines)
      .filter((line) => selected(line, from, to, opts.turn));
    write(JSON.stringify(lines));
    return 0;
  }
  for (const text of formatReport(read, opts)) write(text);
  return 0;
}
