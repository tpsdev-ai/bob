// The published graph: the versions `overrides` names, an audit answer, and
// what the tarball may carry. Each check is a named function so a rule can be
// tested against a small fixture instead of a full install.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  auditProblem,
  overrideVersionProblems,
  satisfiesOverride,
  tarballProblems,
} from "../scripts/pack-checks.mjs";

function packageAt(root: string, path: string, name: string, version: string) {
  const dir = join(root, ...path.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name, version }, null, 2)}\n`);
}

function withTree(fn: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "bob-pack-check-"));
  mkdirSync(join(root, "node_modules"), { recursive: true });
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a nested package at a wrong version is reported with its path and version", () => {
  withTree((root) => {
    packageAt(root, "node_modules/a", "a", "1.0.0");
    packageAt(root, "node_modules/a/node_modules/cross-spawn", "cross-spawn", "7.0.6");
    const problems = overrideVersionProblems({ root, overrides: { "cross-spawn": "7.1.1" } });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("node_modules/a/node_modules/cross-spawn");
    expect(problems[0]).toContain("cross-spawn@7.0.6");
  });
});

test("the pinned versions pass at every depth", () => {
  withTree((root) => {
    packageAt(root, "node_modules/a", "a", "1.0.0");
    packageAt(root, "node_modules/a/node_modules/cross-spawn", "cross-spawn", "7.1.1");
    packageAt(root, "node_modules/ws", "ws", "8.23.1");
    const problems = overrideVersionProblems({
      root,
      overrides: { "cross-spawn": "7.1.1", ws: "^8.23.0" },
    });
    expect(problems).toEqual([]);
  });
});

test("a caret pin does not accept the next major", () => {
  withTree((root) => {
    packageAt(root, "node_modules/ws", "ws", "9.0.0");
    const problems = overrideVersionProblems({ root, overrides: { ws: "^8.23.0" } });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("ws@9.0.0");
  });
});

test("an unsupported override form is refused by name", () => {
  expect(() => satisfiesOverride("ws", "8.23.1", "~8.23.0")).toThrow(
    'overrides["ws"] = "~8.23.0" is not a supported form',
  );
  expect(() => satisfiesOverride("ws", "8.23.1", ">=8.0.0")).toThrow(
    'overrides["ws"] = ">=8.0.0" is not a supported form',
  );
});

test("an audit answer with a finding fails and counts it", () => {
  const answer = JSON.stringify({
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 1, critical: 0, total: 2 } },
  });
  const problem = auditProblem({ status: 1, stdout: answer, stderr: "" });
  expect(problem).toContain("2 finding");
  expect(problem).toContain("1 high");
});

test("an audit answer that is not JSON fails as could-not-ask", () => {
  const problem = auditProblem({
    status: 1,
    stdout: "",
    stderr: "npm error code ECONNREFUSED\nnpm error network",
  });
  expect(problem).toContain("could not ask npm audit");
  expect(problem).not.toContain("0 finding");
});

test("an audit exit with no answer fails as could-not-ask", () => {
  const problem = auditProblem({ status: 0, stdout: "", stderr: "" });
  expect(problem).toContain("could not ask npm audit");
});

test("an audit answer with no finding passes", () => {
  const answer = JSON.stringify({
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } },
  });
  expect(auditProblem({ status: 0, stdout: answer, stderr: "" })).toBeNull();
});

test("a tarball entry named .npmrc fails", () => {
  const problems = tarballProblems(["package/package.json", "package/.npmrc"]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(".npmrc");
});

test("a tarball entry named .env* fails", () => {
  const problems = tarballProblems(["package/dist/.env.local"]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(".env.local");
});

test("a tarball entry outside package/ fails", () => {
  const problems = tarballProblems(["package/package.json", "secrets/token"]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("secrets/token");
});

test("a tarball with only package/ members passes", () => {
  expect(tarballProblems(["package/", "package/package.json", "package/dist/cli.js"])).toEqual([]);
});
