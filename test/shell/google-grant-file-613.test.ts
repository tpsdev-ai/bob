// bob#613: the policy file can hold the grant's refresh token. It is written through one
// temporary name, and on macOS the two locks of the bob google commands end with the command.

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import {
  accessTokenFor,
  clearCachedTokens,
  fileTokens,
} from "../../src/shell/google-broker/credentials.js";
import * as keychains from "../../src/shell/google-broker/keychain.js";
import {
  GoogleKeychainError,
  memoryKeychain,
  type RefreshTokenStore,
  Secret,
} from "../../src/shell/google-broker/keychain.js";
import {
  googleLifecycleLockPath,
  googlePolicyDir,
  googlePolicyPath,
  grantIsCurrent,
  readGoogleGrant,
  readGooglePolicy,
  takeGoogleLifecycleLock,
  withGooglePolicyLock,
  writeGooglePolicy,
} from "../../src/shell/google-broker/policy.js";
import {
  needsSignIn,
  openPrivateReadServices,
} from "../../src/shell/google-broker/read-services.js";
import { revokeGoogleGrant } from "../../src/shell/google-broker/revoke.js";
import {
  AGENT,
  basePolicy,
  fakeEgress,
  formOf,
  REVOKE_URL,
  type SeenFetch,
  TOKEN_URL,
  writeOAuthClient,
} from "./google-fake-478.js";
import { watchWrites } from "./google-locks-613.js";

let hostRoot: string;

beforeEach(() => {
  hostRoot = mkdtempSync(join(tmpdir(), "bob-613-grant-"));
});

afterEach(() => {
  rmSync(hostRoot, { recursive: true, force: true });
});

const dir = () => googlePolicyDir(hostRoot, AGENT);
const policyPath = () => googlePolicyPath(hostRoot, AGENT);

/** The store module's takeLock, in a child process: exit 0 when taken, 3 when held. */
function childTakeLock(path: string): number | null {
  const script = `const { takeLock } = await import(${JSON.stringify(
    join(import.meta.dir, "../../src/shell/google-broker/store.ts"),
  )}); process.exit(takeLock(${JSON.stringify(path)}) === undefined ? 3 : 0);`;
  return spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 20_000 }).status;
}

