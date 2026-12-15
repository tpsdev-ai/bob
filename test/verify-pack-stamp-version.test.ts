// The packed stamp records the version `bun run build` wrote into
// dist/build-info.json. A tarball packed after a version bump without a
// rebuild carries a stamp naming the previous version, and verify-pack
// requires the packed stamp and the packed package.json to agree.
import { expect, test } from "bun:test";
import { stampVersionProblem } from "../scripts/pack-stamp.mjs";

test("equal versions pass", () => {
  expect(stampVersionProblem({ version: "1.2.3" }, { version: "1.2.3" })).toBeNull();
});

test("a different version fails naming both", () => {
  const problem = stampVersionProblem({ version: "0.2.0" }, { version: "0.2.1" });
  expect(problem).toContain("0.2.0");
  expect(problem).toContain("0.2.1");
  expect(problem).toContain("bun run build");
});

test("a stamp with no version field fails", () => {
  const problem = stampVersionProblem({ commit: "abc123" }, { version: "0.2.0" });
  expect(problem).toContain("no version");
  expect(problem).toContain("bun run build");
});
