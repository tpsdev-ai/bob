// bob#478 stage 2: revocation on a FAKE credential, before any consent code.
// Round 7 Order's four words (disable, keychain delete, cursor invalidation,
// epoch bump) against an in-memory keychain and a fake Google `fetch`; the
// policy, its lock and the journal are real files under a temp host root.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admittedDispatch,
  closeGoogleGrant,
  type GoogleGrant,
  type HeldContent,
  openGoogleGrant,
} from "../../src/shell/google-broker/core.js";
import {
  accessTokenFor,
  cachedTokenCount,
  clearCachedTokens,
  googleBrokerServices,
} from "../../src/shell/google-broker/credentials.js";
import { GrantJournal } from "../../src/shell/google-broker/journal.js";
import {
  type GoogleCredentialService,
  GoogleKeychainError,
  memoryKeychain,
  type RefreshTokenStore,
  Secret,
} from "../../src/shell/google-broker/keychain.js";
import {
  type GooglePolicy,
  googleLifecycleLockPath,
  googlePolicyDir,
  googlePolicyPath,
  readGooglePolicy,
  writeGooglePolicy,
} from "../../src/shell/google-broker/policy.js";
import { revokeGoogleGrant } from "../../src/shell/google-broker/revoke.js";
import { entryPresent } from "../../src/shell/google-broker/store.js";
import type { GoogleEgress } from "../../src/shell/google-broker/transport.js";
import { runGoogleCommand } from "../../src/shell/google-command.js";
import {
  AGENT,
  admissionDouble,
  basePolicy,
  type FakeReply,
  fakeEgress,
  fakeGoogle,
  formOf,
  listOp,
  memoryReceipts,
  REVOKE_URL,
  type SeenFetch,
  TOKEN_URL,
  talkOrigin,
  writeOAuthClient,
} from "./google-fake-478.js";
import { heldMessage as held, holdLock, KERNEL_LOCK } from "./google-locks-613.js";

let hostRoot: string;
const opened: GoogleGrant[] = [];

beforeEach(() => {
  hostRoot = mkdtempSync(join(tmpdir(), "bob-478-revoke-"));
  clearCachedTokens(AGENT);
});

afterEach(() => {
  for (const g of opened.splice(0)) closeGoogleGrant(g);
  clearCachedTokens(AGENT);
  rmSync(hostRoot, { recursive: true, force: true });
});

// A fixed clock: the fixture's expiry is far in the future.
const now = () => new Date("2026-11-01T12:00:00Z");
const REFRESH = { gmail: "1//refresh-gmail", calendar: "1//refresh-calendar" } as const;
const inbox = () => listOp({ labelIds: ["INBOX"] });
const denied = (code: string) => ({ status: "denied", code });
const API = "https://gmail.googleapis.com/";

function seededKeychain() {
  const k = memoryKeychain();
  k.entries.set(`bob/${AGENT}/gmail`, new Secret(REFRESH.gmail));
  k.entries.set(`bob/${AGENT}/calendar`, new Secret(REFRESH.calendar));
  return k;
}

/** Google, faked: the token endpoint issues an access token, revoke answers 200, the API a list. */
function google(
  over: {
    token?: (req: SeenFetch) => FakeReply | Promise<FakeReply>;
    revoke?: (token: string) => FakeReply | Promise<FakeReply>;
    api?: (req: SeenFetch) => FakeReply | Promise<FakeReply>;
  } = {},
  env: Record<string, string | undefined> = {},
) {
  let issued = 0;
  return fakeEgress(async (req) => {
    if (req.url === TOKEN_URL) {
      if (over.token !== undefined) return over.token(req);
      issued += 1;
      return {
        json: { access_token: `ya29.access-${issued}`, expires_in: 3599, token_type: "Bearer" },
      };
    }
    if (req.url === REVOKE_URL) return over.revoke?.(formOf(req).token ?? "") ?? { status: 200 };
    return over.api?.(req) ?? { json: { messages: [{ id: "m1" }], resultSizeEstimate: 1 } };
  }, env);
}

async function revoke(keychain: RefreshTokenStore | GoogleKeychainError, egress: GoogleEgress) {
  const lines: string[] = [];
  const code = await revokeGoogleGrant({
    hostRoot,
    agent: AGENT,
    keychain,
    egress,
    out: (line) => lines.push(line),
  });
  return { code, lines, text: lines.join("\n") };
}