describe("bob#613 — one temporary file", () => {
  it("L1 one-temporary: a leftover policy.json.tmp is gone under the lock, and a failed write leaves none", async () => {
    writeGooglePolicy(hostRoot, basePolicy({ revision: 7 }));
    const before = readFileSync(policyPath(), "utf8");
    writeFileSync(`${policyPath()}.tmp`, "half a write", { mode: 0o600 });

    let inside = "";
    await withGooglePolicyLock(hostRoot, AGENT, () => {
      inside = readFileSync(policyPath(), "utf8");
      expect(existsSync(`${policyPath()}.tmp`)).toBe(false);
    });
    expect(inside).toBe(before);
    expect(readGooglePolicy(hostRoot, AGENT)?.revision).toBe(7);

    // A folder where the temporary goes: the lock refuses, and the policy is as it was.
    mkdirSync(`${policyPath()}.tmp`);
    await expect(withGooglePolicyLock(hostRoot, AGENT, () => {})).rejects.toThrow();
    expect(readFileSync(policyPath(), "utf8")).toBe(before);
    rmSync(`${policyPath()}.tmp`, { recursive: true });

    // A folder where the policy goes: the write fails, and no temporary is left.
    rmSync(policyPath());
    mkdirSync(policyPath());
    const policy = basePolicy({ revision: 8, agent: AGENT });
    let failed = false;
    try {
      writeGooglePolicy(hostRoot, policy);
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(readdirSync(dir()).filter((n) => n.includes("tmp"))).toEqual([]);
  }, 20_000);
});

describe("bob#613 — the locks end with the command", () => {
  it("L2 lock-held: a held lifecycle lock refuses a child, and a double release frees it", () => {
    writeGooglePolicy(hostRoot, basePolicy());
    const lease = takeGoogleLifecycleLock(hostRoot, AGENT);
    const lock = googleLifecycleLockPath(hostRoot, AGENT);

    expect(childTakeLock(lock)).toBe(3);

    lease.release();
    lease.release();
    expect(childTakeLock(lock)).toBe(0);
  }, 20_000);

  it.skipIf(process.platform !== "darwin")(
    "L3 lock-ends: a child killed while it holds both locks leaves files that bob google revoke goes through",
    async () => {
      writeGooglePolicy(hostRoot, basePolicy());
      const lifecycle = googleLifecycleLockPath(hostRoot, AGENT);
      const policyLock = join(dir(), "policy.lock");
      const store = join(import.meta.dir, "../../src/shell/google-broker/store.ts");
      const script = `const { takeLock } = await import(${JSON.stringify(store)});
const a = takeLock(${JSON.stringify(lifecycle)});
const b = takeLock(${JSON.stringify(policyLock)});
if (a === undefined || b === undefined) process.exit(4);
process.kill(process.pid, "SIGKILL");
setInterval(() => {}, 1000);`;
      const child = spawnSync(process.execPath, ["-e", script], { timeout: 20_000 });
      expect(child.signal).toBe("SIGKILL");
      expect(existsSync(lifecycle)).toBe(true);
      expect(existsSync(policyLock)).toBe(true);

      const k = memoryKeychain();
      k.entries.set(`bob/${AGENT}/gmail`, new Secret("1//refresh-gmail"));
      k.entries.set(`bob/${AGENT}/calendar`, new Secret("1//refresh-calendar"));
      const egress = {
        env: () => ({}),
        fetch: async (url: string) =>
          url === TOKEN_URL
            ? {
                status: 200,
                json: { access_token: "ya29.a", expires_in: 3599, token_type: "Bearer" },
              }
            : url === REVOKE_URL
              ? { status: 200 }
              : { status: 404 },
      };
      const lines: string[] = [];
      const code = await revokeGoogleGrant({
        hostRoot,
        agent: AGENT,
        keychain: k.store,
        egress: egress as never,
        out: (line) => lines.push(line),
      });
      expect(code).toBe(0);
    },
    30_000,
  );
});

const TOKEN = "1//file-refresh-token";

/** The file as it lies on disk: mode and text through one descriptor, so no check-then-use. */
function onDisk(): { mode: number; raw: string } {
  const fd = openSync(policyPath(), "r");
  try {
    const mode = fstatSync(fd).mode & 0o777;
    return { mode, raw: readFileSync(fd, "utf8") };
  } finally {
    closeSync(fd);
  }
}

/** A file written by hand, as a killed or older writer could leave it. */
function handWritten(body: unknown, mode = 0o600): void {
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
  writeFileSync(policyPath(), typeof body === "string" ? body : JSON.stringify(body), { mode });
  chmodSync(policyPath(), mode);
}

function withToken(policy = basePolicy(), token: string | null = TOKEN): string {
  return writeGooglePolicy(hostRoot, policy, token === null ? null : new Secret(token));
}

describe("bob#613 — the token in the policy file", () => {
  it("F1 token-apart: the token lies in the file, apart from the policy, and reads back alone", () => {
    const policy = basePolicy();
    withToken(policy);
    const { mode, raw } = onDisk();
    expect(raw).toContain(TOKEN);
    expect(mode).toBe(0o600);
    expect(readGooglePolicy(hostRoot, AGENT)).toEqual(policy as never);
    const grant = readGoogleGrant(hostRoot, AGENT);
    expect(grant?.refreshToken?.reveal()).toBe(TOKEN);
    expect(JSON.stringify(grant)).not.toContain(TOKEN);
    expect(inspect(grant, { showHidden: true })).not.toContain(TOKEN);
    expect(grantIsCurrent(hostRoot, policy as never)).toBe(true);

    withToken(policy, null);
    expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken).toBeNull();
    expect(onDisk().raw).toContain('"refreshToken": null');

    writeGooglePolicy(hostRoot, policy, undefined);
    expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken).toBeUndefined();
    expect(onDisk().raw).not.toContain("refreshToken");
  });

  it("F2 token-refused: a bad token is refused without being printed, and the rights matter only with one", () => {
    const policy = basePolicy();
    for (const [what, body] of [
      ["a number", { ...policy, refreshToken: 5 }],
      ["empty", { ...policy, refreshToken: "" }],
      ["a line break", { ...policy, refreshToken: `${TOKEN}\n` }],
      ["another key", { ...policy, notes: TOKEN }],
    ] as Array<[string, unknown]>) {
      handWritten(body);
      let raised: unknown;
      try {
        readGoogleGrant(hostRoot, AGENT);
      } catch (err) {
        raised = err;
      }
      expect(raised).toBeDefined();
      expect(inspect(raised)).not.toContain(TOKEN);
      if (what === "another key") expect(inspect(raised)).toContain("unknown key");
    }

    handWritten(`{"version": 4, "refreshToken": "${TOKEN.replace("1//", "2//")}"`);
    expect(() => readGoogleGrant(hostRoot, AGENT)).toThrow("is not JSON");

    handWritten({ ...policy, refreshToken: TOKEN }, 0o640);
    expect(() => readGoogleGrant(hostRoot, AGENT)).toThrow("set it to 0600 (chmod 600)");
    handWritten({ ...policy, refreshToken: null }, 0o640);
    expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken).toBeNull();
    handWritten({ ...policy }, 0o640);
    expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken).toBeUndefined();

    // The writer refuses a token outside the allowed characters, and leaves the file.
    withToken(policy);
    const before = onDisk().raw;
    expect(() => withToken(policy, "a b")).toThrow("refreshToken is invalid");
    expect(onDisk().raw).toBe(before);
  });
});

