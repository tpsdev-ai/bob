// bob#478 stage 2: a BrokerReceiptStore over a Flair client. Each receipt is
// sent as a signed PUT to Flair's Memory endpoint, requesting a private,
// persistent record under the client's authenticated identity; a non-2xx reply
// is a failure (the client rejects, so the store's write rejects). What is
// tested is the body sent and that failure; whether a real Flair accepts the
// body is not tested here (bob#497). An intent and its result share a
// receiptId, so the record id is derived from the kind AND the receiptId. A broker receipt queued in the journal may be
// delivered more than once (core.ts). One store instance does not resend a
// (kind, receiptId) whose earlier write completed; overlapping writes of the
// same pair, or a new instance (after a restart), send another PUT, which
// reaches the same record id. Setup's receipts are not queued.

import type { BrokerReceiptStore } from "./core.js";

/** The Flair client surface the store uses (bob's FlairHttpClient.write). */
export interface ReceiptRecordClient {
  write(
    content: string,
    opts: {
      readonly id: string;
      readonly durability: "persistent";
      readonly visibility: "private";
      /** bob's own deadline for this write: the client rejects once it passes. */
      readonly timeoutMs: number;
      /** Flair's Memory.metadata is a String JSON blob: always serialized. */
      readonly metadata: string;
    },
  ): Promise<unknown>;
}

/** The Flair record id a receipt's PUT requests: one per (kind, receiptId). */
export const receiptRecordId = (kind: string, receiptId: string): string =>
  `google-receipt-${kind}-${receiptId}`;

/**
 * How long one receipt write may take. A Flair that does not answer fails the
 * write at this bound, so setup refuses and rolls back instead of waiting on
 * the runtime's own fetch timeouts while it holds the lifecycle lock.
 */
export const RECEIPT_WRITE_TIMEOUT_MS = 10_000;

export function flairReceiptStore(
  client: ReceiptRecordClient,
  identity: string,
  timeoutMs: number = RECEIPT_WRITE_TIMEOUT_MS,
): BrokerReceiptStore {
  const written = new Set<string>();
  return {
    identity,
    async write(receipt) {
      const id = receiptRecordId(receipt.kind, receipt.receiptId);
      if (written.has(id)) return;
      await client.write(JSON.stringify(receipt), {
        id,
        durability: "persistent",
        visibility: "private",
        metadata: JSON.stringify({ kind: "google-broker-receipt", receiptKind: receipt.kind }),
        timeoutMs,
      });
      written.add(id);
    },
  };
}
