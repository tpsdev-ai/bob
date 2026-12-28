import { AsyncLocalStorage } from "node:async_hooks";
import {
  createEventBus,
  type EventBus,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createAssistantEndingTracker } from "./compaction-contract.js";
import { type Conversation, conversationKey, createConversations } from "./conversations.js";
import {
  EmptyResponseExhaustedError,
  type EmptyResponseExhaustion,
  emptyResponseExhaustionOf,
} from "./empty-response-marker.js";
import { createJobPosts } from "./job-posts.js";
import type { ProviderNoticeService } from "./provider-episode.js";
import {
  type ProviderRefusalClass,
  ProviderRefusedError,
  providerRefusalLogLine,
  providerRefusalOf,
} from "./provider-refusal.js";
import { moveBack } from "./provider-switch.js";
import { ReasoningOnlyExhaustedError, repromptWhileReasoningOnly } from "./reasoning-retry.js";
import type { RunSession } from "./run.js";
import { promptSession } from "./session.js";
import {
  DEFAULT_TOOL_LOOP_LIMIT,
  LOOP_ABORT_GRACE_MS,
  loopBreakMessage,
  ToolLoopDetector,
  ToolLoopError,
} from "./tool-loop.js";
import type { TrailRecorder } from "./trail/record.js";
import { approvedOrigin, type TurnOrigin } from "./turn-origin.js";
import { rejectUnrecoveredEmptyResponse } from "./unrecovered-empty-response.js";

// Identifies one admitted operation: one `admitTurn` call. Opaque, compared by
// identity. The same token is returned for the whole operation, including every
// prompt its automatic continuations send; two admissions never share one.
export type AdmissionToken = object;

export interface TurnAdmission {
  // Resolves with this admission's messages, for the inbound source's reply.
  // `preflight.beforeStart` is checked for voice and non-voice turns, after the
  // operation leaves the queue and immediately before its prompt starts; a
  // non-null string refuses it, and nothing is prompted. It receives the
  // operation's admission token, the one `activeAdmission()` returns.
  // bob#234: `preflight.replied` settles when the reply went out or will not; until then
  // the turn's conversation is not closed.
  admitTurn(origin: TurnOrigin, text: string, preflight?: TurnPreflight): Promise<unknown[]>;
  // The origin of the admitted turn whose prompt the caller runs inside, from
  // admission until that prompt settles — never cleared mid-prompt by an
  // agent_end, a loop break, or a later admission. Elsewhere: run.
  readOrigin(): TurnOrigin;
  // The admission the caller's prompt belongs to, from admission until that
  // operation's prompt chain SETTLES. Undefined outside any admission (a bare
  // prompt), and undefined from the instant the operation settles — including
  // from a descendant async context that inherited the caller's turn before the
  // settle. One `admitTurn` call yields one token, returned unchanged across
  // the operation's retries and automatic continuations — so a lifecycle hook
  // can tell a continuation of the same operation from a new admission.
  activeAdmission(): AdmissionToken | undefined;
  // bob#356: the same binding, WITHOUT the default. The origin of the admitted
  // turn the caller runs inside, or undefined anywhere else — a prompt outside
  // every admission, or a turn that was released. A gate that grants by
  // origin reads this, so a missing admission can never pass as `run`.
  readAdmittedOrigin(): TurnOrigin | undefined;
  // bob#478: the one path that admits a `discord-dm` turn: the same FIFO, serving
  // `opts.privateDm`. A false `isCurrent`, on entry or off the queue, rejects.
  admitPrivateDm(dm: PinnedDm, text: string, link: PrivateDmLink): Promise<void>;
  // bob#601: whether private answers are on and admission is open now. A turn that is queued
  // checks the grant again before it is served.
  answersPrivateDm(dm: PinnedDm): boolean;
  // bob#579 slice 4: ONE "already replied" set for every session this runtime
  // prompts, so a session's discord_reply and the resident inbound handler cannot
  // both answer the channel.
  markReplied(token: AdmissionToken): void;
  hasReplied(token: AdmissionToken): boolean;
  // Stop observing a session before the runtime disposes it.
  releaseSession(target: RunSession): void;
  // bob#234: the text as a successful `discord_reply` sent it. A scheduled job's is
  // kept for the conversation of that channel.
  jobPosted(post: { channelId: string; text: string }): void;
  // bob#234: what a capability of the resident session lends to the sessions of
  // conversations and of job runs (its tools, its presence lane), by capability name.
  lend(capability: string, value: unknown): void;
  lent(capability: string): unknown;
  // bob#612: whether the runtime is shutting down; from then on every admission rejects.
  isClosed(): boolean;
}

export interface TurnPreflight {
  beforeStart?: (token: AdmissionToken) => string | null;
  replied?: Promise<unknown>;
}

// bob#234: a NEW session for one conversation, or for one run of a scheduled job. `close`
// releases what listens to it and tries to dispose it; it never throws.
export interface OwnSession {
  session: RunSession;
  close(): void;
}

// bob#234: a turn whose session could not be built.
export class SessionNotBuiltError extends Error {}

// bob#478: the DM an agent's Google policy pins, and where its text is submitted.
export interface PinnedDm {
  readonly channelId: string;
  readonly principalId: string;
  readonly isCurrent: () => boolean;
}
export interface PrivateDmIngress extends Omit<PinnedDm, "isCurrent"> {
  admit(text: string, link: PrivateDmLink): Promise<void>;
  /** bob#601: whether private answers are on and admission is open now. A turn that is queued
   *  checks the grant again before it is served. Can throw. */
  answersNow(): boolean;
}

// bob#478: the way back to the pinned DM, from the client that received the text. For
// the callback, both calls reject once the turn has settled or the policy is not
// current. `nonce` identifies the message when a send is repeated.
export interface PrivateDmLink {
  send(text: string, nonce: string): Promise<void>;
  typing(): Promise<void>;
}

// bob#478: serves one admitted private DM. `admission` reads that turn's origin
// and live token until the promise settles. Any answer is the callback's to send.
export type ServePrivateDm = (
  admission: Pick<TurnAdmission, "readAdmittedOrigin" | "activeAdmission">,
  text: string,
  reply: PrivateDmLink,
) => Promise<void>;

const PRIVATE_DM_UNAVAILABLE =
  "bob: private DM admission unavailable. Use the verified Discord connection.";

