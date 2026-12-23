import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPTS = [
  "check-action-pins.mjs",
  "check-audit.mjs",
  "check-bun-version.mjs",
  "check-lockfile-release-age.mjs",
  "check-npm-pin-release-age.mjs",
];

// An empty checkout, no GITHUB_TOKEN, and node instead of bun: each check that runs there fails
// before any request.
const home = mkdtempSync(join(realpathSync(tmpdir()), "bob-scripts-entry-"));
const real = join(home, "real");
const link = join(home, "link");
mkdirSync(join(real, "scripts"), { recursive: true });
symlinkSync(real, link);
for (const script of [...SCRIPTS, "release-age-env.mjs"]) {
  copyFileSync(resolve("scripts", script), join(real, "scripts", script));
}

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("a check started with node through a symlinked path (#491)", () => {
  for (const script of SCRIPTS) {
    it(`${script} runs, and does not pass in an empty checkout`, () => {
      const run = (root: string) => {
        const { status, stdout, stderr } = spawnSync("node", [join(root, "scripts", script)], {
          cwd: home,
          encoding: "utf8",
          env: { PATH: process.env.PATH },
          timeout: 20_000,
        });
        const said = stdout + stderr;
        return { status, said: said !== "", missingModule: said.includes("ERR_MODULE_NOT_FOUND") };
      };
      const direct = run(real);
      expect(direct.said).toBe(true);
      expect(direct.missingModule).toBe(false);
      expect(direct.status).toBeGreaterThan(0);
      expect(run(link)).toEqual(direct);
    });
  }
});
