#!/usr/bin/env node
// Write dist/build-info.json for the package this script belongs to.
//
// The stamp is the package's own version, the commit HEAD of the package root
// when the package root is its git work tree's top level, and a dirty flag
// recording whether `git -c core.excludesFile=/dev/null status --porcelain
// --untracked-files=all` printed anything. Git runs with bob's git environment
// (src/shell/git-environment.ts). When the package root is not a work tree's
// top level, or when git fails, the commit is "unknown" and the dirty flag is
// omitted.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildInfoPath } from "../dist/shell/build-info-path.js";
import { gitEnvironment } from "../dist/shell/git-environment.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

const env = gitEnvironment();

// Record HEAD only when the package root is itself the work tree's top level;
// a package root inside some other repository gets "unknown".
const top = spawnSync("git", ["rev-parse", "--show-toplevel"], {
  cwd: root,
  env,
  encoding: "utf8",
});
let ownRepository = false;
try {
  ownRepository =
    top.status === 0 && realpathSync(top.stdout.replace(/\n$/, "")) === realpathSync(root);
} catch {}
const head = ownRepository
  ? spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, env, encoding: "utf8" })
  : { status: 1, stdout: "" };
const commit = head.status === 0 ? head.stdout.trim() : "";
const info = { version, commit: commit === "" ? "unknown" : commit };

if (commit !== "") {
  const status = spawnSync(
    "git",
    ["-c", "core.excludesFile=/dev/null", "status", "--porcelain", "--untracked-files=all"],
    {
      cwd: root,
      env,
      encoding: "utf8",
    },
  );
  if (status.status === 0) info.dirty = status.stdout.trim() !== "";
  else info.commit = "unknown";
}

const stampPath = buildInfoPath(new URL("../", import.meta.url));
mkdirSync(dirname(fileURLToPath(stampPath)), { recursive: true });
writeFileSync(stampPath, `${JSON.stringify(info)}\n`);