/** A Google that answers revoke with `answer`, and records each token it is sent. */
function googleRevoke(answer: (token: string) => { status: number; json?: unknown }): {
  egress: ReturnType<typeof fakeEgress>["egress"];
  sent: string[];
  seen: () => number;
} {
  const sent: string[] = [];
  let total = 0;
  const e = fakeEgress(async (req: SeenFetch) => {
    total += 1;
    if (req.url === REVOKE_URL) {
      const token = formOf(req).token ?? "";
      sent.push(token);
      return answer(token);
    }
    return { json: { access_token: "ya29.file", expires_in: 3599, token_type: "Bearer" } };
  });
  return { egress: e.egress, sent, seen: () => total };
}

const emptyKeychain = () => memoryKeychain().store;

async function revokeFile(
  egress: ReturnType<typeof fakeEgress>["egress"],
  keychain: GoogleKeychainError | RefreshTokenStore = new GoogleKeychainError(
    "the keychain is locked",
  ),
): Promise<{ code: number; lines: string[]; text: string }> {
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

describe("bob#613 — revoke with the token in the file", () => {
  it("F3 revoke-in-file: the token stays through the first write and is written null, in one write, once Google agrees", async () => {
    withToken(basePolicy());
    let during: { status?: string; revision?: number; refreshToken?: unknown } = {};
    const g = googleRevoke(() => {
      const file = JSON.parse(onDisk().raw) as {
        status?: string;
        revision?: number;
        refreshToken?: unknown;
      };
      during = file;
      return { status: 200 };
    });
    const writes = watchWrites(policyPath());
    const r = await revokeFile(g.egress).finally(writes.stop);
    // Two writes, one before Google is asked and one after: each syncs its file, renames it and syncs the folder.
    expect(writes.seen.map((w) => w.at)).toEqual([
      ...["file", "rename", "folder"],
      ...["file", "rename", "folder"],
    ]);
    expect(during.status).toBe("revoking");
    expect(during.revision).toBe(2);
    expect(during.refreshToken).toBe(TOKEN);
    expect(g.sent).toEqual([TOKEN]);
    expect(r.code).toBe(0);
    const after = JSON.parse(onDisk().raw) as { status?: string; revision?: number };
    expect(after.status).toBe("revoked");
    expect(after.revision).toBe(3);
    expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken).toBeNull();
    expect(r.text).not.toContain(TOKEN);
    expect(r.lines).toContain(
      "  keychain: gmail and calendar could not be checked; this grant does not keep its token there",
    );

    const before = g.seen();
    const again = await revokeFile(g.egress);
    expect(again.code).toBe(0);
    expect(again.lines).toContain(
      "  keychain: gmail and calendar could not be checked; this grant does not keep its token there",
    );
    expect(g.seen()).toBe(before);
    expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken).toBeNull();
  }, 20_000);

  it("F4 revoke-pending: a no from Google keeps the token and fails the command; invalid_token on the rerun is yes", async () => {
    withToken(basePolicy());
    const g = googleRevoke(() => ({ status: 500 }));
    const first = await revokeFile(g.egress);
    expect(first.code).toBe(1);
    expect(first.lines).toContain(
      "  token in the policy file: remote revocation pending (HTTP 500); kept",
    );
    expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken?.reveal()).toBe(TOKEN);
    expect(first.text).not.toContain(TOKEN);

    const g2 = googleRevoke(() => ({ status: 400, json: { error: "invalid_token" } }));
    const second = await revokeFile(g2.egress);
    expect(second.code).toBe(0);
    expect(g2.sent).toEqual([TOKEN]);
    expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken).toBeNull();
  }, 20_000);

  it.each([
    ["the token", TOKEN],
    ["null", null],
  ])(
    "F8 revoke-both: a file with %s, and what a killed setup left in the keychain",
    async (_name, token) => {
      withToken(basePolicy(), token);
      const k = memoryKeychain();
      for (const service of ["gmail", "calendar"] as const) {
        await k.store.write(AGENT, service, new Secret(`1//left-${service}`));
      }
      const g = googleRevoke(() => ({ status: 200 }));
      const r = await revokeFile(g.egress, k.store);
      expect(r.code).toBe(0);
      const left = ["1//left-gmail", "1//left-calendar"];
      expect(g.sent).toEqual(token === null ? left : [token, ...left]);
      expect(k.entries.size).toBe(0);
      expect(r.text).not.toContain("could not be read");
      expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken).toBeNull();
    },
  );

  it("F5 revoke-damaged: a refused policy still has its file token revoked, and a broken file names the remedy", async () => {
    handWritten({ ...basePolicy(), extra: "one", refreshToken: TOKEN });
    const g = googleRevoke(() => ({ status: 200 }));
    const r = await revokeFile(g.egress);
    expect(g.sent).toEqual([TOKEN]);
    expect(r.code).toBe(1);
    expect(r.lines).toContain("revoked; the policy is unreadable: remove it");
    expect(r.text).not.toContain(TOKEN);

    // Google says no: the file has the one copy of the token, so nothing says to remove it.
    const no = await revokeFile(googleRevoke(() => ({ status: 500 })).egress);
    expect(no.code).toBe(1);
    expect(no.lines).toContain(
      "  token in the policy file: remote revocation pending (HTTP 500); kept",
    );
    expect(no.text).not.toContain("remove");
    expect(onDisk().raw).toContain(TOKEN);

    // The file says that there is no token any more, or never had one.
    for (const refreshToken of [null, undefined]) {
      handWritten({ ...basePolicy(), extra: "one", refreshToken });
      const none = await revokeFile(googleRevoke(() => ({ status: 200 })).egress, emptyKeychain());
      expect(none.code).toBe(1);
      expect(none.lines).toContain(
        "no credential of this grant remains; the policy is unreadable: remove it",
      );
      expect(none.text).not.toContain("myaccount.google.com/connections");
    }

    // A broken file, or one with a token that is none: nobody knows whether it held one.
    for (const body of ["{", "[]", { ...basePolicy(), refreshToken: "a b" }]) {
      handWritten(body);
      const g2 = googleRevoke(() => ({ status: 200 }));
      const broken = await revokeFile(g2.egress, emptyKeychain());
      expect(g2.sent).toEqual([]);
      expect(broken.code).toBe(1);
      expect(broken.text).toContain("myaccount.google.com/connections");
      expect(broken.lines).toContain(
        "no credential is left in the keychain, but the unreadable policy can have held one: restore it and rerun bob google revoke, or remove bob's access at Google as said above and then remove the file",
      );
    }
  }, 20_000);

  it.each([
    ["another token", async () => new Secret("1//another"), "the grant changed or could not be"],
    [
      "no answer",
      async () => {
        throw new GoogleKeychainError("the keychain is locked");
      },
      "  gmail: the keychain entry could not be re-read",
    ],
  ] as const)(
    "F9 revoke-compared: a file's grant, and a keychain entry that gives %s at the second look: nothing is revoked or deleted",
    async (_name, second, expected) => {
      withToken(basePolicy());
      const k = memoryKeychain();
      await k.store.write(AGENT, "gmail", new Secret("1//left-gmail"));
      let reads = 0;
      const store: RefreshTokenStore = {
        ...k.store,
        read: async (agent, service) => {
          reads += 1;
          return reads <= 2 ? k.store.read(agent, service) : second();
        },
      };
      const g = googleRevoke(() => ({ status: 200 }));
      const r = await revokeFile(g.egress, store);
      expect(r.code).toBe(1);
      expect(r.text).toContain(expected);
      expect(g.sent).toEqual([]);
      expect(k.entries.size).toBe(1);
      expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken?.reveal()).toBe(TOKEN);
    },
  );

  it("F10 start: a grant with its tokens in the keychain opens no keychain and asks Google nothing", async () => {
    const opened = spyOn(keychains, "openLoginKeychain").mockImplementation(async () => {
      throw new GoogleKeychainError("a keychain was opened");
    });
    try {
      const g = fakeEgress(() => ({ status: 400, json: { error: "invalid_grant" } }));
      writeGooglePolicy(hostRoot, basePolicy());
      expect(await needsSignIn(hostRoot, basePolicy(), g.egress)).toBe(false);
      expect(opened).not.toHaveBeenCalled();
      expect(g.seen).toEqual([]);
      // The same call asks for a token that is in the file, so the two counts can see something.
      withToken(basePolicy());
      writeOAuthClient(hostRoot);
      expect(await needsSignIn(hostRoot, basePolicy(), g.egress)).toBe(true);
      expect(g.seen.map(({ url }) => url)).toEqual([TOKEN_URL]);
    } finally {
      opened.mockRestore();
    }
  });
});

