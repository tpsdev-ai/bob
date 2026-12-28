// Persistent run — the agent keeps running, with one resident pi AgentSession.
//
// This is the "persistent" lifespan from the spec (§3/§5): unlike `bob run`
// (ephemeral: one prompt, exit), the agent's process does NOT exit after a
// prompt. It stands up ONE resident `createAgentSession` (the same builder as
// `bob run`) with the agent's capabilities loaded — including the discord
// capability, whose gateway listener feeds inbound messages into bob's FIFO
// admission over the session's whole lifetime, and routes each reply back to the
// originating channel (see src/capabilities/discord). bob#234: that session is never
// prompted. It has what one runtime has once: the gateway, the presence beacon, the
// robot link, background commands and the sender of provider notices. Each admitted Discord
// channel, thread and ordinary direct message has a conversation of its own, and a
// scheduled job's run and a voice turn have new sessions (`ownSession`, `voiceSession`).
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
import { readBuildInfo } from "./build-info.js";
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
import { TrailRecorder } from "./trail/record.js";
import {
  createTurnAdmission,
  getRegisteredVoiceSpeech,
  type OwnSession,
  type TurnAdmission,
} from "./turn-admission.js";
import type { TurnOrigin } from "./turn-origin.js";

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
  // bob#234 test seam: how many conversations are kept.
  maxConversations?: number;
  // bob#625: inject the process's trail recorder (tests).
  trail?: TrailRecorder;
}

