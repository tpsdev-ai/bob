// bob#478 stage 2: `bob google revoke`. In order, with the policy disable
// durable before any remote work: (1) when a readable policy exists, write it
// with status `revoking` at revision+1, under the policy lock (a running broker re-reads the policy on every check, so this
// refuses its next one, and every cursor binds the old revision), and in that
// same lock section pin the grant: the revision written (or "no policy") and
// the refresh tokens, held in memory: the one in the policy file, when the grant
// keeps it there, and those in the keychain; (2) bump the
// journal epoch through the journal's writer lock, or, when a running process
// holds that lock, report it and go on (the bump stays pending); (3) clear this process's cached access
// tokens; (4) print "use disabled". Then take the agent's lifecycle lock
// without waiting (held: exit 1, nothing revoked or deleted) and re-read the
// policy and the keychain: a grant that changed since the pin aborts with exit
// 1, revoking and deleting nothing. Then (5) revoke the pinned refresh token at
// Google's revoke endpoint: the file's one first, then, for each of gmail and
// calendar, the keychain's; (6) delete a keychain entry only once Google revoked
// its token, so a pending service keeps the entry a rerun needs. (7) The policy
// becomes `revoked` only when the epoch and every pinned token are done; a token
// key in the file is then written `null`. A keychain entry that cannot be read
// for the pin stops a grant unless its file holds a token or `null`; one that
// was pinned and cannot be read again stops any grant. For a policy already
// damaged at the pin, its content is compared before any remote work (one that
// could not be read then and still cannot counts as unchanged); once the file
// and keychain checks pass, revoke compares the content once more and says
// whether the file is to be kept, restored or removed. A rerun, once the cause
// of a failure is resolved, completes whatever remains. Revoke needs no Flair,
// and no readable policy to revoke what the keychain has; a token in the file
// only while the file can still be parsed.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { clearCachedTokens } from "./credentials.js";
import { GrantJournal } from "./journal.js";
import {
  CREDENTIAL_SERVICES,
  type GoogleCredentialService,
  GoogleKeychainError,
  type RefreshTokenStore,
  Secret,
} from "./keychain.js";
import {
  describeGooglePolicyOnDisk,
  type FileToken,
  type GooglePolicy,
  googlePolicyDir,
  googlePolicyPath,
  inspectGooglePolicyOnDisk,
  readGoogleGrant,
  readGooglePolicy,
  salvageGoogleGrant,
  sameGoogleAccount,
  takeGoogleLifecycleLock,
  UnusablePolicyError,
  withGooglePolicyLock,
  writeGooglePolicy,
} from "./policy.js";
import { entryPresent } from "./store.js";
import {
  GOOGLE_REVOKE_ENDPOINT,
  GoogleAuthError,
  type GoogleEgress,
  readAuthJson,
  sendToGoogle,
} from "./transport.js";

export interface RevokeOptions {
  readonly hostRoot: string;
  readonly agent: string;
  /** The keychain, or why it could not be opened. */
  readonly keychain: RefreshTokenStore | GoogleKeychainError;
  readonly egress: GoogleEgress;
  readonly out: (line: string) => void;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

type PolicyStep =
  | { readonly kind: "disabled"; readonly revision: number; readonly account: string }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly reason: string };

/** A pinned refresh token: the token, no entry, or the keychain error that kept it unread. */
type PinnedToken = Secret | undefined | GoogleKeychainError;

interface Pin {
  readonly policy: PolicyStep;
  readonly tokens: ReadonlyMap<GoogleCredentialService, PinnedToken>;
  /** The token the policy file held, for a grant that keeps it there. */
  readonly fileToken: FileToken;
  /** The file is damaged, and can have held a token that nobody can read. */
  readonly tokenUnknown: boolean;
  /** The content of a damaged file; undefined when it cannot be read, or is not damaged. */
  readonly digest: string | undefined;
}

async function readToken(
  opts: RevokeOptions,
  service: GoogleCredentialService,
): Promise<PinnedToken> {
  if (opts.keychain instanceof GoogleKeychainError) return opts.keychain;
  try {
    return await opts.keychain.read(opts.agent, service);
  } catch (err) {
    return err instanceof GoogleKeychainError
      ? err
      : new GoogleKeychainError("the keychain could not be read");
  }
}

