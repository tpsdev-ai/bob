// bob#478: the broker's on-disk primitives. Directories are created with mode
// 0700 and files with mode 0600 (requested modes, subject to the umask);
// ensurePrivateDir refuses a directory with group or other bits. A file is
// replaced through a temp file and rename.

import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export class GoogleStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleStoreError";
  }
}

/**
 * The new file is in place, but the disk did not confirm its folder: after a power cut the old one
 * can be back. Every other failure of a write leaves the old file.
 */
export class UnconfirmedWriteError extends GoogleStoreError {
  constructor(path: string) {
    super(`bob: ${path} was replaced, but the disk did not confirm it`);
    this.name = "UnconfirmedWriteError";
  }
}

/** Create a directory (mode 0700 requested), or accept one that exists with no group or other bits. */
export function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory()) throw new GoogleStoreError(`bob: ${path} is not a directory`);
  if ((st.mode & 0o077) !== 0) {
    throw new GoogleStoreError(
      `bob: ${path} has group or other permission bits; set it to 0700 (chmod 700)`,
    );
  }
}

/** The one name of the temporary file for `path`: a killed write leaves at most this file. */
const temporary = (path: string): string => `${path}.tmp`;

/** Removes what a killed write of `path` left. Only for the one writer of `path`. Refuses when `path`
 * is a link that leads to that file: then it is what `path` holds. */
export function clearTemporary(path: string): void {
  if (leadsTo(path, temporary(path))) {
    throw new GoogleStoreError(
      `bob: ${path} is a link to ${temporary(path)}, a name that bob clears; put the file itself in the place of the link`,
    );
  }
  rmSync(temporary(path), { force: true });
}

/** Whether `path` is a link to the file `other`. A link to nothing, or in a circle, is not. */
function leadsTo(path: string, other: string): boolean {
  try {
    if (!lstatSync(path).isSymbolicLink()) return false;
    const [one, two] = [statSync(path), statSync(other)];
    return one.dev === two.dev && one.ino === two.ino;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ELOOP") return false;
    throw new GoogleStoreError(
      `bob: it cannot be seen whether ${path} is a link to its temporary file (${code})`,
    );
  }
}

/** Whether bob lets the kernel hold its locks: on macOS, where open() can take one. */
export const KERNEL_LOCK = process.platform === "darwin";

/**
 * macOS: opens the file with the kernel's exclusive lock; EAGAIN while another open has it. The
 * lock ends when this descriptor closes, at the latest with the process; no child inherits it.
 */
export function openLocked(path: string): number {
  const { O_CREAT, O_RDWR, O_NOFOLLOW, O_NONBLOCK } = fsConstants;
  const O_EXLOCK = 0x20;
  return openSync(path, O_CREAT | O_RDWR | O_NOFOLLOW | O_NONBLOCK | O_EXLOCK, 0o600);
}

/**
 * Takes the lock `path` without waiting; the function that gives it back, or undefined while
 * another has it. Not on macOS the file itself is the lock, with the process id in it: a killed
 * process leaves it, and it is never taken over.
 */
export function takeLock(path: string): (() => void) | undefined {
  const own = `${process.pid}\n`;
  let fd: number;
  try {
    const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW } = fsConstants;
    fd = KERNEL_LOCK
      ? openLocked(path)
      : openSync(path, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === (KERNEL_LOCK ? "EAGAIN" : "EEXIST")) return;
    throw err;
  }
  let held = true;
  if (KERNEL_LOCK) {
    return () => {
      if (!held) return;
      held = false;
      try {
        closeSync(fd);
      } catch {
        // What the lock was for is done; the kernel gives it back at the latest with the process.
      }
    };
  }
  try {
    writeFileSync(fd, own);
  } catch (err) {
    unlinkSync(path);
    throw err;
  } finally {
    closeSync(fd);
  }
  return () => {
    if (!held) return;
    held = false;
    try {
      if (readFileSync(path, "utf8") === own) unlinkSync(path);
    } catch {
      // a lock that could not be removed refuses the next taker, naming the file
    }
  };
}

/**
 * Replace `path` with `data` through its temporary file (mode 0600 requested), renamed over it.
 * One writer at a time: bob's commands hold the lock of the folder. A write that fails tries to
 * remove its temporary file. Throws UnconfirmedWriteError when only the folder could not be synced.
 */
export function writeFileDurable(path: string, data: string): void {
  clearTemporary(path);
  const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW, O_RDONLY, O_DIRECTORY } = fsConstants;
  try {
    const fd = openSync(temporary(path), O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary(path), path);
  } catch (err) {
    try {
      clearTemporary(path);
    } catch {
      // the write's failure is the error that matters
    }
    throw err;
  }
  try {
    const dirFd = openSync(dirname(path), O_RDONLY | O_DIRECTORY);
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    throw new UnconfirmedWriteError(path);
  }
}

/** True unless lstat says the directory entry is absent. Any other failure is present. */
export function entryPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ENOENT";
  }
}
