// bob#613: `bob google sign-in` takes a sign-in from a browser on another computer.
//
// | Direction | Line |
// |---|---|
// | in | {"port":51234}: where that program waits, on its own 127.0.0.1 |
// | out | {"open":"https://accounts.google.com/..."} |
// | in | {"code":"...","state":"..."} or {"error":"..."}: what the redirect carried |
// | out, exit 0 | {"done":true,"account":"...","calendars":2}, and "days":7 when Google says that the permission ends by itself |
// | out, exit 1 | {"refused":"...","now":"policy on disk: ..."}; without a trail only refused |
// | out, exit 1 | {"unconfirmed":"...","now":"..."}: the new grant is in place, but not surely on the disk |
//
// The PKCE verifier and the tokens never go to the other program, so a code that is seen on its
// way is of no use. Until the one rename the old grant stays, and `refused` is only said before
// it. Nothing is revoked here: at Google that ends every token of the account and the project.

import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import type { BrokerReceiptStore } from "./core.js";
import { readOAuthClient } from "./credentials.js";
import { Secret } from "./keychain.js";
import {
  authorizationUrl,
  CODE,
  type ExchangedTokens,
  exchangeCode,
  GOOGLE_SCOPES,
  newPkce,
  newState,
  type RandomBytes,
  stateMatches,
} from "./oauth.js";
import {
  describeGooglePolicyOnDisk,
  type GoogleGrantFile,
  GooglePolicyError,
  googlePolicyDir,
  readGoogleGrant,
  sameGoogleAccount,
  takeGoogleLifecycleLock,
  withGooglePolicyLock,
  writeGooglePolicy,
} from "./policy.js";
import {
  checkCalendars,
  checkMailbox,
  createSetupClosure,
  type GrantRequest,
  grantedPolicy,
  readGrantRequest,
  SetupRefusal,
} from "./setup.js";
import { GoogleStoreError, UnconfirmedWriteError } from "./store.js";
import { bearerTransport, GoogleAuthError, type GoogleEgress, refuseProxy } from "./transport.js";

/** How long the sign-in waits for the lines of the other program, in all. */
export const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
/** The longest line that is read. */
const MAX_LINE_CHARS = 8192;
const SCOPES = Object.values(GOOGLE_SCOPES);
/** Both permissions of one consent, as the address names them. */
export const SIGN_IN_SCOPE = SCOPES.join(" ");

export interface GoogleSignInOptions {
  readonly hostRoot: string;
  readonly agent: string;
  /** The grant request file of this machine: account, calendars, labels, operations. */
  readonly grantPath: string;
  readonly egress: GoogleEgress;
  readonly receipts: BrokerReceiptStore;
  readonly input: AsyncIterable<string | Uint8Array>;
  readonly out: (line: string) => void;
  // Test seams.
  readonly random?: RandomBytes;
  readonly timeoutMs?: number;
}

/** On macOS: takes the folder out of Time Machine, before the address is shown and before the new
 * token is written. `addexclusion` can take 11 s, so it is asked first whether the folder is out. */
async function outOfTimeMachine(dir: string): Promise<void> {
  if (process.platform !== "darwin") return;
  const tmutil = (verb: string) =>
    promisify(execFile)("/usr/bin/tmutil", [verb, dir], { timeout: 60_000 });
  const { stdout } = await tmutil("isexcluded");
  if (!stdout.startsWith("[Excluded]")) await tmutil("addexclusion");
}

/** The lines of `input`. The end gives what was read and not given as a line: what came after the last
 * line break, or all that is held once a line is too long. */
export async function* linesOf(
  input: GoogleSignInOptions["input"],
): AsyncGenerator<string, string> {
  let held = "";
  for await (const chunk of input) {
    held += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("latin1");
    for (let end = held.indexOf("\n"); end >= 0; end = held.indexOf("\n")) {
      if (end > MAX_LINE_CHARS) return held;
      yield held.slice(0, end);
      held = held.slice(end + 1);
    }
    if (held.length > MAX_LINE_CHARS) return held;
  }
  return held;
}

/** Reads the next line as an object. The deadline is one for all lines. */
function reader(opts: GoogleSignInOptions) {
  const lines = linesOf(opts.input);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), opts.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
  });
  return {
    async next(): Promise<Record<string, unknown>> {
      const line = await Promise.race([lines.next().catch(() => undefined), late]);
      if (line === "late") throw new SetupRefusal("no answer from Google arrived in time");
      if (line === undefined || line.done) {
        throw new SetupRefusal(
          "the input from the other program ended, failed or exceeded the line limit",
        );
      }
      let value: unknown;
      try {
        value = JSON.parse(line.value);
      } catch {
        value = undefined;
      }
      if (value === null || typeof value !== "object") {
        throw new SetupRefusal("a line of the other program is not a JSON object");
      }
      return value as Record<string, unknown>;
    },
    close: () => clearTimeout(timer),
  };
}

/** The grant on disk; refuses one that a sign-in may not replace. */
function replaceable(opts: GoogleSignInOptions, grant: GrantRequest): GoogleGrantFile | undefined {
  const prior = readGoogleGrant(opts.hostRoot, opts.agent);
  if (prior === undefined || prior.policy.status === "revoked") return prior;
  if (prior.policy.status === "revoking") {
    throw new SetupRefusal(
      "the agent's Google grant is revoking; finish it with bob google revoke first",
    );
  }
  if (prior.refreshToken === undefined) {
    throw new SetupRefusal(
      "the agent's Google grant uses keychain storage; run bob google revoke first",
    );
  }
  if (!sameGoogleAccount(prior.policy.account, grant.account)) {
    throw new SetupRefusal(
      "the agent's Google grant is for another Google account than the grant request; run bob google revoke first",
    );
  }
  return prior;
}

