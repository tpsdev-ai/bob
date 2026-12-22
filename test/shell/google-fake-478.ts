// bob#478 stage 1: the fake Google transport and grant fixtures the broker tests
// share. No network: every "Google" reply is scripted here.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrokerReceipt } from "../../src/shell/google-broker/journal.js";
import type { GooglePolicy } from "../../src/shell/google-broker/policy.js";
import type { TurnOrigin } from "../../src/shell/turn-origin.js";

export const AGENT = "agent-a";
export const HUMAN = "111111111111111111";
export const DM = "222222222222222222";
export const ACCOUNT = "agent-a@example.com";
export const USER_LABEL_ID = "Label_4242";
export const OWN_CALENDAR = "agent-a@example.com";
export const SHARED_CALENDAR = "team-share@group.calendar.google.com";

export function basePolicy(over: Partial<Record<keyof GooglePolicy, unknown>> = {}): GooglePolicy {
  return {
    version: 2,
    status: "active",
    issuer: "operator-a",
    agent: AGENT,
    account: ACCOUNT,
    principalId: HUMAN,
    dmChannelId: DM,
    operations: [
      "messages.list",
      "threads.list",
      "messages.get",
      "threads.get",
      "events.list",
      "events.get",
    ],
    calendars: [
      { id: OWN_CALENDAR, role: "own", accessRole: "owner", deleted: false },
      { id: SHARED_CALENDAR, role: "share", accessRole: "reader", deleted: false },
    ],
    labels: [{ id: USER_LABEL_ID, name: "Receipts" }],
    fields: ["from", "to", "subject", "date", "body", "summary", "start", "end"],
    expiresAt: "2099-01-01T00:00:00Z",
    revision: 1,
    limits: { task: {}, daily: { requests: 1000, items: 10_000, decodedBytes: 64 * 1024 * 1024 } },
    lanModelPins: ["192.168.1.20"],
    ...over,
  } as GooglePolicy;
}

export interface FakeReply {
  status?: number;
  json?: unknown;
  /** A raw body; when set, `json` is ignored. */
  body?: AsyncIterable<Uint8Array>;
}

export interface SeenRequest {
  method: string;
  url: URL;
  redirect: string;
}

/** A scripted transport per service. Every request is recorded, in order. */
export function fakeGoogle(reply: (req: SeenRequest) => FakeReply | Promise<FakeReply>) {
  const seen: SeenRequest[] = [];
  let builds = 0;
  const transport = () => {
    builds += 1;
    return {
      async request(input: { method: "GET"; url: string; redirect: "error" }) {
        const req = { method: input.method, url: new URL(input.url), redirect: input.redirect };
        seen.push(req);
        const r = await reply(req);
        const body =
          r.body ??
          (async function* () {
            // An explicit null is sent as null; only a missing body defaults to {}.
            yield new TextEncoder().encode(JSON.stringify(r.json === undefined ? {} : r.json));
          })();
        return { status: r.status ?? 200, body };
      },
    };
  };
  return {
    services: { gmail: transport, calendar: transport },
    seen,
    builds: () => builds,
  };
}

/** A receipt store the test can take down and bring back. */
export function memoryReceipts(
  identity = "bob-google-broker",
  // Runs before each write (it may wait, or throw to fail the write).
  hook?: (receipt: BrokerReceipt) => void | Promise<void>,
) {
  const written: BrokerReceipt[] = [];
  const state = { down: false, failKinds: new Set<string>() };
  return {
    store: {
      identity,
      async write(receipt: BrokerReceipt) {
        if (hook !== undefined) await hook(receipt);
        if (state.down || state.failKinds.has(receipt.kind)) throw new Error("receipt store down");
        written.push(receipt);
      },
    },
    written,
    state,
  };
}

/** A TurnAdmission double: the bound origin and the live token, set by the test. */
export function admissionDouble(origin: TurnOrigin | undefined, token: object | undefined = {}) {
  const live = { origin, token };
  return {
    live,
    admission: {
      readAdmittedOrigin: () => (live.origin === undefined ? undefined : { ...live.origin }),
      activeAdmission: () => live.token,
    },
  };
}

export const dmOrigin = (over: Partial<{ channelId: string; principalId: string }> = {}) =>
  ({ kind: "discord-dm", channelId: DM, principalId: HUMAN, ...over }) as TurnOrigin;

