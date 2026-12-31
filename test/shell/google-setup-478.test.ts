// bob#478 stage 2: `bob google setup` and its setup closure, on a fake Google
// `fetch` and an in-memory keychain. The browser is played by the test: it
// reads the printed authorization URL and sends one real HTTP request to the
// loopback listener. The policy, its lock and the client file are real files.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlairHttpClient } from "../../src/capabilities/flair/client.js";
import {
  admittedDispatch,
  closeGoogleGrant,
  openGoogleGrant,
} from "../../src/shell/google-broker/core.js";
import {
  accessTokenFor,
  clearCachedTokens,
  googleBrokerServices,
  googleClientPath,
} from "../../src/shell/google-broker/credentials.js";
import { RESPONSE_LIMIT_BYTES } from "../../src/shell/google-broker/dispatch.js";
import {
  GoogleKeychainError,
  ITEM_NOT_FOUND_EXIT,
  memoryKeychain,
  openLoginKeychain,
  Secret,
  SecurityKeychain,
  type SecurityRun,
} from "../../src/shell/google-broker/keychain.js";
import {
  authorizationUrl,
  GOOGLE_AUTH_ENDPOINT,
  GOOGLE_SCOPES,
  listenForCallback,
} from "../../src/shell/google-broker/oauth.js";
import { PROBE_OPERATIONS } from "../../src/shell/google-broker/operations.js";
import {
  googleLifecycleLockPath,
  googlePolicyDir,
  googlePolicyPath,
  READ_OPERATIONS,
  readGooglePolicy,
  writeGooglePolicy,
} from "../../src/shell/google-broker/policy.js";
import {
  flairReceiptStore,
  RECEIPT_WRITE_TIMEOUT_MS,
  receiptRecordId,
} from "../../src/shell/google-broker/receipts.js";
import { revokeGoogleGrant } from "../../src/shell/google-broker/revoke.js";
import {
  createSetupClosure,
  runGoogleSetup,
  type SetupProbeRequest,
} from "../../src/shell/google-broker/setup.js";
import { entryPresent } from "../../src/shell/google-broker/store.js";
import { productionGoogleIo, runGoogleCommand } from "../../src/shell/google-command.js";
import {
  ACCOUNT,
  AGENT,
  admissionDouble,
  basePolicy,
  CLIENT_ID,
  CLIENT_SECRET,
  type FakeReply,
  fakeEgress,
  fakeGoogle,
  formOf,
  listOp,
  memoryReceipts,
  OWN_CALENDAR,
  REVOKE_URL,
  type SeenFetch,
  SHARED_CALENDAR,
  TOKEN_URL,
  talkOrigin,
  USER_LABEL_ID,
  writeOAuthClient,
} from "./google-fake-478.js";

let hostRoot: string;

beforeEach(() => {
  hostRoot = mkdtempSync(join(tmpdir(), "bob-478-setup-"));
  clearCachedTokens(AGENT);
});

afterEach(() => {
  clearCachedTokens(AGENT);
  rmSync(hostRoot, { recursive: true, force: true });
});

const now = () => new Date("2026-11-01T12:00:00Z");
const PROFILE = "/gmail/v1/users/me/profile";
const LABELS = "/gmail/v1/users/me/labels";
const calendarPath = (id: string) => `/calendar/v3/users/me/calendarList/${encodeURIComponent(id)}`;

function grantRequest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    issuer: "operator-a",
    agent: AGENT,
    account: ACCOUNT,
    operations: [
      "messages.list",
      "threads.list",
      "messages.get",
      "threads.get",
      "events.list",
      "events.get",
    ],
    calendars: [
      { id: OWN_CALENDAR, role: "own" },
      { id: SHARED_CALENDAR, role: "share" },
    ],
    labels: ["Receipts"],
    fields: ["from", "to", "subject", "date", "body", "summary", "start", "end"],
    limits: { task: {}, daily: { requests: 1000, items: 10_000, decodedBytes: 64 * 1024 * 1024 } },
    lanModelPins: ["192.168.1.20"],
    ...over,
  };
}

interface GoogleOver {
  exchange?: (form: Record<string, string>, service: "gmail" | "calendar") => FakeReply;
  revoke?: (token: string) => FakeReply | Promise<FakeReply>;
  profile?: () => FakeReply | Promise<FakeReply>;
  labels?: () => FakeReply;
  calendar?: (id: string) => FakeReply | Promise<FakeReply>;
  /** calendarList.get("primary"): by default the grant's account. */
  primary?: () => FakeReply | Promise<FakeReply>;
}

/** Google, faked for setup: the token endpoint exchanges the code the browser was handed. */
function setupGoogle(over: GoogleOver = {}, env: Record<string, string | undefined> = {}) {
  const consents = new Map<string, "gmail" | "calendar">();
  const g = fakeEgress(async (req: SeenFetch): Promise<FakeReply> => {
    if (req.url === TOKEN_URL) {
      const form = formOf(req);
      const service = consents.get(form.code ?? "") ?? "gmail";
      if (over.exchange !== undefined) return over.exchange(form, service);
      return {
        json: {
          access_token: `ya29.${service}-access`,
          refresh_token: `1//${service}-refresh`,
          expires_in: 3599,
          scope: GOOGLE_SCOPES[service],
          token_type: "Bearer",
        },
      };
    }
    if (req.url === REVOKE_URL) return over.revoke?.(formOf(req).token ?? "") ?? { status: 200 };
    const path = new URL(req.url).pathname;
    if (path === PROFILE) {
      return (
        over.profile?.() ?? {
          json: {
            emailAddress: ACCOUNT,
            messagesTotal: 4321,
            threadsTotal: 321,
            historyId: "98765",
          },
        }
      );
    }
    if (path === LABELS) {
      return (
        over.labels?.() ?? {
          json: {
            labels: [
              { id: "INBOX", name: "INBOX", type: "system" },
              { id: "SENT", name: "SENT", type: "system" },
              { id: USER_LABEL_ID, name: "Receipts", type: "user" },
            ],
          },
        }
      );
    }
    if (path.startsWith("/calendar/v3/users/me/calendarList/")) {
      const id = decodeURIComponent(path.slice("/calendar/v3/users/me/calendarList/".length));
      if (id === "primary") {
        return over.primary?.() ?? { json: { id: ACCOUNT, accessRole: "owner", primary: true } };
      }
      return (
        over.calendar?.(id) ?? {
          json: {
            id,
            accessRole: id === OWN_CALENDAR ? "owner" : "reader",
            summary: "a private summary",
          },
        }
      );
    }
    if (path === "/gmail/v1/users/me/messages")
      return { json: { messages: [{ id: "m1" }], resultSizeEstimate: 1 } };
    return { status: 404, json: {} };
  }, env);
  return { ...g, consents };
}

/** One real GET to the loopback listener, as a browser following the redirect. */
function browse(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = get(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.setTimeout(5_000, () => req.destroy(new Error("browse timed out")));
  });
}

type Act = (auth: URL, code: string) => string | undefined;

/**
 * The operator's terminal: records each line, and for each printed
 * authorization URL plays the browser (by default: consent, then the redirect
 * with the right state and a code).
 */
function terminal(consents: Map<string, "gmail" | "calendar">, act?: Act) {
  const lines: string[] = [];
  const urls: URL[] = [];
  const out = (line: string) => {
    lines.push(line);
    if (!line.startsWith(GOOGLE_AUTH_ENDPOINT)) return;
    const auth = new URL(line);
    urls.push(auth);
    const scope = auth.searchParams.get("scope") ?? "";
    const service = scope === GOOGLE_SCOPES.calendar ? "calendar" : "gmail";
    const code = `code-${service}-${consents.size + 1}`;
    consents.set(code, service);
    const redirect = auth.searchParams.get("redirect_uri") ?? "";
    const target =
      act?.(auth, code) ??
      `${redirect}/?state=${encodeURIComponent(auth.searchParams.get("state") ?? "")}&code=${code}&scope=${encodeURIComponent(scope)}`;
    setTimeout(() => {
      browse(target).catch(() => {
        // a listener that already closed refuses the connection; setup reports it
      });
    }, 0);
  };
  return { lines, urls, out };
}

function writeGrant(over: Record<string, unknown> = {}): string {
  const path = join(hostRoot, "grant-request.json");
  writeFileSync(path, JSON.stringify(grantRequest(over)));
  return path;
}

async function drive(
  opts: {
    google?: ReturnType<typeof setupGoogle>;
    keychain?: ReturnType<typeof memoryKeychain>;
    receipts?: ReturnType<typeof memoryReceipts>;
    grant?: Record<string, unknown>;
    act?: Act;
    consentTimeoutMs?: number;
    writePolicy?: (hostRoot: string, policy: never) => string;
    client?: unknown;
    /** Output that throws for the lines it matches (a closed pipe). */
    outThrows?: (line: string) => boolean;
  } = {},
) {
  writeOAuthClient(hostRoot, opts.client);
  const google = opts.google ?? setupGoogle();
  const keychain = opts.keychain ?? memoryKeychain();
  const receipts = opts.receipts ?? memoryReceipts("operator-a");
  const term = terminal(google.consents, opts.act);
  const code = await runGoogleSetup({
    hostRoot,
    agent: AGENT,
    grantPath: writeGrant(opts.grant),
    keychain: keychain.store,
    egress: google.egress,
    receipts: () => receipts.store,
    out: (line: string) => {
      term.out(line);
      if (opts.outThrows?.(line)) throw new Error("output closed");
    },
    consentTimeoutMs: opts.consentTimeoutMs ?? 5_000,
    ...(opts.writePolicy !== undefined ? { writePolicy: opts.writePolicy } : {}),
  });
  return { code, google, keychain, receipts, ...term, text: term.lines.join("\n") };
}

const apiPaths = (seen: readonly SeenFetch[]) =>
  seen.map((s) =>
    s.url === TOKEN_URL
      ? `token:${formOf(s).grant_type}`
      : s.url === REVOKE_URL
        ? "revoke"
        : new URL(s.url).pathname,
  );

/** A Memory PUT body parsed, or null when it is not a JSON object. */
function parsedOrNull(body: string | undefined): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(body ?? "");
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The seam fake's Flair reply. It models metadata typing for this PR's
 * untagged receipt PUTs, where Flair's Memory.metadata is a String field: a
 * Memory PUT whose metadata is present and not a string gets a fixed 400; a
 * non-JSON string is accepted.
 */
async function flairMemoryFakeReply(
  url: string,
  init: { method: string; body?: string },
): Promise<{ ok: boolean; status: number; text(): Promise<string> }> {
  if (init.method === "PUT" && new URL(url).pathname.startsWith("/Memory/")) {
    const body = parsedOrNull(init.body);
    if (body !== null && "metadata" in body && typeof body.metadata !== "string") {
      return { ok: false, status: 400, text: async () => "metadata must be a string" };
    }
  }
  return { ok: true, status: 200, text: async () => "{}" };
}