// Step (1) and the pin, in one policy-lock section. A readable policy that
// cannot be rewritten is an error: no step after it runs.
async function disableAndPin(opts: RevokeOptions): Promise<Pin> {
  return withGooglePolicyLock(opts.hostRoot, opts.agent, async (): Promise<Pin> => {
    let policy: PolicyStep;
    let current: GooglePolicy | undefined;
    let fileToken: FileToken;
    let tokenUnknown = false;
    let digest: string | undefined;
    try {
      const grant = readGoogleGrant(opts.hostRoot, opts.agent);
      current = grant?.policy;
      fileToken = grant?.refreshToken;
      policy = { kind: "absent" };
    } catch (err) {
      const reason = err instanceof UnusablePolicyError ? err.problem : message(err);
      policy = { kind: "unreadable", reason };
      const found = salvageGoogleGrant(opts.hostRoot, opts.agent);
      fileToken = found.refreshToken;
      tokenUnknown = found.unknown;
      digest = found.digest;
    }
    if (current !== undefined) {
      const revision = current.revision + 1;
      // The token stays in the file until Google has revoked it: a rerun needs it.
      writeGooglePolicy(opts.hostRoot, { ...current, status: "revoking", revision }, fileToken);
      policy = { kind: "disabled", revision, account: current.account };
    }
    const tokens = new Map<GoogleCredentialService, PinnedToken>();
    for (const service of CREDENTIAL_SERVICES) {
      const token = await readToken(opts, service);
      // A grant with its token in the file needs no keychain, and its account can have none. But
      // a setup that was killed can have left tokens there: they go with this grant.
      if (fileToken === undefined || !(token instanceof GoogleKeychainError)) {
        tokens.set(service, token);
      }
    }
    return { policy, tokens, fileToken, tokenUnknown, digest };
  });
}

// Whether the policy file is another one than at the pin, read under the policy
// lock: a damaged one by its content. One that could not be read then and cannot
// be read now counts as the same: nothing was taken from it, and no line calls it
// removable while bob's access at Google is there.
async function policyChanged(opts: RevokeOptions, pin: Pin): Promise<boolean> {
  return withGooglePolicyLock(opts.hostRoot, opts.agent, () => {
    let current: GooglePolicy | undefined;
    try {
      current = readGooglePolicy(opts.hostRoot, opts.agent);
    } catch {
      return (
        pin.policy.kind !== "unreadable" ||
        salvageGoogleGrant(opts.hostRoot, opts.agent).digest !== pin.digest
      );
    }
    if (pin.policy.kind === "disabled") {
      return current?.status !== "revoking" || current.revision !== pin.policy.revision;
    }
    if (pin.policy.kind === "absent") return current !== undefined;
    return true;
  });
}

// The grant as it is now against the pin: the policy, then each keychain entry. Any difference means the grant changed after
// the pin. A keychain re-read that fails is not a match: it
// returns the line naming the entry, and revoke aborts. A service whose pin is
// itself a keychain error is not compared: revoke neither sends nor deletes
// anything for it.
async function grantChanged(opts: RevokeOptions, pin: Pin): Promise<boolean | string> {
  if (await policyChanged(opts, pin)) return true;
  for (const [service, pinned] of pin.tokens) {
    if (pinned instanceof GoogleKeychainError) continue;
    const now = await readToken(opts, service);
    if (now instanceof GoogleKeychainError) {
      return `  ${service}: the keychain entry could not be re-read (${now.code})`;
    }
    if (now?.reveal() !== pinned?.reveal()) return true;
  }
  return false;
}

