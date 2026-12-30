// copy.ts — `bob audit <agent> --copy <folder>`, for a second machine: `folder` holds the
// agent's trail as it was fetched just now, and this machine's own trail folder the copy that
// bob took the last time. Each copy must still be the beginning of its file. Then bob takes
// the new whole lines. This finds what the trail cannot notice by itself: lines that were cut
// from the end (apart from those that a `set` line announces), a file that is gone, and one
// that was written anew.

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
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { AGENT_NAME } from "../agent-name.js";
import { auditTrail, type Finding } from "./audit.js";
import { trailBase } from "./record.js";

const MONTH = /^[0-9]{4}-[0-9]{2}$/;
const FILE = /^[0-9a-f]{16}\.jsonl$/;

export interface CopyOptions {
  agent: string;
  /** Holds `<YYYY-MM>/<boot>.jsonl`, as the agent's own trail folder does. */
  folder: string;
  home?: string;
  write?: (text: string) => void;
}

/** What a folder holds, and nothing when it is not there. Throws for a link and for
 *  everything else that is no folder that can be read. */
function entries(path: string): string[] {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return [];
  if (!stat.isDirectory()) throw new Error("no folder");
  return readdirSync(path);
}

/** The trail files below `root` as `<YYYY-MM>/<boot>.jsonl`; other names are passed over. The
 *  path of a month that cannot be read goes into `unreadable`. */
function trailFiles(root: string, names: string[], unreadable: Set<string>): Set<string> {
  const files = new Set<string>();
  for (const month of names.filter((name) => MONTH.test(name))) {
    try {
      for (const name of entries(join(root, month)))
        if (FILE.test(name)) files.add(`${month}/${name}`);
    } catch {
      unreadable.add(join(root, month));
    }
  }
  return files;
}

/** The bytes of a regular file. Throws for a link and for everything else that is none. */
function bytesOf(path: string): Buffer {
  // Without O_NONBLOCK a named pipe would hold the call until something writes to it.
  const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;
  const fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("no regular file");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Write a copy under another name and rename it, so that it is never there in part. */
function writeCopy(path: string, data: Buffer): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Run `bob audit <agent> --copy <folder>`. Returns the exit code: 1 with any finding. */
export function runAuditCopy({ agent, folder, home, write = console.log }: CopyOptions): number {
  if (!AGENT_NAME.test(agent)) {
    write(`bob audit: '${agent}' is not a valid agent name`);
    return 2;
  }
  const base = trailBase(home);
  const root = join(base, agent);
  const unreadable = new Set<string>();
  let fetched: Set<string>;
  try {
    fetched = trailFiles(folder, readdirSync(folder), unreadable);
  } catch {
    write(`bob audit: '${folder}' is not a folder that I can read`);
    return 2;
  }
  let copied: Set<string>;
  try {
    // A link in the place of either one would lead the copy somewhere else.
    entries(base);
    copied = trailFiles(root, entries(root), unreadable);
  } catch {
    write(`${root}: cannot be read as a folder`);
    return 1;
  }
  if (fetched.size + copied.size + unreadable.size === 0) {
    write(`There is no trail for ${agent} in ${folder}.`);
    return 1;
  }
  const findings: Finding[] = [];
  const note = (file: string, message: string): void => {
    findings.push({ file, message, fatal: true });
  };
  for (const path of unreadable) note(path, "cannot be read as a folder");
  let lines = 0;
  let files = 0;
  for (const name of [...new Set([...fetched, ...copied])].sort()) {
    // Without a look at both sides there is nothing to compare, and nothing is copied.
    const path = join(root, name);
    if ([path, join(folder, name)].some((file) => unreadable.has(dirname(file)))) continue;
    if (!fetched.has(name)) {
      note(path, "gone since the last copy");
      continue;
    }
    try {
      const data = bytesOf(join(folder, name));
      // A last line without its end stays out: the agent may be writing it.
      const whole = data.subarray(0, data.lastIndexOf("\n") + 1);
      const copy = copied.has(name) ? bytesOf(path) : Buffer.alloc(0);
      if (!whole.subarray(0, copy.length).equals(copy)) {
        note(path, "changed since the last copy");
      } else if (whole.length > copy.length) {
        writeCopy(path, whole);
        lines += whole.subarray(copy.length).filter((byte) => byte === 0x0a).length;
        files += 1;
      }
    } catch {
      note(path, "cannot be copied");
    }
  }
  for (const finding of auditTrail(agent, home).findings) if (finding.fatal) findings.push(finding);
  const text = ({ file, row, message }: Finding): string =>
    `${file}${row === undefined ? "" : `:${row}`}: ${message}`;
  // The check of the copy names a month of its own that cannot be read once more.
  for (const line of new Set(findings.map(text))) write(line);
  write(`copied ${lines} new line(s) from ${files} file(s)`);
  return findings.length === 0 ? 0 : 1;
}
