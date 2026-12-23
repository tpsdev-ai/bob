#!/usr/bin/env bun
/**
 * check-audit.mjs — run `bun audit` with the dated exceptions listed in
 * .github/audit-exceptions.json.
 *
 * Each entry names one advisory (GHSA id) for one package, a reason, and an
 * `expires` date (YYYY-MM-DD, UTC). Through its `expires` day an entry is
 * passed to `bun audit` as `--ignore=<advisory>`. The check fails when an
 * entry's `expires` day has passed, when `bun audit` does not report an
 * entry's advisory for its package (an unused entry), when `bun audit` reports
 * an advisory that no entry lists for that package, and when `bun audit`
 * exits non-zero.
 *
 * Exit codes:
 *   0 — the check passed
 *   1 — one of the failures above
 *   2 — the exception list or bun audit's output could not be read, or bun audit did not run
 */

import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const LIST_REL = join(".github", "audit-exceptions.json");
const GHSA_ID = "GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}";
const GHSA = new RegExp(`^${GHSA_ID}$`);
const ADVISORY_URL = new RegExp(`^https://github\\.com/advisories/(${GHSA_ID})$`);
const ENTRY_KEYS = ["advisory", "expires", "package", "reason"];

function namedError(name, message) {
  return Object.assign(new Error(message), { name });
}

function isUtcDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "";
}

/** The exception list: a JSON array of { advisory, package, reason, expires }. */
export function parseExceptions(text) {
  let list;
  try {
    list = JSON.parse(text);
  } catch (error) {
    throw namedError("InvalidExceptionList", `${LIST_REL} is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(list)) {
    throw namedError("InvalidExceptionList", `${LIST_REL} must be a JSON array`);
  }
  const seen = new Set();
  return list.map((entry, index) => {
    const where = `${LIST_REL} entry ${index + 1}`;
    const keys = entry && typeof entry === "object" ? Object.keys(entry).sort() : [];
    if (Array.isArray(entry) || keys.join() !== ENTRY_KEYS.join()) {
      throw namedError("InvalidExceptionList", `${where} must have exactly the keys ${ENTRY_KEYS}`);
    }
    const { advisory, package: pkg, reason, expires } = entry;
    if (typeof advisory !== "string" || !GHSA.test(advisory)) {
      throw namedError("InvalidExceptionList", `${where}: advisory must be a GHSA id`);
    }
    if (!nonEmpty(pkg) || !nonEmpty(reason)) {
      throw namedError("InvalidExceptionList", `${where}: package and reason must be non-empty`);
    }
    if (!isUtcDate(expires)) {
      throw namedError("InvalidExceptionList", `${where}: expires must be a YYYY-MM-DD date`);
    }
    const key = `${advisory} ${pkg}`;
    if (seen.has(key)) {
      throw namedError("InvalidExceptionList", `${where} repeats ${advisory} for ${pkg}`);
    }
    seen.add(key);
    return { advisory, package: pkg, reason, expires };
  });
}

/** `bun audit --json`: an object mapping each package name to its advisories. */
export function parseAuditJson(text) {
  let report;
  try {
    report = JSON.parse(text);
  } catch (error) {
    throw namedError("UnreadableAuditOutput", `bun audit --json printed no JSON: ${error.message}`);
  }
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw namedError("UnreadableAuditOutput", "bun audit --json did not print a JSON object");
  }
  const advisories = [];
  for (const [pkg, items] of Object.entries(report)) {
    if (!Array.isArray(items)) {
      throw namedError("UnreadableAuditOutput", `bun audit --json: ${pkg} has no advisory list`);
    }
    for (const item of items) {
      const match = ADVISORY_URL.exec(item?.url);
      if (!match) {
        throw namedError(
          "UnreadableAuditOutput",
          `bun audit --json: an advisory for ${pkg} has no GitHub advisory URL`,
        );
      }
      advisories.push({
        package: pkg,
        advisory: match[1],
        severity: String(item.severity),
        title: String(item.title),
      });
    }
  }
  return advisories;
}

/** The problems with `exceptions` against the advisories bun audit reported on `today`. */
export function evaluate({ exceptions, advisories, today }) {
  const problems = [];
  const same = (a, b) => a.advisory === b.advisory && a.package === b.package;
  for (const entry of exceptions) {
    const name = `${entry.advisory} (${entry.package})`;
    if (entry.expires < today) {
      problems.push(`${name}: the exception expired after ${entry.expires}`);
    }
    if (!advisories.some((advisory) => same(advisory, entry))) {
      problems.push(`${name}: listed in ${LIST_REL}, but bun audit does not report it`);
    }
  }
  for (const advisory of advisories) {
    if (!exceptions.some((entry) => same(advisory, entry))) {
      problems.push(
        `${advisory.package}: ${advisory.advisory} (${advisory.severity}) ${advisory.title} is not listed in ${LIST_REL}`,
      );
    }
  }
  return problems;
}

function runBunAudit(args, cwd) {
  if (!process.versions.bun) {
    throw namedError(
      "BunRequired",
      "run this script with bun: bun --no-install scripts/check-audit.mjs",
    );
  }
  return spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** Run `bun audit --json` with the unexpired exceptions ignored, and evaluate the result. */
export function checkAudit(options = {}) {
  const {
    root = join(dirname(fileURLToPath(import.meta.url)), ".."),
    now = Date.now(),
    runAudit = runBunAudit,
  } = options;
  const exceptions = parseExceptions(readFileSync(join(root, LIST_REL), "utf8"));
  const today = new Date(now).toISOString().slice(0, 10);
  const ignore = [...new Set(exceptions.filter((e) => e.expires >= today).map((e) => e.advisory))];
  const result = runAudit(["audit", "--json", ...ignore.map((id) => `--ignore=${id}`)], root);
  if (result.error || typeof result.status !== "number") {
    throw namedError(
      "AuditDidNotRun",
      `bun audit did not run: ${result.error?.message ?? `signal ${result.signal}`}`,
    );
  }
  let advisories;
  try {
    advisories = parseAuditJson(result.stdout);
  } catch (error) {
    error.message += ` (exit ${result.status}; stderr: ${String(result.stderr).trim().slice(-2000)})`;
    throw error;
  }
  const problems = evaluate({ exceptions, advisories, today });
  if (result.status !== 0) problems.push(`bun audit exited ${result.status}`);
  return { ok: problems.length === 0, today, ignore, exceptions, advisories, problems };
}

/** The CLI: prints the result and returns the exit code; `options` go to checkAudit. */
export function main(options = {}) {
  let result;
  try {
    result = checkAudit(options);
  } catch (error) {
    console.error(
      `dependency audit could not run: ${error instanceof Error ? `${error.name}: ${error.message}` : error}`,
    );
    return 2;
  }
  for (const advisory of result.advisories) {
    console.log(
      `${advisory.package}: ${advisory.advisory} (${advisory.severity}) ${advisory.title}`,
    );
  }
  for (const entry of result.exceptions) {
    console.log(
      `exception ${entry.advisory} (${entry.package}), expires ${entry.expires}: ${entry.reason}`,
    );
  }
  if (!result.ok) {
    for (const problem of result.problems) console.error(problem);
    return 1;
  }
  console.log(
    `bun audit passed on ${result.today} (UTC) with ${result.ignore.length} dated exception(s) from ${LIST_REL}.`,
  );
  return 0;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exit(main());
}
