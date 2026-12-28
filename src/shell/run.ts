// `bob run <name> [prompt]` — invoke an onboarded agent for a short-lived,
// `claude -p`-style task: spin up a fresh session, send one prompt, capture
// the assistant's final text, exit.
//
// THERE IS ONE SESSION BUILDER: `createPiRunSession` below is a thin wrapper
// over the runtime factory in session.ts, so `bob run`, the persistent runtime,
// the launcher (`bob launch`), the mail consumer, onboarding and alignment all
// stand up the same session from the same place. bob never spawns the pi CLI
// and never builds pi argv — an argv built here is a second policy surface,
// which is how a caller's arguments used to widen the role ceiling.
//
// EVERY launch path resolves the tool policy HERE: the session factory gets it
// through RunSessionConfig (required — see the interface), so there is no path
// that starts an agent session without it. In the interactive mode the same
// resolved policy is what the factory creates the session with.
//
// Config resolution:
//   - provider + model come from ~/agents/<name>/bob.yaml (`provider:` block)
//   - soul.md is appended to pi's system prompt, preserving the agent's persona
//   - per-agent credentials live in ~/agents/<name>/.pi-agent/{auth,models}.json
//     (the old launcher's PI_CODING_AGENT_DIR) — we point pi's ModelRuntime at
//     that dir so the exe-dev-gateway baseUrl override and auth.json are honored
//     without env juggling.
//
// Model override is per-call (`opts.model`): it replaces the bob.yaml model
// for this invocation only.

import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  buildMailTurnPrompt,
  formatMailTurnResult,
  MAIL_TURN_INPUT_MAX_BYTES,
  parseMailTurnInput,
} from "../capabilities/tps-mail/prompt.js";
import { parseTaskBinding, type TaskBinding } from "../capabilities/work/task-binding.js";
import {
  type PrivateAnswersBlock,
  type ProviderFallbackEntry,
  type ProviderLimitsBlock,
  readAgentRole,
  readBlock,
  readCapabilities,
  readCron,
  readExplorationBudget,
  readPrivateAnswers,
  readProviderField,
  readProviderLimits,
  readResident,
  readRunLimits,
  readSessionBudget,
  readToolLoopLimit,
  readTools,
  readWorkRoot,
} from "./bob-yaml.js";
import { buildIdentityLine, readBuildInfo } from "./build-info.js";
import {
  assertConditionalTools,
  capabilityConfigEnv,
  type ResolvedCapability,
  resolveCapabilities,
} from "./capability-loader.js";
import {
  buildNarrationContinueTurn,
  CONTINUE_TURN,
  createCompactionObserver,
  DEFAULT_MAX_NARRATION_REPROMPTS,
  DEFAULT_MAX_REASONING_REPROMPTS,
  evaluateCompletion,
  failureText,
  invalidFinalMarkerNote,
  isNarrationEnding,
  parseFinalMarkers,
  REASONING_CONTINUE_TURN,
  readWorktreeStatus,
  readWorktreeStatusResult,
  type SilenceReason,
} from "./compaction-contract.js";
import { collectCredentialPaths } from "./confined-read.js";
import { configHoldsWeb, gatedNoteInjection } from "./data-class.js";
import {
  captureRepositoryState,
  captureWorkRootSnapshot,
  checkWorkRootEditEvidence,
  isCommandRunnerTool,
  isVerifiedEdit,
  type RepositoryState,
  repositoryWithinWorkRoot,
  resolveWorkRoot,
  type WorkRootLaunchSnapshot,
} from "./edit-evidence.js";
import { DEFAULT_MAX_EMPTY_RESPONSE_RETRIES } from "./empty-response.js";
import {
  EXPLORATION_INSTRUCTION,
  ExplorationBudgetDetector,
  ExplorationBudgetExhaustedError,
  explorationExhaustedMessage,
  explorationInstructionMessage,
} from "./exploration-budget.js";
import {
  type FlairBootstrapTarget,
  loadFlairBootstrapContext,
  flairBootstrapTarget as resolveFlairBootstrapTarget,
} from "./flair-bootstrap.js";
import { canHoldGooglePolicy } from "./google-broker/policy.js";
import { defaultHostRoot } from "./host-grant.js";
import type { BobRole, CronEntry } from "./index.js";
import { repromptWhileNarrating } from "./narration-retry.js";
import { resolveAdoptedConfig } from "./position-runtime.js";
import {
  editToolFilePath,
  PrMemoryCollector,
  type PrMemorySeams,
  type PrRoundEvidence,
  recallPrMemoryRound,
  roundOutcomeFromRun,
  writePrMemoryRound,
} from "./pr-memory.js";
import {
  DEFAULT_PROVIDER_REGISTRY,
  type ProviderRecord,
  type ProviderRegistry,
  providerRecord,
  resolveRuntimeProviderName,
} from "./provider-registry.js";
import { repromptWhileReasoningOnly } from "./reasoning-retry.js";
import { createRequestUsageTracker } from "./request-usage.js";
import { loadRole } from "./role-loader.js";
import {
  boundMessage,
  createRunBounds,
  RunAbortedError,
  type RunBounds,
  type RunLimitsBlock,
  type RunTimer,
  raceTimeout,
  resolveRunLimits,
  type TerminationReason,
  TIMED_OUT,
} from "./run-bounds.js";
import {
  createBobRuntimeFactory,
  type PrivateSetPoints,
  promptSession,
  providerKeyConsumedMessage,
  providerKeyWasConsumed,
  runInteractiveSession,
  type SessionDeps,
} from "./session.js";
import type { ModelLimits, ThinkingSetting } from "./session-budget.js";
import { applyMailTurnPolicy, resolveToolPolicy, type ToolPolicy } from "./tool-allowlist.js";
import {
  DEFAULT_TOOL_LOOP_LIMIT,
  LOOP_ABORT_GRACE_MS,
  loopBreakMessage,
  ToolLoopDetector,
  ToolLoopError,
} from "./tool-loop.js";
import { TrailRecorder } from "./trail/record.js";
import type { TurnAdmission } from "./turn-admission.js";
import { originValidationError, type TurnOrigin } from "./turn-origin.js";
import {
  rejectUnrecoveredEmptyResponse,
  UnrecoveredEmptyResponseError,
} from "./unrecovered-empty-response.js";

// Same regex as init.ts AGENT_NAME — names are filesystem paths, keep them
// strict-safe (no `..`, no `/`, no newlines).
const AGENT_NAME = /^[a-z0-9-]+$/;

// --- Run-log sizing + retention (see issue #146) --------------------------------
//
// The per-run log used to grow QUADRATICALLY with a long message: every
// `message_update` event carried `partial`, the whole assistant message so far,
// and it was appended once per streamed token. On a real builder that meant a
// 2.6 GB log for one 2h35m run and 15 GB in `runs/` on a 40 GB disk — the disk
// fills, the agent dies mid-task, and the logger swallows the disk-full error.
//
// DEFAULT_RUNLOG_DELTA_CAP_BYTES: the per-run DELTA cap. It caps the STREAMED
// DELTA events only — message_update, tool_execution_update,
// bash_execution_update and queue_update, the four events that repeat per stream
// chunk (`isDeltaEvent`). Once the log reaches this many bytes those deltas stop
// being written; every NON-delta event — tool calls and results, errors,
// lifecycle, the *_end finals, the done line — keeps coming, and exactly one line
// records that the DELTA cap was hit.
//
// The consequence, stated plainly (README + PR body say the same): past the cap
// the deltas are dropped; `message_end` still records each final message once, so
// content is recoverable there; a crash before a `message_end` loses that
// message's post-cap tail.
//
// What this does NOT bound, just as plainly: the NON-delta records. They keep
// coming past the cap without limit, and retention's budget is a sweep at run
// start, not a per-run limit — so a run that emits hundreds of thousands of tool
// events writes every one of them, and one run can exceed the budget before the
// next run's sweep sees it. The cap bounds the deltas; the budget bounds what a
// series of runs leaves behind.
const DEFAULT_RUNLOG_DELTA_CAP_BYTES = 50 * 1024 * 1024; // 50 MB

// RUNLOG_KEEP / RUNLOG_BUDGET_BYTES: on run start, the newest RUNLOG_KEEP logs
// are always kept; older ones are deleted oldest-first once their combined size
// exceeds RUNLOG_BUDGET_BYTES. A log still being written is never touched
// (retention runs before the current run's file exists, and a live sibling's
// fresh mtime keeps it in the newest-K window). Retention FAILS SAFE: a log is
// pruned only when we can POSITIVELY show its run is finished — it has no lock at
// all, or its lock names a provably dead PID. A lock that exists but cannot be
// read, or whose content is not EXACTLY a PID (the whole content as digits), is
// KEPT.
//
// The one state that would defeat that rule — an ACTIVE run whose log has no lock
// at all — is not reachable: a run takes its lock BEFORE it creates its log file,
// and a run that cannot take its lock writes no log (see runAgent's setup).
const RUNLOG_KEEP = 5;
const RUNLOG_BUDGET_BYTES = 500 * 1024 * 1024; // 500 MB for logs older than newest-K

// Retention result so a caller (or test) can assert what was pruned.
export interface RunLogRetentionResult {
  // Newest logs left untouched (capped at the number of logs present).
  kept: number;
  // Filenames of older logs deleted to honor the budget.
  removed: string[];
  // Combined bytes of the (now-pruned) non-newest logs after deletion.
  remainingBytes: number;
}

// True when `logPath` has a sidecar lock (`<logPath>.lock`) that shows the run is
// NOT finished, so retention must keep the log. Retention FAILS SAFE (issue #146,
// round 5): a log is pruned only when we can POSITIVELY show its run is finished.
//
//     no lock file          -> the run removed it at the end  -> finished, prunable
//     lock names a live PID -> the run is still writing       -> KEEP
//     lock unreadable       -> cannot show it is finished     -> KEEP (fail safe)
//     lock unparsable       -> cannot show it is finished     -> KEEP (fail safe)
//     lock names a dead PID -> ESRCH; the run is gone         -> prunable
//
// "Unparsable" means the whole content is not a PID — not merely that it starts
// with something that is not one. `parseInt` reads the longest digit PREFIX, so
// it turns "123garbage" into 123 and the lock's fate would turn on a number it
// never named; the check below is digits-only, all of it.
//
// `process.kill(pid, 0)` probes liveness without signaling the target: it throws
// ESRCH for a dead PID and EPERM for a live PID we can't signal (different uid),
// so "no throw, or EPERM" means the run is live.
function logHasLiveLock(logPath: string): boolean {
  const lockPath = `${logPath}.lock`;
  // No lock at all: the run dropped its lock at run end, so it is finished and the
  // log is prunable. Distinguishing this from a PRESENT but unreadable lock is
  // exactly what lets the unreadable case fail safe below.
  if (!existsSync(lockPath)) return false;
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch {
    // The lock exists but cannot be read (perms, or a directory named as the lock).
    // We cannot show the run is finished, so keep the log.
    return true;
  }
  // The lock must name a PID and nothing else: the WHOLE trimmed content is
  // digits. `Number.parseInt("123garbage", 10)` is 123, so a prefix test would
  // read a lock whose content is not a PID as the PID 123 — and then decide the
  // log's fate on it (prunable if that PID happens to be dead). Not a PID means
  // unparsable, and unparsable KEEPS the log.
  const text = raw.trim();
  if (!/^[0-9]+$/.test(text)) {
    // The lock exists but does not name a PID. We cannot show the run is finished,
    // so keep the log.
    return true;
  }
  const pid = Number(text);
  // A digits-only string can still fail to be a PID: the empty string is refused
  // above, a very long one overflows to Infinity, and 0 is not a PID. All three
  // are unparsable, so they keep the log too.
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true; // live
  } catch (err) {
    // EPERM = a live PID we aren't allowed to signal (still alive) -> keep.
    // ESRCH = gone; a dead PID is a finished run -> the log is prunable.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// On run start: keep the newest `keep` logs untouched and, of the older ones,
// delete the oldest-first until their combined size is at or under
// `budgetBytes`. Never touches a run still in progress — its sidecar lock
// (`<log>.lock`, which names the run's PID) protects it; a lock whose PID is dead
// (a crashed or finished run) is treated as finished and pruned like any other
// (see logHasLiveLock).
export function pruneOldRunLogs(
  dir: string,
  opts: { keep?: number; budgetBytes?: number } = {},
): RunLogRetentionResult {
  const keep = opts.keep ?? RUNLOG_KEEP;
  const budgetBytes = opts.budgetBytes ?? RUNLOG_BUDGET_BYTES;
  if (!existsSync(dir)) return { kept: 0, removed: [], remainingBytes: 0 };
  // Newest-first by mtime so the most recent runs are protected first.
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const st = statSync(join(dir, f));
      return { name: f, mtimeMs: st.mtimeMs, size: st.size };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const older = files.slice(keep);
  let remainingBytes = older.reduce((sum, f) => sum + f.size, 0);
  const removed: string[] = [];
  // `older` is newest→oldest, so iterate its tail (oldest) first.
  for (let i = older.length - 1; i >= 0; i--) {
    if (remainingBytes <= budgetBytes) break;
    const f = older[i];
    const logPath = join(dir, f.name);
    // A run still in progress drops a sidecar lock naming its PID; never unlink
    // such a log (its writer would keep writing to a now-deleted path). A dead-PID
    // (stale) lock, or no lock, marks a finished run — prunable.
    if (logHasLiveLock(logPath)) continue;
    try {
      unlinkSync(logPath);
      // A stale lock left by a crashed run goes with its log so we do not
      // accumulate orphan locks; best-effort — a missing lock is the common case.
      try {
        unlinkSync(`${logPath}.lock`);
      } catch {
        // best-effort
      }
      remainingBytes -= f.size;
      removed.push(f.name);
    } catch {
      // Best-effort: a file we can't delete (race, perms) leaves the budget
      // slightly over rather than throwing into run start.
    }
  }
  return { kept: Math.min(keep, files.length), removed, remainingBytes };
}

// --- Run-log projection (issue #146, round 5) -----------------------------------
//
// The log used to copy each session event WHOLE and strip the snapshot fields it
// already knew about. Each review round then found one more accumulated field it
// did not know about — message_update's growing `partial` and `message`, then
// tool_execution_update's cumulative `partialResult`, then queue_update's whole
// steering/follow-up queues — because a denylist can only ever be as complete as
// the last field someone remembered. The projection inverts that: a field
// WHITELIST mapping every event type in pi 0.84.3's event unions (pi-agent-core's
// AgentEvent and pi-coding-agent's AgentSessionEvent, enumerated from the
// installed `.d.ts`) to exactly the fields worth logging.
//
//     - streamed updates log their increment only: message_update the inner event
//       kind, its content block index and its delta — never `partial` or
//       `message`, and never the whole event. The other three name their bound
//       exactly: tool_execution_update the call's IDENTIFIERS (no `partialResult`,
//       the cumulative tool output, which is logged once on tool_execution_end),
//       queue_update the COUNTS (never the steering/follow-up text), and
//       bash_execution_update its per-chunk delta;
//     - entry_appended logs a bounded SUMMARY of the entry it carries — its type
//       (and a custom entry's `customType`), its id, and the serialized size — and
//       never the entry itself: `entry` is an extension's own opaque payload, and
//       an extension that appends a growing snapshot would otherwise put that
//       growth back into the log;
//     - `*_end` events log the final content exactly once;
//     - an event type the projection does not name logs `{ type, unknownEvent:
//       true }` and none of its payload.
//
// Because each record's shape depends only on the event's own named fields, and a
// value that can grow (the entry) is reduced to its size, a record never grows
// with the events before it, so the log stays linear in the number of events
// rather than in their accumulated payload. The records the DELTA cap does not
// cover are NOT bounded by it — see DEFAULT_RUNLOG_DELTA_CAP_BYTES.

// The event types the DELTA cap drops once it is hit (see
// DEFAULT_RUNLOG_DELTA_CAP_BYTES): the streamed updates that repeat per stream
// chunk — a growing message, a cumulative tool result, a streaming bash delta, a
// queue snapshot. Every other event is a NON-delta and is ALWAYS written, even
// past the cap, so the log stays a faithful post-mortem.
export function isDeltaEvent(type: unknown): boolean {
  return (
    type === "message_update" ||
    type === "tool_execution_update" ||
    type === "bash_execution_update" ||
    type === "queue_update"
  );
}

// A short random suffix so two runs that start in the same millisecond get
// distinct log filenames — and therefore distinct locks. 6 random bytes
// (crypto, 2^48) against a millisecond timestamp and a PID: not a secret, just
// enough entropy that a collision is not a thing that happens.
function randomLogSuffix(): string {
  return randomBytes(6).toString("hex");
}

// A session event as it reaches the log: pi's events, widened to a plain record.
type EventRecord = Record<string, unknown>;

// How many bytes a value takes when it is serialized, or 0 when it cannot be
// serialized at all (a cycle) — the size WITHOUT the bytes, which is what lets a
// record say how big the payload it dropped was. The intermediate string is not
// kept; only its length is.
function serializedBytes(value: unknown): number {
  if (value === undefined) return 0;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? 0 : Buffer.byteLength(json);
  } catch {
    return 0;
  }
}

// Copy the named fields, dropping the ones the event does not carry, so a record
// holds exactly what it logs (no `undefined` keys).
function projectFields(event: EventRecord, keys: readonly string[]): EventRecord {
  const out: EventRecord = { type: event.type };
  for (const k of keys) {
    if (event[k] !== undefined) out[k] = event[k];
  }
  return out;
}

