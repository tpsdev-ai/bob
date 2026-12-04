// bob#478 stage 2: access tokens, held only in this process's memory per
// (agent, service). Every request for a token re-reads the policy. A missing,
// unreadable or non-active policy clears all of the agent's cached tokens and
// refuses; an active policy at a new revision, or an expired token, drops that
// service's cached token and refreshes it. A refresh reads the refresh token from the keychain and posts it to
// the fixed token endpoint; the policy is read again after that await. Google's
// invalid_grant is GOOGLE_REAUTH_REQUIRED: nothing here starts a consent,
// opens a listener or prints an authorization URL.

import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import type { BrokerServices } from "./dispatch.js";
import { type GoogleCredentialService, type RefreshTokenStore, Secret } from "./keychain.js";
import { type GooglePolicy, readGooglePolicy } from "./policy.js";
import { ensurePrivateDir } from "./store.js";
import {
  bearerTransport,
  GOOGLE_TOKEN_ENDPOINT,
  GoogleAuthError,
  type GoogleEgress,
  readAuthJson,
  sendToGoogle,
} from "./transport.js";

/** A Desktop (installed-app) OAuth client: only its id and secret are used. */
export interface OAuthClient {
  readonly clientId: string;
  readonly clientSecret: Secret;
}

const CLIENT_ID = /^[A-Za-z0-9._-]{1,256}$/;
const CLIENT_SECRET = /^[A-Za-z0-9._~+/=-]{1,256}$/;
const ACCESS_TOKEN = /^[A-Za-z0-9._~+/=-]{1,4096}$/;

/** `<hostRoot>/google/oauth-client.json`, the Desktop client the operator downloads. */
export function googleClientPath(hostRoot: string): string {
  return join(hostRoot, "google", "oauth-client.json");
}

/**
 * Read the Desktop client: the `installed` form only (`web` refuses), a
 * regular file with no group or other permission bits, in a directory
 * ensurePrivateDir accepts. Its `auth_uri` and `token_uri` are ignored.
 */
export function readOAuthClient(hostRoot: string): OAuthClient {
  let raw: string;
  try {
    ensurePrivateDir(join(hostRoot, "google"));
    const fd = openSync(googleClientPath(hostRoot), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || (st.mode & 0o077) !== 0) throw new Error("mode");
      raw = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new GoogleAuthError("GOOGLE_CLIENT_INVALID");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GoogleAuthError("GOOGLE_CLIENT_INVALID");
  }
  const installed = (parsed as { installed?: unknown } | null)?.installed as
    | { client_id?: unknown; client_secret?: unknown }
    | undefined;
  if (
    installed === null ||
    typeof installed !== "object" ||
    typeof installed.client_id !== "string" ||
    !CLIENT_ID.test(installed.client_id) ||
    typeof installed.client_secret !== "string" ||
    !CLIENT_SECRET.test(installed.client_secret)
  ) {
    throw new GoogleAuthError("GOOGLE_CLIENT_INVALID");
  }
  return { clientId: installed.client_id, clientSecret: new Secret(installed.client_secret) };
}

interface CachedToken {
  readonly token: Secret;
  readonly revision: number;
  readonly expiresAt: number;
}

const REDACTED = "[redacted]";

/** This process's access tokens, per agent and service. Every printed form is redacted. */
class TokenHolder {
  readonly #byAgent = new Map<string, Map<GoogleCredentialService, CachedToken>>();
  get(agent: string, service: GoogleCredentialService): CachedToken | undefined {
    return this.#byAgent.get(agent)?.get(service);
  }
  set(agent: string, service: GoogleCredentialService, cached: CachedToken): void {
    let held = this.#byAgent.get(agent);
    if (held === undefined) {
      held = new Map();
      this.#byAgent.set(agent, held);
    }
    held.set(service, cached);
  }
  delete(agent: string, service: GoogleCredentialService): void {
    this.#byAgent.get(agent)?.delete(service);
  }
  clear(agent: string): void {
    this.#byAgent.delete(agent);
  }
  size(agent: string): number {
    return this.#byAgent.get(agent)?.size ?? 0;
  }
  toString(): string {
    return REDACTED;
  }
  toJSON(): string {
    return REDACTED;
  }
  [inspect.custom](): string {
    return REDACTED;
  }
}

const holder = new TokenHolder();

/** Drop every access token this process holds for the agent. */
export function clearCachedTokens(agent: string): void {
  holder.clear(agent);
}

/** How many access tokens this process holds for the agent (a count; never a token). */
export function cachedTokenCount(agent: string): number {
  return holder.size(agent);
}

export interface CredentialContext {
  readonly hostRoot: string;
  readonly agent: string;
  readonly keychain: RefreshTokenStore;
  readonly egress: GoogleEgress;
  readonly now?: () => Date;
}

