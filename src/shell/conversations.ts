// bob#234 — one conversation for each admitted Discord channel, thread and direct message: which
// ones the persistent runtime keeps, and which one goes when there are too many.
import type { OwnSession } from "./turn-admission.js";
import type { TurnOrigin } from "./turn-origin.js";

export const MAX_CONVERSATIONS = 16;

export interface Conversation {
  readonly key: string;
  /** By the provider's place in the list, 0 for the primary; each is built on first use. */
  readonly sessions: Map<number, OwnSession>;
}

/** The conversation a turn belongs to. `origin` is the admission's validated copy. A
 *  thread has a channel id of its own; without a server id it is a direct message. */
export function conversationKey(origin: TurnOrigin): string {
  if (origin.kind !== "discord")
    throw new Error(`bob: turn refused: a ${origin.kind} turn has no conversation of its own`);
  const place = origin.guildId === undefined ? "dm" : "server";
  return JSON.stringify(["discord", place, origin.channelId]);
}

async function closeWhenIdle({ session, close }: OwnSession): Promise<void> {
  // A stopped prompt can still run on it. A failed wait still closes.
  await session.waitForIdle?.().catch(() => {});
  close();
}

export function createConversations(limit = MAX_CONVERSATIONS) {
  // The one that is idle longest comes first.
  const kept = new Map<string, Conversation & { busy: number }>();
  // How many turns of each conversation wait in the queue.
  const queued = new Map<string, number>();
  const unfinished = new Set<Promise<unknown>>();
  /** A turn leaves the queue: it is at the head, or it will not run. */
  const unqueue = (key: string): void => {
    const left = (queued.get(key) ?? 1) - 1;
    if (left > 0) queued.set(key, left);
    else queued.delete(key);
  };
  let freed = (): void => {};
  const idle = () => [...kept.values()].filter(({ busy }) => busy === 0);
  const track = (work: Promise<unknown>): void => {
    unfinished.add(work);
    void work.finally(() => unfinished.delete(work));
  };
  return {
    /** A turn that will not run gives back the place it took in the queue. */
    unqueue,
    /** A turn for `key` enters the queue. */
    queue(key: string): void {
      queued.set(key, (queued.get(key) ?? 0) + 1);
    },
    /** A turn that a provider can take waits here until a conversation is free: its own,
     *  room for one more, or one to take. `closed` is the error when none is free and the
     *  admission closes first. */
    async room(key: string, closed: () => Error): Promise<void> {
      if (kept.has(key) || kept.size < limit || idle().length > 0) return;
      await new Promise<void>((resolve) => {
        freed = resolve;
      });
      if (idle().length === 0) throw closed();
    },
    /** That turn is at the head of the queue: its conversation, a new one if none is kept.
     *  At the limit another one goes first: the one idle longest that no queued turn waits
     *  for, else the one idle longest. While none is idle, the turn waits; `closed` is the
     *  error when there is still none as the admission closes. */
    async take(key: string, closed: () => Error): Promise<Conversation> {
      unqueue(key);
      const known = kept.get(key);
      if (known !== undefined) return known;
      if (kept.size >= limit) {
        if (idle().length === 0)
          await new Promise<void>((resolve) => {
            freed = resolve;
          });
        const [oldest] = idle();
        const going = idle().find((conversation) => !queued.has(conversation.key)) ?? oldest;
        if (going === undefined) throw closed();
        kept.delete(going.key);
        await Promise.all([...going.sessions.values()].map(closeWhenIdle));
      }
      const opened = { key, sessions: new Map<number, OwnSession>(), busy: 0 };
      kept.set(key, opened);
      return opened;
    },
    /** A turn ended. Its conversation is idle once `rest` has settled: a stopped prompt
     *  that still runs, and the reply that goes out. */
    ended({ key }: Conversation, rest: Promise<unknown>): void {
      const conversation = kept.get(key);
      if (conversation === undefined) return;
      conversation.busy += 1;
      const idle = (): void => {
        conversation.busy -= 1;
        if (conversation.busy > 0) return;
        // A turn that built no session leaves nothing to keep.
        kept.delete(key);
        if (conversation.sessions.size > 0) kept.set(key, conversation);
        freed();
      };
      track(rest.then(idle, idle));
    },
    /** The primary answers again: no conversation keeps its session on another provider. */
    closeFallbacks(): void {
      for (const { sessions } of kept.values())
        for (const [index, own] of sessions) {
          if (index === 0) continue;
          sessions.delete(index);
          track(closeWhenIdle(own));
        }
    },
    /** Nothing new starts: a turn that waits for room gets an error. */
    stop(): void {
      freed();
    },
    /** What is still at work ends, then every conversation closes. */
    async close(): Promise<void> {
      await Promise.all(unfinished);
      for (const { sessions } of kept.values())
        await Promise.all([...sessions.values()].map(closeWhenIdle));
      kept.clear();
    },
  };
}
