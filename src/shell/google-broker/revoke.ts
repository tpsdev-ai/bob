// bob#478 stage 2: `bob google revoke`. In order, with the policy disable
// durable before any remote work: (1) when a readable policy exists, write it
// with status `revoking` at revision+1, under the policy lock (a running broker re-reads the policy on every check, so this
// refuses its next one, and every cursor binds the old revision); (2) bump the
// journal epoch through the journal's writer lock, or, when a running process
// holds that lock, report it and go on (the bump stays pending); (3) clear this process's cached access
// tokens; (4) print "use disabled". Then for each of gmail and calendar: (5)
// revoke the refresh token at Google's revoke endpoint, and (6) delete its
// keychain entry only once Google revoked it, so a pending service keeps the
// entry a rerun needs. (7) The policy becomes `revoked` only when the epoch and
// both services are done. A rerun, once the
// cause of a failure is resolved, completes whatever remains. Revoke needs no
// Flair and no readable policy to revoke credentials.

import { join } from "node:path";
import { clearCachedTokens } from "./credentials.js";
import { GrantJournal } from "./journal.js";
import {
  CREDENTIAL_SERVICES,
  type GoogleCredentialService,
  GoogleKeychainError,
  type RefreshTokenStore,
} from "./keychain.js";
import {
  googlePolicyDir,
  googlePolicyPath,
  readGooglePolicy,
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
  | { readonly kind: "disabled"; readonly revision: number }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly reason: string };

// Step (1). A readable policy that cannot be rewritten is an error: no step after it runs.
async function disable(opts: RevokeOptions): Promise<PolicyStep> {
  if (!entryPresent(googlePolicyPath(opts.hostRoot, opts.agent))) return { kind: "absent" };
  return withGooglePolicyLock(opts.hostRoot, opts.agent, (): PolicyStep => {
    let current: ReturnType<typeof readGooglePolicy>;
    try {
      current = readGooglePolicy(opts.hostRoot, opts.agent);
    } catch (err) {
      return { kind: "unreadable", reason: message(err) };
    }
    if (current === undefined) return { kind: "absent" };
    const revision = current.revision + 1;
    writeGooglePolicy(opts.hostRoot, { ...current, status: "revoking", revision });
    return { kind: "disabled", revision };
  });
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

// Steps (5) and (6) for one service.
async function revokeService(
  opts: RevokeOptions,
  service: GoogleCredentialService,
): Promise<{ done: boolean; line: string }> {
  const keychain = opts.keychain;
  if (keychain instanceof GoogleKeychainError) {
    return { done: false, line: `remote revocation pending (${keychain.code})` };
  }
  let token: Awaited<ReturnType<RefreshTokenStore["read"]>>;
  try {
    token = await keychain.read(opts.agent, service);
  } catch (err) {
    const code = err instanceof GoogleKeychainError ? err.code : "GOOGLE_KEYCHAIN_UNAVAILABLE";
    return { done: false, line: `remote revocation pending (${code})` };
  }
  if (token === undefined) return { done: true, line: "no keychain entry" };
  let why: string;
  try {
    const response = await sendToGoogle(opts.egress, {
      method: "POST",
      url: GOOGLE_REVOKE_ENDPOINT,
      form: new URLSearchParams({ token: token.reveal() }),
    });
    if (response.status === 200) why = "";
    else if (response.status === 400) {
      const json = await readAuthJson(response.body);
      why = json?.error === "invalid_token" ? "" : "HTTP 400";
    } else why = `HTTP ${response.status}`;
  } catch (err) {
    why = err instanceof GoogleAuthError ? err.code : "GOOGLE_REQUEST_FAILED";
  }
  if (why !== "") {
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
async function finish(opts: RevokeOptions, revision: number): Promise<boolean> {
  return withGooglePolicyLock(opts.hostRoot, opts.agent, () => {
    let current: ReturnType<typeof readGooglePolicy>;
    try {
      current = readGooglePolicy(opts.hostRoot, opts.agent);
    } catch {
      return false;
    }
    if (current?.status !== "revoking" || current.revision !== revision) return false;
    writeGooglePolicy(opts.hostRoot, { ...current, status: "revoked", revision: revision + 1 });
    return true;
  });
}

/** Run `bob google revoke` for one agent. Returns the exit code. */
export async function revokeGoogleGrant(opts: RevokeOptions): Promise<number> {
  const out = opts.out;
  const path = googlePolicyPath(opts.hostRoot, opts.agent);
  out(`bob google revoke ${opts.agent}`);
  let policy: PolicyStep;
  try {
    policy = await disable(opts);
  } catch (err) {
    out(`  policy: not disabled: ${message(err)}`);
    out(
      "use NOT disabled: no credential was revoked; fix the error above and rerun bob google revoke",
    );
    return 1;
  }
  if (policy.kind === "disabled") {
    out(`  policy: status revoking, revision ${policy.revision} (${path})`);
  } else if (policy.kind === "absent") {
    out(`  policy: none at ${path}`);
  } else {
    out(`  policy: unreadable, left in place: ${policy.reason}`);
  }
  const epoch = bumpEpoch(opts);
  out(`  ${epoch.line}`);
  clearCachedTokens(opts.agent);
  out("  cached access tokens: cleared in this process");
  out("use disabled");

  const pending: string[] = epoch.done ? [] : ["journal epoch bump"];
  for (const service of CREDENTIAL_SERVICES) {
    const result = await revokeService(opts, service);
    out(`  ${service}: ${result.line}`);
    if (!result.done) pending.push(`${service} revocation`);
  }
  if (pending.length > 0) {
    out(
      `pending: ${pending.join(", ")}; the policy stays ${policy.kind === "disabled" ? "revoking" : "as it is"}`,
    );
    out(
      pending.some((p) => p !== "journal epoch bump")
        ? "remote revocation pending: rerun bob google revoke"
        : "rerun bob google revoke once no bob process for this agent holds the journal",
    );
    return 1;
  }
  if (policy.kind === "unreadable") {
    out("credentials revoked and deleted; the policy is unreadable: restore or remove it");
    return 1;
  }
  if (policy.kind === "absent") {
    out("revoked: no credential remains");
    return 0;
  }
  let finished: boolean;
  try {
    finished = await finish(opts, policy.revision);
  } catch (err) {
    out(`  policy: status left revoking: ${message(err)}`);
    out("rerun bob google revoke");
    return 1;
  }
  if (!finished) {
    out("the policy changed while revoke ran; rerun bob google revoke");
    return 1;
  }
  out(`  policy: status revoked, revision ${policy.revision + 1}`);
  out("revoked");
  return 0;
}
