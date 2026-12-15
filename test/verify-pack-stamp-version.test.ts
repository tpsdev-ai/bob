// If `dist` still contains the previous build, the stamp and `bob --version`
// can agree on the previous version after a manifest bump.
import { expect, test } from "bun:test";
import { stampVersionProblem } from "../scripts/pack-stamp.mjs";

test("equal nonempty version strings pass", () => {
  expect(stampVersionProblem({ version: "1.2.3" }, { version: "1.2.3" })).toBeNull();
});

test("a mismatch names each packed version and the remedy", () => {
  expect(stampVersionProblem({ version: "0.2.0" }, { version: "0.2.1" })).toBe(
    "the packed build stamp says 0.2.0, but the packed package.json says 0.2.1; rebuild (`bun run build`) before packing",
  );
});

test("an array containing the stamp version fails with the manifest type and remedy", () => {
  expect(stampVersionProblem({ version: "9.8.7" }, { version: ["9.8.7"] })).toBe(
    "the packed package.json has a non-string version (array); rebuild (`bun run build`) before packing",
  );
});

test.each([
  ["missing", {}, "0.2.1"],
  ["empty", { version: "" }, "0.2.1"],
  ["empty with an empty manifest version", { version: "" }, ""],
  ["non-string", { version: 42 }, "0.2.1"],
] as const)("stamp version %s fails with the manifest version and remedy", (_, stamp, version) => {
  expect(stampVersionProblem(stamp, { version })).toBe(
    `the packed build stamp has a missing or invalid version; the packed package.json says "${version}"; rebuild (\`bun run build\`) before packing`,
  );
});
