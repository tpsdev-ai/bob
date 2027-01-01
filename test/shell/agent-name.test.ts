import { expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AGENT_NAME } from "../../src/shell/agent-name.js";

const SRC = resolve(import.meta.dir, "../../src");

it("the .ts files under src/ have `AGENT_NAME =` or `AGENT_NAME: RegExp =` once (bob#638)", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" });
  const defines = files
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) =>
      [
        ...readFileSync(join(SRC, file), "utf8").matchAll(/\bAGENT_NAME\s*(?::\s*RegExp\s*)?=/g),
      ].map(() => file),
    );
  expect(defines).toEqual([join("shell", "agent-name.ts")]);
});

it("the .ts files under src/ have the text `^[a-z0-9-]{1,64}$` once, in shell/agent-name.ts", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" });
  const counts = files
    .filter((file) => file.endsWith(".ts"))
    .map(
      (file) =>
        [
          file,
          readFileSync(join(SRC, file), "utf8").split("^[a-z0-9-]{1,64}$").length - 1,
        ] as const,
    )
    .filter(([, count]) => count > 0);
  expect(counts).toEqual([[join("shell", "agent-name.ts"), 1]]);
});

it("rejects a dot, a slash, `<`, a space or a line break by itself", () => {
  for (const bad of [".", "/", "<", " ", "\n", "\r", "\u2028", "\u2029"]) {
    expect([bad, AGENT_NAME.test(`a${bad}b`)]).toEqual([bad, false]);
  }
});
