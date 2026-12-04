// bob#478 stage 2: the refresh-token store. The adapter's argv, exit-code
// mapping and path rule are tested on every platform against a recording fake
// of /usr/bin/security. The real round trip runs on darwin only, against a
// THROWAWAY keychain file in a temp directory, never the login keychain or any
// keychain on the user's search list (CI runs ubuntu, so no CI lane runs it).

import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import {
  GOOGLE_KEYCHAIN_UNAVAILABLE,
  GoogleKeychainError,
  ITEM_NOT_FOUND_EXIT,
  keychainEntryName,
  memoryKeychain,
  openLoginKeychain,
  runSecurity,
  SECURITY,
  SECURITY_TIMEOUT_MS,
  Secret,
  SecurityKeychain,
  type SecurityResult,
  type SecurityRun,
} from "../../src/shell/google-broker/keychain.js";
import { AGENT } from "./google-fake-478.js";

const TOKEN = "1//token-under-test_value.abc";
const TOKEN_HEX = Buffer.from(TOKEN, "utf8").toString("hex");

/** A fake security CLI over a map: records every call's argv and stdin. */
function fakeSecurity(script?: (args: readonly string[]) => SecurityResult | undefined) {
  const items = new Map<string, string>();
  const calls: Array<{ args: readonly string[]; stdin: string | undefined }> = [];
  const run: SecurityRun = async (args, stdin) => {
    calls.push({ args, stdin });
    const scripted = script?.(args);
    if (scripted !== undefined) return scripted;
    const flag = (list: readonly string[], f: string) => list[list.indexOf(f) + 1] ?? "";
    if (args[0] === "find-generic-password") {
      const v = items.get(flag(args, "-s"));
      return v === undefined
        ? { code: ITEM_NOT_FOUND_EXIT, stdout: "" }
        : { code: 0, stdout: `${v}\n` };
    }
    if (args[0] === "delete-generic-password") {
      return items.delete(flag(args, "-s"))
        ? { code: 0, stdout: "" }
        : { code: ITEM_NOT_FOUND_EXIT, stdout: "" };
    }
    if (args[0] === "-i") {
      const words = (stdin ?? "").trim().split(/\s+/);
      if (words[0] !== "add-generic-password") return { code: 1, stdout: "" };
      items.set(flag(words, "-s"), Buffer.from(flag(words, "-X"), "hex").toString("utf8"));
      return { code: 0, stdout: "" };
    }
    return { code: 1, stdout: "" };
  };
  return { run, calls, items };
}

