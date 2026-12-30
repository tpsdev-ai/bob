// bob#478 stage 3: what one private turn's Google reads need on this host: tokens from
// where the grant keeps them (the login keychain, or the grant's own file), and the
// receipts, which are lines of the audit trail.

import type { TrailRecorder } from "../trail/record.js";
import { fileTokens, googleBrokerServices, googleSaysNo } from "./credentials.js";
import { openLoginKeychain } from "./keychain.js";
import type { GooglePolicy } from "./policy.js";
import type { PrivateReadsOptions } from "./private-reads.js";
import { trailReceiptStore } from "./receipts.js";
import { type GoogleEgress, globalGoogleFetch } from "./transport.js";

export type PrivateReadServices = Pick<PrivateReadsOptions, "services" | "receipts">;

export async function openPrivateReadServices(input: {
  readonly hostRoot: string;
  readonly granted: GooglePolicy;
  readonly trail: TrailRecorder;
  readonly accessEnded?: () => void;
}): Promise<PrivateReadServices> {
  const { hostRoot, granted } = input;
  const keychain =
    fileTokens(hostRoot, granted.agent) ?? (await openLoginKeychain(process.platform));
  const egress = { fetch: globalGoogleFetch };
  return {
    services: googleBrokerServices({
      hostRoot,
      granted,
      keychain,
      egress,
      ...(input.accessEnded === undefined ? {} : { accessEnded: input.accessEnded }),
    }),
    receipts: trailReceiptStore(input.trail),
  };
}

/**
 * Whether a sign-in at Google is what the grant needs: only a grant that keeps its token in its
 * own file is asked (never the keychain), and only Google's own no counts.
 */
export async function needsSignIn(
  hostRoot: string,
  granted: GooglePolicy,
  egress: GoogleEgress = { fetch: globalGoogleFetch },
): Promise<boolean> {
  const keychain = fileTokens(hostRoot, granted.agent);
  if (keychain === undefined) return false;
  return googleSaysNo({ hostRoot, granted, keychain, egress });
}
