import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

// The README tells a subscription user which model to put in bob.yaml. pi drops old
// models from its built-in catalog, and an agent moved to a dropped one does not start.
const README = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");

describe("the README's subscription models", () => {
  const table =
    README.split("| provider | a model pi lists |\n| --- | --- |\n")[1]?.split("\n\n")[0] ?? "";
  const rows = [...table.matchAll(/^\| `([^`]+)` \| `([^`]+)` \|$/gm)].map(
    ([, provider, model]) => [provider, model],
  );

  it("are all in pi's built-in catalog", () => {
    expect(rows.length).toBe(table.split("\n").length);
    for (const [provider, model] of rows)
      expect(getBuiltinModels(provider as never).map((m: { id: string }) => m.id)).toContain(model);
  });

  it("include the one of the bob.yaml example below the table", () => {
    const [, provider, model] =
      README.split(table)[1]?.match(/^provider:\n {2}name: (\S+)\n {2}model: (\S+)$/m) ?? [];
    expect(rows).toContainEqual([provider, model]);
  });
});