/** The two tokens, or a refusal: exactly the two read permissions, no more and no less. */
function usable({ scope, accessToken, refreshToken }: ExchangedTokens) {
  const given = new Set((scope ?? "").split(" ").filter((one) => one !== ""));
  const missing = (["gmail", "calendar"] as const).filter((s) => !given.has(GOOGLE_SCOPES[s]));
  if (missing.length > 0) {
    const names = missing.map((s) => (s === "gmail" ? "mail" : "calendars")).join(" and ");
    throw new SetupRefusal(
      `Google's answer did not confirm permission to read ${names}; sign in again and tick both boxes`,
    );
  }
  if (given.size !== SCOPES.length) {
    throw new SetupRefusal("Google gave more than the two permissions to read");
  }
  if (accessToken === undefined || refreshToken === undefined) {
    throw new SetupRefusal("Google did not return both usable tokens (TOKEN_RESPONSE_INCOMPLETE)");
  }
  return { accessToken, refreshToken };
}

async function signIn(
  opts: GoogleSignInOptions,
  read: () => Promise<Record<string, unknown>>,
  say: (value: object) => void,
  asked: () => void,
): Promise<object> {
  const grant = readGrantRequest(opts.grantPath, opts.agent);
  const client = readOAuthClient(opts.hostRoot);
  const prior = replaceable(opts, grant);
  refuseProxy(opts.egress);
  try {
    await outOfTimeMachine(googlePolicyDir(opts.hostRoot, opts.agent));
  } catch {
    throw new SetupRefusal("the folder of the grant could not be taken out of Time Machine");
  }

  const { port } = await read();
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new SetupRefusal("the first line of the other program has no valid port");
  }
  const redirectUri = `http://127.0.0.1:${port}`;
  const pkce = newPkce(opts.random);
  const state = newState(opts.random);
  const open = authorizationUrl({
    clientId: client.clientId,
    redirectUri,
    scope: SIGN_IN_SCOPE,
    state,
    challenge: pkce.challenge,
    account: grant.account,
  });
  say({ open });

  const answer = await read();
  if (answer.error !== undefined)
    throw new SetupRefusal("the other program reported an error of the consent at Google");
  if (typeof answer.state !== "string" || !stateMatches(answer.state, state)) {
    throw new SetupRefusal("the answer does not belong to this sign-in; no code was used");
  }
  if (typeof answer.code !== "string" || !CODE.test(answer.code)) {
    throw new SetupRefusal("the answer has no valid code");
  }
  asked();
  const code = new Secret(answer.code);
  const exchanged = await exchangeCode(opts.egress, {
    client,
    code,
    verifier: pkce.verifier,
    redirectUri,
  });
  const { accessToken, refreshToken } = usable(exchanged);

  const transport = () => bearerTransport(opts.egress, async () => accessToken);
  const closure = createSetupClosure({
    services: { gmail: transport, calendar: transport },
    receipts: opts.receipts,
    account: grant.account,
    labels: grant.labels,
    calendars: grant.calendars.length,
  });
  const quiet = () => {};
  const labels = await checkMailbox(closure, quiet);
  const calendars = await checkCalendars(closure, grant, quiet);
  const policy = grantedPolicy(opts.agent, grant, labels, calendars, prior?.policy);

  await withGooglePolicyLock(opts.hostRoot, opts.agent, () => {
    const now = readGoogleGrant(opts.hostRoot, opts.agent);
    if (!isDeepStrictEqual(now?.policy, prior?.policy)) {
      throw new SetupRefusal("the grant changed while the sign-in ran");
    }
    writeGooglePolicy(opts.hostRoot, policy, refreshToken);
  });
  const { days } = exchanged;
  return {
    done: true,
    account: policy.account,
    calendars: calendars.length,
    ...(days === undefined ? {} : { days }),
  };
}

/** Run `bob google sign-in` for one agent. Returns the exit code. */
export async function runGoogleSignIn(opts: GoogleSignInOptions): Promise<number> {
  const { hostRoot, agent } = opts;
  const lines = reader(opts);
  // The other program can be gone: what has begun here goes on to its end.
  const say = (value: object): void => {
    try {
      opts.out(JSON.stringify(value));
    } catch {
      // nobody reads it
    }
  };
  /** Whether the exchange of a code was begun: then Google can have a permission that nothing here uses. */
  let asked = false;
  let lease: ReturnType<typeof takeGoogleLifecycleLock> | undefined;
  try {
    lease = takeGoogleLifecycleLock(hostRoot, agent);
    const done = await signIn(opts, lines.next, say, () => {
      asked = true;
    });
    say(done);
    return 0;
  } catch (err) {
    if (err instanceof UnconfirmedWriteError) {
      say({
        unconfirmed:
          "the new sign-in is in place, but the disk did not confirm it; a power cut can undo it",
        now: await describeGooglePolicyOnDisk(hostRoot, agent),
      });
      return 1;
    }
    const known =
      err instanceof SetupRefusal ||
      err instanceof GoogleAuthError ||
      err instanceof GooglePolicyError ||
      err instanceof GoogleStoreError;
    const left = asked
      ? " Google may list the permission of this sign-in (myaccount.google.com/connections); to remove it there also ends every other grant of bob for that Google account and the same app"
      : "";
    const why = known ? (err as Error).message : "an unexpected error";
    say({
      refused: `${why}${asked && !why.endsWith(".") ? "." : ""}${left}`,
      now: await describeGooglePolicyOnDisk(hostRoot, agent),
    });
    return 1;
  } finally {
    lines.close();
    lease?.release();
  }
}
