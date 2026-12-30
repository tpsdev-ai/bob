import { spyOn } from "bun:test";
import { statSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";

/** Notes each folder that pi's `SessionManager.create` is given and its mode at that moment,
 *  before pi uses it, until `spy` is restored. */
export function watchSessionFolders() {
  const given: [folder: string | undefined, mode: number | undefined][] = [];
  const create = SessionManager.create;
  const spy = spyOn(SessionManager, "create").mockImplementation((cwd, folder, options) => {
    given.push([folder, folder === undefined ? undefined : statSync(folder).mode & 0o777]);
    return create.call(SessionManager, cwd, folder, options);
  });
  return { given, spy };
}
