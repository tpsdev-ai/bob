import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatReport, runDoctor } from "../../src/shell/doctor.js";
import { writeGrant } from "../../src/shell/host-grant.js";
import { initAgent } from "../../src/shell/init.js";
import { adoptAgent } from "../../src/shell/position-runtime.js";
import { DEFAULT_POSITIONS_ROOT } from "../../src/shell/positions.js";
import * as roleLoader from "../../src/shell/role-loader.js";
import { resolveRunConfig } from "../../src/shell/run.js";
import { spawnNodeAsync } from "../cli-spawn.js";

describe("doctor: the check `launch config` (bob#605)", () => {
  const name = "coder-a";
  let home: string;
  let roots: { agentsRoot: string; hostRoot: string; positionsRoot: string };
  let yaml: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "bob-605-")));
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
    const keys = join(home, ".flair", "keys");
    mkdirSync(keys, { recursive: true });
    writeFileSync(join(keys, `${name}.key`), "", { mode: 0o600 });
    writeFileSync(join(keys, `${name}.pub`), "");
  });

  afterEach(() => {
    mock.restore();
    rmSync(home, { recursive: true, force: true });
  });

  const report = () => runDoctor({ name, homeDir: home, ...roots });
  const check = () => report().checks.find((c) => c.name === "launch config");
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

  // In a child process with a limit: a read of the pipe would wait for ever.
  it.each(["folder", "named pipe"])(
    "fails with the launch's refusal when soul.md is a %s",
    (what) => {
      const soulPath = join(roots.agentsRoot, name, "soul.md");
      rmSync(soulPath, { force: true });
      if (what === "folder") mkdirSync(soulPath);
      else expect(spawnSync("mkfifo", [soulPath], { timeout: 10_000 }).status).toBe(0);
      const probe = join(home, "doctor-probe.ts");
      const doctor = fileURLToPath(new URL("../../src/shell/doctor.ts", import.meta.url));
      writeFileSync(
        probe,
        `import { runDoctor } from ${JSON.stringify(doctor)};
const { checks } = runDoctor(${JSON.stringify({ name, homeDir: home, ...roots })});
console.log(JSON.stringify(checks.find((c) => c.name === "launch config")));
`,
      );
      const run = spawnSync(process.execPath, [probe], {
        encoding: "utf8",
        timeout: 10_000,
        killSignal: "SIGKILL",
      });
      expect([run.status, run.signal, run.stderr]).toEqual([0, null, ""]);
      expect(JSON.parse(run.stdout)).toMatchObject({
        status: "fail",
        detail: `bob: ${soulPath} is not a regular file. Put the agent's soul there as a text file, then run the command again.`,
      });
    },
    20_000,
  );

  const bobYamlRefusal = (path: string) =>
    `bob: ${path} is not a regular file. Put the agent's bob.yaml there as a text file, then run the command again.`;

  // In a child process with a limit: a read of the pipe would wait for ever.
  it.each(["folder", "named pipe"])(
    "refuses bob.yaml that is a %s, in a launch and in `bob doctor`",
    (what) => {
      const yamlPath = yaml;
      rmSync(yamlPath, { force: true });
      if (what === "folder") mkdirSync(yamlPath);
      else expect(spawnSync("mkfifo", [yamlPath], { timeout: 10_000 }).status).toBe(0);
      const probe = join(home, "doctor-probe-bob-yaml.ts");
      const doctor = fileURLToPath(new URL("../../src/shell/doctor.ts", import.meta.url));
      const run = fileURLToPath(new URL("../../src/shell/run.ts", import.meta.url));
      writeFileSync(
        probe,
        `import { runDoctor } from ${JSON.stringify(doctor)};
import { resolveRunConfig } from ${JSON.stringify(run)};
let refusal = "none";
try {
  resolveRunConfig(${JSON.stringify({ name, ...roots })});
} catch (err) {
  refusal = err.message;
}
const { checks } = runDoctor(${JSON.stringify({ name, homeDir: home, ...roots })});
const wanted = ["launch config", "provider.context_window", "tool allowlist", "subscription auth"];
console.log(JSON.stringify({ refusal, checks: checks.filter((c) => wanted.includes(c.name)) }));
`,
      );
      const run2 = spawnSync(process.execPath, [probe], {
        encoding: "utf8",
        timeout: 10_000,
        killSignal: "SIGKILL",
      });
      expect([run2.status, run2.signal, run2.stderr]).toEqual([0, null, ""]);
      const out = JSON.parse(run2.stdout);
      expect(out.refusal).toBe(bobYamlRefusal(yamlPath));
      expect(out.checks).toEqual([
        { name: "tool allowlist", status: "skip", detail: `${yamlPath} unreadable` },
        {
          name: "provider.context_window",
          status: "fail",
          detail: `${yamlPath} unreadable (${bobYamlRefusal(yamlPath)}), so the context window cannot be checked`,
          fix: `make ${yamlPath} a regular file this user can read, then re-run bob doctor`,
        },
        {
          name: "launch config",
          status: "fail",
          detail: bobYamlRefusal(yamlPath),
          fix: "correct what the message names, then re-run 'bob doctor coder-a'",
        },
        {
          name: "subscription auth",
          status: "fail",
          detail: `cannot read ${yamlPath} (${bobYamlRefusal(yamlPath)})`,
          fix: `restore or make readable ${yamlPath}, then re-run 'bob doctor coder-a'`,
        },
      ]);
    },
    20_000,
  );

  it("is ok for an agent and for the same agent in a position", () => {
    expect(check()?.status).toBe("ok");
    adopt();
    expect(check()?.status).toBe("ok");
  });

  it("is the one failure of a healthy agent after its position changed", () => {
    adopt();
    expect(report().summary.fail).toBe(0);
    appendFileSync(join(roots.positionsRoot, "builder", "soul.md"), "one more line\n");
    const after = report();
    expect(after.checks.filter((c) => c.status === "fail").map((c) => c.name)).toEqual([
      "launch config",
    ]);
    expect(after.summary.fail).toBe(1);
  });

  it("makes `bob doctor` exit with 1, and with 0 before", async () => {
    // The CLI reads the positions that bob ships, so the ratified hash is changed, not the file.
    const { agentsRoot } = roots;
    const hostRoot = join(home, ".bob", "host");
    const { grant } = adoptAgent({ name, positionName: "builder", agentsRoot, hostRoot });
    const failures = () => runDoctor({ name, homeDir: home }).summary.fail;
    const cli = join(import.meta.dir, "../../dist/cli.js");
    const doctor = () =>
      spawnNodeAsync([cli, "doctor", name], { env: { ...process.env, HOME: home } });
    expect(failures()).toBe(0);
    expect((await doctor()).code).toBe(0);

    const position = { ...grant.position, hash: "0".repeat(64) };
    writeGrant(hostRoot, { ...grant, position });
    expect(failures()).toBe(1);
    const after = await doctor();
    expect(after.stdout).toContain("does not match the host-ratified hash");
    expect(after.stdout).toMatch(/ 1 of \d+ checks FAILING/);
    expect(after.code).toBe(1);
  }, 30_000);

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

  const malformed: Array<[string, () => string, string]> = [
    [
      "the host grant",
      () => join(roots.hostRoot, "grants", `${name}.json`),
      "Restore a valid host grant",
    ],
    ["overrides.json", () => join(yaml, "..", "overrides", "overrides.json"), "Correct the file"],
    ["position.json", () => join(roots.positionsRoot, "builder", "position.json"), "reinstall bob"],
    ["role.json", () => join(home, "roles", "coder", "role.json"), "reinstall bob"],
  ];
  for (const [what, file, remedy] of malformed) {
    /** Adopts the agent, with the roles in `home`, and makes the file one that is not valid JSON. */
    const malform = () => {
      const roles = join(home, "roles");
      cpSync(join(DEFAULT_POSITIONS_ROOT, "..", "roles"), roles, { recursive: true });
      spyOn(roleLoader, "loadRole").mockImplementation((role) =>
        roleLoader.loadRoleFrom([roles], role),
      );
      adopt();
      expect(check()?.status).toBe("ok");
      rmSync(file());
      writeFileSync(file(), '{ "a": CANARY40 }\n', { mode: 0o600 });
    };

    it(`names the file and the remedy, and no text of the file, when ${what} is not valid JSON`, () => {
      malform();
      const found = report();
      const launch = found.checks.find((c) => c.name === "launch config");
      expect(launch?.status).toBe("fail");
      expect(launch?.detail).toBe(refusal());
      for (const part of [file(), "not valid JSON", remedy]) expect(launch?.detail).toContain(part);
      const output = formatReport(found);
      const row = output.split("\n").find((line) => line.trimStart().startsWith("launch config "));
      expect(row?.split("FAIL — ")[1]).toBe(launch?.detail);
      expect(output).not.toContain("CANARY40");
      if (what === "role.json") {
        const allow = found.checks.find((c) => c.name === "tool allowlist");
        expect(allow?.status).toBe("fail");
        expect(allow?.detail).toContain(file());
        expect(allow?.fix).toBe(
          "correct what the message names (the role is agent.role in bob.yaml), then run bob doctor again",
        );
      }
    });

    it(`the built \`bob run\` and \`bob doctor\` include that message when ${what} is not valid JSON`, async () => {
      // With the built package next to its roles and positions, `home` is an installation of bob.
      const repo = join(import.meta.dir, "../..");
      cpSync(join(repo, "dist"), join(home, "dist"), { recursive: true });
      cpSync(join(repo, "package.json"), join(home, "package.json"));
      symlinkSync(join(repo, "node_modules"), join(home, "node_modules"), "dir");
      roots.hostRoot = join(home, ".bob", "host");
      malform();
      const message = refusal();
      expect(message).toContain(file());
      for (const args of [
        ["run", name, "hi"],
        ["run", name],
        ["doctor", name],
      ]) {
        const done = await spawnNodeAsync([join(home, "dist", "cli.js"), ...args], {
          env: { ...process.env, HOME: home },
        });
        const output = `${done.stdout}\n${done.stderr}`;
        expect(output).toContain(message);
        expect(output).not.toContain("CANARY40");
        expect(done.code).toBe(1);
      }
    }, 30_000);
  }
});
