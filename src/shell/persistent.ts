// Persistent run — the agent keeps running as one warm pi AgentSession.
//
// This is the "persistent" lifespan from the spec (§3/§5): unlike `bob run`
// (ephemeral: one prompt, exit), the agent's process does NOT exit after a
// prompt. It stands up ONE warm `createAgentSession` (the same builder as
// `bob run`, only with a DURABLE SessionManager) with the agent's capabilities
// loaded — including the discord capability, whose gateway listener feeds
// inbound messages into bob's FIFO admission over the
// session's whole lifetime, and routes each reply back to the originating
// channel (see src/capabilities/discord). A voice turn and a scheduled job's run
// go through the same admission, in sessions of their own (`voiceSession`,
// `jobSession`).
//
// WHY this stays alive (researched against pi 0.73.1 SDK, docs/sdk.md +
// docs/extensions.md + the installed .d.ts): an `AgentSession` is multi-prompt
// by design. `session.prompt()` / `pi.sendUserMessage()` resolve when a run
// finishes; the session then sits idle, retaining conversation state, ready for
// the next prompt (the lifecycle diagram loops "agent_end → user sends another
// prompt"). It does NOT tear down between prompts. So the only thing the
// process needs is to NOT exit — there's no event loop the SDK keeps alive on
// its own once a prompt settles and the gateway is the only live handle. We
// keep the process alive with an unresolved promise (a bare `setInterval`
// does NOT keep bun's loop alive — it exits ~150ms after the last await; see
// the TPS branch keepalive bug). A SIGTERM/SIGINT handler disposes the session
// cleanly so `bob restart` is graceful.
//
// `onboard` installs a launchd unit that runs THIS (KeepAlive + RunAtLoad), so
// the agent self-runs. Bob installs it; Bob doesn't babysit the process.

import { homedir } from "node:os";
import { join } from "node:path";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { TPS_MAIL_CAPABILITY } from "../capabilities/tps-mail/config.js";
import {
  buildStandingContract,
  createCompactionObserver,
  readWorktreeStatus,
} from "./compaction-contract.js";
import { type CronSchedulerHandle, startCronScheduler } from "./cron.js";
import { gatedNoteInjection } from "./data-class.js";
import {
  createTpsMailConsumer,
  type MailConsumer,
  type MailConsumerOptions,
} from "./mail-consumer.js";
import { createPrivateAnswers, type PrivateAnswersOptions } from "./private-answers.js";
import { createProviderEpisode } from "./provider-episode.js";
import { PROBE_IDLE_TIMEOUT } from "./provider-evidence.js";
import {
  fallbackSessionConfig,
  fallbacksLogLine,
  type PreparedFallbacks,
  prepareFallbacks,
} from "./provider-fallbacks.js";
import type { ProviderRefusedError } from "./provider-refusal.js";
import { type ProviderRegistry, resolveRuntimeProviderName } from "./provider-registry.js";
import {
  attachFlairBootstrap,
  createPiRunSession,
  type RunSession,
  type RunSessionConfig,
  type RunSessionFactory,
  resolveRunConfig,
} from "./run.js";
import {
  createTurnAdmission,
  getRegisteredVoiceSpeech,
  type JobSession,
  type TurnAdmission,
} from "./turn-admission.js";

