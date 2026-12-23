// bob#579 slice 2 — one provider episode per running agent: the small file
// that survives a restart, the two notices the owner named a channel for, and
// the one log line when the provider answers again.
//
// The episode only counts the three classes that decide: `limit`, `payment`
// and `down`. Every other outcome (`other`, `not-included`, an overflow, an
// abort, the tool-loop stop, an exhausted empty or reasoning-only response)
// changes nothing, in either row of the table.
//
// Nothing here changes a turn's own result: the admission calls these methods
// inside a try/catch. The file is one small synchronous write; a notice is
// never awaited.

import { readFileSync, unlinkSync } from "node:fs";
import { writeFileReplacing } from "./init.js";
import { formatResetAt, type ProviderRefusedError } from "./provider-refusal.js";

export type ProviderEpisodeClass = "limit" | "payment" | "down";

const EPISODE_CLASSES: ReadonlySet<string> = new Set(["limit", "payment", "down"]);

/** The file's exact shape. Times are ISO strings. Nothing else is stored. */
export interface ProviderEpisodeRecord {
  readonly version: 1;
  readonly provider: string;
  readonly model: string;
  readonly class: ProviderEpisodeClass;
  readonly since: string;
  readonly resetsAt?: string;
}

export type ProviderEpisodeReading =
  | { readonly valid: true; readonly episode: ProviderEpisodeRecord }
  | { readonly valid: false };

const FILE_KEYS: ReadonlySet<string> = new Set([
  "version",
  "provider",
  "model",
  "class",
  "since",
  "resetsAt",
]);

// Letters, digits and `._:/@-`, 1 to 200 characters.
const NAME_PATTERN = /^[A-Za-z0-9._:/@-]{1,200}$/;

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
  if (raw.version !== 1) return { valid: false };
  if (typeof raw.class !== "string" || !EPISODE_CLASSES.has(raw.class)) return { valid: false };
  if (typeof raw.provider !== "string" || !NAME_PATTERN.test(raw.provider)) return { valid: false };
  if (typeof raw.model !== "string" || !NAME_PATTERN.test(raw.model)) return { valid: false };
  const since = isoTime(raw.since);
  if (since === undefined) return { valid: false };
  if (raw.resetsAt !== undefined) {
    const resetsAt = isoTime(raw.resetsAt);
    if (resetsAt === undefined) return { valid: false };
    return {
      valid: true,
      episode: {
        version: 1,
        provider: raw.provider,
        model: raw.model,
        class: raw.class as ProviderEpisodeClass,
        since,
        resetsAt,
      },
    };
  }
  return {
    valid: true,
    episode: {
      version: 1,
      provider: raw.provider,
      model: raw.model,
      class: raw.class as ProviderEpisodeClass,
      since,
    },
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

interface Episode {
  provider: string;
  model: string;
  class: ProviderEpisodeClass;
  since: Date;
  resetsAt?: Date;
}

export interface ProviderEpisodeOptions {
  path: string;
  provider: string;
  model: string;
  log: (message: string) => void;
  /** Test seam; defaults to the real clock. */
  now?: () => Date;
}

export interface ProviderEpisode {
  turnRefused(err: ProviderRefusedError): void;
  turnAnswered(): void;
  setNoticeSender(sender: ProviderNoticeSender): void;
}

function sameInstant(a: Date | undefined, b: Date | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.getTime() === b.getTime();
}

function startNotice(episode: Episode): string {
  if (episode.class === "limit") {
    return episode.resetsAt
      ? `My model provider's usage limit is reached. It resets on ${formatResetAt(episode.resetsAt)}. Until then I can't answer in channels, and scheduled jobs fail.`
      : "My model provider's usage limit is reached. Until it is lifted I can't answer in channels, and scheduled jobs fail.";
  }
  if (episode.class === "payment") {
    return "My model provider refuses my requests for payment. Until that is settled I can't answer in channels, and scheduled jobs fail.";
  }
  return "My model provider is not answering. Until it does I can't answer in channels, and scheduled jobs fail.";
}

function endNotice(episode: Episode): string {
  return `My model provider answers again. The first failed turn was on ${formatResetAt(episode.since)}. Scheduled jobs that failed are not repeated.`;
}

/**
 * One agent's provider episode. A valid file for this provider/model continues
 * the episode at start without a second START notice; a file for another pair,
 * or an unreadable one, is removed with one log line.
 */
export function createProviderEpisode(opts: ProviderEpisodeOptions): ProviderEpisode {
  const { path, provider, model, log } = opts;
  const now = opts.now ?? (() => new Date());
  let episode: Episode | undefined;
  let sender: ProviderNoticeSender | undefined;

  const removeFile = (): void => {
    try {
      unlinkSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      log(`[bob] could not remove the provider refusal file: ${describe(err)}`);
    }
  };

  const writeFile = (value: Episode): void => {
    const record: ProviderEpisodeRecord = {
      version: 1,
      provider: value.provider,
      model: value.model,
      class: value.class,
      since: value.since.toISOString(),
      ...(value.resetsAt ? { resetsAt: value.resetsAt.toISOString() } : {}),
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

  // At start: continue this provider/model's episode, or clear what cannot be one.
  let text: string | undefined;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      log("[bob] the provider refusal file is unreadable; removing it");
      removeFile();
    }
  }
  if (text !== undefined) {
    const reading = readProviderEpisode(text);
    if (!reading.valid) {
      log("[bob] the provider refusal file is unreadable; removing it");
      removeFile();
    } else if (reading.episode.provider !== provider || reading.episode.model !== model) {
      log("[bob] the provider refusal file names another provider/model; removing it");
      removeFile();
    } else {
      episode = {
        provider: reading.episode.provider,
        model: reading.episode.model,
        class: reading.episode.class,
        since: new Date(reading.episode.since),
        ...(reading.episode.resetsAt ? { resetsAt: new Date(reading.episode.resetsAt) } : {}),
      };
    }
  }

  return {
    turnRefused(err: ProviderRefusedError): void {
      const cls = err.class;
      if (cls !== "limit" && cls !== "payment" && cls !== "down") return;
      const resetsAt = err.resetsAt;
      if (episode === undefined) {
        episode = {
          provider,
          model,
          class: cls,
          since: now(),
          ...(resetsAt ? { resetsAt } : {}),
        };
        writeFile(episode);
        notice(startNotice(episode));
        return;
      }
      if (episode.class === cls && sameInstant(episode.resetsAt, resetsAt)) return;
      // The reset time belongs to the refusal, so an earlier one does not stay.
      const { since } = episode;
      episode = { provider, model, class: cls, since, ...(resetsAt ? { resetsAt } : {}) };
      writeFile(episode);
    },
    turnAnswered(): void {
      const ended = episode;
      if (ended === undefined) return;
      episode = undefined;
      removeFile();
      log(
        `[bob] provider answers again: ${ended.provider}/${ended.model}, refused since ${ended.since.toISOString()}`,
      );
      notice(endNotice(ended));
    },
    setNoticeSender(send: ProviderNoticeSender): void {
      sender = send;
    },
  };
}