// Map one session event to the fields the run log records. See the block comment
// above for the shape and why it is a whitelist.
export function projectRunLogRecord(event: EventRecord): EventRecord {
  const type = event.type;
  switch (type) {
    // Lifecycle: no payload of their own.
    case "agent_start":
    case "turn_start":
    case "agent_settled":
    case "summarization_retry_finished":
      return { type };

    // The message, logged once (message_start) or once final (message_end).
    case "message_start":
    case "message_end":
      return projectFields(event, ["message"]);

    // message_update: the inner stream event's KIND, the content block it belongs
    // to, and its increment only. Never `partial` (the whole message so far) or
    // `message` (its growing shallow copy) — that pair is what made the log
    // quadratic. The delta reconstructs the message and message_end carries the
    // final one once.
    case "message_update": {
      const inner = (event.assistantMessageEvent ?? {}) as EventRecord;
      const out: EventRecord = { type };
      if (inner.type !== undefined) out.kind = inner.type;
      // `contentIndex` is the delta's OWN block (pi-ai's AssistantMessageEvent:
      // every text/thinking/tool-call event carries it). Without it a delta is
      // just text with no place to go: the message as a whole arrives on
      // message_end, so a run that dies before one would leave deltas from
      // several blocks — thinking, text, tool-call arguments — that nothing can
      // attribute or reassemble. It is a small integer per delta, so keeping it
      // costs nothing and does not grow.
      if (inner.contentIndex !== undefined) out.contentIndex = inner.contentIndex;
      if (inner.delta !== undefined) out.delta = inner.delta;
      return out;
    }

    // tool_execution_start: the call and its args, logged once.
    case "tool_execution_start":
      return projectFields(event, ["toolCallId", "toolName", "args"]);
    // tool_execution_update: NO `partialResult` — it is the CUMULATIVE tool output
    // (a long `bash` run streams the whole output on every update); the result is
    // logged once, on tool_execution_end.
    case "tool_execution_update":
      return projectFields(event, ["toolCallId", "toolName"]);
    // tool_execution_end: the final result, logged once.
    case "tool_execution_end":
      return projectFields(event, ["toolCallId", "toolName", "result", "isError"]);

    // turn_end: the turn's final message and the tool results it produced, once.
    case "turn_end":
      return projectFields(event, ["message", "toolResults"]);

    // agent_end: each low-level run's OWN `messages`, logged UNCHANGED (issue
    // #139). They are that run's own newMessages, not the accumulated history, so
    // they are already bounded by the run — never slice them against a running
    // count (a shorter retry or failure run would silently lose messages).
    case "agent_end":
      return projectFields(event, ["messages", "willRetry"]);

    // queue_update: the COUNTS only — never the steering/follow-up text, which is
    // the whole pending queue repeated on every update.
    case "queue_update":
      return {
        type,
        steeringCount: Array.isArray(event.steering) ? event.steering.length : 0,
        followUpCount: Array.isArray(event.followUp) ? event.followUp.length : 0,
      };

    // bash_execution_update: the per-chunk output delta (already an increment).
    case "bash_execution_update":
      return projectFields(event, ["id", "delta"]);

    case "compaction_start":
      return projectFields(event, ["reason"]);
    case "compaction_end":
      return projectFields(event, ["reason", "result", "aborted", "willRetry", "errorMessage"]);

    case "auto_retry_start":
      return projectFields(event, ["attempt", "maxAttempts", "delayMs", "errorMessage"]);
    case "auto_retry_end":
      return projectFields(event, ["success", "attempt", "finalError"]);
    case "summarization_retry_scheduled":
      return projectFields(event, ["attempt", "maxAttempts", "delayMs", "errorMessage"]);
    case "summarization_retry_attempt_start":
      return projectFields(event, ["source", "reason"]);

    // entry_appended: a BOUNDED SUMMARY of the entry, never the entry. `entry` is
    // an extension's own opaque payload (session-manager.d.ts: CustomEntry.data,
    // BranchSummaryEntry.details, CustomMessageEntry.content), and an extension
    // that appends a growing state snapshot makes the entry grow with the SESSION,
    // not with the event — logging it whole re-introduces exactly the growth this
    // projection removes. Identity and size instead: what it was, and what it
    // would have cost to keep.
    case "entry_appended": {
      const entry = (event.entry ?? {}) as EventRecord;
      const out: EventRecord = { type };
      if (entry.type !== undefined) out.entryType = entry.type;
      if (entry.customType !== undefined) out.entryCustomType = entry.customType;
      if (entry.id !== undefined) out.entryId = entry.id;
      out.entryBytes = serializedBytes(event.entry);
      return out;
    }
    case "session_info_changed":
      return projectFields(event, ["name"]);
    case "thinking_level_changed":
      return projectFields(event, ["level"]);

    default:
      // An event type the projection does not name: the type alone, none of its
      // payload. A future pi event is logged as unrecognised rather than copied
      // whole (which is how each previous round's accumulated field got in).
      return { type, unknownEvent: true };
  }
}

// A minimal view of what a `run` task needs from a pi AgentSession. Keeping
// our own slim type (rather than pi's full AgentSession) is what lets tests
// inject a fake session without standing up the whole SDK.
export interface RunSession {
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
  // Send a turn. `expandPromptTemplates: false` is how bob sends a prompt: the
  // text is the prompt, and nothing bob did not declare can interpret it (no
  // command, prompt-template or skill expansion). The persistent runtime also
  // uses `streamingBehavior` to steer a running turn.
  prompt(
    text: string,
    options?: { expandPromptTemplates?: boolean; streamingBehavior?: "steer" | "followUp" },
  ): Promise<void>;
  // Best-effort final assistant text, used as a fallback when no text_delta
  // events were observed (e.g. providers/transports that don't stream).
  readonly messages?: ReadonlyArray<unknown>;
  // Best-effort idle barrier — pi's AgentSession exposes `agent.waitForIdle()`;
  // the persistent runtime awaits it before disposing so a SIGTERM doesn't cut
  // off an in-flight turn. Optional so a fake session in tests need not provide
  // it. (pi's AgentSession doesn't expose this method directly, so the real
  // persistent factory wraps it — see persistent.ts.)
  waitForIdle?(): Promise<void>;
  // Stop an in-flight turn. pi's AgentSession exposes `abort()`, which resolves
  // once the agent is idle; bob calls it when a bound or loop break ends a run.
  // Optional so a fake session in tests need not provide it; without it, bob
  // cannot confirm the session stopped.
  abort?(): Promise<void>;
  // Queue a message for the agent. pi's AgentSession `steer()` only queues; it
  // never starts a turn. pi delivers the queue at the start of its next agent
  // run, after each assistant turn, and in the continuation it runs after an
  // auto-compaction. A one-shot run sends its compaction note this way.
  // Optional so a fake session in tests need not provide it; without it, the
  // note is not sent.
  steer?(text: string): Promise<void>;
  // bob#579 slice 4: the session tree, when this session keeps one. A refused
  // prompt is moved back out of a KEPT session before the same text runs on
  // another provider; a session without this cannot be moved back, and the
  // turn fails instead of repeating the prompt. `navigate` is pi's
  // `navigateTree(id, { summarize: false })`.
  sessionTree?: {
    leafId(): string | null;
    branch(): ReadonlyArray<{
      id: string;
      type: string;
      parentId?: string | null;
      message?: { role?: string };
    }>;
    navigate(targetId: string): Promise<{ cancelled: boolean }>;
  };
  // bob#579 slice 4: what a probe turn needs — pi's auto-retry and the row's
  // retries off, and each request bounded by `timeoutMs`. Only an empty answer is
  // asked for again, as in any turn. Returns the restore, run on success and on
  // failure. A session without it cannot be probed, and the turn fails.
  beginProbe?(timeoutMs: number): () => void;
  // bob#234: append a text to the history without a model call. Called only while
  // nothing runs on the session.
  addNote?(text: string): void | Promise<void>;
  // bob#234: called before each turn on a session of a conversation or of a scheduled job,
  // for its compaction observer. A message that the turn before left queued is dropped.
  beginTurn?(): void;
  // pi's own: drop what is queued.
  clearQueue?(): unknown;
  dispose(): void;
}

// Inputs the session factory needs to stand up a pi session for an agent.
// Resolved from bob.yaml/soul.md + the per-call model override before the
// factory is called, so a fake factory in tests doesn't need filesystem access.
export interface RunSessionConfig {
  // bob#625: the process's audit-trail recorder, when this session has one.
  trail?: import("./trail/record.js").TrailRecorder;
  // pi provider id (already mapped from the bob provider, e.g.
  // exe-dev-gateway → anthropic).
  provider: string;
  readonly providerRecord?: ProviderRecord;
  // Model id to run. Per-call override wins over bob.yaml.
  model: string;
  // Appended system prompt (soul.md contents). Empty string when no soul.
  appendSystemPrompt: string;
  buildIdentity?: string;
  // bob#254 — the Flair bootstrap block, when the agent's resolved capabilities
  // include the flair capability. Appended to the system prompt AFTER soul.md,
  // as its own entry (session.ts isolatedLoaderOptions). Holds EITHER the
  // block or the one-line "could not be loaded" note; absent when the agent
  // does not configure flair, or the session holds web.
  flairBootstrap?: string;
  // bob#185 item 5 — the bounded, clearly labelled prior-round memory block for
  // this PR, when the launcher supplied a task binding with a `pr_ref` and a
  // prior round exists. Appended to the system prompt after the Flair bootstrap
  // as its own entry.
  prMemory?: string;
  // The agent's working dir (~/agents/<name>/work) — pi's cwd.
  cwd: string;
  // The agent's pi config dir (~/agents/<name>/.pi-agent) — holds
  // auth.json/models.json. pi's ModelRuntime reads from here.
  piAgentDir: string;
  // pi extension sources for the agent's declared capabilities, in order.
  // Each is an npm:/git:/local-path spec handed to pi's resource loader as an
  // `additionalExtensionPaths` entry. Resolved from bob.yaml `capabilities:`
  // against the blessed catalog before the factory runs, so a fake factory in
  // tests doesn't need the catalog or filesystem. Empty when the agent
  // declares none. With round 3 this is the ONLY extension source that LOADS:
  // the ambient pi extension, skill and prompt-template paths are never LOADED,
  // and no package is installed.
  extensionSources: string[];
  // source → capability name, so a source pi fails to load can be reported as
  // the capability the agent asked for rather than a bare path. Optional: a
  // fake factory in tests need not supply it.
  capabilityBySource?: Record<string, string>;
  // Per-capability config the extensions read from the environment, keyed by
  // each capability's env var (BOB_CAP_<NAME>). The real factory sets these
  // before loading the extensions so each reads + re-validates its own config
  // block. JSON values carry config only — NEVER a secret (schemas forbid an
  // inlined token; the discord capability holds only a token file PATH).
  capabilityEnv: Record<string, string>;
  // True only for the PERSISTENT runtime (`bob run <name>`/runPersistent). Surfaced
  // to capabilities via BOB_PERSISTENT so "serving" capabilities (e.g. discord's
  // inbound gateway listener) only open their connection persistently — a
  // one-shot `bob run` stays minimal (outbound tools, no gateway). Defaults
  // falsy (ephemeral run).
  persistent?: boolean;
  // bob#234: whether the persistent runtime's session writes its history to a file
  // under .pi-agent/sessions. Absent: in memory only.
  sessionFile?: boolean;
  // bob#234: set on a conversation's session and on a scheduled job's; capabilities read
  // it with `getBorrower`.
  borrower?: import("./turn-admission.js").Borrower;
  // Owned by startPersistent; capabilities obtain it from the loader service.
  turnAdmission?: TurnAdmission;
  // bob#579 slice 2: the Discord hand-over for provider notices (persistent only).
  providerNotice?: import("./provider-episode.js").ProviderNoticeService;
  // bob#356 V2a: the resident reachy capability's speech bridge. Set on a
  // fresh voice session, so its `reachy_say` reaches the one live sidecar link
  // instead of opening a second connection. Absent everywhere else.
  voiceSpeech?: (text: string) => Promise<unknown>;
  // bob#356: the origin the runtime DECLARES for a session no admission serves:
  // `{kind:"run"}` only for an operator's one-shot `bob run` (the CLI entry
  // passes RunOptions.sessionOrigin); absent for `bob launch`, a mail turn and
  // every other caller. Never read from bob.yaml or a prompt.
  sessionOrigin?: TurnOrigin;
  // bob#604: this one-shot session answers one mail (RunOptions.mailTurn). Read for the
  // source of its memories and for the reason that a refused share names, not as an origin.
  mailTurn?: boolean;
  // bob#609: an interactive `bob launch`. Read for the source of its memories alone.
  launch?: boolean;
  // The tool policy resolved from bob.yaml's `tools:` block + top-level
  // `resident:` flag, with role.json as the ceiling (see tool-allowlist.ts).
  // `tools` is pi's STRICT allowlist and is REQUIRED: the type says so, and
  // createPiRunSession refuses a config without it at runtime. A session
  // without the resolved allowlist is the defect this whole area recovers
  // from, so "absent" is not a shape that can reach a session any more —
  // resolveAgentToolPolicy always produces it, and an empty array is the
  // explicit "no tools" decision. `excludeTools` is pi's denylist, applied
  // after `tools` (always an array at the factory; the resident policy rides
  // in it).
  tools: string[];
  excludeTools?: string[];
  // bob#230 — the RESOLVED residency decision (bob.yaml `resident: true`, or
  // the persistent runtime), as resolveRunConfig's tool policy decided it. The
  // factory confines `read` for a resident session from THIS, so a one-shot
  // `bob run` of a resident agent is confined exactly like its persistent
  // runtime. Absent: not resident unless `persistent` says so.
  resident?: boolean;
  // bob#478 — the resolved resident shell and web opt-ins, for the
  // Google-granted agent's composition audit. Absent: not opted in.
  allowResidentShell?: boolean;
  allowResidentWeb?: boolean;
  // bob#478 — where this agent's Google policy would be: the host root and the
  // agent's directory name. resolveRunConfig sets it for a name a policy can
  // hold (canHoldGooglePolicy). The session factory reads the policy there; with
  // no policy file the session is unchanged.
  googleSetPoint?: PrivateSetPoints["google"];
  // bob#230 — the agent's credential files, from bob's own PARSED config
  // (collectCredentialPaths: identity.key_file, the flair block's keyFile, each
  // capability's validated tokenFile/keyFile/officeKeyFile), plus pi's provider
  // stores under `.pi-agent`. A resident role that opts into `read` gets a
  // confined read that refuses these even inside the workspace. When the list
  // could not be built, `credentialPathsUnavailable` says why, and the factory
  // REFUSES to compose a resident read — it never falls back to an empty list.
  credentialPaths?: string[];
  credentialPathsUnavailable?: string;
  // #145 — the CONTRACT carried in the system prompt. A one-shot `bob run`
  // carries its TASK (`taskContract`); the persistent runtime carries the
  // agent's STANDING CONTRACT (`standingContract`). They are mutually
  // exclusive, and the factory refuses a config with both. The contract is
  // appended to the system prompt as LITERAL TEXT through the loader's
  // `appendSystemPromptOverride`, so it is present on every model call and no
  // context compaction can remove it — which is why neither field is a message.
  // A blank value is refused (see assertContractText).
  taskContract?: string;
  standingContract?: string;
  // Cap on the appended contract block, in characters (default
  // DEFAULT_CONTRACT_CAP_CHARS). The block is cut with a visible truncation
  // marker; the heading is never the part that is cut.
  contractCapChars?: number;
  // bob#204: the `soul.md` of the agent the session runs as, set ONLY by the
  // setup sessions (`bob onboard`'s hiring interview and `bob align`) from
  // bindSetupSoulTarget (write-soul.ts): absolute, under the agents root that
  // was canonicalized once and that the session's config was resolved from. When present, bob's session factory registers
  // the bob-owned `write_soul` tool bound to this path — the setup policy's one
  // write, never a tool argument. No other path sets it, so no other session
  // gets the tool.
  setupSoulPath?: string;
  // bob#214: the declared limits of the model — bob.yaml's `provider:`
  // context_window (and optional max_output_tokens), bound to the provider/model
  // pair they describe. The session factory REFUSES a session whose pair has no
  // declared window: there is no default, because a window bob guessed can
  // disagree with the server. Absent here means "not declared".
  modelLimits?: ModelLimits;
  // bob#579 slice 3: this session's own provider address. A fallback entry
  // always sets it — its own `base_url`, or null for "no override" — because
  // bob.yaml's `provider.base_url` describes the PRIMARY. Only a session that
  // leaves the field absent reads bob.yaml.
  baseUrl?: string | null;
  // bob#214: bob.yaml's own provider (pi's id) and provider.model — the pair
  // provider.context_window describes. When the session's pair has no declared
  // window, the factory's refusal uses it to name the key that would declare one
  // (provider.context_window, or a provider.models entry for a --model override).
  yamlModel?: { provider: string; model: string };
  // bob#214: compact between model calls once the context passes this fraction
  // of the window (bob.yaml `session:` over role.json `session`). Absent: pi's
  // own threshold (the window minus its reserve).
  compactionThreshold?: number;
  // bob#214: the thinking level handed to pi (bob.yaml `session:` over
  // role.json `session`). Absent: pi's default.
  thinking?: ThinkingSetting;
  // bob#396: the run log's usage observer, when the session's caller keeps
  // one. When set, the empty-response wrapper reports each attempt it drops
  // here for usage tracking.
  onDroppedAttempt?: (message: unknown) => void;
  // bob#275 (S2a): the launcher-supplied task binding the work capability reads
  // (via the task-binding environment hand-off). It carries the task and
  // publication identities, repository/workspace, pinned base, mode, artifact
  // root, declared paths, check commands and publication destination. Set by a
  // LAUNCHER only — the resolver never reads it from bob.yaml, so an agent
  // cannot write its own authority. Absent: the session has no task, and the
  // dependent operations refuse.
  taskBinding?: TaskBinding;
}

// The injectable seam. Production builds a real pi AgentSession through bob's
// ONE session factory (session.ts); tests inject a fake that returns canned
// assistant text without any LLM call.
export type RunSessionFactory = (config: RunSessionConfig) => Promise<RunSession>;

