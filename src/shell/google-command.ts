// bob#478: the operator's `bob google` commands. They run outside any model
// session. This module is the only one outside src/shell/google-broker/ that
// imports the broker's credential modules, and src/cli.ts is its only
// importer (test/shell/google-broker-imports-478.test.ts scans for both).

import { stringFlag } from "./argv.js";
import {
  GoogleKeychainError,
  openLoginKeychain,
  type RefreshTokenStore,
} from "./google-broker/keychain.js";
import { googlePolicyPath } from "./google-broker/policy.js";
import { revokeGoogleGrant } from "./google-broker/revoke.js";
import { type GoogleEgress, globalGoogleFetch } from "./google-broker/transport.js";
import { defaultHostRoot } from "./host-grant.js";

/** What the commands touch, injectable for tests. */
export interface GoogleCommandIo {
  readonly hostRoot: string;
  readonly egress: GoogleEgress;
  /** The keychain holding refresh tokens (production: the login keychain, macOS only). */
  readonly keychain: () => Promise<RefreshTokenStore>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export function productionGoogleIo(): GoogleCommandIo {
  return {
    hostRoot: defaultHostRoot(),
    egress: { fetch: globalGoogleFetch },
    keychain: () => openLoginKeychain(process.platform),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
}

const USAGE = "Use 'bob google revoke --agent <id>'.";

/** `bob google <subcommand>`. Returns the exit code. */
export async function runGoogleCommand(
  positional: readonly string[],
  flags: Readonly<Record<string, string | boolean>>,
  io: GoogleCommandIo = productionGoogleIo(),
): Promise<number> {
  const sub = positional[0];
  if (sub !== "revoke") {
    io.err(`bob google: unknown subcommand '${sub ?? ""}'. ${USAGE}`);
    return 2;
  }
  const extra = [
    ...positional.slice(1),
    ...Object.keys(flags)
      .filter((k) => k !== "agent")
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
