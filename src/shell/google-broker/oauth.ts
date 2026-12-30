// bob#478 stage 2: installed-app OAuth for `bob google setup`. One consent per
// service, one scope each, never `include_granted_scopes`; PKCE S256 and a
// random state. The redirect lands on a listener bound to 127.0.0.1 only, on
// an ephemeral port, that accepts one bounded GET and closes. The endpoints
// are constants: the client file's `auth_uri` and `token_uri` are never used.
// Within this module the code, the verifier and every token stay in memory,
// as Secrets; setup later writes the refresh tokens to the keychain.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { OAuthClient } from "./credentials.js";
import { type GoogleCredentialService, REFRESH_TOKEN, Secret } from "./keychain.js";
import {
  GOOGLE_TOKEN_ENDPOINT,
  GoogleAuthError,
  type GoogleEgress,
  readAuthJson,
  sendToGoogle,
} from "./transport.js";

export const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";

/** The one scope each consent asks for. */
export const GOOGLE_SCOPES: Readonly<Record<GoogleCredentialService, string>> = Object.freeze({
  gmail: "https://www.googleapis.com/auth/gmail.readonly",
  calendar: "https://www.googleapis.com/auth/calendar.readonly",
});

/** Random bytes (a test seam; production uses node:crypto). */
export type RandomBytes = (size: number) => Buffer;

export interface Pkce {
  readonly verifier: Secret;
  readonly challenge: string;
}

/** PKCE S256: a 43-character verifier from 32 random bytes; challenge = base64url(SHA-256(verifier)). */
export function newPkce(random: RandomBytes = randomBytes): Pkce {
  const verifier = random(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier: new Secret(verifier), challenge };
}

/** The state: 32 random bytes, base64url. */
export function newState(random: RandomBytes = randomBytes): string {
  return random(32).toString("base64url");
}

/**
 * True only when `got` equals `expected`. Values of equal length are compared
 * with timingSafeEqual; a length mismatch refuses.
 */
export function stateMatches(got: string | undefined, expected: string): boolean {
  if (typeof got !== "string") return false;
  const a = Buffer.from(got, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The authorization URL for one consent, printed for the operator. */
export function authorizationUrl(opts: {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scope: string;
  readonly state: string;
  readonly challenge: string;
  readonly account?: string;
}): string {
  const query = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: "code",
    scope: opts.scope,
    access_type: "offline",
    prompt: "consent",
    state: opts.state,
    code_challenge: opts.challenge,
    code_challenge_method: "S256",
  });
  if (opts.account !== undefined) query.set("login_hint", opts.account);
  return `${GOOGLE_AUTH_ENDPOINT}?${query.toString()}`;
}

export type CallbackResult =
  | { readonly kind: "code"; readonly code: Secret; readonly state: string | undefined }
  | { readonly kind: "denied"; readonly state: string | undefined }
  | { readonly kind: "invalid" }
  | { readonly kind: "timeout" };

export interface CallbackListener {
  /** The address the listener is bound to. */
  readonly address: string;
  readonly redirectUri: string;
  /** Settles with the first request's outcome, or `timeout`; the listener is closed by then. */
  readonly result: Promise<CallbackResult>;
  close(): void;
}

const MAX_CALLBACK_URL_CHARS = 4096;
export const CODE = /^[A-Za-z0-9._~/+=-]{1,2048}$/;
const PAGE = "bob: the Google consent step is finished. You can close this window.\n";

/**
 * Listen on 127.0.0.1 (ephemeral port) for ONE redirect. The first request
 * decides: a GET to `/` carrying `code` and `state`, or `error`; anything else
 * is `invalid`. It is answered with a fixed page and the listener closes. No
 * request arriving within `timeoutMs` is `timeout`.
 */