export interface RunOptions {
  // Agent name. Config lives at ~/agents/<name>/.
  name: string;
  // bob#356: the origin the RUNTIME declares for this one-shot session. Only
  // the `bob run <name> "<task>"` CLI entry passes it (an operator's run); a
  // prompted `bob launch`, a mail turn and every other caller leave it unset,
  // so their tool calls are bound to nothing.
  sessionOrigin?: { kind: "run" };
  // The validated provider selection this run resolves against. Loaded ONCE by
  // the caller (the CLI) and threaded here; it defaults to the built-in table
  // for tests. Never re-loaded per call.
  registry?: ProviderRegistry;
  // Optional initial prompt. PR1 covers the non-interactive prompt path; an
  // interactive REPL on the SDK is a later PR. Without a prompt there's
  // nothing to send, so runAgent treats it as an error unless interactive.
  prompt?: string;
  // Optional per-call model override. Replaces bob.yaml's model for this
  // invocation only (same intent as the old `--model` flag).
  model?: string;
  // Reserved: interactive REPL mode on the SDK lands in a later PR. For now,
  // requesting it from the prompt path is rejected.
  interactive?: boolean;
  // If true, populate RunResult.stdout with the captured assistant final text.
  // The Discord listener depends on this (captureStdout → RunResult.stdout).
  // Defaults to false to preserve the prior contract for callers that only
  // care about exitCode.
  captureStdout?: boolean;
  // Override the agents root dir (tests). Defaults to ~/agents.
  agentsRoot?: string;
  // Host state root for the position grant store (tests). Defaults to ~/.bob/host.
  hostRoot?: string;
  // Positions root (tests). Defaults to bob's packaged positions/ directory.
  positionsRoot?: string;
  // bob#275 (S2a): the launcher-supplied task binding for this run, passed
  // through to the session factory. Absent: the session has no task.
  taskBinding?: TaskBinding;
  // bob#185 item 5 — test seam for the per-PR round memory's Flair calls
  // (fetch/clock/key/uuid). Production passes none.
  prMemorySeams?: PrMemorySeams;
  // Inject the pi session factory (tests). Defaults to the real SDK factory.
  sessionFactory?: RunSessionFactory;
  // bob#625: inject the process's trail recorder (tests). Otherwise one is made
  // for this agent under <home>/.bob/trail.
  trail?: TrailRecorder;
  // Per-run run-log DELTA cap in bytes (see DEFAULT_RUNLOG_DELTA_CAP_BYTES). It
  // caps the STREAMED DELTA events only (message_update, tool_execution_update,
  // bash_execution_update, queue_update). Past it those deltas stop being written;
  // every non-delta event (tool calls and results, errors, lifecycle, the *_end
  // finals, the done line) keeps coming. message_end still records each final
  // message, so content is recoverable there; a crash before a message_end loses
  // that message's post-cap tail. Tests set a small cap to exercise it without
  // writing gigabytes.
  runLogCapBytes?: number;
  // Injectable clock for the run-log filename and record timestamps (tests).
  // Defaults to a fresh Date() per call. Lets a test pin the start millisecond so
  // two runs started in the same millisecond still get distinct files and locks.
  now?: () => Date;
  // Deterministic bound timer for tests; production uses native timers.
  timer?: RunTimer;
  // #145: the ONE completion contract this run is judged by. When the caller
  // (or bob.yaml) declares an expected final-assistant-message shape, a run only
  // settles exit 0 when the captured final text matches it. Omitted → the
  // contract is "the final message is non-empty".
  expectedFinal?: (text: string) => boolean;
  // #145: cap on the contract block appended to the system prompt. Defaults to
  // DEFAULT_CONTRACT_CAP_CHARS. A blank task is refused before the session
  // starts, whatever this is.
  contractCapChars?: number;
  // The TASK contract carried in the system prompt, when it is not the prompt
  // itself. Defaults to `prompt`. A mail turn (bob#200) sets it to the
  // capability's FIXED frame, so the untrusted mail body — which is the user
  // message — never reaches the system prompt.
  taskContract?: string;
  // bob#200: this run answers ONE TPS mail. The session holds only the role's
  // tools that are on the reviewed mail allowlist (tool-allowlist.ts
  // MAIL_TURN_ALLOWED_TOOLS: the Flair memory tools); every other tool, from any
  // role or capability, is dropped.
  mailTurn?: boolean;
  // bob#143 item 3: the loop breaker's limit — how many consecutive identical
  // tool calls trip it. Overrides bob.yaml's `run.tool_loop_limit`.
  toolLoopLimit?: number;
  explorationBudget?: number;
  // Overrides the role's `require_edit_or_blocked` completion gate.
  requireEditOrBlocked?: boolean;
  // bob#365: the markers this run's final report begins with (e.g. ["DONE",
  // "BLOCKED"]). Overrides the role's role.json `final_markers`. Declared, a turn
  // with text and no tool call whose trimmed text does not start with one is
  // narration: bob re-prompts it (DEFAULT_MAX_NARRATION_REPROMPTS) and fails the
  // run with `narration_only` past the bound. Final text read from session state
  // with no observed assistant ending is treated the same way. Neither declared:
  // the plain final-message rule. Mail turns are exempt from this narration
  // re-prompt. A malformed list is refused before the session starts.
  finalMarkers?: readonly string[];
  // bob#135 — the one-shot run's bounds, in milliseconds. Each overrides the
  // agent's bob.yaml `run:` block, which overrides run-bounds.ts's default.
  // Tests pass small values.
  wallClockMs?: number;
  noProgressMs?: number;
  turnTimeoutMs?: number;
}

export interface RunResult {
  exitCode: number;
  // The agent's config dir (~/agents/<name>). Replaces the old launcherPath;
  // kept on the result so callers/tests can assert what was targeted.
  agentDir: string;
  // The resolved provider + model the session ran with (after applying any
  // per-call override). Useful for logging/diagnostics + assertions.
  provider: string;
  model: string;
  // Captured assistant final text, populated only when captureStdout=true.
  // Undefined otherwise.
  stdout?: string;
  // #145: the named reason a one-shot run refused to report success
  // (`settled_after_compaction` / `no_final_message` / `final_shape_mismatch`,
  // or `reasoning_only` / `narration_only` past a re-prompt bound — bob#256,
  // bob#365). Undefined on exit 0.
  reason?: SilenceReason;
  failed?: true;
  // bob#143 item 3: set when the loop breaker ended the run — the same tool call
  // repeated `toolLoopLimit` times in a row. The exit code is non-zero.
  loopBreaker?: { toolName: string; count: number };
  // bob#135: set when a bound ended the run (the wall clock, the no-progress
  // watchdog, or a turn timeout) rather than the session. The exit code is
  // non-zero.
  aborted?: TerminationReason;
  explorationBudgetExhausted?: { limit: number; nonProgressCalls: number };
  // The completion judge accepted, but the edit-or-BLOCKED gate rejected.
  noEditNoBlocked?: true;
}

// bob#254 — load the Flair bootstrap for this session and attach the rendered
// block to the config. A failure never stops the session: the block becomes the
// one-line "could not load" note instead (flair-bootstrap.ts). No target (the
// agent does not configure the flair capability) → nothing to do.
export async function attachFlairBootstrap(
  target: FlairBootstrapTarget | undefined,
  config: RunSessionConfig,
  log?: (message: string) => void,
): Promise<void> {
  if (target === undefined) return;
  const text = await loadFlairBootstrapContext({
    target,
    gate: config,
    ...(log !== undefined ? { log } : {}),
  });
  if (text.length > 0) config.flairBootstrap = text;
}

