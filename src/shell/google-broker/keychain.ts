// bob#478 stage 2: where a grant's refresh tokens live. Two keychain entries
// per agent, `bob/<agent>/gmail` and `bob/<agent>/calendar`, behind one
// interface: an in-memory store (tests) and an adapter over /usr/bin/security
// that names one explicit keychain file on every call. A token never enters
// argv: it is written as hex on the stdin of `security -i` and read from the
// child's stdout; neither stream is logged or put in an error. On a read or a
// delete, item-not-found is `absent`; every other failure, and any failure of a
// write, is GOOGLE_KEYCHAIN_UNAVAILABLE. The other place where bob keeps one is
// the grant's own policy file (policy.ts), with its temporary copy. The keychain
// protects a token at rest; it does not isolate it from a process running as the
// same user.

import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { inspect } from "node:util";
import { AGENT_NAME } from "../agent-name.js";

export type GoogleCredentialService = "gmail" | "calendar";
export const CREDENTIAL_SERVICES: readonly GoogleCredentialService[] = Object.freeze([
  "gmail",
  "calendar",
]);

const REDACTED = "[redacted]";

/** A secret string. Its value is read only through `reveal()`; every printed form is redacted. */
export class Secret {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return REDACTED;
  }
  toJSON(): string {
    return REDACTED;
  }
  [Symbol.toPrimitive](): string {
    return REDACTED;
  }
  [inspect.custom](): string {
    return REDACTED;
  }
}

/** The characters a stored refresh token may hold; a token outside them is refused. */
export const REFRESH_TOKEN = /^[A-Za-z0-9._~+/=-]{1,2048}$/;

export const GOOGLE_KEYCHAIN_UNAVAILABLE = "GOOGLE_KEYCHAIN_UNAVAILABLE";

/**
 * Any keychain failure except item-not-found on a read or a delete (which is
 * `absent`); on a write, item-not-found is a failure too. The detail is a
 * fixed string.
 */
export class GoogleKeychainError extends Error {
  readonly code = GOOGLE_KEYCHAIN_UNAVAILABLE;
  constructor(detail: string) {
    super(`${GOOGLE_KEYCHAIN_UNAVAILABLE}: ${detail}; unlock the login keychain and rerun`);
    this.name = "GoogleKeychainError";
  }
}

/** The keychain entry (service name) that holds an agent's refresh token for one Google service. */
export function keychainEntryName(agent: string, service: GoogleCredentialService): string {
  if (!AGENT_NAME.test(agent)) throw new GoogleKeychainError("the agent name is invalid");
  if (!CREDENTIAL_SERVICES.includes(service)) {
    throw new GoogleKeychainError("the Google service is invalid");
  }
  return `bob/${agent}/${service}`;
}

/** Where refresh tokens are kept. `read` is undefined only when the entry is absent. */
export interface RefreshTokenStore {
  read(agent: string, service: GoogleCredentialService): Promise<Secret | undefined>;
  write(agent: string, service: GoogleCredentialService, token: Secret): Promise<void>;
  delete(agent: string, service: GoogleCredentialService): Promise<"deleted" | "absent">;
}

/** An in-memory store (tests). `unavailable` makes every call fail as a locked keychain does. */
export function memoryKeychain() {
  const entries = new Map<string, Secret>();
  const state = { unavailable: false };
  const check = () => {
    if (state.unavailable) throw new GoogleKeychainError("the keychain is unavailable");
  };
  const store: RefreshTokenStore = {
    async read(agent, service) {
      check();
      return entries.get(keychainEntryName(agent, service));
    },
    async write(agent, service, token) {
      check();
      if (!REFRESH_TOKEN.test(token.reveal())) {
        throw new GoogleKeychainError("a token outside the refresh-token character set");
      }
      entries.set(keychainEntryName(agent, service), token);
    },
    async delete(agent, service) {
      check();
      return entries.delete(keychainEntryName(agent, service)) ? "deleted" : "absent";
    },
  };
  return { store, entries, state };
}

/** The security CLI, by absolute path. */
export const SECURITY = "/usr/bin/security";
/** Every security call is bounded: a GUI prompt fails the call instead of hanging it. */
export const SECURITY_TIMEOUT_MS = 15_000;
/** security's exit status for errSecItemNotFound. */
export const ITEM_NOT_FOUND_EXIT = 44;

export interface SecurityResult {
  /** The exit status, or null when the child did not exit by itself (spawn failure, timeout). */
  readonly code: number | null;
  readonly stdout: string;
}
/** One security call: its argv (after the executable) and an optional stdin. */
export type SecurityRun = (args: readonly string[], stdin?: string) => Promise<SecurityResult>;

/**
 * Run /usr/bin/security with a timeout. Stdout is returned to the caller only;
 * stderr is dropped. The executable is a seam for tests (a stand-in that never
 * exits); production always runs SECURITY.
 */
