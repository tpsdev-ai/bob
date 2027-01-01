// bob#675: bob refuses to start when bob.yaml's presence.agentId is not the agent's own
// name, and bob doctor says so. Real: the runtime and the built presence extension.
// Fake, on 127.0.0.1: nothing at all — the presence block is only read, never called.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../../src/shell/doctor.js";
import { initAgent } from "../../src/shell/init.js";
import { overridesDir } from "../../src/shell/overrides.js";
import { adoptAgent } from "../../src/shell/position-runtime.js";
import { resolveRunConfig } from "../../src/shell/run.js";

const AGENT = "testbot";

let root: string;
let quiet: { mockRestore(): void };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-675-"));
  quiet = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  quiet.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

/** Writes bob.yaml for `AGENT` with the given presence block; `role` is the coder role,
 *  whose ceiling allows `read` (the `ea` role's does not). */
function agent(agentId: string): void {
  const dir = join(root, AGENT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "soul.md"), "You are Testbot.");
  writeFileSync(
    join(dir, "bob.yaml"),
    `agent:
  id: ${AGENT}
  role: coder
provider:
  name: anthropic
  model: m
  context_window: 65536
tools:
  allow:
    - read
capabilities:
  - presence
presence:
  url: http://127.0.0.1:9
  agentId: ${agentId}
  keyFile: /unused
`,
  );
}

const hosts = () => ({ hostRoot: join(root, "host"), positionsRoot: join(root, "positions") });

const start = () =>
  resolveRunConfig({ name: AGENT, agentsRoot: root, ...hosts() }).config.capabilityEnv
    .BOB_CAP_PRESENCE;

const doctor = () =>
  runDoctor({
    name: AGENT,
    agentsRoot: root,
    flairKeysDir: join(root, "keys"),
    homeDir: root,
    ...hosts(),
  }).checks.find((check) => check.name === "presence identity");

describe("presence identity (#675)", () => {
  it("the start: with the agent's own name, resolveRunConfig returns a config whose BOB_CAP_PRESENCE holds the name", () => {
    agent(AGENT);
    const env = start();
    expect(env).toBeDefined();
    expect(JSON.parse(env ?? "{}").agentId).toBe(AGENT);
  });

  it("the start: with another agent's name, resolveRunConfig throws and names the value", () => {
    agent("someone-else");
    expect(start).toThrow(/presence\.agentId/);
    expect(start).toThrow(/"someone-else"/);
    expect(start).toThrow(/"testbot"/);
  });

  it("the doctor: with the agent's own name, there is no presence identity check", () => {
    agent(AGENT);
    expect(doctor()).toBeUndefined();
  });

  it("the doctor: with another agent's name, there is one check with status fail", () => {
    agent("someone-else");
    const check = doctor();
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("someone-else");
  });

  it("an agent that does not declare presence is not refused", () => {
    agent("someone-else");
    const file = join(root, AGENT, "bob.yaml");
    const text = readFileSync(file, "utf8");
    writeFileSync(file, text.replace("capabilities:\n  - presence\n", "capabilities: []\n"));
    expect(start).not.toThrow();
    expect(doctor()).toBeUndefined();
  });

  it("an adopted agent with a wrong presence block is refused, unless presence is switched off", () => {
    const position = join(root, "positions", "office");
    mkdirSync(position, { recursive: true });
    const manifest = {
      name: "office",
      version: "1.0.0",
      role: "coder",
      tools: ["read"],
      capabilities: { permitted: ["presence"], default: ["presence"] },
      files: [{ path: "soul.md", kind: "soul" }],
    };
    writeFileSync(join(position, "position.json"), JSON.stringify(manifest));
    writeFileSync(join(position, "soul.md"), "seed soul\n");
    initAgent({
      name: AGENT,
      role: "coder",
      provider: "anthropic",
      model: "m",
      agentsRoot: root,
      skipFlair: true,
      capabilities: ["presence"],
      toolAllow: ["read"],
      contextWindow: 65536,
    });
    // initAgent never stamps a presence block; the agent declares it.
    const file = join(root, AGENT, "bob.yaml");
    const text = readFileSync(file, "utf8");
    writeFileSync(
      file,
      `${text}\npresence:\n  url: http://127.0.0.1:9\n  agentId: someone-else\n  keyFile: /unused\n`,
    );
    adoptAgent({ name: AGENT, positionName: "office", agentsRoot: root, ...hosts() });
    expect(start).toThrow(/presence\.agentId/);
    expect(doctor()?.status).toBe("fail");
    // Switched off in the agent's overrides, presence is not started and the value is not read.
    const off = { disable: { tools: [], capabilities: ["presence"] }, files: [] };
    mkdirSync(overridesDir(join(root, AGENT)), { recursive: true });
    writeFileSync(join(overridesDir(join(root, AGENT)), "overrides.json"), JSON.stringify(off));
    expect(start()).toBeUndefined();
    expect(doctor()).toBeUndefined();
    // Overrides that cannot be read do not say whether presence is off: the finding stays.
    writeFileSync(join(overridesDir(join(root, AGENT)), "overrides.json"), "{");
    const finding = doctor();
    expect(finding?.status).toBe("fail");
    expect(finding?.detail).toContain("someone-else");
    // ...but only for an agent that declares presence.
    const current = readFileSync(file, "utf8");
    const undeclared = current.replace(/^capabilities:\n {2}- presence$/m, "capabilities: []");
    expect(undeclared).not.toBe(current);
    writeFileSync(file, undeclared);
    expect(doctor()).toBeUndefined();
  });
});
