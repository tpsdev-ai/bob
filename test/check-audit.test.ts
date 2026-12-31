// The Dependency Audit step: scripts/check-audit.mjs runs `bun audit --json`
// with the unexpired entries of .github/audit-exceptions.json passed as
// --ignore, and fails on an expired entry, an unused entry, an advisory no
// entry lists, and a non-zero bun audit exit. bun audit is replaced by a stub
// that records its arguments and prints a report in bun audit's JSON shape.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { checkAudit, main, parseAuditJson, parseExceptions } from "../scripts/check-audit.mjs";

const REPO = join(import.meta.dir, "..");

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Advisories as bun 1.4.4's `bun audit --json` prints them.
const CROSS_SPAWN = {
  id: 1250823,
  url: "https://github.com/advisories/GHSA-ghv9-86vm-4v8m",
  title: "cross-spawn: Command injection on Windows when spawning batch files",
  severity: "critical",
  vulnerable_versions: ">=7.0.0 <7.1.0",
  cwe: ["CWE-78"],
  cvss: { score: 0, vectorString: null },
};
const WS = {
  id: 1251030,
  url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
  title: "ws: Memory exhaustion DoS via unbounded automatic pong responses",
  severity: "high",
  vulnerable_versions: ">=8.0.0 <8.23.0",
  cwe: ["CWE-400", "CWE-770"],
  cvss: { score: 7.5, vectorString: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H" },
};

// bun audit's reports for the checked-in entries (2026-12-30 and 2026-12-31).
const MINIMATCH = {
  id: 1255162,
  url: "https://github.com/advisories/GHSA-p9q2-3w37-w9wr",
  title:
    "minimatch: Superlinear Compile-Time CPU DoS in mergeRows via Repeated #mergeKeys Recomputation",
  severity: "moderate",
  vulnerable_versions: ">=11.0.0 <11.0.25",
  cwe: ["CWE-407"],
  cvss: {
    score: 5.9,
    vectorString: "CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:N/A:H",
  },
};

const MINIMATCH_CACHE = {
  id: 1255223,
  url: "https://github.com/advisories/GHSA-69rp-mmxg-f33g",
  title:
    "minimatch: DFA cache eviction bypass causes excessive memory retention in minimatch with fixed patterns",
  severity: "moderate",
  vulnerable_versions: ">=11.0.0 <=11.0.22",
  cwe: ["CWE-770"],
  cvss: {
    score: 5.9,
    vectorString: "CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:N/A:H",
  },
};

const GLOB_MATCH_CACHE = {
  id: 1255222,
  url: "https://github.com/advisories/GHSA-69rp-mmxg-f33g",
  title:
    "minimatch: DFA cache eviction bypass causes excessive memory retention in minimatch with fixed patterns",
  severity: "moderate",
  vulnerable_versions: ">=1.0.1 <=1.1.10",
  cwe: ["CWE-770"],
  cvss: {
    score: 5.9,
    vectorString: "CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:N/A:H",
  },
};

const ENTRY = {
  advisory: "GHSA-ghv9-86vm-4v8m",
  package: "cross-spawn",
  reason: "a reason",
  expires: "2026-12-06",
};
const LIST = ".github/audit-exceptions.json";

function fixture(entries: unknown): string {
  const root = mkdtempSync(join(tmpdir(), "bob-check-audit-"));
  roots.push(root);
  mkdirSync(join(root, ".github"));
  writeFileSync(join(root, ".github", "audit-exceptions.json"), JSON.stringify(entries));
  return root;
}

function stubAudit(report: object, status: number) {
  const calls: string[][] = [];
  const runAudit = (args: string[]) => {
    calls.push(args);
    return { status, signal: null, stdout: `${JSON.stringify(report)}\n`, stderr: "" };
  };
  return { calls, runAudit };
}

const noon = (day: string) => Date.parse(`${day}T12:00:00Z`);

test("a listed advisory passes through its expires day, passed to bun audit as --ignore", () => {
  for (const day of ["2026-12-05", "2026-12-06"]) {
    const audit = stubAudit({ "cross-spawn": [CROSS_SPAWN] }, 0);
    const result = checkAudit({ root: fixture([ENTRY]), now: noon(day), runAudit: audit.runAudit });
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(audit.calls).toEqual([["audit", "--json", "--ignore=GHSA-ghv9-86vm-4v8m"]]);
  }
});

test("an expired entry fails and is not passed to bun audit", () => {
  const audit = stubAudit({ "cross-spawn": [CROSS_SPAWN] }, 1);
  const result = checkAudit({
    root: fixture([ENTRY]),
    now: noon("2026-12-07"),
    runAudit: audit.runAudit,
  });
  expect(result.ok).toBe(false);
  expect(result.problems).toEqual([
    "GHSA-ghv9-86vm-4v8m (cross-spawn): the exception expired after 2026-12-06",
    "bun audit exited 1",
  ]);
  expect(audit.calls).toEqual([["audit", "--json"]]);
});

test("an unused entry fails", () => {
  const audit = stubAudit({}, 0);
  const result = checkAudit({
    root: fixture([ENTRY]),
    now: noon("2026-12-05"),
    runAudit: audit.runAudit,
  });
  expect(result.ok).toBe(false);
  expect(result.problems).toEqual([
    `GHSA-ghv9-86vm-4v8m (cross-spawn): listed in ${LIST}, but bun audit does not report it`,
  ]);
});

test("an unlisted advisory fails, also when its id is listed for another package", () => {
  const audit = stubAudit({ "cross-spawn": [CROSS_SPAWN], ws: [WS], other: [CROSS_SPAWN] }, 1);
  const result = checkAudit({
    root: fixture([ENTRY]),
    now: noon("2026-12-05"),
    runAudit: audit.runAudit,
  });
  expect(result.ok).toBe(false);
  expect(result.problems).toEqual([
    `ws: GHSA-37g9-w4hg-h9qr (high) ${WS.title} is not listed in ${LIST}`,
    `other: GHSA-ghv9-86vm-4v8m (critical) ${CROSS_SPAWN.title} is not listed in ${LIST}`,
    "bun audit exited 1",
  ]);
});

test("a non-zero bun audit exit fails when every reported advisory is listed", () => {
  const audit = stubAudit({ "cross-spawn": [CROSS_SPAWN] }, 1);
  const result = checkAudit({
    root: fixture([ENTRY]),
    now: noon("2026-12-05"),
    runAudit: audit.runAudit,
  });
  expect(result.ok).toBe(false);
  expect(result.problems).toEqual(["bun audit exited 1"]);
});

test("bun audit output that is not its JSON report, or a run that did not finish, is refused", () => {
  const root = fixture([ENTRY]);
  const now = noon("2026-12-05");
  for (const stdout of ["", "[]", '{"cross-spawn":{}}', '{"cross-spawn":[{"id":1}]}']) {
    const runAudit = () => ({ status: 1, signal: null, stdout, stderr: "" });
    expect(() => checkAudit({ root, now, runAudit })).toThrow(/bun audit --json/);
  }
  const killed = () => ({ status: null, signal: "SIGTERM", stdout: "", stderr: "" });
  expect(() => checkAudit({ root, now, runAudit: killed })).toThrow("bun audit did not run");
});

test("a malformed exception list is refused", () => {
  const malformed: unknown[] = [
    {},
    [{ ...ENTRY, reason: "" }],
    [{ ...ENTRY, advisory: "CVE-2026-0001" }],
    [{ ...ENTRY, expires: "2026-02-30" }],
    [{ ...ENTRY, extra: true }],
    [ENTRY, ENTRY],
  ];
  for (const list of malformed) {
    expect(() => parseExceptions(JSON.stringify(list))).toThrow(LIST);
  }
});

test("the checked-in exception list parses", () => {
  expect(() => parseExceptions(readFileSync(join(REPO, LIST), "utf8"))).not.toThrow();
});

test("the checked-in exception list has no cross-spawn entry", () => {
  const entries = parseExceptions(readFileSync(join(REPO, LIST), "utf8"));
  expect(entries.filter((entry) => entry.package === "cross-spawn")).toEqual([]);
});

test("the checked-in minimatch exceptions are ignored through 2027-01-02 and fail from 2027-01-03 (UTC)", () => {
  const report = {
    minimatch: [MINIMATCH, MINIMATCH_CACHE],
    "@isaacs/nonrecursive-glob-match": [GLOB_MATCH_CACHE],
  };
  const lastDay = stubAudit(report, 0);
  const pass = checkAudit({
    root: REPO,
    now: Date.parse("2027-01-02T23:59:59Z"),
    runAudit: lastDay.runAudit,
  });
  expect(lastDay.calls).toEqual([
    ["audit", "--json", "--ignore=GHSA-p9q2-3w37-w9wr", "--ignore=GHSA-69rp-mmxg-f33g"],
  ]);
  expect(pass.problems).toEqual([]);
  expect(pass.ok).toBe(true);

  const dayAfter = stubAudit(report, 1);
  const fail = checkAudit({
    root: REPO,
    now: Date.parse("2027-01-03T00:00:00Z"),
    runAudit: dayAfter.runAudit,
  });
  expect(dayAfter.calls).toEqual([["audit", "--json"]]);
  expect(fail.problems).toEqual([
    "GHSA-p9q2-3w37-w9wr (minimatch): the exception expired after 2027-01-02",
    "GHSA-69rp-mmxg-f33g (minimatch): the exception expired after 2027-01-02",
    "GHSA-69rp-mmxg-f33g (@isaacs/nonrecursive-glob-match): the exception expired after 2027-01-02",
    "bun audit exited 1",
  ]);
  expect(fail.ok).toBe(false);
});

test("main returns 0 for a pass, 1 for a policy or audit failure, 2 when the check cannot run", () => {
  const now = noon("2026-12-05");
  const run = (root: string, report: object, status: number) =>
    main({ root, now, runAudit: stubAudit(report, status).runAudit });
  expect(run(fixture([ENTRY]), { "cross-spawn": [CROSS_SPAWN] }, 0)).toBe(0);
  expect(run(fixture([ENTRY]), {}, 0)).toBe(1);
  expect(run(fixture([ENTRY]), { "cross-spawn": [CROSS_SPAWN] }, 1)).toBe(1);

  const unreadableList = fixture([]);
  writeFileSync(join(unreadableList, LIST), "{not json");
  expect(run(unreadableList, {}, 0)).toBe(2);
  const garbled = () => ({ status: 1, signal: null, stdout: "not json", stderr: "" });
  expect(main({ root: fixture([ENTRY]), now, runAudit: garbled })).toBe(2);
  const killed = () => ({ status: null, signal: "SIGTERM", stdout: "", stderr: "" });
  expect(main({ root: fixture([ENTRY]), now, runAudit: killed })).toBe(2);
});

// The script as ci.yml runs it, in a checkout that holds only the script and
// the list: the entry guard runs main and exits with its code.
function bareCheckout(list: string | undefined): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bob-check-audit-cli-")));
  roots.push(root);
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(REPO, "scripts", "check-audit.mjs"), join(root, "scripts", "check-audit.mjs"));
  if (list !== undefined) {
    mkdirSync(join(root, ".github"));
    writeFileSync(join(root, LIST), list);
  }
  return root;
}