export interface RunPersistentOptions {
  // Agent name. Config lives at <agentsRoot>/<name>/.
  name: string;
  // Optional model override (wins over bob.yaml) for every turn this process
  // runs. Same semantics as `bob run --model`.
  model?: string;
  // Override the agents root dir (tests). Defaults to ~/agents.
  agentsRoot?: string;
  // Inject the session factory (tests). Defaults to the real SDK factory with a
  // DURABLE SessionManager (persisted under the agent's .pi-agent/sessions) for the
  // sessions whose config has `sessionFile`.
  sessionFactory?: RunSessionFactory;
  // The validated provider selection (loaded once by the CLI).
  registry?: ProviderRegistry;
  // Scheduler seam: tests release a real fire callback during shutdown.
  cronSchedulerFactory?: typeof startCronScheduler;
  // Install OS signal handlers for graceful shutdown. Defaults to true in
  // production; tests pass false and drive `handle.shutdown()` directly.
  installSignalHandlers?: boolean;
  // The "keep alive" primitive. Production returns a promise that never
  // resolves (so the process stays up until a signal disposes + exits). Tests
  // pass a promise they control (or an already-resolved one) so the call
  // returns without hanging. Defaults to a never-resolving promise.
  keepAlive?: () => Promise<void>;
  // Logger seam. Defaults to console.error (stderr — launchd captures it).
  log?: (msg: string) => void;
  // Process exit seam (tests). Defaults to process.exit.
  exit?: (code: number) => void;
  // bob#200 test seams for the tps-mail consumer (home dir for ~/.bob and a
  // `~/` inbox, and consumer overrides such as the turn runner and the reply
  // sender). Production passes neither.
  mailHome?: string;
  mailConsumer?: Partial<MailConsumerOptions>;
  // bob#478 test seams: the Google policy's root, and what a private turn uses.
  hostRoot?: string;
  privateAnswers?: Partial<PrivateAnswersOptions>;
  // bob#579 slice 4 test seam: the provider episode's clock (next-try times).
  providerNow?: () => Date;
  // bob#579 slice 4 test seam: a probe's limit in ms where the provider's row has none.
  providerProbeMs?: number;
}

// A handle the caller (or a test) can use to drive a clean shutdown without a
// real OS signal. `shutdown()` is idempotent and awaits in-flight work before
// disposing — the graceful path `bob restart` relies on.
export interface PersistentHandle {
  // The warm session (so tests can assert it stays usable across prompts).
  session: RunSession;
  admitTurn: TurnAdmission["admitTurn"];
  // Resolved provider/model for diagnostics.
  provider: string;
  model: string;
  // The tps-mail inbox consumer, when the agent declares the capability.
  mailConsumer?: MailConsumer;
  // Dispose the session cleanly: wait for any in-flight turn to settle, then
  // session.dispose(). Idempotent. Returns once disposed.
  shutdown(): Promise<void>;
}

// The default keep-alive: a promise that never resolves AND holds an active
// timer handle so the event loop stays alive.
//
// A bare `new Promise<void>(() => {})` is NOT enough on Node: with no pending
// work in the loop, Node detects the empty loop and EXITS (the persistent
// process's signal handlers are `process.once`, which do not count as active
// handles). That was the bug — `bob run <name>` logged "persistent session up"
// then exited 0, and systemd's Restart=always looped it. (`setInterval` alone
// fails to hold *bun*'s loop — the inverse trap — so we need both: an active
// interval handle to satisfy Node AND a never-resolving promise so the await
// genuinely blocks regardless of runtime.) The interval is never cleared: the
// process leaves this only via a signal handler calling exit() after
// shutdown(). A huge period means the empty callback effectively never fires.
function neverResolves(): Promise<void> {
  return new Promise<void>(() => {
    setInterval(() => {}, 1 << 30);
  });
}