// One line when another agent's policy on this host names the same account.
function sharedAccountLine(opts: RevokeOptions, account: string): string | undefined {
  let names: string[];
  try {
    names = readdirSync(join(opts.hostRoot, "google"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== opts.agent)
      .map((entry) => entry.name)
      .sort();
  } catch {
    return undefined;
  }
  const sharing = names.filter((name) => {
    try {
      const other = readGooglePolicy(opts.hostRoot, name);
      return other !== undefined && sameGoogleAccount(other.account, account);
    } catch {
      return false;
    }
  });
  if (sharing.length === 0) return undefined;
  return `  note: ${sharing.map((n) => `agent "${n}"`).join(", ")} on this host also hold${sharing.length === 1 ? "s" : ""} a grant for this Google account; under the host's one OAuth client, revoking this grant can invalidate ${sharing.length === 1 ? "that agent's" : "their"} refresh token${sharing.length === 1 ? "" : "s"} too`;
}

// Step (2): only through the journal's own writer lock, never around it.
function bumpEpoch(opts: RevokeOptions): { done: boolean; line: string } {
  const dir = join(googlePolicyDir(opts.hostRoot, opts.agent), "journal");
  if (!entryPresent(dir)) return { done: true, line: "journal: none (no grant was opened)" };
  let journal: GrantJournal;
  try {
    journal = GrantJournal.open(dir);
  } catch (err) {
    return { done: false, line: `journal: epoch bump pending: ${message(err)}` };
  }
  try {
    return { done: true, line: `journal: epoch ${journal.bumpEpoch()}` };
  } catch (err) {
    return { done: false, line: `journal: epoch bump pending: ${message(err)}` };
  } finally {
    try {
      journal.close();
    } catch {
      // a lock left behind is reported by the next open, naming the file
    }
  }
}

/** Ask Google to revoke `token`: undefined when it is revoked, else why not. */
async function revokeAtGoogle(opts: RevokeOptions, token: Secret): Promise<string | undefined> {
  try {
    const response = await sendToGoogle(opts.egress, {
      method: "POST",
      url: GOOGLE_REVOKE_ENDPOINT,
      form: new URLSearchParams({ token: token.reveal() }),
    });
    if (response.status === 200) return undefined;
    if (response.status === 400) {
      const json = await readAuthJson(response.body);
      return json?.error === "invalid_token" ? undefined : "HTTP 400";
    }
    return `HTTP ${response.status}`;
  } catch (err) {
    return err instanceof GoogleAuthError ? err.code : "GOOGLE_REQUEST_FAILED";
  }
}

// Steps (5) and (6) for one service, on the pinned token.
async function revokeService(
  opts: RevokeOptions,
  service: GoogleCredentialService,
  token: PinnedToken,
): Promise<{ done: boolean; line: string }> {
  if (token instanceof GoogleKeychainError) {
    return { done: false, line: `remote revocation pending (${token.code})` };
  }
  if (token === undefined) return { done: true, line: "no keychain entry" };
  const keychain = opts.keychain as RefreshTokenStore;
  const why = await revokeAtGoogle(opts, token);
  if (why !== undefined) {
    return { done: false, line: `remote revocation pending (${why}); keychain entry kept` };
  }
  try {
    await keychain.delete(opts.agent, service);
  } catch (err) {
    const code = err instanceof GoogleKeychainError ? err.code : "GOOGLE_KEYCHAIN_UNAVAILABLE";
    return { done: false, line: `revoked at Google; keychain entry not deleted (${code})` };
  }
  return { done: true, line: "revoked at Google; keychain entry deleted" };
}

// Step (7): `revoked` only over the `revoking` policy this run wrote.
async function finish(
  opts: RevokeOptions,
  revision: number,
  fileToken: FileToken,
): Promise<boolean> {
  return withGooglePolicyLock(opts.hostRoot, opts.agent, () => {
    let current: ReturnType<typeof readGooglePolicy>;
    try {
      current = readGooglePolicy(opts.hostRoot, opts.agent);
    } catch {
      return false;
    }
    if (current?.status !== "revoking" || current.revision !== revision) return false;
    writeGooglePolicy(
      opts.hostRoot,
      { ...current, status: "revoked", revision: revision + 1 },
      fileToken,
    );
    return true;
  });
}

/** Run `bob google revoke` for one agent. Returns the exit code. */
export async function revokeGoogleGrant(opts: RevokeOptions): Promise<number> {
  const out = opts.out;
  const path = googlePolicyPath(opts.hostRoot, opts.agent);
  // Every handled non-zero exit prints a line read from the policy on disk
  // under the policy lock: that status, or why it could not be read, never a
  // claimed one.
  const fail = async (...lines: string[]): Promise<number> => {
    for (const line of lines) out(line);
    out(`  ${await describeGooglePolicyOnDisk(opts.hostRoot, opts.agent)}`);
    return 1;
  };
  out(`bob google revoke ${opts.agent}`);
  let pin: Pin;
  try {
    pin = await disableAndPin(opts);
  } catch (err) {
    return fail(
      `  policy: not disabled: ${message(err)}`,
      "the disable did not complete and no credential was revoked; fix the error above and rerun bob google revoke",
    );
  }
  const policy = pin.policy;
  if (policy.kind === "disabled") {
    out(`  policy: status revoking, revision ${policy.revision} (${path})`);
    const shared = sharedAccountLine(opts, policy.account);
    if (shared !== undefined) out(shared);
  } else if (policy.kind === "absent") {
    out(`  policy: none at ${path}`);
  } else {
    out(`  policy: unreadable, left in place: ${policy.reason}`);
    if (pin.tokenUnknown) {
      out(
        "  no token was found in that file; if a sign-in made it, remove bob's access on the Google account's third-party connections page (myaccount.google.com/connections)",
      );
    }
  }
  const epoch = bumpEpoch(opts);
  out(`  ${epoch.line}`);
  clearCachedTokens(opts.agent);
  out("  cached access tokens: cleared in this process");
  out("use disabled");

  let lease: ReturnType<typeof takeGoogleLifecycleLock>;
  try {
    lease = takeGoogleLifecycleLock(opts.hostRoot, opts.agent);
  } catch (err) {
    return fail(`  ${message(err)}`, "nothing was revoked or deleted; rerun bob google revoke");
  }
  try {
    let changed: boolean | string;
    try {
      changed = await grantChanged(opts, pin);
    } catch (err) {
      return fail(`  ${message(err)}`, "nothing was revoked or deleted; rerun bob google revoke");
    }
    if (changed !== false) {
      // The remedy depends on what the on-disk line reports: a rerun leaves an
      // unreadable policy unreadable, so that one is restored if possible, and
      // removed only when a rerun says so.
      if (typeof changed === "string") out(changed);
      out("the grant changed or could not be compared while revoke ran");
      const onDisk = await inspectGooglePolicyOnDisk(opts.hostRoot, opts.agent);
      out(`  ${onDisk.line}`);
      out(
        onDisk.kind === "unreadable"
          ? `restore ${path} if you can, then rerun bob google revoke; remove it only when that says so`
          : "rerun bob google revoke once the error above is resolved",
      );
      return 1;
    }
    const pending: string[] = epoch.done ? [] : ["journal epoch bump"];
    if (pin.fileToken instanceof Secret) {
      const why = await revokeAtGoogle(opts, pin.fileToken);
      if (why === undefined) {
        out("  token in the policy file: revoked at Google");
      } else {
        out(`  token in the policy file: remote revocation pending (${why}); kept`);
        pending.push("token revocation");
      }
    }
    const unread = CREDENTIAL_SERVICES.filter((service) => !pin.tokens.has(service));
    if (unread.length > 0) {
      out(
        `  keychain: ${unread.join(" and ")} could not be checked; this grant does not keep its token there`,
      );
    }
    for (const [service, token] of pin.tokens) {
      const result = await revokeService(opts, service, token);
      out(`  ${service}: ${result.line}`);
      if (!result.done) pending.push(`${service} revocation`);
    }
    // Whatever else is pending: nobody should remove the only copy of a token, or wait for a rerun
    // that cannot read one. And what is said of a damaged file is about the one that was pinned.
    const other =
      policy.kind === "unreadable" && (await policyChanged(opts, pin).catch(() => true))
        ? "changed or could not be compared while revoke ran: keep it and rerun bob google revoke"
        : undefined;
    const restore =
      "restore it and rerun bob google revoke, or remove bob's access at Google as said above and then remove the file";
    if (pending.length > 0) {
      const file =
        other !== undefined
          ? `it ${other}`
          : pin.tokenUnknown
            ? `the damaged file can have held a token: ${restore}`
            : pending.includes("token revocation")
              ? "keep the damaged file: the token in it is still to be revoked"
              : `remove the damaged file: ${pin.fileToken instanceof Secret ? "the token in it is revoked" : "no token is in it"}`;
      return fail(
        ...(policy.kind === "unreadable" ? [`  policy: ${file}`] : []),
        `pending: ${pending.join(", ")}`,
        pending.some((p) => p !== "journal epoch bump")
          ? "remote revocation pending: rerun bob google revoke"
          : "rerun bob google revoke once no bob process for this agent holds the journal",
      );
    }
    if (policy.kind === "unreadable") {
      return fail(
        other !== undefined
          ? `the policy ${other}`
          : pin.tokenUnknown
            ? `no credential is left in the keychain, but the unreadable policy can have held one: ${restore}`
            : `${pin.fileToken instanceof Secret ? "revoked" : "no credential of this grant remains"}; the policy is unreadable: remove it`,
      );
    }
    if (policy.kind === "absent") {
      out("revoked: no credential remains");
      return 0;
    }
    let finished: boolean;
    try {
      finished = await finish(
        opts,
        policy.revision,
        pin.fileToken === undefined ? undefined : null,
      );
    } catch (err) {
      return fail(`  policy: not marked revoked: ${message(err)}`, "rerun bob google revoke");
    }
    if (!finished) return fail("the policy changed while revoke ran; rerun bob google revoke");
    out(`  policy: status revoked, revision ${policy.revision + 1}`);
    out("revoked");
    return 0;
  } finally {
    lease.release();
  }
}