/** An open grant whose services are the production transport over the fake Google. */
function productionGrant(g: ReturnType<typeof google>, k: ReturnType<typeof memoryKeychain>) {
  writeOAuthClient(hostRoot);
  const ctx = { hostRoot, granted: basePolicy(), keychain: k.store, egress: g.egress, now };
  const held = new Map<string, HeldContent>();
  const grant = openGoogleGrant({
    hostRoot,
    agent: AGENT,
    services: googleBrokerServices(ctx),
    receipts: memoryReceipts().store,
    held,
    now,
  });
  opened.push(grant);
  const { admission } = admissionDouble(talkOrigin());
  return { grant, ctx, admission, held };
}

const status = (): string => {
  try {
    return readGooglePolicy(hostRoot, AGENT)?.status ?? "absent";
  } catch {
    return "unreadable";
  }
};
const journalDir = () => join(googlePolicyDir(hostRoot, AGENT), "journal");
function epochOnDisk(): number {
  const journal = GrantJournal.open(journalDir());
  try {
    return journal.epoch;
  } finally {
    journal.close();
  }
}

/** Wait, bounded, for `reached()`. */
async function until(reached: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2000; i += 1) {
    if (reached()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`${what} was not reached`);
}

describe("bob#478 stage 2 — the policy status", () => {
  it("a revoking policy written at the SAME revision refuses GRANT_REVOKED with zero transport calls; so does revoked; active again reads", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const fake = fakeGoogle(() => ({ json: { messages: [] } }));
    const grant = openGoogleGrant({
      hostRoot,
      agent: AGENT,
      services: fake.services,
      receipts: memoryReceipts().store,
      now,
    });
    opened.push(grant);
    const { admission } = admissionDouble(talkOrigin());
    for (const s of ["revoking", "revoked"]) {
      writeGooglePolicy(hostRoot, basePolicy({ status: s }));
      expect(readGooglePolicy(hostRoot, AGENT)?.revision).toBe(1);
      expect(await admittedDispatch(admission, grant, inbox()), s).toEqual(denied("GRANT_REVOKED"));
    }
    expect(fake.seen).toEqual([]);
    writeGooglePolicy(hostRoot, basePolicy());
    expect((await admittedDispatch(admission, grant, inbox())).status).toBe("ok");
  });

  it("openGoogleGrant refuses a revoking or revoked policy", () => {
    for (const s of ["revoking", "revoked"]) {
      writeGooglePolicy(hostRoot, basePolicy({ status: s }));
      expect(() =>
        openGoogleGrant({
          hostRoot,
          agent: AGENT,
          services: fakeGoogle(() => ({})).services,
          receipts: memoryReceipts().store,
          now,
        }),
      ).toThrow(
        s === "revoking"
          ? "Google grant is revoking; finish it with bob google revoke"
          : "Google grant is revoked; run bob google setup",
      );
    }
  });

  it("a policy of version 1, 2 or 3 refuses, naming bob google setup; at version 4 an absent or unknown status refuses", () => {
    const { status: _status, ...noStatus } = basePolicy() as GooglePolicy;
    const path = googlePolicyPath(hostRoot, AGENT);
    mkdirSync(googlePolicyDir(hostRoot, AGENT), { recursive: true, mode: 0o700 });
    const old = (version: number) =>
      `bob: the Google policy for "agent-a" at ${path} is malformed (policy version ${version} is not supported: revoke any remaining credentials with bob google revoke, move the unsupported policy file aside, then rerun bob google setup)`;
    const cases: Array<[unknown, string]> = [
      [{ ...noStatus, version: 1 }, old(1)],
      [{ ...basePolicy(), version: 2, principalId: "1", dmChannelId: "2" }, old(2)],
      [
        { ...basePolicy(), version: 3, issuer: "operator-a", expiresAt: "2099-01-01T00:00:00Z" },
        old(3),
      ],
      [noStatus, 'is missing "status"'],
      [{ ...noStatus, status: "enabled" }, "status must be active, revoking or revoked"],
      [{ ...noStatus, status: null }, "status must be active, revoking or revoked"],
    ];
    for (const [policy, why] of cases) {
      writeFileSync(path, JSON.stringify(policy), { mode: 0o600 });
      expect(() => readGooglePolicy(hostRoot, AGENT)).toThrow(why);
    }
  });
});

