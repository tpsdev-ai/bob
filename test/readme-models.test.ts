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
  // Every row, so a row in another form fails by name.
  const rows = table
    .split("\n")
    .map((row) => row.match(/^\| `([^`]+)` \| `([^`]+)` \|$/)?.slice(1) ?? row);

  it("are all in pi's built-in catalog", () => {
    expect(rows.filter((row) => typeof row === "string")).toEqual([]);
    for (const [provider, model] of rows)
      expect(getBuiltinModels(provider as never).map((m: { id: string }) => m.id)).toContain(model);
  });

  it("include the one of the bob.yaml example below the table", () => {
    // Only the block right below the table: a later one shows another provider.
    const example = README.split(`${table}\n\n`)[1]?.match(/^```yaml\n([\s\S]*?)```/)?.[1] ?? "";
    const value = (key: string) => example.match(new RegExp(`^ {2}${key}: (\\S+)`, "m"))?.[1];
    expect(rows).toContainEqual([value("name"), value("model")]);
  });
});
