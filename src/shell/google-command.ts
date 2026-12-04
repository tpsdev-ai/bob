// bob#478: the operator's `bob google` commands. They run outside any model
// session. This module is the only one outside src/shell/google-broker/ that
// imports the broker's credential modules, and src/cli.ts is its only
// importer (test/shell/google-broker-imports-478.test.ts scans for both).

import { FlairHttpClient } from "../capabilities/flair/client.js";
import { stringFlag } from "./argv.js";
import type { BrokerReceiptStore } from "./google-broker/core.js";
import {
  GoogleKeychainError,
  openLoginKeychain,
  type RefreshTokenStore,
} from "./google-broker/keychain.js";
import { googlePolicyPath } from "./google-broker/policy.js";
import { flairReceiptStore } from "./google-broker/receipts.js";
import { revokeGoogleGrant } from "./google-broker/revoke.js";
import { runGoogleSetup, type SetupOptions } from "./google-broker/setup.js";
import { type GoogleEgress, globalGoogleFetch } from "./google-broker/transport.js";
import { defaultHostRoot } from "./host-grant.js";
import { DEFAULT_FLAIR_URL } from "./init.js";

/** What the commands touch, injectable for tests. */
export interface GoogleCommandIo {
  readonly hostRoot: string;
  readonly egress: GoogleEgress;
  /** The keychain holding refresh tokens (production: the login keychain, macOS only). */
  readonly keychain: () => Promise<RefreshTokenStore>;
  /** Setup's receipt store for the grant's issuer (production: Flair, signed with the operator's key). */
  readonly receipts: (
    identity: string,
    flair: { readonly operatorKey: string; readonly flairUrl: string },
  ) => BrokerReceiptStore;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Setup seams (tests): the random source, the consent wait, the clock and the policy writer. */
  readonly setup?: Partial<
    Pick<SetupOptions, "random" | "consentTimeoutMs" | "now" | "writePolicy">
  >;
}

export function productionGoogleIo(): GoogleCommandIo {
  return {
    hostRoot: defaultHostRoot(),
    egress: { fetch: globalGoogleFetch },
    keychain: () => openLoginKeychain(process.platform),
    receipts: (identity, flair) =>
      flairReceiptStore(
        new FlairHttpClient({ url: flair.flairUrl, agentId: identity, keyFile: flair.operatorKey }),
        identity,
      ),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
}

const USAGE =
  "Use 'bob google setup --agent <id> --grant <file> --operator-key <file> [--flair-url <url>]' or 'bob google revoke --agent <id>'.";
const FLAGS: Readonly<Record<string, readonly string[]>> = {
  setup: ["agent", "grant", "operator-key", "flair-url"],
  revoke: ["agent"],
};

/** `bob google <subcommand>`. Returns the exit code. */
export async function runGoogleCommand(
  positional: readonly string[],
  flags: Readonly<Record<string, string | boolean>>,
  io: GoogleCommandIo = productionGoogleIo(),
): Promise<number> {
  const sub = positional[0];
  if (sub !== "revoke" && sub !== "setup") {
    io.err(`bob google: unknown subcommand '${sub ?? ""}'. ${USAGE}`);
    return 2;
  }
  const allowed = FLAGS[sub] ?? [];
  const extra = [
    ...positional.slice(1),
    ...Object.keys(flags)
      .filter((k) => !allowed.includes(k))
      .map((k) => `--${k}`),
  ];
  if (extra.length > 0) {
    io.err(`bob google ${sub}: unexpected argument ${extra[0]}. ${USAGE}`);
    return 2;
  }
  const agent = stringFlag(flags, "agent");
  if (agent === undefined) {
    io.err(`bob google ${sub}: missing --agent <id>`);
    return 2;
  }
  try {
    googlePolicyPath(io.hostRoot, agent);
  } catch {
    io.err(`bob google ${sub}: invalid agent name '${agent}'`);
    return 2;
  }
  if (sub === "setup") return setup(agent, flags, io);
  let keychain: RefreshTokenStore | GoogleKeychainError;
  try {
    keychain = await io.keychain();
  } catch (err) {
    keychain =
      err instanceof GoogleKeychainError
        ? err
        : new GoogleKeychainError("the login keychain could not be opened");
  }
  return revokeGoogleGrant({
    hostRoot: io.hostRoot,
    agent,
    keychain,
    egress: io.egress,
    out: io.out,
  });
}

// `bob google setup`: refuses, writing nothing, when the keychain cannot be
// opened (off macOS among them): there is no other place a token may go.
async function setup(
  agent: string,
  flags: Readonly<Record<string, string | boolean>>,
  io: GoogleCommandIo,
): Promise<number> {
  const grantPath = stringFlag(flags, "grant");
  const operatorKey = stringFlag(flags, "operator-key");
  if (grantPath === undefined || operatorKey === undefined) {
    io.err(
      `bob google setup: missing ${grantPath === undefined ? "--grant <file>" : "--operator-key <file>"}`,
    );
    return 2;
  }
  const flairUrl = stringFlag(flags, "flair-url") ?? DEFAULT_FLAIR_URL;
  let keychain: RefreshTokenStore;
  try {
    keychain = await io.keychain();
  } catch (err) {
    io.err(
      `bob google setup: ${err instanceof GoogleKeychainError ? err.message : "the login keychain could not be opened"}; nothing was written`,
    );
    return 1;
  }
  return runGoogleSetup({
    hostRoot: io.hostRoot,
    agent,
    grantPath,
    keychain,
    egress: io.egress,
    receipts: (identity) => io.receipts(identity, { operatorKey, flairUrl }),
    out: io.out,
    ...io.setup,
  });
}
