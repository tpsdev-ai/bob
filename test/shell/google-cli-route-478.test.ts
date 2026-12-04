// bob#478 stage 2: the `bob google` route in the BUILT CLI. The existing
// command tests call runGoogleCommand directly, other tests exercise
// lower-level functions, and the import scan checks only the import, so neither fails if the `google` arm leaves the dispatcher. These
// spawn dist/cli.js (built by `bun run test` before the suite, as the other
// built-CLI tests rely on) with invocations that refuse on their arguments,
// before any keychain, network or bob state write, and assert each handler's own
// stderr line and exit code. HOME and TMPDIR point at a fresh temp dir.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnNodeAsync } from "../cli-spawn.js";

const CLI = join(import.meta.dir, "..", "..", "dist", "cli.js");

let dir: string;
let home: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bob-478-cli-"));
  home = join(dir, "home");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(dir, "tmp"), { mode: 0o700 });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function bob(...args: string[]) {
  expect(existsSync(CLI), `${CLI} is missing: run bun run build`).toBe(true);
  return spawnNodeAsync([CLI, ...args], {
    env: { ...process.env, HOME: home, TMPDIR: join(dir, "tmp") },
  });
}

describe("bob#478 stage 2 — the bob google route in the built CLI", () => {
  const cases: Array<[string, string[], string]> = [
    ["setup without --agent", ["google", "setup"], "bob google setup: missing --agent <id>"],
    ["revoke without --agent", ["google", "revoke"], "bob google revoke: missing --agent <id>"],
    [
      "setup without --grant",
      ["google", "setup", "--agent", "agent-a"],
      "bob google setup: missing --grant <file>",
    ],
    [
      "an unknown subcommand",
      ["google", "frobnicate"],
      "bob google: unknown subcommand 'frobnicate'.",
    ],
  ];

  it.each(cases)(
    "%s reaches the google handler: its own refusal, exit 2, no bob state written",
    async (_name, args, line) => {
      const r = await bob(...args);
      expect(r.signal).toBeNull();
      expect(r.code).toBe(2);
      expect(r.stderr.split("\n")).toContainEqual(expect.stringContaining(line));
      expect(r.stderr).not.toContain("unknown command");
      expect(r.stdout).toBe("");
      // bob's own state lives under ~/.bob; the runtime may create its own
      // cache directories under HOME, which are not bob's.
      expect(existsSync(join(home, ".bob"))).toBe(false);
    },
  );
});