// The policy as it is on disk now; any refusal first clears the agent's tokens.
function activePolicy(ctx: CredentialContext): GooglePolicy {
  let policy: GooglePolicy | undefined;
  let code: "GOOGLE_POLICY_INVALID" | "GOOGLE_NO_GRANT" | "GRANT_REVOKED" | undefined;
  try {
    policy = readGooglePolicy(ctx.hostRoot, ctx.agent);
    if (policy === undefined) code = "GOOGLE_NO_GRANT";
    else if (policy.status !== "active") code = "GRANT_REVOKED";
  } catch {
    code = "GOOGLE_POLICY_INVALID";
  }
  if (code !== undefined || policy === undefined) {
    holder.clear(ctx.agent);
    throw new GoogleAuthError(code ?? "GOOGLE_NO_GRANT");
  }
  return policy;
}

/** The longest an issued access token is held, and how long before its expiry it is dropped. */
export const MAX_TOKEN_LIFETIME_MS = 60 * 60 * 1000;
export const EXPIRY_MARGIN_MS = 60 * 1000;

async function refresh(
  ctx: CredentialContext,
  service: GoogleCredentialService,
  revision: number,
): Promise<{ token: Secret; lifetimeMs: number }> {
  const client = readOAuthClient(ctx.hostRoot);
  const refreshToken = await ctx.keychain.read(ctx.agent, service);
  if (refreshToken === undefined) throw new GoogleAuthError("GOOGLE_REAUTH_REQUIRED");
  // The keychain read is an await: a revoke may have disabled the grant during
  // it, so the policy is checked again before the refresh token is posted.
  if (activePolicy(ctx).revision !== revision) {
    holder.clear(ctx.agent);
    throw new GoogleAuthError("GRANT_STALE");
  }
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken.reveal(),
    client_id: client.clientId,
    client_secret: client.clientSecret.reveal(),
  });
  const response = await sendToGoogle(ctx.egress, {
    method: "POST",
    url: GOOGLE_TOKEN_ENDPOINT,
    form,
  });
  if (response.status >= 300 && response.status < 400) {
    throw new GoogleAuthError("GOOGLE_REDIRECT_REFUSED");
  }
  const json = await readAuthJson(response.body);
  if (response.status === 400 && json?.error === "invalid_grant") {
    throw new GoogleAuthError("GOOGLE_REAUTH_REQUIRED");
  }
  const access = json?.access_token;
  if (response.status !== 200 || typeof access !== "string" || !ACCESS_TOKEN.test(access)) {
    throw new GoogleAuthError("GOOGLE_TOKEN_FAILED");
  }
  const expiresIn = json?.expires_in;
  const lifetimeMs =
    typeof expiresIn === "number" && Number.isInteger(expiresIn) && expiresIn > 0
      ? Math.min(expiresIn * 1000, MAX_TOKEN_LIFETIME_MS) - EXPIRY_MARGIN_MS
      : 0;
  return { token: new Secret(access), lifetimeMs };
}

/**
 * An access token for one service. A cached token is served only while the
 * policy on disk is active at the revision it was issued under. A missing,
 * unreadable or non-active policy clears the agent's cached tokens and
 * refuses; an active policy at a new revision, or an expired token, is
 * refreshed, and the policy is checked again after that await before the token
 * is cached or returned.
 */
export async function accessTokenFor(
  ctx: CredentialContext,
  service: GoogleCredentialService,
): Promise<Secret> {
  const policy = activePolicy(ctx);
  const now = () => (ctx.now ?? (() => new Date()))().getTime();
  const cached = holder.get(ctx.agent, service);
  if (cached !== undefined) {
    if (cached.revision === policy.revision && now() < cached.expiresAt) return cached.token;
    holder.delete(ctx.agent, service);
  }
  const issued = await refresh(ctx, service, policy.revision);
  const after = activePolicy(ctx);
  if (after.revision !== policy.revision) {
    holder.clear(ctx.agent);
    throw new GoogleAuthError("GRANT_STALE");
  }
  if (issued.lifetimeMs > 0) {
    holder.set(ctx.agent, service, {
      token: issued.token,
      revision: policy.revision,
      expiresAt: now() + issued.lifetimeMs,
    });
  }
  return issued.token;
}

/** The broker's production services: each one's transport takes its token from accessTokenFor. */
export function googleBrokerServices(ctx: CredentialContext): BrokerServices {
  return Object.freeze({
    gmail: () => bearerTransport(ctx.egress, () => accessTokenFor(ctx, "gmail")),
    calendar: () => bearerTransport(ctx.egress, () => accessTokenFor(ctx, "calendar")),
  });
}
