// bob#491 item 2: package.json declares the platforms bob supports.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

test("package.json declares the supported platforms", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { os?: unknown };
  expect(pkg.os).toEqual(["darwin", "linux"]);
});
