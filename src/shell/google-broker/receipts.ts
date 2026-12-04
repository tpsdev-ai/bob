// bob#478 stage 2: a BrokerReceiptStore over a Flair client. Each receipt is a
// private, persistent record under the client's authenticated identity. An
// intent and its result share a receiptId, so the record id is derived from
// the kind AND the receiptId. A broker receipt queued in the journal may be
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
      readonly metadata: Record<string, unknown>;
    },
  ): Promise<unknown>;
}

/** The Flair record id a receipt is written under: one per (kind, receiptId). */
export const receiptRecordId = (kind: string, receiptId: string): string =>
  `google-receipt-${kind}-${receiptId}`;

export function flairReceiptStore(
  client: ReceiptRecordClient,
  identity: string,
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
        metadata: { kind: "google-broker-receipt", receiptKind: receipt.kind },
      });
      written.add(id);
    },
  };
}
