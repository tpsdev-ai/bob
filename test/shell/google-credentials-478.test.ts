// bob#478 stage 2: access tokens and the production transport, on a fake
// Google `fetch`. The proxy refusal is checked on every request (this file
// under bun; google-transport-node-478.test.ts under node), the token refresh
// never starts a consent, and the bearer header is added inside the transport.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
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
  googleBrokerServices,
  googleClientPath,
  readOAuthClient,
} from "../../src/shell/google-broker/credentials.js";
import { RESPONSE_LIMIT_BYTES } from "../../src/shell/google-broker/dispatch.js";
import { memoryKeychain, Secret } from "../../src/shell/google-broker/keychain.js";
import { writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import {
  bearerTransport,
  type GoogleEgress,
  sendToGoogle,
} from "../../src/shell/google-broker/transport.js";
import { PROXY_VARIABLES } from "../../src/shell/provenance-guard.js";
import {
  AGENT,
  admissionDouble,
  basePolicy,
  CLIENT_ID,
  CLIENT_SECRET,
  dmOrigin,
  type FakeReply,
  fakeEgress,
  formOf,
  listOp,
  memoryReceipts,
  type SeenFetch,
  TOKEN_URL,
  writeOAuthClient,
} from "./google-fake-478.js";

let hostRoot: string;
const opened: GoogleGrant[] = [];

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
  const ctx = { hostRoot, agent: AGENT, keychain: k.store, egress: g.egress, now };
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
    await expect(
      sendToGoogle(g.egress, { method: "POST", url: TOKEN_URL, bearer }),
    ).rejects.toThrow("GOOGLE_ENDPOINT_REFUSED");
    const transport = bearerTransport(g.egress, async () => bearer);
    await expect(
      transport.request({ method: "GET", url: "https://evil.example/x", redirect: "error" }),
    ).rejects.toThrow("GOOGLE_ENDPOINT_REFUSED");
    expect(g.seen).toEqual([]);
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

  it("a 3xx from the token endpoint refuses; a 500, a token-less reply or an oversized reply is GOOGLE_TOKEN_FAILED", async () => {
    const cases: Array<[FakeReply, string]> = [
      [{ status: 302, json: {} }, "GOOGLE_REDIRECT_REFUSED"],
      [{ status: 307, json: { access_token: "ya29.redirected" } }, "GOOGLE_REDIRECT_REFUSED"],
      [{ status: 500, json: {} }, "GOOGLE_TOKEN_FAILED"],
      [{ json: { token_type: "Bearer" } }, "GOOGLE_TOKEN_FAILED"],
      [{ json: { access_token: "x".repeat(70 * 1024) } }, "GOOGLE_TOKEN_FAILED"],
    ];
    for (const [reply, code] of cases) {
      const { ctx } = context(() => reply);
      await expect(accessTokenFor(ctx, "gmail"), code).rejects.toThrow(code);
      expect(cachedTokenCount(AGENT)).toBe(0);
    }
  });

  it("the holder serves a cached token at the same active revision, refreshes at a new one, and bumpGrantEpoch clears it", async () => {
    const { g, ctx } = context(tokenReply);
    const first = await accessTokenFor(ctx, "gmail");
    expect((await accessTokenFor(ctx, "gmail")).reveal()).toBe(first.reveal());
    expect(g.seen.length).toBe(1);
    writeGooglePolicy(hostRoot, basePolicy({ revision: 2 }));
    expect((await accessTokenFor(ctx, "gmail")).reveal()).not.toBe(first.reveal());
    expect(g.seen.length).toBe(2);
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

  it("the Desktop client file: the installed form only, mode 0600; web and missing refuse", () => {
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
    const { admission } = admissionDouble(dmOrigin());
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
