import type { RunSession } from "../../src/shell/run.js";
import type { JobSession } from "../../src/shell/turn-admission.js";

/** The `jobSession` option of a unit test whose scheduled jobs all run on `session()`,
 *  which it keeps open. In the persistent runtime each run gets a new one. */
export function jobsOn(session: () => RunSession) {
  return async (): Promise<JobSession> => ({
    session: session(),
    close: () => {},
  });
}
