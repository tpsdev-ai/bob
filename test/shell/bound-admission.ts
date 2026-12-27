import type { RunSession } from "../../src/shell/run.js";
import {
  createTurnAdmission,
  type OwnSession,
  type ProviderService,
} from "../../src/shell/turn-admission.js";

type Options = NonNullable<Parameters<typeof createTurnAdmission>[0]>;
interface BoundOptions extends Omit<Options, "providers"> {
  /** `session(index)`: the one on a fallback. */
  providers?: ProviderService & { session(index: number): Promise<RunSession> };
  /** A scheduled job's session, instead of the bound one. */
  jobSession?: () => Promise<OwnSession>;
}

/** The real admission, for tests that are not about conversations. By default a Discord turn
 *  and a scheduled job on the primary run on the session given to `bind`, which stays open.
 *  `providers.session` gives the one on a fallback, `jobSession` a job's, and `ownSession`
 *  replaces all of this. In the persistent runtime each conversation and each job run has
 *  its own. */
export function createBoundAdmission({ providers, jobSession, ...opts }: BoundOptions = {}) {
  let bound: RunSession;
  const admission = createTurnAdmission({
    ownSession: async (origin, index) =>
      origin.kind === "cron" && jobSession
        ? jobSession()
        : {
            session: index === 0 || !providers ? bound : await providers.session(index),
            close: () => {},
          },
    ...(providers ? { providers } : {}),
    ...opts,
  });
  return Object.assign(admission, {
    bind(session: RunSession): void {
      bound = session;
      admission.start();
    },
  });
}
