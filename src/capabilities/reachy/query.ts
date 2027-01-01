// reachy/query.ts — "why do you know this" (spec §3.4). For a memory jarvis wrote,
// return the PERSISTED OrgEvent that created it — the `written` OUTCOME event, never
// the attempt — durable across a restart, read by the memory's correlation id.
// A library function with a test; S3 adds no tool.

import type { OrgEventStore } from "./capability.js";
import type { OrgEvent } from "./policy.js";

export interface ExplainDeps {
  /** Exact read of a memory by id (the orgEventId lives in its metadata). */
  getMemory: (id: string) => Promise<{ metadata?: unknown } | null>;
  /** The same durable store the audit was written to (a binary exact-id read). */
  store: OrgEventStore;
}

export interface MemoryExplanation {
  memoryId: string;
  orgEvent: OrgEvent;
  authorId: string;
  createdAtMs: number;
  speakerId?: string;
}

/** The metadata object that Flair stores as JSON text. Anything else (no metadata, an
 *  object rather than text, text that is not JSON, a JSON number, `null` or a list)
 *  is not metadata: undefined. */
function metadataObject(metadata: unknown): Record<string, unknown> | undefined {
  if (typeof metadata !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}

/** The persisted OrgEvent that created `memoryId`, or null. */
export async function explainMemory(
  memoryId: string,
  deps: ExplainDeps,
): Promise<MemoryExplanation | null> {
  const mem = await deps.getMemory(memoryId);
  const metadata = metadataObject(mem?.metadata);
  const orgEventId = metadata?.orgEventId;
  if (typeof orgEventId !== "string") return null;
  const event = await deps.store.getById(orgEventId);
  if (!event) return null;
  // The event the memory names must be the OUTCOME that TARGETS this memory
  // (round 7 item 1): the ATTEMPT, or another memory's `written` event, is NOT
  // an explanation — the read side explains a memory only from a `written`
  // event whose targetIds contain it.
  if (event.kind !== "reachy.memory.written") return null;
  if (!Array.isArray(event.targetIds) || !event.targetIds.includes(memoryId)) return null;
  // The memory's metadata carries the speakerId (the `written` event's targetIds
  // carry the memory id, not the speaker).
  const speakerId = metadata?.speakerId;
  return {
    memoryId,
    orgEvent: event,
    authorId: event.authorId,
    createdAtMs: event.tsMs,
    ...(typeof speakerId === "string" ? { speakerId } : {}),
  };
}