export async function attachPrMemory(
  config: RunSessionConfig,
  target: FlairBootstrapTarget | undefined,
  seams?: PrMemorySeams,
  log?: (message: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const ref = config.taskBinding?.pr_ref;
  if (target === undefined || ref === undefined || configHoldsWeb(config)) return;
  const result = await recallPrMemoryRound({
    target: { url: target.url, agentId: target.agentId, keyFile: target.keyFile },
    ref,
    identity: { agentId: target.agentId, repository: ref.repository, prNumber: ref.number },
    ...(seams !== undefined ? { seams } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(log !== undefined ? { log } : {}),
  });
  if (result.status === "recalled" && result.block !== undefined) config.prMemory = result.block;
}

// bob#185 item 5 — write one round's memory at round end.
async function finalizePrMemory(
  config: RunSessionConfig,
  target: FlairBootstrapTarget | undefined,
  evidence: PrRoundEvidence,
  seams: PrMemorySeams | undefined,
  log: (message: string) => void,
): Promise<void> {
  const ref = config.taskBinding?.pr_ref;
  if (target === undefined || ref === undefined) return;
  try {
    await writePrMemoryRound({
      target: {
        url: target.url,
        agentId: target.agentId,
        keyFile: target.keyFile,
        privateMemories: target.privateMemories,
      },
      ref,
      identity: { agentId: target.agentId, repository: ref.repository, prNumber: ref.number },
      evidence,
      ...(seams !== undefined ? { seams } : {}),
      log,
    });
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    log(`bob run: PR memory finalization failed (${m}); the round outcome is unchanged.\n`);
  }
}

// bob#143 item 3 — the loop breaker error and its log line live in
// tool-loop.ts, shared by the one-shot run and the persistent turn path.
// bob#283 — the line the runtime prints when a run that made no verified edit
// also did not report BLOCKED, so it is not reported as a success.
function noEditNoBlockedMessage(name: string): string {
  return `bob run ${name}: NO EDIT AND NO BLOCKED REPORT — the run made no verified edit and its final message did not begin with BLOCKED, so it was not reported as a success (exit 1). Make the edit, or end with a message that begins with BLOCKED.\n`;
}

export async function runAgent(opts: RunOptions): Promise<RunResult> {
  if (!AGENT_NAME.test(opts.name)) {
    throw new Error(`invalid agent name: ${JSON.stringify(opts.name)} (must match ${AGENT_NAME})`);
  }
  if (opts.interactive) {
    // The SDK interactive REPL path is a later PR; the prompt path is PR1.
    throw new Error(
      "runAgent: interactive mode is not yet supported on the SDK path (PR1 is the non-interactive prompt path)",
    );
  }
  if (opts.prompt === undefined) {
    throw new Error(
      "runAgent: a prompt is required (the SDK prompt path sends one prompt and exits)",
    );
  }
  // #145: a BLANK task is refused here, BEFORE the session starts. The task is
  // carried in the session's system prompt for its whole life, so an empty one
  // would spend a whole run on nothing while looking like a real one.
  if (opts.prompt.trim().length === 0) {
    throw new Error(
      "runAgent: refusing to start a session with a blank task — the task is carried in the session's system prompt, and an empty one guarantees nothing",
    );
  }
  const taskContract = opts.taskContract ?? opts.prompt;
  if (taskContract.trim().length === 0) {
    throw new Error("runAgent: refusing to start a session with a blank task contract");
  }
  // bob#365: a malformed final-marker list is refused here, before the session
  // starts, rather than silently disabling (or narrowing) the narration check.
  if (opts.finalMarkers !== undefined && parseFinalMarkers(opts.finalMarkers) === undefined) {
    throw new Error(
      `runAgent: finalMarkers must be a non-empty list of non-empty strings without leading or trailing whitespace, commas or line breaks.${invalidFinalMarkerNote(opts.finalMarkers)}`,
    );
  }

  const root = opts.agentsRoot ?? join(homedir(), "agents");
  const resolved = resolveRunConfig({
    name: opts.name,
    agentsRoot: root,
    model: opts.model,
    ...(opts.registry !== undefined ? { registry: opts.registry } : {}),
    ...(opts.mailTurn ? { mailTurn: true } : {}),
    ...(opts.hostRoot !== undefined ? { hostRoot: opts.hostRoot } : {}),
    ...(opts.positionsRoot !== undefined ? { positionsRoot: opts.positionsRoot } : {}),
    ...(opts.taskBinding !== undefined ? { taskBinding: opts.taskBinding } : {}),
  });
  // bob#365: the role's markers were validated when its role.json loaded. They
  // are checked again here with the SAME validator as the option, so a list
  // that reaches the run by any other path is refused before the session
  // starts, whether or not the option overrides it or the run is a mail turn.
  if (
    resolved.finalMarkers !== undefined &&
    parseFinalMarkers(resolved.finalMarkers) === undefined
  ) {
    throw new Error(
      `runAgent: the final_markers of role "${resolved.agent.role ?? "(unnamed)"}" (its role.json) must be a non-empty list of non-empty strings without leading or trailing whitespace, commas or line breaks.${invalidFinalMarkerNote(resolved.finalMarkers)}`,
    );
  }
  // bob#135 — the one-shot run's bounds: bob.yaml `run:` overlaid with the
  // per-invocation flags. The wall clock and the watchdog start HERE, once the
  // configuration is resolved and before the Flair bootstrap and the session
  // start. A run-level bound (wall clock, no-progress watchdog) or the turn
  // timeout ends the run with a non-zero exit; `stop()` in the `finally` clears
  // the run-level timers, and a fired bound cancels a pending turn deadline, so
  // a completed run leaves the event loop free.
  const limits = resolveRunLimits(resolved.runLimits, {
    ...(opts.wallClockMs !== undefined ? { wallClockMs: opts.wallClockMs } : {}),
    ...(opts.noProgressMs !== undefined ? { noProgressMs: opts.noProgressMs } : {}),
    ...(opts.turnTimeoutMs !== undefined ? { turnTimeoutMs: opts.turnTimeoutMs } : {}),
  });
  // bob#356: only the session the `bob run` CLI entry declares an operator's
  // run binds the `run` origin (never a mail turn, whatever the caller passes).
  if (opts.sessionOrigin?.kind === "run" && opts.mailTurn !== true) {
    resolved.config.sessionOrigin = { kind: "run" };
  }
  if (opts.mailTurn === true) resolved.config.mailTurn = true;
  const bounds = createRunBounds(limits, opts.timer);
  // bob#625: one recorder per process. Its start line is written before the
  // session exists, so a crash anywhere after this point leaves the start line.
  const recorder = opts.trail ?? new TrailRecorder({ agent: opts.name });
  recorder.setJobs(resolved.cron.map((entry) => entry.name));
  recorder.setProviders(providerRowNames(resolved, opts.registry));
  resolved.config.trail = recorder;
  const parent = trailParentValue(homedir());
  recorder.start({
    ver: readBuildInfo().version,
    pid: process.pid,
    ...(parent !== undefined ? { parent } : {}),
  });
  try {
    const result = await runBoundedSession(opts, opts.prompt, taskContract, resolved, bounds);
    recorder.stop(result.exitCode);
    return result;
  } catch (err) {
    // A start-up or a turn that fails after `start` still gets a stop line.
    recorder.stop(1);
    throw err;
  } finally {
    bounds.stop();
    recorder.close();
  }
}

/** The BOB_TRAIL_PARENT value, accepted only when a trail file of that boot exists. */
export function trailParentValue(home: string): string | undefined {
  const raw = process.env.BOB_TRAIL_PARENT;
  if (raw === undefined) return undefined;
  if (!/^[0-9a-f]{16}:[0-9]{1,12}$/.test(raw)) return "unknown";
  const boot = raw.slice(0, 16);
  try {
    const root = join(home, ".bob", "trail");
    for (const agent of readdirSync(root, { withFileTypes: true })) {
      if (!agent.isDirectory()) continue;
      for (const month of readdirSync(join(root, agent.name), { withFileTypes: true })) {
        if (!month.isDirectory()) continue;
        if (existsSync(join(root, agent.name, month.name, `${boot}.jsonl`))) return raw;
      }
    }
  } catch {
    return "unknown";
  }
  return "unknown";
}

// The run itself, under the bounds created by runAgent. Split out so the timer
// lifecycle lives in one `finally` in runAgent, wrapping every await below.
async function runBoundedSession(
  opts: RunOptions,
  prompt: string,
  taskContract: string,
  resolved: ResolvedRunConfig,
  bounds: RunBounds,
): Promise<RunResult> {
  const { agentDir, provider, model, config, flairBootstrapTarget } = resolved;
  const limits = bounds.limits;
  // bob#143 item 3: how many consecutive identical calls trip the loop breaker.
  const toolLoopLimit = opts.toolLoopLimit ?? resolved.toolLoopLimit;
  const explorationLimit = opts.explorationBudget ?? resolved.explorationBudget;
  // Applies to bob run and launch with a prompt; mail turns are exempt.
  const requireEditOrBlocked =
    opts.mailTurn !== true && (opts.requireEditOrBlocked ?? resolved.requireEditOrBlocked === true);
  // bob#365: the run's declared final-report markers (the run option over the
  // role's). A mail turn's final message is the reply, never a report, so it is
  // exempt from the NARRATION re-prompt, like the edit-or-blocked gate; its
  // reasoning-only re-prompt (bob#256) still runs. Undefined: no narration check.
  const finalMarkers =
    opts.mailTurn === true ? undefined : (opts.finalMarkers ?? resolved.finalMarkers);
  const narrationContinueTurn =
    finalMarkers === undefined ? undefined : buildNarrationContinueTurn(finalMarkers);
  const repositoryAtLaunch: RepositoryState =
    requireEditOrBlocked || explorationLimit !== undefined
      ? captureRepositoryState(config.cwd)
      : { kind: "unavailable" };
  const workRootCanonical =
    resolved.workRoot === undefined ? undefined : resolveWorkRoot(resolved.workRoot);
  // A declared root that did not resolve at launch has no member repository.
  // Only a resolved root can put the cwd repository outside it, which is where
  // cwd repository evidence is used.
  const cwdRepositoryEvidence =
    resolved.workRoot === undefined ||
    (workRootCanonical !== undefined &&
      repositoryWithinWorkRoot(workRootCanonical, repositoryAtLaunch) === false);
  const workRootAtLaunch: WorkRootLaunchSnapshot | undefined =
    requireEditOrBlocked && workRootCanonical !== undefined
      ? captureWorkRootSnapshot(workRootCanonical)
      : undefined;
  const commandStarts = new Map<
    string,
    { toolName: string; before: RepositoryState; workRootBefore?: WorkRootLaunchSnapshot }
  >();
  const seenCommandIds = new Set<string>();
  const finalizeAbort = async (reason: TerminationReason): Promise<RunResult> => {
    await finalizePrMemory(
      config,
      flairBootstrapTarget,
      {
        runId: randomUUID(),
        taskId: config.taskBinding?.task_id,
        publicationId: config.taskBinding?.publication_id,
        baseOid: config.taskBinding?.base_oid,
        endedAt: (opts.now ?? (() => new Date()))().toISOString(),
        outcome: "aborted",
        filesTouched: [],
        testEvidence: [],
      },
      opts.prMemorySeams,
      (m) => process.stderr.write(`bob run ${opts.name}: ${m}\n`),
    );
    return abortedRunResult(opts, resolved, bounds, reason);
  };

  // bob#254 — the agent runtime sessions that build a system prompt load the
  // Flair bootstrap first. This covers `bob run` one-shot and the mail turn
  // (the mail turn reaches runAgent through `bob launch`). The persistent
  // runtime calls the same helper in persistent.ts; the interactive launch path
  // below covers the TUI. Setup sessions (onboard/align) are not runtime turns
  // and do not load it. Guarded like the factory below: when a run-level bound
  // fires first, the run returns without waiting for the bootstrap (the guard
  // does not cancel it).
  try {
    await bounds.guard(attachFlairBootstrap(flairBootstrapTarget, config));
  } catch (err) {
    if (err instanceof RunAbortedError) return finalizeAbort(err.reason);
    throw err;
  }

  // Recall prior-round memory before session construction, under the run's
  // cancellation guard and with the run's abort signal (bob#319): a bound that
  // fires while recall is in flight aborts the recall's request and ends the
  // run, instead of letting it build a session afterwards.
  try {
    await bounds.guard(
      attachPrMemory(
        config,
        flairBootstrapTarget,
        opts.prMemorySeams,
        (m) => process.stderr.write(`bob run ${opts.name}: ${m}\n`),
        bounds.signal,
      ),
    );
  } catch (err) {
    if (err instanceof RunAbortedError) return finalizeAbort(err.reason);
    throw err;
  }

  // A bound that fired after recall returned — which removed the guard's abort
  // listener, so the guard resolved — must still end the run here, BEFORE the
  // session factory is invoked (bob#319).
  const firedAfterRecall = bounds.reason();
  if (firedAfterRecall !== undefined) return finalizeAbort(firedAfterRecall);

  const factory =
    opts.sessionFactory ??
    ((cfg: RunSessionConfig) => createPiRunSession(cfg, undefined, opts.registry));
  // #145: the task is the session's CONTRACT, carried in its system prompt
  // through the factory. (It is ALSO the first user message below, so a provider
  // that shows only messages still sees it; see the README's stated limits.)
  // The factory is guarded too: when a run-level bound fires before a session
  // finishes standing up (pi's resource/extension load), the run returns
  // without waiting for it. The guard does not cancel the factory.
  let session: RunSession;
  // bob#396: filled in once the run log exists; attempts dropped before that
  // (there are none: no request runs before the session is prompted) are lost.
  let reportDroppedAttempt: ((message: unknown) => void) | undefined;
  try {
    session = await bounds.guard(
      factory({
        ...config,
        taskContract,
        ...(opts.contractCapChars !== undefined ? { contractCapChars: opts.contractCapChars } : {}),
        onDroppedAttempt: (message) => reportDroppedAttempt?.(message),
      }),
    );
  } catch (err) {
    if (err instanceof RunAbortedError) return finalizeAbort(err.reason);
    throw err;
  }

  // Tee every session event to a per-run JSONL log so a mid-run death (a provider
  // cap, an OOM, a crash) is post-mortem-able instead of leaving no trace. Logging
  // is strictly best-effort: NOTHING about it — including creating the runs
  // directory — may throw into the run. If the log cannot even be set up we warn
  // ONCE and continue with a no-op logger, so the run still completes and the
  // failure is a stderr line rather than a crash (issue #146, round 5).
  const now = opts.now ?? (() => new Date());
  const runsDir = join(agentDir, "runs");

  // writeRunLog stays a no-op until setup finishes, and runLogLockPath stays ""
  // unless a lock was actually dropped. A failure anywhere in the setup below (an
  // unwritable runs dir, a file where the dir belongs) leaves the run running
  // without its log.
  let writeRunLog: (record: unknown, isDelta: boolean) => void = () => {};
  let runLogLockPath = "";

  try {
    // (1) Create the runs directory. This is the setup step that can throw into the
    // run; the outer catch turns a failure into one warning line + the no-op logger.
    // Owner-only: the log carries assistant text, tool arguments and tool results.
    // A directory an older bob created keeps its mode; the files below are 0600.
    mkdirSync(runsDir, { recursive: true, mode: 0o700 });

    // (2) Retention first (best-effort): keep the newest few logs and delete older
    // ones oldest-first past a total budget, so a full disk can't silently kill a
    // long run. Runs BEFORE this run's file exists, so it never touches a run still
    // being written.
    try {
      pruneOldRunLogs(runsDir, {});
    } catch {
      // Retention is best-effort; never let it abort the run.
    }

    // (3) ONE log per run, even when two runs start in the same millisecond: the
    // name carries the start timestamp, the run's PID and a random suffix, so
    // distinct runs get distinct files — and therefore distinct locks.
    const runLogName = `${now().toISOString().replace(/[:.]/g, "-")}.${process.pid}.${randomLogSuffix()}.jsonl`;
    const runLogPath = join(runsDir, runLogName);

    // (4) The sidecar lock FIRST, before the log file exists: while this run writes
    // its log it holds `<log>.lock` naming its PID, and retention reads exactly that
    // to leave a live run's log alone. Taking it first means there is no window in
    // which an ACTIVE log has no lock — an unlocked `.jsonl` cannot be told from a
    // crashed run's, which is what makes it prunable, so a concurrent run's sweep
    // (or this agent's next run) would delete it under its writer. The lock belongs
    // to this log file alone (the name above is unique) and is created exclusively
    // too. Removed at run end.
    runLogLockPath = `${runLogPath}.lock`;
    try {
      writeFileSync(runLogLockPath, String(process.pid), { flag: "wx", mode: 0o600 });
    } catch (err) {
      // NO LOCK, NO LOG (issue #146, round 7): this used to be swallowed and the log
      // kept being written, which produced the one log retention is allowed to
      // delete — an ACTIVE one with no lock, deleted under the writer by the next
      // run's sweep. A run that cannot hold its lock writes no log at all instead:
      // the log file is never created (the lock is taken first), and the warning
      // below is its only trace. A lock this run did not create is never removed —
      // if the write failed because the path already existed, that lock is someone
      // else's, so `runLogLockPath` is cleared and run end leaves it alone.
      runLogLockPath = "";
      const reason = err instanceof Error ? err.message : String(err);
      // Re-thrown so the ONE setup warning names it: this catch KNOWS which step
      // failed (the lock) rather than guessing it, which is the point of round 6's
      // warning and this one's.
      throw new Error(`the run-log lock could not be created (${reason})`);
    }

    // (5) The log file itself, created EXCLUSIVELY (`wx`) so an existing path is
    // never clobbered; the line naming it comes after it exists, so the path is
    // announced only for a log that is really there.
    closeSync(openSync(runLogPath, "wx", 0o600));
    process.stderr.write(`run log: ${runLogPath}\n`);

    // (6) The DELTA cap: the per-run limit on the STREAMED DELTA events
    // (isDeltaEvent). Past it those deltas are dropped; every NON-delta event — tool
    // calls and results, errors, lifecycle, the *_end finals, the done line — keeps
    // coming, and exactly one line records that the DELTA cap was hit.
    const capBytes = opts.runLogCapBytes ?? DEFAULT_RUNLOG_DELTA_CAP_BYTES;
    let logBytes = 0; // running total of bytes committed to this log
    let deltaCapHit = false; // set once the marker below is written; then deltas stop
    let logClosed = false;
    let lateWriteWarned = false;

    // Synchronous writer: appendFileSync puts each record in the page cache when it
    // returns: every reader sees it and it survives the process dying, but power
    // loss or a kernel panic can still lose the tail, because nothing calls fsync.
    // That is the post-mortem property this log exists for: after the process
    // crashes, every record written before the crash is still readable. Each record
    // is projected to a bounded shape (`projectRunLogRecord`), so there is no per-write cost worth
    // buffering and no accumulated payload in it. A failed append (disk full, race,
    // perms) is swallowed: logging is best-effort and never throws into the run.
    writeRunLog = (record: unknown, isDelta: boolean): void => {
      try {
        const entry = record as { done?: boolean; event?: { type?: string } };
        if (logClosed) {
          if (!lateWriteWarned) {
            lateWriteWarned = true;
            const kind =
              entry.event?.type ?? Object.keys(entry).find((key) => key !== "t") ?? "unknown";
            process.stderr.write(`bob run ${opts.name}: run log closed; dropped ${kind} record\n`);
          }
          return;
        }
        // Past the delta cap the STREAMED DELTAS are dropped; every non-delta event
        // keeps coming, so the log stays a faithful post-mortem.
        if (isDelta && deltaCapHit) return;
        const line = `${JSON.stringify(record)}\n`;
        const n = Buffer.byteLength(line);
        appendFileSync(runLogPath, line);
        logBytes += n;
        if (entry.done === true) {
          logClosed = true;
          return;
        }
        if (!deltaCapHit && logBytes >= capBytes) {
          // One line, ever, recording that the delta cap was hit — written BEFORE
          // the flag is set, so the flag never claims "delta cap hit" without the
          // marker already on disk. If that append throws, the flag stays clear and
          // the catch below swallows it.
          const capLine = `${JSON.stringify({
            t: now().toISOString(),
            cap: true,
            kind: "delta",
            bytes: logBytes,
            capBytes,
          })}\n`;
          appendFileSync(runLogPath, capLine);
          logBytes += Buffer.byteLength(capLine);
          deltaCapHit = true;
        }
      } catch {
        // Best-effort: never throw from the logger (disk full, races, etc.).
      }
    };
  } catch (err) {
    // Setting up the log failed — creating the runs directory, creating the lock,
    // naming the file, or opening it. Warn once, name the real cause and the
    // directory it happened in (never a guessed step, since this catch covers all
    // four; the lock's own failure carries its step with it), and continue with the
    // no-op logger: logging never throws into the run. A lock taken before a later
    // step failed is dropped at run end; a leaked one names a now-dead PID, which
    // the next sweep treats as a finished run's.
    const reason = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `bob run ${opts.name}: run log unavailable in ${runsDir} (${reason}); continuing without a run log\n`,
    );
  }

  const loopDetector = new ToolLoopDetector(toolLoopLimit);
  const explorationDetector =
    explorationLimit !== undefined ? new ExplorationBudgetDetector(explorationLimit) : undefined;
  const loopController = new AbortController();
  let loopBreaker: { toolName: string; count: number } | undefined;
  let explorationExhausted: { limit: number; nonProgressCalls: number } | undefined;
  let verifiedEdits = 0;
  let noEditNoBlocked = false;
  // bob#185 item 5 — the round's bounded evidence, collected in memory from the
  // event stream. Disk-log
  // failure never disables collection.
  const prMemoryCollector = new PrMemoryCollector();
  const toolArgsByCallId = new Map<string, unknown>();
  const prMemoryRunId = randomUUID();
  const raceLoop = <T>(work: Promise<T>): Promise<T> => {
    if (loopBreaker !== undefined) {
      // A synchronous session may emit the breaking event before its prompt
      // promise is returned. Keep observing that promise's eventual rejection.
      void work.catch(() => {});
      return Promise.reject(new ToolLoopError(loopBreaker.toolName, loopBreaker.count));
    }
    if (explorationExhausted !== undefined) {
      void work.catch(() => {});
      return Promise.reject(
        new ExplorationBudgetExhaustedError(
          explorationExhausted.limit,
          explorationExhausted.nonProgressCalls,
        ),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        if (loopBreaker !== undefined) {
          reject(new ToolLoopError(loopBreaker.toolName, loopBreaker.count));
        } else if (explorationExhausted !== undefined) {
          reject(
            new ExplorationBudgetExhaustedError(
              explorationExhausted.limit,
              explorationExhausted.nonProgressCalls,
            ),
          );
        } else {
          // Only the two stops above abort this controller.
          reject(new ToolLoopError("", 0));
        }
      };
      loopController.signal.addEventListener("abort", onAbort, { once: true });
      work.then(
        (value) => {
          loopController.signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          loopController.signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  };

  // Best-effort delivery of the exploration instruction: a session without
  // steer(), or a bound that fired first, must not throw into the subscriber.
  const reportInstructionUndelivered = (err: unknown): void => {
    const m = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `bob run ${opts.name}: the exploration-budget instruction was not delivered (${m}); the run continues\n`,
    );
  };

  // bob#135/bob#143/bob#279 — stop the session after a turn-level stop (the loop
  // breaker, or the exploration budget) and read the workspace, at most the
  // grace. The wait is bounded: pi's abort() waits for idle, so a turn that
  // never becomes idle must not keep the run (and the CLI's process.exit)
  // pending.
  const stopTurn = async (what: "repeated" | "over-budget"): Promise<void> => {
    const stopped = await abortBounded(session, LOOP_ABORT_GRACE_MS);
    if (stopped.timedOut) {
      process.stderr.write(
        `bob run ${opts.name}: the stop request did not settle within ${LOOP_ABORT_GRACE_MS}ms; ending the run anyway\n`,
      );
    } else if (!stopped.idle) {
      const m = stopped.missing
        ? "the session has no abort()"
        : stopped.error instanceof Error
          ? stopped.error.message
          : String(stopped.error);
      process.stderr.write(`bob run ${opts.name}: could not stop the ${what} turn — ${m}\n`);
    }
    reportWorktreeStatus(opts.name, config.cwd, stopped.idle);
  };

  const unsubscribeRunLog = session.subscribe((event) => {
    // Progress belongs to the session, regardless of whether its best-effort
    // log was opened, an append succeeds, or streamed deltas pass the log cap.
    bounds.noteProgress();
    // Post-mortem trail: record EVERY event (tool calls, results, errors,
    // retries), not just text — that's what makes a death diagnosable. The
    // FINAL-MESSAGE capture is NOT here: it lives on the compaction observer
    // below, which knows the compaction boundary, and the record is the
    // projected, bounded shape (projectRunLogRecord), not the raw event.
    writeRunLog(
      {
        t: now().toISOString(),
        event: projectRunLogRecord(event as unknown as Record<string, unknown>),
      },
      isDeltaEvent(event.type),
    );
    // bob#143 item 3: count consecutive identical tool calls as they start.
    if (event.type === "tool_execution_start") {
      const toolName = String((event as unknown as { toolName?: unknown }).toolName ?? "");
      const args = (event as unknown as { args?: unknown }).args;
      const toolCallId = (event as unknown as { toolCallId?: unknown }).toolCallId;
      if (typeof toolCallId === "string") toolArgsByCallId.set(toolCallId, args);
      const observation = loopDetector.observe(toolName, args);
      if (observation.fire && loopBreaker === undefined) {
        loopBreaker = { toolName, count: observation.count };
        writeRunLog(
          {
            t: now().toISOString(),
            outcome: { reason: "tool_loop", toolName, count: observation.count },
          },
          false,
        );
        process.stderr.write(loopBreakMessage(opts.name, toolName, args, observation.count));
        loopController.abort();
      }
    }
    if (event.type === "tool_execution_end") {
      const toolName = String((event as unknown as { toolName?: unknown }).toolName ?? "");
      const isError = (event as unknown as { isError?: unknown }).isError;
      const result = (event as unknown as { result?: unknown }).result;
      const toolCallId = (event as unknown as { toolCallId?: unknown }).toolCallId;
      const args = typeof toolCallId === "string" ? toolArgsByCallId.get(toolCallId) : undefined;
      if (typeof toolCallId === "string") toolArgsByCallId.delete(toolCallId);
      if (isVerifiedEdit(toolName, isError, result)) {
        verifiedEdits += 1;
        prMemoryCollector.observeEditPath(editToolFilePath(toolName, isError, result, args));
      }
    }
    if (
      (event.type === "tool_execution_start" || event.type === "tool_execution_end") &&
      explorationDetector !== undefined &&
      explorationExhausted === undefined
    ) {
      const call = event as unknown as {
        toolName?: unknown;
        toolCallId?: unknown;
        isError?: unknown;
        result?: unknown;
      };
      const toolName = String(call.toolName ?? "");
      const callId =
        typeof call.toolCallId === "string" && call.toolCallId.length > 0
          ? call.toolCallId
          : undefined;
      if (event.type === "tool_execution_start" && isCommandRunnerTool(toolName)) {
        const before = captureRepositoryState(config.cwd, repositoryAtLaunch);
        if (callId !== undefined) {
          const seen = seenCommandIds.has(callId);
          commandStarts.set(callId, {
            toolName,
            before: seen ? { kind: "unavailable" } : before,
            ...(!seen && workRootCanonical !== undefined
              ? { workRootBefore: captureWorkRootSnapshot(workRootCanonical) }
              : {}),
          });
          seenCommandIds.add(callId);
        }
      }
      const start =
        event.type === "tool_execution_end" && callId !== undefined
          ? commandStarts.get(callId)
          : undefined;
      if (event.type === "tool_execution_end" && callId !== undefined) commandStarts.delete(callId);
      const repository =
        cwdRepositoryEvidence &&
        start !== undefined &&
        start.toolName === toolName &&
        start.before.kind === "git"
          ? {
              cwd: config.cwd,
              before: start.before,
              after: captureRepositoryState(config.cwd, start.before),
            }
          : undefined;
      const workRootEvidence =
        start !== undefined && start.toolName === toolName && start.workRootBefore !== undefined
          ? checkWorkRootEditEvidence(start.workRootBefore)
          : undefined;
      const budget =
        event.type === "tool_execution_start"
          ? explorationDetector.observeStart(toolName)
          : explorationDetector.observeEnd(
              toolName,
              call.isError,
              call.result,
              start !== undefined && cwdRepositoryEvidence ? repository : undefined,
              workRootEvidence?.verified === true,
            );
      if (budget.inject) {
        writeRunLog(
          {
            t: now().toISOString(),
            exploration: { nonProgressCalls: budget.nonProgressCalls, action: "instruction" },
          },
          false,
        );
        process.stderr.write(explorationInstructionMessage(opts.name, budget.nonProgressCalls));
        try {
          const sent = sendToSession(session, bounds, EXPLORATION_INSTRUCTION, "steer");
          void sent.catch(reportInstructionUndelivered);
        } catch (err) {
          reportInstructionUndelivered(err);
        }
      } else if (budget.exhaust) {
        explorationExhausted = {
          limit: explorationDetector.limit,
          nonProgressCalls: budget.nonProgressCalls,
        };
        writeRunLog(
          {
            t: now().toISOString(),
            outcome: {
              reason: "exploration_budget_exhausted",
              limit: explorationDetector.limit,
              nonProgressCalls: budget.nonProgressCalls,
            },
          },
          false,
        );
        process.stderr.write(
          explorationExhaustedMessage(
            opts.name,
            explorationDetector.limit,
            budget.nonProgressCalls,
          ),
        );
        loopController.abort();
      }
    }
  });

  // bob#214: one flat usage record per ended assistant message (prompt, cached-prompt,
  // completion and thinking tokens, time to first token, model). A NON-delta
  // record: the delta cap never drops it.
  // bob#185 item 2: when the selected row declares a budget, a request whose
  // stopReason is "length" carries the output cap in the record. bob#306: that
  // is the session model's maxTokens, read once here when the run starts.
  const sessionOutputCap = (session as { model?: { maxTokens?: unknown } }).model?.maxTokens;
  const usageTracker = createRequestUsageTracker(() => now().getTime(), {
    ...(config.providerRecord?.budget !== undefined && typeof sessionOutputCap === "number"
      ? { outputCap: sessionOutputCap }
      : {}),
  });
  let terminalAssistant: { errorMessage?: string } | undefined;
  // bob#480: why the last context compaction failed, and what a failed run ended on.
  let compactionError: unknown;
  let cause = "";
  const recordRequestUsage = (message: unknown): void => {
    const record = usageTracker.observe({ type: "message_end", message });
    if (record !== undefined) writeRunLog({ t: now().toISOString(), requestUsage: record }, false);
  };
  reportDroppedAttempt = recordRequestUsage;
  const unsubscribeUsage = session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      terminalAssistant = event.message;
    }
    if (event.type === "compaction_end") compactionError = event.errorMessage;
    const record = usageTracker.observe(event);
    if (record !== undefined) writeRunLog({ t: now().toISOString(), requestUsage: record }, false);
  });

  let exitCode = 0;
  let reason: SilenceReason | undefined;
  let failed = false;
  let aborted: TerminationReason | undefined;
  // bob#625: the run's one logical turn. Its line is written before the first
  // prompt, and its end after the judge and every continue turn.
  const trail = config.trail;
  const trailOrg = config.mailTurn === true ? "mail" : (config.sessionOrigin?.kind ?? "run");
  let trailTurn: number | undefined;
  let trailTurnStarted = false;

  // The observer also owns the final-message boundary the judge reads.
  const observer = createCompactionObserver({
    isComplete: (text) => judge(text).ok,
    worktreeStatus: () => readWorktreeStatus(config.cwd),
    // bob#244: the note carries workspace data (git status), so a web session
    // refuses it; the observer logs the refusal and the run carries on.
    // bob#135: through the run's one sender, so no note is sent once a bound
    // has fired, and queued with steer(), so the note never starts a turn.
    inject: gatedNoteInjection(config, "compaction-note", (text) =>
      sendToSession(session, bounds, text, "steer"),
    ),
    log: (m) => process.stderr.write(`${m}\n`),
  });
  const unsubscribeContract = session.subscribe((event) => observer.observe(event));

  // The judge reads the observer's final-message boundary.
  const finalTextNow = (): string => {
    const tracked = observer.finalText();
    if (tracked.length > 0) return tracked;
    // NOTHING ended with text since the boundary. Only a transport that ended no
    // assistant message at all may fall back to session state — and NEVER after
    // a compaction, whose boundary the session's message list cannot express.
    if (observer.compactions() > 0 || observer.assistantEnded()) return "";
    return lastAssistantText(session) ?? "";
  };

  const emptyResponseFailure = (): { provider: string; model: string; retries: number } => {
    const exhaustion = observer.emptyResponseExhaustion();
    if (exhaustion !== undefined) return exhaustion;
    const m = (session as { model?: { provider?: unknown; id?: unknown } }).model;
    return {
      provider: typeof m?.provider === "string" ? m.provider : provider,
      model: typeof m?.id === "string" ? m.id : model,
      retries: DEFAULT_MAX_EMPTY_RESPONSE_RETRIES,
    };
  };

  // ONE judge: the first evaluation and the one after the continue turn are the
  // same call, so the run cannot be judged by two different rules.
  const judge = (capturedText = finalTextNow()): { ok: boolean; reason?: SilenceReason } =>
    evaluateCompletion({
      capturedText,
      compactions: observer.compactions(),
      expectedFinal: opts.expectedFinal,
    });

  try {
    // ONE re-prompt budget for the WHOLE run, shared across the compaction
    // retry: the total number of reasoning-only re-prompts never exceeds the
    // bound, whichever phase spends them (bob#256).
    let reasoningReprompts = 0;
    const budgetLeft = (): number => DEFAULT_MAX_REASONING_REPROMPTS - reasoningReprompts;
    const drainReasoningOnly = async (): Promise<void> => {
      if (observer.emptyResponseExhausted() || budgetLeft() <= 0) return;
      const spent = await repromptWhileReasoningOnly({
        session,
        // Every re-prompt goes through the SAME bounded sender as the first
        // prompt, so a stalled continuation is ended by the turn bound too.
        send: (text) => raceLoop(boundedPrompt(session, text, bounds, loopController.signal)),
        readEnding: () => observer.lastEnding(),
        beginTurn: () => observer.startTurn(),
        shouldStop: () => observer.emptyResponseExhausted(),
        maxReprompts: budgetLeft(),
        onReprompt: (n) =>
          process.stderr.write(
            `bob run ${opts.name}: the turn ended with reasoning only (no text beyond whitespace, no tool call) — re-prompting (${reasoningReprompts + n}/${DEFAULT_MAX_REASONING_REPROMPTS})\n`,
          ),
      });
      reasoningReprompts += spent.reprompts;
    };
    // bob#365: the narration budget — its OWN, separate from the reasoning-only
    // one, and likewise ONE for the whole run, shared across the compaction
    // retry. Only a run that declares final markers spends it.
    let narrationReprompts = 0;
    const narrationBudgetLeft = (): number => DEFAULT_MAX_NARRATION_REPROMPTS - narrationReprompts;
    // The ONE narration classifier, used by the re-prompt loop and by the
    // outcome below, and it reads the SAME source the run reports
    // (finalTextNow): an observed assistant ending when one ended since the
    // boundary; otherwise finalTextNow falls back to session state, which has no
    // observed ending to classify, so with markers declared any such text is
    // never a final report — it is re-prompted, then fails as narration_only.
    const narrating = (): boolean => {
      if (finalMarkers === undefined) return false;
      if (observer.assistantEnded()) return isNarrationEnding(observer.lastEnding(), finalMarkers);
      return finalTextNow().trim().length > 0;
    };
    // What the operator is told about a narrating ending: which of the two
    // shapes `narrating` matched. Names the markers, never the model's text.
    const narrationShape = (): string =>
      observer.assistantEnded()
        ? `text that does not begin with a declared final marker (${(finalMarkers ?? []).join(", ")}) and no tool call`
        : "text read from session state with no observed assistant message ending, which is never a final report when final markers are declared";
    // The two endings the run re-prompts: a reasoning-only ending first
    // (exactly as above), then a narration ending, whose continuation turns
    // drain their own reasoning-only endings on the SAME reasoning budget.
    // Silence and a shape mismatch are not re-prompted here; they are judged
    // below as before (silence after a compaction keeps its one continue turn).
    // Bounded by the two constants together. With no declared markers this is
    // drainReasoningOnly.
    const drainNonFinal = async (): Promise<void> => {
      if (observer.emptyResponseExhausted()) return;
      await drainReasoningOnly();
      if (narrationContinueTurn === undefined || narrationBudgetLeft() <= 0) return;
      const spent = await repromptWhileNarrating({
        session,
        continuation: narrationContinueTurn,
        // The SAME bounded sender as the first prompt and the reasoning re-prompts.
        send: (text) => raceLoop(boundedPrompt(session, text, bounds, loopController.signal)),
        narrating,
        beginTurn: () => observer.startTurn(),
        shouldStop: () => observer.emptyResponseExhausted(),
        afterTurn: drainReasoningOnly,
        maxReprompts: narrationBudgetLeft(),
        onReprompt: (n) =>
          process.stderr.write(
            `bob run ${opts.name}: the turn ended with ${narrationShape()} — re-prompting (${narrationReprompts + n}/${DEFAULT_MAX_NARRATION_REPROMPTS})\n`,
          ),
      });
      narrationReprompts += spent.reprompts;
    };

    observer.startTurn();
    // bob#625: one logical turn line per admitted run turn, and the ambient
    // turn number the tool extension reads for its own lines. Step B: the run
    // itself is the arrival, when it serves mail or a command.
    const arrival = trail?.record("in", { org: trailOrg, state: "taken" });
    const turnN = trail?.record(
      "turn",
      { org: trailOrg },
      arrival !== undefined ? { step: arrival } : {},
    );
    trailTurn = turnN;
    trailTurnStarted = true;
    const inTurn = <T>(work: () => Promise<T>): Promise<T> =>
      turnN !== undefined ? (trail as TrailRecorder).runInTurn(turnN, work) : work();
    const sendTurn = () => raceLoop(boundedPrompt(session, prompt, bounds, loopController.signal));
    await inTurn(sendTurn);
    await inTurn(() => raceLoop(bounds.guard(drainNonFinal())));

    // #145: the completion contract. Before this, a run settled `exitCode 0`
    // whenever the prompt promise resolved — including after a compaction that
    // erased the plan. Now it settles 0 ONLY with a final message (matching an
    // expected shape when one is declared).
    let outcome = judge();
    if (observer.emptyResponseExhausted()) {
      // bob#381: the provider answered with no content and zero output tokens,
      // and re-issuing the SAME request up to the bound did not change that. The
      // latch outlives any later compaction and message event, so a text answer
      // after the failed request cannot turn the run green. It is decided BEFORE
      // the compaction continue turn, which is a NEW user message and not a
      // re-issued request.
      outcome = { ok: false, reason: "empty_response" };
    } else if (budgetLeft() <= 0 && observer.lastEnding()?.reasoningOnly === true) {
      // Budget exhausted on a reasoning-only ending: report the honest failure
      // BEFORE the compaction retry. The retry recovers a SILENT settlement after
      // compaction; it is not a fourth reasoning turn, and a
      // text reply to it must never turn the run green.
      outcome = { ok: false, reason: "reasoning_only" };
    } else if (narrating()) {
      // bob#365: still narrating once the narration budget is spent — the run
      // ended without a final report. The judge accepts any non-empty text that
      // matches the declared shape (if any), so this is decided before its
      // verdict counts, by the loop's own classifier: a narrating ending, or
      // text with no observed ending, is never reported as success.
      outcome = { ok: false, reason: "narration_only" };
    } else if (!outcome.ok && outcome.reason === "settled_after_compaction") {
      // Settled after a compaction with no final message: retry ONCE with an
      // explicit "continue from the state above" turn. This retry is meaningful
      // because the task is still in the system prompt.
      process.stderr.write(
        `bob run ${opts.name}: settled after a context compaction with no final message — retrying once with a continue turn\n`,
      );
      try {
        observer.startTurn(); // the retry is its own turn: its final message counts
        // Through the one non-interactive prompt entry point, so template and
        // command expansion stay off by construction (not because of the text).
        const text = compactionError === undefined ? CONTINUE_TURN : REASONING_CONTINUE_TURN;
        await inTurn(() => raceLoop(boundedPrompt(session, text, bounds, loopController.signal)));
        await inTurn(() => raceLoop(bounds.guard(drainNonFinal()))); // shared budgets
      } catch (err) {
        // Every turn-level stop must fail the whole run.
        if (
          err instanceof RunAbortedError ||
          err instanceof ToolLoopError ||
          err instanceof ExplorationBudgetExhaustedError
        )
          throw err;
        const m = err instanceof Error ? err.message : String(err);
        cause = failureText(m);
        process.stderr.write(`bob run ${opts.name}: the continue turn failed — ${cause}\n`);
      }
      outcome = judge();
      // Still reasoning-only after the retry is a failure, never a normal
      // completion.
      if (!outcome.ok && observer.lastEnding()?.reasoningOnly === true) {
        outcome = { ok: false, reason: "reasoning_only" };
      }
      // bob#365: still narrating after the retry is likewise a failure.
      if (narrating()) outcome = { ok: false, reason: "narration_only" };
      // bob#381: the continue turn's own request may be the one whose empty
      // responses outlasted the bound.
      if (observer.emptyResponseExhausted()) {
        outcome = { ok: false, reason: "empty_response" };
      }
    }
    if (outcome.ok || outcome.reason === "no_final_message") {
      rejectUnrecoveredEmptyResponse(terminalAssistant);
    }
    if (!outcome.ok && observer.lastEndFailed()) failed = true;
    if (
      outcome.reason === "reasoning_only" ||
      outcome.reason === "narration_only" ||
      outcome.reason === "empty_response"
    )
      failed = true;
    if (!outcome.ok) {
      const emptyFailure = emptyResponseFailure();
      // NEVER exit 0 for silence. Name the reason and print what we can (the
      // dirty paths, if the agent's cwd is a git worktree).
      exitCode = 1;
      reason = outcome.reason;
      if (reason === "settled_after_compaction" || reason === "no_final_message") {
        if (compactionError !== undefined) failed = true; // so a mail is tried again
        cause ||= failureText(terminalAssistant?.errorMessage) || failureText(compactionError);
      }
      if (reason === "reasoning_only") {
        // The honest outcome record. NO model reasoning is written: length
        // limiting cannot establish that a model's thinking carries no secret
        // (bob#256), so the record has only the reason and the re-prompt count.
        writeRunLog(
          {
            t: now().toISOString(),
            outcome: { reason: "reasoning_only", reprompts: reasoningReprompts },
          },
          false,
        );
      } else if (reason === "narration_only") {
        // The same honest record (bob#365): the reason and the re-prompt count,
        // and no model text.
        writeRunLog(
          {
            t: now().toISOString(),
            outcome: { reason: "narration_only", reprompts: narrationReprompts },
          },
          false,
        );
      } else if (reason === "empty_response") {
        writeRunLog(
          {
            t: now().toISOString(),
            outcome: {
              reason: "empty_response",
              ...emptyFailure,
            },
          },
          false,
        );
      }
      process.stderr.write(
        `bob run ${opts.name}: REFUSING to report success — ${reason}` +
          (reason === "settled_after_compaction"
            ? ` (the session settled after a context compaction without a final message${cause && `; ${cause}`})`
            : reason === "final_shape_mismatch"
              ? " (the final message did not match the declared shape)"
              : reason === "reasoning_only"
                ? ` (the session ended without a final report — its last turn carried reasoning only, no text beyond whitespace and no tool call, after ${reasoningReprompts} re-prompt(s))`
                : reason === "narration_only"
                  ? ` (the session ended without a final report — its last turn carried ${narrationShape()}, after ${narrationReprompts} re-prompt(s))`
                  : reason === "empty_response"
                    ? ` (the provider ${emptyFailure.provider} returned an empty response for model ${emptyFailure.model} — no content blocks and zero output tokens — after ${emptyFailure.retries} re-issued request(s))`
                    : ` (the session settled without a final message${cause && `; ${cause}`})`) +
          "\n",
      );
      reportWorktreeStatus(opts.name, config.cwd, true);
    }
    // Only an accepted completion reaches this gate; outcome logging is best-effort.
    if (
      exitCode === 0 &&
      requireEditOrBlocked &&
      verifiedEdits === 0 &&
      (!cwdRepositoryEvidence ||
        !isVerifiedEdit("", undefined, undefined, {
          cwd: config.cwd,
          before: repositoryAtLaunch,
          after: captureRepositoryState(config.cwd, repositoryAtLaunch),
        }))
    ) {
      const workRootEvidence =
        workRootAtLaunch === undefined ? undefined : checkWorkRootEditEvidence(workRootAtLaunch);
      if (!workRootEvidence?.verified && !/^BLOCKED(?=$|\s|:)/.test(finalTextNow())) {
        exitCode = 1;
        noEditNoBlocked = true;
        writeRunLog(
          {
            t: now().toISOString(),
            outcome: {
              reason: "no_edit_no_blocked",
              ...(workRootEvidence && workRootEvidence.notExamined > 0
                ? { workRootDirectoriesNotExamined: workRootEvidence.notExamined }
                : {}),
            },
          },
          false,
        );
        process.stderr.write(noEditNoBlockedMessage(opts.name));
        reportWorktreeStatus(opts.name, config.cwd, true);
      }
    }
  } catch (err) {
    exitCode = 1;
    failed = true;
    if (err instanceof UnrecoveredEmptyResponseError) {
      reason = err.reason;
      writeRunLog(
        { t: now().toISOString(), outcome: { reason, provider: err.provider, model: err.model } },
        false,
      );
      process.stderr.write(`bob run ${opts.name}: ${reason} — ${err.message}\n`);
    } else if (err instanceof ToolLoopError) {
      // The event subscriber has already logged the break and named the call.
      // Use the same bounded abort as every other one-shot termination.
      await stopTurn("repeated");
    } else if (err instanceof ExplorationBudgetExhaustedError) {
      // The event subscriber has already logged the outcome and named the
      // budget (it set `explorationExhausted`). Same bounded abort.
      await stopTurn("over-budget");
    } else if (err instanceof RunAbortedError) {
      // bob#135 — a bound ended the run: name it and how to raise it, and record
      // the outcome in the log. Then signal the session's abort and wait for it,
      // at most the grace, BEFORE reading the workspace; if the abort did not
      // resolve, the report says the workspace may still be changing. The wait
      // is bounded: pi's abort() waits for idle, so a turn that never becomes
      // idle must not keep the run (and the CLI's process.exit) pending.
      aborted = err.reason;
      writeRunLog({ t: now().toISOString(), outcome: { reason: err.reason } }, false);
      process.stderr.write(boundMessage(opts.name, err.reason, limits));
      const stopped = await abortBounded(session, ABORT_GRACE_MS);
      reportWorktreeStatus(opts.name, config.cwd, stopped.idle);
    } else {
      // Surface the error instead of swallowing it: an underscore-ignored catch
      // made a cap-hit look like a silent clean exit. Label a provider
      // rate-limit/cap so a budget stall is distinguishable from a crash.
      const msg = err instanceof Error ? err.message : String(err);
      cause = failureText(msg);
      const isCap =
        /rate.?limit|quota|\b429\b|too many requests|usage limit|capacity|overloaded/i.test(msg);
      process.stderr.write(
        `bob run ${opts.name}: ${isCap ? "PROVIDER RATE-LIMIT/CAP" : "run failed"} — ${cause}\n`,
      );
    }
  } finally {
    // Stop recording first: the done line below is this log's last record, and the
    // run is over whatever the turn did.
    reportDroppedAttempt = undefined;
    unsubscribeRunLog();
    unsubscribeUsage();
    unsubscribeContract();

    // bob#185 item 5 — write this round's memory ONCE, after the outcome is
    // known and before the terminal log record and disposal. A failed read or
    // write is reported; the round's exit status is unchanged.
    const prMemoryBinding = config.taskBinding;
    await finalizePrMemory(
      config,
      flairBootstrapTarget,
      {
        runId: prMemoryRunId,
        ...(prMemoryBinding !== undefined
          ? {
              taskId: prMemoryBinding.task_id,
              publicationId: prMemoryBinding.publication_id,
              baseOid: prMemoryBinding.base_oid,
            }
          : {}),
        endedAt: now().toISOString(),
        outcome: roundOutcomeFromRun({
          exitCode,
          ...(failed ? { failed: true } : {}),
          ...(noEditNoBlocked ? { noEditNoBlocked: true } : {}),
          ...(aborted !== undefined ? { aborted } : {}),
        }),
        filesTouched: prMemoryCollector.filesTouched(),
        omitted: prMemoryCollector.omitted(),
        testEvidence: [],
        incomplete: [],
      },
      opts.prMemorySeams,
      (m) => process.stderr.write(`bob run ${opts.name}: ${m}\n`),
    );

    // Final record, so a reader can tell a clean completion from a truncated log.
    // A synchronous append is on disk when writeRunLog returns, so a mid-run crash
    // leaves every record written before it — the post-mortem trail this log exists
    // for.
    writeRunLog(
      {
        done: true,
        exitCode,
        ...(reason !== undefined ? { reason } : {}),
        ...(exitCode !== 0 && cause !== "" ? { error: cause } : {}),
        ...(repositoryAtLaunch.kind === "git" && repositoryAtLaunch.historyCheckSkipped
          ? { repositoryHistoryCheckSkipped: repositoryAtLaunch.historyCheckSkipped }
          : {}),
      },
      false,
    );

    // Run end: drop the sidecar lock so retention no longer sees this log as
    // live. Best-effort — a leaked lock names a now-dead PID, which the next
    // sweep treats as finished.
    try {
      if (runLogLockPath !== "") unlinkSync(runLogLockPath);
    } catch {
      // best-effort: the lock may already be gone
    }
  }

  // The run's final text — exactly the content of the last assistant message
  // that ended since the last compaction (or the session-state fallback for a
  // transport that ended no message at all).
  const finalStdout = finalTextNow();

  if (trailTurnStarted) {
    const res = exitCode === 0 ? "ok" : aborted !== undefined ? "timeout" : "failed";
    trail?.record(
      "turn.end",
      { org: trailOrg, res },
      trailTurn !== undefined ? { turn: trailTurn } : {},
    );
  }

  session.dispose();

  return {
    exitCode,
    agentDir,
    provider,
    model,
    ...(opts.captureStdout ? { stdout: finalStdout } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(loopBreaker !== undefined ? { loopBreaker } : {}),
    ...(explorationExhausted !== undefined
      ? { explorationBudgetExhausted: explorationExhausted }
      : {}),
    ...(noEditNoBlocked ? { noEditNoBlocked: true as const } : {}),
    ...(aborted !== undefined ? { aborted } : {}),
    ...(failed ? { failed: true as const } : {}),
  };
}

// The result for a run a bound ended during the Flair bootstrap or before the
// session factory returned: bob has no returned session handle, so it signals
// no abort and reads no workspace status, and there is no run log to record it
// in. A session the factory returns after this is never used, aborted or
// disposed; in the `bob` CLI, `process.exit` ends it.
function abortedRunResult(
  opts: RunOptions,
  resolved: ResolvedRunConfig,
  bounds: RunBounds,
  reason: TerminationReason,
): RunResult {
  process.stderr.write(boundMessage(opts.name, reason, bounds.limits));
  return {
    exitCode: 1,
    agentDir: resolved.agentDir,
    provider: resolved.provider,
    model: resolved.model,
    ...(opts.captureStdout ? { stdout: "" } : {}),
    aborted: reason,
    failed: true,
  };
}

// bob#135 — the ONE place a one-shot run sends to its session. The task, the
// continue turn and the reasoning re-prompts go through it as turns (through
// promptSession, so template expansion stays off; boundedPrompt times each one).
// The compaction note goes through it as a steer: queued with `steer()`, which
// never starts a turn. pi delivers it only if an agent run continues or starts
// after it is queued; otherwise it is not delivered. Once
// any bound has fired it sends nothing and throws that bound's RunAbortedError.
// It throws synchronously, before a prompt promise exists, so a caller that
// races the send is never left holding an unhandled rejection.
function sendToSession(
  session: RunSession,
  bounds: RunBounds,
  text: string,
  as: "turn" | "steer",
): Promise<void> {
  const fired = bounds.reason();
  if (fired !== undefined) throw new RunAbortedError(fired);
  if (as === "turn") return promptSession(session, text);
  if (session.steer === undefined) {
    throw new Error("the session has no steer(), so the note is not sent");
  }
  return session.steer(text);
}

// One prompt turn under the run's abort (bounds.guard), and an optional turn
// timeout. A configured timeout that expires ends the run as `turn_timeout`;
// there is no retry. The caller's abort path then signals
// the session's abort. pi's PromptOptions carries no AbortSignal and `prompt()`
// is a whole turn (model requests plus tool work), so a turn is the smallest
// unit bob can bound.
async function boundedPrompt(
  session: RunSession,
  text: string,
  bounds: RunBounds,
  loopSignal: AbortSignal,
): Promise<void> {
  const turnTimeoutMs = bounds.limits.turnTimeoutMs;
  if (turnTimeoutMs === undefined) {
    await bounds.guard(sendToSession(session, bounds, text, "turn"));
    return;
  }
  const outcome = await bounds.guard(
    raceTimeout(
      sendToSession(session, bounds, text, "turn"),
      turnTimeoutMs,
      AbortSignal.any([bounds.signal, loopSignal]),
      bounds.timer,
    ),
  );
  if (outcome !== TIMED_OUT) return;
  // The first bound to fire is the one reported.
  bounds.fire("turn_timeout");
  throw new RunAbortedError(bounds.reason() ?? "turn_timeout");
}

// How long an abort may block the run. pi's abort() signals cancellation and
// then WAITS for the agent to become idle; a turn that never becomes idle must
// not keep the run pending, so every abort is signalled and then given at most
// this long to settle before the run returns on its own.
const ABORT_GRACE_MS = 1_000;

/** Signal the session's abort and give it at most `graceMs` to settle. The
 *  result reports idle only when abort() resolved within the grace (pi's abort()
 *  resolves once the agent is idle). Missing, rejected and pending aborts are
 *  distinct so callers can report the cause. Never blocks past the grace. */
async function abortBounded(
  session: RunSession,
  graceMs: number,
): Promise<{ idle: boolean; missing?: boolean; timedOut?: boolean; error?: unknown }> {
  const abort = session.abort;
  if (abort === undefined) return { idle: false, missing: true };
  const settled = await raceTimeout(
    Promise.resolve()
      .then(() => abort.call(session))
      .then(
        () => ({ idle: true }),
        (error: unknown) => ({ idle: false, error }),
      ),
    graceMs,
  );
  return settled === TIMED_OUT ? { idle: false, timedOut: true } : settled;
}

/** Print the agent cwd's worktree status: the paths a run may have left dirty,
 *  or that the status could not be read — never "clean" for a git that failed
 *  or timed out. `idle` false means the session did not confirm it stopped:
 *  the report says the workspace may still be changing, and a clean read is
 *  not reported as final. */
function reportWorktreeStatus(name: string, cwd: string, idle: boolean): void {
  const status = readWorktreeStatusResult(cwd);
  if (!idle) {
    process.stderr.write(
      `bob run ${name}: the session did not confirm it stopped, so the workspace may still be changing\n`,
    );
  }
  if (!status.ok) {
    process.stderr.write(`bob run ${name}: workspace status unavailable in ${cwd}\n`);
  } else if (status.status.length > 0) {
    process.stderr.write(`bob run ${name}: uncommitted paths in ${cwd}:\n`);
    for (const line of status.status.split("\n")) process.stderr.write(`  ${line}\n`);
  } else if (idle) {
    process.stderr.write(`bob run ${name}: no dirty paths in ${cwd} (nothing to commit there)\n`);
  } else {
    process.stderr.write(`bob run ${name}: no uncommitted paths in ${cwd} when read\n`);
  }
}

// Resolve everything a pi session needs for an agent from disk: provider/model
// (bob.yaml + per-call override), soul.md (appended system prompt), cwd +
// .pi-agent dir, and the resolved+validated capabilities (extension sources +
// config env). Shared by `bob run` (ephemeral) and the persistent runtime
// (persistent.ts) so both stand up the IDENTICAL session — only the
// SessionManager lifespan differs. Throws with an onboard hint when the agent
// dir / bob.yaml is missing, and fails fast on a bad capability.
export interface ResolveRunConfigOptions {
  name: string;
  // Agents root dir (~/agents). The agent lives at <agentsRoot>/<name>.
  agentsRoot: string;
  // Optional per-invocation model override (wins over bob.yaml).
  model?: string;
  // True when the caller is the PERSISTENT runtime, which is resident by
  // definition: an agent kept up by its service unit runs unattended, so the
  // resident tool policy (no shell, no file-writing tools, unless the role opts
  // in) applies even when bob.yaml does not say `resident: true`. The one-shot
  // `bob run` path leaves this falsy.
  persistent?: boolean;
  // bob#200: the session answers one TPS mail — applyMailTurnPolicy narrows the
  // resolved policy to the mail allowlist, for an ordinary AND an adopted
  // (position-bound) agent alike. Only ever narrows.
  mailTurn?: boolean;
  // Host state root for the position grant store. Defaults to ~/.bob/host. When
  // an agent has no grant it is NOT adopted, and resolution is unchanged.
  hostRoot?: string;
  // Positions root (tests). Defaults to bob's packaged positions/ directory.
  positionsRoot?: string;
  // bob#275 (S2a): the launcher-supplied task binding, threaded into
  // RunSessionConfig.taskBinding. A launcher supplies it; bob.yaml cannot.
  taskBinding?: TaskBinding;
  // The provider registry this resolution reads its identity records from.
  // Defaults to the built-in table; tests supply one with a row of their own.
  registry?: ProviderRegistry;
}

export interface ResolvedRunConfig {
  agentDir: string;
  provider: string;
  model: string;
  config: RunSessionConfig;
  // bob.yaml `cron:` entries (validated). Only the PERSISTENT runtime uses them.
  cron: CronEntry[];
  // bob.yaml `agent:` block (id/name/role). The persistent runtime's standing
  // contract — the text carried in its system prompt — is built from it.
  agent: { id?: string; name?: string; role?: string };
  // The resolved tool policy (role ceiling + bob.yaml narrowing + the resident
  // decision), so a caller that only has the result can still hand the SAME
  // policy to a session it starts itself (`bob launch` does exactly that).
  policy: ToolPolicy;
  // The resolved, schema-validated capabilities (bob.yaml `capabilities:`), so
  // the persistent runtime can start the ones it runs itself (tps-mail's inbox
  // consumer) from the SAME validated config the session loads.
  capabilities: ResolvedCapability[];
  // bob#254 — where to call Flair at session start, when the agent configures
  // the flair capability. Absent: no bootstrap is loaded.
  flairBootstrapTarget?: FlairBootstrapTarget;
  // bob#478 — bob.yaml `private_answers:`, for `bob talk`.
  privateAnswers?: PrivateAnswersBlock;
  // bob#143 item 3 — bob.yaml `run.tool_loop_limit`, or the default. One-shot
  // runs and the persistent runtime both observe it.
  toolLoopLimit: number;
  // bob#579 slice 2 — provider.notice_channel, when declared and validated.
  noticeChannel?: string;
  // bob#579 slice 3 — `provider.fallbacks`, in the owner's order. Absent when
  // the block declares none; the persistent runtime checks and takes each
  // entry's key before the first session is built.
  fallbacks?: ProviderFallbackEntry[];
  // bob#279 — the effective exploration budget: bob.yaml `run.exploration_budget`
  // over the role's role.json `exploration_budget`. Absent when neither sets one,
  // which leaves the budget off.
  explorationBudget?: number;
  // bob#425 — bob.yaml `work_root`: checks immediate child directories (excluding
  // symlinks), not a repository at `work_root` itself, so point `work_root` at
  // the directory that holds the task repositories.
  workRoot?: string;
  // bob#283 — the role opted in to the edit-or-blocked completion rule. Absent
  // when the role does not; used by bob run and launch with a prompt.
  requireEditOrBlocked?: true;
  // bob#365 — the role's declared final-report markers (role.json
  // `final_markers`). Absent when the role declares none: no narration check.
  finalMarkers?: readonly string[];
  // bob#135 — the agent's bob.yaml `run:` bounds (seconds), parsed and
  // validated for every caller. A one-shot `bob run` overlays its per-invocation
  // flags on these to arm the run.
  runLimits: RunLimitsBlock;
}

// The tool policy for an agent's bob.yaml. ONE entry point for every launch
// path, so `bob run`/the persistent runtime (via resolveRunConfig) and the pi
// CLI paths (onboard, align, `bob launch`) cannot drift:
//
//   * role.json is the CEILING — it ships with bob, while bob.yaml is
//     agent-writable, so bob.yaml may narrow the role's list but never widen it;
//   * a missing `tools.allow` is a load error, not "pi's defaults";
//   * every name must be one pi (or a loaded capability) can enable.
//
// Throws rather than returning a default, because a session without the
// resolved policy is the defect this whole area is recovering from.
export function resolveAgentToolPolicy(
  yamlText: string,
  opts?: { persistent?: boolean },
): ToolPolicy {
  const roleName = readAgentRole(yamlText);
  // loadRole validates the name (path traversal) and throws a named error when
  // bob does not ship the role. The ceiling has to be readable: an agent whose
  // role.json cannot be found cannot start a session.
  const role = loadRole(roleName as BobRole);
  return resolveToolPolicy({
    yamlText,
    tools: readTools(yamlText),
    role: {
      name: roleName,
      allow: role.tools.allow,
      allowResidentShell: role.tools.allowResidentShell,
      allowResidentWeb: role.tools.allowResidentWeb,
    },
    resident: readResident(yamlText),
    persistent: opts?.persistent,
  });
}

// The policy for an on-disk agent, for the launch paths that only have an
// agent dir (onboard, align, `bob launch`). Same reader as resolveRunConfig, so
// a CLI session and an embedded session get the same policy — and fail closed
// the same way when bob.yaml is missing, roleless, or has no allowlist.
export function readAgentToolPolicy(agentDir: string): ToolPolicy {
  const yamlPath = join(agentDir, "bob.yaml");
  if (!existsSync(yamlPath)) {
    throw new Error(
      `config not found at ${yamlPath} (run 'bob onboard <name>' first, or point --agent-dir at the agent)`,
    );
  }
  return resolveAgentToolPolicy(readFileSync(yamlPath, "utf8"));
}

export interface LaunchOptions {
  name: string;
  // The launcher's one optional prompt. `bob launch` accepts at most one
  // prompt and nothing else (see parseLaunchArgs); a pi flag never reaches a
  // session because there is no argv to put it in.
  prompt?: string;
  // Agents root dir. Defaults to ~/agents. Tests override.
  agentsRoot?: string;
  // Per-invocation model override (same semantics as `bob run --model`).
  model?: string;
  // Host state root for the position grant store (tests). Defaults to ~/.bob/host.
  hostRoot?: string;
  // Positions root (tests). Defaults to bob's packaged positions/ directory.
  positionsRoot?: string;
  // bob#185 item 5 — the launcher-supplied task binding, forwarded to the
  // session through the programmatic `bob launch` path exactly as `bob run`
  // forwards it. Absent: the session has no task and per-PR memory is off.
  taskBinding?: TaskBinding;
  // Test seam for the one-shot path (defaults to the real SDK factory).
  sessionFactory?: RunSessionFactory;
  // The validated provider selection (loaded once by the CLI).
  registry?: ProviderRegistry;
  // Test seam for the interactive path (defaults to pi's InteractiveMode in a
  // real terminal).
  interactive?: (input: {
    config: RunSessionConfig;
    policy: ToolPolicy;
    deps?: SessionDeps;
  }) => Promise<number>;
  deps?: SessionDeps;
  // bob#625: inject the process's trail recorder (tests). The interactive path
  // records start, one turn per agent run, and stop.
  trail?: TrailRecorder;
}

// A refused `bob launch` argument. Thrown by parseLaunchArgs; the CLI turns it
// into exit code 2 with the message on stderr.
export class LaunchArgError extends Error {}

// `bob launch` takes a name and AT MOST ONE PROMPT — nothing else.
//
// The launcher is the mail path and the human path: whatever reaches a session
// comes from here. A caller-supplied argument is refused BY NAME (rather than
// dropped or forwarded): the session's tools are the role's allowlist resolved
// by bob, and there is no argument path into a session at all.
//
// `-- <prompt>` is how a prompt that starts with `-` gets through:
//   bob launch pulse -- --tools   → the literal prompt "--tools"
//   bob launch pulse --tools      → refused (no `--`, so it is a flag)
//
// An empty prompt is "no prompt": the launcher with no arguments opens the
// interactive TUI.
export function parseLaunchArgs(
  positional: readonly string[],
  flags: Readonly<Record<string, string | boolean>>,
): LaunchOptions {
  const flagNames = Object.keys(flags);
  if (flagNames.length > 0) {
    throw new LaunchArgError(
      `bob launch: refusing argument "--${flagNames[0]}" — bob launch takes at most one prompt and nothing else. The session's tools come from the role's allowlist (roles/<role>/role.json narrowed by bob.yaml), never from a flag. To send a prompt that starts with "-", pass it after --: bob launch <name> -- --${flagNames[0]}`,
    );
  }
  const [name, ...rest] = positional;
  if (name === undefined) {
    throw new LaunchArgError("bob launch: missing <name>");
  }
  if (rest.length > 1) {
    throw new LaunchArgError(
      `bob launch: refusing argument "${rest[1]}" — bob launch takes at most one prompt and nothing else. Quote a multi-word prompt: bob launch <name> -- "the whole prompt".`,
    );
  }
  const prompt = rest[0];
  if (prompt !== undefined && prompt.trim() === "") {
    return { name };
  }
  return prompt === undefined ? { name } : { name, prompt };
}

// `bob launch <name> [prompt]` — the agent's session, started with the resolved
// tool policy. This is what the generated `bin/<name>` launcher runs, and
// therefore what the mail consumer reaches when it invokes that launcher.
//
// Two shapes, one policy:
//   * a prompt → bob's OWN runner (runAgent) sends it through the factory's
//     session, keeping the capture + run-log behaviour `bob run` has;
//   * no prompt → pi's InteractiveMode, given an AgentSessionRuntime whose
//     factory is bob's (session.ts), so a new/resumed/forked session is still
//     the agent's own with the agent's policy.
//
// It never spawns the pi CLI and never assembles a command line: a session's
// tools come from the factory's policy, never from an argument.
export async function runLaunch(opts: LaunchOptions): Promise<number> {
  if (opts.prompt !== undefined && opts.prompt.trim() !== "") {
    const result = await runAgent({
      name: opts.name,
      prompt: opts.prompt,
      model: opts.model,
      agentsRoot: opts.agentsRoot,
      ...(opts.registry !== undefined ? { registry: opts.registry } : {}),
      ...(opts.hostRoot !== undefined ? { hostRoot: opts.hostRoot } : {}),
      ...(opts.positionsRoot !== undefined ? { positionsRoot: opts.positionsRoot } : {}),
      ...(opts.taskBinding !== undefined ? { taskBinding: opts.taskBinding } : {}),
      captureStdout: true,
      sessionFactory: opts.sessionFactory,
    });
    if (result.stdout && result.stdout.trim().length > 0) {
      process.stdout.write(`${result.stdout}\n`);
    }
    return result.exitCode;
  }

  const { config, policy, flairBootstrapTarget, cron, provider, model, fallbacks } =
    resolveRunConfig({
      name: opts.name,
      agentsRoot: opts.agentsRoot ?? join(homedir(), "agents"),
      model: opts.model,
      ...(opts.registry !== undefined ? { registry: opts.registry } : {}),
      ...(opts.hostRoot !== undefined ? { hostRoot: opts.hostRoot } : {}),
      ...(opts.positionsRoot !== undefined ? { positionsRoot: opts.positionsRoot } : {}),
      ...(opts.taskBinding !== undefined ? { taskBinding: opts.taskBinding } : {}),
    });
  // bob#609: only here, so a setup session, which bob also opens in the TUI, does not get it.
  config.launch = true;
  // bob#254 — the interactive path builds a real system prompt too, so it loads
  // the bootstrap before the session is opened. bob#185 item 5 — same for the
  // prior-round memory block.
  await attachFlairBootstrap(flairBootstrapTarget, config);
  await attachPrMemory(config, flairBootstrapTarget, undefined, (m) =>
    process.stderr.write(`bob launch ${opts.name}: ${m}\n`),
  );
  const interactive = opts.interactive ?? ((i) => runInteractiveSession({ ...i, deps: opts.deps }));
  // bob#625: the terminal launch is a process of its own. start and stop wrap
  // the session; pi's agent_start and agent_settled give it one turn per agent run.
  const trail = opts.trail ?? new TrailRecorder({ agent: opts.name });
  config.trail = trail;
  trail.setJobs(cron.map((entry) => entry.name));
  trail.setProviders(
    providerRowNames(
      { provider, model, ...(fallbacks !== undefined ? { fallbacks } : {}) },
      opts.registry,
    ),
  );
  trail.start({ ver: readBuildInfo().version, pid: process.pid });
  let code: number;
  try {
    code = await interactive({
      config,
      policy,
      deps: opts.deps,
      ...(opts.registry !== undefined ? { registry: opts.registry } : {}),
    });
  } catch (err) {
    trail.stop(1);
    trail.close();
    throw err;
  }
  trail.stop(code);
  trail.close();
  return code;
}

// ─── `bob launch` in mail-turn mode (bob#200) ────────────────────────────────
//
// The tps-mail consumer runs each accepted mail through the agent's launcher
// with BOB_MAIL_TURN=1 in the environment and the VERIFIED fields as JSON on
// STDIN (never argv). This is that turn: ONE fresh session, the capability's
// fixed frame as the task contract (system prompt), the delimited untrusted
// mail as the user message, and only the role's tools on the mail allowlist.
//
// It writes ONE result line on stdout and exits 0 when the turn settled —
// `final` (the compaction contract's final message: the reply) or `silent` (no
// final message: tool-only or empty, so no reply) — and exits 1 with no result
// line when the turn FAILED (an error-ended message or a thrown run), which the
// consumer retries. An input it cannot accept exits 2. The env flag and stdin
// can only NARROW what the session gets; they select no tool and no model.

// A mail turn runs in its OWN process group (so a timeout can kill everything
// it started), which also means a crash of the runtime that started it no
// longer takes it down with the runtime's group. So the turn watches the
// CONSUMER — whose pid the consumer passes at spawn (BOB_MAIL_TURN_PARENT) —
// and ends when it is gone (Gauge round 5, blocker 4). The first check runs
// IMMEDIATELY, before stdin is read, so a consumer that died before the turn
// even started is caught; later checks also catch the turn being reparented.
// An orphaned turn could never have its reply sent, and must not keep a model
// busy. Stated limit: a dead consumer whose pid is reused within the check
// interval reads as alive until the reparenting check fires.
export function watchParent(
  opts: {
    expectedParentPid?: number;
    getPpid?: () => number;
    isAlive?: (pid: number) => boolean;
    exit?: (code: number) => void;
    intervalMs?: number;
  } = {},
): () => void {
  const getPpid = opts.getPpid ?? (() => process.ppid);
  const isAlive =
    opts.isAlive ??
    ((pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    });
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const initialPpid = getPpid();
  let fired = false;
  const end = (why: string) => {
    fired = true;
    process.stderr.write(`bob launch: ${why}; ending the turn\n`);
    exit(1);
  };
  // At installation the expected consumer must BE this process's parent (the
  // generated launcher `exec`s bob, so the consumer spawned this very process).
  // A mismatch means the consumer is already gone (reparented) or the variable
  // does not describe this process, and either way the pid proves nothing.
  if (opts.expectedParentPid !== undefined && initialPpid !== opts.expectedParentPid) {
    end(
      `this mail turn's parent is pid ${initialPpid}, not the consumer pid ${opts.expectedParentPid} that should have spawned it (the consumer is gone, or a launcher did not exec bob)`,
    );
    return () => {};
  }
  const check = () => {
    if (fired) return;
    const consumerGone = opts.expectedParentPid !== undefined && !isAlive(opts.expectedParentPid);
    if (consumerGone || getPpid() !== initialPpid) {
      end("the consumer that started this mail turn is gone");
    }
  };
  check();
  const timer = setInterval(check, opts.intervalMs ?? 1000);
  timer.unref?.();
  return () => clearInterval(timer);
}

// The consumer pid from BOB_MAIL_TURN_PARENT, when it is one.
export function mailTurnParentPid(value: string | undefined): number | undefined {
  if (value === undefined || !/^[0-9]+$/.test(value)) return undefined;
  const pid = Number(value);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

export interface MailTurnLaunchOptions {
  name: string;
  // The raw stdin the consumer wrote (already read, bounded by the caller).
  input: string;
  agentsRoot?: string;
  model?: string;
  // The validated provider selection (loaded once by the CLI).
  registry?: ProviderRegistry;
  // Host state root for the position grant store (tests). Defaults to ~/.bob/host.
  hostRoot?: string;
  // Positions root (tests). Defaults to bob's packaged positions/ directory.
  positionsRoot?: string;
  sessionFactory?: RunSessionFactory;
  // Where the result line goes. Defaults to stdout, awaited until flushed.
  write?: (text: string) => Promise<void>;
  // Test seam for the template's marker nonce.
  nonce?: string;
}

export async function runMailTurnLaunch(opts: MailTurnLaunchOptions): Promise<number> {
  let input: ReturnType<typeof parseMailTurnInput>;
  try {
    input = parseMailTurnInput(opts.input);
  } catch (err) {
    process.stderr.write(
      `bob launch ${opts.name}: mail turn refused — ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 2;
  }
  const prompt = buildMailTurnPrompt(input, opts.nonce ? { nonce: opts.nonce } : {});
  // The consumer watchdog is installed by the CLI BEFORE stdin is read
  // (cli.ts), so it covers this whole call.
  return runMailTurn(opts, prompt);
}

async function runMailTurn(
  opts: MailTurnLaunchOptions,
  prompt: ReturnType<typeof buildMailTurnPrompt>,
): Promise<number> {
  const result = await runAgent({
    name: opts.name,
    prompt: prompt.userMessage,
    taskContract: prompt.contract,
    mailTurn: true,
    model: opts.model,
    agentsRoot: opts.agentsRoot,
    ...(opts.registry !== undefined ? { registry: opts.registry } : {}),
    ...(opts.hostRoot !== undefined ? { hostRoot: opts.hostRoot } : {}),
    ...(opts.positionsRoot !== undefined ? { positionsRoot: opts.positionsRoot } : {}),
    captureStdout: true,
    sessionFactory: opts.sessionFactory,
  });
  const write =
    opts.write ??
    ((text: string) =>
      new Promise<void>((resolve) => {
        process.stdout.write(text, () => resolve());
      }));
  const text = (result.stdout ?? "").trim();
  if (result.exitCode === 0 && text.length > 0) {
    await write(formatMailTurnResult({ outcome: "final", text }));
    return 0;
  }
  if (result.failed) {
    process.stderr.write(
      `bob launch ${opts.name}: mail turn FAILED (no reply; the consumer retries the mail)\n`,
    );
    return 1;
  }
  // Settled with nothing to say: silence is a valid mail outcome.
  await write(formatMailTurnResult({ outcome: "silent" }));
  return 0;
}

// Read the mail-turn input: fd 0 (stdin), synchronously, until EOF.
//
// NOT through `process.stdin` (bob#203). Under bun, a `process.stdin` that was
// created in an earlier tick yields NOTHING when fd 0 is a regular file — and
// bob's module graph creates it at import (pi-coding-agent touches the getter),
// so every read came back empty. On Linux, bun's spawnSync hands a child its
// `input` as a memfd, which is a regular file: the mail-turn test failed there
// with "not JSON" while passing on macOS, where it is a pipe. Node was never
// affected. Reading the descriptor directly has no stream state to lose and
// behaves the same in both runtimes, for a pipe, a file or a memfd, in one
// chunk or many.
//
// It reads until read(2) returns 0 (EOF) — every chunk, however the writer
// split it. A pipe may be non-blocking (node makes fd 0 non-blocking once
// `process.stdin` exists), so EAGAIN waits briefly and reads again. More than
// `maxBytes` is refused rather than truncated. A writer that never closes the
// pipe blocks the read; the consumer's turn timeout kills the process.
export interface MailTurnInputReadOptions {
  fd?: number;
  maxBytes?: number;
  // Seams (tests): the read(2) and the EAGAIN wait.
  readSync?: (fd: number, buf: Buffer, offset: number, length: number, position: null) => number;
  sleep?: (ms: number) => void;
}

const EAGAIN_WAIT_MS = 5;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function readMailTurnInput(opts: MailTurnInputReadOptions = {}): string {
  const fd = opts.fd ?? 0;
  const maxBytes = opts.maxBytes ?? MAIL_TURN_INPUT_MAX_BYTES;
  const read = opts.readSync ?? ((f, b, o, l, p) => readSync(f, b, o, l, p));
  const sleep = opts.sleep ?? sleepSync;
  const chunks: Buffer[] = [];
  let size = 0;
  const buf = Buffer.alloc(64 * 1024);
  for (;;) {
    let n: number;
    try {
      n = read(fd, buf, 0, buf.length, null);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EAGAIN" || code === "EWOULDBLOCK") {
        sleep(EAGAIN_WAIT_MS);
        continue;
      }
      if (code === "EOF") break;
      throw err;
    }
    if (n === 0) break; // EOF: the writer closed its end
    size += n;
    if (size > maxBytes) {
      throw new Error(
        `mail turn input exceeds ${maxBytes} bytes; refusing it rather than reading a truncated mail`,
      );
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Parse + validate bob.yaml `cron:` into CronEntry[]. Drops any entry missing
// name/schedule/prompt — a single malformed entry shouldn't stop the agent from
// starting (the scheduler additionally skips an unparseable schedule).
function parseCron(yamlText: string): CronEntry[] {
  return readCron(yamlText)
    .filter(
      (e) =>
        typeof e.name === "string" &&
        e.name.length > 0 &&
        typeof e.schedule === "string" &&
        e.schedule.length > 0 &&
        typeof e.prompt === "string" &&
        e.prompt.length > 0,
    )
    .map((e) => {
      const reason = originValidationError({ kind: "cron", job: e.name });
      if (reason) throw new Error(`bob: invalid cron entry name: ${reason}`);
      return { name: e.name, schedule: e.schedule, prompt: e.prompt };
    });
}

// The agent's EFFECTIVE capabilities — the set the persistent runtime starts
// (bob#200 x bob#195, Gauge round 6, blocker 4). For an ADOPTED agent that is
// the grant-resolved set with local disables applied, from the SAME resolver
// resolveRunConfig uses; for any other agent it is bob.yaml's capabilities:
// list, the list resolveCapabilities walks. `bob doctor` reads this, so it can
// never report a capability healthy that the runtime will not start.
export function effectiveCapabilities(opts: {
  name: string;
  agentDir: string;
  yamlText: string;
  hostRoot?: string;
  positionsRoot?: string;
}): { adopted: boolean; names: string[]; configs: Record<string, Record<string, unknown>> } {
  const adopted = resolveAdoptedConfig({
    name: opts.name,
    agentDir: opts.agentDir,
    yamlText: opts.yamlText,
    ...(opts.hostRoot !== undefined ? { hostRoot: opts.hostRoot } : {}),
    ...(opts.positionsRoot !== undefined ? { positionsRoot: opts.positionsRoot } : {}),
    persistent: true,
  });
  if (adopted) {
    return {
      adopted: true,
      names: adopted.resolvedCapabilities.map((c) => c.name),
      configs: Object.fromEntries(adopted.resolvedCapabilities.map((c) => [c.name, c.config])),
    };
  }
  return { adopted: false, names: readCapabilities(opts.yamlText), configs: {} };
}

// bob#214: the declared limits for `model` on `provider`: the provider block's
// own window when `model` is provider.model, else the provider.models entry
// for it. Undefined when that model declares no window.
export function declaredModelLimits(
  block: ProviderLimitsBlock,
  provider: string,
  yamlModel: string,
  model: string,
): ModelLimits | undefined {
  const declared = model === yamlModel ? block : block.models[model];
  if (declared?.contextWindow === undefined) return undefined;
  return {
    provider,
    model,
    contextWindow: declared.contextWindow,
    ...(declared.maxOutputTokens !== undefined
      ? { maxOutputTokens: declared.maxOutputTokens }
      : {}),
  };
}

// bob#214: the agent's session budget — bob.yaml's `session:` block over its
// role's role.json `session`, key by key. The role is read the same way the tool
// policy reads it (bob.yaml `agent.role`); a role that cannot be loaded is the
// same load error it is there.
export function resolveSessionBudget(yamlText: string): {
  compactionThreshold?: number;
  thinking?: ThinkingSetting;
} {
  const own = readSessionBudget(yamlText);
  const role = loadRole(readAgentRole(yamlText) as BobRole).session ?? {};
  const compactionThreshold = own.compactionThreshold ?? role.compactionThreshold;
  const thinking = own.thinking ?? role.thinking;
  return {
    ...(compactionThreshold !== undefined ? { compactionThreshold } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
  };
}

// bob#279: the exploration budget for this agent — bob.yaml `run.exploration_budget`
// over the role's role.json `exploration_budget`. Undefined when neither sets one
// (the budget is OFF: a run that is meant to read and report is never told to
// edit). `builder-local` ships a role default of 20.
export function resolveExplorationBudget(yamlText: string): number | undefined {
  const own = readExplorationBudget(yamlText);
  const role = loadRole(readAgentRole(yamlText) as BobRole).exploration_budget;
  return own ?? role;
}

export function resolveRequireEditOrBlocked(yamlText: string): boolean {
  return loadRole(readAgentRole(yamlText) as BobRole).require_edit_or_blocked === true;
}

// bob#365: the role's declared final-report markers (role.json `final_markers`,
// validated when the role loads), or undefined when it declares none.
// `builder-local` ships ["DONE", "BLOCKED"].
export function resolveFinalMarkers(yamlText: string): readonly string[] | undefined {
  return loadRole(readAgentRole(yamlText) as BobRole).final_markers;
}

export function resolveRunConfig(opts: ResolveRunConfigOptions): ResolvedRunConfig {
  const taskBinding =
    opts.taskBinding === undefined ? undefined : parseTaskBinding(JSON.stringify(opts.taskBinding));
  if (!AGENT_NAME.test(opts.name)) {
    throw new Error(`invalid agent name: ${JSON.stringify(opts.name)} (must match ${AGENT_NAME})`);
  }
  const agentDir = join(opts.agentsRoot, opts.name);
  if (!existsSync(agentDir)) {
    throw new Error(
      `bob: agent dir not found at ${agentDir} (run 'bob onboard ${opts.name}' first)`,
    );
  }

  const yamlText = readBobYaml(agentDir, opts.name);
  const providerLimits = readProviderLimits(yamlText, opts.registry);
  const {
    provider,
    providerRecord: selectedRow,
    model: yamlModel,
  } = resolveProviderAndModel(yamlText, opts.name, opts.registry);

  // Per-call override wins, mirroring the old `--model` flag semantics.
  const model = opts.model ?? yamlModel;
  // bob#214: the declared limits of the model this session runs — bob.yaml's
  // provider.context_window for provider.model, or a provider.models entry for
  // a per-call override. Bound to the pair it describes; a model with no
  // declared window leaves this undefined, and the factory refuses that session
  // with the remedy.
  const modelLimits = declaredModelLimits(providerLimits, provider, yamlModel, model);

  // The ONE effective-config resolver. For an ADOPTED agent (a host grant
  // exists) it applies the grant/position/override/secret layers through every
  // session entry path. For an agent with NO grant it returns undefined and the
  // ordinary resolution below is used untouched — that is what keeps an existing
  // `bob init` agent booting unchanged.
  const adopted = resolveAdoptedConfig({
    name: opts.name,
    agentDir,
    yamlText,
    ...(opts.hostRoot !== undefined ? { hostRoot: opts.hostRoot } : {}),
    ...(opts.positionsRoot !== undefined ? { positionsRoot: opts.positionsRoot } : {}),
    ...(opts.persistent !== undefined ? { persistent: opts.persistent } : {}),
  });

  let toolPolicy: ToolPolicy;
  let extensionSources: string[];
  let capabilityBySource: Record<string, string>;
  let capabilityEnv: Record<string, string>;
  let capabilities: ResolvedCapability[];
  if (adopted) {
    toolPolicy = {
      tools: adopted.tools,
      excludeTools: adopted.excludeTools,
      resident: adopted.resident,
      allowResidentShell: adopted.allowResidentShell,
    };
    extensionSources = adopted.extensionSources;
    capabilityBySource = adopted.capabilityBySource;
    capabilityEnv = adopted.capabilityEnv;
    // The grant-narrowed set (local disables applied), from the SAME resolution
    // as the extension sources above — never bob.yaml's raw capabilities: list.
    capabilities = adopted.resolvedCapabilities;
  } else {
    // Resolve the agent's declared capabilities (bob.yaml `capabilities:`) against
    // the blessed catalog, validating each config block. Throws fast on an
    // unknown / unbuilt / misconfigured capability — better than running an
    // under-equipped agent. Produces the pi extension sources the session loads
    // plus the per-capability config env each extension reads (no secrets).
    const resolution = resolveCapabilities({
      yamlText,
      role: () => loadRole(readAgentRole(yamlText) as BobRole),
    });
    // Resolve the role's tool allowlist: role.json is the ceiling and bob.yaml
    // may only narrow it; a missing allowlist is a load error; every name must be
    // one pi or a loaded capability can enable (pi drops an unknown name
    // SILENTLY, so a stale name would otherwise look like a working allowlist
    // while the tool is simply absent). Throws naming the offender and the fix.
    toolPolicy = resolveAgentToolPolicy(yamlText, { persistent: opts.persistent });
    extensionSources = resolution.extensionSources;
    capabilityBySource = Object.fromEntries(
      resolution.capabilities.map((c) => [c.piPackage, c.name]),
    );
    capabilityEnv = capabilityConfigEnv(resolution);
    capabilities = resolution.capabilities;
  }

  // bob#356: a capability whose tools depend on its config (reachy's device
  // profile) registers only the configured row. An allowlist naming a tool that
  // row lacks is refused HERE, by name, for both branches — before the
  // session's registry audit would refuse it only as "not active".
  assertConditionalTools(toolPolicy, capabilities);

  // bob#579 slice 2: provider.notice_channel names a channel the owner wants
  // notices in. Refused by name unless this agent has the discord capability
  // and its allow-list already lists the channel.
  const noticeChannel = providerLimits.noticeChannel;
  if (noticeChannel !== undefined) {
    const discord = capabilities.find((c) => c.name === "discord");
    if (discord === undefined) {
      throw new Error(
        "bob: provider.notice_channel is set but this agent has no discord capability; add the discord capability or remove notice_channel.",
      );
    }
    const channelIds = discord.config.channelIds;
    if (!Array.isArray(channelIds) || !channelIds.includes(noticeChannel)) {
      throw new Error(
        `bob: provider.notice_channel ${noticeChannel} is not listed in the discord block's channelIds.`,
      );
    }
  }

  // bob#214: the session budget (bob.yaml `session:` over role.json `session`),
  // resolved after the tool policy so a config the policy already refuses is
  // reported by that refusal first.
  const budget = resolveSessionBudget(yamlText);
  // bob#279: the exploration budget (bob.yaml `run.exploration_budget` over
  // role.json `exploration_budget`), or undefined when neither sets one.
  const explorationBudget = resolveExplorationBudget(yamlText);
  // bob#425: the declared work root, validated at load.
  const workRoot = readWorkRoot(yamlText, homedir());
  // bob#283: the role's edit-or-blocked opt-in.
  const requireEditOrBlocked = resolveRequireEditOrBlocked(yamlText);
  // bob#365: the role's final-report markers, if it declares any.
  const finalMarkers = resolveFinalMarkers(yamlText);

  // bob#200: a mail turn narrows the resolved policy to the mail allowlist. It is
  // applied HERE, after both branches, so it binds an ADOPTED agent's grant
  // tools exactly as it binds an ordinary agent's role tools: no branch can
  // hand a mail turn a tool outside MAIL_TURN_ALLOWED_TOOLS.
  if (opts.mailTurn) toolPolicy = applyMailTurnPolicy(toolPolicy);

  // The agent block (id/name/role). Read through readBlock, but a malformed
  // `agent:` block must not stop the agent from running: it is only used to
  // render the persistent runtime's standing contract, which falls back to the
  // agent's directory name.
  let agentBlock: Record<string, unknown> | undefined;
  try {
    agentBlock = readBlock(yamlText, "agent");
  } catch {
    agentBlock = undefined;
  }
  const agent = {
    ...(typeof agentBlock?.id === "string" ? { id: agentBlock.id } : {}),
    ...(typeof agentBlock?.name === "string" ? { name: agentBlock.name } : {}),
    ...(typeof agentBlock?.role === "string" ? { role: agentBlock.role } : {}),
  };

  // bob#230: the agent's credential files, collected from bob's own parsed
  // config: the validated capability configs resolved above, and bob.yaml's
  // `identity:`/`flair:` blocks read with the same block reader. A failure is
  // carried as a reason, never as an empty list.
  const credentials = collectCredentialPaths({
    yamlText,
    capabilities,
    piAgentDir: join(agentDir, ".pi-agent"),
    workspaceRoot: join(agentDir, "work"),
  });

  // bob#254 — the Flair coordinates the session bootstrap calls at start, when
  // the agent configures the flair capability. Resolved here (sync) from the
  // SAME validated capability config the session loads; the async call happens
  // in each runtime entry path (runAgent, runLaunch, startPersistent).
  const flairBootstrapTarget = resolveFlairBootstrapTarget(capabilities, opts.name);
  const privateAnswers = readPrivateAnswers(yamlText);

  const config: RunSessionConfig = {
    provider,
    providerRecord: selectedRow,
    model,
    appendSystemPrompt: "",
    cwd: join(agentDir, "work"),
    piAgentDir: join(agentDir, ".pi-agent"),
    extensionSources,
    capabilityBySource,
    capabilityEnv,
    ...(taskBinding !== undefined ? { taskBinding } : {}),
    // bob#230: the residency decision the policy made, and the credential files
    // from the SAME parsed + validated config the capabilities receive.
    resident: toolPolicy.resident,
    allowResidentShell: toolPolicy.allowResidentShell,
    allowResidentWeb: toolPolicy.allowResidentWeb === true,
    ...(canHoldGooglePolicy(opts.name)
      ? { googleSetPoint: { hostRoot: opts.hostRoot ?? defaultHostRoot(), agent: opts.name } }
      : {}),
    ...(credentials.ok
      ? { credentialPaths: credentials.paths }
      : { credentialPathsUnavailable: credentials.reason }),
    // Always both: resolveAgentToolPolicy refuses an agent without an
    // allowlist, so there is no longer a "declared none" case here.
    tools: toolPolicy.tools,
    excludeTools: toolPolicy.excludeTools,
    ...(modelLimits !== undefined ? { modelLimits } : {}),
    yamlModel: { provider, model: yamlModel },
    ...(budget.compactionThreshold !== undefined
      ? { compactionThreshold: budget.compactionThreshold }
      : {}),
    ...(budget.thinking !== undefined ? { thinking: budget.thinking } : {}),
  };
  if (!configHoldsWeb(config)) {
    config.appendSystemPrompt = readSoul(agentDir);
    config.buildIdentity = buildIdentityLine(readBuildInfo());
  }
  return {
    agentDir,
    provider,
    model,
    config,
    cron: parseCron(yamlText),
    agent,
    policy: toolPolicy,
    capabilities,
    ...(privateAnswers !== undefined ? { privateAnswers } : {}),
    toolLoopLimit: readToolLoopLimit(yamlText) ?? DEFAULT_TOOL_LOOP_LIMIT,
    runLimits: readRunLimits(yamlText),
    ...(workRoot !== undefined ? { workRoot } : {}),
    ...(explorationBudget !== undefined ? { explorationBudget } : {}),
    ...(requireEditOrBlocked ? { requireEditOrBlocked: true as const } : {}),
    ...(noticeChannel !== undefined ? { noticeChannel } : {}),
    ...(providerLimits.fallbacks !== undefined ? { fallbacks: providerLimits.fallbacks } : {}),
    ...(finalMarkers !== undefined ? { finalMarkers } : {}),
    ...(flairBootstrapTarget !== undefined ? { flairBootstrapTarget } : {}),
  };
}

// The capability-load and active-tool checks live in session.ts, next to the
// factory that runs them. Re-exported here because they are part of this
// module's public surface (tests and doctor use them).
export {
  type ActiveToolSource,
  assertAllowedToolsActive,
  assertCapabilitiesLoaded,
  type ExtensionErrorSource,
} from "./session.js";

// The ONE session builder. Every path routes through it: `bob run` (ephemeral,
// in-memory SessionManager), the persistent runtime (durable SessionManager),
// `bob launch` with a prompt, the mail consumer, onboarding and alignment (the
// interactive shape goes through session.ts's runInteractiveSession, which
// builds its runtime from the same factory).
//
// It is a thin wrapper over createBobRuntimeFactory (session.ts), which owns
// the isolated settings/resource sources, the effective policy, and the audit —
// so there is exactly one place where a session's tools are decided.
//
// `sessionManagerFactory` lets a caller supply the SessionManager — the
// ephemeral `run` path defaults to in-memory (nothing to persist); the
// persistent runtime passes a durable manager rooted in piAgentDir/sessions
// (the working window; Flair remains the long-term store).
export async function createPiRunSession(
  config: RunSessionConfig,
  sessionManagerFactory?: (cwd: string) => SessionManagerLike,
  registry?: ProviderRegistry,
  // bob#356 V2a: one runtime's shared provider-key custody (see
  // BobFactoryInput.custodyKeys). Omitted: the factory keeps its own.
  custodyKeys?: Map<string, string>,
): Promise<RunSession> {
  assertToolPolicy(config);
  const policy: ToolPolicy = {
    tools: config.tools,
    // resolveToolPolicy already folded the resident exclusions into
    // excludeTools, so the factory's job is simply to hand pi the resolved pair.
    excludeTools: config.excludeTools ?? [],
    // bob#230: the RESOLVED residency decision — bob.yaml `resident: true` OR
    // the persistent runtime — never `persistent` alone, so a one-shot run of a
    // resident agent gets the confined read too.
    resident: config.resident === true || config.persistent === true,
    allowResidentShell: config.allowResidentShell === true,
    allowResidentWeb: config.allowResidentWeb === true,
  };
  const makeSessionManager =
    sessionManagerFactory ?? ((cwd: string) => SessionManager.inMemory(cwd));
  const factory = createBobRuntimeFactory({
    config,
    policy,
    ...(registry !== undefined ? { registry } : {}),
    ...(custodyKeys !== undefined ? { custodyKeys } : {}),
    ...(config.googleSetPoint !== undefined
      ? { privateSetPoints: { google: config.googleSetPoint } }
      : {}),
  });
  const { session } = await factory({
    cwd: config.cwd,
    agentDir: config.piAgentDir,
    sessionManager: makeSessionManager(config.cwd),
  });
  return session as unknown as RunSession;
}

// A session config MUST carry the resolved policy — the type says so, and this
// says so at runtime for a caller that got here through `any`. pi's defaults
// (read, bash, edit, write) are not a policy, they are the absence of one, and
// that absence is the defect this area recovers from.
function assertToolPolicy(config: RunSessionConfig): void {
  if (!Array.isArray(config.tools)) {
    throw new Error(
      "bob: refusing to create a session without a resolved tool policy — RunSessionConfig.tools is required (it is pi's strict allowlist; an empty array means no tools). Resolve it with resolveAgentToolPolicy/readAgentToolPolicy.",
    );
  }
}

// Minimal structural alias for pi's SessionManager (in-memory or durable). The
// persistent runtime passes a durable one; we only need it to satisfy
// createAgentSession's `sessionManager` slot, so a structural alias avoids
// importing pi's full type here.
export type SessionManagerLike = ReturnType<typeof SessionManager.inMemory>;

// Pull the text of the last assistant message from session state, as a
// fallback for transports that don't emit text_delta events. Defensive about
// the message shape (we only typed `messages` as unknown[] on RunSession).
function lastAssistantText(session: RunSession): string | undefined {
  const messages = session.messages;
  if (!messages || messages.length === 0) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: string; content?: unknown } | undefined;
    if (!msg || msg.role !== "assistant") continue;
    return assistantContentToText(msg.content);
  }
  return undefined;
}

function assistantContentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        const b = block as { type?: string; text?: string };
        return b && b.type === "text" && typeof b.text === "string" ? b.text : "";
      })
      .join("");
  }
  return "";
}

function readBobYaml(agentDir: string, name: string): string {
  const yamlPath = join(agentDir, "bob.yaml");
  if (!existsSync(yamlPath)) {
    throw new Error(
      `bob run ${name}: config not found at ${yamlPath} (run 'bob onboard ${name}' first)`,
    );
  }
  const text = readFileSync(yamlPath, "utf8");
  const lines = text.split(/\r?\n/);
  const content = lines.filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
  const indent = content.reduce(
    (min, line) => Math.min(min, line.length - line.trimStart().length),
    Infinity,
  );
  if (!Number.isFinite(indent) || indent === 0) return text;
  return lines
    .map((line) => (line.startsWith(" ".repeat(indent)) ? line.slice(indent) : line))
    .join("\n");
}

// Resolve provider + model from bob.yaml text. We parse only the `provider:`
// block (name + model) — the exact shape init.ts emits. The bob provider is
// mapped to pi's provider id through the provider registry, the SAME table
// init.ts's scaffold reads.
// The provider/runtime-key refusal the session resolver applies, factored out so
// callers that write BEFORE a session exists (hire scaffolds and runs the
// interview) can run it up front and leave nothing behind on a missing key.
// `provider` is pi's provider id (already mapped by mapBobProviderToPi); `label`
// names the caller for the message (e.g. "bob run <name>").
export function assertProviderRunnable(
  provider: string,
  label: string,
  registry?: ProviderRegistry,
): void {
  // Resolve the SELECTED row (by its runtime identity, then by name), never the
  // runtime string alone: a keyed row's runtime need not be its id, so a name
  // lookup would miss it.
  const reg = registry ?? DEFAULT_PROVIDER_REGISTRY;
  const row =
    reg.records().find((candidate) => candidate.runtime === provider) ?? reg.find(provider);
  if (row === undefined || row.auth.kind !== "env") return;
  const variable = row.auth.variable;
  if ((process.env[variable] ?? "").trim()) return;
  if (providerKeyWasConsumed(variable)) {
    throw new Error(`${label}: ${providerKeyConsumedMessage(variable, row.id)}`);
  }
  throw new Error(
    row.id === "openrouter"
      ? `${label}: OPENROUTER_API_KEY is not set. Remedy: export OPENROUTER_API_KEY=<key> before running — bob never writes the key to bob.yaml or the pi config.`
      : `${label}: ${variable} is not set for provider row "${row.id}". Remedy: export ${variable}=<key> before running — bob never writes the key to bob.yaml or the pi config.`,
  );
}