export function runSecurity(timeoutMs = SECURITY_TIMEOUT_MS, executable = SECURITY): SecurityRun {
  return (args, stdin) =>
    new Promise((resolve) => {
      const child = execFile(
        executable,
        [...args],
        { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024, encoding: "utf8" },
        (err, stdout) => {
          if (err === null) {
            resolve({ code: 0, stdout });
            return;
          }
          const code = (err as { code?: unknown }).code;
          resolve({ code: typeof code === "number" ? code : null, stdout: "" });
        },
      );
      child.stdin?.on("error", () => {
        // the exit status reports the failure
      });
      child.stdin?.end(stdin ?? "");
    });
}

const DELETE_ATTEMPTS = 4;

/**
 * The real store: /usr/bin/security against ONE keychain file, named on every
 * call. Items are created without `-A`, with the default access list.
 */
export class SecurityKeychain implements RefreshTokenStore {
  readonly #path: string;
  readonly #run: SecurityRun;

  constructor(opts: { readonly keychainPath: string; readonly run?: SecurityRun }) {
    const path = opts?.keychainPath;
    if (typeof path !== "string" || !isAbsolute(path) || /["\\\r\n\0]/.test(path)) {
      throw new GoogleKeychainError("an explicit, absolute keychain file path is required");
    }
    this.#path = path;
    this.#run = opts.run ?? runSecurity();
  }

  // `security -i` writes to the default keychain when the keychain it is
  // given does not exist, and a read of a missing keychain reports
  // item-not-found; so the named file must exist before every call.
  #requireFile(): void {
    let isFile = false;
    try {
      isFile = lstatSync(this.#path).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) throw new GoogleKeychainError("the keychain file is missing");
  }

  async read(agent: string, service: GoogleCredentialService): Promise<Secret | undefined> {
    const name = keychainEntryName(agent, service);
    this.#requireFile();
    const r = await this.#run(["find-generic-password", "-a", agent, "-s", name, "-w", this.#path]);
    if (r.code === ITEM_NOT_FOUND_EXIT) return undefined;
    if (r.code !== 0) {
      throw new GoogleKeychainError(`a keychain read failed (exit ${r.code ?? "none"})`);
    }
    const value = r.stdout.endsWith("\n") ? r.stdout.slice(0, -1) : r.stdout;
    if (!REFRESH_TOKEN.test(value)) {
      throw new GoogleKeychainError("a keychain entry does not hold a refresh token");
    }
    return new Secret(value);
  }

  async write(agent: string, service: GoogleCredentialService, token: Secret): Promise<void> {
    const name = keychainEntryName(agent, service);
    const value = token.reveal();
    if (!REFRESH_TOKEN.test(value)) {
      throw new GoogleKeychainError("a token outside the refresh-token character set");
    }
    this.#requireFile();
    const hex = Buffer.from(value, "utf8").toString("hex");
    const r = await this.#run(
      ["-i"],
      `add-generic-password -U -a ${agent} -s ${name} -X ${hex} "${this.#path}"\n`,
    );
    if (r.code !== 0) {
      throw new GoogleKeychainError(`a keychain write failed (exit ${r.code ?? "none"})`);
    }
    // A write counts only once it reads back from the named keychain.
    const back = await this.read(agent, service);
    if (back?.reveal() !== value)
      throw new GoogleKeychainError("a keychain write did not read back");
  }

  async delete(agent: string, service: GoogleCredentialService): Promise<"deleted" | "absent"> {
    const name = keychainEntryName(agent, service);
    let deleted = false;
    for (let i = 0; i < DELETE_ATTEMPTS; i += 1) {
      this.#requireFile();
      const r = await this.#run(["delete-generic-password", "-a", agent, "-s", name, this.#path]);
      if (r.code === ITEM_NOT_FOUND_EXIT) return deleted ? "deleted" : "absent";
      if (r.code !== 0) {
        throw new GoogleKeychainError(`a keychain delete failed (exit ${r.code ?? "none"})`);
      }
      deleted = true;
    }
    throw new GoogleKeychainError("a keychain entry is still present after deleting it");
  }
}

/**
 * The login keychain, resolved once (`security login-keychain`). macOS only:
 * elsewhere this refuses, and bob keeps Google tokens nowhere else.
 */
export async function openLoginKeychain(
  platform: NodeJS.Platform,
  run: SecurityRun = runSecurity(),
): Promise<SecurityKeychain> {
  if (platform !== "darwin") {
    throw new GoogleKeychainError("Google credentials are kept only in the macOS login keychain");
  }
  const r = await run(["login-keychain"]);
  const path = r.code === 0 ? /^\s*"([^"\r\n]+)"\s*$/.exec(r.stdout)?.[1] : undefined;
  if (path === undefined) throw new GoogleKeychainError("the login keychain could not be found");
  return new SecurityKeychain({ keychainPath: path, run });
}
