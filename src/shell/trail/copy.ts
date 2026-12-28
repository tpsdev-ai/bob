// copy.ts — `bob audit <agent> --copy <folder>`: keep this machine's copy of the trail
// and say what changed in `folder` since the last copy.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { AGENT_NAME } from "../agent-name.js";
import { auditTrail, type Finding } from "./audit.js";
import { trailBase } from "./record.js";

const MONTH = /^[0-9]{4}-[0-9]{2}$/;
const FILE = /^[0-9a-f]{16}\.jsonl$/;

export interface CopyOptions {
  agent: string;
  folder: string;
  home?: string;
  write?: (text: string) => void;
}

/** The month folders of one folder, in name order. */
function months(path: string): string[] {
  try {
    return readdirSync(path)
      .filter((name) => MONTH.test(name))
      .sort();
  } catch {
    return [];
  }
}

/** The whole file, or undefined when it is no regular file or cannot be read. */
function readWhole(path: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    return readFileSync(fd);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

type CopyRead = { kind: "none" } | { kind: "error" } | { kind: "data"; data: Buffer };

/** The copy's bytes, or that there is none, or that one is there but cannot be read. */
function readCopy(path: string): CopyRead {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "none" } : { kind: "error" };
  }
  try {
    if (!fstatSync(fd).isFile()) return { kind: "error" };
    return { kind: "data", data: readFileSync(fd) };
  } catch {
    return { kind: "error" };
  } finally {
    closeSync(fd);
  }
}

function countLines(data: Buffer): number {
  let lines = 0;
  for (const byte of data) if (byte === 0x0a) lines += 1;
  return lines;
}

/** Write the copy in one step: a temporary name in the same folder, then a rename. */
function writeCopy(path: string, data: Buffer): void {
  const folder = dirname(path);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!lstatSync(folder).isDirectory()) throw new Error("not a folder");
  const temp = join(
    folder,
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      let at = 0;
      while (at < data.length) at += writeSync(fd, data, at, data.length - at);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {}
    throw err;
  }
}

/** Run `bob audit <agent> --copy <folder>`. Returns the exit code. */
export function runAuditCopy(opts: CopyOptions): number {
  const write = opts.write ?? ((text: string) => process.stdout.write(`${text}\n`));
  if (!AGENT_NAME.test(opts.agent)) {
    write(`bob audit: '${opts.agent}' is not a valid agent name`);
    return 2;
  }
  try {
    if (!lstatSync(opts.folder).isDirectory()) throw new Error("not a folder");
  } catch {
    write(`bob audit: '${opts.folder}' is not a folder`);
    return 2;
  }
  const root = join(trailBase(opts.home), opts.agent);
  const findings: Finding[] = [];
  const note = (file: string, message: string): void => {
    findings.push({ file, message, fatal: true });
  };
  const seen = new Set<string>();
  const unreadable = new Set<string>();
  const present: string[] = [];
  let lines = 0;
  let files = 0;
  for (const month of months(opts.folder)) {
    const source = join(opts.folder, month);
    let names: string[];
    try {
      if (!lstatSync(source).isDirectory()) throw new Error("not a folder");
      names = readdirSync(source)
        .filter((name) => FILE.test(name))
        .sort();
    } catch {
      unreadable.add(month);
      note(join(root, month), "cannot be read");
      continue;
    }
    for (const name of names) {
      seen.add(`${month}/${name}`);
      const copyPath = join(root, month, name);
      const data = readWhole(join(source, name));
      if (data === undefined) {
        note(copyPath, "cannot be read");
        continue;
      }
      // A last line without its end is not taken: the agent may be writing it.
      const whole = data.subarray(0, data.lastIndexOf(0x0a) + 1);
      const copy = readCopy(copyPath);
      if (copy.kind === "error") {
        note(copyPath, "cannot be read");
        continue;
      }
      if (copy.kind === "none") {
        try {
          writeCopy(copyPath, whole);
        } catch {
          note(copyPath, "cannot be written");
          continue;
        }
        const added = countLines(whole);
        lines += added;
        if (added > 0) files += 1;
        continue;
      }
      if (!whole.subarray(0, copy.data.length).equals(copy.data)) {
        note(copyPath, "changed since the last copy");
        continue;
      }
      if (whole.length === copy.data.length) continue;
      try {
        writeCopy(copyPath, whole);
      } catch {
        note(copyPath, "cannot be written");
        continue;
      }
      const added = countLines(whole.subarray(copy.data.length));
      lines += added;
      if (added > 0) files += 1;
    }
  }
  for (const month of months(root)) {
    let names: string[];
    try {
      names = readdirSync(join(root, month))
        .filter((name) => FILE.test(name))
        .sort();
    } catch {
      continue;
    }
    for (const name of names) {
      present.push(`${month}/${name}`);
      if (!unreadable.has(month) && !seen.has(`${month}/${name}`))
        note(join(root, month, name), "gone since the last copy");
    }
  }
  if (seen.size === 0 && present.length === 0 && findings.length === 0) {
    write(`There is no trail for ${opts.agent} in ${opts.folder}.`);
    return 1;
  }
  // A fault in the lines of the copy is a fault here too.
  for (const finding of auditTrail(opts.agent, opts.home).findings)
    if (finding.fatal) findings.push(finding);
  for (const { file, row, message } of findings)
    write(`${file}${row === undefined ? "" : `:${row}`}: ${message}`);
  write(`copied ${lines} new line(s) from ${files} file(s)`);
  return findings.length === 0 ? 0 : 1;
}
