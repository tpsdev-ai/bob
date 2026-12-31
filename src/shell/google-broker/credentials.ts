// bob#478 stage 2: access tokens, held only in this process's memory per
// (agent, service). Every request for a token asks whether the grant on disk is
// still the one the tokens are for; if not, all of the agent's cached tokens are
// cleared and the request is refused. An expired token is dropped and refreshed:
// that reads the refresh token from where the grant keeps it, the keychain or the
// grant's own file, and posts it to the fixed token endpoint. The grant is checked
// again after that read, also when there was no token, and after a successful
// refresh, before the token is held or returned.
// Google's invalid_grant is GOOGLE_REAUTH_REQUIRED: nothing here starts a consent,
// opens a listener or prints an authorization URL.

import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import type { BrokerServices } from "./dispatch.js";
import { type GoogleCredentialService, type RefreshTokenStore, Secret } from "./keychain.js";
import { type GooglePolicy, grantIsCurrent, readGoogleGrant } from "./policy.js";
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

/** The id of an app at Google. */
export const CLIENT_ID = /^[A-Za-z0-9._-]{1,256}$/;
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

/** Where a refresh reads the token: the keychain, or the grant's own file. */
export type RefreshTokens = Pick<RefreshTokenStore, "read">;

/** Reads the token from the grant's own file, for both services; undefined when it has no such key. */
export function fileTokens(hostRoot: string, agent: string): RefreshTokens | undefined {
  const token = () => readGoogleGrant(hostRoot, agent)?.refreshToken;
  return token() === undefined ? undefined : { read: async () => token() ?? undefined };
}

export interface CredentialContext {
  readonly hostRoot: string;
  /** The grant that the tokens are for. */
  readonly granted: GooglePolicy;
  readonly keychain: RefreshTokens;
  readonly egress: GoogleEgress;
  readonly now?: () => Date;
  /** Called when the service's refresh token is missing, or Google refuses it. */
  readonly accessEnded?: () => void;
}

/** The service's refresh token is missing, or Google refuses it: that service needs a sign-in. */
export function isReauth(err: unknown): boolean {
  return err instanceof GoogleAuthError && err.code === "GOOGLE_REAUTH_REQUIRED";
}

/** Drops the agent's tokens and refuses, unless the grant on disk is the one the tokens are for. */
function checkGrant({ hostRoot, granted }: CredentialContext): void {
  if (grantIsCurrent(hostRoot, granted)) return;
  holder.clear(granted.agent);
  throw new GoogleAuthError("GRANT_STALE");
}

/** The longest an issued access token is held, and how long before its expiry it is dropped. */
export const MAX_TOKEN_LIFETIME_MS = 60 * 60 * 1000;
export const EXPIRY_MARGIN_MS = 60 * 1000;

async function refresh(
  ctx: CredentialContext,
  service: GoogleCredentialService,
): Promise<{ token: Secret; lifetimeMs: number }> {
  const client = readOAuthClient(ctx.hostRoot);
  const refreshToken = await ctx.keychain.read(ctx.granted.agent, service);
  // The keychain read is an await: a revoke may have disabled the grant during
  // it, so the grant is checked again before the refresh token is posted.
  checkGrant(ctx);
  if (refreshToken === undefined) throw new GoogleAuthError("GOOGLE_REAUTH_REQUIRED");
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
 * An access token for one service, for as long as the grant on disk is the one in `ctx`:
 * checked before a held token is returned, before the refresh token is posted, and before
 * a new token is held or returned. An expired token is refreshed.
 */
export async function accessTokenFor(
  ctx: CredentialContext,
  service: GoogleCredentialService,
): Promise<Secret> {
  const { agent, revision } = ctx.granted;
  checkGrant(ctx);
  const now = () => (ctx.now ?? (() => new Date()))().getTime();
  const cached = holder.get(agent, service);
  if (cached !== undefined) {
    if (cached.revision === revision && now() < cached.expiresAt) return cached.token;
    holder.delete(agent, service);
  }
  const { token, lifetimeMs } = await refresh(ctx, service);
  checkGrant(ctx);
  if (lifetimeMs > 0) {
    holder.set(agent, service, { token, revision, expiresAt: now() + lifetimeMs });
  }
  return token;
}

/**
 * The broker's production services: each one's transport takes its token from accessTokenFor,
 * and after a 401 the held token is dropped.
 */
export function googleBrokerServices(ctx: CredentialContext): BrokerServices {
  const token = (service: GoogleCredentialService) => async (): Promise<Secret> => {
    try {
      return await accessTokenFor(ctx, service);
    } catch (err) {
      if (isReauth(err)) ctx.accessEnded?.();
      throw err;
    }
  };
  const transport = (service: GoogleCredentialService) => () =>
    bearerTransport(ctx.egress, token(service), () => holder.delete(ctx.granted.agent, service));
  return Object.freeze({ gmail: transport("gmail"), calendar: transport("calendar") });
}

/** Whether the calendar's refresh token is missing or Google refuses it; false after any other failure. */
export async function googleSaysNo(ctx: CredentialContext): Promise<boolean> {
  return accessTokenFor(ctx, "calendar").then(
    () => false,
    (err: unknown) => isReauth(err),
  );
}