function resolveProviderAndModel(
  yamlText: string,
  name: string,
  registry?: ProviderRegistry,
): { provider: string; providerRecord?: ProviderRecord; model: string } {
  const bobProvider = readProviderField(yamlText, "name");
  const model = declaredProviderModel(yamlText);
  if (!bobProvider || model === undefined) {
    throw new Error(`bob run ${name}: bob.yaml is missing provider.name and/or provider.model`);
  }
  const provider = mapBobProviderToPi(bobProvider, registry);
  // The openrouter key is read from the environment AT RUN TIME and never written
  // to bob.yaml or the pi config — so a missing key is a REFUSAL here, before any
  // request is made (bob#183). The check is shared with `bob hire`'s pre-write
  // validation so both refuse identically.
  assertProviderRunnable(provider, `bob run ${name}`, registry);
  return { provider, providerRecord: providerRecord(bobProvider, registry), model };
}

// provider.model as the session resolver reads it: the scalar text under
// `provider:`, surrounding quotes stripped; an empty value is not a model.
// Exported so `bob doctor` decides whether a model is declared the same way a
// session does (bob#225): `model: 123` is the model "123" to both.
export function declaredProviderModel(yamlText: string): string | undefined {
  const model = readProviderField(yamlText, "model");
  return model ? model : undefined;
}

