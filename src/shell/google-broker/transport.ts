// bob#478 stage 2: every request bob sends to Google goes through sendToGoogle.
// Per request, before any request is made, it refuses while a proxy variable
// is set in the process (the provenance guard's variables and presence rule),
// and refuses any URL other than the two fixed OAuth endpoints (token and
// revoke) or a path under the allowed API origins; it never follows a
// redirect, and it hands the body back as a stream so the caller's bounded
// read applies. The broker's transport adds the Authorization header here and
// nowhere else. Errors carry a fixed code and message, never provider text.

import { PROXY_VARIABLES } from "../provenance-guard.js";
import type { BrokerTransport, TransportResponse } from "./dispatch.js";
import type { Secret } from "./keychain.js";

export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
/** The API origins a bearer token may be sent to (dispatch.ts builds URLs on these). */
const API_ORIGINS = Object.freeze(["https://gmail.googleapis.com", "https://www.googleapis.com"]);
export const GOOGLE_REQUEST_TIMEOUT_MS = 30_000;
/** The most bytes read from a token or revoke response before it is parsed. */
export const AUTH_RESPONSE_LIMIT_BYTES = 64 * 1024;

const MESSAGES = Object.freeze({
  GOOGLE_TRANSPORT_PROXY_REFUSED:
    "a proxy variable (HTTP_PROXY, HTTPS_PROXY or ALL_PROXY, in either case) is set in this process; bob sends no Google request while one is set",
  GOOGLE_ENDPOINT_REFUSED:
    "the request's URL, method, redirect setting or bearer placement is not allowed",
  GOOGLE_REQUEST_FAILED: "the request to Google failed",
  GOOGLE_REDIRECT_REFUSED: "Google answered with a redirect, which bob does not follow",
  GOOGLE_REAUTH_REQUIRED: "Google gives no access with the stored credential; sign in again",
  GOOGLE_TOKEN_FAILED: "the Google token request failed or returned no usable access token",
  GOOGLE_CLIENT_INVALID: "the OAuth client file is missing or invalid",
  GRANT_STALE: "the agent's Google grant has changed or ended",
});
export type GoogleAuthCode = keyof typeof MESSAGES;

/** A Google credential or transport refusal: a fixed code and its fixed message. */
export class GoogleAuthError extends Error {
  readonly code: GoogleAuthCode;
  constructor(code: GoogleAuthCode) {
    super(`${code}: ${MESSAGES[code]}`);
    this.name = "GoogleAuthError";
    this.code = code;
  }
}

/** The fetch bob's Google requests use (an injected seam; production passes the global fetch). */
export type GoogleFetch = (
  url: string,
  init: {
    readonly method: "GET" | "POST";
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly redirect: "error";
    readonly signal: AbortSignal;
  },
) => Promise<{ readonly status: number; readonly body: AsyncIterable<Uint8Array> | null }>;

export interface GoogleEgress {
  readonly fetch: GoogleFetch;
  /** The environment the proxy check reads, on every request (default process.env). */
  readonly env?: () => Readonly<Record<string, string | undefined>>;
  /** Each request's deadline in milliseconds (default GOOGLE_REQUEST_TIMEOUT_MS; tests shorten it). */
  readonly timeoutMs?: number;
}

/** The global fetch, as a GoogleFetch. */
export const globalGoogleFetch: GoogleFetch = (url, init) =>
  fetch(url, init) as unknown as ReturnType<GoogleFetch>;

function errorText(err: unknown): string {
  try {
    const e = err as { message?: unknown; code?: unknown; cause?: { message?: unknown } } | null;
    return `${String(e?.message ?? "")} ${String(e?.code ?? "")} ${String(e?.cause?.message ?? "")}`;
  } catch {
    return "";
  }
}

function isApiUrl(url: string): boolean {
  return API_ORIGINS.some((origin) => url.startsWith(`${origin}/`));
}

