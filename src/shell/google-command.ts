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
import { trailReceiptStore } from "./google-broker/receipts.js";
import { revokeGoogleGrant } from "./google-broker/revoke.js";
import { runGoogleSetup, type SetupOptions } from "./google-broker/setup.js";
import { type GoogleSignInOptions, runGoogleSignIn } from "./google-broker/sign-in.js";
import { type GoogleEgress, globalGoogleFetch } from "./google-broker/transport.js";
import { defaultHostRoot } from "./host-grant.js";
import { openTrail, type TrailRecorder, type TrailTurn } from "./trail/record.js";

/** What the commands touch, injectable for tests. */
export interface GoogleCommandIo {
  readonly hostRoot: string;
  readonly egress: GoogleEgress;
  /** The keychain holding refresh tokens (production: the login keychain, macOS only). */
  readonly keychain: () => Promise<RefreshTokenStore>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Setup seams (tests): the random source, the consent wait and the policy writer. */
  readonly setup?: Partial<Pick<SetupOptions, "random" | "consentTimeoutMs" | "writePolicy">>;
  /** The lines the other program sends `bob google sign-in` (production: process.stdin). */
  readonly input: GoogleSignInOptions["input"];
  /** Sign-in seams (tests): the random source, the wait and the tool of Time Machine. */
  readonly signIn?: Partial<Pick<GoogleSignInOptions, "random" | "timeoutMs" | "tmutil">>;
}

export function productionGoogleIo(): GoogleCommandIo {
  return {
    hostRoot: defaultHostRoot(),
    egress: { fetch: globalGoogleFetch },
    keychain: () => openLoginKeychain(process.platform),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    input: process.stdin,
  };
}

const USAGE =
  "Use 'bob google setup --agent <id> --grant <file>' or 'bob google revoke --agent <id>'.";
const FLAGS: Readonly<Record<string, readonly string[]>> = {
  setup: ["agent", "grant"],
  revoke: ["agent"],
  "sign-in": ["agent", "grant"],
};

/** The sentence for a trail that cannot take the turn. */
const NO_TRAIL =
  "the audit trail cannot be written; nothing was requested from Google, and no credential and no policy was stored";

/** `bob google <subcommand>`. Returns the exit code. */
export async function runGoogleCommand(
  positional: readonly string[],
  flags: Readonly<Record<string, string | boolean>>,
  io: GoogleCommandIo = productionGoogleIo(),
): Promise<number> {
  const sub = positional[0];
  if (sub !== "revoke" && sub !== "setup" && sub !== "sign-in") {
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
  if (sub === "sign-in") return signIn(agent, flags, io);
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
  if (grantPath === undefined) {
    io.err("bob google setup: missing --grant <file>");
    return 2;
  }
  let keychain: RefreshTokenStore;
  try {
    keychain = await io.keychain();
  } catch (err) {
    io.err(
      `bob google setup: ${err instanceof GoogleKeychainError ? err.message : "the login keychain could not be opened"}; nothing was written`,
    );
    return 1;
  }
  const code = await inTrail(agent, (trail) =>
    runGoogleSetup({
      hostRoot: io.hostRoot,
      agent,
      grantPath,
      keychain,
      egress: io.egress,
      receipts: trailReceiptStore(trail),
      out: io.out,
      ...io.setup,
    }),
  );
  if (code === undefined) {
    io.err(`bob google setup: ${NO_TRAIL}`);
    return 1;
  }
  return code;
}

/** Run `fn` as the one `setup` turn; undefined, and `fn` not run, without a turn number. */
async function inTrail(
  agent: string,
  fn: (trail: TrailRecorder) => Promise<number>,
): Promise<number | undefined> {
  const trail = openTrail({ agent });
  const turn: TrailTurn = { n: trail.record("turn", { org: "setup" }) };
  if (turn.n === undefined) return undefined;
  let code = 1;
  try {
    code = await trail.runInTurn(turn, () => fn(trail));
    return code;
  } finally {
    trail.endTurn(turn, { org: "setup", res: code === 0 ? "ok" : "failed" });
  }
}

// `bob google sign-in`: one JSON line in, one out, the token in the grant's file.
async function signIn(
  agent: string,
  flags: Readonly<Record<string, string | boolean>>,
  io: GoogleCommandIo,
): Promise<number> {
  const grantPath = stringFlag(flags, "grant");
  if (grantPath === undefined) {
    io.err("bob google sign-in: missing --grant <file>");
    return 2;
  }
  const code = await inTrail(agent, (trail) =>
    runGoogleSignIn({
      hostRoot: io.hostRoot,
      agent,
      grantPath,
      egress: io.egress,
      input: io.input,
      out: io.out,
      ...io.signIn,
      receipts: trailReceiptStore(trail),
    }),
  );
  if (code === undefined) {
    io.out(JSON.stringify({ refused: NO_TRAIL }));
    return 1;
  }
  return code;
}