function withKeychainFile<T>(fn: (path: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "bob-478-kc-"));
  const path = join(dir, "fake.keychain-db");
  writeFileSync(path, "");
  return fn(path).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("bob#478 stage 2 — the keychain store", () => {
  it("names entries exactly bob/<agent>/gmail and bob/<agent>/calendar", () => {
    expect(keychainEntryName(AGENT, "gmail")).toBe("bob/agent-a/gmail");
    expect(keychainEntryName(AGENT, "calendar")).toBe("bob/agent-a/calendar");
    expect(() => keychainEntryName("Agent A", "gmail")).toThrow(GoogleKeychainError);
  });

  it("the in-memory store reads, writes, overwrites and deletes; absent is undefined", async () => {
    const k = memoryKeychain();
    expect(await k.store.read(AGENT, "gmail")).toBeUndefined();
    await k.store.write(AGENT, "gmail", new Secret(TOKEN));
    expect((await k.store.read(AGENT, "gmail"))?.reveal()).toBe(TOKEN);
    await k.store.write(AGENT, "gmail", new Secret(`${TOKEN}2`));
    expect((await k.store.read(AGENT, "gmail"))?.reveal()).toBe(`${TOKEN}2`);
    expect(await k.store.delete(AGENT, "gmail")).toBe("deleted");
    expect(await k.store.delete(AGENT, "gmail")).toBe("absent");
    await expect(k.store.write(AGENT, "gmail", new Secret("bad token\n"))).rejects.toThrow(
      GOOGLE_KEYCHAIN_UNAVAILABLE,
    );
  });

  it("the adapter refuses construction without an explicit, absolute keychain path", () => {
    const run = fakeSecurity().run;
    for (const keychainPath of [undefined, "", "login.keychain-db", '/tmp/a"b', "/tmp/a\nb"]) {
      expect(
        () => new SecurityKeychain({ keychainPath: keychainPath as unknown as string, run }),
        String(keychainPath),
      ).toThrow("an explicit, absolute keychain file path is required");
    }
  });

  it("no security spawn's argv holds the token: it goes as hex on stdin; every call names the keychain file", async () => {
    await withKeychainFile(async (path) => {
      const fake = fakeSecurity();
      const kc = new SecurityKeychain({ keychainPath: path, run: fake.run });
      await kc.write(AGENT, "gmail", new Secret(TOKEN));
      expect((await kc.read(AGENT, "gmail"))?.reveal()).toBe(TOKEN);
      expect(await kc.delete(AGENT, "gmail")).toBe("deleted");
      expect(fake.calls.length).toBeGreaterThan(3);
      for (const call of fake.calls) {
        expect(call.args.join(" ")).not.toContain(TOKEN);
        expect(call.args.join(" ")).not.toContain(TOKEN_HEX);
        expect(call.args.join(" ") + (call.stdin ?? "")).toContain(path);
      }
      const write = fake.calls.find((c) => c.args[0] === "-i");
      expect(write?.stdin).toContain(`-X ${TOKEN_HEX} `);
      expect(write?.stdin).not.toContain(TOKEN);
      expect(write?.stdin).not.toContain(" -A");
    });
  });

  it("a keychain exit other than not-found is GOOGLE_KEYCHAIN_UNAVAILABLE, never absent; not-found on a read or a delete is absent", async () => {
    await withKeychainFile(async (path) => {
      for (const code of [1, 51, 128, 152, null]) {
        const fake = fakeSecurity(() => ({ code, stdout: "" }));
        const kc = new SecurityKeychain({ keychainPath: path, run: fake.run });
        await expect(kc.read(AGENT, "gmail"), String(code)).rejects.toThrow(
          GOOGLE_KEYCHAIN_UNAVAILABLE,
        );
        await expect(kc.delete(AGENT, "gmail"), String(code)).rejects.toThrow(
          GOOGLE_KEYCHAIN_UNAVAILABLE,
        );
        await expect(kc.write(AGENT, "gmail", new Secret(TOKEN)), String(code)).rejects.toThrow(
          GOOGLE_KEYCHAIN_UNAVAILABLE,
        );
      }
      const missing = new SecurityKeychain({
        keychainPath: path,
        run: fakeSecurity(() => ({ code: ITEM_NOT_FOUND_EXIT, stdout: "" })).run,
      });
      expect(await missing.read(AGENT, "gmail")).toBeUndefined();
      expect(await missing.delete(AGENT, "gmail")).toBe("absent");
    });
  });

  it("a missing keychain file refuses before any spawn; a write that does not read back refuses; a non-token read refuses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bob-478-kc-"));
    try {
      const fake = fakeSecurity();
      const gone = new SecurityKeychain({
        keychainPath: join(dir, "gone.keychain-db"),
        run: fake.run,
      });
      await expect(gone.write(AGENT, "gmail", new Secret(TOKEN))).rejects.toThrow(
        "the keychain file is missing",
      );
      await expect(gone.read(AGENT, "gmail")).rejects.toThrow("the keychain file is missing");
      await expect(gone.delete(AGENT, "gmail")).rejects.toThrow("the keychain file is missing");
      expect(fake.calls).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    await withKeychainFile(async (path) => {
      const silent = fakeSecurity((args) =>
        args[0] === "-i" ? { code: 0, stdout: "" } : undefined,
      );
      const kc = new SecurityKeychain({ keychainPath: path, run: silent.run });
      await expect(kc.write(AGENT, "gmail", new Secret(TOKEN))).rejects.toThrow(
        "did not read back",
      );
      const odd = fakeSecurity(() => ({ code: 0, stdout: "not a token\n" }));
      const kc2 = new SecurityKeychain({ keychainPath: path, run: odd.run });
      await expect(kc2.read(AGENT, "gmail")).rejects.toThrow("does not hold a refresh token");
    });
  });

  it("off darwin the login keychain refuses, and nothing is spawned", async () => {
    const fake = fakeSecurity();
    for (const platform of ["linux", "win32"] as const) {
      await expect(openLoginKeychain(platform, fake.run)).rejects.toThrow(
        GOOGLE_KEYCHAIN_UNAVAILABLE,
      );
    }
    expect(fake.calls).toEqual([]);
  });

  it("a Secret and a keychain error print no secret under JSON.stringify, util.inspect, Bun.inspect and String()", () => {
    const secret = new Secret(TOKEN);
    const err = new GoogleKeychainError("a keychain read failed (exit 51)");
    for (const shown of [
      JSON.stringify({ secret }),
      inspect(secret),
      inspect({ secret }, { depth: 5, showHidden: true }),
      Bun.inspect(secret),
      String(secret),
      `${secret}`,
      inspect(err),
      JSON.stringify(err),
    ]) {
      expect(shown).not.toContain(TOKEN);
    }
  });
});

