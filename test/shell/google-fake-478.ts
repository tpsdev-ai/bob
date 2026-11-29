// bob#478 stage 1: the fake Google transport and grant fixtures the broker tests
// share. No network: every "Google" reply is scripted here.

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
    version: 1,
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
  opts: { subject?: string; body?: string } = {},
) {
  return {
    id,
    threadId: `t${id}`,
    labelIds,
    payload: {
      mimeType: "text/plain",
      filename: "",
      headers: [
        { name: "From", value: "sender-a@example.net" },
        { name: "Subject", value: opts.subject ?? `subject of ${id}` },
      ],
      body: {
        size: (opts.body ?? `body of ${id}`).length,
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