// A handle the caller (or a test) can use to drive a clean shutdown without a
// real OS signal. `shutdown()` is idempotent and awaits in-flight work before
// disposing — the graceful path `bob restart` relies on.
export interface PersistentHandle {
  // The resident session. No turn prompts it.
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

// Stand up the resident session and return a handle. Does NOT block — call
// `awaitForever` (or rely on the returned blocking promise from runPersistent)
// to keep the process up. Factored out so tests can build the handle, exercise
// multiple prompts, and shut down without keeping a process alive.
export async function startPersistent(opts: RunPersistentOptions): Promise<PersistentHandle> {
  // bob#625: one recorder for this resident process. Its start line is written
  // before the first session exists, and a start-up that fails after it still
  // gets a stop line.
  const trail = opts.trail ?? new TrailRecorder({ agent: opts.name });
  const startN = trail.start({ ver: readBuildInfo().version, pid: process.pid });
  // a bob this process starts itself (a mail turn through its launcher) learns
  // its parent as `<boot>:<start line>`. The value this process found is put
  // back when it stops, so a test (or a later runtime in the same process)
  // does not inherit it.
  const previousParent = process.env.BOB_TRAIL_PARENT;
  const restoreParent = (): void => {
    if (previousParent === undefined) delete process.env.BOB_TRAIL_PARENT;
    else process.env.BOB_TRAIL_PARENT = previousParent;
  };
  process.env.BOB_TRAIL_PARENT = `${trail.boot}:${startN ?? 1}`;
  let handle: PersistentHandle;
  try {
    handle = await startPersistentInner(opts, trail);
  } catch (err) {
    restoreParent();
    trail.stop(1);
    trail.close();
    throw err;
  }
  const shutdown = handle.shutdown;
  return {
    ...handle,
    shutdown: async () => {
      try {
        await shutdown();
      } finally {
        restoreParent();
      }
    },
  };
}

async function startPersistentInner(
  opts: RunPersistentOptions,
  trail: TrailRecorder,
): Promise<PersistentHandle> {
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
  // bob#625: the resident process's recorder is created by startPersistent.
  config.trail = trail;
  trail.setJobs(cron.map((entry) => entry.name));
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
  // bob#254 — the resident session builds a system prompt like every other entry
  // path, so it loads the Flair bootstrap too. The sessions of conversations and jobs are
  // built from the same config; a voice session leaves the bootstrap out (`voiceSession`).
  // A failure attaches the one-line "could not load" note rather than stopping the runtime.
  await attachFlairBootstrap(flairBootstrapTarget, config, log);
  // bob#200: the tps-mail inbox consumer. It answers each accepted mail with
  // ONE turn in a FRESH session through the agent's launcher, so mail never
  // enters a channel's conversation. Started BEFORE the resident session so a second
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
  // by routing mail through this runtime's admission.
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
  // bob#579 slice 4: the listed providers, primary first, by runtime id and model.
  const providerNames = [
    `${provider}/${model}`,
    ...fallbackEntries.map(
      (entry) => `${resolveRuntimeProviderName(entry.name, opts.registry)}/${entry.model}`,
    ),
  ];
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
    const { flairBootstrap: _bootstrap, prMemory: _prMemory, ...base } = config;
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
  // bob#234: a conversation and a scheduled job's run have sessions of their own, built
  // from the finished config, one for each provider they ask. The set holds how to stop
  // each one's compaction observer.
  const observers = new Set<() => void>();
  const ownSession = async (origin: TurnOrigin, index: number): Promise<OwnSession> => {
    const entry = fallbackEntries[index - 1];
    // In a file: a job's history, and a server channel's on the primary. An ordinary
    // direct message is kept in memory only.
    const inServer = origin.kind === "discord" && origin.guildId !== undefined;
    const own: RunSessionConfig = {
      ...(entry === undefined ? config : fallbackSessionConfig(config, entry, opts.registry)),
      persistent: false,
      sessionFile: origin.kind === "cron" || (inServer && entry === undefined),
      borrower: entry === undefined ? "primary" : "fallback",
    };
    const session = await buildBeside(own);
    // Steering queues the "what remains" note and starts no request of its own. pi sends it
    // inside the turn's prompt while that runs; `beginTurn` drops one that is in the queue
    // when the next turn starts.
    const compactions = createCompactionObserver({
      worktreeStatus: () => readWorktreeStatus(own.cwd),
      inject: gatedNoteInjection(own, "compaction-note", (text) => session.steer?.(text)),
      log,
    });
    session.beginTurn = () => {
      // This drops a note that the turn before left in pi's queue.
      session.clearQueue?.();
      compactions.beginOperation();
    };
    const unsubscribe = session.subscribe((event) => compactions.observe(event));
    observers.add(unsubscribe);
    const close = (): void => {
      admission.releaseSession(session);
      observers.delete(unsubscribe);
      for (const step of [unsubscribe, () => session.dispose()]) {
        try {
          step();
        } catch (err) {
          log(
            `[bob] could not close a session: ${err instanceof Error ? err.message : String(err)}`,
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
  const admission = createTurnAdmission({
    log,
    toolLoopLimit,
    name: opts.name,
    trail,
    voiceSession,
    ownSession,
    ...(opts.maxConversations !== undefined ? { maxConversations: opts.maxConversations } : {}),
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
            turnAnswered: (index: number) => episode.turnAnswered(index),
            probeEnded: (index: number) => episode.probeEnded(index),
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
    admission.start();
  } catch (error) {
    // A failed start leaves nothing running: close the admission (it also
    // releases startup admissions) and release the mail consumer's lock.
    admission.close();
    await mailConsumer?.stop();
    throw error;
  }

  log(`[bob] persistent session up for ${opts.name} (${provider}/${model})`);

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
      // and the mail consumer — BEFORE draining admitted work, so no new
      // turn of either kind starts during the drain. Drain before dispose.
      admission.close();
      cronScheduler?.stop();
      // No new "what remains" note, which could start one more request.
      for (const unsubscribe of observers) unsubscribe();
      // An in-flight mail turn is killed and its mail stays in new/, so the
      // next runtime re-delivers it (post-before-ack); the lock is released.
      await mailConsumer?.stop();
      // bob#234: this waits for the turn queue, for stopped jobs, and for the unfinished
      // prompts and reply attempts of the conversations, then closes the conversations. The
      // resident session, which has the gateway, comes after them. A turn that has not
      // reached the model yet can end without an answer. The prompt of a voice turn that the
      // loop breaker stopped is not waited for: it can end after this.
      await admission.drain();
      // pi's `session_shutdown` is not emitted here, so the beacon is stopped here.
      (admission.lent("presence") as { stop(): void } | undefined)?.stop();
      trail.stop(0);
      trail.close();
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

// Production factory: build the SAME session as `bob run`, with a DURABLE
// SessionManager for the sessions whose config asks for a file.
// Flair remains the long-term store; restart-rehydration from Flair is a
// documented TODO (spec §7) — a clean SIGTERM→dispose is what PR4 guarantees.
//
// We also surface a top-level `waitForIdle()` on the RunSession: pi's
// AgentSession exposes the idle barrier as `session.agent.waitForIdle()` (SDK
// docs), not as a top-level method, so we adapt it here. Best-effort — if the
// shape ever changes, shutdown still proceeds to dispose().
//
// bob#356 V2a: the sessions built through one factory share ONE provider-key custody.
// One whose config has `sessionFile` (a server channel's, a job's) is kept under
// .pi-agent/sessions; any other one gets an in-memory manager.
export const defaultPersistentFactory = (
  registry?: ProviderRegistry,
  sharedCustodyKeys?: Map<string, string>,
): RunSessionFactory => {
  // bob#579 slice 3: `prepareFallbacks` may have filled this map before the
  // first session; the resident session and every later session share it.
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
