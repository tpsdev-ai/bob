// bob#613: the lock helpers the Google tests share. This is a helper module, not
// a test file: the talk's test loads google-fake-478.ts under Node, where only
// type imports from src/ are safe, so the value imports live here.

import { KERNEL_LOCK, takeLock } from "../../src/shell/google-broker/store.js";

export { KERNEL_LOCK };

/** The text a lock already held refuses with, as the platform reports it. */
export function heldMessage(lock: string): string {
  return `bob: another bob google command for this agent holds ${lock}; rerun once it has finished`;
}

/** Take `path` for this process; the function gives it back. Throws when it is held. */
export function holdLock(path: string): () => void {
  return takeLock(path) as () => void;
}
