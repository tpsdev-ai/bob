import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { applyModelScaffold } from "../../src/shell/models.js";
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

/** `session` with the tag that bob's factory gives a voice session (#356), for a test whose
 *  voice session comes from elsewhere. */
export const voiceTagged = (session: RunSession): RunSession =>
  Object.assign(session, { provenance: { reasons: ["voice-transcript" as const] } });

/** Give the agent on disk a `voice.provider` (#356), and pi its model, as `bob models` does. */
export function addVoiceProvider(agentsRoot: string, name: string): void {
  appendFileSync(
    join(agentsRoot, name, "bob.yaml"),
    `
voice:
  provider:
    name: ollama
    model: voice-model
    context_window: 65536
    base_url: http://127.0.0.1:11434/v1
`,
  );
  applyModelScaffold(name, agentsRoot);
}

/** The real admission, for tests that are not about conversations. By default a Discord turn
 *  and a scheduled job on the primary run on the session given to `bind`, which stays open.
 *  `providers.session` gives the one on a fallback, `jobSession` a job's, and `ownSession`
 *  replaces all of this. In the persistent runtime each conversation and each job run has
 *  its own. A session that `voiceSession` gives gets the tag of a voice session. */
export function createBoundAdmission({
  providers,
  jobSession,
  voiceSession,
  ...opts
}: BoundOptions = {}) {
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
    ...(voiceSession ? { voiceSession: async () => voiceTagged(await voiceSession()) } : {}),
    ...opts,
  });
  return Object.assign(admission, {
    bind(session: RunSession): void {
      bound = session;
      admission.start();
    },
  });
}