export async function listenForCallback(timeoutMs: number): Promise<CallbackListener> {
  let settle!: (r: CallbackResult) => void;
  const result = new Promise<CallbackResult>((resolve) => {
    settle = resolve;
  });
  let done = false;
  const server = createServer((req, res) => {
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      connection: "close",
    });
    res.end(PAGE);
    if (done) return;
    finish(parseCallback(req.method, req.url));
  });
  server.maxHeadersCount = 32;
  server.headersTimeout = Math.min(timeoutMs, 30_000);
  server.requestTimeout = Math.min(timeoutMs, 30_000);
  const timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
  function finish(r: CallbackResult): void {
    if (done) return;
    done = true;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
    settle(r);
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const bound = server.address() as AddressInfo;
  return {
    address: bound.address,
    redirectUri: `http://127.0.0.1:${bound.port}`,
    result,
    close: () => finish({ kind: "invalid" }),
  };
}

export function parseCallback(
  method: string | undefined,
  rawUrl: string | undefined,
): CallbackResult {
  if (method !== "GET" || rawUrl === undefined || rawUrl.length > MAX_CALLBACK_URL_CHARS) {
    return { kind: "invalid" };
  }
  let url: URL;
  try {
    url = new URL(rawUrl, "http://127.0.0.1");
  } catch {
    return { kind: "invalid" };
  }
  if (url.pathname !== "/") return { kind: "invalid" };
  const state = url.searchParams.get("state") ?? undefined;
  if (url.searchParams.has("error")) return { kind: "denied", state };
  const code = url.searchParams.get("code");
  if (code === null || !CODE.test(code)) return { kind: "invalid" };
  return { kind: "code", code: new Secret(code), state };
}

export interface ExchangedTokens {
  readonly accessToken: Secret | undefined;
  readonly refreshToken: Secret | undefined;
  /**
   * Nonempty token strings in the response that fail the character check.
   * Never used for access, logged, stored or echoed: passed only to setup's
   * rollback revocation.
   */
  readonly unusable: readonly Secret[];
  /** The response's `scope`, as Google sent it. */
  readonly scope: string | undefined;
  /** Google sends it only when the access ends by itself, in whole days. */
  readonly days: number | undefined;
}

const ACCESS_TOKEN = /^[A-Za-z0-9._~+/=-]{1,4096}$/;

/**
 * Exchange an authorization code at the fixed token endpoint. Returns what was
 * minted, so the caller can revoke it; refuses a redirect and a non-200 reply.
 */
export async function exchangeCode(
  egress: GoogleEgress,
  opts: {
    readonly client: OAuthClient;
    readonly code: Secret;
    readonly verifier: Secret;
    readonly redirectUri: string;
  },
): Promise<ExchangedTokens> {
  const form = new URLSearchParams({
    code: opts.code.reveal(),
    code_verifier: opts.verifier.reveal(),
    client_id: opts.client.clientId,
    client_secret: opts.client.clientSecret.reveal(),
    redirect_uri: opts.redirectUri,
    grant_type: "authorization_code",
  });
  const response = await sendToGoogle(egress, { method: "POST", url: GOOGLE_TOKEN_ENDPOINT, form });
  if (response.status >= 300 && response.status < 400) {
    throw new GoogleAuthError("GOOGLE_REDIRECT_REFUSED");
  }
  const json = await readAuthJson(response.body);
  if (response.status !== 200 || json === undefined)
    throw new GoogleAuthError("GOOGLE_TOKEN_FAILED");
  const unusable: Secret[] = [];
  const accept = (value: unknown, shape: RegExp): Secret | undefined => {
    if (typeof value !== "string" || value === "") return undefined;
    if (shape.test(value)) return new Secret(value);
    unusable.push(new Secret(value));
    return undefined;
  };
  return {
    accessToken: accept(json.access_token, ACCESS_TOKEN),
    refreshToken: accept(json.refresh_token, REFRESH_TOKEN),
    unusable,
    scope: typeof json.scope === "string" ? json.scope : undefined,
    // Google sends this only when the access ends by itself, in seconds.
    days:
      typeof json.refresh_token_expires_in === "number"
        ? Math.round(json.refresh_token_expires_in / 86_400)
        : undefined,
  };
}
