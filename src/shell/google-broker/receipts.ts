// bob#613: the receipts of the broker are lines of the audit trail, not records in
// Flair. A `read` line is written before the first request of a read. `read.end` says how
// a read ended, `read.no` why bob uses nothing of one. No second identity, no key file.

import type { TRAIL_READ_CODES, TRAIL_READ_OPS, TrailRecorder } from "../trail/record.js";
import type { BrokerReceiptStore } from "./core.js";
import type { RefusalStatus } from "./journal.js";
import type { ProbeOperationName } from "./operations.js";
import type { ReadOperationName } from "./policy.js";
import type { SetupProbeCode } from "./setup.js";

// A code or a read of the broker or of the setup that the trail's lists lack is a type error here.
const LISTED: [
  Exclude<RefusalStatus | SetupProbeCode, (typeof TRAIL_READ_CODES)[number]>,
  Exclude<ReadOperationName | ProbeOperationName, (typeof TRAIL_READ_OPS)[number]>,
] extends [never, never]
  ? true
  : never = true;
void LISTED;

/** The receipts of one question or one setup, as lines of the audit trail. Make it inside the
 *  turn: a read that ends after its turn still names it. */
export function trailReceiptStore(trail: TrailRecorder): BrokerReceiptStore {
  const turn = trail.openTurn;
  /** The number of each read's `read` line, by the id of its receipt. */
  const begun = new Map<string, number>();
  const record = (kind: string, fields: Record<string, unknown>, refs: object): number => {
    const n = trail.record(kind, fields, refs);
    if (n === undefined) throw new Error("bob: the audit trail has no line for this read");
    return n;
  };
  return {
    async write({ kind, receiptId, operation: op, status, counts }) {
      const own = { turn: turn?.n };
      if (kind === "intent") begun.set(receiptId, record("read", { op }, own));
      else if (kind === "refusal") record("read.no", { op, why: status }, own);
      else {
        // Without a step the journal kept it for an earlier question, whose turn is not known here.
        const step = begun.get(receiptId);
        const refs = step === undefined ? { turn: undefined } : { ...own, step };
        record("read.end", { op, res: status, ...counts }, refs);
      }
    },
  };
}