describe("bob#613 — the reads use the file token", () => {
  const NOW = () => new Date("2026-12-01T12:00:00Z");

  it("F6 reads-from-file: both services refresh with the file's token; null gives GOOGLE_REAUTH_REQUIRED; no key means none", async () => {
    const ctxFor = (egress: ReturnType<typeof fakeEgress>["egress"]) => ({
      hostRoot,
      granted: basePolicy() as never,
      keychain: fileTokens(hostRoot, AGENT) as never,
      egress,
      now: NOW,
    });
    writeOAuthClient(hostRoot);
    withToken(basePolicy());
    const sent: string[] = [];
    const e = fakeEgress(async (req: SeenFetch) => {
      if (req.url === TOKEN_URL) {
        sent.push(formOf(req).refresh_token ?? "");
        return { json: { access_token: "ya29.x", expires_in: 3599, token_type: "Bearer" } };
      }
      return { status: 404 };
    });
    clearCachedTokens(AGENT);
    for (const service of ["gmail", "calendar"] as const) {
      const token = await accessTokenFor(ctxFor(e.egress), service);
      expect(token.reveal()).toBe("ya29.x");
    }
    expect(sent).toEqual([TOKEN, TOKEN]);

    withToken(basePolicy(), null);
    clearCachedTokens(AGENT);
    expect(fileTokens(hostRoot, AGENT)).toBeDefined();
    await expect(accessTokenFor(ctxFor(e.egress), "gmail")).rejects.toThrow(
      "GOOGLE_REAUTH_REQUIRED",
    );

    writeGooglePolicy(hostRoot, basePolicy(), undefined);
    expect(fileTokens(hostRoot, AGENT)).toBeUndefined();
  }, 20_000);

  it("F7 reads-open: with a token in the file both services use it, and the login keychain is not opened", async () => {
    const keys = await import("../../src/shell/google-broker/keychain.js");
    const login = spyOn(keys, "openLoginKeychain").mockImplementation(async () => {
      throw new Error("the login keychain must not be opened");
    });
    const sent: Array<string | null> = [];
    const net = spyOn(globalThis, "fetch").mockImplementation((async (
      _url: string,
      init: RequestInit,
    ) => {
      sent.push(new URLSearchParams(String(init.body)).get("refresh_token"));
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }) as never);
    try {
      writeOAuthClient(hostRoot);
      clearCachedTokens(AGENT);
      withToken(basePolicy());
      const services = await openPrivateReadServices({
        hostRoot,
        granted: basePolicy() as never,
        trail: { record: () => 0 } as never,
      });
      for (const service of ["gmail", "calendar"] as const) {
        const url = "https://www.googleapis.com/calendar/v3/users/me/calendarList/primary";
        const reads = services.services[service]?.();
        await expect(reads?.request({ method: "GET", url, redirect: "error" })).rejects.toThrow();
      }
      expect(sent).toEqual([TOKEN, TOKEN]);
      expect(login).not.toHaveBeenCalled();

      writeGooglePolicy(hostRoot, basePolicy(), undefined);
      await expect(
        openPrivateReadServices({
          hostRoot,
          granted: basePolicy() as never,
          trail: { record: () => 0 } as never,
        }),
      ).rejects.toThrow("the login keychain must not be opened");
    } finally {
      login.mockRestore();
      net.mockRestore();
    }
  }, 20_000);
});
