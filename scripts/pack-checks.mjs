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
 * Every package in `root/node_modules`, or in the node_modules folder of such
 * a package at any depth, whose package.json has a name and a version must be a
 * name@version that `lock` (a bun.lock path) has. A problem names the path, the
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
      if (entry.name.startsWith("@")) {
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

/**
 * Problems with a packed bundle: `bundleDependencies` must name exactly the
 * packages in `dependencies`, at least one of them, and the tarball must carry
 * each one's package.json. A tarball that names a package it does not carry
 * installs without it and fails only when the installed CLI runs.
 */
export function bundleProblems({ manifest, listing }) {
  const dependencies = Object.keys(manifest?.dependencies ?? {});
  const bundled = Array.isArray(manifest?.bundleDependencies) ? manifest.bundleDependencies : [];
  const problems = [];
  if (bundled.length === 0) problems.push("bundleDependencies names no package");
  const bundledNames = new Set(bundled);
  const dependencyNames = new Set(dependencies);
  for (const name of dependencies) {
    if (!bundledNames.has(name))
      problems.push(`${name} is a dependency but not in bundleDependencies`);
  }
  for (const name of bundledNames) {
    if (!dependencyNames.has(name))
      problems.push(`${name} is in bundleDependencies but not a dependency`);
  }
  const members = new Set(listing.map(String));
  for (const name of dependencies) {
    if (!members.has(`package/node_modules/${name}/package.json`)) {
      problems.push(`the tarball has no package/node_modules/${name}/package.json`);
    }
  }
  return problems;
}

/** Problems with a tarball's member list: files it must never carry. */
export function tarballProblems(listing) {
  const problems = [];
  for (const raw of listing) {
    if (String(raw) === "") continue;
    const entry = String(raw).replace(/^\.\//, "").replace(/\/+$/, "");
    const parts = entry.split("/");
    if (parts[0] !== "package") {
      problems.push(`${raw} is outside package/`);
      continue;
    }
    const stray = parts.findIndex((part) => part === "" || part === "..");
    if (stray !== -1) {
      problems.push(`${entry} has an empty or ".." path segment`);
      continue;
    }
    if (parts.includes(".npmrc")) {
      problems.push(`${entry} is an npm config file`);
      continue;
    }
    if (parts.some((part) => part.startsWith(".env"))) {
      problems.push(`${entry} is an environment file`);
    }
  }
  return problems;
}
