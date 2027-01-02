// bob#579 slice 4 (the state half) — one provider episode per running agent:
// which provider takes the next turn, when a refused one is tried again, and
// what the owner is told. The switch itself (running the refused prompt on
// another session) is the other half.
//
// A refusal counts when its class is `limit`, `payment` or `down`; an answer ends
// it. Any other outcome changes nothing, except that of a probe: its provider gets
// a new next try, unless the turn was aborted or its loop stopped.
//
// The admission reports each outcome inside a try/catch, so a failed report cannot
// change a turn's result. The file is one small synchronous write; a notice is
// never awaited.

import { unlinkSync } from "node:fs";
import { writeFileReplacing } from "./init.js";
import { formatResetAt, type ProviderRefusedError } from "./provider-refusal.js";
import { readRegularFile } from "./regular-file.js";

export type ProviderEpisodeClass = "limit" | "payment" | "down";

const EPISODE_CLASSES: ReadonlySet<string> = new Set(["limit", "payment", "down"]);

/** The file's exact shape. Times are ISO strings. Nothing else is stored. */
export interface ProviderEpisodeRefusal {
  readonly provider: string;
  readonly model: string;
  readonly class: ProviderEpisodeClass;
  readonly since: string;
  readonly resetsAt?: string;
  readonly nextTry: string;
  readonly tries: number;
}

export interface ProviderEpisodeRecord {
  readonly version: 2;
  readonly refusals: readonly ProviderEpisodeRefusal[];
  /** When the last notice that no listed provider can take a turn was due, sent or not. */
  readonly everyRefused?: string;
}

export type ProviderEpisodeReading =
  | { readonly valid: true; readonly record: ProviderEpisodeRecord }
  | { readonly valid: false };

const FILE_KEYS: ReadonlySet<string> = new Set(["version", "refusals", "everyRefused"]);

const REFUSAL_KEYS: ReadonlySet<string> = new Set([
  "provider",
  "model",
  "class",
  "since",
  "resetsAt",
  "nextTry",
  "tries",
]);

const MAX_REFUSALS = 5;

// Printable ASCII without a space, 1 to 200 characters. One name outside it
// makes the record of every provider unreadable after a restart.
const NAME_PATTERN = /^[!-~]{1,200}$/;

// Only what Date's toISOString writes: Date.parse also takes free text in parentheses.
function isoTime(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const at = new Date(value);
  return Number.isFinite(at.getTime()) && at.toISOString() === value ? value : undefined;
}

/**
 * Read one episode file's text. Anything that is not exactly the accepted
 * shape is unreadable; the content is never returned or printed. Pure.
 */
