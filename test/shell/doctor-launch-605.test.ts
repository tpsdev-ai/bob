import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../../src/shell/doctor.js";
import { initAgent } from "../../src/shell/init.js";
import { adoptAgent } from "../../src/shell/position-runtime.js";
import { DEFAULT_POSITIONS_ROOT } from "../../src/shell/positions.js";
import { resolveRunConfig } from "../../src/shell/run.js";

describe("doctor: the check `launch config` (bob#605)", () => {
  const name = "coder-a";
  let home: string;
  let roots: { agentsRoot: string; hostRoot: string; positionsRoot: string };
  let yaml: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bob-605-"));
    roots = {
      agentsRoot: join(home, "agents"),
      hostRoot: join(home, "host"),
      positionsRoot: join(home, "positions"),
    };
    cpSync(DEFAULT_POSITIONS_ROOT, roots.positionsRoot, { recursive: true });
    const { agentDir } = initAgent({
      name,
      role: "coder",
      provider: "ollama",
      model: "m",
      contextWindow: 262_144,
      baseUrl: "http://127.0.0.1:11434/v1",
      agentsRoot: roots.agentsRoot,
      capabilities: [],
      toolAllow: ["read", "bash", "write", "edit", "grep", "find"],
      skipFlair: true,
    });
    yaml = join(agentDir, "bob.yaml");
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const check = () =>
    runDoctor({ name, homeDir: home, ...roots }).checks.find((c) => c.name === "launch config");
  /** The words with which a launch refuses the agent. */
  const refusal = (): string => {
    try {
      resolveRunConfig({ name, ...roots });
    } catch (err) {
      return (err as Error).message;
    }
    return "none";
  };
  const adopt = () => adoptAgent({ name, positionName: "builder", ...roots });

  it("is ok for an agent and for the same agent in a position", () => {
    expect(check()?.status).toBe("ok");
    adopt();
    expect(check()?.status).toBe("ok");
  });

  const cases: Array<[string, RegExp, () => void]> = [
    [
      "a position whose soul.md changed after the adoption",
      /does not match the host-ratified hash/,
      () => {
        adopt();
        appendFileSync(join(roots.positionsRoot, "builder", "soul.md"), "one more line\n");
      },
    ],
    [
      "a tool outside the position",
      /web_fetch/,
      () => {
        adopt();
        writeFileSync(
          yaml,
          readFileSync(yaml, "utf8").replace("    - read\n", "    - read\n    - web_fetch\n"),
        );
      },
    ],
    [
      "a flair: block with a nested mapping",
      /nested mappings are not supported/,
      () =>
        writeFileSync(
          yaml,
          `${readFileSync(yaml, "utf8").replace(/^capabilities:.*$/m, "capabilities: [flair]")}\nflair:\n  url:\n    host: a\n`,
        ),
    ],
  ];
  for (const [what, words, change] of cases)
    it(`fails with the message of the launch for ${what}`, () => {
      change();
      const found = check();
      expect(found?.status).toBe("fail");
      expect(found?.detail).toMatch(words);
      expect(found?.detail).toBe(refusal());
    });
});