test("the script exits 2 under bun for a missing or invalid list, and under node", () => {
  const spawnIn = (root: string, command: string, args: string[]) =>
    spawnSync(command, [...args, "scripts/check-audit.mjs"], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
  for (const list of [undefined, "{not json"]) {
    const out = spawnIn(bareCheckout(list), process.execPath, ["--no-install"]);
    expect(out.stderr).toContain("dependency audit could not run");
    expect(out.status).toBe(2);
  }
  const underNode = spawnIn(bareCheckout(JSON.stringify([ENTRY])), "node", []);
  expect(underNode.stderr).toContain("BunRequired");
  expect(underNode.status).toBe(2);
}, 90_000);

test("parseAuditJson reads the package, GHSA id, severity and title", () => {
  expect(parseAuditJson(JSON.stringify({ "cross-spawn": [CROSS_SPAWN] }))).toEqual([
    {
      package: "cross-spawn",
      advisory: "GHSA-ghv9-86vm-4v8m",
      severity: "critical",
      title: CROSS_SPAWN.title,
    },
  ]);
});

test("ci.yml's Dependency Audit runs bun audit through check-audit.mjs", () => {
  const ci = parseYaml(readFileSync(join(REPO, ".github", "workflows", "ci.yml"), "utf8")) as {
    jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
  };
  const step = ci.jobs.audit.steps.find((s) => s.name === "Check for known vulnerabilities");
  expect(step?.run).toBe("bun --no-install scripts/check-audit.mjs");
});