export function readProviderEpisode(text: string): ProviderEpisodeReading {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { valid: false };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false };
  }
  const raw = parsed as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!FILE_KEYS.has(key)) return { valid: false };
  }
  if (raw.version !== 2) return { valid: false };
  const everyRefused = isoTime(raw.everyRefused);
  if (raw.everyRefused !== undefined && everyRefused === undefined) return { valid: false };
  if (!Array.isArray(raw.refusals)) return { valid: false };
  if (raw.refusals.length < 1 || raw.refusals.length > MAX_REFUSALS) return { valid: false };
  const refusals: ProviderEpisodeRefusal[] = [];
  const seen = new Set<string>();
  for (const item of raw.refusals) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return { valid: false };
    const row = item as Record<string, unknown>;
    for (const key of Object.keys(row)) {
      if (!REFUSAL_KEYS.has(key)) return { valid: false };
    }
    if (typeof row.provider !== "string" || !NAME_PATTERN.test(row.provider))
      return { valid: false };
    if (typeof row.model !== "string" || !NAME_PATTERN.test(row.model)) return { valid: false };
    if (seen.has(row.provider)) return { valid: false };
    seen.add(row.provider);
    if (typeof row.class !== "string" || !EPISODE_CLASSES.has(row.class)) return { valid: false };
    const since = isoTime(row.since);
    const nextTry = isoTime(row.nextTry);
    if (since === undefined || nextTry === undefined) return { valid: false };
    if (typeof row.tries !== "number" || !Number.isInteger(row.tries) || row.tries < 1) {
      return { valid: false };
    }
    const resetsAt = isoTime(row.resetsAt);
    if (row.resetsAt !== undefined && resetsAt === undefined) return { valid: false };
    refusals.push({
      provider: row.provider,
      model: row.model,
      class: row.class as ProviderEpisodeClass,
      since,
      nextTry,
      tries: row.tries,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return {
    valid: true,
    record: { version: 2, refusals, ...(everyRefused ? { everyRefused } : {}) },
  };
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One attempt at a notice; a failure is one log line, never the text sent. */
export type ProviderNoticeSender = (text: string) => unknown;

/** The Discord hand-over: the channel to post notices in, and one sender slot. */
export interface ProviderNoticeService {
  readonly channelId: string;
  setSender(sender: ProviderNoticeSender): void;
}

/** One listed provider, in the owner's order: the primary first. */
export interface ProviderEntry {
  provider: string;
  model: string;
}

interface Refusal {
  class: ProviderEpisodeClass;
  since: Date;
  resetsAt?: Date;
  nextTry: Date;
  tries: number;
}

export interface ProviderEpisodeOptions {
  path: string;
  providers: readonly ProviderEntry[];
  log: (message: string) => void;
  /** Test seam; defaults to the real clock. */
  now?: () => Date;
}

export interface ProviderEpisode {
  turnRefused(index: number, err: ProviderRefusedError): void;
  turnAnswered(index: number): void;
  // A probe that ended with neither an answer nor a refusal another provider takes,
  // and that nothing stopped.
  probeEnded(index: number): void;
  // `tried`: the providers this turn has asked already; they are passed over.
  choose(tried?: ReadonlySet<number>): { index: number; probe: boolean } | undefined;
  earliestTry(): Date | undefined;
  // bob#579 slice 4: the refusal whose next try comes first, for the error a
  // turn fails with when no listed provider can take it.
  earliestRefusal():
    | (ProviderEntry & Pick<Refusal, "class" | "nextTry" | "resetsAt"> & { index: number })
    | undefined;
  setNoticeSender(sender: ProviderNoticeSender): void;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Which listed provider takes the next turn, from each one's refusal in the
 * owner's order: the first that has none or whose next try is reached, passing
 * over those the turn has `tried`. One listed provider takes every turn, tried or
 * not.
 * `bob doctor` asks the same function.
 */
export function nextProvider(
  refusals: readonly ({ readonly nextTry: Date } | undefined)[],
  at: Date,
  tried?: ReadonlySet<number>,
): { index: number; probe: boolean } | undefined {
  if (refusals.length === 1) return { index: 0, probe: false };
  const index = refusals.findIndex(
    (refusal, index) =>
      tried?.has(index) !== true &&
      (refusal === undefined || refusal.nextTry.getTime() <= at.getTime()),
  );
  return index === -1 ? undefined : { index, probe: refusals[index] !== undefined };
}

// A reset time plus one minute, never more than a day ahead. Without one the
// steps are 1, 15, then 60 minutes for every further refusal, or probe that
// ended without an answer.
function nextTryFor(resetsAt: Date | undefined, tries: number, now: Date): Date {
  if (resetsAt !== undefined) {
    return new Date(Math.min(resetsAt.getTime() + MINUTE, now.getTime() + DAY));
  }
  const minutes = tries <= 1 ? 1 : tries === 2 ? 15 : 60;
  return new Date(now.getTime() + minutes * MINUTE);
}

function classSentence(cls: ProviderEpisodeClass): string {
  if (cls === "limit") return "My model provider's usage limit is reached.";
  if (cls === "payment") return "My model provider refuses my requests for payment.";
  return "My model provider is not answering.";
}

function startNotice(refusal: Refusal): string {
  if (refusal.class === "limit") {
    return refusal.resetsAt
      ? `My model provider's usage limit is reached. It resets on ${formatResetAt(refusal.resetsAt)}. Until then I can't answer in channels, and scheduled jobs fail.`
      : "My model provider's usage limit is reached. Until it is lifted I can't answer in channels, and scheduled jobs fail.";
  }
  if (refusal.class === "payment") {
    return "My model provider refuses my requests for payment. Until that is settled I can't answer in channels, and scheduled jobs fail.";
  }
  return "My model provider is not answering. Until it does I can't answer in channels, and scheduled jobs fail.";
}

function endNotice(refusal: Refusal): string {
  return `My model provider answers again. The first failed turn was on ${formatResetAt(refusal.since)}. Scheduled jobs that failed are not repeated.`;
}

// Whether `next` can take a turn is not known yet; with more fallbacks another may.
function handOverNotice(refusal: Refusal, next: ProviderEntry, only: boolean): string {
  const until = refusal.resetsAt
    ? `It resets on ${formatResetAt(refusal.resetsAt)}. Until then`
    : "Until it answers again";
  const name = `${next.provider}/${next.model}`;
  const answer = only
    ? `${name}, which does not know the conversation so far.`
    : `my other providers, first ${name}. They do not know the conversation so far.`;
  return `${classSentence(refusal.class)} ${until} I answer with ${answer}`;
}

function noneNotice(earliest: Date): string {
  return `None of my model providers answers now. Until one does I can't answer in channels, and scheduled jobs fail. I try again on ${formatResetAt(earliest)}.`;
}

/**
 * The provider episode for one running agent. A valid file continues the
 * recorded refusals at start without a second notice; records for a provider
 * that is no longer listed are dropped with one log line; an unreadable file is
 * removed with one. Until the primary answers, the notice that no provider
 * answers is repeated only after a fallback has answered and refused again, and
 * not within an hour. A restart forgets it when a listed provider has no refusal.
 */
export function createProviderEpisode(opts: ProviderEpisodeOptions): ProviderEpisode {
  const { path, providers, log } = opts;
  const now = opts.now ?? (() => new Date());
  const refusals = new Map<number, Refusal>();
  let everyRefused: Date | undefined;
  let sender: ProviderNoticeSender | undefined;

  const removeFile = (): void => {
    try {
      unlinkSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      log(`[bob] could not remove the provider refusal file: ${describe(err)}`);
    }
  };

  const writeFile = (): void => {
    if (refusals.size === 0) {
      removeFile();
      return;
    }
    const rows: ProviderEpisodeRefusal[] = [];
    for (let index = 0; index < providers.length; index += 1) {
      const refusal = refusals.get(index);
      if (refusal === undefined) continue;
      const { provider, model } = providers[index] as ProviderEntry;
      rows.push({
        provider,
        model,
        class: refusal.class,
        since: refusal.since.toISOString(),
        ...(refusal.resetsAt ? { resetsAt: refusal.resetsAt.toISOString() } : {}),
        nextTry: refusal.nextTry.toISOString(),
        tries: refusal.tries,
      });
    }
    const record: ProviderEpisodeRecord = {
      version: 2,
      refusals: rows,
      ...(everyRefused ? { everyRefused: everyRefused.toISOString() } : {}),
    };
    try {
      writeFileReplacing(path, `${JSON.stringify(record, null, 2)}\n`, 0o600);
    } catch (err) {
      log(`[bob] could not write the provider refusal file: ${describe(err)}`);
    }
  };

  const notice = (text: string): void => {
    const send = sender;
    if (send === undefined) return;
    Promise.resolve()
      .then(() => send(text))
      .catch((err) => log(`[bob] could not send the provider notice: ${describe(err)}`));
  };

  const choose = (tried?: ReadonlySet<number>): { index: number; probe: boolean } | undefined =>
    nextProvider(
      providers.map((_, index) => refusals.get(index)),
      now(),
      tried,
    );

  const earliestTry = (): Date | undefined => earliestRefusal()?.nextTry;

  const earliestRefusal: ProviderEpisode["earliestRefusal"] = () => {
    let earliest: ReturnType<ProviderEpisode["earliestRefusal"]>;
    for (const [index, refusal] of refusals) {
      if (earliest === undefined || refusal.nextTry.getTime() < earliest.nextTry.getTime()) {
        const { provider, model } = providers[index] as ProviderEntry;
        earliest = {
          index,
          nextTry: refusal.nextTry,
          class: refusal.class,
          provider,
          model,
          ...(refusal.resetsAt ? { resetsAt: refusal.resetsAt } : {}),
        };
      }
    }
    return earliest;
  };

  // Whether the owner is to hear now that no provider can take a turn. A refusal
  // younger than the last such notice is of a provider that answered after it.
  const noneLeft = (at: Date): boolean => {
    if (choose() !== undefined) return false;
    const told = everyRefused;
    if (told !== undefined) {
      const answeredSince = [...refusals.values()].some((refusal) => refusal.since > told);
      if (!answeredSince || at.getTime() - told.getTime() < HOUR) return false;
    }
    everyRefused = at;
    return true;
  };

  // At start: continue the recorded refusals; drop a pair this agent no longer
  // lists; clear what cannot be one.
  let text: string | undefined;
  try {
    text = readRegularFile(path, `${path} is not a regular file`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      // No episode yet.
    } else {
      log("[bob] the provider refusal file is unreadable; removing it");
      removeFile();
    }
  }
  if (text !== undefined) {
    const reading = readProviderEpisode(text);
    if (!reading.valid) {
      log("[bob] the provider refusal file is unreadable; removing it");
      removeFile();
    } else {
      let dropped = 0;
      // No next try is more than a day ahead, whatever the file or the clock says.
      const latest = now().getTime() + DAY;
      for (const row of reading.record.refusals) {
        const index = providers.findIndex(
          (entry) => entry.provider === row.provider && entry.model === row.model,
        );
        if (index === -1) {
          dropped += 1;
          continue;
        }
        refusals.set(index, {
          class: row.class,
          since: new Date(row.since),
          nextTry: new Date(Math.min(Date.parse(row.nextTry), latest)),
          tries: row.tries,
          ...(row.resetsAt ? { resetsAt: new Date(row.resetsAt) } : {}),
        });
      }
      // Another list may hold a provider that has not refused: say it again then.
      if (reading.record.everyRefused !== undefined && refusals.size === providers.length) {
        everyRefused = new Date(reading.record.everyRefused);
      }
      if (dropped > 0) {
        log(
          `[bob] the provider refusal file names ${dropped} provider(s) no longer listed; dropping them`,
        );
        writeFile();
      }
    }
  }

  return {
    probeEnded(index: number): void {
      // Only a provider with a refusal is probed.
      const refusal = refusals.get(index) as Refusal;
      const { resetsAt, ...kept } = refusal;
      const at = now();
      const tries = refusal.tries + 1;
      // Its old next try has passed: left there, every later turn would ask it again.
      const nextTry = nextTryFor(undefined, tries, at);
      // A reset more than a day ahead is probed before it comes: it still holds.
      const ahead = resetsAt !== undefined && resetsAt > at;
      refusals.set(index, { ...kept, ...(ahead ? { resetsAt } : {}), nextTry, tries });
      // It can have been the last provider that could take a turn.
      const none = noneLeft(at);
      log(
        `[bob] provider ${providers[index]?.provider}/${providers[index]?.model} did not answer its probe; next try ${nextTry.toISOString()}`,
      );
      writeFile();
      if (none) notice(noneNotice(earliestTry() as Date));
    },
    turnRefused(index: number, err: ProviderRefusedError): void {
      const cls = err.class;
      if (cls !== "limit" && cls !== "payment" && cls !== "down") return;
      const previous = refusals.get(index);
      const at = now();
      const refusal: Refusal = {
        class: cls,
        since: previous?.since ?? at,
        nextTry: nextTryFor(err.resetsAt, (previous?.tries ?? 0) + 1, at),
        tries: (previous?.tries ?? 0) + 1,
        ...(err.resetsAt ? { resetsAt: err.resetsAt } : {}),
      };
      refusals.set(index, refusal);
      const next = choose();
      let announcement: string | undefined;
      if (next === undefined) {
        if (noneLeft(at)) announcement = noneNotice(earliestTry() as Date);
      } else if (index === 0 && previous === undefined) {
        announcement =
          providers.length === 1
            ? startNotice(refusal)
            : handOverNotice(
                refusal,
                providers[next.index] as ProviderEntry,
                providers.length === 2,
              );
      }
      if (index > 0) {
        log(
          `[bob] provider refused: ${providers[index]?.provider}/${providers[index]?.model}, ${cls} until ${refusal.nextTry.toISOString()}`,
        );
      }
      writeFile();
      if (announcement !== undefined) notice(announcement);
    },
    turnAnswered(index: number): void {
      const ended = refusals.get(index);
      if (ended === undefined) return;
      refusals.delete(index);
      if (index === 0) everyRefused = undefined;
      writeFile();
      const { provider, model } = providers[index] as ProviderEntry;
      log(
        `[bob] provider answers again: ${provider}/${model}, refused since ${ended.since.toISOString()}`,
      );
      if (index === 0) notice(endNotice(ended));
    },
    choose,
    earliestTry,
    earliestRefusal,
    setNoticeSender(send: ProviderNoticeSender): void {
      sender = send;
    },
  };
}
