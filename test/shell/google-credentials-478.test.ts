// bob#478 stage 2: access tokens and the production transport, on a fake
// Google `fetch`. The proxy refusal is checked on every request (this file
// under bun; google-transport-node-478.test.ts under node), the token refresh
// never starts a consent, and the bearer header is added inside the transport.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import {
  admittedDispatch,
  bumpGrantEpoch,
  closeGoogleGrant,
  type GoogleGrant,
  openGoogleGrant,
} from "../../src/shell/google-broker/core.js";
import {
  accessTokenFor,
  cachedTokenCount,
  clearCachedTokens,
  EXPIRY_MARGIN_MS,
  googleBrokerServices,
  googleClientPath,
  MAX_TOKEN_LIFETIME_MS,
  readOAuthClient,
} from "../../src/shell/google-broker/credentials.js";
import { RESPONSE_LIMIT_BYTES } from "../../src/shell/google-broker/dispatch.js";
import {
  memoryKeychain,
  type RefreshTokenStore,
  Secret,
} from "../../src/shell/google-broker/keychain.js";
import { exchangeCode } from "../../src/shell/google-broker/oauth.js";
import { googlePolicyPath, writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { revokeGoogleGrant } from "../../src/shell/google-broker/revoke.js";
import {
  AUTH_RESPONSE_LIMIT_BYTES,
  bearerTransport,
  GOOGLE_REQUEST_TIMEOUT_MS,
  type GoogleEgress,
  globalGoogleFetch,
  sendToGoogle,
} from "../../src/shell/google-broker/transport.js";
import { PROXY_VARIABLES } from "../../src/shell/provenance-guard.js";
import {
  AGENT,
  admissionDouble,
  basePolicy,
  CLIENT_ID,
  CLIENT_SECRET,
  type FakeReply,
  FETCH_REDIRECT_STATUSES,
  fakeEgress,
  formOf,
  listOp,
  memoryReceipts,
  type SeenFetch,
  TOKEN_URL,
  talkOrigin,
  writeOAuthClient,
} from "./google-fake-478.js";

let hostRoot: string;
const opened: GoogleGrant[] = [];
const ENDPOINT_REFUSED =
  "GOOGLE_ENDPOINT_REFUSED: the request's URL, method, redirect setting or bearer placement is not allowed";
const TOKEN_FAILED =
  "GOOGLE_TOKEN_FAILED: the Google token request failed or returned no usable access token";
const REDIRECT_REFUSED =
  "GOOGLE_REDIRECT_REFUSED: Google answered with a redirect, which bob does not follow";

/**
 * The message a promise rejects with. `toThrow(string)` matches a substring,
 * so a full message is pinned with `expect(await rejection(p)).toBe(...)`.
 */
async function rejection(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error("expected a rejection, but the promise resolved");
}

beforeEach(() => {
  hostRoot = mkdtempSync(join(tmpdir(), "bob-478-cred-"));
  clearCachedTokens(AGENT);
});

afterEach(() => {
  for (const g of opened.splice(0)) closeGoogleGrant(g);
  clearCachedTokens(AGENT);
  rmSync(hostRoot, { recursive: true, force: true });
});

const now = () => new Date("2026-11-01T12:00:00Z");
const REFRESH = "1//refresh-gmail";
const API_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages?labelIds=INBOX";
const inbox = () => listOp({ labelIds: ["INBOX"] });

function context(
  reply: (req: SeenFetch) => FakeReply | Promise<FakeReply>,
  env: Record<string, string | undefined> = {},
) {
  writeGooglePolicy(hostRoot, basePolicy());
  writeOAuthClient(hostRoot);
  const k = memoryKeychain();
  k.entries.set(`bob/${AGENT}/gmail`, new Secret(REFRESH));
  const g = fakeEgress(reply, env);
  const ctx = { hostRoot, granted: basePolicy(), keychain: k.store, egress: g.egress, now };
  return { k, g, ctx };
}

let issued = 0;
const tokenReply = (req: SeenFetch): FakeReply =>
  req.url === TOKEN_URL
    ? { json: { access_token: `ya29.access-${++issued}`, expires_in: 3599, token_type: "Bearer" } }
    : { json: { messages: [{ id: "m1" }], resultSizeEstimate: 1 } };

describe("bob#478 stage 2 — the proxy refusal (bun)", () => {
  const send = (egress: GoogleEgress) => sendToGoogle(egress, { method: "GET", url: API_URL });

  it("each proxy variable, in either case, refuses before any request; NO_PROXY does not lift it; unset sends", async () => {
    expect([...PROXY_VARIABLES].sort()).toEqual(
      ["ALL_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "all_proxy", "http_proxy", "https_proxy"].sort(),
    );
    for (const name of PROXY_VARIABLES) {
      for (const value of ["http://proxy.example:3128", ""]) {
        const g = fakeEgress(() => ({ json: {} }), { [name]: value, NO_PROXY: "*" });
        await expect(send(g.egress), name).rejects.toThrow("GOOGLE_TRANSPORT_PROXY_REFUSED");
        expect(g.seen.length, name).toBe(0);
      }
    }
    const control = fakeEgress(() => ({ json: {} }), { NO_PROXY: "*" });
    expect((await send(control.egress)).status).toBe(200);
    expect(control.seen.length).toBe(1);
  });

  it("is checked per request, not when the transport is built", async () => {
    const env: Record<string, string | undefined> = {};
    const g = fakeEgress(() => ({ json: {} }), env);
    const transport = bearerTransport(g.egress, async () => new Secret("ya29.fixed"));
    const input = { method: "GET", url: API_URL, redirect: "error" } as const;
    expect((await transport.request(input)).status).toBe(200);
    env.ALL_PROXY = "socks5://proxy.example:1080";
    await expect(transport.request(input)).rejects.toThrow("GOOGLE_TRANSPORT_PROXY_REFUSED");
    delete env.ALL_PROXY;
    expect((await transport.request(input)).status).toBe(200);
    expect(g.seen.length).toBe(2);
  });

  it("an injected proxy dispatcher still refuses while a variable is set; the transport's own init carries no dispatcher, agent or proxy", async () => {
    let throughProxy = 0;
    const g = fakeEgress(() => ({ json: {} }), { HTTPS_PROXY: "http://proxy.example:3128" });
    const viaProxy: GoogleEgress = {
      env: g.egress.env,
      fetch: (url, init) => {
        throughProxy += 1;
        return g.egress.fetch(url, {
          ...init,
          dispatcher: { proxy: "http://proxy.example:3128" },
        } as never);
      },
    };
    await expect(send(viaProxy)).rejects.toThrow("GOOGLE_TRANSPORT_PROXY_REFUSED");
    expect(throughProxy).toBe(0);
    const clean = fakeEgress(() => ({ json: {} }));
    await sendToGoogle(clean.egress, {
      method: "POST",
      url: TOKEN_URL,
      form: new URLSearchParams({ grant_type: "refresh_token" }),
    });
    await send(clean.egress);
    expect(clean.seen.map((s) => s.initKeys)).toEqual([
      ["body", "headers", "method", "redirect", "signal"],
      ["headers", "method", "redirect", "signal"],
    ]);
  });

  it("bearer tokens go only to the fixed API origins; any other URL refuses before any request", async () => {
    const g = fakeEgress(() => ({ json: {} }));
    const bearer = new Secret("ya29.fixed");
    for (const url of [
      "https://evil.example/gmail/v1/users/me/messages",
      "https://gmail.googleapis.com.evil.example/gmail/v1/users/me/messages",
      "http://gmail.googleapis.com/gmail/v1/users/me/messages",
      "https://oauth2.googleapis.com/tokeninfo",
      "https://accounts.google.com/o/oauth2/token",
    ]) {
      await expect(sendToGoogle(g.egress, { method: "GET", url, bearer }), url).rejects.toThrow(
        "GOOGLE_ENDPOINT_REFUSED",
      );
    }
    // (R9 1) A bearer token placed on an OAuth endpoint: the full message.
    expect(
      await rejection(sendToGoogle(g.egress, { method: "POST", url: TOKEN_URL, bearer })),
    ).toBe(ENDPOINT_REFUSED);
    const transport = bearerTransport(g.egress, async () => bearer);
    await expect(
      transport.request({ method: "GET", url: "https://evil.example/x", redirect: "error" }),
    ).rejects.toThrow("GOOGLE_ENDPOINT_REFUSED");
    expect(g.seen).toEqual([]);
  });

  it("(R7 3) a wrong method on an allowed API URL refuses with the full endpoint-refusal message, before any token or request", async () => {
    const g = fakeEgress(() => ({ json: {} }));
    let tokenAsked = false;
    const transport = bearerTransport(g.egress, async () => {
      tokenAsked = true;
      return new Secret("ya29.fixed");
    });
    const input = {
      method: "POST",
      url: "https://gmail.googleapis.com/gmail/v1/users/me/messages",
      redirect: "error",
    } as unknown as Parameters<typeof transport.request>[0];
    expect(await rejection(transport.request(input))).toBe(ENDPOINT_REFUSED);
    expect(tokenAsked).toBe(false);
    expect(g.seen).toEqual([]);
  });
});

describe("bob#478 stage 2 round 8 — the full refusal messages", () => {
  it("(R8 2) the broker transport refuses a URL outside the allowlist, a wrong method and a redirect setting other than error, each with the full message", async () => {
    const g = fakeEgress(() => ({ json: {} }));
    let tokenAsked = false;
    const transport = bearerTransport(g.egress, async () => {
      tokenAsked = true;
      return new Secret("ya29.fixed");
    });
    const api = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
    for (const input of [
      { method: "GET", url: "https://evil.example/gmail/v1/users/me/messages", redirect: "error" },
      { method: "POST", url: api, redirect: "error" },
      { method: "GET", url: api, redirect: "follow" },
    ]) {
      expect(
        await rejection(
          transport.request(input as unknown as Parameters<typeof transport.request>[0]),
        ),
        JSON.stringify(input),
      ).toBe(ENDPOINT_REFUSED);
    }
    expect(tokenAsked).toBe(false);
    expect(g.seen).toEqual([]);
  });

  it("(R8 3) a code exchange that gets a non-200 reply or unreadable JSON is GOOGLE_TOKEN_FAILED with the full message", async () => {
    const replies: FakeReply[] = [
      { status: 500, json: {} },
      { status: 400, json: { error: "invalid_request" } },
      {
        body: (async function* () {
          yield new TextEncoder().encode("not json");
        })(),
      },
    ];
    for (const reply of replies) {
      const g = fakeEgress(() => reply);
      expect(
        await rejection(
          exchangeCode(g.egress, {
            client: { clientId: CLIENT_ID, clientSecret: new Secret(CLIENT_SECRET) },
            code: new Secret("code-a"),
            verifier: new Secret("v".repeat(43)),
            redirectUri: "http://127.0.0.1:1234",
          }),
        ),
      ).toBe(TOKEN_FAILED);
    }
  });
});

describe("bob#478 stage 2 — the token refresh", () => {
  it("posts grant_type=refresh_token with the keychain's token and the client's id and secret to the fixed token endpoint; a hostile token_uri is never requested", async () => {
    const { g, ctx } = context(tokenReply);
    writeOAuthClient(hostRoot, {
      installed: {
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        token_uri: "https://evil.example/token",
        auth_uri: "https://evil.example/auth",
      },
    });
    const token = await accessTokenFor(ctx, "gmail");
    expect(token.reveal()).toStartWith("ya29.access-");
    expect(g.seen.map((s) => [s.method, s.url, s.redirect])).toEqual([
      ["POST", TOKEN_URL, "error"],
    ]);
    expect(formOf(g.seen[0] as SeenFetch)).toEqual({
      grant_type: "refresh_token",
      refresh_token: REFRESH,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    expect(g.seen[0]?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  });

  it("invalid_grant yields GOOGLE_REAUTH_REQUIRED with no provider text, and starts no consent: the token endpoint is the only request", async () => {
    const { g, ctx } = context(() => ({
      status: 400,
      json: { error: "invalid_grant", error_description: "Token has been expired or revoked." },
    }));
    const err = await accessTokenFor(ctx, "gmail").then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toBe(
      "GOOGLE_REAUTH_REQUIRED: Google refused the stored credential; rerun bob google setup",
    );
    expect(`${err?.message}${err?.stack}${inspect(err)}`).not.toContain("expired or revoked");
    expect(g.seen.map((s) => s.url)).toEqual([TOKEN_URL]);
    expect(cachedTokenCount(AGENT)).toBe(0);
  });

  it("an absent entry is GOOGLE_REAUTH_REQUIRED with no request; a locked keychain is GOOGLE_KEYCHAIN_UNAVAILABLE", async () => {
    const { g, ctx, k } = context(tokenReply);
    await expect(accessTokenFor(ctx, "calendar")).rejects.toThrow("GOOGLE_REAUTH_REQUIRED");
    k.state.unavailable = true;
    await expect(accessTokenFor(ctx, "gmail")).rejects.toThrow("GOOGLE_KEYCHAIN_UNAVAILABLE");
    expect(g.seen).toEqual([]);
  });

  it("a grant that ends while an absent entry is read is GRANT_STALE", async () => {
    const { ctx, k } = context(tokenReply);
    k.store.read = async () => {
      writeGooglePolicy(hostRoot, basePolicy({ status: "revoking" }));
      return undefined;
    };
    await expect(accessTokenFor(ctx, "calendar")).rejects.toThrow("GRANT_STALE");
  });

  it("a 3xx from the token endpoint refuses; a 500, a token-less reply, an oversized reply, unreadable JSON or a malformed access token is GOOGLE_TOKEN_FAILED with the full message", async () => {
    const cases: Array<[FakeReply, string]> = [
      [{ status: 302, json: {} }, "GOOGLE_REDIRECT_REFUSED"],
      [{ status: 307, json: { access_token: "ya29.redirected" } }, "GOOGLE_REDIRECT_REFUSED"],
      [{ status: 500, json: {} }, TOKEN_FAILED],
      [{ json: { token_type: "Bearer" } }, TOKEN_FAILED],
      [{ json: { access_token: "x".repeat(70 * 1024) } }, TOKEN_FAILED],
      [
        {
          body: (async function* () {
            yield new TextEncoder().encode("not json");
          })(),
        },
        TOKEN_FAILED,
      ],
      // (R8 3) Present but malformed: the refresh path's character check.
      [{ json: { access_token: "ya29 not a token!", expires_in: 3599 } }, TOKEN_FAILED],
    ];
    for (const [reply, expected] of cases) {
      const { ctx } = context(() => reply);
      const message = await rejection(accessTokenFor(ctx, "gmail"));
      // A GOOGLE_TOKEN_FAILED case pins the whole message; a redirect, its code.
      if (expected === TOKEN_FAILED) expect(message).toBe(TOKEN_FAILED);
      else expect(message, expected).toStartWith(`${expected}: `);
      expect(cachedTokenCount(AGENT)).toBe(0);
    }
  });

  it("the holder serves a cached token while the grant on disk is the one it is for; any other policy, or its expiry, clears it and refuses, also when only the keychain read or the token request saw it", async () => {
    const other: Array<[string, () => void]> = [
      ["revoked", () => writeGooglePolicy(hostRoot, basePolicy({ status: "revoking" }))],
      ["replaced", () => writeGooglePolicy(hostRoot, basePolicy({ revision: 2 }))],
      [
        "same revision, less",
        () => writeGooglePolicy(hostRoot, basePolicy({ operations: ["messages.list"] })),
      ],
      ["missing", () => rmSync(googlePolicyPath(hostRoot, AGENT))],
      ["unreadable", () => writeFileSync(googlePolicyPath(hostRoot, AGENT), "not json")],
    ];
    const back = () => writeGooglePolicy(hostRoot, basePolicy());
    for (const [name, change] of other) {
      const { g, k, ctx } = context(tokenReply);
      const first = await accessTokenFor(ctx, "gmail");
      expect((await accessTokenFor(ctx, "gmail")).reveal(), name).toBe(first.reveal());
      change();
      expect(await rejection(accessTokenFor(ctx, "gmail")), name).toStartWith("GRANT_STALE");
      expect([cachedTokenCount(AGENT), g.seen.length], name).toEqual([0, 1]);
      back();
      // Changed while the keychain is read, and put back when the request has failed.
      const read: RefreshTokenStore["read"] = async (...entry) => {
        change();
        return k.store.read(...entry);
      };
      const during = accessTokenFor({ ...ctx, keychain: { ...k.store, read } }, "gmail");
      expect(await rejection(during.finally(back)), name).toStartWith("GRANT_STALE");
      expect([cachedTokenCount(AGENT), g.seen.length], name).toEqual([0, 1]);
      // Changed while Google answers.
      const late = fakeEgress((req) => {
        change();
        return tokenReply(req);
      });
      const after = accessTokenFor({ ...ctx, egress: late.egress }, "gmail");
      expect(await rejection(after.finally(back)), name).toStartWith("GRANT_STALE");
      expect([cachedTokenCount(AGENT), late.seen.length], name).toEqual([0, 1]);
    }
    const { g, ctx } = context(tokenReply);
    const until = Date.parse(basePolicy().expiresAt);
    let at = until - 1;
    const clocked = { ...ctx, now: () => new Date(at) };
    await accessTokenFor(clocked, "gmail");
    at = until;
    expect(await rejection(accessTokenFor(clocked, "gmail"))).toStartWith("GRANT_STALE");
    expect([cachedTokenCount(AGENT), g.seen.length]).toEqual([0, 1]);
  });

  it("a lost grant clears the tokens of both services, whichever is asked for", async () => {
    const { g, k, ctx } = context(tokenReply);
    await k.store.write(AGENT, "calendar", new Secret("1//calendar-refresh"));
    await accessTokenFor(ctx, "gmail");
    await accessTokenFor(ctx, "calendar");
    expect([cachedTokenCount(AGENT), g.seen.length]).toEqual([2, 2]);
    writeGooglePolicy(hostRoot, basePolicy({ status: "revoking" }));
    expect(await rejection(accessTokenFor(ctx, "gmail"))).toStartWith("GRANT_STALE");
    expect([cachedTokenCount(AGENT), g.seen.length]).toEqual([0, 2]);
  });

  it("bumpGrantEpoch clears the cached token", async () => {
    const { ctx } = context(tokenReply);
    await accessTokenFor(ctx, "gmail");
    const grant = openGoogleGrant({
      hostRoot,
      agent: AGENT,
      services: googleBrokerServices(ctx),
      receipts: memoryReceipts().store,
      now,
    });
    opened.push(grant);
    expect(cachedTokenCount(AGENT)).toBe(1);
    await bumpGrantEpoch(grant);
    expect(cachedTokenCount(AGENT)).toBe(0);
  });

  it("the Desktop client file: the installed form only, owner-only (the fixture is 0600); web and missing refuse", () => {
    writeOAuthClient(hostRoot);
    expect(readOAuthClient(hostRoot).clientId).toBe(CLIENT_ID);
    chmodSync(googleClientPath(hostRoot), 0o644);
    expect(() => readOAuthClient(hostRoot)).toThrow("GOOGLE_CLIENT_INVALID");
    writeOAuthClient(hostRoot, { web: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } });
    expect(() => readOAuthClient(hostRoot)).toThrow("GOOGLE_CLIENT_INVALID");
    rmSync(googleClientPath(hostRoot));
    expect(() => readOAuthClient(hostRoot)).toThrow("GOOGLE_CLIENT_INVALID");
  });
});

describe("bob#478 stage 2 — the production transport under the broker", () => {
  it("adds the bearer header only on the API request, refuses redirects, and streams the body so the 1 MiB cut applies", async () => {
    let api: FakeReply = { json: { messages: [{ id: "m1" }], resultSizeEstimate: 1 } };
    const { g, ctx } = context((req) => (req.url === TOKEN_URL ? tokenReply(req) : api));
    const grant = openGoogleGrant({
      hostRoot,
      agent: AGENT,
      services: googleBrokerServices(ctx),
      receipts: memoryReceipts().store,
      now,
    });
    opened.push(grant);
    const { admission } = admissionDouble(talkOrigin());
    expect((await admittedDispatch(admission, grant, inbox())).status).toBe("ok");
    const [token, read] = g.seen;
    expect(token?.headers.authorization).toBeUndefined();
    expect(read?.headers.authorization).toMatch(/^Bearer ya29\.access-\d+$/);
    expect([read?.method, read?.redirect]).toEqual(["GET", "error"]);

    api = { status: 302, json: {} };
    expect(await admittedDispatch(admission, grant, inbox())).toEqual({
      status: "denied",
      code: "REDIRECT_REFUSED",
    });
    let chunks = 0;
    api = {
      body: (async function* () {
        for (; chunks < 64; chunks += 1) yield new Uint8Array(64 * 1024);
      })(),
    };
    expect(await admittedDispatch(admission, grant, inbox())).toEqual({
      status: "denied",
      code: "RESPONSE_TOO_LARGE",
    });
    expect(chunks * 64 * 1024).toBeLessThanOrEqual(RESPONSE_LIMIT_BYTES + 64 * 1024);
  });

  it("a refusal while a token is held prints no token under JSON.stringify, util.inspect, Bun.inspect or String()", async () => {
    const { ctx } = context(tokenReply);
    const token = await accessTokenFor(ctx, "gmail");
    writeGooglePolicy(hostRoot, basePolicy({ status: "revoking" }));
    const err = await accessTokenFor(ctx, "gmail").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    for (const shown of [
      JSON.stringify({ err, ctx, token }),
      inspect({ err, ctx, token }, { depth: 6, showHidden: true }),
      Bun.inspect({ err, ctx, token }),
      String(err),
      String(token),
      `${token}`,
    ]) {
      expect(shown).not.toContain(token.reveal());
      expect(shown).not.toContain(REFRESH);
    }
  });
});

describe("a read without a usable token (bob#613)", () => {
  /** Reads the inbox `times` times, and says what the broker answered and what was requested. */
  async function reads(
    reply: (req: SeenFetch) => FakeReply,
    times = 1,
    spoil: (k: ReturnType<typeof memoryKeychain>) => void = () => {},
  ) {
    clearCachedTokens(AGENT);
    const { k, g, ctx } = context(reply);
    spoil(k);
    const receipts = memoryReceipts().store;
    const services = googleBrokerServices(ctx);
    const grant = openGoogleGrant({ hostRoot, agent: AGENT, services, receipts, now });
    opened.push(grant);
    const { admission } = admissionDouble(talkOrigin());
    const results: string[] = [];
    for (let n = 0; n < times; n += 1) {
      const result = await admittedDispatch(admission, grant, inbox());
      results.push(result.status === "denied" ? result.code : result.status);
    }
    closeGoogleGrant(grant);
    return { results, asked: g.seen.map(({ url }) => (url === TOKEN_URL ? "token" : "mail")) };
  }

  it("one-attempt: a token request that fails in any way is not repeated, and no mail is asked for", async () => {
    for (const reply of [
      { status: 400, json: { error: "invalid_grant" } },
      { status: 401, json: { error: "invalid_client" } },
      { status: 429 },
      { status: 500 },
      { status: 302 },
      { json: { token_type: "Bearer" } },
      new Error("connection reset"),
    ]) {
      const answer = () => {
        if (reply instanceof Error) throw reply;
        return reply;
      };
      expect(await reads(answer)).toEqual({ results: ["SERVICE_UNAVAILABLE"], asked: ["token"] });
    }
    const cases: Array<[(k: ReturnType<typeof memoryKeychain>) => void, number]> = [
      [() => rmSync(googleClientPath(hostRoot)), 0],
      [({ entries }) => entries.clear(), 1],
      [({ state }) => Object.assign(state, { unavailable: true }), 1],
    ];
    for (const [spoil, expectedReads] of cases) {
      let keychainReads = 0;
      const count = (k: ReturnType<typeof memoryKeychain>) => {
        const read = k.store.read;
        k.store.read = (...entry) => {
          keychainReads += 1;
          return read(...entry);
        };
        spoil(k);
      };
      expect(await reads(tokenReply, 1, count)).toEqual({
        results: ["SERVICE_UNAVAILABLE"],
        asked: [],
      });
      expect(keychainReads).toBe(expectedReads);
    }
  });

  it("request-fails: a mail request that fails once is still repeated, with the token that is there", async () => {
    let failed = false;
    const reply = (req: SeenFetch) => {
      if (req.url === TOKEN_URL || failed) return tokenReply(req);
      failed = true;
      throw new Error("connection reset");
    };
    expect(await reads(reply)).toEqual({ results: ["ok"], asked: ["token", "mail", "mail"] });
  });

  it("dropped-token: after a 401 for a mail request the next read asks for a new token; after another status it does not", async () => {
    for (const [status, code, more] of [
      [401, "SERVICE_UNAVAILABLE", ["token", "mail"]],
      [403, "UPSTREAM_FAILED", ["mail"]],
    ] as const) {
      let refused = false;
      const reply = (req: SeenFetch) => {
        if (req.url === TOKEN_URL || refused) return tokenReply(req);
        refused = true;
        return { status };
      };
      expect(await reads(reply, 2)).toEqual({
        results: [code, "ok"],
        asked: ["token", "mail", ...more],
      });
    }
  });
});

describe("bob#478 stage 2 round 2 — the recheck before the token POST", () => {
  it("(2) a refresh parked on its keychain read while revoke disables the grant posts nothing and refuses", async () => {
    writeOAuthClient(hostRoot);
    writeGooglePolicy(hostRoot, basePolicy());
    const k = memoryKeychain();
    k.entries.set(`bob/${AGENT}/gmail`, new Secret("1//refresh-gmail"));
    let release!: () => void;
    let parked = false;
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    const parking: RefreshTokenStore = {
      ...k.store,
      read: async (agent, service) => {
        parked = true;
        await opened;
        return k.store.read(agent, service);
      },
    };
    const g = fakeEgress(() => ({ json: { access_token: "ya29.after-revoke", expires_in: 3599 } }));
    const pending = accessTokenFor(
      { hostRoot, granted: basePolicy(), keychain: parking, egress: g.egress, now },
      "gmail",
    );
    pending.catch(() => {});
    try {
      for (let i = 0; i < 5000 && !parked; i += 1) await new Promise((res) => setTimeout(res, 1));
      expect(parked).toBe(true);
      // Revoke step (1): status revoking at revision+1.
      writeGooglePolicy(hostRoot, basePolicy({ status: "revoking", revision: 2 }));
    } finally {
      release();
    }
    await expect(pending).rejects.toThrow("GRANT_STALE");
    expect(g.seen).toEqual([]);
    expect(cachedTokenCount(AGENT)).toBe(0);
  });
});

/** A 127.0.0.1 server playing Google's endpoints, reached through the REAL fetch. */
async function realFetchGoogle(route: (path: string) => { status: number; json?: unknown }) {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    hits.push(path);
    const r = route(path);
    if (r.status >= 300 && r.status < 400) {
      res.writeHead(r.status, { location: "http://127.0.0.1:9/elsewhere" });
      res.end();
      return;
    }
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(JSON.stringify(r.json ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const egress: GoogleEgress = {
    env: () => ({}),
    fetch: (url, init) => {
      const u = new URL(url);
      return globalGoogleFetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, init);
    },
  };
  return {
    egress,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("bob#478 stage 2 round 2 — a 3xx through the real fetch", () => {
  it("(14) token refresh: GOOGLE_REDIRECT_REFUSED, one request", async () => {
    writeOAuthClient(hostRoot);
    writeGooglePolicy(hostRoot, basePolicy());
    const k = memoryKeychain();
    k.entries.set(`bob/${AGENT}/gmail`, new Secret("1//refresh-gmail"));
    const google = await realFetchGoogle(() => ({ status: 302 }));
    try {
      await expect(
        accessTokenFor(
          { hostRoot, granted: basePolicy(), keychain: k.store, egress: google.egress, now },
          "gmail",
        ),
      ).rejects.toThrow("GOOGLE_REDIRECT_REFUSED");
      expect(google.hits).toEqual(["/token"]);
    } finally {
      await google.close();
    }
  });

  it("(14) code exchange: GOOGLE_REDIRECT_REFUSED", async () => {
    const google = await realFetchGoogle(() => ({ status: 307 }));
    try {
      await expect(
        exchangeCode(google.egress, {
          client: { clientId: CLIENT_ID, clientSecret: new Secret(CLIENT_SECRET) },
          code: new Secret("code-a"),
          verifier: new Secret("v".repeat(43)),
          redirectUri: "http://127.0.0.1:1234",
        }),
      ).rejects.toThrow("GOOGLE_REDIRECT_REFUSED");
      expect(google.hits).toEqual(["/token"]);
    } finally {
      await google.close();
    }
  });

  it("(14) revoke: the service stays pending with GOOGLE_REDIRECT_REFUSED and its entry kept", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const k = memoryKeychain();
    k.entries.set(`bob/${AGENT}/gmail`, new Secret("1//refresh-gmail"));
    const google = await realFetchGoogle(() => ({ status: 302 }));
    const lines: string[] = [];
    try {
      const code = await revokeGoogleGrant({
        hostRoot,
        agent: AGENT,
        keychain: k.store,
        egress: google.egress,
        out: (line) => lines.push(line),
      });
      expect(code).toBe(1);
      expect(lines).toContain(
        "  gmail: remote revocation pending (GOOGLE_REDIRECT_REFUSED); keychain entry kept",
      );
      expect(k.entries.size).toBe(1);
    } finally {
      await google.close();
    }
  });

  it("(14) admittedDispatch: a 3xx from the API is denied REDIRECT_REFUSED and not retried", async () => {
    writeOAuthClient(hostRoot);
    writeGooglePolicy(hostRoot, basePolicy());
    const k = memoryKeychain();
    k.entries.set(`bob/${AGENT}/gmail`, new Secret("1//refresh-gmail"));
    const google = await realFetchGoogle((path) =>
      path === "/token"
        ? { status: 200, json: { access_token: "ya29.access", expires_in: 3599 } }
        : { status: 302 },
    );
    try {
      const ctx = {
        hostRoot,
        granted: basePolicy(),
        keychain: k.store,
        egress: google.egress,
        now,
      };
      const grant = openGoogleGrant({
        hostRoot,
        agent: AGENT,
        services: googleBrokerServices(ctx),
        receipts: memoryReceipts().store,
        now,
      });
      opened.push(grant);
      const result = await admittedDispatch(
        admissionDouble(talkOrigin()).admission,
        grant,
        listOp({ labelIds: ["INBOX"] }),
      );
      expect(result).toMatchObject({ status: "denied", code: "REDIRECT_REFUSED" });
      expect(google.hits.filter((p) => p !== "/token")).toEqual(["/gmail/v1/users/me/messages"]);
    } finally {
      await google.close();
    }
  });
});

describe("bob#478 stage 2 round 3 — the Google request deadline", () => {
  it("(3) the production deadline is 30 s", () => {
    expect(GOOGLE_REQUEST_TIMEOUT_MS).toBe(30_000);
  });

  it("(3) a 127.0.0.1 server that accepts and never answers, through the real fetch, with a short injected deadline: GOOGLE_REQUEST_FAILED within a few deadlines", async () => {
    const sockets = new Set<Socket>();
    const server = createNetServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const egress: GoogleEgress = {
      env: () => ({}),
      timeoutMs: 300,
      fetch: (url, init) =>
        globalGoogleFetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, init),
    };
    try {
      const started = Date.now();
      await expect(
        sendToGoogle(egress, {
          method: "POST",
          url: TOKEN_URL,
          form: new URLSearchParams({ grant_type: "refresh_token" }),
        }),
      ).rejects.toThrow("GOOGLE_REQUEST_FAILED");
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(250);
      expect(elapsed).toBeLessThan(3_000);
      expect(sockets.size).toBe(1);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);
});

describe("bob#478 stage 2 round 14 — redirect parity, the auth response bound and the cached-token expiry", () => {
  const exchange = (egress: GoogleEgress) =>
    exchangeCode(egress, {
      client: { clientId: CLIENT_ID, clientSecret: new Secret(CLIENT_SECRET) },
      code: new Secret("code-a"),
      verifier: new Secret("v".repeat(43)),
      redirectUri: "http://127.0.0.1:1234",
    });
  const outcome = (p: Promise<{ status: number }>) =>
    p.then(
      (r) => `resolved ${r.status}`,
      (e: unknown) => `rejected ${e instanceof Error ? e.message : String(e)}`,
    );
  /** One Gmail list through a grant whose services send through `egress`. */
  async function dispatchVia(egress: GoogleEgress) {
    writeOAuthClient(hostRoot);
    writeGooglePolicy(hostRoot, basePolicy());
    clearCachedTokens(AGENT);
    const k = memoryKeychain();
    k.entries.set(`bob/${AGENT}/gmail`, new Secret("1//refresh-gmail"));
    const ctx = { hostRoot, granted: basePolicy(), keychain: k.store, egress, now };
    const grant = openGoogleGrant({
      hostRoot,
      agent: AGENT,
      services: googleBrokerServices(ctx),
      receipts: memoryReceipts().store,
      now,
    });
    try {
      return await admittedDispatch(
        admissionDouble(talkOrigin()).admission,
        grant,
        listOp({ labelIds: ["INBOX"] }),
      );
    } finally {
      closeGoogleGrant(grant);
    }
  }

  it("(R14 1) the seam fake rejects exactly fetch's five redirect statuses: for 301, 302, 303, 304, 307 and 308, a token POST through the real fetch and through the fake ends the same way, and a 304 resolves in both", async () => {
    expect(FETCH_REDIRECT_STATUSES).toEqual([301, 302, 303, 307, 308]);
    const form = new URLSearchParams({ grant_type: "refresh_token" });
    for (const status of [301, 302, 303, 304, 307, 308]) {
      const google = await realFetchGoogle(() => ({ status }));
      try {
        const real = await outcome(
          sendToGoogle(google.egress, { method: "POST", url: TOKEN_URL, form }),
        );
        const fake = await outcome(
          sendToGoogle(fakeEgress(() => ({ status })).egress, {
            method: "POST",
            url: TOKEN_URL,
            form,
          }),
        );
        expect(fake, String(status)).toBe(real);
        if (status === 304) expect(real).toBe("resolved 304");
        else expect(real, String(status)).toStartWith("rejected GOOGLE_REDIRECT_REFUSED: ");
      } finally {
        await google.close();
      }
    }
  });

  it("(R14 1) a 304, which fetch resolves, is refused by the callers' status checks through the real fetch and the fake alike: the token endpoint's 3xx check (GOOGLE_REDIRECT_REFUSED) and dispatch's REDIRECT_REFUSED denial", async () => {
    const tokenSide = await realFetchGoogle(() => ({ status: 304 }));
    try {
      expect(await rejection(exchange(tokenSide.egress))).toBe(REDIRECT_REFUSED);
      expect(tokenSide.hits).toEqual(["/token"]);
    } finally {
      await tokenSide.close();
    }
    expect(await rejection(exchange(fakeEgress(() => ({ status: 304 })).egress))).toBe(
      REDIRECT_REFUSED,
    );
    const apiSide = await realFetchGoogle((path) =>
      path === "/token"
        ? { status: 200, json: { access_token: "ya29.access", expires_in: 3599 } }
        : { status: 304 },
    );
    try {
      expect(await dispatchVia(apiSide.egress)).toMatchObject({
        status: "denied",
        code: "REDIRECT_REFUSED",
      });
      expect(apiSide.hits).toEqual(["/token", "/gmail/v1/users/me/messages"]);
    } finally {
      await apiSide.close();
    }
    const fake = fakeEgress((req) =>
      req.url === TOKEN_URL
        ? { json: { access_token: "ya29.access", expires_in: 3599 } }
        : { status: 304 },
    );
    expect(await dispatchVia(fake.egress)).toMatchObject({
      status: "denied",
      code: "REDIRECT_REFUSED",
    });
    expect(fake.seen.map((s) => new URL(s.url).pathname)).toEqual([
      "/token",
      "/gmail/v1/users/me/messages",
    ]);
  });

  it("(R14 3) a token response that is valid but over the size bound through an unrelated padding field is GOOGLE_TOKEN_FAILED, and its stream is read only to the first chunk past the bound; without the padding it is accepted", async () => {
    expect(AUTH_RESPONSE_LIMIT_BYTES).toBe(64 * 1024);
    const CHUNK = 4096;
    const streamOf = (json: unknown, pulled: { bytes: number }): FakeReply => ({
      body: (async function* () {
        const bytes = new TextEncoder().encode(JSON.stringify(json));
        for (let i = 0; i < bytes.length; i += CHUNK) {
          const chunk = bytes.subarray(i, i + CHUNK);
          pulled.bytes += chunk.byteLength;
          yield chunk;
        }
      })(),
    });
    const valid = { access_token: "ya29.padded", expires_in: 3599, token_type: "Bearer" };
    const control = { bytes: 0 };
    const accepted = context(() => streamOf(valid, control));
    expect((await accessTokenFor(accepted.ctx, "gmail")).reveal()).toBe("ya29.padded");
    clearCachedTokens(AGENT);
    const padded = { ...valid, padding: "p".repeat(4 * AUTH_RESPONSE_LIMIT_BYTES) };
    const pulled = { bytes: 0 };
    const { ctx } = context(() => streamOf(padded, pulled));
    expect(await rejection(accessTokenFor(ctx, "gmail"))).toBe(TOKEN_FAILED);
    expect(cachedTokenCount(AGENT)).toBe(0);
    expect(pulled.bytes).toBeGreaterThan(AUTH_RESPONSE_LIMIT_BYTES);
    expect(pulled.bytes).toBeLessThanOrEqual(AUTH_RESPONSE_LIMIT_BYTES + CHUNK);
  });

  it("(R14 4) a cached token is reused until its computed expiry (the issued lifetime, capped at one hour, less a one-minute margin) and refreshed from that instant on", async () => {
    expect([MAX_TOKEN_LIFETIME_MS, EXPIRY_MARGIN_MS]).toEqual([60 * 60 * 1000, 60 * 1000]);
    const cases = [
      [3599, 3_599_000 - 60_000],
      [7200, 3_600_000 - 60_000],
    ] as const;
    for (const [expiresIn, lifetimeMs] of cases) {
      clearCachedTokens(AGENT);
      let t = Date.parse("2026-11-01T12:00:00Z");
      const { g, ctx } = context((req) =>
        req.url === TOKEN_URL
          ? { json: { access_token: `ya29.access-${++issued}`, expires_in: expiresIn } }
          : { json: {} },
      );
      const clocked = { ...ctx, now: () => new Date(t) };
      const first = (await accessTokenFor(clocked, "gmail")).reveal();
      t += lifetimeMs - 1;
      expect((await accessTokenFor(clocked, "gmail")).reveal(), `${expiresIn} s, before`).toBe(
        first,
      );
      expect(g.seen).toHaveLength(1);
      t += 1;
      expect((await accessTokenFor(clocked, "gmail")).reveal(), `${expiresIn} s, at`).not.toBe(
        first,
      );
      expect(g.seen.filter((s) => s.url === TOKEN_URL)).toHaveLength(2);
    }
  });
});
