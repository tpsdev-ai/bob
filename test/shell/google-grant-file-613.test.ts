// bob#613: the policy file is written through one temporary name, and the two
// Google command locks end with the command on macOS.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryKeychain, Secret } from "../../src/shell/google-broker/keychain.js";
import {
  googleLifecycleLockPath,
  googlePolicyDir,
  googlePolicyPath,
  readGooglePolicy,
  takeGoogleLifecycleLock,
  withGooglePolicyLock,
  writeGooglePolicy,
} from "../../src/shell/google-broker/policy.js";
import { revokeGoogleGrant } from "../../src/shell/google-broker/revoke.js";
import { AGENT, basePolicy, REVOKE_URL, TOKEN_URL } from "./google-fake-478.js";
import { KERNEL_LOCK } from "./google-locks-613.js";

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

  it.skipIf(!KERNEL_LOCK)(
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
