// copy.ts — `bob audit <agent> --copy <folder>`, for a second machine: `folder` holds the
// agent's trail as it was fetched just now, and this machine's own trail folder the copy that
// bob took the last time. Each copy must still be the beginning of its file. Then bob takes
// the new lines. This finds what the trail cannot notice by itself: lines that were cut from
// the end, a file that is gone, and one that was written anew.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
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

/** The trail files of a folder as `<YYYY-MM>/<boot>.jsonl`; anything else is passed over. */
function trailFiles(root: string, unreadable: (month: string) => void): string[] {
  const months = readdirSync(root).filter((name) => MONTH.test(name));
  return months.sort().flatMap((month) => {
    try {
      if (!lstatSync(join(root, month)).isDirectory()) throw new Error("no folder");
      const names = readdirSync(join(root, month)).filter((name) => FILE.test(name));
      return names.sort().map((name) => `${month}/${name}`);
    } catch {
      unreadable(month);
      return [];
    }
  });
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
    writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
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
  const root = join(trailBase(home), agent);
  const findings: Finding[] = [];
  const note = (name: string, message: string): void => {
    findings.push({ file: join(root, name), message, fatal: true });
  };
  const unreadable = new Set<string>();
  let fetched: string[];
  try {
    fetched = trailFiles(folder, (month) => {
      unreadable.add(month);
      note(month, "cannot be read");
    });
  } catch {
    write(`bob audit: '${folder}' is not a folder that I can read`);
    return 2;
  }
  const copied = existsSync(root) ? trailFiles(root, (month) => note(month, "cannot be read")) : [];
  if (fetched.length + copied.length + findings.length === 0) {
    write(`There is no trail for ${agent} in ${folder}.`);
    return 1;
  }
  let lines = 0;
  let files = 0;
  for (const name of fetched) {
    try {
      const data = bytesOf(join(folder, name));
      // A last line without its end stays out: the agent may be writing it.
      const whole = data.subarray(0, data.lastIndexOf("\n") + 1);
      const copy = copied.includes(name) ? bytesOf(join(root, name)) : Buffer.alloc(0);
      if (!whole.subarray(0, copy.length).equals(copy)) {
        note(name, "changed since the last copy");
      } else if (whole.length > copy.length) {
        writeCopy(join(root, name), whole);
        lines += whole.subarray(copy.length).filter((byte) => byte === 0x0a).length;
        files += 1;
      }
    } catch {
      note(name, "cannot be copied");
    }
  }
  for (const name of copied) {
    if (!fetched.includes(name) && !unreadable.has(dirname(name)))
      note(name, "gone since the last copy");
  }
  findings.push(...auditTrail(agent, home).findings.filter((finding) => finding.fatal));
  for (const { file, row, message } of findings)
    write(`${file}${row === undefined ? "" : `:${row}`}: ${message}`);
  write(`copied ${lines} new line(s) from ${files} file(s)`);
  return findings.length === 0 ? 0 : 1;
}
