// bob#579 slice 1 — what a provider's refusal means, decided from typed
// evidence only.
//
// The evidence is collected at the provider's HTTP boundary (provider-evidence.ts)
// and lands on the assistant message as a typed mark. Message text never decides
// the class. pi's own context-overflow check reads the text, and an overflow
// keeps the behaviour it had. The classifier is pure and total; the caller
// decides what to do with a result.
//
// An overflow is not a refusal of the provider: it is checked first and yields
// no classification, so the turn keeps the behaviour it has today.

export type ProviderRefusalClass = "limit" | "payment" | "not-included" | "down" | "other";

/** The property carrying the mark on a failed assistant message. Enumerable, so
 *  pi's in-place message replacement copies it. */
export const PROVIDER_REFUSAL_MARK = "bobProviderRefusal" as const;

/** The typed mark a provider request leaves on its terminal error message. */
export interface ProviderRefusalMark {
  readonly class: ProviderRefusalClass;
  readonly provider: string;
  readonly model: string;
  readonly status?: number;
  readonly code?: string;
  /** True when the body carried a code the table does not list (never the code). */
  readonly unlistedCode?: boolean;
  /** Epoch milliseconds. */
  readonly resetsAt?: number;
  readonly overflow?: boolean;
}

/** Set the mark on an assistant message; a no-op on anything not object-shaped. */
export function markProviderRefusal(message: unknown, mark: ProviderRefusalMark): void {
  if (typeof message !== "object" || message === null) return;
  (message as Record<string, unknown>)[PROVIDER_REFUSAL_MARK] = mark;
}

/** The mark on `message`, when present and well-shaped. */
export function providerRefusalOf(message: unknown): ProviderRefusalMark | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const value = (message as Record<string, unknown>)[PROVIDER_REFUSAL_MARK];
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.class !== "string") return undefined;
  if (typeof record.provider !== "string") return undefined;
  if (typeof record.model !== "string") return undefined;
  return {
    class: record.class as ProviderRefusalClass,
    provider: record.provider,
    model: record.model,
    ...(typeof record.status === "number" ? { status: record.status } : {}),
    ...(typeof record.code === "string" ? { code: record.code } : {}),
    ...(record.unlistedCode === true ? { unlistedCode: true } : {}),
    ...(typeof record.resetsAt === "number" ? { resetsAt: record.resetsAt } : {}),
    ...(record.overflow === true ? { overflow: true } : {}),
  };
}

/**
 * A turn that ended in a provider refusal. The message is built from the typed
 * fields only and never holds provider text.
 */
export class ProviderRefusedError extends Error {
  readonly class: ProviderRefusalClass;
  readonly provider: string;
  readonly model: string;
  readonly status?: number;
  readonly code?: string;
  readonly unlistedCode?: boolean;
  readonly resetsAt?: Date;
  // bob#579 slice 4: the tools that started in this turn before the refusal.
  // Present only when a switch was refused because work had already run.
  toolsStarted?: string[];

  constructor(refusal: ProviderRefusalMark) {
    super(`the provider ${refusal.provider} refused ${refusal.model}: ${refusal.class}`);
    this.name = "ProviderRefusedError";
    this.class = refusal.class;
    this.provider = refusal.provider;
    this.model = refusal.model;
    if (refusal.status !== undefined) this.status = refusal.status;
    if (refusal.code !== undefined) this.code = refusal.code;
    if (refusal.unlistedCode === true) this.unlistedCode = true;
    if (refusal.resetsAt !== undefined) this.resetsAt = new Date(refusal.resetsAt);
  }
}

/** The `(status)`, `(listed code)` or `(unlisted code)` detail, when known. */
function refusalDetail(refusal: {
  status?: number;
  code?: string;
  unlistedCode?: boolean;
}): string {
  if (refusal.status !== undefined) return ` (${refusal.status})`;
  if (refusal.code !== undefined) return ` (${refusal.code})`;
  if (refusal.unlistedCode === true) return " (unlisted code)";
  return "";
}

/** `[bob] turn failed: <provider>/<model> <class> (<status or listed code>), resets <ISO>`. */
export function providerRefusalLogLine(refusal: ProviderRefusedError): string {
  const resets = refusal.resetsAt ? `, resets ${refusal.resetsAt.toISOString()}` : "";
  return `[bob] turn failed: ${refusal.provider}/${refusal.model} ${refusal.class}${refusalDetail(refusal)}${resets}`;
}

/** The reset time in the host's time zone with its short zone name. */
export function formatResetAt(at: Date): string {
  const format = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  // Joined here: the text between the parts differs from one runtime to the next.
  const parts = format.formatToParts(at).map((part) => [part.type, part.value]);
  const p = Object.fromEntries(parts) as Record<string, string>;
  return `${p.weekday} ${p.month} ${p.day}, ${p.hour}:${p.minute} ${p.dayPeriod} ${p.timeZoneName}`;
}

