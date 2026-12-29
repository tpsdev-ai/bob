import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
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
import { readBobYamlText } from "../../src/shell/bob-yaml.js";
import { initAgent } from "../../src/shell/init.js";
import { createTpsMailConsumer } from "../../src/shell/mail-consumer.js";
import { adoptAgent, positionDiff } from "../../src/shell/position-runtime.js";
import { DEFAULT_POSITIONS_ROOT } from "../../src/shell/positions.js";
import { readAgentToolPolicy, resolveRunConfig } from "../../src/shell/run.js";

/** One key at the top, and the role and the tools under it: this file has neither of its own. */
const NOTE_KEY =
  "\u00a0# note:\r\n  agent:\r\n    role: coder\r\n  tools:\r\n    allow: [read]\r\n";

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

  it.each([
    ["CRLF line ends", "agent:\r\n  role: ea\r\n"],
    ["only comments and empty lines", "# a\r\n\r\n  # b\r\n"],
    ["a line that begins with a tab", '  note: "a\r\n\tb"\r\n'],
    ["a byte order mark", "\uFEFFagent:\r\n  role: ea\r\n"],
    ["a key that begins with a no-break space and a #", NOTE_KEY],
  ])("a file without a common indentation is read as it is: %s", (_what, raw) => {
    const path = join(agentDir, "bob.yaml");
    writeFileSync(path, raw);
    expect(readBobYamlText(path)).toBe(raw);
  });

  it("`readAgentToolPolicy` refuses a file that is missing, has no role, no `tools:` or no `allow:`, indented or not", () => {
    const path = join(agentDir, "bob.yaml");
    const said = (text?: string): string => {
      if (text === undefined) rmSync(path, { force: true });
      else writeFileSync(path, text);
      try {
        return `allowed ${readAgentToolPolicy(agentDir).tools.join()}`;
      } catch (err) {
        return (err as Error).message;
      }
    };
    const role = "agent:\n  role: coder\n";
    const tools = "tools:\n  allow: [read]\n";
    const deeper = (text: string) => text.replace(/^(?=.)/gm, "  ");
    expect(said()).toContain("config not found at");
    for (const as of [(text: string) => text, deeper]) {
      expect(said(as(`${role}${tools}`))).toBe("allowed read");
      expect(said(as(tools))).toContain("must declare the agent's role");
      expect(said(as(role))).toContain("has no tools: block");
      expect(said(as(`${role}tools:\n  allowResidentWeb: false\n`))).toContain("no allow: list");
    }
    expect(said(NOTE_KEY)).toContain("must declare the agent's role");
  });

  it("a file whose role and tools are under another key cannot be adopted, and gets no grant", () => {
    writeFileSync(join(agentDir, "bob.yaml"), NOTE_KEY);
    const hostRoot = join(root, "host");
    const at = { name, agentsRoot: join(root, "agents"), hostRoot };
    expect(() =>
      adoptAgent({ ...at, positionsRoot: DEFAULT_POSITIONS_ROOT, positionName: "builder" }),
    ).toThrow("role");
    expect(existsSync(hostRoot)).toBe(false);
  });

  it("no file in src/ has `readFile(` or `readFileSync(` with yaml after it and before the next semicolon", () => {
    const src = join(import.meta.dir, "../../src");
    const found = (readdirSync(src, { recursive: true }) as string[])
      .filter((file) => file.endsWith(".ts") && statSync(join(src, file)).isFile())
      .filter((file) => /readFile(Sync)?\([^;]*yaml/i.test(readFileSync(join(src, file), "utf8")));
    expect(found).toEqual([]);
  });
});
