#!/usr/bin/env node
// Write dist/build-info.json for the package this script belongs to.
//
// The stamp is the package's own version, the commit HEAD of the package root,
// and whether that root had uncommitted changes when the build ran. Outside a
// git work tree, or when git fails, the commit is "unknown" and the dirty flag
// is omitted. At most two Git calls.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, env, encoding: "utf8" });
const commit = head.status === 0 ? head.stdout.trim() : "";
const info = { version, commit: commit === "" ? "unknown" : commit };

if (commit !== "") {
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: root, env, encoding: "utf8" });
  if (status.status === 0) info.dirty = status.stdout.trim() !== "";
  else info.commit = "unknown";
}

const stampPath = buildInfoPath(new URL("../", import.meta.url));
mkdirSync(dirname(fileURLToPath(stampPath)), { recursive: true });
writeFileSync(stampPath, `${JSON.stringify(info)}\n`);
