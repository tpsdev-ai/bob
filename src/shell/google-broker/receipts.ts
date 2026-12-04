// bob#478 stage 2: a BrokerReceiptStore over a Flair client. Each receipt is a
// private, persistent record under the client's authenticated identity, with
// a record id derived from its receiptId. Delivery is at least once (core.ts):
// a repeated receiptId is already written, so this store writes it once and a
// repeat reaches the same record id.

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

/** The Flair record id a receipt is written under. */
export const receiptRecordId = (receiptId: string): string => `google-receipt-${receiptId}`;

export function flairReceiptStore(
  client: ReceiptRecordClient,
  identity: string,
): BrokerReceiptStore {
  const written = new Set<string>();
  return {
    identity,
    async write(receipt) {
      if (written.has(receipt.receiptId)) return;
      await client.write(JSON.stringify(receipt), {
        id: receiptRecordId(receipt.receiptId),
        durability: "persistent",
        visibility: "private",
        metadata: { kind: "google-broker-receipt", receiptKind: receipt.kind },
      });
      written.add(receipt.receiptId);
    },
  };
}
