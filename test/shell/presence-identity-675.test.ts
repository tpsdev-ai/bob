// bob#675: with presence enabled, bob refuses to start when presence.agentId is not the agent's own
// name, and bob doctor says so. Real: resolveRunConfig, startPersistent up to its refusal,
// runDoctor and the files they read. No session starts and no heartbeat is sent.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../../src/shell/doctor.js";
import { initAgent } from "../../src/shell/init.js";
import { overridesDir } from "../../src/shell/overrides.js";
import { startPersistent } from "../../src/shell/persistent.js";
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

/** Writes bob.yaml for the agent `name`, with this text as the value of `presence.agentId`;
 *  `role` is the coder role, whose ceiling allows `read` (the `ea` role's does not). */
function agent(agentId: string, name = AGENT): void {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "soul.md"), "You are Testbot.");
  writeFileSync(
    join(dir, "bob.yaml"),
    `agent:
  id: ${JSON.stringify(name)}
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

const start = (name = AGENT) =>
  resolveRunConfig({ name, agentsRoot: root, ...hosts() }).config.capabilityEnv.BOB_CAP_PRESENCE;

const MISMATCH =
  'bob.yaml presence.agentId is "someone-else", but this agent is "testbot". The heartbeats are signed as presence.agentId.';

/** The doctor's presence identity check; fails when there is more than one. */
function doctor(name = AGENT) {
  const checks = runDoctor({
    name,
    agentsRoot: root,
    flairKeysDir: join(root, "keys"),
    homeDir: root,
    ...hosts(),
  }).checks.filter((check) => check.name === "presence identity");
  expect(checks.length).toBeLessThan(2);
  return checks[0];
}

describe("presence identity (#675)", () => {
  it("the start: with the agent's own name, resolveRunConfig returns a config whose BOB_CAP_PRESENCE holds the name", () => {
    agent(AGENT);
    const env = start();
    expect(env).toBeDefined();
    expect(JSON.parse(env ?? "{}").agentId).toBe(AGENT);
  });

  it("the start: with another agent's name, resolveRunConfig throws and names the value", () => {
    agent("someone-else");
    expect(() => start()).toThrow(
      `bob: refusing to start: ${MISMATCH} Set presence.agentId to "testbot", or remove the presence capability.`,
    );
  });

  it("the persistent start refuses too, whatever agent.id says and with presence listed second", async () => {
    agent("someone-else");
    const dir = join(root, AGENT);
    const file = join(dir, "bob.yaml");
    const text = readFileSync(file, "utf8")
      .replace('id: "testbot"', "id: someone-else")
      .replace("  - presence\n", "  - work\n  - presence\n");
    expect(text).toContain("id: someone-else\n  role");
    expect(text).toContain("  - work\n  - presence\n");
    writeFileSync(file, text);
    const before = readdirSync(dir);
    const log: string[] = [];
    const started = startPersistent({
      name: AGENT,
      agentsRoot: root,
      hostRoot: hosts().hostRoot,
      log: (line) => log.push(line),
    });
    await expect(started).rejects.toThrow(`bob: refusing to start: ${MISMATCH}`);
    expect(log).toEqual([]);
    expect(readdirSync(dir)).toEqual(before);
    expect(doctor()).toMatchObject({ status: "fail", detail: MISMATCH });
  });

  it.each(["", "UPPER"])(
    "with %p, the start refuses the block and the doctor names the value",
    (id) => {
      agent(JSON.stringify(id));
      expect(() => start()).toThrow(/config is invalid.*agentId/);
      const detail = MISMATCH.replace("someone-else", id);
      expect(doctor()).toMatchObject({ status: "fail", detail });
    },
  );

  it("the doctor: with the agent's own name, there is no presence identity check", () => {
    agent(AGENT);
    expect(doctor()).toBeUndefined();
  });

  it("the doctor reports one failed presence identity check for another agent's name", () => {
    agent("someone-else");
    expect(doctor()).toMatchObject({ status: "fail", detail: MISMATCH });
  });

  it.each([AGENT, "123", "001", "true", "null"])(
    "resolveRunConfig accepts the doctor's correction for %s, and the finding is gone",
    (name) => {
      agent("someone-else", name);
      const value = /^set agentId: (\S+) under presence: in bob\.yaml/.exec(
        doctor(name)?.fix ?? "",
      );
      agent(value?.[1] ?? "", name);
      expect(JSON.parse(start(name) ?? "{}").agentId).toBe(name);
      expect(doctor(name)).toBeUndefined();
    },
  );

  it.each([
    ["no block", /presence:\n( {2}.*\n)+/, ""],
    ["a number for the block", /presence:\n( {2}.*\n)+/, "presence: 5\n"],
    ["a list for the block", /presence:\n( {2}.*\n)+/, "presence:\n  - someone-else\n"],
    ["a number as agentId", "agentId: someone-else", "agentId: 5"],
  ])(
    "the doctor: %s is not a finding of this check, and the start fails for its own reason",
    (_, from, to) => {
      agent("someone-else");
      const file = join(root, AGENT, "bob.yaml");
      const text = readFileSync(file, "utf8");
      const changed = text.replace(from, to);
      expect(changed).not.toBe(text);
      writeFileSync(file, changed);
      expect(doctor()).toBeUndefined();
      expect(() => start()).toThrow();
      expect(() => start()).not.toThrow(/but this agent is/);
    },
  );

  it("an agent that does not declare presence is not refused", () => {
    agent("someone-else");
    const file = join(root, AGENT, "bob.yaml");
    const text = readFileSync(file, "utf8");
    writeFileSync(file, text.replace("capabilities:\n  - presence\n", "capabilities: []\n"));
    expect(() => start()).not.toThrow();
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
    expect(() => start()).toThrow(MISMATCH);
    expect(doctor()?.status).toBe("fail");
    // Switched off in the agent's overrides, presence is not started and its agentId is no finding.
    const off = { disable: { tools: [], capabilities: ["presence"] }, files: [] };
    mkdirSync(overridesDir(join(root, AGENT)), { recursive: true });
    writeFileSync(join(overridesDir(join(root, AGENT)), "overrides.json"), JSON.stringify(off));
    expect(start()).toBeUndefined();
    expect(doctor()).toBeUndefined();
    // Overrides that cannot be read do not say whether presence is off: the finding stays.
    writeFileSync(join(overridesDir(join(root, AGENT)), "overrides.json"), "{");
    expect(doctor()).toMatchObject({ status: "fail", detail: MISMATCH });
    // ...but only for an agent that declares presence.
    const current = readFileSync(file, "utf8");
    const undeclared = current.replace(/^capabilities:\n {2}- presence$/m, "capabilities: []");
    expect(undeclared).not.toBe(current);
    writeFileSync(file, undeclared);
    expect(doctor()).toBeUndefined();
  });
});