describe("bob#478 stage 2 — bob google setup", () => {
  it("a full fake setup: gmail consent, getProfile, labels, calendar consent, one calendarList.get per calendar, both keychain entries, then the policy", async () => {
    const r = await drive();
    expect(r.code, r.text).toBe(0);
    expect(apiPaths(r.google.seen)).toEqual([
      "token:authorization_code",
      PROFILE,
      LABELS,
      "token:authorization_code",
      calendarPath("primary"),
      calendarPath(OWN_CALENDAR),
      calendarPath(SHARED_CALENDAR),
    ]);
    expect(r.keychain.entries.get(`bob/${AGENT}/gmail`)?.reveal()).toBe("1//gmail-refresh");
    expect(r.keychain.entries.get(`bob/${AGENT}/calendar`)?.reveal()).toBe("1//calendar-refresh");
    const policy = readGooglePolicy(hostRoot, AGENT);
    expect([policy?.status, policy?.revision, policy?.version]).toEqual(["active", 1, 4]);
    expect(policy?.labels).toEqual([{ id: USER_LABEL_ID, name: "Receipts" }]);
    expect(policy?.calendars).toEqual([
      { id: OWN_CALENDAR, role: "own", accessRole: "owner", deleted: false },
      { id: SHARED_CALENDAR, role: "share", accessRole: "reader", deleted: false },
    ]);
    // Output: match yes/no, counts and the policy path; no address, label or calendar ID, no profile counts.
    expect(r.lines).toContain("  account matches the grant: yes");
    expect(r.lines).toContain("  calendar account matches the grant: yes");
    expect(r.lines).toContain("  labels resolved: 1");
    expect(r.lines).toContain("  calendars verified: 2");
    expect(r.text).toContain(googlePolicyPath(hostRoot, AGENT));
    for (const hidden of [
      ACCOUNT,
      USER_LABEL_ID,
      SHARED_CALENDAR,
      "4321",
      "98765",
      "a private summary",
    ]) {
      expect(r.text).not.toContain(hidden);
    }
    // Receipts: an intent and a result per probe, under the operator, content-free.
    expect(r.receipts.written.map((x) => `${x.kind}:${x.operation}:${x.status ?? ""}`)).toEqual([
      "intent:users.getProfile:",
      "result:users.getProfile:ok",
      "intent:users.labels.list:",
      "result:users.labels.list:ok",
      "intent:calendarList.get:",
      "result:calendarList.get:ok",
      "intent:calendarList.get:",
      "result:calendarList.get:ok",
      "intent:calendarList.get:",
      "result:calendarList.get:ok",
    ]);
    const receiptText = JSON.stringify(r.receipts.written);
    for (const hidden of [
      ACCOUNT,
      USER_LABEL_ID,
      "Receipts",
      OWN_CALENDAR,
      SHARED_CALENDAR,
      "4321",
      "98765",
    ]) {
      expect(receiptText).not.toContain(hidden);
    }
  });

  it("DERIVED: the auth URL holds exactly one scope, no include_granted_scopes, offline access, prompt=consent, S256 and a 127.0.0.1 redirect", async () => {
    const r = await drive();
    expect(r.code).toBe(0);
    expect(r.urls.map((u) => u.searchParams.get("scope"))).toEqual([
      GOOGLE_SCOPES.gmail,
      GOOGLE_SCOPES.calendar,
    ]);
    for (const u of r.urls) {
      expect(`${u.origin}${u.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
      expect([...u.searchParams.keys()].sort()).toEqual(
        [
          "access_type",
          "client_id",
          "code_challenge",
          "code_challenge_method",
          "prompt",
          "redirect_uri",
          "response_type",
          "scope",
          "state",
        ].sort(),
      );
      expect(u.searchParams.get("scope")?.split(" ")).toHaveLength(1);
      expect(u.searchParams.has("include_granted_scopes")).toBe(false);
      expect(u.searchParams.get("access_type")).toBe("offline");
      expect(u.searchParams.get("prompt")).toBe("consent");
      expect(u.searchParams.get("code_challenge_method")).toBe("S256");
      expect(u.searchParams.get("response_type")).toBe("code");
      expect(u.searchParams.get("client_id")).toBe(CLIENT_ID);
      expect(u.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(Buffer.from(u.searchParams.get("state") ?? "", "base64url")).toHaveLength(32);
    }
  });

  it("DERIVED PKCE: challenge = base64url(SHA-256(verifier)), no padding; the verifier (43-128 characters) is sent in the exchange with the code, client and redirect", async () => {
    const r = await drive();
    expect(r.code).toBe(0);
    const exchanges = r.google.seen.filter((s) => s.url === TOKEN_URL).map(formOf);
    expect(exchanges).toHaveLength(2);
    for (const [i, form] of exchanges.entries()) {
      const challenge = r.urls[i]?.searchParams.get("code_challenge");
      expect(form.code_verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/);
      expect(challenge).toBe(
        createHash("sha256")
          .update(form.code_verifier ?? "")
          .digest("base64url"),
      );
      expect(challenge).not.toContain("=");
      expect(Object.keys(form).sort()).toEqual(
        [
          "client_id",
          "client_secret",
          "code",
          "code_verifier",
          "grant_type",
          "redirect_uri",
        ].sort(),
      );
      expect([form.grant_type, form.client_id, form.client_secret]).toEqual([
        "authorization_code",
        CLIENT_ID,
        CLIENT_SECRET,
      ]);
      expect(form.redirect_uri).toBe(r.urls[i]?.searchParams.get("redirect_uri") ?? "");
    }
  });

  it("DERIVED: a wrong or missing state ends setup and exchanges no code", async () => {
    for (const state of ["wrong-state", undefined]) {
      const r = await drive({
        act: (auth, code) =>
          `${auth.searchParams.get("redirect_uri")}/?code=${code}${state === undefined ? "" : `&state=${state}`}`,
      });
      expect(r.code, String(state)).toBe(1);
      expect(r.text).toContain("state does not match; no code was exchanged");
      expect(r.google.seen).toEqual([]);
      expect(r.keychain.entries.size).toBe(0);
      expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
    }
  });

  it("DERIVED: a hostile token_uri or auth_uri in the client file is never requested", async () => {
    const r = await drive({
      client: {
        installed: {
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
          token_uri: "https://evil.example/token",
          auth_uri: "https://evil.example/auth",
        },
      },
    });
    expect(r.code).toBe(0);
    for (const s of r.google.seen) expect(s.url).not.toContain("evil.example");
    for (const u of r.urls) expect(u.origin).toBe("https://accounts.google.com");
  });

  it("DERIVED: an extra scope in the token response is rejected and, with Google answering, its rollback token revoked", async () => {
    const both = `${GOOGLE_SCOPES.gmail} ${GOOGLE_SCOPES.calendar}`;
    const r = await drive({
      google: setupGoogle({
        exchange: (_form, service) => ({
          json: {
            access_token: `ya29.${service}-access`,
            refresh_token: `1//${service}-refresh`,
            expires_in: 3599,
            scope: both,
          },
        }),
      }),
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain("an extra scope is rejected");
    expect(apiPaths(r.google.seen)).toEqual(["token:authorization_code", "revoke"]);
    expect(formOf(r.google.seen[1] as SeenFetch).token).toBe("1//gmail-refresh");
    expect(r.keychain.entries.size).toBe(0);
    expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
  });

  it("DERIVED: a getProfile address other than the grant's account (the configured human's included) is rejected and nothing is stored; case alone matches", async () => {
    for (const [email, ok] of [
      ["human-a@example.com", false],
      ["agent.a@example.com", false],
      ["agent-a+x@example.com", false],
      ["AGENT-A@Example.COM", true],
    ] as const) {
      rmSync(googlePolicyDir(hostRoot, AGENT), { recursive: true, force: true });
      const r = await drive({
        google: setupGoogle({ profile: () => ({ json: { emailAddress: email } }) }),
      });
      expect(r.code, email).toBe(ok ? 0 : 1);
      if (ok) continue;
      expect(r.text).toContain("the signed-in Google account is not the grant's account");
      expect(r.keychain.entries.size).toBe(0);
      expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
      expect(apiPaths(r.google.seen)).toEqual(["token:authorization_code", PROFILE, "revoke"]);
    }
  });

  it("DERIVED: a 3xx from the token endpoint at the exchange or from a probe refuses", async () => {
    const atToken = await drive({
      google: setupGoogle({ exchange: () => ({ status: 302, json: {} }) }),
    });
    expect(atToken.code).toBe(1);
    expect(atToken.text).toContain("GOOGLE_REDIRECT_REFUSED");
    const atProbe = await drive({
      google: setupGoogle({ profile: () => ({ status: 301, json: {} }) }),
    });
    expect(atProbe.code).toBe(1);
    expect(atProbe.text).toContain("the users.getProfile probe failed (REDIRECT_REFUSED)");
    for (const s of atProbe.google.seen) expect(s.redirect).toBe("error");
  });

  it("DERIVED: setup refuses over an active or revoking policy, an unreadable policy or an existing keychain entry, requesting nothing", async () => {
    for (const status of ["active", "revoking"]) {
      writeGooglePolicy(hostRoot, basePolicy({ status }));
      const r = await drive();
      expect(r.code, status).toBe(1);
      expect(r.text).toContain(
        `the agent's Google grant is ${status}; run bob google revoke first`,
      );
      expect(r.google.seen).toEqual([]);
      expect(r.urls).toEqual([]);
    }
    writeFileSync(googlePolicyPath(hostRoot, AGENT), "{");
    const unreadable = await drive();
    expect(unreadable.code).toBe(1);
    expect(unreadable.text).toContain("is not JSON");
    rmSync(googlePolicyPath(hostRoot, AGENT));
    for (const service of ["gmail", "calendar"] as const) {
      const k = memoryKeychain();
      k.entries.set(`bob/${AGENT}/${service}`, new Secret("1//left-behind"));
      const r = await drive({ keychain: k });
      expect(r.code, service).toBe(1);
      expect(r.text).toContain(
        `the keychain entry bob/${AGENT}/${service} exists; run bob google revoke first`,
      );
      expect(r.google.seen).toEqual([]);
      expect(k.entries.get(`bob/${AGENT}/${service}`)?.reveal()).toBe("1//left-behind");
    }
  });

  it("grant-request: an end date, or an issuer that is missing, malformed or the agent, refuses and requests nothing", async () => {
    for (const [grant, why] of [
      [
        { expiresAt: "2099-01-01T00:00:00Z" },
        "the grant request has an expiresAt field; a grant has no end date: take the field out",
      ],
      [{ issuer: undefined }, 'the grant request is missing "issuer"'],
      [{ issuer: "operator a" }, "the grant request is invalid: issuer is invalid"],
      [{ issuer: 7 }, "the grant request is invalid: issuer is invalid"],
      [{ issuer: AGENT }, "the grant's issuer must not be the agent"],
    ] as const) {
      const r = await drive({ grant });
      expect(r.code, why).toBe(1);
      expect(r.lines).toContain(`setup refused: ${why}`);
      expect(r.google.seen).toEqual([]);
      expect(r.urls).toEqual([]);
      expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
    }
  });

  it("old-policy: over a version 3 policy setup refuses and names the steps, and these steps lead to a version 4 grant", async () => {
    const path = googlePolicyPath(hostRoot, AGENT);
    mkdirSync(googlePolicyDir(hostRoot, AGENT), { recursive: true, mode: 0o700 });
    const old = {
      ...basePolicy(),
      version: 3,
      issuer: "operator-a",
      expiresAt: "2099-01-01T00:00:00Z",
    };
    writeFileSync(path, JSON.stringify(old), { mode: 0o600 });
    const keychain = memoryKeychain();
    for (const service of ["gmail", "calendar"] as const) {
      await keychain.store.write(AGENT, service, new Secret(`1//old-${service}`));
    }
    const refused = await drive({ keychain });
    expect(refused.code).toBe(1);
    expect(refused.text).toContain(
      "policy version 3 is not supported: revoke any remaining credentials with bob google revoke, move the unsupported policy file aside, then rerun bob google setup",
    );
    expect(refused.google.seen).toEqual([]);
    expect(keychain.entries.size).toBe(2);
    const google = setupGoogle();
    const lines: string[] = [];
    const out = (line: string) => void lines.push(line);
    const target = { hostRoot, agent: AGENT, keychain: keychain.store, egress: google.egress, out };
    expect(await revokeGoogleGrant(target)).toBe(1);
    expect(lines).toContain(
      "credentials revoked and deleted; the policy is unreadable: restore or remove it",
    );
    expect(google.seen.map((s) => formOf(s).token)).toEqual(["1//old-gmail", "1//old-calendar"]);
    expect(keychain.entries.size).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(old);
    renameSync(path, `${path}.old`);
    expect((await drive({ keychain })).code).toBe(0);
    expect(readGooglePolicy(hostRoot, AGENT)).toMatchObject({
      version: 4,
      status: "active",
      revision: 1,
    });
  });

  it("setup over a revoked policy writes revision prior+1", async () => {
    writeGooglePolicy(hostRoot, basePolicy({ status: "revoked", revision: 7 }));
    const r = await drive();
    expect(r.code, r.text).toBe(0);
    const policy = readGooglePolicy(hostRoot, AGENT);
    expect([policy?.status, policy?.revision]).toEqual(["active", 8]);
  });

  it("DC2: a probe failure mid-setup leaves no policy, no keychain entry and no journal, and, with Google answering, revokes the rollback tokens (one per consent)", async () => {
    const r = await drive({
      google: setupGoogle({
        calendar: (id) => ({ json: { id, accessRole: id === OWN_CALENDAR ? "owner" : "writer" } }),
      }),
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain("grant calendar 2: a share calendar entry must be reader, not writer");
    expect(r.keychain.entries.size).toBe(0);
    expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
    expect(entryPresent(join(googlePolicyDir(hostRoot, AGENT), "journal"))).toBe(false);
    const revoked = r.google.seen.filter((s) => s.url === REVOKE_URL).map((s) => formOf(s).token);
    expect(revoked).toEqual(["1//gmail-refresh", "1//calendar-refresh"]);
    expect(r.text).toContain("revoked 2 token(s) this setup obtained");
    // The probe whose result setup refused is receipted.
    expect(r.receipts.written.at(-1)).toMatchObject({
      kind: "result",
      operation: "calendarList.get",
      status: "ok",
    });
  });

  it("DC2: with Google answering, a policy-write failure deletes the keychain entries just written and revokes the rollback tokens", async () => {
    const r = await drive({
      writePolicy: () => {
        throw new Error("disk full");
      },
    });
    expect(r.code).toBe(1);
    expect(r.keychain.entries.size).toBe(0);
    expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
    expect(r.google.seen.filter((s) => s.url === REVOKE_URL)).toHaveLength(2);
    expect(r.text).not.toContain("disk full");
  });

  it("a remote revoke failure during cleanup says so, with the remedy", async () => {
    const r = await drive({
      google: setupGoogle({
        profile: () => ({ json: { emailAddress: "human-a@example.com" } }),
        revoke: () => ({ status: 503, json: {} }),
      }),
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain(
      "remove the app's access in the Google account's third-party access settings",
    );
  });
});

/** A gate a fake reply waits on; the test releases it in a finally. */
function gate() {
  let release!: () => void;
  let parked = false;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    get parked() {
      return parked;
    },
    release: () => release(),
    async wait() {
      parked = true;
      await opened;
    },
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 5000 && !condition(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(condition()).toBe(true);
}

/** A calendarList.get reply that parks on the given calendar. */
const parkOn =
  (calendar: string, g: ReturnType<typeof gate>) =>
  async (id: string): Promise<FakeReply> => {
    if (id === calendar) await g.wait();
    return { json: { id, accessRole: id === OWN_CALENDAR ? "owner" : "reader" } };
  };

const revokedTokens = (seen: readonly SeenFetch[]) =>
  seen.filter((x) => x.url === REVOKE_URL).map((x) => formOf(x).token);

describe("bob#478 stage 2 round 2 — the calendar token's account and the calendar entry", () => {
  it("(7) every grant: calendarList.get primary must return the grant's account, both trimmed and lowercased; a case-only difference passes", async () => {
    const r = await drive({
      google: setupGoogle({
        primary: () => ({ json: { id: "  AGENT-A@Example.COM ", accessRole: "owner" } }),
      }),
    });
    expect(r.code, r.text).toBe(0);
  });

  it("(7) a mismatch refuses before any keychain or policy write, prints both values and, with Google answering, revokes the rollback tokens", async () => {
    const r = await drive({
      google: setupGoogle({
        primary: () => ({ json: { id: "human-a@example.com", accessRole: "owner" } }),
      }),
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain(
      `the calendar token's primary calendar is "human-a@example.com", not the grant's account "${ACCOUNT}"`,
    );
    expect(r.keychain.entries.size).toBe(0);
    expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
    expect(revokedTokens(r.google.seen)).toEqual(["1//gmail-refresh", "1//calendar-refresh"]);
    expect(apiPaths(r.google.seen)).not.toContain(calendarPath(OWN_CALENDAR));
  });

  it("(7) a missing id or an API error refuses fail-closed, naming the grant's account", async () => {
    for (const reply of [
      { json: { accessRole: "owner" } },
      { status: 403, json: {} },
      { status: 500, json: {} },
    ]) {
      const r = await drive({ google: setupGoogle({ primary: () => reply }) });
      expect(r.code, JSON.stringify(reply)).toBe(1);
      expect(r.text).toContain(`"${ACCOUNT}"`);
      expect(r.text).toMatch(/primary calendar (is "\(no id\)"|could not be read)/);
      expect(r.keychain.entries.size).toBe(0);
      expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
      expect(revokedTokens(r.google.seen)).toHaveLength(2);
    }
  });

  it("(7) a grant with no own calendar is now checked", async () => {
    const grant = { calendars: [{ id: SHARED_CALENDAR, role: "share" }] };
    const bad = await drive({
      grant,
      google: setupGoogle({
        primary: () => ({ json: { id: "other-a@example.com", accessRole: "owner" } }),
      }),
    });
    expect(bad.code).toBe(1);
    expect(bad.text).toContain(`"other-a@example.com", not the grant's account "${ACCOUNT}"`);
    const ok = await drive({ grant });
    expect(ok.code, ok.text).toBe(0);
    expect(apiPaths(ok.google.seen)).toContain(calendarPath("primary"));
  });

  it("a shared calendar that Google does not return: the refusal says how to add it to the account's list; the own calendar's and a malformed answer's do not", async () => {
    const hint = `If it is shared with "${ACCOUNT}" but not in that account's calendar list, sign in to Google as the account, open the link in the e-mail about the share, then run setup again`;
    const run = (missing: string) =>
      drive({
        google: setupGoogle({
          calendar: (id) =>
            id === missing
              ? { status: 404, json: { error: { code: 404 } } }
              : { json: { id, accessRole: id === OWN_CALENDAR ? "owner" : "reader" } },
        }),
      });
    const shared = await run(SHARED_CALENDAR);
    expect(shared.code).toBe(1);
    expect(shared.text).toContain(
      "the calendarList.get probe for grant calendar 2 failed (UPSTREAM_FAILED). If it is shared",
    );
    expect(shared.text).toContain(hint);
    expect(shared.keychain.entries.size).toBe(0);
    expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
    const own = await run(OWN_CALENDAR);
    expect(own.code).toBe(1);
    expect(own.text).toContain("probe for grant calendar 1 failed (UPSTREAM_FAILED)");
    expect(own.text).not.toContain("calendar list");
    const malformed = await drive({
      google: setupGoogle({
        calendar: (id) => ({ json: { id, accessRole: id === OWN_CALENDAR ? "owner" : 7 } }),
      }),
    });
    expect(malformed.text).toContain("probe for grant calendar 2 failed (MALFORMED_RESPONSE)");
    expect(malformed.text).not.toContain("calendar list");
  });

  it("(10) a calendar response whose deleted is present and not a boolean refuses", async () => {
    const r = await drive({
      google: setupGoogle({
        calendar: (id) => ({
          json: { id, accessRole: id === OWN_CALENDAR ? "owner" : "reader", deleted: "false" },
        }),
      }),
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain(
      "the calendarList.get probe for grant calendar 1 failed (MALFORMED_RESPONSE)",
    );
    expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
  });
});

describe("bob#478 stage 2 round 2 — the commit and its rollback", () => {
  it("(3) a policy write that commits and then throws: the committed policy is disabled before any credential is deleted, and marked revoked once every rollback token is revoked and every entry deleted", async () => {
    const k = memoryKeychain();
    const order: string[] = [];
    const tracking = {
      ...k,
      store: {
        ...k.store,
        delete: async (agent: string, service: "gmail" | "calendar") => {
          order.push(`delete ${service} [${readGooglePolicy(hostRoot, AGENT)?.status}]`);
          return k.store.delete(agent, service);
        },
      },
    };
    const r = await drive({
      keychain: tracking,
      writePolicy: (root, policy) => {
        writeGooglePolicy(root, policy);
        throw new Error("directory fsync failed");
      },
    });
    expect(r.code).toBe(1);
    expect(order).toEqual(["delete gmail [revoking]", "delete calendar [revoking]"]);
    expect(k.entries.size).toBe(0);
    expect(revokedTokens(r.google.seen)).toEqual(["1//gmail-refresh", "1//calendar-refresh"]);
    const policy = readGooglePolicy(hostRoot, AGENT);
    expect([policy?.status, policy?.revision]).toEqual(["revoked", 3]);
    expect(r.text).toMatch(/policy on disk: status revoked, revision 3 /);
    expect(r.text).not.toContain("directory fsync failed");
  });

  it("(3) when a minted token cannot be revoked, the committed policy stays revoking and the operator is sent to bob google revoke", async () => {
    const r = await drive({
      google: setupGoogle({ revoke: () => ({ status: 503, json: {} }) }),
      writePolicy: (root, policy) => {
        writeGooglePolicy(root, policy);
        throw new Error("directory fsync failed");
      },
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain(
      "the policy this setup wrote is not marked revoked: run bob google revoke",
    );
    const policy = readGooglePolicy(hostRoot, AGENT);
    expect([policy?.status, policy?.revision]).toEqual(["revoking", 2]);
    expect(r.text).toMatch(/policy on disk: status revoking, revision 2 /);
  });

  it("(3) an output failure does not skip the rollback", async () => {
    let closed = false;
    const r = await drive({
      outThrows: (line) => {
        if (line.startsWith("  calendars verified")) closed = true;
        return closed;
      },
    });
    expect(r.code).toBe(1);
    expect(revokedTokens(r.google.seen)).toEqual(["1//gmail-refresh", "1//calendar-refresh"]);
    expect(r.keychain.entries.size).toBe(0);
    expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
  });

  it("(4) a setup paused before its commit while another writer commits refuses without overwriting or deleting the live entries, and revokes only what it minted", async () => {
    const g = gate();
    const k = memoryKeychain();
    const google = setupGoogle({ calendar: parkOn(SHARED_CALENDAR, g) });
    const running = drive({ keychain: k, google });
    try {
      await until(() => g.parked);
      // Another writer's commit lands: both entries, then an active policy.
      k.entries.set(`bob/${AGENT}/gmail`, new Secret("1//live-gmail"));
      k.entries.set(`bob/${AGENT}/calendar`, new Secret("1//live-calendar"));
      writeGooglePolicy(hostRoot, basePolicy());
    } finally {
      g.release();
    }
    const r = await running;
    expect(r.code).toBe(1);
    expect(r.text).toContain("the policy changed while setup ran");
    expect(k.entries.get(`bob/${AGENT}/gmail`)?.reveal()).toBe("1//live-gmail");
    expect(k.entries.get(`bob/${AGENT}/calendar`)?.reveal()).toBe("1//live-calendar");
    expect(revokedTokens(r.google.seen)).toEqual(["1//gmail-refresh", "1//calendar-refresh"]);
    expect(readGooglePolicy(hostRoot, AGENT)?.status).toBe("active");
  });
});

describe("bob#478 stage 2 round 3 — setup's commit check and its rollback when it cannot disable", () => {
  it("(2) an edit at the same status and revision before the commit: setup refuses, stores nothing and revokes its rollback tokens", async () => {
    writeGooglePolicy(hostRoot, basePolicy({ status: "revoked", revision: 3 }));
    const edited = basePolicy({
      status: "revoked",
      revision: 3,
      fields: ["summary"],
    });
    const g = gate();
    const k = memoryKeychain();
    const google = setupGoogle({ calendar: parkOn(SHARED_CALENDAR, g) });
    const running = drive({ keychain: k, google });
    try {
      await until(() => g.parked);
      writeGooglePolicy(hostRoot, edited);
    } finally {
      g.release();
    }
    const r = await running;
    expect(r.code).toBe(1);
    expect(r.text).toContain("the policy changed while setup ran");
    expect(k.entries.size).toBe(0);
    expect(readGooglePolicy(hostRoot, AGENT)).toEqual(edited);
    expect(revokedTokens(r.google.seen)).toEqual(["1//gmail-refresh", "1//calendar-refresh"]);
  });

  /** A keychain whose deletes are counted. */
  function countingKeychain() {
    const k = memoryKeychain();
    const state = { deletes: 0 };
    return {
      ...k,
      state,
      store: {
        ...k.store,
        delete: async (agent: string, service: "gmail" | "calendar") => {
          state.deletes += 1;
          return k.store.delete(agent, service);
        },
      },
    };
  }

  it("(6) a committed policy made unreadable before the throw: no keychain delete, no token revoke, run bob google revoke", async () => {
    const k = countingKeychain();
    const r = await drive({
      keychain: k,
      writePolicy: (root, policy) => {
        writeGooglePolicy(root, policy);
        writeFileSync(googlePolicyPath(root, AGENT), "{ not json", { mode: 0o600 });
        throw new Error("directory fsync failed");
      },
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain(
      "the policy is unreadable, so setup cannot tell whether it wrote it; nothing was revoked or deleted: run bob google revoke",
    );
    expect(r.text).toMatch(/policy on disk: unreadable \(/);
    expect(k.state.deletes).toBe(0);
    expect(k.entries.size).toBe(2);
    expect(revokedTokens(r.google.seen)).toEqual([]);
  });

  it("(6) a policy lock held during the rollback: no keychain delete, no token revoke, run bob google revoke", async () => {
    const k = countingKeychain();
    const lock = join(googlePolicyDir(hostRoot, AGENT), "policy.lock");
    const r = await drive({
      keychain: k,
      writePolicy: (root, policy) => {
        writeGooglePolicy(root, policy);
        throw new Error("directory fsync failed");
      },
      outThrows: (line) => {
        // Another holder takes the policy lock before the rollback, and lets go
        // once the rollback has reported.
        if (line.startsWith("setup refused")) writeFileSync(lock, "1\n", { mode: 0o600 });
        if (line.includes("could not be disabled")) rmSync(lock);
        return false;
      },
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain("could not be disabled");
    expect(r.text).toContain("nothing was revoked or deleted: run bob google revoke");
    expect(r.text).toMatch(/policy on disk: status active, revision 1 /);
    expect(k.state.deletes).toBe(0);
    expect(k.entries.size).toBe(2);
    expect(revokedTokens(r.google.seen)).toEqual([]);
  }, 30_000);

  it("(R4 1) a committed policy replaced by a newer ACTIVE revision before the rollback: no keychain delete, no token revoke, run bob google revoke", async () => {
    const k = countingKeychain();
    const r = await drive({
      keychain: k,
      writePolicy: (root, policy) => {
        writeGooglePolicy(root, policy);
        writeGooglePolicy(root, basePolicy({ revision: 5 }));
        throw new Error("directory fsync failed");
      },
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain(
      "the policy on disk is active at revision 5, not the revision this setup wrote (1); nothing was revoked or deleted: run bob google revoke",
    );
    expect(r.text).toMatch(/policy on disk: status active, revision 5 /);
    expect(k.state.deletes).toBe(0);
    expect(k.entries.size).toBe(2);
    expect(revokedTokens(r.google.seen)).toEqual([]);
  });

  it("(R4 1) a committed policy replaced by a revoking revision before the rollback: cleanup goes on and, with the keychain and Google answering, deletes the entries and revokes the rollback tokens", async () => {
    const k = countingKeychain();
    const r = await drive({
      keychain: k,
      writePolicy: (root, policy) => {
        writeGooglePolicy(root, policy);
        writeGooglePolicy(root, basePolicy({ status: "revoking", revision: 2 }));
        throw new Error("directory fsync failed");
      },
    });
    expect(r.code).toBe(1);
    expect(r.text).not.toContain("nothing was revoked or deleted");
    expect(k.state.deletes).toBe(2);
    expect(k.entries.size).toBe(0);
    expect(revokedTokens(r.google.seen)).toEqual(["1//gmail-refresh", "1//calendar-refresh"]);
    const policy = readGooglePolicy(hostRoot, AGENT);
    expect([policy?.status, policy?.revision]).toEqual(["revoking", 2]);
  });
});

describe("bob#478 stage 2 rounds 6 and 7 — an incomplete or unusable token response", () => {
  /** The gmail consent's token response with the given fields; calendar is never reached. */
  const respond = (fields: Record<string, unknown>) =>
    setupGoogle({
      exchange: (_form, service) => ({
        json: { expires_in: 3599, scope: GOOGLE_SCOPES[service], token_type: "Bearer", ...fields },
      }),
    });
  const ACCESS = "ya29.gmail-access";
  const REFRESH = "1//gmail-refresh";

  const cases: Array<[string, Record<string, unknown>, string, string | undefined, string[]]> = [
    [
      "no refresh token",
      { access_token: ACCESS },
      "setup refused: Google issued no usable refresh token for the gmail consent (TOKEN_RESPONSE_INCOMPLETE); no credentials or policy were written",
      "no usable access token",
      [ACCESS],
    ],
    [
      "no access token",
      { refresh_token: REFRESH },
      "setup refused: Google issued no usable access token for the gmail consent (TOKEN_RESPONSE_INCOMPLETE); no credentials or policy were written",
      "no usable refresh token",
      [REFRESH],
    ],
    [
      "neither token",
      {},
      "setup refused: Google issued no usable refresh token and no usable access token for the gmail consent (TOKEN_RESPONSE_INCOMPLETE); no credentials or policy were written",
      undefined,
      [],
    ],
  ];

  it.each(cases)(
    "(R7 1) %s: the exact refusal, a revocation attempt for whatever was issued, nothing stored",
    async (_name, fields, line, absent, revoked) => {
      const k = memoryKeychain();
      const r = await drive({ keychain: k, google: respond(fields) });
      expect(r.code).toBe(1);
      expect(r.lines).toContain(line);
      if (absent !== undefined) expect(r.text).not.toContain(absent);
      expect(revokedTokens(r.google.seen)).toEqual(revoked);
      expect(k.entries.size).toBe(0);
      expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
      expect(r.text).toMatch(/policy on disk: none \(/);
    },
  );

  it("(R7 2) a refresh token present but malformed: no usable refresh token, a revocation is attempted with that exact string, nothing stored, the string in no output or receipt", async () => {
    const MALFORMED = "1//not a token; it has spaces!";
    const k = memoryKeychain();
    const receipts = memoryReceipts("operator-a");
    const r = await drive({
      keychain: k,
      receipts,
      google: respond({ access_token: ACCESS, refresh_token: MALFORMED }),
    });
    expect(r.code).toBe(1);
    expect(r.lines).toContain(
      "setup refused: Google issued no usable refresh token for the gmail consent (TOKEN_RESPONSE_INCOMPLETE); no credentials or policy were written",
    );
    expect(revokedTokens(r.google.seen)).toContain(MALFORMED);
    expect(revokedTokens(r.google.seen)).toContain(ACCESS);
    expect(k.entries.size).toBe(0);
    expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
    expect(r.text).not.toContain(MALFORMED);
    expect(r.text).not.toContain("not a token");
    expect(JSON.stringify(receipts.written)).not.toContain("not a token");
  });

  it("(R8 1) an access token present but malformed, with a valid refresh token: no usable access token, both revocations requested, nothing stored, the string in no output or receipt", async () => {
    const MALFORMED = "ya29 not a token; it has spaces!";
    const k = memoryKeychain();
    const receipts = memoryReceipts("operator-a");
    const r = await drive({
      keychain: k,
      receipts,
      google: respond({ access_token: MALFORMED, refresh_token: REFRESH }),
    });
    expect(r.code).toBe(1);
    expect(r.lines).toContain(
      "setup refused: Google issued no usable access token for the gmail consent (TOKEN_RESPONSE_INCOMPLETE); no credentials or policy were written",
    );
    expect(r.text).not.toContain("no usable refresh token");
    expect(revokedTokens(r.google.seen).sort()).toEqual([MALFORMED, REFRESH].sort());
    expect(k.entries.size).toBe(0);
    expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
    expect(r.text).not.toContain(MALFORMED);
    expect(r.text).not.toContain("not a token");
    expect(JSON.stringify(receipts.written)).not.toContain("not a token");
  });
});

describe("bob#478 stage 2 round 2 — the lifecycle lock (setup)", () => {
  it("L: a second setup refuses while the first holds the lifecycle lock, before any Google request", async () => {
    const g = gate();
    const first = drive({ google: setupGoogle({ calendar: parkOn(SHARED_CALENDAR, g) }) });
    const google2 = setupGoogle();
    const term2 = terminal(google2.consents);
    let code2 = -1;
    try {
      await until(() => g.parked);
      code2 = await runGoogleSetup({
        hostRoot,
        agent: AGENT,
        grantPath: join(hostRoot, "grant-request.json"),
        keychain: memoryKeychain().store,
        egress: google2.egress,
        receipts: () => memoryReceipts("operator-a").store,
        out: term2.out,
        consentTimeoutMs: 5_000,
      });
    } finally {
      g.release();
    }
    expect(code2).toBe(1);
    const text = term2.lines.join("\n");
    expect(text).toContain(googleLifecycleLockPath(hostRoot, AGENT));
    expect(text).toContain(
      `bob: ${googleLifecycleLockPath(hostRoot, AGENT)} names pid ${process.pid}, which is running; if it is a bob google command for this agent, rerun once it finishes, otherwise remove ${googleLifecycleLockPath(hostRoot, AGENT)} and rerun`,
    );
    expect(google2.seen).toEqual([]);
    expect(term2.urls).toEqual([]);
    expect((await first).code).toBe(0);
  });

  it("L: revoke while a setup holds the lock disables, exits 1 and revokes or deletes nothing; that setup then fails its unchanged check and rolls back only what it minted", async () => {
    writeGooglePolicy(hostRoot, basePolicy({ status: "revoked", revision: 3 }));
    const g = gate();
    const k = memoryKeychain();
    const google = setupGoogle({ calendar: parkOn(SHARED_CALENDAR, g) });
    const running = drive({ keychain: k, google });
    const lines: string[] = [];
    let code = -1;
    let revokesDuringRevoke = -1;
    try {
      await until(() => g.parked);
      code = await revokeGoogleGrant({
        hostRoot,
        agent: AGENT,
        keychain: k.store,
        egress: google.egress,
        out: (line) => lines.push(line),
      });
      revokesDuringRevoke = revokedTokens(google.seen).length;
    } finally {
      g.release();
    }
    expect(code).toBe(1);
    expect(revokesDuringRevoke).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain(googleLifecycleLockPath(hostRoot, AGENT));
    expect(text).toContain("nothing was revoked or deleted");
    expect(text).toMatch(/policy on disk: status revoking, revision 4 /);
    const r = await running;
    expect(r.code).toBe(1);
    expect(r.text).toContain("the policy changed while setup ran");
    expect(revokedTokens(google.seen)).toEqual(["1//gmail-refresh", "1//calendar-refresh"]);
    expect(k.entries.size).toBe(0);
    const policy = readGooglePolicy(hostRoot, AGENT);
    expect([policy?.status, policy?.revision]).toEqual(["revoking", 4]);
  });

  it("L: a setup refuses while a no-policy revoke holds the lock", async () => {
    const g = gate();
    const k = memoryKeychain();
    k.entries.set(`bob/${AGENT}/gmail`, new Secret("1//old-gmail"));
    const revokeSide = setupGoogle({
      revoke: async () => {
        await g.wait();
        return { status: 200 };
      },
    });
    const revoking = revokeGoogleGrant({
      hostRoot,
      agent: AGENT,
      keychain: k.store,
      egress: revokeSide.egress,
      out: () => {},
    });
    let joined: { code?: number; error?: unknown } = {};
    try {
      await until(() => g.parked);
      const r = await drive();
      expect(r.code).toBe(1);
      expect(r.text).toContain(googleLifecycleLockPath(hostRoot, AGENT));
      expect(r.google.seen).toEqual([]);
    } finally {
      // (R14 7) Join the parked revoke before teardown, whatever failed above; a
      // failure above stays the one reported (this block does not throw).
      g.release();
      joined = await revoking.then(
        (code) => ({ code }),
        (error: unknown) => ({ error }),
      );
    }
    if (joined.error !== undefined) throw joined.error;
    expect(joined.code).toBe(0);
    expect(k.entries.size).toBe(0);
  });

  it("(R4 2) a lifecycle lock whose pid is unreadable refuses setup, saying only what is known, and stays in place", async () => {
    mkdirSync(join(hostRoot, "google"), { mode: 0o700 });
    mkdirSync(googlePolicyDir(hostRoot, AGENT), { mode: 0o700 });
    const lock = googleLifecycleLockPath(hostRoot, AGENT);
    writeFileSync(lock, "not-a-pid\n", { mode: 0o600 });
    const r = await drive();
    expect(r.code).toBe(1);
    expect(r.text).toContain(
      `bob: ${lock} exists and the pid in it is unreadable; if no bob google command for this agent is running, remove ${lock} and rerun`,
    );
    expect(r.google.seen).toEqual([]);
    expect(readFileSync(lock, "utf8")).toBe("not-a-pid\n");
  });

  it("L: a stale lifecycle lock (its pid is not running) refuses setup with the remedy, and stays in place", async () => {
    const dead = spawnSync(process.execPath, ["--version"]).pid;
    mkdirSync(join(hostRoot, "google"), { mode: 0o700 });
    mkdirSync(googlePolicyDir(hostRoot, AGENT), { mode: 0o700 });
    const lock = googleLifecycleLockPath(hostRoot, AGENT);
    writeFileSync(lock, `${dead}\n`, { mode: 0o600 });
    const r = await drive();
    expect(r.code).toBe(1);
    expect(r.text).toContain(`no process ${dead} is running: remove ${lock} and rerun`);
    expect(r.google.seen).toEqual([]);
    expect(readFileSync(lock, "utf8")).toBe(`${dead}\n`);
  });
});

describe("bob#478 stage 2 — the setup closure", () => {
  function closure(
    reply: (path: string) => FakeReply = (path) =>
      path === PROFILE ? { json: { emailAddress: ACCOUNT } } : { json: { labels: [] } },
    receipts = memoryReceipts("operator-a"),
    calendars = 2,
  ) {
    const fake = fakeGoogle((req) => reply(req.url.pathname));
    const c = createSetupClosure({
      services: fake.services,
      receipts: receipts.store,
      issuer: "operator-a",
      agent: AGENT,
      account: ACCOUNT,
      labels: [],
      calendars,
    });
    return { c, fake, receipts };
  }
  const get = (name: string, path: string): SetupProbeRequest => ({ method: "GET", name, path });
  const READ_PATHS: Record<string, string> = {
    "messages.list": "/gmail/v1/users/me/messages",
    "threads.list": "/gmail/v1/users/me/threads",
    "messages.get": "/gmail/v1/users/me/messages/m1",
    "threads.get": "/gmail/v1/users/me/threads/t1",
    "events.list": `/calendar/v3/calendars/${encodeURIComponent(OWN_CALENDAR)}/events`,
    "events.get": `/calendar/v3/calendars/${encodeURIComponent(OWN_CALENDAR)}/events/e1`,
  };

  it("Stage 2: the setup closure reaches no `messages.*`, `threads.*` or `events.*`, and no session obtains it (setup calling a read): every broker read operation outside the three named probes, and a non-GET, refuse before transport", async () => {
    const t = closure();
    expect(await t.c.probe(get("users.getProfile", PROFILE))).toEqual({
      ok: true,
      name: "users.getProfile",
      matches: true,
    });
    const before = t.fake.seen.length;
    expect(Object.keys(READ_PATHS).sort()).toEqual([...READ_OPERATIONS].sort());
    for (const [name, path] of Object.entries(READ_PATHS)) {
      expect(await t.c.probe(get(name, path)), name).toEqual({
        ok: false,
        code: "PROBE_NOT_ALLOWED",
      });
    }
    for (const method of ["POST", "DELETE", "PUT"]) {
      expect(await t.c.probe({ method, name: "users.labels.list", path: LABELS })).toEqual({
        ok: false,
        code: "WRITE_ENDPOINT",
      });
    }
    expect(await t.c.probe(get("users.messages.send", "/gmail/v1/users/me/messages/send"))).toEqual(
      {
        ok: false,
        code: "PROBE_NOT_ALLOWED",
      },
    );
    expect(t.fake.seen.length).toBe(before);
    expect(t.fake.seen.map((s) => s.url.pathname)).toEqual([PROFILE]);
    // Refused probes are receipted too.
    expect(t.receipts.written.filter((x) => x.kind === "refusal").map((x) => x.status)).toEqual([
      ...Array(6).fill("PROBE_NOT_ALLOWED"),
      ...Array(3).fill("WRITE_ENDPOINT"),
      "PROBE_NOT_ALLOWED",
    ]);
    expect([...PROBE_OPERATIONS].sort()).toEqual([
      "calendarList.get",
      "users.getProfile",
      "users.labels.list",
    ]);
  });

  it("DERIVED: users.labels.list or calendarList.get before a matching getProfile refuses, with zero transport calls", async () => {
    const t = closure((path) =>
      path === PROFILE
        ? { json: { emailAddress: "human-a@example.com" } }
        : { json: { labels: [] } },
    );
    for (const req of [
      get("users.labels.list", LABELS),
      get("calendarList.get", calendarPath(OWN_CALENDAR)),
    ]) {
      expect(await t.c.probe(req)).toEqual({ ok: false, code: "PROFILE_FIRST" });
    }
    expect(await t.c.probe(get("users.getProfile", PROFILE))).toEqual({
      ok: true,
      name: "users.getProfile",
      matches: false,
    });
    expect(await t.c.probe(get("users.labels.list", LABELS))).toEqual({
      ok: false,
      code: "PROFILE_FIRST",
    });
    expect(t.fake.seen.map((s) => s.url.pathname)).toEqual([PROFILE]);
  });

  it("DERIVED: a probe whose intent receipt fails is not sent", async () => {
    const receipts = memoryReceipts("operator-a");
    receipts.state.failKinds.add("intent");
    const t = closure(undefined, receipts);
    expect(await t.c.probe(get("users.getProfile", PROFILE))).toEqual({
      ok: false,
      code: "RECEIPT_UNAVAILABLE",
    });
    expect(t.fake.seen).toEqual([]);
  });

  it("DERIVED: the setup budget (one getProfile, one users.labels.list, one calendarList.get per grant calendar plus the primary check) refuses the next probe", async () => {
    const t = closure((path) =>
      path === PROFILE
        ? { json: { emailAddress: ACCOUNT } }
        : path === LABELS
          ? { json: { labels: [] } }
          : { json: { accessRole: "owner" } },
    );
    expect((await t.c.probe(get("users.getProfile", PROFILE))).ok).toBe(true);
    expect(await t.c.probe(get("users.getProfile", PROFILE))).toEqual({
      ok: false,
      code: "SETUP_BUDGET",
    });
    expect((await t.c.probe(get("users.labels.list", LABELS))).ok).toBe(true);
    expect(await t.c.probe(get("users.labels.list", LABELS))).toEqual({
      ok: false,
      code: "SETUP_BUDGET",
    });
    expect((await t.c.probe(get("calendarList.get", calendarPath("primary")))).ok).toBe(true);
    for (let i = 0; i < 2; i += 1) {
      expect((await t.c.probe(get("calendarList.get", calendarPath(OWN_CALENDAR)))).ok).toBe(true);
    }
    expect(await t.c.probe(get("calendarList.get", calendarPath(OWN_CALENDAR)))).toEqual({
      ok: false,
      code: "SETUP_BUDGET",
    });
    expect(t.fake.seen).toHaveLength(5);
  });

  it("returns only a match, the operator-named labels' IDs, or a calendar's id, accessRole and deleted flag; a system or missing label refuses naming it", async () => {
    const fake = fakeGoogle((req) =>
      req.url.pathname === PROFILE
        ? { json: { emailAddress: ACCOUNT, messagesTotal: 9, threadsTotal: 8, historyId: "7" } }
        : req.url.pathname === LABELS
          ? {
              json: {
                labels: [
                  { id: "INBOX", name: "Inbox-like", type: "system" },
                  { id: "Label_9", name: "Travel", type: "user" },
                ],
              },
            }
          : { json: { id: OWN_CALENDAR, accessRole: "owner", deleted: true, summary: "x" } },
    );
    const make = (labels: string[]) =>
      createSetupClosure({
        services: fake.services,
        receipts: memoryReceipts("operator-a").store,
        issuer: "operator-a",
        agent: AGENT,
        account: ACCOUNT,
        labels,
        calendars: 1,
      });
    const c = make(["Travel"]);
    expect(await c.probe(get("users.getProfile", PROFILE))).toEqual({
      ok: true,
      name: "users.getProfile",
      matches: true,
    });
    expect(await c.probe(get("users.labels.list", LABELS))).toEqual({
      ok: true,
      name: "users.labels.list",
      labels: [{ id: "Label_9", name: "Travel" }],
    });
    expect(await c.probe(get("calendarList.get", calendarPath(OWN_CALENDAR)))).toEqual({
      ok: true,
      name: "calendarList.get",
      id: OWN_CALENDAR,
      accessRole: "owner",
      deleted: true,
    });
    for (const [name, code] of [
      ["Inbox-like", "LABEL_NOT_USER"],
      ["Missing", "LABEL_NOT_FOUND"],
    ] as const) {
      const other = make([name]);
      await other.probe(get("users.getProfile", PROFILE));
      expect(await other.probe(get("users.labels.list", LABELS))).toEqual({
        ok: false,
        code,
        label: name,
      });
    }
  });

  it("refuses a receipt store whose identity is not the grant's issuer, or is the agent", () => {
    for (const [identity, issuer] of [
      ["someone-else", "operator-a"],
      [AGENT, AGENT],
    ]) {
      expect(() =>
        createSetupClosure({
          services: {},
          receipts: memoryReceipts(identity).store,
          issuer: issuer as string,
          agent: AGENT,
          account: ACCOUNT,
          labels: [],
          calendars: 0,
        }),
      ).toThrow("setup receipts must be written under the grant's issuer");
    }
  });
});

describe("bob#478 stage 2 — the consent listener", () => {
  it("DERIVED: listens on 127.0.0.1 only, answers ONE GET with a fixed content-free page and closes", async () => {
    const listener = await listenForCallback(5_000);
    expect(listener.address).toBe("127.0.0.1");
    expect(listener.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const reply = await browse(`${listener.redirectUri}/?state=s1&code=code-1`);
    expect(reply.status).toBe(200);
    expect(reply.body).toBe(
      "bob: the Google consent step is finished. You can close this window.\n",
    );
    const result = await listener.result;
    expect(result.kind).toBe("code");
    expect(result.kind === "code" && result.code.reveal()).toBe("code-1");
    expect(result.kind === "code" && result.state).toBe("s1");
    await expect(browse(`${listener.redirectUri}/?state=s1&code=code-2`)).rejects.toThrow();
  });

  it("an error redirect is a denial; another path or an oversized URL is invalid; no request within the bounded wait is a timeout", async () => {
    const denied = await listenForCallback(5_000);
    await browse(`${denied.redirectUri}/?error=access_denied&state=s1`);
    expect(await denied.result).toEqual({ kind: "denied", state: "s1" });
    const wrongPath = await listenForCallback(5_000);
    await browse(`${wrongPath.redirectUri}/favicon.ico?code=c&state=s`);
    expect(await wrongPath.result).toEqual({ kind: "invalid" });
    const huge = await listenForCallback(5_000);
    await browse(`${huge.redirectUri}/?state=s&code=${"c".repeat(5_000)}`).catch(() => undefined);
    expect(await huge.result).toEqual({ kind: "invalid" });
    const quiet = await listenForCallback(50);
    expect(await quiet.result).toEqual({ kind: "timeout" });
  });

  it("no consent within the bounded wait ends setup with nothing stored", async () => {
    const r = await drive({ act: () => "http://127.0.0.1:9/unused", consentTimeoutMs: 100 });
    expect(r.code).toBe(1);
    expect(r.text).toContain("no gmail consent arrived in time");
    expect(r.google.seen).toEqual([]);
  });

  it("authorizationUrl uses the fixed endpoint", () => {
    const url = new URL(
      authorizationUrl({
        clientId: CLIENT_ID,
        redirectUri: "http://127.0.0.1:1234",
        service: "gmail",
        state: "s",
        challenge: "c",
      }),
    );
    expect(`${url.origin}${url.pathname}`).toBe(GOOGLE_AUTH_ENDPOINT);
  });
});

describe("bob#478 stage 2 — bob google setup (CLI glue) and receipts", () => {
  function io(keychain: () => Promise<never>) {
    const out: string[] = [];
    const err: string[] = [];
    const google = setupGoogle();
    return {
      out,
      err,
      google,
      io: {
        hostRoot,
        egress: google.egress,
        keychain,
        receipts: () => memoryReceipts("operator-a").store,
        out: (l: string) => out.push(l),
        err: (l: string) => err.push(l),
      },
    };
  }

  it("DERIVED: off darwin setup refuses and writes no token file, and requests nothing", async () => {
    writeOAuthClient(hostRoot);
    const grant = writeGrant();
    const before = readdirSync(hostRoot, { recursive: true }).sort();
    const t = io(() => openLoginKeychain("linux") as Promise<never>);
    const code = await runGoogleCommand(
      ["setup"],
      { agent: AGENT, grant, "operator-key": "/keys/operator-a.key" },
      t.io,
    );
    expect(code).toBe(1);
    expect(t.err.join("\n")).toContain("GOOGLE_KEYCHAIN_UNAVAILABLE");
    expect(t.err.join("\n")).toContain("nothing was written");
    expect(readdirSync(hostRoot, { recursive: true }).sort()).toEqual(before);
    expect(t.google.seen).toEqual([]);
  });

  it("usage errors exit 2: a missing --grant or --operator-key, or a flag setup does not take", async () => {
    for (const [flags, why] of [
      [{ agent: AGENT, "operator-key": "/k" }, "missing --grant <file>"],
      [{ agent: AGENT, grant: "/g" }, "missing --operator-key <file>"],
      [
        { agent: AGENT, grant: "/g", "operator-key": "/k", force: true },
        "unexpected argument --force",
      ],
    ] as const) {
      const t = io(async () => {
        throw new Error("not reached");
      });
      expect(await runGoogleCommand(["setup"], flags, t.io)).toBe(2);
      expect(t.err.join("\n")).toContain(why);
    }
  });

  it("setup signs its receipts as the issuer that the grant request names: over the production receipt store, ten signed PUTs under that name", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const keyFile = join(hostRoot, "second-operator.key");
    writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const puts: Array<{ method: string; path: string; signed: string; agentId: unknown }> = [];
    const flair = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = parsedOrNull(await req.text());
        puts.push({
          method: req.method,
          path: new URL(req.url).pathname,
          signed: req.headers.get("authorization") ?? "",
          agentId: body?.agentId,
        });
        return new Response("{}");
      },
    });
    writeOAuthClient(hostRoot);
    const google = setupGoogle();
    const term = terminal(google.consents);
    const err: string[] = [];
    try {
      const code = await runGoogleCommand(
        ["setup"],
        {
          agent: AGENT,
          grant: writeGrant({ issuer: "second-operator" }),
          "operator-key": keyFile,
          "flair-url": `http://127.0.0.1:${flair.port}`,
        },
        {
          ...productionGoogleIo(),
          hostRoot,
          egress: google.egress,
          keychain: async () => memoryKeychain().store,
          out: term.out,
          err: (l: string) => err.push(l),
          setup: { consentTimeoutMs: 5_000 },
        },
      );
      expect(code, [...term.lines, ...err].join("\n")).toBe(0);
    } finally {
      await flair.stop(true);
    }
    // Five probes, each with an intent and a result.
    expect(puts).toHaveLength(10);
    for (const put of puts) {
      const [scheme, fields] = put.signed.split(" ");
      const [agentId, ts, nonce, sig] = (fields ?? "").split(":");
      expect([put.method, put.agentId, scheme, agentId]).toEqual([
        "PUT",
        "second-operator",
        "TPS-Ed25519",
        "second-operator",
      ]);
      expect(
        verify(
          null,
          Buffer.from(`${agentId}:${ts}:${nonce}:PUT:${put.path}`),
          publicKey,
          Buffer.from(sig ?? "", "base64"),
        ),
        put.path,
      ).toBe(true);
    }
  });

  it("(1) + DC7: over the real FlairHttpClient wired into the setup closure, an intent and its result are two signed PUTs requesting private, persistent records under the issuer, with string metadata; one store instance does not resend a (kind, receiptId) after its write completed, and a new instance sends it again to the same record id", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const keyFile = join(hostRoot, "operator-a.key");
    writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const sent: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
    }> = [];
    const client = new FlairHttpClient({
      url: "http://127.0.0.1:9",
      agentId: "operator-a",
      keyFile,
      fetchImpl: async (url, init) => {
        sent.push({ url, method: init.method, headers: { ...init.headers }, body: init.body });
        // (R11 1) A Memory PUT whose metadata is present and not a string gets a 400.
        return flairMemoryFakeReply(url, init);
      },
    });
    // The receipts setup hands the store, so each body's content is compared with them.
    const inner = flairReceiptStore(client, "operator-a");
    const given: unknown[] = [];
    const store: typeof inner = {
      identity: inner.identity,
      async write(receipt) {
        given.push(receipt);
        await inner.write(receipt);
      },
    };
    const fake = fakeGoogle(() => ({ json: { emailAddress: ACCOUNT } }));
    const closure = createSetupClosure({
      services: fake.services,
      receipts: store,
      issuer: "operator-a",
      agent: AGENT,
      account: ACCOUNT,
      labels: [],
      calendars: 0,
    });
    expect(
      await closure.probe({ method: "GET", name: "users.getProfile", path: PROFILE }),
    ).toMatchObject({ ok: true, matches: true });
    expect(sent).toHaveLength(2);
    const bodies = sent.map((x) => JSON.parse(x.body ?? "{}"));
    const receipts = bodies.map((b) => JSON.parse(b.content));
    expect(receipts.map((x) => x.kind)).toEqual(["intent", "result"]);
    expect(receipts[0].receiptId).toBe(receipts[1].receiptId);
    for (const [i, x] of sent.entries()) {
      const receipt = receipts[i];
      const id = receiptRecordId(receipt.kind, receipt.receiptId);
      expect(id).toBe(`google-receipt-${receipt.kind}-${receipt.receiptId}`);
      const path = `/Memory/${encodeURIComponent(id)}`;
      expect([x.method, new URL(x.url).pathname]).toEqual(["PUT", path]);
      // (R10 1) The exact body: these fields and no others; metadata is the JSON string.
      expect(bodies[i]).toEqual({
        id,
        agentId: "operator-a",
        content: JSON.stringify(given[i]),
        durability: "persistent",
        visibility: "private",
        metadata: [
          '{"kind":"google-broker-receipt","receiptKind":"intent"}',
          '{"kind":"google-broker-receipt","receiptKind":"result"}',
        ][i],
        createdAt: expect.any(String),
      });
      // Signed as the grant's issuer: TPS-Ed25519 <agentId>:<ts>:<nonce>:<sig> over agentId:ts:nonce:METHOD:path.
      const header = x.headers.Authorization ?? "";
      const [scheme, fields] = header.split(" ");
      const [agentId, ts, nonce, sig] = (fields ?? "").split(":");
      expect([scheme, agentId]).toEqual(["TPS-Ed25519", "operator-a"]);
      expect(
        verify(
          null,
          Buffer.from(`${agentId}:${ts}:${nonce}:PUT:${path}`),
          publicKey,
          Buffer.from(sig ?? "", "base64"),
        ),
      ).toBe(true);
    }
    // A pair replayed after its first write completes is not resent by that store instance; a
    // restarted store reaches the same record id.
    await store.write(receipts[0]);
    await store.write(receipts[1]);
    expect(sent).toHaveLength(2);
    await flairReceiptStore(client, "operator-a").write(receipts[0]);
    expect(sent).toHaveLength(3);
    expect(new URL(sent[2]?.url ?? "http://x/").pathname).toBe(
      new URL(sent[0]?.url ?? "").pathname,
    );
    expect(store.identity).toBe("operator-a");
  });

  it("(R11 1) the seam fake models metadata typing for untagged receipt PUTs: an ordinary non-JSON string and no metadata are accepted; object metadata, which the store sent before round 10, gets the 400", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const keyFile = join(hostRoot, "operator-a.key");
    writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const client = new FlairHttpClient({
      url: "http://127.0.0.1:9",
      agentId: "operator-a",
      keyFile,
      fetchImpl: flairMemoryFakeReply,
    });
    expect(
      await client.write("{}", { id: "plain-metadata", metadata: "an ordinary string, not JSON" }),
    ).toMatchObject({ id: "plain-metadata" });
    expect(await client.write("{}", { id: "no-metadata" })).toMatchObject({ id: "no-metadata" });
    await expect(
      client.write("{}", { id: "object-metadata", metadata: { kind: "google-broker-receipt" } }),
    ).rejects.toThrow("-> 400");
  });

  it("(R10 1) a non-2xx from Flair's Memory endpoint fails the receipt write: the store's write rejects and the setup probe stops at its intent receipt with RECEIPT_UNAVAILABLE, before any Google request", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const keyFile = join(hostRoot, "operator-a.key");
    writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const puts: string[] = [];
    const client = new FlairHttpClient({
      url: "http://127.0.0.1:9",
      agentId: "operator-a",
      keyFile,
      fetchImpl: async (url, init) => {
        puts.push(`${init.method} ${new URL(url).pathname}`);
        return { ok: false, status: 503, text: async () => "unavailable" };
      },
    });
    const store = flairReceiptStore(client, "operator-a");
    await expect(
      store.write({ kind: "intent", receiptId: "r-1", operation: "users.getProfile" }),
    ).rejects.toThrow("-> 503");
    const fake = fakeGoogle(() => ({ json: { emailAddress: ACCOUNT } }));
    const closure = createSetupClosure({
      services: fake.services,
      receipts: store,
      issuer: "operator-a",
      agent: AGENT,
      account: ACCOUNT,
      labels: [],
      calendars: 0,
    });
    expect(await closure.probe({ method: "GET", name: "users.getProfile", path: PROFILE })).toEqual(
      { ok: false, code: "RECEIPT_UNAVAILABLE" },
    );
    expect(fake.seen).toEqual([]);
    expect(puts).toEqual([
      `PUT /Memory/${receiptRecordId("intent", "r-1")}`,
      expect.stringMatching(/^PUT \/Memory\/google-receipt-intent-/),
    ]);
  });

  it("the setup probe's bounded read applies through the production transport", async () => {
    const r = await drive({
      google: setupGoogle({
        profile: () => ({
          body: (async function* () {
            for (let i = 0; i < 64; i += 1) yield new Uint8Array(64 * 1024);
          })(),
        }),
      }),
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain("the users.getProfile probe failed (RESPONSE_TOO_LARGE)");
    expect(RESPONSE_LIMIT_BYTES).toBe(1024 * 1024);
  });
});

describe("bob#478 stage 2 — the canary", () => {
  it("(H) a full fake setup, a read through the production transport and a revoke leave no plaintext client secret, code, verifier, access or refresh token in any scanned file (every file except the OAuth client file, which holds the client secret by design), spawn argv, environment value, output, error or receipt", async () => {
    const C = {
      clientSecret: "canary-client-secret-q7",
      code: "canary-code-w3",
      verifier: "canaryVerifierCanaryVerifierCanaryVerifier0",
      access: "canary-access-token-r5",
      refresh: "canary-refresh-token-t9",
    };
    // The injected random source yields the canary verifier for each PKCE call.
    expect(Buffer.from(C.verifier, "base64url").toString("base64url")).toBe(C.verifier);
    expect(C.verifier).toHaveLength(43);
    let draws = 0;
    const random = (size: number) => {
      draws += 1;
      return draws % 2 === 1 ? Buffer.from(C.verifier, "base64url") : Buffer.alloc(size, draws);
    };
    const home = join(hostRoot, "home");
    const root = join(home, ".bob", "host");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeOAuthClient(root, { installed: { client_id: CLIENT_ID, client_secret: C.clientSecret } });
    const grantPath = join(home, "grant-request.json");
    writeFileSync(grantPath, JSON.stringify(grantRequest()));
    // The real keychain adapter over a recording fake of /usr/bin/security.
    const keychainFile = join(home, "fake.keychain-db");
    writeFileSync(keychainFile, "");
    const items = new Map<string, string>();
    const spawns: Array<readonly string[]> = [];
    const run: SecurityRun = async (args, stdin) => {
      spawns.push(args);
      const flag = (list: readonly string[], f: string) => list[list.indexOf(f) + 1] ?? "";
      if (args[0] === "-i") {
        const words = (stdin ?? "").trim().split(/\s+/);
        items.set(flag(words, "-s"), Buffer.from(flag(words, "-X"), "hex").toString("utf8"));
        return { code: 0, stdout: "" };
      }
      const value = items.get(flag(args, "-s"));
      if (value === undefined) return { code: ITEM_NOT_FOUND_EXIT, stdout: "" };
      if (args[0] === "delete-generic-password") items.delete(flag(args, "-s"));
      return { code: 0, stdout: args[0] === "find-generic-password" ? `${value}\n` : "" };
    };
    const keychain = new SecurityKeychain({ keychainPath: keychainFile, run });
    let refreshReply: FakeReply = {
      json: { access_token: `${C.access}-refreshed`, expires_in: 3599 },
    };
    const google = setupGoogle({
      exchange: (form, service) =>
        form.grant_type === "authorization_code"
          ? {
              json: {
                access_token: `${C.access}-${service}`,
                refresh_token: `${C.refresh}-${service}`,
                expires_in: 3599,
                scope: GOOGLE_SCOPES[service],
              },
            }
          : refreshReply,
    });
    const term = terminal(google.consents, (auth) => {
      const n = google.consents.size;
      const scope = auth.searchParams.get("scope") ?? "";
      google.consents.set(
        `${C.code}-${n}`,
        scope === GOOGLE_SCOPES.calendar ? "calendar" : "gmail",
      );
      return `${auth.searchParams.get("redirect_uri")}/?state=${encodeURIComponent(auth.searchParams.get("state") ?? "")}&code=${C.code}-${n}&scope=${encodeURIComponent(scope)}`;
    });
    const receipts = memoryReceipts("operator-a");
    const err: string[] = [];
    const errors: unknown[] = [];
    const io = {
      hostRoot: root,
      egress: google.egress,
      keychain: async () => keychain,
      receipts: () => receipts.store,
      out: term.out,
      err: (l: string) => err.push(l),
      setup: { random, now, consentTimeoutMs: 5_000 },
    };
    const printed: string[] = [];
    const original = {
      out: process.stdout.write.bind(process.stdout),
      err: process.stderr.write.bind(process.stderr),
      log: console.log,
      error: console.error,
    };
    process.stdout.write = ((chunk: unknown) => {
      printed.push(String(chunk));
      return true;
    }) as never;
    process.stderr.write = ((chunk: unknown) => {
      printed.push(String(chunk));
      return true;
    }) as never;
    console.log = (...a: unknown[]) => printed.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => printed.push(a.map(String).join(" "));
    try {
      expect(
        await runGoogleCommand(
          ["setup"],
          { agent: AGENT, grant: grantPath, "operator-key": "/k" },
          io,
        ),
      ).toBe(0);
      expect(items.size).toBe(2);
      const granted = readGooglePolicy(root, AGENT) as GooglePolicy;
      const ctx = { hostRoot: root, granted, keychain, egress: google.egress, now };
      const grant = openGoogleGrant({
        hostRoot: root,
        agent: AGENT,
        services: googleBrokerServices(ctx),
        receipts: receipts.store,
        now,
      });
      try {
        const read = await admittedDispatch(
          admissionDouble(talkOrigin()).admission,
          grant,
          listOp({ labelIds: ["INBOX"] }),
        );
        expect(read.status, JSON.stringify(read)).toBe("ok");
      } finally {
        closeGoogleGrant(grant);
      }
      // A refusal carrying the stored refresh token's outcome: Google refuses it.
      clearCachedTokens(AGENT);
      refreshReply = {
        status: 400,
        json: { error: "invalid_grant", error_description: C.refresh },
      };
      await accessTokenFor(ctx, "gmail").catch((e: unknown) => errors.push(e));
      expect(errors).toHaveLength(1);
      expect(await runGoogleCommand(["revoke"], { agent: AGENT }, io)).toBe(0);
      expect(items.size).toBe(0);
      await accessTokenFor(ctx, "gmail").catch((e: unknown) => errors.push(e));
      expect(errors).toHaveLength(2);
    } catch (e) {
      errors.push(e);
      throw e;
    } finally {
      process.stdout.write = original.out;
      process.stderr.write = original.err;
      console.log = original.log;
      console.error = original.error;
    }
    // Google was sent each value where it belongs (so the canaries were live)...
    const sent = google.seen
      .map((s) => `${s.url} ${s.body ?? ""} ${JSON.stringify(s.headers)}`)
      .join("\n");
    for (const value of Object.values(C)) expect(sent).toContain(value);
    // ...and none of them appears anywhere else.
    // The operator's client file is the client secret's source; every other file is scanned.
    const files = (readdirSync(home, { recursive: true }) as string[])
      .map((f) => join(home, f))
      .filter((f) => f !== googleClientPath(root));
    const fileText = files
      .map((f) => {
        try {
          return readFileSync(f, "latin1");
        } catch {
          return "";
        }
      })
      .join("\n");
    expect(files.some((f) => f.endsWith("policy.json"))).toBe(true);
    const places: Record<string, string> = {
      files: fileText,
      argv: spawns.map((a) => a.join(" ")).join("\n"),
      env: Object.values(process.env).join("\n"),
      output: [...term.lines, ...err, ...printed].join("\n"),
      errors: errors
        .map((e) => `${(e as Error)?.message}\n${(e as Error)?.stack}\n${String(e)}`)
        .join("\n"),
      receipts: JSON.stringify(receipts.written),
    };
    for (const [where, text] of Object.entries(places)) {
      for (const [name, value] of Object.entries(C)) {
        expect(text.includes(value), `${name} in ${where}`).toBe(false);
      }
    }
  }, 30_000);
});

describe("bob#478 stage 2 round 14 — the state check, the rollback order and the receipt deadline", () => {
  it("(R14 2) a wrong state of the expected byte length, through the real callback listener, ends setup: no token exchange and nothing stored", async () => {
    let lengths: number[] = [];
    const r = await drive({
      act: (auth, code) => {
        const expected = auth.searchParams.get("state") ?? "";
        const wrong = `${expected.slice(0, -1)}${expected.endsWith("A") ? "B" : "A"}`;
        lengths = [Buffer.byteLength(expected), Buffer.byteLength(wrong)];
        return `${auth.searchParams.get("redirect_uri")}/?code=${code}&state=${wrong}`;
      },
    });
    expect(lengths).toEqual([43, 43]);
    expect(r.code).toBe(1);
    expect(r.text).toContain("state does not match; no code was exchanged");
    expect(r.google.seen.filter((s) => s.url === TOKEN_URL)).toEqual([]);
    expect(r.google.seen).toEqual([]);
    expect(r.keychain.entries.size).toBe(0);
    expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
  });

  /** Deletes from the keychain and revokes at Google, logged in one sequence. */
  function tracked(revokeReply: (token: string) => FakeReply) {
    const events: string[] = [];
    const k = memoryKeychain();
    const keychain = {
      ...k,
      store: {
        ...k.store,
        delete: async (agent: string, service: "gmail" | "calendar") => {
          events.push(`delete ${service}`);
          return k.store.delete(agent, service);
        },
      },
    };
    const google = setupGoogle({
      revoke: (token) => {
        events.push(`revoke ${token}`);
        return revokeReply(token);
      },
    });
    return { events, k, keychain, google };
  }
  const failPolicyWrite = (): never => {
    throw new Error("disk full");
  };

  it("(R14 5) a 503 on the gmail revoke during rollback keeps the gmail entry and names it and the retry path; calendar, revoked, is deleted; a later bob google revoke revokes and removes the kept entry", async () => {
    const t = tracked((token) =>
      token === "1//gmail-refresh" ? { status: 503, json: {} } : { status: 200 },
    );
    const r = await drive({ google: t.google, keychain: t.keychain, writePolicy: failPolicyWrite });
    expect(r.code).toBe(1);
    expect(t.events).toEqual([
      "revoke 1//gmail-refresh",
      "revoke 1//calendar-refresh",
      "delete calendar",
    ]);
    expect([...t.k.entries.keys()]).toEqual([`bob/${AGENT}/gmail`]);
    expect(t.k.entries.get(`bob/${AGENT}/gmail`)?.reveal()).toBe("1//gmail-refresh");
    expect(r.lines).toContain(
      `  gmail: Google did not confirm the refresh token's revocation; keychain entry bob/${AGENT}/gmail kept: run bob google revoke to retry`,
    );
    expect(r.text).not.toContain("token(s) this setup obtained");
    // The retry: revoke needs no policy; it revokes the kept token, then removes its entry.
    const retry = setupGoogle();
    const code = await revokeGoogleGrant({
      hostRoot,
      agent: AGENT,
      keychain: t.k.store,
      egress: retry.egress,
      out: () => {},
    });
    expect(code).toBe(0);
    expect(revokedTokens(retry.seen)).toEqual(["1//gmail-refresh"]);
    expect(t.k.entries.size).toBe(0);
  });

  it("(R14 5) a gmail revoke answered 400 invalid_token, or 200, is followed by the entry's delete; the rollback is clean", async () => {
    const replies: FakeReply[] = [
      { status: 400, json: { error: "invalid_token" } },
      { status: 200 },
    ];
    for (const reply of replies) {
      const t = tracked((token) => (token === "1//gmail-refresh" ? reply : { status: 200 }));
      const r = await drive({
        google: t.google,
        keychain: t.keychain,
        writePolicy: failPolicyWrite,
      });
      expect(r.code).toBe(1);
      expect(t.events, String(reply.status)).toEqual([
        "revoke 1//gmail-refresh",
        "delete gmail",
        "revoke 1//calendar-refresh",
        "delete calendar",
      ]);
      expect(t.k.entries.size).toBe(0);
      expect(r.text).toContain("revoked 2 token(s) this setup obtained");
    }
  });

  it("(R14 6) a receipt write to a Flair that never answers fails at the store's injected bound: setup refuses at its first probe and rolls back", async () => {
    expect(RECEIPT_WRITE_TIMEOUT_MS).toBe(10_000);
    const { privateKey } = generateKeyPairSync("ed25519");
    const keyFile = join(hostRoot, "operator-a.key");
    writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    let puts = 0;
    const client = new FlairHttpClient({
      url: "http://127.0.0.1:9",
      agentId: "operator-a",
      keyFile,
      fetchImpl: () => {
        puts += 1;
        return new Promise(() => {});
      },
    });
    const store = flairReceiptStore(client, "operator-a", 50);
    const started = Date.now();
    const r = await drive({
      receipts: { store } as unknown as ReturnType<typeof memoryReceipts>,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r.code).toBe(1);
    expect(r.text).toContain("the users.getProfile probe failed (RECEIPT_UNAVAILABLE)");
    expect(puts).toBe(1);
    expect(r.google.seen.some((s) => new URL(s.url).pathname === PROFILE)).toBe(false);
    expect(revokedTokens(r.google.seen)).toEqual(["1//gmail-refresh"]);
    expect(r.keychain.entries.size).toBe(0);
    expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);
  }, 5_000);
});

describe("bob#478 stage 2 round 15 — a retry is promised only for a confirmed entry", () => {
  /** A keychain whose gmail write fails, before storing (`before`) or after (`after`). */
  function failingGmailWrite(when: "before" | "after") {
    const k = memoryKeychain();
    const keychain = {
      ...k,
      store: {
        ...k.store,
        write: async (agent: string, service: "gmail" | "calendar", token: Secret) => {
          if (service === "gmail" && when === "before") throw new Error("keychain write failed");
          await k.store.write(agent, service, token);
          if (service === "gmail") throw new Error("keychain write reported a failure");
        },
      },
    };
    return { k, keychain };
  }
  const google503 = () => setupGoogle({ revoke: () => ({ status: 503, json: {} }) });
  const KEPT = `  gmail: Google did not confirm the refresh token's revocation; keychain entry bob/${AGENT}/gmail kept: run bob google revoke to retry`;
  const MANUAL = `  gmail: Google did not confirm the refresh token's revocation, and no keychain entry bob/${AGENT}/gmail holding it could be confirmed: remove bob's access on the Google account's third-party connections page (myaccount.google.com/connections)`;

  it("(R15 1a) a gmail keychain write that fails before storing, with Google's revocation failing: no entry, so the manual remedy, not a retry", async () => {
    const t = failingGmailWrite("before");
    const r = await drive({ google: google503(), keychain: t.keychain });
    expect(r.code).toBe(1);
    expect(t.k.entries.size).toBe(0);
    expect(r.lines).toContain(MANUAL);
    expect(r.lines).not.toContain(KEPT);
    expect(r.text).not.toContain("1//gmail-refresh");
    expect(revokedTokens(r.google.seen)).toEqual(["1//gmail-refresh", "1//calendar-refresh"]);
  });

  it("(R15 1b) a gmail keychain write that stores and then throws, with Google's revocation failing: the entry holds the token, so it is kept for bob google revoke", async () => {
    const t = failingGmailWrite("after");
    const r = await drive({ google: google503(), keychain: t.keychain });
    expect(r.code).toBe(1);
    expect([...t.k.entries.keys()]).toEqual([`bob/${AGENT}/gmail`]);
    expect(t.k.entries.get(`bob/${AGENT}/gmail`)?.reveal()).toBe("1//gmail-refresh");
    expect(r.lines).toContain(KEPT);
    expect(r.lines).not.toContain(MANUAL);
    expect(r.text).not.toContain("1//gmail-refresh");
  });

  it("(R16 1a) after a gmail write attempt the entry holds a different token, with Google's revocation failing: the manual remedy, no retry promise, and that entry untouched", async () => {
    const k = memoryKeychain();
    const keychain = {
      ...k,
      store: {
        ...k.store,
        write: async (agent: string, service: "gmail" | "calendar", token: Secret) => {
          if (service !== "gmail") return k.store.write(agent, service, token);
          // Another writer's token is in the entry; this write stored nothing.
          k.entries.set(`bob/${agent}/gmail`, new Secret("1//other-refresh"));
          throw new Error("keychain write failed");
        },
      },
    };
    const r = await drive({ google: google503(), keychain });
    expect(r.code).toBe(1);
    expect(r.lines).toContain(MANUAL);
    expect(r.lines).not.toContain(KEPT);
    expect(r.text).not.toContain("kept: run bob google revoke");
    expect(r.text).not.toContain("1//gmail-refresh");
    expect(r.text).not.toContain("1//other-refresh");
    expect([...k.entries.keys()]).toEqual([`bob/${AGENT}/gmail`]);
    expect(k.entries.get(`bob/${AGENT}/gmail`)?.reveal()).toBe("1//other-refresh");
  });

  it("(R16 1b) a gmail write that fails, then a keychain read-back that throws, with Google's revocation failing: setup resolves to 1 with the manual remedy, no retry promise, and still attempts the remaining revocations", async () => {
    const k = memoryKeychain();
    let attempted = false;
    const keychain = {
      ...k,
      store: {
        ...k.store,
        read: async (agent: string, service: "gmail" | "calendar") => {
          if (attempted) throw new GoogleKeychainError("a keychain read failed");
          return k.store.read(agent, service);
        },
        write: async (agent: string, service: "gmail" | "calendar", token: Secret) => {
          attempted = true;
          if (service === "gmail") throw new Error("keychain write failed");
          return k.store.write(agent, service, token);
        },
      },
    };
    const google = google503();
    const run = drive({ google, keychain });
    await expect(run).resolves.toMatchObject({ code: 1 });
    const r = await run;
    expect(r.lines).toContain(MANUAL);
    expect(r.lines).not.toContain(KEPT);
    expect(r.text).not.toContain("kept: run bob google revoke");
    expect(r.text).not.toContain("1//gmail-refresh");
    expect(r.text).not.toContain("1//calendar-refresh");
    expect(revokedTokens(google.seen)).toEqual(["1//gmail-refresh", "1//calendar-refresh"]);
    expect(k.entries.size).toBe(0);
  });
});