// bob#579 slice 4: what the switch asks of the runtime: the provider episode.
// `names[index]` is `<provider>/<model>`; index 0 is the primary.
export interface ProviderService {
  choose(tried?: ReadonlySet<number>): { index: number; probe: boolean } | undefined;
  earliestTry():
    | {
        nextTry: Date;
        class: ProviderRefusalClass;
        provider: string;
        model: string;
        resetsAt?: Date;
      }
    | undefined;
  turnRefused(index: number, err: ProviderRefusedError): void;
  turnAnswered(index: number): void;
  probeEnded(index: number): void;
  names: string[];
  // The row's idle timeout for a probe request, when the runtime knows it.
  probeTimeoutMs?(index: number): number | undefined;
}

// The first line of a message that begins with "bob: ", as most of bob's own do; ""
// for any other error, because its text can hold an address with a password.
function ownReason(err: unknown): string {
  const [first = ""] = err instanceof Error ? err.message.split("\n", 1) : [];
  return first.startsWith("bob: ") ? `: ${first.slice(5)}` : "";
}

// An error's code, else its name, if it is one short identifier.
function errorId(err: unknown): string {
  const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown };
  const id = [code, name].find((value) => typeof value === "string" && /^\w{1,40}$/.test(value));
  return typeof id === "string" ? id : "no reason given";
}

// How long a turn waits for a fallback's session that still runs a stopped prompt.
// Then that fallback counts as down: every other turn waits behind this one.
const FALLBACK_IDLE_MS = 30_000;