const SKIP_REASON = "darwin only: /usr/bin/security and keychain files exist only on macOS";

describe(`bob#478 stage 2 — the real keychain round trip (${SKIP_REASON})`, () => {
  it.skipIf(process.platform !== "darwin")(
    "write, read, overwrite, delete and read absent on a throwaway keychain file; the user search list is unchanged and no token is in any argv",
    async () => {
      expect(existsSync(SECURITY)).toBe(true);
      const listUser = () =>
        execFileSync(SECURITY, ["list-keychains", "-d", "user"], {
          encoding: "utf8",
          timeout: 10_000,
        });
      const before = listUser();
      const dir = mkdtempSync(join(tmpdir(), "bob-478-keychain-"));
      const path = join(dir, "throwaway.keychain-db");
      const recorded: Array<readonly string[]> = [];
      const real = runSecurity(10_000);
      const run: SecurityRun = (args, stdin) => {
        recorded.push(args);
        return real(args, stdin);
      };
      try {
        // create-keychain is the one call that names a file not there yet: it creates it.
        expect(existsSync(path)).toBe(false);
        execFileSync(SECURITY, ["create-keychain", "-p", "throwaway-test-password", path], {
          timeout: 10_000,
          stdio: "ignore",
        });
        expect(before.includes(path)).toBe(false);
        const kc = new SecurityKeychain({ keychainPath: path, run });
        expect(await kc.read(AGENT, "gmail")).toBeUndefined();
        await kc.write(AGENT, "gmail", new Secret(TOKEN));
        expect((await kc.read(AGENT, "gmail"))?.reveal()).toBe(TOKEN);
        await kc.write(AGENT, "gmail", new Secret(`${TOKEN}-2`));
        expect((await kc.read(AGENT, "gmail"))?.reveal()).toBe(`${TOKEN}-2`);
        await kc.write(AGENT, "calendar", new Secret(`${TOKEN}-cal`));
        expect(await kc.delete(AGENT, "gmail")).toBe("deleted");
        expect(await kc.read(AGENT, "gmail")).toBeUndefined();
        expect(await kc.delete(AGENT, "gmail")).toBe("absent");
        expect((await kc.read(AGENT, "calendar"))?.reveal()).toBe(`${TOKEN}-cal`);
        expect(await kc.delete(AGENT, "calendar")).toBe("deleted");
        for (const args of recorded) {
          expect(args.join(" ")).not.toContain(TOKEN);
          expect(args.join(" ")).not.toContain(TOKEN_HEX);
        }
      } finally {
        try {
          // Never name a keychain file that is not there (security can fall back
          // to the default keychain); the file is checked first.
          if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
            execFileSync(SECURITY, ["delete-keychain", path], { timeout: 10_000, stdio: "ignore" });
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      expect(listUser()).toBe(before);
      expect(existsSync(path)).toBe(false);
    },
    60_000,
  );
});

describe("bob#478 stage 2 round 3 — the security-call deadline", () => {
  it("(3) the production deadline is 15 s", () => {
    expect(SECURITY_TIMEOUT_MS).toBe(15_000);
  });

  it("(3) a stand-in for security that never exits, with a short injected deadline, is killed and the read is GOOGLE_KEYCHAIN_UNAVAILABLE", async () => {
    // A test-only executable given as the security path; the real
    // /usr/bin/security is never run here.
    const dir = mkdtempSync(join(tmpdir(), "bob-478-stall-"));
    try {
      const exe = join(dir, "stalled-security");
      const pidFile = join(dir, "pid");
      writeFileSync(exe, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`, { mode: 0o755 });
      const file = join(dir, "placeholder.keychain-db");
      writeFileSync(file, "", { mode: 0o600 });
      const kc = new SecurityKeychain({ keychainPath: file, run: runSecurity(300, exe) });
      const started = Date.now();
      const err = await kc.read(AGENT, "gmail").then(
        () => undefined,
        (e: unknown) => e,
      );
      const elapsed = Date.now() - started;
      expect(err).toBeInstanceOf(GoogleKeychainError);
      expect((err as GoogleKeychainError).code).toBe(GOOGLE_KEYCHAIN_UNAVAILABLE);
      expect(elapsed).toBeGreaterThanOrEqual(250);
      expect(elapsed).toBeLessThan(3_000);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);
});
