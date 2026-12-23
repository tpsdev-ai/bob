// bob#478 stage 3: what one private turn's Google reads need on this host: tokens from
// the login keychain, and receipts signed with the key of the identity named for them.

import { FlairHttpClient } from "../../capabilities/flair/client.js";
import { googleBrokerServices } from "./credentials.js";
import { openLoginKeychain } from "./keychain.js";
import type { PrivateReadsOptions } from "./private-reads.js";
import { flairReceiptStore } from "./receipts.js";
import { globalGoogleFetch } from "./transport.js";

export type PrivateReadServices = Pick<PrivateReadsOptions, "services" | "receipts">;

export async function openPrivateReadServices(input: {
  readonly hostRoot: string;
  readonly agent: string;
  readonly receiptsIdentity: string;
  readonly flairUrl: string;
}): Promise<PrivateReadServices> {
  const { hostRoot, agent, receiptsIdentity: identity } = input;
  const keychain = await openLoginKeychain(process.platform);
  const egress = { fetch: globalGoogleFetch };
  const keyFile = `~/.flair/keys/${identity}.key`;
  const flair = new FlairHttpClient({ url: input.flairUrl, agentId: identity, keyFile });
  return {
    services: googleBrokerServices({ hostRoot, agent, keychain, egress }),
    receipts: flairReceiptStore(flair, identity),
  };
}