/** Refuse in this process while a proxy variable is set (the guard's variables and presence rule). */
export function refuseProxy(egress: GoogleEgress): void {
  const env = (egress.env ?? (() => process.env))();
  if (PROXY_VARIABLES.some((name) => env[name] !== undefined)) {
    throw new GoogleAuthError("GOOGLE_TRANSPORT_PROXY_REFUSED");
  }
}

/**
 * Send one request to Google. Refuses before any request while a proxy
 * variable is set, for a URL other than the token or revoke endpoint or an API
 * origin, and for a bearer token bound anywhere but an API origin.
 */
export async function sendToGoogle(
  egress: GoogleEgress,
  request: {
    readonly method: "GET" | "POST";
    readonly url: string;
    readonly bearer?: Secret;
    readonly form?: URLSearchParams;
  },
): Promise<TransportResponse> {
  refuseProxy(egress);
  const api = isApiUrl(request.url);
  const auth = request.url === GOOGLE_TOKEN_ENDPOINT || request.url === GOOGLE_REVOKE_ENDPOINT;
  if ((!api && !auth) || (request.bearer !== undefined && !api)) {
    throw new GoogleAuthError("GOOGLE_ENDPOINT_REFUSED");
  }
  const headers: Record<string, string> = { accept: "application/json" };
  if (request.bearer !== undefined) headers.authorization = `Bearer ${request.bearer.reveal()}`;
  if (request.form !== undefined) headers["content-type"] = "application/x-www-form-urlencoded";
  try {
    const response = await egress.fetch(request.url, {
      method: request.method,
      headers,
      ...(request.form !== undefined ? { body: request.form.toString() } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(egress.timeoutMs ?? GOOGLE_REQUEST_TIMEOUT_MS),
    });
    return { status: response.status, body: response.body };
  } catch (err) {
    // fetch with redirect "error" REJECTS on a redirect status (301, 302, 303,
    // 307 or 308); another 3xx, such as 304, resolves and reaches the callers'
    // status checks. bun names the rejection UnexpectedRedirect, node
    // "unexpected redirect" in the cause. The same test as the model transport's (src/shell/session.ts).
    if (/redirect/i.test(errorText(err))) throw new GoogleAuthError("GOOGLE_REDIRECT_REFUSED");
    throw new GoogleAuthError("GOOGLE_REQUEST_FAILED");
  }
}

/** Read a token or revoke response, bounded, and parse it; undefined when it is too large or not JSON. */
export async function readAuthJson(
  body: AsyncIterable<Uint8Array> | null,
): Promise<Record<string, unknown> | undefined> {
  if (body === null) return undefined;
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of body) {
      total += chunk.byteLength;
      if (total > AUTH_RESPONSE_LIMIT_BYTES) return undefined;
      chunks.push(Buffer.from(chunk));
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A service's broker transport: each request asks `accessToken` for a token
 * (which re-reads the policy) and sends one GET with the bearer header added
 * here. The input keeps exactly method, URL and redirect: no caller supplies a
 * header. A request without a token fails as GRANT_STALE when the grant is why, and as
 * GOOGLE_TOKEN_FAILED otherwise. `refused` is called after a 401.
 */
export function bearerTransport(
  egress: GoogleEgress,
  accessToken: () => Promise<Secret>,
  refused: () => void = () => {},
): BrokerTransport {
  return {
    async request(input) {
      if (input.method !== "GET" || input.redirect !== "error" || !isApiUrl(input.url)) {
        throw new GoogleAuthError("GOOGLE_ENDPOINT_REFUSED");
      }
      const bearer = await accessToken().catch((err: unknown) => {
        const lost = err instanceof GoogleAuthError && err.code === "GRANT_STALE";
        throw new GoogleAuthError(lost ? "GRANT_STALE" : "GOOGLE_TOKEN_FAILED");
      });
      const response = await sendToGoogle(egress, { method: "GET", url: input.url, bearer });
      if (response.status === 401) refused();
      return response;
    },
  };
}