export const b64url = (text: string | Buffer) =>
  (typeof text === "string" ? Buffer.from(text, "utf8") : text).toString("base64url");

export function gmailMessage(
  id: string,
  labelIds: string[],
  opts: { subject?: string; body?: string; threadId?: string } = {},
) {
  return {
    id,
    threadId: opts.threadId ?? `t${id}`,
    labelIds,
    payload: {
      mimeType: "text/plain",
      filename: "",
      headers: [
        { name: "From", value: "sender-a@example.net" },
        { name: "Subject", value: opts.subject ?? `subject of ${id}` },
      ],
      body: {
        size: Buffer.byteLength(opts.body ?? `body of ${id}`, "utf8"),
        data: b64url(opts.body ?? `body of ${id}`),
      },
    },
  };
}

export const listOp = (
  query: Record<string, unknown>,
  which: "messages" | "threads" = "messages",
) => ({
  method: "GET",
  path: `/gmail/v1/users/me/${which}`,
  query: query as Record<string, string>,
});
export const getOp = (
  handle: string,
  query: Record<string, unknown> = { format: "full" },
  which: "messages" | "threads" = "messages",
) => ({
  method: "GET",
  path: `/gmail/v1/users/me/${which}/${handle}`,
  query: query as Record<string, string>,
});
export const eventsListOp = (calendar: string, query: Record<string, unknown> = {}) => ({
  method: "GET",
  path: `/calendar/v3/calendars/${calendar}/events`,
  query: {
    timeMin: "2026-11-01T00:00:00Z",
    timeMax: "2026-11-08T00:00:00Z",
    ...query,
  } as Record<string, string>,
});

// bob#478 stage 2: the fake `fetch` behind the production transport, and the
// Desktop client file. Requests and replies follow Google's documented shapes;
// nothing here reaches a network.

export interface SeenFetch {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
  readonly redirect: string;
  readonly initKeys: readonly string[];
}

/** A scripted GoogleEgress: every fetch is recorded; `env` is what the proxy check reads. */
export function fakeEgress(
  reply: (req: SeenFetch) => FakeReply | Promise<FakeReply>,
  env: Record<string, string | undefined> = {},
) {
  const seen: SeenFetch[] = [];
  const egress = {
    env: () => env,
    fetch: async (
      url: string,
      init: {
        method: string;
        headers: Readonly<Record<string, string>>;
        body?: string;
        redirect: string;
      },
    ) => {
      const req: SeenFetch = {
        url,
        method: init.method,
        headers: { ...init.headers },
        body: init.body,
        redirect: init.redirect,
        initKeys: Object.keys(init).sort(),
      };
      seen.push(req);
      const r = await reply(req);
      // fetch with redirect "error" rejects on a redirect status (301, 302, 303,
      // 307 or 308); another 3xx, such as 304, resolves and reaches the callers'
      // status checks.
      const status = r.status ?? 200;
      if (FETCH_REDIRECT_STATUSES.includes(status) && init.redirect === "error") {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: new Error("unexpected redirect"),
        });
      }
      const body =
        r.body ??
        (async function* () {
          yield new TextEncoder().encode(JSON.stringify(r.json === undefined ? {} : r.json));
        })();
      return { status, body };
    },
  };
  return { egress, seen, env };
}

/** The statuses fetch rejects under redirect "error" (the Fetch standard's redirect statuses). */
export const FETCH_REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const CLIENT_ID = "client-a.apps.example.com";
export const CLIENT_SECRET = "client-secret-a";

/** The form fields of a recorded POST. */
export const formOf = (req: SeenFetch): Record<string, string> =>
  Object.fromEntries(new URLSearchParams(req.body ?? ""));

/** Write `<hostRoot>/google/oauth-client.json` (mode 0600), the Desktop client's `installed` form. */
export function writeOAuthClient(hostRoot: string, client?: unknown): string {
  const dir = join(hostRoot, "google");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, "oauth-client.json");
  writeFileSync(
    path,
    JSON.stringify(
      client ?? {
        installed: {
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
          auth_uri: "https://accounts.google.com/o/oauth2/auth",
          token_uri: TOKEN_URL,
          redirect_uris: ["http://localhost"],
        },
      },
    ),
    { mode: 0o600 },
  );
  chmodSync(path, 0o600);
  return path;
}
