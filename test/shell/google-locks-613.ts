// bob#613: the helpers for locks and writes that the Google tests share. This is a helper module, not
// a test file: the talk's test loads google-fake-478.ts under Node, where only
// type imports from src/ are safe, so the value imports live here.

import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { dirname } from "node:path";
import { KERNEL_LOCK, takeLock } from "../../src/shell/google-broker/store.js";

export { KERNEL_LOCK };

/** The text a lock already held refuses with, as the platform reports it. */
export function heldMessage(lock: string): string {
  return `bob: another bob command for this agent holds ${lock}; rerun once it has finished`;
}

/** Take `path` for this process; the function gives it back. Throws when it is held. */
export function holdLock(path: string): () => void {
  const release = takeLock(path);
  if (release === undefined) throw new Error(`${path} is held`);
  return release;
}

/** Whether another open holds `path`. */
export function isHeld(path: string): boolean {
  const release = takeLock(path);
  release?.();
  return release === undefined;
}

export interface SyncSeen {
  readonly at: "file" | "folder";
  /** What `path` and its temporary file hold at that moment; undefined without one. */
  readonly file: string | undefined;
  readonly tmp: string | undefined;
}

/**
 * Watches the durable writes of `path`: each syncs its temporary file, then, after the rename, the
 * folder. `fail` makes one of the two fail. The function `stop` ends the watch.
 */
export function watchWrites(path: string, fail?: SyncSeen["at"]) {
  const seen: SyncSeen[] = [];
  const real = fs.fsyncSync;
  const held = (name: string) => (fs.existsSync(name) ? fs.readFileSync(name, "utf8") : undefined);
  const same = (fd: number, name: string) =>
    fs.existsSync(name) && fs.fstatSync(fd).ino === fs.statSync(name).ino;
  const spy = spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
    const at = same(fd, `${path}.tmp`) ? "file" : same(fd, dirname(path)) ? "folder" : undefined;
    if (at !== undefined) seen.push({ at, file: held(path), tmp: held(`${path}.tmp`) });
    if (at !== undefined && at === fail) throw Object.assign(new Error("EIO"), { code: "EIO" });
    real(fd);
  });
  return { seen, stop: () => spy.mockRestore() };
}
