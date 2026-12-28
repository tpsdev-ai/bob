// bob#478: authorizeAndDispatch, the broker's internal transport step.
//
// A test-time scan of src/ (test/shell/google-broker-imports-478.test.ts), a
// review guard and not a runtime boundary, flags direct import syntax that
// reaches this module from a source file other than the broker core (core.ts)
// and the setup-only module (stage 2). Indirect loading, such as an aliased
// `require` or `createRequire`, is outside the scan. It takes no
// origin: authority is decided before it is called. It alone builds a service
// transport, validates the provider request again, refuses redirects, and stops
// reading a response once it passes 1 MiB, before any parse.

import { METADATA_HEADERS, type ProbeOperationName } from "./operations.js";
import { RESERVED_LABEL_IDS, type ReadOperationName } from "./policy.js";

export const RESPONSE_LIMIT_BYTES = 1024 * 1024;

export type GoogleService = "gmail" | "calendar";

export interface TransportResponse {
  readonly status: number;
  readonly body: AsyncIterable<Uint8Array> | null;
}

/** A Google transport. Stage 1 has only injected fakes. */
export interface BrokerTransport {
  request(input: {
    readonly method: "GET";
    readonly url: string;
    readonly redirect: "error";
  }): Promise<TransportResponse>;
}

/** Each service's transport builder. A service with none is missing. */
export type BrokerServices = Readonly<Partial<Record<GoogleService, () => BrokerTransport>>>;

/** A provider-level request: provider IDs in the path, the exact query sent. */
export interface ProviderRequest {
  readonly name: ReadOperationName | ProbeOperationName;
  readonly path: string;
  readonly query: ReadonlyArray<readonly [string, string]>;
}

export type DispatchOutcome =
  | { readonly kind: "ok"; readonly json: unknown; readonly bytes: number }
  | {
      readonly kind: "denied";
      readonly code:
        | "INVALID_REQUEST"
        | "GRANT_STALE"
        | "SERVICE_UNAVAILABLE"
        | "REDIRECT_REFUSED"
        | "RESPONSE_TOO_LARGE"
        | "MALFORMED_RESPONSE";
    }
  | { readonly kind: "failed"; readonly status: number; readonly retryable: boolean };

const ORIGINS: Readonly<Record<GoogleService, string>> = Object.freeze({
  gmail: "https://gmail.googleapis.com",
  calendar: "https://www.googleapis.com",
});

const ID = "[A-Za-z0-9_-]{1,256}";
const EVENT_ID = "[A-Za-z0-9_-]{1,1024}";
const CAL = "[A-Za-z0-9._%#+-]{1,512}";

interface Shape {
  readonly service: GoogleService;
  readonly path: RegExp;
  readonly keys: readonly string[];
  readonly fixed?: Readonly<Record<string, string>>;
  readonly repeated?: readonly string[];
}

const SHAPES: Readonly<Record<ProviderRequest["name"], Shape>> = Object.freeze({
  "messages.list": {
    service: "gmail",
    path: /^\/gmail\/v1\/users\/me\/messages$/,
    keys: ["q", "maxResults", "labelIds", "includeSpamTrash", "pageToken"],
    fixed: { includeSpamTrash: "false" },
    repeated: ["labelIds"],
  },
  "threads.list": {
    service: "gmail",
    path: /^\/gmail\/v1\/users\/me\/threads$/,
    keys: ["q", "maxResults", "labelIds", "includeSpamTrash", "pageToken"],
    fixed: { includeSpamTrash: "false" },
    repeated: ["labelIds"],
  },
  "messages.get": {
    service: "gmail",
    path: new RegExp(`^/gmail/v1/users/me/messages/${ID}$`),
    keys: ["format", "metadataHeaders"],
    repeated: ["metadataHeaders"],
  },
  "threads.get": {
    service: "gmail",
    path: new RegExp(`^/gmail/v1/users/me/threads/${ID}$`),
    keys: ["format", "metadataHeaders"],
    repeated: ["metadataHeaders"],
  },
  "events.list": {
    service: "calendar",
    path: new RegExp(`^/calendar/v3/calendars/${CAL}/events$`),
    keys: ["timeMin", "timeMax", "singleEvents", "orderBy", "maxResults", "pageToken"],
    fixed: { singleEvents: "true", orderBy: "startTime" },
  },
  "events.get": {
    service: "calendar",
    path: new RegExp(`^/calendar/v3/calendars/${CAL}/events/${EVENT_ID}$`),
    keys: [],
  },
  "users.getProfile": { service: "gmail", path: /^\/gmail\/v1\/users\/me\/profile$/, keys: [] },
  "users.labels.list": { service: "gmail", path: /^\/gmail\/v1\/users\/me\/labels$/, keys: [] },
  "calendarList.get": {
    service: "calendar",
    path: new RegExp(`^/calendar/v3/users/me/calendarList/${CAL}$`),
    keys: [],
  },
});