// One runtime owns one FIFO. Async context binds the origin to the actual
// prompt call, including its preflight awaits. A bare prompt outside this call
// reads run, even while an admitted prompt is paused before before_agent_start.
//
// Every admitted turn is also re-prompted while its last turn ends with
// reasoning only (bob#256), bounded; an exhausted admitted turn FAILS the turn
// (it throws), so a cron/Discord turn cannot end the agent mid-task either.
//
// bob#143 item 3: every admitted turn runs the same loop breaker as a one-shot
// `bob run`. The detector counts consecutive identical tool calls within the
// turn; at the configured limit the session is asked to stop and the admission
// fails with `ToolLoopError`. The turn's origin binding lasts until its prompt
// settles, which can be after the admission fails.
export function createTurnAdmission(
  opts: {
    log?: (m: string) => void;
    toolLoopLimit?: number;
    name?: string;
    // How long admitTurn waits for a loop-broken prompt to settle before it
    // rejects anyway (test seam; default LOOP_ABORT_GRACE_MS). The binding is
    // kept until the prompt settles either way.
    loopAbortGraceMs?: number;
    // bob#356 V2a: create the FRESH session a voice-origin turn runs in, one per
    // call, not the resident one. The runtime that supplies it decides what
    // that session carries (persistent.ts: no Flair bootstrap, no prior-round
    // memory, reachy_say as its one tool). Absent: a voice turn is refused (fail closed) —
    // no voice prompt can fall back to the resident session.
    voiceSession?: () => Promise<RunSession>;
    // bob#234: create a NEW session on the listed provider `index` (0: the primary), one
    // per call: for the conversation of a Discord turn, or for one run of a scheduled job.
    // Absent: these turns are refused, because no turn prompts the resident session.
    ownSession?: (origin: TurnOrigin, index: number) => Promise<OwnSession>;
    // bob#234 test seam: how many conversations are kept.
    maxConversations?: number;
    // bob#478: what serves an admitted private DM. Absent: it is refused.
    privateDm?: ServePrivateDm;
    // bob#601: true when `privateDm` answers. A runtime whose callback does nothing says no.
    privateDmAnswers?: boolean;
    // bob#579 slice 2: the two places the episode table names. Both are called
    // synchronously inside a try/catch, so neither can change the turn's result.
    // A one-shot `bob run` supplies neither.
    onProviderRefused?: (err: ProviderRefusedError) => void;
    onProviderAnswered?: () => void;
    // bob#579 slice 4: the switch. Present only when bob.yaml lists fallbacks;
    // absent, every path, message and log line is the one-provider one.
    providers?: ProviderService;
    // bob#625: the resident process's audit-trail recorder.
    trail?: TrailRecorder;
  } = {},
) {
  const log = opts.log ?? ((m: string) => process.stderr.write(`${m}\n`));
  const limit = opts.toolLoopLimit ?? DEFAULT_TOOL_LOOP_LIMIT;
  const graceMs = opts.loopAbortGraceMs ?? LOOP_ABORT_GRACE_MS;
  const agentName = opts.name ?? "agent";
  // bob#625: one conversation number per conversation in this process, never a
  // Discord id.
  const convNumbers = new Map<string, number>();
  let nextConv = 0;
  const convNumber = (conversation: string): number => {
    const seen = convNumbers.get(conversation);
    if (seen !== undefined) return seen;
    nextConv += 1;
    convNumbers.set(conversation, nextConv);
    return nextConv;
  };
  type Turn = {
    origin: TurnOrigin;
    // Set when the prompt settled and the origin binding was released.
    released?: boolean;
    messages: unknown[];
    detector: ToolLoopDetector;
    token: AdmissionToken;
    // False once the operation's prompt chain settles; the token is absent
    // from then on, even to a context that inherited this turn earlier.
    live: boolean;
    // Set once ANY assistant message in this admitted operation carries the
    // empty-response wrapper's typed exhaustion provenance. It is never cleared
    // by a later message or compaction: the operation has failed.
    exhaustion?: EmptyResponseExhaustion;
    // Set when the loop breaker fired: the stopped prompt gets no reasoning-only
    // continuation when it settles.
    loopBroken?: boolean;
    abort?: (err: Error) => void;
    // The session this turn prompts: its conversation's on one provider, a fresh voice
    // one or a job run's own.
    target?: RunSession;
    // bob#579 slice 4: every tool that started in this turn (once each, in order).
    toolsStarted: string[];
    // This turn's last assistant ending, for its reasoning-only re-prompt.
    endings: ReturnType<typeof createAssistantEndingTracker>;
  };
  const context = new AsyncLocalStorage<Turn>();
  let active: Turn | undefined;
  const conversations = createConversations(opts.maxConversations);
  // bob#579 slice 4: one "already replied" set for every session this runtime
  // prompts, and the subscriptions of the sessions of conversations and of job runs
  // (a voice turn keeps its own). The set is weak: a token is never needed
  // again once its turn is gone, and it must not keep every token of the agent's
  // life alive.
  const replied = new WeakSet<AdmissionToken>();
  const targetSubscriptions = new Map<RunSession, () => void>();
  const posts = createJobPosts(log);
  const loans = new Map<string, unknown>();
  let closed = false;
  // bob#478: the check of a private DM's admission, on entry and off the queue.
  const privateDmOpen = (dm: PinnedDm): boolean => !closed && dm.isCurrent();
  let tail: Promise<unknown> = Promise.resolve();
  // bob#234: the ends of the stopped jobs whose prompts went on, for `drain`.
  let stoppedJobs: Promise<unknown> = Promise.resolve();
  let ready!: () => void;
  const bound = new Promise<void>((resolve) => {
    ready = resolve;
  });
  // One event handler for the sessions this runtime prompts: those of conversations,
  // each fresh voice session and each session of a job's run. An event counts for the
  // active turn when the AsyncLocalStorage store it
  // was emitted under is that turn AND the session that emitted it is that turn's
  // target.
  const observe = (
    event: Parameters<Parameters<RunSession["subscribe"]>[0]>[0],
    source: RunSession,
  ): void => {
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const endingTurn = context.getStore();
      if (endingTurn && endingTurn === active && endingTurn.target === source) {
        // The ending this turn's re-prompt check reads.
        endingTurn.endings.observe(event);
        const exhaustion = emptyResponseExhaustionOf(event.message);
        if (exhaustion !== undefined) endingTurn.exhaustion = exhaustion;
      }
    }
    if (event.type === "tool_execution_start") {
      const turn = context.getStore();
      if (turn && turn === active && turn.target === source) {
        const { toolName, args } = event as unknown as { toolName: string; args: unknown };
        // bob#579 slice 4: a turn that already started a tool must not run its
        // text again on another provider, so the names are kept per turn.
        if (!turn.toolsStarted.includes(toolName)) turn.toolsStarted.push(toolName);
        const observation = turn.detector.observe(toolName, args);
        if (observation.fire && turn.abort) {
          const abort = turn.abort;
          turn.abort = undefined;
          turn.loopBroken = true;
          log(loopBreakMessage(agentName, toolName, args, observation.count));
          abort(new ToolLoopError(toolName, observation.count));
          // Ask the session to stop. The binding does not depend on the
          // answer: admitTurn releases it when the prompt settles.
          requestStop(turn.target, log);
        }
      }
    }
    if (event.type !== "agent_end") return;
    const turn = context.getStore();
    if (turn !== active || !turn || turn.target !== source) return;
    // agent_end fires INSIDE a prompt more than once (retries and
    // continuations), so it CAPTURES the turn's messages here — it must
    // not clear the origin. The admitted origin stays current from admission
    // until the admitted prompt settles, which readOrigin() relies on: the
    // discord tools bind a turn's outbound reach to readOrigin(), and a
    // cleared origin mid-turn would restore their allowlist reach. The
    // origin is cleared once, after the admitted prompt has resolved or
    // rejected (see admitTurn's finally).
    turn.messages = event.messages;
    // The message_end latch above preserves exhaustion across compaction.
    for (const message of event.messages) {
      const exhaustion = emptyResponseExhaustionOf(message);
      if (exhaustion !== undefined) {
        turn.exhaustion = exhaustion;
        break;
      }
    }
  };
  const admission = {
    // The resident session is up, and with it what it lends: turns may start.
    start(): void {
      ready();
    },
    admitTurn(origin: TurnOrigin, text: string, preflight?: TurnPreflight): Promise<unknown[]> {
      // Copy before queuing: neither extra fields nor later caller mutations
      // may alter metadata. Closing is synchronous, including during preflight.
      let approved: TurnOrigin;
      // bob#234: undefined for a voice turn and for a scheduled job, which have fresh
      // sessions. Any other origin has a conversation, or is refused here.
      let key: string | undefined;
      try {
        approved = approvedOrigin(origin);
        // bob#478: a discord-dm origin validates and is then refused here.
        // admitPrivateDm is its only way in.
        if (approved.kind === "discord-dm") throw new Error(PRIVATE_DM_UNAVAILABLE);
        if (approved.kind !== "voice" && approved.kind !== "cron") key = conversationKey(approved);
      } catch (err) {
        return Promise.reject(err);
      }
      const isVoice = approved.kind === "voice";
      const isJob = approved.kind === "cron";
      // bob#356 V2a: a voice-origin turn can be admitted now. Its origin carries
      // `speakerVerified`, which is false in V2a (bob has no speaker
      // authentication until V3), and the utterance/correlation ids bob issued
      // for this transcript. It runs in a FRESH session (opts.voiceSession), so no
      // conversation is in front of the model; persistent.ts builds that session without
      // the Flair bootstrap or prior-round memory. bob's tool-admission gate (session.ts,
      // tool-admission.ts) restricts its reach to `reachy_say`: no recall, no
      // transcript memory write or memory-writing tool, no grant tools (an
      // admitted `reachy_say` still persists its speech audit as an OrgEvent).
      // The reachy capability's speech gate
      // accepts a voice-origin `say` with this turn's own current addressed
      // utterance (policy.ts), so no later caller inherits the room's speech.
      // bob#625: the result of the admitted turn, set by the path that ends it.
      let res = "failed";
      const runInner = async (): Promise<unknown[]> => {
        // A conversation's session, and a job's, is taken below, once its provider is chosen.
        let voiceTarget: RunSession | undefined;
        let conversation: Conversation | undefined;
        let unsubscribeVoice: (() => void) | undefined;
        const discardVoice = (): void => {
          if (voiceTarget === undefined) return;
          // A session that failed before its prompt is being thrown away: each
          // step is attempted on its own, so a failed unsubscribe still disposes.
          try {
            unsubscribeVoice?.();
          } catch {
            // the dispose below is what matters
          }
          try {
            voiceTarget.dispose();
          } catch {
            // nothing else holds this session
          }
        };
        // Until the prompt starts, a failure in startup work discards the fresh
        // voice session before it propagates.
        const beforePrompt = <T>(work: () => T): T => {
          try {
            return work();
          } catch (err) {
            discardVoice();
            throw err;
          }
        };
        if (isVoice) {
          if (opts.voiceSession === undefined)
            throw new Error(
              "bob: a voice turn needs a fresh voice session, and this runtime configured none",
            );
          const fresh = await opts.voiceSession();
          voiceTarget = fresh;
          unsubscribeVoice = beforePrompt(() => fresh.subscribe((event) => observe(event, fresh)));
        } else {
          if (opts.ownSession === undefined)
            throw new Error(
              `bob: ${isJob ? "a scheduled job" : "a conversation"} needs a session of its own, and this runtime configured none`,
            );
          if (key !== undefined) conversation = await conversations.take(key);
        }
        if (closed) {
          discardVoice();
          throw new Error("bob: turn admission is closed");
        }
        const token: AdmissionToken = {};
        const refusal = beforePrompt(() => preflight?.beforeStart?.(token) ?? null);
        if (refusal !== null) {
          discardVoice();
          throw new Error(`bob: ${isVoice ? "voice turn" : "turn"} not admitted: ${refusal}`);
        }
        // beforeStart may have closed the admission.
        if (closed) {
          discardVoice();
          throw new Error("bob: turn admission is closed");
        }
        const turn: Turn = {
          origin: approved,
          messages: [],
          detector: new ToolLoopDetector(limit),
          token,
          live: true,
          toolsStarted: [],
          endings: createAssistantEndingTracker(),
        };
        let abortTurn!: (err: Error) => void;
        const loopAbort = new Promise<never>((_resolve, reject) => {
          abortTurn = reject;
        });
        turn.abort = (err) => abortTurn(err);
        active = turn;
        // bob#579 slice 4: one attempt on one listed provider. The turn, its
        // origin, its token and its place in the queue stay; only the target and
        // the per-attempt fields start again. A refusal is returned (the switch
        // decides). So are an answer, an overflow, an abort and an attempt without
        // an assistant message: the turn then returns its messages, as it did
        // before. Everything else throws.
        type AttemptOutcome =
          | { kind: "answer" }
          | { kind: "refused"; refusal: ProviderRefusedError }
          | { kind: "aborted" }
          | { kind: "none" }
          | { kind: "overflow" };
        // The last attempt's prompt, tracked apart from the race and from the abort:
        // only its settlement releases the turn's origin binding (a loop-broken
        // prompt may outlive us).
        let attemptPrompt: Promise<void> = Promise.resolve();
        const jobs: OwnSession[] = [];
        // This turn's own session on provider `index`: a new one for a job, for a
        // conversation the one it has there, built on first use.
        const ownSession = async (index: number): Promise<RunSession> => {
          const known = conversation?.sessions.get(index);
          if (known !== undefined) return known.session;
          const own = await (opts.ownSession as NonNullable<typeof opts.ownSession>)(
            approved,
            index,
          );
          if (conversation !== undefined) conversation.sessions.set(index, own);
          else jobs.push(own);
          return own.session;
        };
        // The same for the primary, and for a job on any provider. A failed build fails the
        // turn: as an outage a job's would take that provider from the other turns.
        // For a message that begins with "bob: ", the log line has the rest of its first
        // line. Otherwise it has a short code or name, or "no reason given": other text
        // can hold an address with a password.
        const openSession = async (index: number): Promise<RunSession> => {
          let own: RunSession;
          try {
            own = await ownSession(index);
          } catch (err) {
            throw new SessionNotBuiltError(
              `bob: the session for this ${isJob ? "run of the job" : "conversation"} could not be built${ownReason(err) || `: ${errorId(err)}`}`,
            );
          }
          // A stopped prompt of an earlier turn can still run on it.
          if (!isJob) await own.waitForIdle?.();
          return own;
        };
        const runAttemptInner = async (attemptTarget: RunSession): Promise<AttemptOutcome> => {
          turn.target = attemptTarget;
          turn.messages = [];
          // A voice session is observed where it is created.
          if (attemptTarget !== voiceTarget && !targetSubscriptions.has(attemptTarget)) {
            targetSubscriptions.set(
              attemptTarget,
              attemptTarget.subscribe((event) => observe(event, attemptTarget)),
            );
          }
          attemptTarget.beginTurn?.();
          const prompt = context.run(turn, () => {
            turn.endings.reset();
            return (async () => {
              await promptSession(attemptTarget, text);
              // bob#256: continue through reasoning-only turns, bounded. Exhaustion
              // is a FAILED turn — thrown so the callers (the cron scheduler, the
              // Discord inbound listener) handle it as a failure rather than a
              // successful fire/reply.
              const reasoning = await repromptWhileReasoningOnly({
                session: attemptTarget,
                readEnding: () => turn.endings.current(),
                beginTurn: () => turn.endings.reset(),
                shouldStop: () => turn.exhaustion !== undefined || turn.loopBroken === true,
                onReprompt: (n, max) =>
                  log(
                    `[bob] turn ended with reasoning only (no text beyond whitespace, no tool call) — re-prompting (${n}/${max})`,
                  ),
              });
              if (reasoning.endedReasoningOnly) {
                throw new ReasoningOnlyExhaustedError(reasoning.reprompts);
              }
            })();
          });
          attemptPrompt = prompt;
          // Race the turn against the loop breaker: when the detector fires,
          // `loopAbort` rejects and the turn fails, the same way a one-shot
          // `bob run` ends on a repeated call.
          await Promise.race([prompt, loopAbort]);
          const lastAssistant = [...turn.messages]
            .reverse()
            .find((message) => (message as { role?: unknown }).role === "assistant");
          const exhaustion = turn.exhaustion ?? emptyResponseExhaustionOf(lastAssistant);
          if (exhaustion !== undefined) throw new EmptyResponseExhaustedError(exhaustion);
          rejectUnrecoveredEmptyResponse(lastAssistant);
          const stopReason = (lastAssistant as { stopReason?: unknown } | undefined)?.stopReason;
          if (stopReason === "error") {
            const mark = providerRefusalOf(lastAssistant);
            if (mark?.overflow === true) return { kind: "overflow" };
            return {
              kind: "refused",
              refusal: new ProviderRefusedError(
                mark ?? {
                  class: "other",
                  provider:
                    typeof (lastAssistant as { provider?: unknown }).provider === "string"
                      ? (lastAssistant as { provider: string }).provider
                      : "unknown",
                  model:
                    typeof (lastAssistant as { model?: unknown }).model === "string"
                      ? (lastAssistant as { model: string }).model
                      : "unknown",
                },
              ),
            };
          }
          if (stopReason === "aborted") return { kind: "aborted" };
          if (lastAssistant === undefined) return { kind: "none" };
          return { kind: "answer" };
        };
        // bob#625: one turn line per admitted logical turn (written by `run`
        // below), and the result its outcome gives.
        const resultFor = (outcome: AttemptOutcome): string => {
          switch (outcome.kind) {
            case "answer":
              return "ok";
            case "refused":
              return outcome.refusal.class === "limit" ? "limit" : "refused";
            case "overflow":
              return "limit";
            case "aborted":
              return "cut-off";
            default:
              return "failed";
          }
        };
        const runAttempt = (attemptTarget: RunSession): Promise<AttemptOutcome> =>
          runAttemptInner(attemptTarget);
        try {
          const service = opts.providers;
          const call = (fn: () => void): void => {
            try {
              fn();
            } catch (err) {
              log(
                `[bob] provider episode callback failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          };
          const answered = (index: number): void => {
            call(() => (service ? service.turnAnswered(index) : opts.onProviderAnswered?.()));
            if (index === 0) conversations.closeFallbacks();
          };
          const switchable = (cls: ProviderRefusalClass): boolean =>
            cls === "limit" || cls === "payment" || cls === "down";
          // bob#579 slice 4: a voice turn runs once, on its own fresh session
          // (README and the issue: voice never switches). It asks neither
          // `choose()` nor a session tree, and its refusal or answer is
          // reported as provider 0.
          if (service === undefined || isVoice) {
            const only = voiceTarget ?? (await openSession(0));
            if (approved.kind === "discord") await posts.tell(only, approved.channelId);
            // bob#234: a stop during the build or the note sends no prompt.
            if (closed) throw new Error("bob: turn admission is closed");
            const outcome = await runAttempt(only);
            if (outcome.kind === "answer") {
              answered(0);
              res = resultFor(outcome);
              return turn.messages;
            }
            if (outcome.kind === "refused") {
              log(providerRefusalLogLine(outcome.refusal));
              if (service !== undefined) call(() => service.turnRefused(0, outcome.refusal));
              else call(() => opts.onProviderRefused?.(outcome.refusal));
              throw outcome.refusal;
            }
            res = resultFor(outcome);
            return turn.messages;
          }
          let lastRefusal: ProviderRefusedError | undefined;
          const nameOf = (index: number): string => service.names[index] ?? "";
          const unsent = (index: number, cls: ProviderRefusalClass): ProviderRefusedError => {
            const [provider = "", ...model] = nameOf(index).split("/");
            return new ProviderRefusedError({ class: cls, provider, model: model.join("/") });
          };
          // The error of a turn that stops before its prompt is sent to provider
          // `index`: what the provider before it said, or this provider's name.
          const notSent = (index: number): ProviderRefusedError =>
            lastRefusal ?? unsent(index, "other");
          const chosen = service.choose();
          if (chosen === undefined) {
            const earliest = service.earliestTry();
            log(
              `[bob] turn not sent: no model provider can take it; next try ${earliest?.nextTry.toISOString()}`,
            );
            if (earliest === undefined) throw notSent(0);
            throw new ProviderRefusedError({
              class: earliest.class,
              provider: earliest.provider,
              model: earliest.model,
              ...(earliest.resetsAt ? { resetsAt: earliest.resetsAt.getTime() } : {}),
            });
          }
          const tried = new Set<number>();
          // As many attempts as providers. `choose` names each one at most once; the count
          // ends the loop also when a mistake makes it name one again.
          for (let current = chosen, left = service.names.length; ; left -= 1) {
            const { index, probe } = current;
            if (left <= 0) {
              log("[bob] turn not sent: as many attempts as providers in this turn");
              // Without a refusal, every attempt so far was a session that could not be used.
              throw lastRefusal ?? unsent(index, "down");
            }
            tried.add(index);
            let attemptTarget: RunSession | undefined;
            if (isJob || index === 0) {
              attemptTarget = await openSession(index);
            } else {
              let built: RunSession | undefined;
              try {
                built = await ownSession(index);
              } catch (err) {
                log(
                  `[bob] the session for provider ${nameOf(index)} could not be built${ownReason(err)}`,
                );
              }
              // As in `openSession`: a loop-broken prompt can still run on it.
              const idle = built?.waitForIdle?.();
              if (idle === undefined || (await settledWithin(idle, FALLBACK_IDLE_MS)))
                attemptTarget = built;
              else
                log(
                  `[bob] the session for provider ${nameOf(index)} still runs a stopped prompt after ${FALLBACK_IDLE_MS}ms`,
                );
              // bob#579 slice 4: a stop during the build or the wait sends no prompt.
              if (closed) throw notSent(index);
            }
            if (attemptTarget === undefined) {
              // It counts as an outage of that provider: the next one takes the
              // turn, and this one waits for its next try like any other. The
              // prompt was not sent to it, so there is nothing to move back.
              const down = unsent(index, "down");
              log(providerRefusalLogLine(down));
              call(() => service.turnRefused(index, down));
              const next = service.choose(tried);
              if (next === undefined) throw lastRefusal ?? down;
              log(`[bob] turn runs on ${nameOf(next.index)} (${nameOf(index)} refused: down)`);
              current = next;
              continue;
            }
            const tree = attemptTarget.sessionTree;
            if (tree === undefined) {
              log(`[bob] turn not sent: the session for ${nameOf(index)} keeps no session tree`);
              throw notSent(index);
            }
            // bob#234: before the leaf is remembered, so a refused prompt that is moved
            // back leaves the note where it is.
            if (approved.kind === "discord") await posts.tell(attemptTarget, approved.channelId);
            if (closed) throw notSent(index);
            const remembered = tree.leafId();
            let restoreProbe: (() => void) | undefined;
            if (probe) {
              if (attemptTarget.beginProbe === undefined) {
                log(`[bob] turn not sent: the session for ${nameOf(index)} cannot be probed`);
                throw notSent(index);
              }
              restoreProbe = attemptTarget.beginProbe(service.probeTimeoutMs?.(index) ?? 120_000);
            }
            let outcome: AttemptOutcome;
            // An answer and a refusal are reported below. A stop is not the provider's
            // doing: it stays due.
            let failed = true;
            try {
              outcome = await runAttempt(attemptTarget);
              failed =
                outcome.kind === "refused"
                  ? !switchable(outcome.refusal.class)
                  : outcome.kind !== "answer" && outcome.kind !== "aborted";
            } catch (err) {
              failed = !(err instanceof ToolLoopError);
              throw err;
            } finally {
              restoreProbe?.();
              if (probe && failed) call(() => service.probeEnded(index));
            }
            if (outcome.kind === "answer") {
              answered(index);
              res = resultFor(outcome);
              return turn.messages;
            }
            if (outcome.kind !== "refused") {
              res = resultFor(outcome);
              return turn.messages;
            }
            const refusal = outcome.refusal;
            lastRefusal = refusal;
            log(providerRefusalLogLine(refusal));
            call(() => service.turnRefused(index, refusal));
            // bob#579 slice 4: work already ran under this turn. Running the
            // same text elsewhere would start it again, so the turn fails here.
            if (turn.toolsStarted.length > 0) {
              refusal.toolsStarted = [...turn.toolsStarted];
              log(
                `[bob] turn not sent: ${turn.toolsStarted.join(", ")} already started in this turn; not starting over`,
              );
              throw refusal;
            }
            if (!switchable(refusal.class)) throw refusal;
            const next = service.choose(tried);
            if (next === undefined) throw refusal;
            const reason = await moveBack(attemptTarget, tree, remembered);
            if (reason !== undefined) {
              log(`[bob] turn not sent: could not move the refused prompt back: ${reason}`);
              throw refusal;
            }
            // bob#579 slice 4: a stop during the move back sends no prompt.
            if (closed) throw refusal;
            log(
              `[bob] turn runs on ${nameOf(next.index)} (${nameOf(index)} refused: ${refusal.class})`,
            );
            current = next;
          }
        } finally {
          // bob#143: the origin binding is released only when the PROMPT
          // settles. A loop break rejects `loopAbort` the moment the detector
          // fires, while pi's prompt may still be running: its parallel tool
          // path can execute a call prepared before the stop request, and the
          // session's abort() may be missing or fail. admitTurn waits for the
          // prompt at most `graceMs`; past that it keeps the binding, reports
          // it, and releases it when the prompt settles. The binding belongs to
          // the turn (readOrigin), so a queued admission cannot replace it.
          const release = (): void => {
            turn.live = false;
            turn.origin = { kind: "run" };
            turn.released = true;
            if (active === turn) active = undefined;
          };
          // A fresh voice session serves one turn: release the binding,
          // unsubscribe, then dispose. A loop-broken prompt that has not settled
          // keeps the three until it does, so its in-flight tool calls still see
          // the turn's origin.
          const finish = (): void => {
            release();
            for (const job of jobs) job.close();
            if (voiceTarget === undefined) return;
            const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));
            try {
              unsubscribeVoice?.();
            } catch (err) {
              log(`[bob] could not unsubscribe from the voice session: ${describe(err)}`);
            }
            try {
              voiceTarget.dispose();
            } catch (err) {
              log(`[bob] could not dispose the voice session: ${describe(err)}`);
            }
          };
          let ended: Promise<void> | undefined;
          if (await settledWithin(attemptPrompt, graceMs)) {
            finish();
          } else {
            log(
              `[bob] loop breaker: the loop-broken turn's prompt did not settle within ${graceMs}ms; keeping its origin binding until it settles`,
            );
            ended = attemptPrompt.then(finish, finish);
            if (isJob) stoppedJobs = Promise.all([stoppedJobs, ended]).then(() => {});
          }
          if (conversation !== undefined)
            conversations.ended(conversation, Promise.allSettled([ended, preflight?.replied]));
        }
      };
      // bob#625: turn and turn.end wrap the WHOLE admitted turn, from admission
      // to its end, whatever provider (or none) takes it. Its tools run inside
      // the same ambient turn.
      const run = async (): Promise<unknown[]> => {
        await bound;
        if (closed) throw new Error("bob: turn admission is closed");
        const trail = opts.trail;
        // A Discord message with no `guildId` is a direct message (bob#600);
        // the trail names the two cases apart.
        const org =
          approved.kind === "discord" && approved.guildId === undefined
            ? "discord-dm"
            : approved.kind;
        const refs = {
          ...(approved.kind === "cron" ? { job: approved.job } : {}),
          ...(key !== undefined ? { conv: convNumber(key) } : {}),
          ...(approved.kind === "discord" && approved.owner === true ? { owner: true } : {}),
        };
        const turnN = trail?.record("turn", { org, ...refs });
        try {
          const out =
            turnN !== undefined
              ? await (trail as TrailRecorder).runInTurn(turnN, runInner)
              : await runInner();
          return out;
        } catch (err) {
          res =
            err instanceof ProviderRefusedError
              ? err.class === "limit"
                ? "limit"
                : "refused"
              : "failed";
          throw err;
        } finally {
          trail?.record(
            "turn.end",
            { org, res, ...refs },
            turnN !== undefined ? { turn: turnN } : {},
          );
        }
      };
      if (closed) return Promise.reject(new Error("bob: turn admission is closed"));
      if (key !== undefined) conversations.queue(key);
      const result = tail.then(run);
      tail = result.catch(() => {});
      return result;
    },
    async admitPrivateDm(dm: PinnedDm, text: string, link: PrivateDmLink): Promise<void> {
      const serve = opts.privateDm;
      if (serve === undefined) throw new Error(PRIVATE_DM_UNAVAILABLE);
      const { channelId, principalId } = dm;
      const origin = approvedOrigin({ kind: "discord-dm", channelId, principalId });
      const requireCurrent = (): void => {
        if (!privateDmOpen(dm))
          throw new Error("bob: private DM not admitted: closing, or the policy is not current");
      };
      requireCurrent();
      const result = tail.then(async () => {
        await bound;
        requireCurrent();
        const turn: Turn = {
          origin,
          messages: [],
          detector: new ToolLoopDetector(limit),
          token: {},
          live: true,
          endings: createAssistantEndingTracker(),
          toolsStarted: [],
        };
        active = turn;
        const whenLive = async (call: () => Promise<void>): Promise<void> => {
          if (!turn.live || !dm.isCurrent())
            throw new Error("bob: private DM not sent: the turn or its policy is not current");
          await call();
        };
        const reply: PrivateDmLink = {
          send: (answer, nonce) => whenLive(() => link.send(answer, nonce)),
          typing: () => whenLive(() => link.typing()),
        };
        await context
          .run(turn, async () => serve(admission, text, reply))
          .finally(() => {
            Object.assign(turn, { live: false, released: true, origin: { kind: "run" } });
            active = undefined;
          });
      });
      tail = result.catch(() => {});
      return result;
    },
    answersPrivateDm(dm: PinnedDm): boolean {
      return opts.privateDm !== undefined && opts.privateDmAnswers === true && privateDmOpen(dm);
    },
    readOrigin(): TurnOrigin {
      // Keyed on the caller's own turn, not on `active`: a loop-broken prompt
      // that outlives its admission keeps its origin after the next admission
      // starts. A settled turn's origin was reset to run.
      const turn = context.getStore();
      return turn ? { ...turn.origin } : { kind: "run" };
    },
    activeAdmission(): AdmissionToken | undefined {
      // Keyed on the caller's own turn, like readOrigin, and gated on the turn
      // still being live: the token is present only while the operation's prompt
      // chain is in flight. A loop-broken prompt that outlives its admission
      // keeps it — release runs when that prompt settles — but a settled
      // operation returns nothing here, even from a descendant context that
      // inherited the turn before release.
      const turn = context.getStore();
      return turn?.live ? turn.token : undefined;
    },
    readAdmittedOrigin(): TurnOrigin | undefined {
      const turn = context.getStore();
      if (!turn || turn.released) return undefined;
      return { ...turn.origin };
    },
    markReplied(token: AdmissionToken): void {
      replied.add(token);
    },
    hasReplied(token: AdmissionToken): boolean {
      return replied.has(token);
    },
    releaseSession(target: RunSession): void {
      try {
        targetSubscriptions.get(target)?.();
      } catch {
        // the session is being disposed either way
      }
      targetSubscriptions.delete(target);
    },
    jobPosted(post: { channelId: string; text: string }): void {
      const origin = context.getStore()?.origin;
      if (origin?.kind === "cron") posts.add({ job: origin.job, at: new Date(), ...post });
    },
    lend(capability: string, value: unknown): void {
      loans.set(capability, value);
    },
    lent(capability: string): unknown {
      return loans.get(capability);
    },
    isClosed: () => closed,
    close(): void {
      closed = true;
      // An already started prompt keeps its metadata through agent_end.
      ready(); // also releases startup admissions if session creation failed
      conversations.stop();
    },
    // Waits for the queue, for stopped jobs, and for the unfinished prompts and reply attempts
    // of the conversations, then closes them. Not for a stopped voice prompt that still runs.
    async drain(): Promise<void> {
      await tail;
      await stoppedJobs;
      await conversations.close();
    },
  };
  return admission;
}

