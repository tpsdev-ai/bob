// scripts/junit-no-skips.sh, the skip detector of the macOS launcher job
// (bob#356), against JUnit reports that the real `bun test --reporter=junit`
// writes. The fixture test files live only in this test's temp root, never in
// the repo's test tree, so no normal suite collects them.
import { beforeEach, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { trackedTempRoots } from "./tracked-temp-roots.js";

const SCRIPT = join(import.meta.dir, "..", "scripts", "junit-no-skips.sh");
const SKIPPED = "::error::a launcher proof was skipped; a skipped proof is not a pass\n";
// Spawning bun for a fixture takes well under a second; this leaves room on a
// loaded runner.
const NESTED_TIMEOUT = 30_000;

const createRoot = trackedTempRoots();
let sandbox: string;
beforeEach(() => {
  sandbox = createRoot("bob-junit-no-skips-");
  mkdirSync(join(sandbox, "home"));
});

// Writes a fixture test file into the sandbox, runs the real bun test on it
// with the JUnit reporter, and returns the report's path.
function report(name: string, body: string): string {
  const file = join(sandbox, `${name}.test.ts`);
  writeFileSync(file, `import { describe, it } from "bun:test";\n${body}\n`);
  const out = join(sandbox, `${name}.xml`);
  const run = spawnSync(
    process.execPath,
    ["test", file, "--reporter=junit", `--reporter-outfile=${out}`],
    {
      cwd: sandbox,
      env: { ...process.env, HOME: join(sandbox, "home"), TMPDIR: sandbox },
      encoding: "utf8",
      timeout: NESTED_TIMEOUT,
      killSignal: "SIGKILL",
    },
  );
  expect(run.status, run.stderr).toBe(0);
  return out;
}

function check(path: string) {
  return spawnSync(SCRIPT, [path], { encoding: "utf8", timeout: NESTED_TIMEOUT });
}

it(
  "refuses a real report with a skipped test, printing the error and the skipped testcase",
  () => {
    const path = report("skip", 'it("passes", () => {});\nit.skip("is skipped", () => {});');
    expect(readFileSync(path, "utf8")).toContain("<skipped />");
    const result = check(path);
    expect(result.status).toBe(1);
    expect(result.stdout.startsWith(SKIPPED)).toBe(true);
    expect(result.stdout.slice(SKIPPED.length)).toMatch(
      /^ *<testcase name="is skipped"[^\n]*\n *<skipped \/>\n$/,
    );
  },
  NESTED_TIMEOUT,
);

it(
  "accepts a real report whose tests all ran",
  () => {
    const path = report("pass", 'it("passes", () => {});');
    expect(readFileSync(path, "utf8")).toContain("<testcase ");
    const result = check(path);
    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toBe("");
  },
  NESTED_TIMEOUT,
);

it(
  "refuses a report with zero testcases (a real report with its testcase removed)",
  () => {
    const real = readFileSync(report("pass", 'it("passes", () => {});'), "utf8");
    const path = join(sandbox, "empty.xml");
    writeFileSync(path, real.replace(/^ *<testcase [^\n]*\/>\n/m, ""));
    const empty = readFileSync(path, "utf8");
    expect(empty).toContain("<testsuite ");
    expect(empty).not.toContain("<testcase");
    const result = check(path);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(
      `::error::JUNIT_NO_TESTCASES: the JUnit report at ${path} holds no testcase; an empty report is not a pass\n`,
    );
  },
  NESTED_TIMEOUT,
);

it(
  "refuses a missing report, which is what bun leaves for a run that collected no test",
  () => {
    const path = report("none", 'describe("no tests", () => {});');
    expect(existsSync(path)).toBe(false);
    const result = check(path);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(
      `::error::JUNIT_REPORT_MISSING: no JUnit report at ${path}; a run that wrote no report is not a pass\n`,
    );
  },
  NESTED_TIMEOUT,
);

it.each([
  ["no report", [] as string[]],
  ["two reports", ["a.xml", "b.xml"]],
])("refuses a call with %s as a usage error, exit 2", (_name, args) => {
  const result = spawnSync(SCRIPT, args, { encoding: "utf8", timeout: NESTED_TIMEOUT });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("usage: junit-no-skips.sh <report.xml>\n");
});
