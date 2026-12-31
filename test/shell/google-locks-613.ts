// bob#613: the helpers for locks and writes that the Google tests share. This is a helper module, not
// a test file: the talk's test loads google-fake-478.ts under Node, where only
// type imports from src/ are safe, so the value imports live here.

import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { dirname } from "node:path";
import { KERNEL_LOCK, takeLock } from "../../src/shell/google-broker/store.js";

export { KERNEL_LOCK };

/** What a held lock of the kernel refuses with (KERNEL_LOCK); a file with a process id says more. */
export function heldMessage(lock: string): string {
  return `bob: another bob command for this agent holds ${lock}; rerun once it has finished`;
}

/** Take `path` for this process; the function gives it back. Throws when it is held. */
export function holdLock(path: string): () => void {
  const release = takeLock(path);
  if (release === undefined) throw new Error(`${path} is held`);
  return release;
}

/** Whether `path` can not be taken now. */
export function isHeld(path: string): boolean {
  const release = takeLock(path);
  release?.();
  return release === undefined;
}

export interface SyncSeen {
  readonly at: "file" | "rename" | "folder";
  /** What `path` and its temporary file hold just before that step; undefined without one. */
  readonly file: string | undefined;
  readonly tmp: string | undefined;
}

/**
 * Watches the durable writes of `path`: each syncs its temporary file, renames it over `path` and
 * syncs the folder. `fail` makes one of the two syncs fail; `atRename` runs just before the rename.
 * The function `stop` ends the watch.
 */
export function watchWrites(path: string, fail?: "file" | "folder", atRename?: () => void) {
  const seen: SyncSeen[] = [];
  const real = fs.fsyncSync;
  const held = (name: string) => (fs.existsSync(name) ? fs.readFileSync(name, "utf8") : undefined);
  const same = (fd: number, name: string) =>
    fs.existsSync(name) && fs.fstatSync(fd).ino === fs.statSync(name).ino;
  const note = (at: SyncSeen["at"]) =>
    void seen.push({ at, file: held(path), tmp: held(`${path}.tmp`) });
  const rename = fs.renameSync;
  const renames = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (from === `${path}.tmp` && to === path) {
      note("rename");
      atRename?.();
    }
    rename(from, to);
  });
  const syncs = spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
    const at = same(fd, `${path}.tmp`) ? "file" : same(fd, dirname(path)) ? "folder" : undefined;
    if (at !== undefined) note(at);
    if (at !== undefined && at === fail) throw Object.assign(new Error("EIO"), { code: "EIO" });
    real(fd);
  });
  const stop = (): void => {
    renames.mockRestore();
    syncs.mockRestore();
  };
  return { seen, stop };
}

/**
 * macOS: closing the lock file `path` closes it and then fails, as a disk with an error can. The
 * function ends that.
 */
export function failClose(path: string): () => void {
  const real = fs.closeSync;
  const closes = spyOn(fs, "closeSync").mockImplementation((fd: number) => {
    const lock = fs.existsSync(path) && fs.fstatSync(fd).ino === fs.statSync(path).ino;
    real(fd);
    if (lock) throw Object.assign(new Error("EIO"), { code: "EIO" });
  });
  return () => closes.mockRestore();
}