describe("bob#478 stage 2 — bob google revoke on a fake credential", () => {
  it("DERIVED order: no 'use disabled' and no remote call before the revoking policy is on disk; each service's remote revoke before its keychain delete", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const k = seededKeychain();
    const events: string[] = [];
    const g = google({
      revoke: (token) => {
        events.push(`revoke ${token} [${status()}] [entries ${k.entries.size}]`);
        return { status: 200 };
      },
    });
    const store: RefreshTokenStore = {
      read: (a, s) => k.store.read(a, s),
      write: (a, s, t) => k.store.write(a, s, t),
      delete: (a, s) => {
        events.push(`delete ${s} [${status()}]`);
        return k.store.delete(a, s);
      },
    };
    const code = await revokeGoogleGrant({
      hostRoot,
      agent: AGENT,
      keychain: store,
      egress: g.egress,
      out: (line) => events.push(`out ${line.trim()} [${status()}]`),
    });
    expect(code).toBe(0);
    const ack = events.indexOf("out use disabled [revoking]");
    expect(ack).toBeGreaterThan(0);
    expect(events.findIndex((e) => e.startsWith("revoke "))).toBeGreaterThan(ack);
    expect(events.filter((e) => /^(revoke|delete) /.test(e))).toEqual([
      "revoke 1//refresh-gmail [revoking] [entries 2]",
      "delete gmail [revoking]",
      "revoke 1//refresh-calendar [revoking] [entries 1]",
      "delete calendar [revoking]",
    ]);
    expect(k.entries.size).toBe(0);
    const final = readGooglePolicy(hostRoot, AGENT);
    expect([final?.status, final?.revision]).toEqual(["revoked", 3]);
    // The token goes in the form body of a POST to the fixed endpoint, never the URL.
    for (const req of g.seen) {
      expect([req.method, req.url, req.redirect]).toEqual(["POST", REVOKE_URL, "error"]);
      expect(new URL(req.url).search).toBe("");
      expect(req.headers.authorization).toBeUndefined();
      expect(Object.keys(formOf(req))).toEqual(["token"]);
    }
  });

  it("covers disable, keychain delete and cursor invalidation; with the journal lock held it names the lock, the open grant still refuses, and a rerun after release bumps the epoch", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const k = seededKeychain();
    const g = google({
      api: () => ({ json: { messages: [{ id: "m1" }, { id: "m2" }], nextPageToken: "page-2" } }),
    });
    const t = productionGrant(g, k);
    const first = await admittedDispatch(
      t.admission,
      t.grant,
      listOp({ labelIds: ["INBOX"], maxResults: 2 }),
    );
    const cursor = first.status === "ok" ? first.cursor : undefined;
    expect(cursor).toBeString();
    const before = g.seen.length;

    const r = await revoke(k.store, g.egress);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/journal: epoch bump pending: .*writer\.lock/);
    expect(r.text).toContain("pending: journal epoch bump");
    expect(r.text).toMatch(/policy on disk: status revoking, revision 2 /);
    expect(r.lines).toContain("use disabled");
    expect(status()).toBe("revoking");
    // Disable and cursor invalidation: a new read and the live cursor both refuse, with no API call.
    expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual(denied("GRANT_REVOKED"));
    expect(
      await admittedDispatch(
        t.admission,
        t.grant,
        listOp({ labelIds: ["INBOX"], maxResults: 2, cursor: cursor as string }),
      ),
    ).toEqual(denied("GRANT_REVOKED"));
    // Keychain delete: both entries gone, after one revoke request each.
    expect(k.entries.size).toBe(0);
    expect(g.seen.slice(before).map((s) => s.url)).toEqual([REVOKE_URL, REVOKE_URL]);

    // Epoch bump: the lock is released, the rerun bumps the on-disk epoch and finishes.
    closeGoogleGrant(t.grant);
    const epoch = epochOnDisk();
    const rerun = await revoke(k.store, g.egress);
    expect(rerun.code).toBe(0);
    expect(rerun.lines).toContain(`  journal: epoch ${epoch + 1}`);
    expect(epochOnDisk()).toBe(epoch + 1);
    expect(rerun.text).toContain("  gmail: no keychain entry");
    expect(status()).toBe("revoked");
  });

  it("epoch bump: with the journal lock free, revoke bumps the on-disk epoch by one", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const journal = GrantJournal.open(journalDir());
    const epoch = journal.epoch;
    journal.close();
    const r = await revoke(seededKeychain().store, google().egress);
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`  journal: epoch ${epoch + 1}`);
    expect(epochOnDisk()).toBe(epoch + 1);
  });

  it("remote failure leaves that service's entry, status revoking and a non-zero exit; a rerun completes it", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const k = seededKeychain();
    let calendarUp = false;
    const g = google({
      revoke: (token) =>
        token === REFRESH.calendar && !calendarUp
          ? { status: 503, json: { error: "backend_error" } }
          : { status: 200 },
    });
    const r = await revoke(k.store, g.egress);
    expect(r.code).toBe(1);
    expect(r.lines).toContain(
      "  calendar: remote revocation pending (HTTP 503); keychain entry kept",
    );
    expect(r.lines).toContain("remote revocation pending: rerun bob google revoke");
    expect([...k.entries.keys()]).toEqual([`bob/${AGENT}/calendar`]);
    expect(status()).toBe("revoking");
    calendarUp = true;
    const rerun = await revoke(k.store, g.egress);
    expect(rerun.code).toBe(0);
    expect(rerun.lines).toContain("  calendar: revoked at Google; keychain entry deleted");
    expect(k.entries.size).toBe(0);
    expect(status()).toBe("revoked");
  });

  it("a 400 invalid_token counts as revoked; any other 400, a 3xx or a failed request leaves the service pending with its entry", async () => {
    const outcomes: Array<[FakeReply | "throw", boolean]> = [
      [{ status: 400, json: { error: "invalid_token" } }, true],
      [{ status: 400, json: { error: "invalid_request" } }, false],
      [{ status: 302 }, false],
      [{ status: 500 }, false],
      ["throw", false],
    ];
    for (const [reply, done] of outcomes) {
      writeGooglePolicy(hostRoot, basePolicy());
      const k = seededKeychain();
      const g = google({
        revoke: () => {
          if (reply === "throw") throw new Error("connection reset");
          return reply;
        },
      });
      const r = await revoke(k.store, g.egress);
      expect(r.code, JSON.stringify(reply)).toBe(done ? 0 : 1);
      expect(k.entries.size, JSON.stringify(reply)).toBe(done ? 0 : 2);
      expect(status()).toBe(done ? "revoked" : "revoking");
    }
  });

  it("revoke with an absent or a malformed policy, its locks free and Google answering, revokes and deletes any present entries, and reports what it found", async () => {
    const k = seededKeychain();
    const absent = await revoke(k.store, google().egress);
    expect(absent.code).toBe(0);
    expect(absent.lines).toContain(`  policy: none at ${googlePolicyPath(hostRoot, AGENT)}`);
    expect(absent.lines).toContain("  journal: none (no grant was opened)");
    expect(k.entries.size).toBe(0);
    expect(entryPresent(googlePolicyPath(hostRoot, AGENT))).toBe(false);

    const k2 = seededKeychain();
    mkdirSync(googlePolicyDir(hostRoot, AGENT), { recursive: true, mode: 0o700 });
    writeFileSync(googlePolicyPath(hostRoot, AGENT), "{not json", { mode: 0o600 });
    const malformed = await revoke(k2.store, google().egress);
    expect(malformed.code).toBe(1);
    expect(malformed.text).toContain("policy: unreadable, left in place");
    expect(malformed.text).toContain("the unreadable policy can have held one: restore it");
    expect(k2.entries.size).toBe(0);
    expect(readFileSync(googlePolicyPath(hostRoot, AGENT), "utf8")).toBe("{not json");
  });

  it("with the keychain unavailable, revoke still disables use and leaves both services pending, sending nothing", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const g = google();
    const locked = seededKeychain();
    locked.state.unavailable = true;
    for (const keychain of [new GoogleKeychainError("the keychain is locked"), locked.store]) {
      const r = await revoke(keychain, g.egress);
      expect(r.code).toBe(1);
      expect(r.lines).toContain("use disabled");
      expect(r.lines).toContain("  gmail: remote revocation pending (GOOGLE_KEYCHAIN_UNAVAILABLE)");
      expect(status()).toBe("revoking");
    }
    expect(g.seen).toEqual([]);
    expect(locked.entries.size).toBe(2);
  });

  it("a policy revoke cannot rewrite stops it before any acknowledgement or remote call", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const lock = join(googlePolicyDir(hostRoot, AGENT), "policy.lock");
    const release = holdLock(lock);
    const k = seededKeychain();
    const g = google();
    const r = await revoke(k.store, g.egress);
    expect(r.code).toBe(1);
    expect(r.lines).not.toContain("use disabled");
    expect(r.text).toContain("the disable did not complete and no credential was revoked");
    expect(r.text).toMatch(/policy on disk: not read \(.*policy\.lock/);
    // The whole line, so the refusal is pinned in full (a suffix would fail).
    expect(r.lines).toContain(
      KERNEL_LOCK
        ? `  policy: not disabled: ${held(lock)}`
        : `  policy: not disabled: bob: ${lock} exists (held by a running command or left behind); if no bob google command for this agent is running, remove it and rerun`,
    );
    expect(g.seen).toEqual([]);
    expect(k.entries.size).toBe(2);
    expect(status()).toBe("active");
    expect(entryPresent(lock)).toBe(true);
    release();
  }, 20_000);
});

