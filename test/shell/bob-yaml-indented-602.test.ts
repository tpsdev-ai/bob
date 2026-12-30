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
import { parseDocument } from "yaml";
import {
  readBlock,
  readBobYamlText,
  readCapabilities,
  readResident,
  readSessionBudget,
  readToolLoopLimit,
} from "../../src/shell/bob-yaml.js";
import { resolveCapabilities } from "../../src/shell/capability-loader.js";
import { initAgent } from "../../src/shell/init.js";
import { createTpsMailConsumer } from "../../src/shell/mail-consumer.js";
import { adoptAgent, positionDiff } from "../../src/shell/position-runtime.js";
import { DEFAULT_POSITIONS_ROOT } from "../../src/shell/positions.js";
import { readAgentToolPolicy, resolveRunConfig } from "../../src/shell/run.js";

/** One key at the top, and the role and the tools under it: this file has neither of its own. */
const NOTE_KEY =
  "\u00a0# note:\r\n  agent:\r\n    role: coder\r\n  tools:\r\n    allow: [read]\r\n";
/** The same one level deeper: the role, or the list of tools, is under another key of its block. */
const NOTE_IN_AGENT = "agent:\n  \u00a0# note:\n    role: coder\ntools:\n  allow: [read]\n";
const NOTE_IN_TOOLS = "agent:\n  role: coder\ntools:\n  \u00a0# note:\n    allow: [read]\n";
const deeper = (text: string): string => text.replace(/^(?=.)/gm, "  ");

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

  it("can be adopted and has an empty diff against its recorded baseline", () => {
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
    ["such a key after a byte order mark", `\uFEFF${NOTE_KEY}`],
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
    expect(said()).toContain("config not found at");
    for (const as of [(text: string) => text, deeper]) {
      expect(said(as(`${role}${tools}`))).toBe("allowed read");
      expect(said(as(tools))).toContain("must declare the agent's role");
      expect(said(as(role))).toContain("has no tools: block");
      expect(said(as(`${role}tools:\n  allowResidentWeb: false\n`))).toContain("no allow: list");
    }
    for (const text of [NOTE_KEY, `\uFEFF${NOTE_KEY}`])
      expect(said(text)).toContain("must declare the agent's role");
    for (const text of [NOTE_IN_AGENT, NOTE_IN_TOOLS])
      for (const as of [text, deeper(text)]) expect(said(as)).toContain('expected "name: value"');
  });

  it.each([
    ["both", NOTE_KEY],
    ["the role", NOTE_IN_AGENT],
    ["the role, indented", deeper(NOTE_IN_AGENT)],
    ["the tools", NOTE_IN_TOOLS],
    ["the tools, indented", deeper(NOTE_IN_TOOLS)],
  ])(
    "these nested role or tool declarations prevent adoption and leave no grant (%s)",
    (_what, text) => {
      writeFileSync(join(agentDir, "bob.yaml"), text);
      const hostRoot = join(root, "host");
      const at = { name, agentsRoot: join(root, "agents"), hostRoot };
      expect(() =>
        adoptAgent({ ...at, positionsRoot: DEFAULT_POSITIONS_ROOT, positionName: "builder" }),
      ).toThrow(/role|name: value/);
      expect(existsSync(hostRoot)).toBe(false);
    },
  );

  it.each([
    ["role with a no-break space", "agent:\n  role\u00a0: coder\ntools:\n  allow: [read]\n"],
    ["role without a space", "agent:\n  role:coder\ntools:\n  allow: [read]\n"],
    ["allow with a no-break space", "agent:\n  role: coder\ntools:\n  allow\u00a0: [read]\n"],
    ["allow without a space", "agent:\n  role: coder\ntools:\n  allow:[read]\n"],
    [
      "an empty allow and one with a no-break space",
      "agent:\n  role: coder\ntools:\n  allow: []\n  allow\u00a0: [read]\n",
    ],
    ["agent without a space", "agent:x\n  role: coder\ntools:\n  allow: [read]\n"],
    ["tools without a space", "agent:\n  role: coder\ntools:x\n  allow: [read]\n"],
    ["agent with a no-break space", "agent\u00a0:\n  role: coder\ntools:\n  allow: [read]\n"],
    ["tools with a no-break space", "agent:\n  role: coder\ntools\u00a0:\n  allow: [read]\n"],
    [
      "role and a no-break space after its colon",
      "agent:\n  role:\u00a0coder\ntools:\n  allow: [read]\n",
    ],
    [
      "allow and a no-break space after its colon",
      "agent:\n  role: coder\ntools:\n  allow:\u00a0[read]\n",
    ],
  ])(
    "this spelling of a key that a grant needs is refused, and there is no grant: %s",
    (_what, text) => {
      const hostRoot = join(root, "host");
      const at = { name, agentsRoot: join(root, "agents"), hostRoot };
      for (const as of [text, deeper(text)]) {
        writeFileSync(join(agentDir, "bob.yaml"), as);
        expect(() => readAgentToolPolicy(agentDir)).toThrow(/role|name: value|no tools: block/);
        expect(() =>
          adoptAgent({ ...at, positionsRoot: DEFAULT_POSITIONS_ROOT, positionName: "builder" }),
        ).toThrow(/role|name: value|no tools: block/);
        expect(existsSync(hostRoot)).toBe(false);
      }
    },
  );

  it.each(["|", ">-", "|2-", '"', "text", "\u00a0", "&id", "!!map"])(
    "Bob rejects settings below these block headers and ignores the following capability item (%s)",
    (value) => {
      const hostRoot = join(root, "host");
      const at = { name, agentsRoot: join(root, "agents"), hostRoot };
      const path = join(agentDir, "bob.yaml");
      const agent = `# one\nresident: true\nagent: ${value}\n  # note\n  role: coder\ntools:\n  allow: [read]\n`;
      const mail = `tps-mail: ${value}\n  senders: [agent-c]\n`;
      const listValue = value === "!!map" ? "!!seq" : value;
      const list = `capabilities: ${listValue}\n  - web\n`;
      for (const as of [(text: string) => text, deeper]) {
        writeFileSync(path, as(agent));
        const said = 'line 3: "agent:" has text after the colon';
        expect(() => readAgentToolPolicy(agentDir)).toThrow(said);
        expect(() =>
          adoptAgent({ ...at, positionsRoot: DEFAULT_POSITIONS_ROOT, positionName: "builder" }),
        ).toThrow(said);
        expect(existsSync(hostRoot)).toBe(false);
        writeFileSync(path, as(`agent:\n  role: coder\ntools: ${value}\n  allow: [read]\n`));
        expect(() => readAgentToolPolicy(agentDir)).toThrow("line 3: the inline form");
        writeFileSync(path, as(`session: ${value}\n  thinking: low\n`));
        expect(() => readSessionBudget(readBobYamlText(path))).toThrow("line 1: the inline form");
        writeFileSync(path, as(`run: ${value}\n  tool_loop_limit: 3\n`));
        expect(() => readToolLoopLimit(readBobYamlText(path))).toThrow("line 1: the inline form");
        writeFileSync(path, as(mail));
        expect(() => readBlock(readBobYamlText(path), "tps-mail")).toThrow("line 1");
        writeFileSync(path, as(list));
        expect(readCapabilities(readBobYamlText(path))).toEqual([]);
      }
    },
  );

  it("checks no-break spaces in role, tool, capability and resident values", () => {
    const hostRoot = join(root, "host");
    const at = { name, agentsRoot: join(root, "agents"), hostRoot };
    const path = join(agentDir, "bob.yaml");
    const file = (role: string, allow: string): string =>
      `agent:\n  role:${role}\ntools:\n  allow:${allow}\n`;
    const read = " [read]";
    const plain = file(" \t coder \t", " \t[ read\t] \t");
    const refused: [string, string][] = [
      [file(" \u00a0coder", read), "\u00a0coder"],
      [file(" coder\u00a0", read), "coder\u00a0"],
      [file(' "\u00a0coder"', read), "\u00a0coder"],
      [file(" \u00a0", read), "\u00a0"],
      [file(" coder", " \u00a0[read]"), "\u00a0[read] ("],
      [file(" coder", " [read]\u00a0"), "read]\u00a0 ("],
      [file(" coder", " [\u00a0read]"), "\u00a0read ("],
      [file(" coder", ' ["read\u00a0"]'), "read\u00a0 ("],
      [file(" coder", " \u00a0\n    - read"), 'where no "name:" opened a list'],
      [file(" coder", "\n    - \u00a0read"), "line 5: this name is not a tool"],
      [file(" coder", "\n    -\u00a0read"), "\u00a0read ("],
      [file(" coder", "\n    - read\u00a0"), "line 5: this name is not a tool"],
      [file(" coder", " \u00a0"), "not a tool pi can enable: \u00a0 ("],
    ];
    for (const as of [(text: string) => text, deeper]) {
      writeFileSync(path, as(plain));
      expect(readAgentToolPolicy(agentDir).tools).toEqual(["read"]);
      for (const [text, said] of refused) {
        writeFileSync(path, as(text));
        expect(() => readAgentToolPolicy(agentDir), text).toThrow(said);
        expect(
          () =>
            adoptAgent({ ...at, positionsRoot: DEFAULT_POSITIONS_ROOT, positionName: "builder" }),
          text,
        ).toThrow(said);
        expect(existsSync(hostRoot)).toBe(false);
      }
      writeFileSync(path, as("capabilities: \u00a0[web]\n"));
      expect(readCapabilities(readBobYamlText(path))).toEqual([]);
      for (const [list, other] of [
        [" [web]\u00a0", "web]\u00a0"],
        [" [\u00a0web]", "\u00a0web"],
        [" [web\u00a0]", "web\u00a0"],
        ["\n  - \u00a0web", "\u00a0web"],
        ["\n  -\u00a0web", "\u00a0web"],
        ["\n  - web\u00a0", "web\u00a0"],
      ]) {
        writeFileSync(path, as(`${plain}capabilities:${list}\n`));
        const yamlText = readBobYamlText(path);
        expect(readCapabilities(yamlText)).toEqual([other]);
        expect(() => resolveCapabilities({ yamlText })).toThrow(`"${other}"`);
        expect(() =>
          adoptAgent({ ...at, positionsRoot: DEFAULT_POSITIONS_ROOT, positionName: "builder" }),
        ).toThrow(`"${other}"`);
        expect(existsSync(hostRoot)).toBe(false);
      }
      writeFileSync(path, as("resident: \u00a0true\n"));
      expect(() => readResident(readBobYamlText(path))).toThrow("true or false");
    }
    expect(() => readResident("resident: false\u00a0\n")).toThrow("true or false");
  });

  it("both readers accept header comments and readBlock accepts web: {} alone", () => {
    expect(readBlock("agent: # who\n  role: coder\n", "agent")).toEqual({ role: "coder" });
    expect(readBlock("web: {}\n\n  # none\nagent:\n  role: coder\n", "web")).toEqual({});
    const twice = "web: {}\nweb:\n  port: 1\n";
    expect(readBlock(twice, "web")).toEqual({ port: 1 });
    expect(readCapabilities("capabilities: # what it can do\n  - web\n")).toEqual(["web"]);
  });

  it("a header or a key with a no-break space beside its colon, or with text right after it, does not stand for the one without", () => {
    const mail = "tps-mail:\n  senders: [agent-b]\n  senders\u00a0: [agent-c]\n";
    expect(() => readBlock(mail, "tps-mail")).toThrow("line 3");
    for (const header of ["tps-mail\u00a0:", "tps-mail:\u00a0", "tps-mail:x"])
      expect(readBlock(`${header}\n  senders: [agent-c]\n`, "tps-mail")).toBeUndefined();
    for (const text of [
      "capabilities\u00a0: [web]\n",
      "capabilities:\u00a0[web]\n",
      "capabilities:[web]\n",
      "capabilities:x\n  - web\n",
    ])
      expect(readCapabilities(text)).toEqual([]);
    expect(readCapabilities("capabilities \t:\t[web]\n")).toEqual(["web"]);
    expect(readCapabilities("capabilities: [ web\t, , flair ] \n")).toEqual(["web", "flair"]);
    expect(readBlock("agent\t:\t\n  role\t:\tcoder\n", "agent")).toEqual({ role: "coder" });
    const jobs = "watch:\n  jobs:\n    - name\t:\ta\n      port\t:\t1\n";
    expect(readBlock(jobs, "watch")).toEqual({ jobs: [{ name: "a", port: 1 }] });
    expect(readCapabilities("capabilities:\n  - flair\nmore\u00a0:\n  - web\n")).toEqual(["flair"]);
    // Each of these lines at column 0 ends the list, and what is under it is not read.
    const path = join(agentDir, "bob.yaml");
    for (const key of ["-more: 1", "-more:", "-more\u00a0:", "-a:b:", "-more:1"]) {
      const text = `capabilities:\n  - flair\n${key}\n  - web\n`;
      expect([key, readCapabilities(text)]).toEqual([key, ["flair"]]);
      writeFileSync(path, deeper(text));
      expect([key, readCapabilities(readBobYamlText(path))]).toEqual([key, ["flair"]]);
    }
  });

  it("the no-break-space sibling causes a line 3 error in tps-mail and ends the capability list", () => {
    const mail = "tps-mail:\n  senders: [agent-b]\n\u00a0# note:\n  senders: [agent-c]\n";
    const capabilities = "capabilities:\n  - flair\n\u00a0# note:\n  - tps-mail\n";
    for (const text of [mail, capabilities]) expect(parseDocument(text).errors).toEqual([]);
    expect(() => readBlock(mail, "tps-mail")).toThrow("line 3");
    expect(readCapabilities(capabilities)).toEqual(["flair"]);
  });

  it("a no-break space followed by # after indentation is not skipped as a comment", () => {
    const mail = "tps-mail:\n  senders: [agent-b]\n  \u00a0# note:\n    senders: [agent-c]\n";
    expect(() => readBlock(mail, "tps-mail")).toThrow('expected "name: value"');
    const capabilities = "capabilities:\n  - flair\n  \u00a0# note:\n    - tps-mail\n";
    expect(readCapabilities(capabilities)).toEqual(["flair"]);
  });

  it("a no-break space before a comment, a key or a dash is part of the text", () => {
    for (const line of ["\u00a0 # note", "\u00a0role: coder"])
      expect(() => readBlock(`agent:\n  ${line}\n  role: ea\n`, "agent")).toThrow(
        'expected "name: value"',
      );
    expect(readCapabilities("capabilities:\n  - flair\n  \u00a0- tps-mail\n")).toEqual(["flair"]);
  });

  it("blank lines and comments between two capabilities change nothing", () => {
    const between = "\n \t\n  # note\n\t# note\n";
    expect(readCapabilities(`capabilities:\n  - flair\n${between}  - mail\n`)).toEqual([
      "flair",
      "mail",
    ]);
  });

  it.each([
    "# header",
    " # header",
    "\t# header",
    "\uFEFF# header",
    "\uFEFF # header",
    "\uFEFF\t# header",
    "\uFEFF",
  ])(
    "a first-line comment or a byte order mark alone does not determine the common indentation (%j)",
    (header) => {
      const path = join(agentDir, "bob.yaml");
      const text = "agent:\n  role: coder\ntools:\n  # note\n\t# note\n\n  allow: [read]\n";
      writeFileSync(path, `${header}\n${deeper(text)}`);
      expect(readBobYamlText(path)).toBe(`${header}\n${text}`);
      expect(readAgentToolPolicy(agentDir).tools).toEqual(["read"]);
    },
  );

  it("no .ts file under src/ matches /readFile(Sync)?\\([^;]*yaml/i", () => {
    const src = join(import.meta.dir, "../../src");
    const found = (readdirSync(src, { recursive: true }) as string[])
      .filter((file) => file.endsWith(".ts") && statSync(join(src, file)).isFile())
      .filter((file) => /readFile(Sync)?\([^;]*yaml/i.test(readFileSync(join(src, file), "utf8")));
    expect(found).toEqual([]);
  });
});
