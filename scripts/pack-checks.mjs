// Checks on a packed bob tarball and on the tree it installs into.
//
// These are filesystem-only so the rules can be tested without a registry: the
// installed tree is any directory holding node_modules, and the tarball is a
// tar listing.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { collectLockEntries, parseBunLock } from "./check-lockfile-release-age.mjs";

const BOB = "node_modules/@tpsdev-ai/bob";

function readManifest(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

function entriesIn(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Every package.json at any depth under `root/node_modules` that names a name
 * and a version must be a name@version that `lock` (a bun.lock path) has. A problem names the path, the
 * version found and the versions the lock has for that name. bob itself is not
 * in the lock, so that one path is skipped. Returns { compared, problems };
 * an empty tree is itself a problem.
 */
export function lockVersionProblems({ root, lock }) {
  const { entries } = collectLockEntries(parseBunLock(readFileSync(lock, "utf8")), dirname(lock));
  const known = new Map();
  for (const { name, version } of entries) {
    const versions = known.get(name) ?? new Set();
    versions.add(version);
    known.set(name, versions);
  }

  const problems = [];
  let compared = 0;
  const checkPackage = (dir, display) => {
    const manifest = readManifest(dir);
    if (manifest && typeof manifest.name === "string" && typeof manifest.version === "string") {
      compared++;
      const { name, version } = manifest;
      const versions = [...(known.get(name) ?? [])].sort();
      if (!versions.includes(version)) {
        const found = versions.length ? versions.map((v) => `${name}@${v}`).join(", ") : "none";
        problems.push(`${display}: ${name}@${version} is not in bun.lock (bun.lock has ${found})`);
      }
    }
    walk(join(dir, "node_modules"));
  };
  const walk = (modules) => {
    for (const entry of entriesIn(modules)) {
      if (!entry.isDirectory()) continue;
      const child = join(modules, entry.name);
      if (entry.name.startsWith("@") && !readManifest(child)) {
        for (const scoped of entriesIn(child)) {
          if (!scoped.isDirectory()) continue;
          const dir = join(child, scoped.name);
          const display = relative(root, dir).split(sep).join("/");
          if (display === BOB) {
            walk(join(dir, "node_modules"));
            continue;
          }
          checkPackage(dir, display);
        }
        continue;
      }
      const display = relative(root, child).split(sep).join("/");
      checkPackage(child, display);
    }
  };
  walk(join(root, "node_modules"));

  if (compared === 0) {
    problems.push(`${root}: found no package under node_modules`);
  }
  return { compared, problems };
}

/** Problems with a tarball's member list: files it must never carry. */
export function tarballProblems(listing) {
  const problems = [];
  for (const raw of listing) {
    const entry = String(raw).replace(/^\.\//, "");
    if (!entry) continue;
    if (entry !== "package" && !entry.startsWith("package/")) {
      problems.push(`${entry} is outside package/`);
      continue;
    }
    const base = entry.slice(entry.lastIndexOf("/") + 1);
    if (base === ".npmrc") problems.push(`${entry} is an npm config file`);
    else if (base.startsWith(".env")) problems.push(`${entry} is an environment file`);
  }
  return problems;
}