// provider.name as the session resolver reads it: the scalar under `provider:`,
// surrounding quotes stripped; an empty value is not a name. Exported so
// `bob doctor` picks the provider it checks through the same reader a session
// uses (bob#316).
export function declaredProviderName(yamlText: string): string | undefined {
  const name = readProviderField(yamlText, "name");
  return name ? name : undefined;
}

// Map a bob provider name to pi's provider id, reading the provider registry:
// `exe-dev-gateway` is bob's term for "anthropic API shape via the exe.dev
// gateway", so its row's runtime identity is pi's `anthropic` (the gateway
// baseUrl override lives in .pi-agent/models.json). An undeclared name is its
// own runtime identity. Exported so onboarding/alignment map a caller's
// provider override through the same table.
export function mapBobProviderToPi(bobProvider: string, registry?: ProviderRegistry): string {
  return resolveRuntimeProviderName(bobProvider, registry);
}

/** The `provider/model` rows a recorder's trail accepts: this agent's own
 *  provider first, then each fallback, each mapped to the runtime id it runs as. */
export function providerRowNames(
  resolved: { provider: string; model: string; fallbacks?: readonly ProviderFallbackEntry[] },
  registry?: ProviderRegistry,
): string[] {
  return [
    `${resolved.provider}/${resolved.model}`,
    ...(resolved.fallbacks ?? []).map(
      (entry) => `${resolveRuntimeProviderName(entry.name, registry)}/${entry.model}`,
    ),
  ];
}

// Read soul.md (the appended persona). Returns "" when absent so the session
// falls back to pi's default system prompt.
function readSoul(agentDir: string): string {
  const soulPath = join(agentDir, "soul.md");
  if (!existsSync(soulPath)) return "";
  return readFileSync(soulPath, "utf8");
}