// Ask the session to stop a loop-broken prompt. A missing or rejected abort()
// is logged; nothing waits on it.
function requestStop(session: RunSession | undefined, log: (m: string) => void): void {
  Promise.resolve()
    .then(() => {
      if (typeof session?.abort !== "function") throw new Error("the session has no abort()");
      return session.abort();
    })
    .catch((err: unknown) => {
      const m = err instanceof Error ? err.message : String(err);
      log(
        `[bob] loop breaker: could not signal the session to stop (${m}); the turn keeps its origin binding until its prompt settles`,
      );
    });
}

// Wait at most `ms` for `p`; true when it settled (either way), false when the
// bound elapsed first. The timer is cleared either way, so a settled turn
// leaves nothing holding the event loop.
async function settledWithin(p: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Dependency injection through pi's per-loader event bus. This passes the
// runtime-owned service at extension load, never per-turn metadata. No module
// singleton, environment payload, or prompt tag crosses the loader boundary.
const SERVICE = "bob:turn-admission";
// bob#356: the origin the RUNTIME declares for a session no admission serves —
// today only an operator's one-shot `bob run` ({kind:"run"}). Absent for every
// other session (a mail turn, an interactive launch), so nothing defaults to it.
const SESSION_ORIGIN_SERVICE = "bob:session-origin";
// bob#604: declared for a one-shot session that answers one mail. It is not an origin:
// `boundOrigin` stays undefined in that session.
const MAIL_TURN_SERVICE = "bob:mail-turn";
// bob#609: the same for an interactive `bob launch`.
const LAUNCH_SERVICE = "bob:launch";
// bob#356 V2a: the resident reachy capability's speech bridge, handed to the
// FRESH voice session so its `reachy_say` sends through the one live sidecar
// link (the sidecar accepts one connection). The function is a runtime service,
// not prompt or model text; it decides by the voice turn's bound origin.
const VOICE_SPEECH_SERVICE = "bob:voice-speech";
// bob#478: the Discord DMs the agent's Google policy reserves, read by the
// session factory. The discord capability takes them from here, not from its config.
const PROTECTED_CHANNELS_SERVICE = "bob:protected-channels";
const PRIVATE_DM_SERVICE = "bob:private-dm";
// bob#579 slice 2: the Discord hand-over for provider notices.
const PROVIDER_NOTICE_SERVICE = "bob:provider-notice";
// bob#234: this session is a conversation's or a job run's, on the primary or on a
// fallback. It borrows what the resident session has once.
const BORROWER_SERVICE = "bob:borrower";

export type Borrower = "primary" | "fallback";

// bob#234: the loan that names the resident session's protected Discord channels.
export const LENT_PROTECTED = "bob:lent-protected-channels";

export type VoiceSpeech = (text: string) => Promise<unknown>;

const voiceSpeechByAdmission = new WeakMap<object, VoiceSpeech>();

/** The resident capability registers its speech path once its link is wired. */
export function registerVoiceSpeech(admission: TurnAdmission, speak: VoiceSpeech): void {
  voiceSpeechByAdmission.set(admission, speak);
}

/** The speech bridge for an admission, or undefined when no capability registered
 *  one. Undefined is a refusal: a voice turn with no way to speak acts on nothing. */
export function getRegisteredVoiceSpeech(admission: TurnAdmission): VoiceSpeech | undefined {
  return voiceSpeechByAdmission.get(admission);
}

export function admissionEventBus(admission: TurnAdmission): EventBus {
  return runtimeEventBus({ admission });
}

/** The loader's event bus carrying whichever runtime services this session has:
 *  the turn admission (persistent runtime), the declared session origin
 *  (one-shot run), and a Google-granted agent's protected channels and private DM. */
export function runtimeEventBus(services: {
  admission?: TurnAdmission;
  sessionOrigin?: TurnOrigin;
  mailTurn?: boolean;
  launch?: boolean;
  voiceSpeech?: VoiceSpeech;
  protectedChannels?: readonly string[];
  privateDm?: PinnedDm;
  providerNotice?: ProviderNoticeService;
  borrower?: Borrower;
}): EventBus {
  const bus = createEventBus();
  const { admission, sessionOrigin, voiceSpeech, protectedChannels, privateDm, providerNotice } =
    services;
  const { borrower } = services;
  if (admission) {
    bus.on(SERVICE, (receive) => {
      (receive as (value: TurnAdmission) => void)(admission);
    });
  }
  if (sessionOrigin) {
    const frozen = approvedOrigin(sessionOrigin);
    bus.on(SESSION_ORIGIN_SERVICE, (receive) => {
      (receive as (value: TurnOrigin) => void)({ ...frozen });
    });
  }
  if (services.mailTurn === true) {
    bus.on(MAIL_TURN_SERVICE, (receive) => {
      (receive as (value: true) => void)(true);
    });
  }
  if (services.launch === true) {
    bus.on(LAUNCH_SERVICE, (receive) => {
      (receive as (value: true) => void)(true);
    });
  }
  if (voiceSpeech) {
    bus.on(VOICE_SPEECH_SERVICE, (receive) => {
      (receive as (value: VoiceSpeech) => void)(voiceSpeech);
    });
  }
  if (protectedChannels) {
    const channels = [...protectedChannels];
    bus.on(PROTECTED_CHANNELS_SERVICE, (receive) => {
      (receive as (value: ReadonlySet<string>) => void)(new Set(channels));
    });
  }
  if (admission && privateDm) {
    const admit = (text: string, link: PrivateDmLink) =>
      admission.admitPrivateDm(privateDm, text, link);
    const answersNow = () => admission.answersPrivateDm(privateDm);
    bus.on(PRIVATE_DM_SERVICE, (receive) => {
      (receive as (value: PrivateDmIngress) => void)({ ...privateDm, admit, answersNow });
    });
  }
  if (providerNotice) {
    bus.on(PROVIDER_NOTICE_SERVICE, (receive) => {
      (receive as (value: ProviderNoticeService) => void)(providerNotice);
    });
  }
  if (borrower) {
    bus.on(BORROWER_SERVICE, (receive) => {
      (receive as (value: Borrower) => void)(borrower);
    });
  }
  return bus;
}

export function getTurnAdmission(pi: {
  events: Pick<EventBus, "emit">;
}): TurnAdmission | undefined {
  let admission: TurnAdmission | undefined;
  pi.events.emit(SERVICE, (value: TurnAdmission) => {
    admission = value;
  });
  return admission;
}

/** The resident capability's speech bridge for this session, when the runtime
 *  supplied one (a fresh voice session). */
export function getVoiceSpeech(pi: { events: Pick<EventBus, "emit"> }): VoiceSpeech | undefined {
  let speech: VoiceSpeech | undefined;
  pi.events.emit(VOICE_SPEECH_SERVICE, (value: VoiceSpeech) => {
    speech = value;
  });
  return speech;
}

/** The Discord channels the runtime protects in this session; empty when it protects none. */
export function getProtectedChannels(pi: { events: Pick<EventBus, "emit"> }): ReadonlySet<string> {
  let channels: ReadonlySet<string> = new Set();
  pi.events.emit(PROTECTED_CHANNELS_SERVICE, (value: ReadonlySet<string>) => {
    channels = value;
  });
  return channels;
}

/** The private DM ingress of this session, when the runtime supplied one. */
export function getPrivateDm(pi: { events: Pick<EventBus, "emit"> }): PrivateDmIngress | undefined {
  let ingress: PrivateDmIngress | undefined;
  pi.events.emit(PRIVATE_DM_SERVICE, (value: PrivateDmIngress) => {
    ingress = value;
  });
  return ingress;
}

/** The provider-notice hand-over of this session, when the runtime supplied one. */
export function getProviderNotice(pi: {
  events: Pick<EventBus, "emit">;
}): ProviderNoticeService | undefined {
  let notice: ProviderNoticeService | undefined;
  pi.events.emit(PROVIDER_NOTICE_SERVICE, (value: ProviderNoticeService) => {
    notice = value;
  });
  return notice;
}

/** Set in the session of a conversation and of a job's run: the provider it was built for. */
export function getBorrower(pi: { events: Pick<EventBus, "emit"> }): Borrower | undefined {
  let borrower: Borrower | undefined;
  pi.events.emit(BORROWER_SERVICE, (value: Borrower) => {
    borrower = value;
  });
  return borrower;
}

/** What the resident session's `capability` lends to that session. */
export function borrowed(pi: { events: Pick<EventBus, "emit"> }, capability: string): unknown {
  const value = getTurnAdmission(pi)?.lent(capability);
  if (value === undefined)
    throw new Error(`bob: the resident session's ${capability} capability lends nothing`);
  return value;
}

/**
 * bob#234: for a capability whose tools hold a connection or running processes. In the
 * session of a conversation or of a job's run it registers the resident session's own
 * tools and returns true: the caller then opens nothing itself.
 */
export function borrowTools(pi: ExtensionAPI, capability: string): boolean {
  if (getBorrower(pi) === undefined) return false;
  for (const tool of borrowed(pi, capability) as ToolDefinition[]) pi.registerTool(tool);
  return true;
}

/** The other half: `pi` for the capability to register with. In the resident session
 *  (BOB_PERSISTENT) each tool is also lent to those sessions. */
export function lendTools(
  pi: ExtensionAPI,
  capability: string,
): Pick<ExtensionAPI, "registerTool" | "on"> {
  const admission = getTurnAdmission(pi);
  if (admission === undefined || process.env.BOB_PERSISTENT !== "1") return pi;
  const tools: unknown[] = [];
  admission.lend(capability, tools);
  return {
    on: pi.on.bind(pi) as ExtensionAPI["on"],
    registerTool: ((tool: ToolDefinition) => {
      tools.push(tool);
      pi.registerTool(tool);
    }) as ExtensionAPI["registerTool"],
  };
}

/** The runtime-declared origin of this session, when the runtime declared one. */
export function getSessionOrigin(pi: { events: Pick<EventBus, "emit"> }): TurnOrigin | undefined {
  let origin: TurnOrigin | undefined;
  pi.events.emit(SESSION_ORIGIN_SERVICE, (value: TurnOrigin) => {
    origin = value;
  });
  return origin;
}

/** Whether the runtime declared this session a one-shot mail turn (bob#604). */
export function isMailTurn(pi: { events: Pick<EventBus, "emit"> }): boolean {
  let mailTurn = false;
  pi.events.emit(MAIL_TURN_SERVICE, () => {
    mailTurn = true;
  });
  return mailTurn;
}

/** Whether the runtime declared this session an interactive `bob launch` (bob#609). */
export function isLaunch(pi: { events: Pick<EventBus, "emit"> }): boolean {
  let launch = false;
  pi.events.emit(LAUNCH_SERVICE, () => {
    launch = true;
  });
  return launch;
}

/**
 * bob#356: the origin a tool call is BOUND to, or undefined. In a session an
 * admission serves (the persistent runtime), only an admitted turn binds one:
 * a call outside every admission gets nothing, never `run`. Otherwise only an
 * origin the runtime declared for the whole session binds (an operator's
 * one-shot run). No service at all — undefined.
 */
export function boundOrigin(services: {
  admission?: Pick<TurnAdmission, "readAdmittedOrigin">;
  sessionOrigin?: TurnOrigin;
}): TurnOrigin | undefined {
  if (services.admission) return services.admission.readAdmittedOrigin();
  return services.sessionOrigin ? { ...services.sessionOrigin } : undefined;
}
