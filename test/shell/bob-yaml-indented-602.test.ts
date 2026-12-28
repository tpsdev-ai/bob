import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initAgent } from "../../src/shell/init.js";
import { createTpsMailConsumer } from "../../src/shell/mail-consumer.js";
import { adoptAgent, positionDiff } from "../../src/shell/position-runtime.js";
import { DEFAULT_POSITIONS_ROOT } from "../../src/shell/positions.js";
import { readAgentToolPolicy, resolveRunConfig } from "../../src/shell/run.js";

describe("a bob.yaml that is indented as a whole (bob#602)", () => {
  const name = "agent-a";
  let root: string;
  let agentDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bob-602-"));
    agentDir = join(root, "agents", name);
    initAgent({
      name,
      role: "ea",
      provider: "ollama",
      model: "m",
      contextWindow: 262_144,
      baseUrl: "http://127.0.0.1:11434/v1",
      agentsRoot: join(root, "agents"),
      flairKeysDir: join(root, ".flair", "keys"),
      skipFlair: true,
    });
    const flair = [
      "flair:",
      "  url: http://127.0.0.1:19926",
      "  agentId: flair-id-a",
      "  keyFile: k",
    ];
    const path = join(agentDir, "bob.yaml");
    writeFileSync(path, `${readFileSync(path, "utf8")}\n${flair.join("\n")}\n`);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const readers: Array<[string, () => unknown]> = [
    ["the config of a run", () => resolveRunConfig({ name, agentsRoot: join(root, "agents") })],
    ["`readAgentToolPolicy`", () => readAgentToolPolicy(agentDir)],
    [
      "the identity of the mail consumer",
      () => {
        const inbox = join(root, "inbox");
        mkdirSync(inbox, { recursive: true });
        const config = { inbox, senders: ["agent-b"] };
        const consumer = createTpsMailConsumer({ name, agentDir, config, home: root });
        const { identity } = consumer as unknown as { identity: string };
        expect(identity).toBe("flair-id-a");
        return identity;
      },
    ],
  ];
  const indent = (dir: string): void => {
    const path = join(dir, "bob.yaml");
    writeFileSync(path, readFileSync(path, "utf8").replace(/^(?=.)/gm, "  "));
  };
  for (const [what, read] of readers)
    it(`gives ${what} like the same file without that indentation`, () => {
      const wanted = read();
      indent(agentDir);
      expect(read()).toEqual(wanted);
    });

  it("can be adopted by a position and compared with it", () => {
    const agentsRoot = join(root, "agents");
    const init = initAgent({
      name: "coder-a",
      role: "coder",
      provider: "ollama",
      model: "m",
      contextWindow: 262_144,
      baseUrl: "http://127.0.0.1:11434/v1",
      agentsRoot,
      capabilities: [],
      toolAllow: ["read", "bash", "write", "edit", "grep", "find"],
      skipFlair: true,
    });
    const at = {
      name: "coder-a",
      agentsRoot,
      hostRoot: join(root, "host"),
      positionsRoot: DEFAULT_POSITIONS_ROOT,
    };
    indent(init.agentDir);
    expect(adoptAgent({ ...at, positionName: "builder" }).after.role).toBe("coder");
    expect(positionDiff(at).empty).toBe(true);
  });

  it("no call of readFileSync or readFile in src/ has yaml in its own text", () => {
    const src = join(import.meta.dir, "../../src");
    const found = (readdirSync(src, { recursive: true }) as string[])
      .filter((file) => file.endsWith(".ts") && statSync(join(src, file)).isFile())
      .filter((file) => /readFile(Sync)?\([^;]*yaml/i.test(readFileSync(join(src, file), "utf8")));
    expect(found).toEqual([]);
  });
});
