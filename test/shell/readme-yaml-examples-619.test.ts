import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  readAgentRole,
  readBlock,
  readCapabilities,
  readCron,
  readPrivateAnswers,
  readProviderLimits,
  readResident,
  readRunLimits,
  readSessionBudget,
  readTools,
  readWorkRoot,
} from "../../src/shell/bob-yaml.js";
import { readVoiceProvider } from "../../src/shell/capability-loader.js";

// tpsdev-ai/bob#619: every ```yaml example in README.md is read by the same
// readers an agent's bob.yaml goes through, and no value holds " #".
const README = join(import.meta.dir, "..", "..", "README.md");

type Reader = (yamlText: string, block: string) => unknown;

const READERS: Record<string, Reader> = {
  agent: (yamlText) => readAgentRole(yamlText),
  capabilities: (yamlText) => readCapabilities(yamlText),
  cron: (yamlText) => readCron(yamlText),
  private_answers: (yamlText) => readPrivateAnswers(yamlText),
  provider: (yamlText) => readProviderLimits(yamlText),
  resident: (yamlText) => readResident(yamlText),
  run: (yamlText) => readRunLimits(yamlText),
  session: (yamlText) => readSessionBudget(yamlText),
  tools: (yamlText) => readTools(yamlText),
  voice: (yamlText) => readVoiceProvider(yamlText),
  work_root: (yamlText) => readWorkRoot(yamlText),
};

function yamlExamples(text: string): string[] {
  const out: string[] = [];
  const fence = /```yaml[ \t]*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null = fence.exec(text);
  while (match !== null) {
    out.push(match[1]);
    match = fence.exec(text);
  }
  return out;
}

function topLevelBlocks(text: string): string[] {
  const keys: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_-]+)[ \t]*:/);
    if (match !== null && !keys.includes(match[1])) keys.push(match[1]);
  }
  return keys;
}

// The text ` #` in a value a reader returned from the README examples: a
// comment the reader left in place.
function commentValues(value: unknown, path: string): string[] {
  if (typeof value === "string") return value.includes(" #") ? [path] : [];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => commentValues(item, `${path}[${index}]`));
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => commentValues(item, `${path}.${key}`));
  }
  return [];
}

function readBlockValue(example: string, block: string): unknown {
  const reader = READERS[block];
  return reader === undefined ? readBlock(example, block) : reader(example, block);
}

describe("README YAML examples read like an agent's bob.yaml (#619)", () => {
  const examples = yamlExamples(readFileSync(README, "utf8"));

  it("finds the examples and their blocks", () => {
    expect(examples.length).toBeGreaterThan(0);
    expect(examples.flatMap(topLevelBlocks).length).toBeGreaterThan(0);
  });

  for (const [index, example] of examples.entries()) {
    it(`reads example ${index + 1}`, () => {
      const blocks = topLevelBlocks(example);
      expect(blocks.length).toBeGreaterThan(0);
      const hasPlaceholder = /<[^>]+>/.test(example);
      for (const block of blocks) {
        let value: unknown;
        try {
          value = readBlockValue(example, block);
        } catch (error) {
          // A placeholder such as `<tokens>` cannot pass validation; give it a
          // value of the right shape and read the same lines again.
          if (!hasPlaceholder) throw error;
          value = readBlockValue(example.replace(/<[^>]+>/g, "262144"), block);
        }
        expect(commentValues(value, block)).toEqual([]);
      }
    });
  }
});
