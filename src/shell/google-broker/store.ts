// bob#478: the broker's on-disk primitives. Directories are created with mode
// 0700 and files with mode 0600 (requested modes, subject to the umask);
// ensurePrivateDir refuses a directory with group or other bits. A file is
// replaced by fsync-and-rename (work/publish.ts).

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export class GoogleStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleStoreError";
  }
}

/** Create a directory (mode 0700 requested), or accept one that exists with no group or other bits. */
export function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory()) throw new GoogleStoreError(`bob: ${path} is not a directory`);
  if ((st.mode & 0o077) !== 0) {
    throw new GoogleStoreError(
      `bob: ${path} is readable or writable by other users; set it to 0700 (chmod 700)`,
    );
  }
}

/** Replace `path` with `data`: a new file (mode 0600 requested), fsynced, renamed over it, then the directory fsynced. */
export function writeFileDurable(path: string, data: string): void {
  const dir = dirname(path);
  const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  const fd = openSync(
    tmp,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // the rename failure is the error that matters
    }
    throw err;
  }
  const dirFd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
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
