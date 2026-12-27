// bob#234 — what scheduled jobs sent with a successful `discord_reply`, as notes for
// the shared sessions.
import { encodeJsonLineString } from "./json-line.js";
import type { RunSession } from "./run.js";

/** A session gets at most this many posts at once: the latest ones. */
export const MAX_JOB_POSTS = 10;
/** The most characters of one post that a note quotes. */
export const MAX_JOB_POST_CHARS = 2_000;

export interface JobPost {
  job: string;
  at: Date;
  channelId: string;
  text: string;
}

export interface JobPosts {
  add(post: JobPost): void;
  // Offer the session the posts it was not offered yet, without a model call. A post
  // that cannot be added is not offered again; the log line does not say why, because
  // an error can repeat the post.
  tell(session: RunSession): Promise<void>;
}

function noteFor({ job, at, channelId, text }: JobPost): string {
  const quoted = text.length <= MAX_JOB_POST_CHARS ? text : `${text.slice(0, MAX_JOB_POST_CHARS)}…`;
  return `[bob] Posted by your scheduled job ${job} in Discord channel ${channelId} at ${at.toISOString()}. The text as sent, quoted: ${encodeJsonLineString(quoted)}`;
}

export function createJobPosts(log: (message: string) => void): JobPosts {
  // The latest posts, numbered from 1 in the order in which bob recorded them.
  let count = 0;
  let latest: Array<{ number: number; note: string }> = [];
  // The number of the last post each session was offered.
  const offered = new WeakMap<RunSession, number>();
  return {
    add(post): void {
      count += 1;
      latest = [...latest, { number: count, note: noteFor(post) }].slice(-MAX_JOB_POSTS);
    },
    async tell(session): Promise<void> {
      const last = offered.get(session) ?? 0;
      const due = latest.filter(({ number }) => number > last);
      const [first] = due;
      if (first === undefined) return;
      offered.set(session, count);
      const left = first.number - last - 1;
      const notes = due.map(({ note }) => note);
      if (left > 0)
        notes.unshift(`[bob] Earlier posts by scheduled jobs, not quoted here: ${left}.`);
      let failed = session.addNote === undefined;
      for (const note of notes) {
        try {
          await session.addNote?.(note);
        } catch {
          failed = true;
        }
      }
      if (failed)
        log("[bob] could not add every note about a scheduled job's posts to the conversation");
    },
  };
}
