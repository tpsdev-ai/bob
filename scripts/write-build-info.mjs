#!/usr/bin/env node
// Write dist/build-info.json for the package this script belongs to.
//
// The stamp is the package's own version, the commit HEAD of the package root
// when the package root is its git work tree's top level, and a dirty flag
// recording whether `git status --porcelain --untracked-files=all` printed
// anything. Git runs without the builder's global and system configuration.
// When the package root is not a work tree's top level, or when git fails, the
// commit is "unknown" and the dirty flag is omitted.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildInfoPath } from "../dist/shell/build-info-path.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

const env = { ...process.env };
for (const key of [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_NAMESPACE",
])
  delete env[key];
// The builder's own Git configuration must not change what the probes report
// (e.g. status.showUntrackedFiles, core.excludesFile).
env.GIT_CONFIG_GLOBAL = "/dev/null";
env.GIT_CONFIG_NOSYSTEM = "1";

// Record HEAD only when the package root is itself the work tree's top level;
// a package root inside some other repository gets "unknown".
const top = spawnSync("git", ["rev-parse", "--show-toplevel"], {
  cwd: root,
  env,
  encoding: "utf8",
});
let ownRepository = false;
try {
  ownRepository = top.status === 0 && realpathSync(top.stdout.trim()) === realpathSync(root);
} catch {}
const head = ownRepository
  ? spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, env, encoding: "utf8" })
  : { status: 1, stdout: "" };
const commit = head.status === 0 ? head.stdout.trim() : "";
const info = { version, commit: commit === "" ? "unknown" : commit };

if (commit !== "") {
  const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  if (status.status === 0) info.dirty = status.stdout.trim() !== "";
  else info.commit = "unknown";
}

const stampPath = buildInfoPath(new URL("../", import.meta.url));
mkdirSync(dirname(fileURLToPath(stampPath)), { recursive: true });
writeFileSync(stampPath, `${JSON.stringify(info)}\n`);