describe("bob#478 stage 2 — cached-token bypass and revocation mid-wait (production transport)", () => {
  it("cached-token bypass: a warmed token, then revoke step (1): admittedDispatch refuses GRANT_REVOKED with zero transport calls and the holder serves nothing", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const k = seededKeychain();
    const g = google();
    const t = productionGrant(g, k);
    for (const step1 of [
      basePolicy({ status: "revoking" }),
      basePolicy({ status: "revoking", revision: 2 }),
    ]) {
      writeGooglePolicy(hostRoot, basePolicy());
      await accessTokenFor(t.ctx, "gmail");
      expect(cachedTokenCount(AGENT)).toBe(1);
      const calls = g.seen.length;
      // Step (1) as revoke writes it, and nothing else: no step clears the holder here.
      writeGooglePolicy(hostRoot, step1);
      expect(await admittedDispatch(t.admission, t.grant, inbox())).toEqual(
        denied("GRANT_REVOKED"),
      );
      await expect(accessTokenFor(t.ctx, "gmail")).rejects.toThrow("GRANT_STALE");
      expect(cachedTokenCount(AGENT)).toBe(0);
      expect(g.seen.length).toBe(calls);
    }
  });

  it("revocation mid-wait: revoke's policy write lands while a Google call is pending, and the result is discarded", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const k = seededKeychain();
    const g = google({
      api: async () => {
        await gate;
        return { json: { messages: [{ id: "m1" }], resultSizeEstimate: 1 } };
      },
    });
    const t = productionGrant(g, k);
    const pending = admittedDispatch(t.admission, t.grant, inbox());
    await until(() => g.seen.some((s) => s.url.startsWith(API)), "the API call");
    await revoke(k.store, g.egress);
    release();
    expect(await pending).toEqual(denied("GRANT_REVOKED"));
    expect(t.held.size).toBe(0);
  });

  it("a use parked on an await (the token refresh) while revoke runs refuses after it and makes no Google API request", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const k = seededKeychain();
    const g = google({
      token: async () => {
        await gate;
        return { json: { access_token: "ya29.parked", expires_in: 3599 } };
      },
    });
    const t = productionGrant(g, k);
    const pending = admittedDispatch(t.admission, t.grant, inbox());
    await until(() => g.seen.some((s) => s.url === TOKEN_URL), "the token refresh");
    await revoke(k.store, g.egress);
    release();
    expect(await pending).toEqual(denied("GRANT_REVOKED"));
    expect(g.seen.filter((s) => s.url.startsWith(API))).toEqual([]);
    expect(cachedTokenCount(AGENT)).toBe(0);
  });
});

