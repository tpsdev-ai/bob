// Checks on a packed bob tarball and on the tree it installs into.
//
// These are filesystem-only so the rules can be tested without a registry: the
// installed tree is any directory holding node_modules, and the tarball is a
// tar listing.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { collectLockEntries, parseBunLock } from "./check-lockfile-release-age.mjs";

const BOB = "node_modules/@tpsdev-ai/bob";

function displayPath(root, path) {
  return relative(root, path).split(sep).join("/");
}

function readManifest(root, dir, problems) {
  const path = join(dir, "package.json");
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") problems.push(`${displayPath(root, path)}: ${error.message}`);
    return null;
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    problems.push(`${displayPath(root, path)}: ${error.message}`);
    return null;
  }
}

function entriesIn(root, dir, problems) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") problems.push(`${displayPath(root, dir)}: ${error.message}`);
    return [];
  }
}

/**
 * Every named, versioned package in `root/node_modules`, or in the
 * node_modules folder of such a package at any depth, as
 * { path, name, version }. A package.json or a folder that cannot be read is a
 * problem; a link in a node_modules folder or in a folder of a scope there is
 * passed over. bob itself is not in the lock, so that one path is walked but
 * not listed. Returns { packages, problems }; an empty tree is itself a
 * problem.
 */
export function installedPackages({ root }) {
  const problems = [];
  const packages = [];
  const checkPackage = (dir, display) => {
    const manifest = readManifest(root, dir, problems);
    if (manifest && typeof manifest.name === "string" && typeof manifest.version === "string") {
      packages.push({ path: display, name: manifest.name, version: manifest.version });
    }
    walk(join(dir, "node_modules"));
  };
  const walk = (modules) => {
    for (const entry of entriesIn(root, modules, problems)) {
      if (!entry.isDirectory()) continue;
      const child = join(modules, entry.name);
      if (entry.name.startsWith("@")) {
        for (const scoped of entriesIn(root, child, problems)) {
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

  if (packages.length === 0) {
    problems.push(`${root}: found no package under node_modules`);
  }
  return { packages, problems };
}

/**
 * Compare the named, versioned packages returned by `installedPackages` with
 * `bun.lock`. Report traversal problems and version mismatches. An empty result
 * is a problem.
 */
export function lockVersionProblems({ root, lock }) {
  const { entries } = collectLockEntries(parseBunLock(readFileSync(lock, "utf8")), dirname(lock));
  const known = new Map();
  for (const { name, version } of entries) {
    const versions = known.get(name) ?? new Set();
    versions.add(version);
    known.set(name, versions);
  }

  const { packages, problems } = installedPackages({ root });
  for (const { path, name, version } of packages) {
    const versions = [...(known.get(name) ?? [])].sort();
    if (!versions.includes(version)) {
      const found = versions.length ? versions.map((v) => `${name}@${v}`).join(", ") : "none";
      problems.push(`${path}: ${name}@${version} is not in bun.lock (bun.lock has ${found})`);
    }
  }
  return { compared: packages.length, problems };
}

/**
 * `lockVersionProblems` as a refusal: throws an Error with the problems joined
 * by a newline when there are any, and returns the compared count otherwise.
 */
export function requireLockVersions({ root, lock }) {
  const { compared, problems } = lockVersionProblems({ root, lock });
  if (problems.length) throw new Error(problems.join("\n"));
  return compared;
}

/**
 * Problems with a packed bundle: `bundleDependencies` must name exactly the
 * packages in `dependencies`, at least one of them, and the tarball must carry
 * each one's package.json. A package that is named but missing can make the
 * installed CLI fail later, when it loads that module.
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
    const text = String(raw);
    if (text === "") continue;
    let entry = text.replace(/^\.\//, "");
    if (entry === "package") {
      problems.push(`${text} names package/ itself, not a file in it`);
      continue;
    }
    if (entry.endsWith("/")) entry = entry.slice(0, -1);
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