/** The service an operation needs. */
export function serviceFor(name: ProviderRequest["name"]): GoogleService {
  return SHAPES[name].service;
}

/** True when the provider request matches its operation's exact shape. */
export function providerRequestValid(request: ProviderRequest): boolean {
  const shape = Object.hasOwn(SHAPES, request.name) ? SHAPES[request.name] : undefined;
  if (shape === undefined || !shape.path.test(request.path)) return false;
  const seen = new Set<string>();
  for (const [key, value] of request.query) {
    if (!shape.keys.includes(key) || typeof value !== "string") return false;
    if (seen.has(key) && !shape.repeated?.includes(key)) return false;
    seen.add(key);
    const fixed = shape.fixed?.[key];
    if (fixed !== undefined && value !== fixed) return false;
    if (key === "labelIds" && RESERVED_LABEL_IDS.includes(value.toUpperCase())) return false;
    if (key === "format" && value !== "metadata" && value !== "full") return false;
    if (key === "metadataHeaders" && !METADATA_HEADERS.includes(value)) return false;
  }
  for (const key of Object.keys(shape.fixed ?? {})) if (!seen.has(key)) return false;
  if (seen.has("metadataHeaders")) {
    const format = request.query.find(([k]) => k === "format")?.[1];
    if (format !== "metadata") return false;
  }
  return true;
}

async function readLimited(
  body: AsyncIterable<Uint8Array>,
): Promise<{ ok: true; bytes: Buffer } | { ok: false }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    // Returning from the loop at the limit closes the stream before any parse.
    if (total > RESPONSE_LIMIT_BYTES) return { ok: false };
    chunks.push(Buffer.from(chunk));
  }
  return { ok: true, bytes: Buffer.concat(chunks, total) };
}

/** Build the service's transport and send one validated GET, refusing redirects. */
export async function authorizeAndDispatch(
  services: BrokerServices,
  request: ProviderRequest,
): Promise<DispatchOutcome> {
  if (!providerRequestValid(request)) return { kind: "denied", code: "INVALID_REQUEST" };
  const service = serviceFor(request.name);
  const build = services[service];
  if (typeof build !== "function") return { kind: "denied", code: "SERVICE_UNAVAILABLE" };
  const search = new URLSearchParams();
  for (const [key, value] of request.query) search.append(key, value);
  const qs = search.toString();
  const url = `${ORIGINS[service]}${request.path}${qs === "" ? "" : `?${qs}`}`;
  let response: TransportResponse;
  try {
    response = await build().request({ method: "GET", url, redirect: "error" });
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    // bearerTransport's codes for a request without a token: refused, never retried.
    if (code === "GRANT_STALE") return { kind: "denied", code };
    if (code === "GOOGLE_TOKEN_FAILED") return { kind: "denied", code: "SERVICE_UNAVAILABLE" };
    // The production transport reports a redirect as GOOGLE_REDIRECT_REFUSED
    // (fetch with redirect "error" rejects on 301, 302, 303, 307 or 308):
    // refused, never retried.
    if (code === "GOOGLE_REDIRECT_REFUSED") {
      return { kind: "denied", code: "REDIRECT_REFUSED" };
    }
    return { kind: "failed", status: 0, retryable: true };
  }
  // A 3xx that fetch resolves (such as 304) is refused here too.
  if (response.status >= 300 && response.status < 400) {
    return { kind: "denied", code: "REDIRECT_REFUSED" };
  }
  // Google refuses the token itself, for example after access was withdrawn there.
  if (response.status === 401) return { kind: "denied", code: "SERVICE_UNAVAILABLE" };
  if (response.status < 200 || response.status >= 300) {
    return {
      kind: "failed",
      status: response.status,
      retryable: response.status === 429 || response.status >= 500,
    };
  }
  if (response.body === null) return { kind: "denied", code: "MALFORMED_RESPONSE" };
  let read: Awaited<ReturnType<typeof readLimited>>;
  try {
    read = await readLimited(response.body);
  } catch {
    return { kind: "failed", status: 0, retryable: true };
  }
  if (!read.ok) return { kind: "denied", code: "RESPONSE_TOO_LARGE" };
  try {
    return { kind: "ok", json: JSON.parse(read.bytes.toString("utf8")), bytes: read.bytes.length };
  } catch {
    return { kind: "denied", code: "MALFORMED_RESPONSE" };
  }
}