/** The one fixed reply line for a refused turn. */
export function providerRefusalReply(refusal: ProviderRefusedError): string {
  const tools =
    refusal.toolsStarted !== undefined && refusal.toolsStarted.length > 0
      ? ` Before that I had already started: ${refusal.toolsStarted.join(", ")}. I did not start over.`
      : "";
  return `${refusalReplyLine(refusal)}${tools}`;
}

function refusalReplyLine(refusal: ProviderRefusedError): string {
  switch (refusal.class) {
    case "limit": {
      const base = "I can't answer right now: my model provider's usage limit is reached.";
      return refusal.resetsAt ? `${base} It resets on ${formatResetAt(refusal.resetsAt)}.` : base;
    }
    case "payment":
      return "I can't answer right now: my model provider refused the request for payment.";
    case "not-included":
      return "I can't answer right now: my provider's plan does not include my model.";
    case "down":
      return "I can't answer right now: my model provider is not answering.";
    default:
      return "I can't answer right now: the request to my model provider failed.";
  }
}

/** The typed evidence one provider request left behind. Every field is optional. */
export interface ProviderRefusalEvidence {
  /** HTTP status of the last attempt, when the transport reported one. */
  readonly status?: number;
  /** The provider's error `code`, when the body or stream carried one. */
  readonly code?: string;
  /** The provider's error `type`, when the body or stream carried one. */
  readonly type?: string;
  /** The provider's `resets_at`, in Unix seconds, exactly as received. */
  readonly resetsAt?: number | string;
  /** The request failed with no response at all. */
  readonly noResponse?: boolean;
  /** One of bob's own request timeouts fired. */
  readonly bobTimeout?: boolean;
  /** pi classified the terminal message as a context overflow. */
  readonly overflow?: boolean;
}

export interface ProviderRefusal {
  readonly class: ProviderRefusalClass;
  /** Set only for a finite Unix-seconds time in the future, at most 40 days ahead. */
  readonly resetsAt?: Date;
}

export const LIMIT_CODES = new Set(["usage_limit_reached", "rate_limit_exceeded"]);
export const PAYMENT_CODES = new Set(["insufficient_quota"]);
export const NOT_INCLUDED_CODES = new Set(["usage_not_included"]);
export const DOWN_STATUSES = new Set([408, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 529]);

/** Anything further ahead than this cannot be a real reset time. */
export const MAX_RESET_AHEAD_MS = 40 * 24 * 60 * 60 * 1000;

/** The codes the table lists: a code outside it is never echoed back. */
export function isListedCode(code: string): boolean {
  return LIMIT_CODES.has(code) || PAYMENT_CODES.has(code) || NOT_INCLUDED_CODES.has(code);
}

function classifiedCode(code: string | undefined): ProviderRefusalClass | undefined {
  if (code === undefined) return undefined;
  if (PAYMENT_CODES.has(code)) return "payment";
  if (NOT_INCLUDED_CODES.has(code)) return "not-included";
  if (LIMIT_CODES.has(code)) return "limit";
  return undefined;
}

function resetTime(raw: number | string | undefined, nowMs: number): Date | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const at = new Date(raw * 1000);
    const ahead = at.getTime() - nowMs;
    if (ahead > 0 && ahead <= MAX_RESET_AHEAD_MS) return at;
  }
  return undefined;
}

/**
 * Classify one request's evidence. Returns undefined when the evidence is not a
 * refusal of the provider: a context overflow, or none at all (an aborted
 * request leaves none).
 */
export function classifyProviderRefusal(
  evidence: ProviderRefusalEvidence,
  nowMs: number = Date.now(),
): ProviderRefusal | undefined {
  if (evidence.overflow === true) return undefined;
  if (
    evidence.status === undefined &&
    evidence.code === undefined &&
    evidence.type === undefined &&
    evidence.noResponse !== true &&
    evidence.bobTimeout !== true
  ) {
    return undefined;
  }
  const resetsAt = resetTime(evidence.resetsAt, nowMs);
  const byCode = classifiedCode(evidence.code) ?? classifiedCode(evidence.type);
  if (byCode !== undefined) return { class: byCode, ...(resetsAt ? { resetsAt } : {}) };
  if (evidence.status === 402) return { class: "payment", ...(resetsAt ? { resetsAt } : {}) };
  if (evidence.status === 429) return { class: "limit", ...(resetsAt ? { resetsAt } : {}) };
  if (evidence.noResponse === true || evidence.bobTimeout === true) {
    return { class: "down", ...(resetsAt ? { resetsAt } : {}) };
  }
  if (evidence.status !== undefined && DOWN_STATUSES.has(evidence.status)) {
    return { class: "down", ...(resetsAt ? { resetsAt } : {}) };
  }
  return { class: "other", ...(resetsAt ? { resetsAt } : {}) };
}
