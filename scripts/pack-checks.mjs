// Checks on a packed bob tarball and on the tree it installs into.
//
// These are pure (or filesystem-only) so the rules can be tested without a
// registry: the installed tree is any directory holding node_modules, the
// audit answer is the command's own output, and the tarball is a tar listing.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const CARET = /^\^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(version) {
  const match = VERSION.exec(String(version));
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ?? "",
  };
}

function compareCore(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/**
 * Whether `version` satisfies a pin in `overrides`. Only the two forms the
 * overrides in this repository use are supported: an exact version and `^`.
 * Any other form is refused, naming the package and the form, because a
 * silently unsupported range would pass a check it never performed.
 */
export function satisfiesOverride(name, version, range) {
  const installed = parseVersion(version);
  if (!installed) {
    throw new Error(`installed ${name} has an unparsable version "${version}"`);
  }
  if (EXACT.test(range)) {
    const wanted = parseVersion(range);
    return compareCore(installed, wanted) === 0 && installed.pre === wanted.pre;
  }
  if (CARET.test(range)) {
    const lower = parseVersion(range.slice(1));
    if (compareCore(installed, lower) < 0) return false;
    if (installed.pre !== "") return compareCore(installed, lower) === 0;
    if (lower.major > 0) return installed.major === lower.major;
    if (lower.minor > 0) return installed.major === 0 && installed.minor === lower.minor;
    return installed.major === 0 && installed.minor === 0 && installed.patch === lower.patch;
  }
  throw new Error(
    `overrides["${name}"] = "${range}" is not a supported form; use an exact version or ^x.y.z`,
  );
}

function readManifest(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

/**
 * Every package named in `overrides` that is installed at any depth under
 * `root/node_modules`, checked against its override. Returns a line per
 * problem naming the package's path in the installed tree.
 */
export function overrideVersionProblems({ root, overrides }) {
  const problems = [];
  const modules = join(root, "node_modules");
  const checkPackage = (dir) => {
    const manifest = readManifest(dir);
    if (manifest) {
      const name = manifest.name;
      if (typeof name === "string" && Object.hasOwn(overrides, name)) {
        const version = manifest.version;
        let problem = null;
        try {
          if (!satisfiesOverride(name, version, overrides[name])) {
            problem = `${relative(root, dir).split(sep).join("/")}: ${name}@${version} does not satisfy overrides ${name} = ${overrides[name]}`;
          }
        } catch (err) {
          problem = `${relative(root, dir).split(sep).join("/")}: ${err.message}`;
        }
        if (problem) problems.push(problem);
      }
    }
    walk(join(dir, "node_modules"));
  };
  const entriesIn = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const walk = (dir) => {
    for (const entry of entriesIn(dir)) {
      if (!entry.isDirectory()) continue;
      const child = join(dir, entry.name);
      if (entry.name.startsWith("@") && !readManifest(child)) {
        for (const scoped of entriesIn(child)) {
          if (scoped.isDirectory()) checkPackage(join(child, scoped.name));
        }
        continue;
      }
      checkPackage(child);
    }
  };
  walk(modules);
  return problems;
}

/** Whether an `npm audit --omit=dev --json` answer reports no finding. */
export function auditProblem({ status, stdout, stderr }) {
  let parsed = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = null;
  }
  const counts = parsed?.metadata?.vulnerabilities;
  const total = typeof counts?.total === "number" ? counts.total : null;
  if (total !== null && total > 0) {
    const parts = ["info", "low", "moderate", "high", "critical"]
      .filter((key) => typeof counts[key] === "number" && counts[key] > 0)
      .map((key) => `${counts[key]} ${key}`);
    return `npm audit reports ${total} finding(s)${parts.length ? ` (${parts.join(", ")})` : ""}`;
  }
  if (total === 0 && status === 0) return null;
  const first = (stderr || stdout || "").trim().split("\n")[0];
  return `could not ask npm audit: ${first || `exit ${status}`}`;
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