describe("bob#478 stage 2 — bob google revoke (CLI glue)", () => {
  function io(over: { keychain?: () => Promise<RefreshTokenStore>; egress?: GoogleEgress } = {}) {
    const out: string[] = [];
    const err: string[] = [];
    let opens = 0;
    return {
      out,
      err,
      opens: () => opens,
      io: {
        hostRoot,
        egress: over.egress ?? google().egress,
        keychain: async () => {
          opens += 1;
          return (over.keychain ?? (async () => seededKeychain().store))();
        },
        out: (line: string) => out.push(line),
        err: (line: string) => err.push(line),
        input: (async function* () {})(),
      },
    };
  }

  it("usage errors exit 2 before the keychain is opened or any file is written", async () => {
    const cases: Array<[string[], Record<string, string | boolean>, string]> = [
      [["revoke"], {}, "missing --agent <id>"],
      [["revoke"], { agent: true }, "missing --agent <id>"],
      [[], { agent: AGENT }, "unknown subcommand ''"],
      [["rotate"], { agent: AGENT }, "unknown subcommand 'rotate'"],
      [["revoke", "extra"], { agent: AGENT }, "unexpected argument extra"],
      [["revoke"], { agent: AGENT, grant: "g.json" }, "unexpected argument --grant"],
      [["revoke"], { agent: "Agent_A" }, "invalid agent name 'Agent_A'"],
    ];
    for (const [positional, flags, why] of cases) {
      const t = io();
      expect(await runGoogleCommand(positional, flags, t.io), why).toBe(2);
      expect(t.err.join("\n")).toContain(why);
      expect(t.opens()).toBe(0);
    }
    expect(entryPresent(join(hostRoot, "google"))).toBe(false);
  });

  it("runs revoke with the opened keychain; a keychain that cannot be opened still disables use and leaves both services pending", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const ok = io();
    expect(await runGoogleCommand(["revoke"], { agent: AGENT }, ok.io)).toBe(0);
    expect(ok.out).toContain("revoked");
    expect(status()).toBe("revoked");

    writeGooglePolicy(hostRoot, basePolicy({ revision: 5 }));
    const closed = io({
      keychain: async () => {
        throw new GoogleKeychainError("the login keychain could not be found");
      },
    });
    expect(await runGoogleCommand(["revoke"], { agent: AGENT }, closed.io)).toBe(1);
    expect(closed.out).toContain("use disabled");
    expect(closed.out).toContain(
      "  calendar: remote revocation pending (GOOGLE_KEYCHAIN_UNAVAILABLE)",
    );
    expect(status()).toBe("revoking");
  });

  it("a proxy variable in the environment leaves remote revocation pending with both entries kept, and sends nothing", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const k = seededKeychain();
    const g = google({}, { HTTPS_PROXY: "http://proxy.example:3128" });
    const r = await revoke(k.store, g.egress);
    expect(r.code).toBe(1);
    expect(r.lines).toContain(
      "  gmail: remote revocation pending (GOOGLE_TRANSPORT_PROXY_REFUSED); keychain entry kept",
    );
    expect(g.seen).toEqual([]);
    expect(k.entries.size).toBe(2);
    const services: GoogleCredentialService[] = ["gmail", "calendar"];
    for (const s of services) expect(await k.store.read(AGENT, s)).toBeInstanceOf(Secret);
  });
});

