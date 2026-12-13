#!/usr/bin/env node
// Write dist/build-info.json for the package this script belongs to.
//
// The stamp is the package's own version, the commit HEAD of the package root,
// and whether that root had uncommitted changes when the build ran. Outside a
// git work tree, or when git fails, the commit is "unknown" and the dirty flag
// is omitted. Two git calls, no network.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
const commit = head.status === 0 ? head.stdout.trim() : "";
const info = { version, commit: commit === "" ? "unknown" : commit };

if (commit !== "") {
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  info.dirty = status.status === 0 && status.stdout.trim() !== "";
}

mkdirSync(join(root, "dist"), { recursive: true });
writeFileSync(join(root, "dist", "build-info.json"), `${JSON.stringify(info)}\n`);