// Stand up the warm session and return a handle. Does NOT block — call
// `awaitForever` (or rely on the returned blocking promise from runPersistent)
// to keep the process up. Factored out so tests can build the handle, exercise
// multiple prompts, and shut down without keeping a process alive.
export async function startPersistent(opts: RunPersistentOptions): Promise<PersistentHandle> {
  const log = opts.log ?? ((m: string) => console.error(m));
  const root = opts.agentsRoot ?? join(homedir(), "agents");
  const {
    provider,
    model,
    config,
    cron,
    agent,
    capabilities,
    agentDir,
    flairBootstrapTarget,
    privateAnswers,
    toolLoopLimit,
    noticeChannel,
    fallbacks,
  } = resolveRunConfig({
    name: opts.name,
    ...(opts.hostRoot !== undefined ? { hostRoot: opts.hostRoot } : {}),
    agentsRoot: root,
    model: opts.model,
    ...(opts.registry !== undefined ? { registry: opts.registry } : {}),
    // The persistent runtime is resident by definition: this process stays up
    // behind the agent's service unit with nobody at the keyboard, which is
    // what the resident tool policy keys off (tool-allowlist.ts). A bob.yaml
    // `resident: true` says the same thing for the one-shot path.
    persistent: true,
  });

  // bob#478: a private_answers setting that does not fit the policy stops the start.
  const privateDm = createPrivateAnswers({
    log,
    google: config.googleSetPoint,
    settings: privateAnswers,
    flair: flairBootstrapTarget,
    registry: opts.registry,
    ...opts.privateAnswers,
  });

  // Mark this as the persistent runtime so "serving" capabilities (discord's
  // inbound gateway) open their connection — createPiRunSession surfaces it as
  // BOB_PERSISTENT before loading extensions. A one-shot `bob run` leaves it
  // falsy and stays outbound-only.
  config.persistent = true;
  config.sessionFile = true;
  // bob#579 slice 3: `resolveRunConfig` returns `provider.fallbacks`; take every
  // listed provider's key into the runtime's ONE custody map BEFORE the first
  // session is built — that session's cleanup removes pi's own credential
  // variables (for example OPENROUTER_API_KEY). An entry that fails a check
  // there refuses the start; a refused turn runs on the next entry (slice 4).
  const fallbackEntries = fallbacks ?? [];
  let prepared: PreparedFallbacks | undefined;
  if (fallbackEntries.length > 0) {
    prepared = await prepareFallbacks({
      agent: opts.name,
      config,
      entries: fallbackEntries,
      agentDir: config.piAgentDir,
      capabilities: capabilities.map((capability) => capability.name),
      ...(opts.registry !== undefined ? { registry: opts.registry } : {}),
      ...(noticeChannel !== undefined ? { noticeChannel } : {}),
    });
    log(fallbacksLogLine(fallbackEntries.length));
  }
  // #145: the STANDING CONTRACT, and it lives in the SYSTEM PROMPT — the one
  // place pi's compaction cannot reach. It is built from the agent's bob.yaml
  // `agent:` block plus its declared cron duties, and the factory appends it as
  // literal text on every session it builds (creation, and again for every
  // /new, /resume, /fork, /clone and /import), so a resident agent that hits
  // the context threshold mid-task keeps its role and its duties in front of
  // the model without any attach step that could fail.
  config.standingContract = buildStandingContract({
    name: agent.name ?? opts.name,
    role: agent.role,
    duties: cron,
  });
  // bob#254 — the warm session builds a system prompt like every other entry
  // path, so it loads the Flair bootstrap too. A job's session is built from the same
  // config. A failure attaches the one-line "could not load" note rather than stopping
  // the runtime.
  await attachFlairBootstrap(flairBootstrapTarget, config, log);
  // bob#200: the tps-mail inbox consumer. It answers each accepted mail with
  // ONE turn in a FRESH session through the agent's launcher, so mail never
  // enters this warm session. Started BEFORE the warm session so a second
  // runtime for the same agent fails on the consumer lock before it logs in
  // anywhere; a failed session start releases the lock again.
  //
  // PRESENCE (bob#147): a mail turn is NOT reflected in presence. Presence beats
  // from this runtime's own turn events (their admission origin), and that
  // roster slot holds one activity; a mail turn runs concurrently in another
  // process, so beating it into the same slot would let a warm turn's idle beat
  // erase a running mail turn (and the reverse). The liveness beacon is
  // unaffected. Reporting mail as a `{kind:"mail"}` origin needs a
  // runtime-level arbiter over concurrent busy sources — a follow-up, and never
  // by routing mail through the warm session's admission.
  const mailCapability = capabilities.find((c) => c.name === TPS_MAIL_CAPABILITY);
  let mailConsumer: MailConsumer | undefined;
  if (mailCapability) {
    mailConsumer = createTpsMailConsumer({
      name: opts.name,
      agentDir,
      config: mailCapability.config,
      log,
      ...(opts.mailHome ? { home: opts.mailHome } : {}),
      ...(opts.mailConsumer ? { overrides: opts.mailConsumer } : {}),
    });
    mailConsumer.start();
    log(`[bob] tps-mail consumer up for ${opts.name}: one fresh-session turn per accepted mail`);
  }

  const factory =
    opts.sessionFactory ?? defaultPersistentFactory(opts.registry, prepared?.custodyKeys);
  // bob#579 slice 4: the listed providers, primary first, by runtime id and
  // model. One kept session per fallback entry, built on first use from the
  // FINISHED resident config, so a conversation in a channel keeps its context
  // while the episode lasts. Built inside the turn's place in the queue.
  const providerNames = [
    `${provider}/${model}`,
    ...fallbackEntries.map(
      (entry) => `${resolveRuntimeProviderName(entry.name, opts.registry)}/${entry.model}`,
    ),
  ];
  const fallbackSessions = new Map<number, Promise<RunSession>>();
  // The last closing of fallback sessions; the next one, and a shutdown, wait for it.
  let closing: Promise<void> = Promise.resolve();
  const disposeFallbacks = (): Promise<void> => {
    const built = [...fallbackSessions.entries()];
    fallbackSessions.clear();
    const before = closing;
    closing = (async () => {
      await before;
      for (const [index, pending] of built) {
        try {
          const target = await pending;
          // A loop-broken prompt can still run on it. A failed wait still disposes.
          await target.waitForIdle?.().catch(() => {});
          admission.releaseSession(target);
          target.dispose();
        } catch (err) {
          log(
            `[bob] could not dispose the session for fallback provider ${providerNames[index]}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    })();
    return closing;
  };
  // Build a session beside the resident one. The factory sets BOB_PERSISTENT from the
  // config it builds (false here) and the resident session's extensions read it again:
  // restore it.
  const buildBeside = async (own: RunSessionConfig): Promise<RunSession> => {
    const persistentFlag = process.env.BOB_PERSISTENT;
    try {
      return await factory(own);
    } finally {
      if (persistentFlag === undefined) delete process.env.BOB_PERSISTENT;
      else process.env.BOB_PERSISTENT = persistentFlag;
    }
  };
  const providerSession = async (index: number): Promise<RunSession> => {
    const existing = fallbackSessions.get(index);
    if (existing !== undefined) return existing;
    const entry = fallbackEntries[index - 1] as (typeof fallbackEntries)[number];
    const built = buildBeside(fallbackSessionConfig(config, entry, opts.registry));
    fallbackSessions.set(index, built);
    try {
      return await built;
    } catch (err) {
      fallbackSessions.delete(index);
      throw err;
    }
  };
  // bob#356 V2a: a voice turn that starts runs in its OWN session, built fresh
  // from the same factory (a turn refused before that does not run). Its config
  // drops the private bootstrap (flairBootstrap) and prior-round (prMemory)
  // context, loads the reachy capability, and allows the speech
  // tool, which the agent's own policy must already allow. It has no
  // `sessionFile`, so the default factory keeps its history in memory. The
  // resident reachy capability's speech bridge is handed
  // along so the one live sidecar link does the talking. The soul, the standing
  // contract and pi's own prompt template (which names the working directory)
  // still reach its system prompt.
  async function voiceSession(): Promise<RunSession> {
    const speak = getRegisteredVoiceSpeech(admission);
    if (speak === undefined)
      throw new Error(
        "bob: no reachy speech bridge is registered; refusing to start a voice turn that could not speak",
      );
    // A voice session does not widen the agent's own policy: its one tool must be
    // in the agent's resolved allowlist and not in its exclusions (a declared
    // exclusion wins over an allowlist). Otherwise the turn is refused by
    // name, not started.
    if (!config.tools.includes("reachy_say") || (config.excludeTools ?? []).includes("reachy_say"))
      throw new Error(
        "bob: this agent's tool policy does not allow reachy_say (absent from its allowlist, or excluded); refusing to start a voice turn that could not speak",
      );
    const {
      flairBootstrap: _bootstrap,
      prMemory: _prMemory,
      sessionFile: _sessionFile,
      ...base
    } = config;
    const reachySources = config.extensionSources.filter(
      (source) => config.capabilityBySource?.[source] === "reachy",
    );
    return buildBeside({
      ...base,
      extensionSources: reachySources,
      capabilityBySource: Object.fromEntries(reachySources.map((source) => [source, "reachy"])),
      persistent: false,
      tools: ["reachy_say"],
      excludeTools: [],
      turnAdmission: admission,
      voiceSpeech: speak,
    });
  }
  // bob#234: a scheduled job runs in NEW sessions from the finished config, one for each
  // provider it asks. The set holds how to stop each one's compaction observer.
  const jobObservers = new Set<() => void>();
  const jobSession = async (index: number): Promise<JobSession> => {
    const entry = fallbackEntries[index - 1];
    const own: RunSessionConfig = {
      ...(entry === undefined ? config : fallbackSessionConfig(config, entry, opts.registry)),
      persistent: false,
      sessionFile: true,
      jobRun: entry === undefined ? "primary" : "fallback",
    };
    const session = await buildBeside(own);
    // The "what remains" note is only queued, so it starts no request after the job's
    // prompt: pi sends it inside that prompt, or never.
    const compactions = createCompactionObserver({
      worktreeStatus: () => readWorktreeStatus(own.cwd),
      inject: gatedNoteInjection(own, "compaction-note", (text) => session.steer?.(text)),
      log,
    });
    const unsubscribe = session.subscribe((event) => compactions.observe(event));
    jobObservers.add(unsubscribe);
    const close = (): void => {
      admission.releaseSession(session);
      jobObservers.delete(unsubscribe);
      for (const step of [unsubscribe, () => session.dispose()]) {
        try {
          step();
        } catch (err) {
          log(
            `[bob] could not close a scheduled job's session: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    };
    return { session, close };
  };
  // bob#579 slices 3-4: one provider episode for this runtime's listed
  // providers, primary first. The log and the file work without a notice
  // channel. With no fallbacks the list holds the primary only.
  const episode = createProviderEpisode({
    path: join(agentDir, "provider-refusal.json"),
    providers: [
      { provider, model },
      ...fallbackEntries.map((entry) => ({
        provider: resolveRuntimeProviderName(entry.name, opts.registry),
        model: entry.model,
      })),
    ],
    log,
    ...(opts.providerNow !== undefined ? { now: opts.providerNow } : {}),
  });
  if (noticeChannel !== undefined) {
    config.providerNotice = { channelId: noticeChannel, setSender: episode.setNoticeSender };
  }
  // bob#147's FIFO admission serves cron, Discord and voice turns.
  // Mail turns never enter it (bob#200 §1): each runs in a fresh session through
  // the launcher, so the consumer above neither holds nor submits to it.
  let observer: ReturnType<typeof createCompactionObserver> | undefined;
  const admission = createTurnAdmission({
    log,
    toolLoopLimit,
    name: opts.name,
    onTurnStart: () => observer?.beginOperation(),
    voiceSession,
    jobSession,
    // bob#478: without it, an admitted private DM's turn ends here, unanswered.
    privateDm: privateDm ?? (async () => {}),
    privateDmAnswers: privateDm !== undefined,
    // bob#579 slices 3-4: only an agent that lists fallbacks switches. Without
    // them the two slice-2 callbacks are the whole story, unchanged.
    ...(fallbackEntries.length > 0
      ? {
          providers: {
            choose: (tried?: ReadonlySet<number>) => episode.choose(tried),
            earliestTry: () => episode.earliestRefusal(),
            turnRefused: (index: number, err: ProviderRefusedError) =>
              episode.turnRefused(index, err),
            turnAnswered: (index: number) => {
              episode.turnAnswered(index);
              if (index === 0) void disposeFallbacks();
            },
            probeEnded: (index: number) => episode.probeEnded(index),
            session: providerSession,
            names: providerNames,
            // The row's idle timeout bounds a probe's request; the admission's own
            // default (two minutes) does where the row has none.
            probeTimeoutMs: (index: number) =>
              (index === 0
                ? config.providerRecord
                : opts.registry?.find(fallbackEntries[index - 1]?.name ?? "")
              )?.request?.idleTimeoutMs ?? opts.providerProbeMs,
          },
        }
      : {
          onProviderRefused: (err) => episode.turnRefused(0, err),
          onProviderAnswered: () => episode.turnAnswered(0),
        }),
  });
  config.turnAdmission = admission;
  let session: RunSession;
  try {
    session = await factory(config);
    admission.bind(session);
  } catch (error) {
    // A failed start leaves nothing running: close the admission (it also
    // releases startup admissions) and release the mail consumer's lock.
    admission.close();
    await mailConsumer?.stop();
    throw error;
  }

  log(`[bob] persistent session up for ${opts.name} (${provider}/${model})`);

  // The standing contract is in the system prompt, so a failed note is logged and the
  // runtime keeps serving. The note uses pi's steer path; it does not
  // submit a new bob admission or supply an origin.
  const compactionObserver = createCompactionObserver({
    worktreeStatus: () => readWorktreeStatus(config.cwd),
    // bob#244: refused in a web session (the note carries workspace data).
    inject: gatedNoteInjection(config, "compaction-note", (text) =>
      session.prompt(text, { streamingBehavior: "steer" }),
    ),
    log,
  });
  observer = compactionObserver;
  const unsubscribeContract = session.subscribe((event) => compactionObserver.observe(event));

  // Every scheduled turn goes through the same admission as inbound Discord.
  let cronScheduler: CronSchedulerHandle | undefined;
  if (cron.length > 0) {
    log(`[bob] scheduling ${cron.length} cron job(s) for ${opts.name}`);
    cronScheduler = (opts.cronSchedulerFactory ?? startCronScheduler)({
      entries: cron,
      fire: async (entry) => {
        await admission.admitTurn({ kind: "cron", job: entry.name }, entry.prompt);
      },
      log,
    });
  }

  let disposed = false;
  let disposing: Promise<void> | undefined;
  const shutdown = async (): Promise<void> => {
    if (disposed) return;
    if (disposing) return disposing;
    disposing = (async () => {
      // Close synchronously FIRST: even a fire already inside its callback
      // cannot start a prompt after this point. Then stop every intake — cron,
      // and the mail consumer — BEFORE draining admitted warm work, so no new
      // turn of either kind starts during the drain. Drain before dispose.
      admission.close();
      cronScheduler?.stop();
      // No new "what remains" note, which could start one more request.
      for (const unsubscribe of [unsubscribeContract, ...jobObservers]) unsubscribe();
      // An in-flight mail turn is killed and its mail stays in new/, so the
      // next runtime re-delivers it (post-before-ack); the lock is released.
      await mailConsumer?.stop();
      await admission.drain();
      // bob#579 slice 4: every kept fallback session goes too, each step on its
      // own, a failure one log line. The queue has ended; nothing new starts.
      await disposeFallbacks();
      // Await any in-flight turn so we don't cut off a reply mid-stream. The
      // RunSession seam exposes `prompt` but not an idle barrier; production's
      // pi AgentSession has `agent.waitForIdle()`. We call it best-effort
      // through the optional hook so a fake session in tests need not implement
      // it.
      try {
        await session.waitForIdle?.();
      } catch {
        // ignore — proceed to dispose regardless
      }
      session.dispose();
      disposed = true;
      log(`[bob] persistent session for ${opts.name} disposed cleanly`);
    })();
    return disposing;
  };

  return {
    session,
    admitTurn: admission.admitTurn,
    provider,
    model,
    shutdown,
    ...(mailConsumer ? { mailConsumer } : {}),
  };
}

// Run persistently and BLOCK until a shutdown signal (or the injected
// keepAlive) resolves. `bob run <name>` invokes this; the service unit runs that.
export async function runPersistent(opts: RunPersistentOptions): Promise<void> {
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const handle = await startPersistent(opts);

  const installSignals = opts.installSignalHandlers !== false;
  if (installSignals) {
    // Graceful shutdown on SIGTERM (launchd `bootout` / `kickstart -k`) and
    // SIGINT (Ctrl-C). Dispose the session, then exit 0 so KeepAlive treats it
    // as a clean stop on a deliberate bootout (and a restart on kickstart -k).
    const onSignal = (signal: NodeJS.Signals) => {
      void (async () => {
        (opts.log ?? ((m: string) => console.error(m)))(`[bob] received ${signal}, shutting down`);
        await handle.shutdown();
        exit(0);
      })();
    };
    process.once("SIGTERM", () => onSignal("SIGTERM"));
    process.once("SIGINT", () => onSignal("SIGINT"));
  }

  // Keep the process alive. Default never resolves; the signal handler is the
  // only exit. Tests inject a resolvable keepAlive so this returns.
  const keepAlive = opts.keepAlive ?? neverResolves;
  await keepAlive();
  // Reached only when an injected keepAlive resolves (tests / a future managed
  // shutdown). Dispose before returning so we never leak a live session.
  await handle.shutdown();
}

// Production factory: build the SAME session as `bob run`, but with a DURABLE
// SessionManager so the warm session persists on disk (the working window).
// Flair remains the long-term store; restart-rehydration from Flair is a
// documented TODO (spec §7) — a clean SIGTERM→dispose is what PR4 guarantees.
//
// We also surface a top-level `waitForIdle()` on the RunSession: pi's
// AgentSession exposes the idle barrier as `session.agent.waitForIdle()` (SDK
// docs), not as a top-level method, so we adapt it here. Best-effort — if the
// shape ever changes, shutdown still proceeds to dispose().
//
// bob#356 V2a: the sessions built through one factory share ONE provider-key custody.
// One whose config has `sessionFile` (the warm session, a job's) is kept under
// .pi-agent/sessions; any other one gets an in-memory manager.
export const defaultPersistentFactory = (
  registry?: ProviderRegistry,
  sharedCustodyKeys?: Map<string, string>,
): RunSessionFactory => {
  // bob#579 slice 3: `prepareFallbacks` may have filled this map before the
  // first session; the warm session and every later session share it.
  const custodyKeys = sharedCustodyKeys ?? new Map<string, string>();
  return async (config: RunSessionConfig) => {
    const session = await createPiRunSession(
      config,
      config.sessionFile === true
        ? (cwd) => SessionManager.create(cwd, join(config.piAgentDir, "sessions"))
        : (cwd) => SessionManager.inMemory(cwd),
      registry,
      custodyKeys,
    );
    if (typeof session.waitForIdle !== "function") {
      const agent = (session as unknown as { agent?: { waitForIdle?: () => Promise<void> } }).agent;
      if (agent && typeof agent.waitForIdle === "function") {
        (session as RunSession).waitForIdle = () => agent.waitForIdle?.() ?? Promise.resolve();
      }
    }
    // bob#579 slice 4: pi's session tree and the probe control, for the switch.
    const pi = session as unknown as AgentSession;
    const { agent, sessionManager } = pi;
    session.sessionTree = {
      leafId: () => sessionManager.getLeafId(),
      branch: () => sessionManager.getBranch(),
      navigate: (targetId) => pi.navigateTree(targetId, { summarize: false }),
    };
    // bob#234: pi appends it to the history; no model call. Refused in a web session
    // (bob#244). The entry after it is not sent to a model: pi can move a refused prompt
    // back to that entry, but not always to the note.
    session.addNote = gatedNoteInjection(config, "job-post-note", async (content) => {
      await pi.sendCustomMessage(
        { customType: "bob-job-post", content, display: true },
        { triggerTurn: false },
      );
      sessionManager.appendCustomEntry("bob-job-post-end");
    });
    session.beginProbe = (timeoutMs) => {
      const retry = pi.autoRetryEnabled;
      const original = agent.streamFunction;
      pi.setAutoRetryEnabled(false);
      // pi's stream function reads options.maxRetries and options.timeoutMs
      // BEFORE the settings (sdk.js), so a probe's attempt gets them here; its
      // limit also covers a server that goes silent after the headers
      // (provider-evidence.ts). Over WebSocket pi asks a silent server a second
      // time over SSE, so a probe uses SSE from the start.
      const once = { transport: "sse", maxRetries: 0, timeoutMs, [PROBE_IDLE_TIMEOUT]: timeoutMs };
      agent.streamFunction = (model, context, options) =>
        original(model, context, { ...options, ...once } as typeof options);
      return () => {
        agent.streamFunction = original;
        pi.setAutoRetryEnabled(retry);
      };
    };
    return session;
  };
};