describe("bob#478 stage 2 round 2 — revoke's pin, the lifecycle lock, step (7) and a shared account", () => {
  const revokeCalls = (seen: readonly SeenFetch[]) => seen.filter((x) => x.url === REVOKE_URL);

  it("(6) step (7) writes revoked only over this run's revoking revision: a policy changed during the remote revoke is left as it is, exit 1", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const k = seededKeychain();
    let changed = false;
    const g = google({
      revoke: () => {
        if (!changed) {
          changed = true;
          writeGooglePolicy(hostRoot, basePolicy({ status: "revoking", revision: 9 }));
        }
        return { status: 200 };
      },
    });
    const r = await revoke(k.store, g.egress);
    expect(r.code).toBe(1);
    expect(r.text).toContain("the policy changed while revoke ran; rerun bob google revoke");
    expect(r.text).toMatch(/policy on disk: status revoking, revision 9 /);
    const policy = readGooglePolicy(hostRoot, AGENT);
    expect([policy?.status, policy?.revision]).toEqual(["revoking", 9]);
  });

  it("(12) one note line when another agent's policy on this host names the same account, and none otherwise", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    writeGooglePolicy(hostRoot, basePolicy({ agent: "agent-b", account: "AGENT-A@Example.com" }));
    writeGooglePolicy(hostRoot, basePolicy({ agent: "agent-c", account: "agent-c@example.com" }));
    const shared = await revoke(seededKeychain().store, google().egress);
    expect(shared.code).toBe(0);
    expect(shared.lines.filter((l) => l.includes("note:"))).toEqual([
      `  note: agent "agent-b" on this host also holds a grant for this Google account; under the host's one OAuth client, revoking this grant can invalidate that agent's refresh token too`,
    ]);
    rmSync(googlePolicyDir(hostRoot, "agent-b"), { recursive: true, force: true });
    const alone = await revoke(seededKeychain().store, google().egress);
    expect(alone.code).toBe(0);
    expect(alone.lines.filter((l) => l.includes("note:"))).toEqual([]);
  });

  it("L pin: a commit between revoke's disable and its lifecycle lock (new tokens, with or without a new policy) aborts revoke; the new entries and tokens are untouched", async () => {
    for (const newPolicy of [true, false]) {
      writeGooglePolicy(hostRoot, basePolicy({ revision: 1 }));
      const k = seededKeychain();
      const g = google();
      const lines: string[] = [];
      const code = await revokeGoogleGrant({
        hostRoot,
        agent: AGENT,
        keychain: k.store,
        egress: g.egress,
        out: (line) => {
          lines.push(line);
          if (line !== "use disabled") return;
          // Another writer's commit lands between the disable and the lifecycle lock.
          k.entries.set(`bob/${AGENT}/gmail`, new Secret("1//new-gmail"));
          k.entries.set(`bob/${AGENT}/calendar`, new Secret("1//new-calendar"));
          if (newPolicy) writeGooglePolicy(hostRoot, basePolicy({ revision: 7 }));
        },
      });
      expect(code, String(newPolicy)).toBe(1);
      expect(lines).toContain("the grant changed or could not be compared while revoke ran");
      expect(lines.at(-1)).toBe("rerun bob google revoke once the error above is resolved");
      expect(revokeCalls(g.seen)).toEqual([]);
      expect(k.entries.get(`bob/${AGENT}/gmail`)?.reveal()).toBe("1//new-gmail");
      expect(k.entries.get(`bob/${AGENT}/calendar`)?.reveal()).toBe("1//new-calendar");
      const policy = readGooglePolicy(hostRoot, AGENT);
      expect([policy?.status, policy?.revision]).toEqual(
        newPolicy ? ["active", 7] : ["revoking", 2],
      );
    }
  });

  it("L: while revoke A holds the lifecycle lock, revoke B exits 1 and revokes or deletes nothing", async () => {
    const k = seededKeychain();
    let release!: () => void;
    let parked = false;
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gA = google({
      revoke: async () => {
        parked = true;
        await opened;
        return { status: 200 };
      },
    });
    const a = revoke(k.store, gA.egress);
    const gB = google();
    let b: Awaited<ReturnType<typeof revoke>> | undefined;
    let entriesAfterB = -1;
    try {
      for (let i = 0; i < 5000 && !parked; i += 1) await new Promise((res) => setTimeout(res, 1));
      expect(parked).toBe(true);
      b = await revoke(k.store, gB.egress);
      entriesAfterB = k.entries.size;
    } finally {
      release();
    }
    expect(b?.code).toBe(1);
    expect(b?.text).toContain(googleLifecycleLockPath(hostRoot, AGENT));
    expect(b?.text).toContain("nothing was revoked or deleted");
    expect(gB.seen).toEqual([]);
    expect(entriesAfterB).toBe(2);
    expect((await a).code).toBe(0);
    expect(k.entries.size).toBe(0);
  });

  it.skipIf(KERNEL_LOCK)(
    "L: a stale lifecycle lock (its pid is not running) refuses revoke after the disable, with the remedy, and stays in place",
    async () => {
      writeGooglePolicy(hostRoot, basePolicy());
      const dead = spawnSync(process.execPath, ["--version"]).pid;
      const lock = googleLifecycleLockPath(hostRoot, AGENT);
      writeFileSync(lock, `${dead}\n`, { mode: 0o600 });
      const k = seededKeychain();
      const g = google();
      const r = await revoke(k.store, g.egress);
      expect(r.code).toBe(1);
      expect(r.text).toContain(`no process ${dead} is running: remove ${lock} and rerun`);
      expect(r.text).toMatch(/policy on disk: status revoking, revision 2 /);
      expect(status()).toBe("revoking");
      expect(g.seen).toEqual([]);
      expect(k.entries.size).toBe(2);
      expect(readFileSync(lock, "utf8")).toBe(`${dead}\n`);
    },
  );
});

describe("bob#478 stage 2 round 3 — revoke's comparison reads and its lock errors", () => {
  /** A keychain whose reads throw once failReads is set, and whose deletes are counted. */
  function flakyKeychain(seed: boolean) {
    const k = seed ? seededKeychain() : memoryKeychain();
    const state = { failReads: false, deletes: 0 };
    const store: RefreshTokenStore = {
      ...k.store,
      read: async (agent, service) => {
        if (state.failReads) throw new GoogleKeychainError("a keychain read failed (exit 36)");
        return k.store.read(agent, service);
      },
      delete: async (agent, service) => {
        state.deletes += 1;
        return k.store.delete(agent, service);
      },
    };
    return { k, state, store };
  }

  for (const withPolicy of [true, false]) {
    for (const entryChanges of [true, false]) {
      it(`(1) ${withPolicy ? "active-policy" : "no-policy"} pin, entry ${entryChanges ? "changed" : "unchanged"}: a comparison read that throws aborts with exit 1, no Google request and no deletion`, async () => {
        if (withPolicy) writeGooglePolicy(hostRoot, basePolicy());
        const { k, state, store } = flakyKeychain(withPolicy);
        const g = google();
        const lines: string[] = [];
        const code = await revokeGoogleGrant({
          hostRoot,
          agent: AGENT,
          keychain: store,
          egress: g.egress,
          out: (line) => {
            lines.push(line);
            if (line !== "use disabled") return;
            if (entryChanges) k.entries.set(`bob/${AGENT}/gmail`, new Secret("1//new-gmail"));
            state.failReads = true;
          },
        });
        const text = lines.join("\n");
        expect(code).toBe(1);
        expect(text).toContain(
          "  gmail: the keychain entry could not be re-read (GOOGLE_KEYCHAIN_UNAVAILABLE)",
        );
        expect(lines).toContain("the grant changed or could not be compared while revoke ran");
        expect(lines.at(-1)).toBe("rerun bob google revoke once the error above is resolved");
        expect(text).not.toContain("no credential remains");
        expect(g.seen).toEqual([]);
        expect(state.deletes).toBe(0);
        if (entryChanges)
          expect(k.entries.get(`bob/${AGENT}/gmail`)?.reveal()).toBe("1//new-gmail");
        expect(k.entries.size).toBe(withPolicy || entryChanges ? (withPolicy ? 2 : 1) : 0);
      });
    }
  }

  it("(5) a policy lock held at revoke's post-lock check resolves to 1 (not a rejection): nothing revoked or deleted, the on-disk line printed", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const lock = join(googlePolicyDir(hostRoot, AGENT), "policy.lock");
    const { k, state, store } = flakyKeychain(true);
    const g = google();
    const lines: string[] = [];
    let release: (() => void) | undefined;
    const code = await revokeGoogleGrant({
      hostRoot,
      agent: AGENT,
      keychain: store,
      egress: g.egress,
      out: (line) => {
        lines.push(line);
        if (line === "use disabled") release = holdLock(lock);
      },
    });
    const text = lines.join("\n");
    expect(code).toBe(1);
    expect(text).toContain("nothing was revoked or deleted; rerun bob google revoke");
    expect(text).toMatch(/policy on disk: not read \(.*policy\.lock/);
    expect(g.seen).toEqual([]);
    expect(state.deletes).toBe(0);
    expect(k.entries.size).toBe(2);
    expect(status()).toBe("revoking");
    release?.();
  }, 30_000);
});

describe("bob#478 stage 2 round 6 — revoke's remedy follows the policy on disk", () => {
  it("(R6 1) a policy that turns unreadable after the pin: the remedy is to restore it, then rerun; nothing revoked or deleted", async () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const path = googlePolicyPath(hostRoot, AGENT);
    const k = seededKeychain();
    const g = google();
    const lines: string[] = [];
    const code = await revokeGoogleGrant({
      hostRoot,
      agent: AGENT,
      keychain: k.store,
      egress: g.egress,
      out: (line) => {
        lines.push(line);
        if (line === "use disabled") writeFileSync(path, "{ not json", { mode: 0o600 });
      },
    });
    expect(code).toBe(1);
    expect(lines.slice(-3)).toEqual([
      "the grant changed or could not be compared while revoke ran",
      `  policy on disk: unreadable (${path})`,
      `restore ${path} if you can, then rerun bob google revoke; remove it only when that says so`,
    ]);
    expect(lines.join("\n")).not.toContain("the error above is resolved");
    expect(g.seen).toEqual([]);
    expect(k.entries.size).toBe(2);
  });
});
