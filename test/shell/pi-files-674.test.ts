// bob#674 — a named pipe in the place of .pi-agent/models.json or .pi-agent/auth.json
// is refused by everything in bob that reads them or lets pi read them.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-674-pi-files-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const PROBE = `const [src, what, root, piDir] = process.argv.slice(2);
const name = "agent-a";
const run = {
  "a start": async () => {
    const { startPersistent } = await import(src + "/persistent.ts");
    await startPersistent({ name, agentsRoot: root, log: () => {} });
  },
  "a voice model": async () => {
    const { assertVoiceProvider } = await import(src + "/provider-fallbacks.ts");
    const { resolveRunConfig } = await import(src + "/run.ts");
    const { config } = resolveRunConfig({ name, agentsRoot: root });
    const entry = { name: "ollama", model: "m2", contextWindow: 32768, baseUrl: "http://127.0.0.1:9/v1" };
    await assertVoiceProvider({ agent: name, config, agentDir: piDir }, entry);
  },
  "bob login": async () => (await import(src + "/login.ts")).runLogin(login),
  "bob logout": async () => (await import(src + "/login.ts")).runLogout(login),
  "bob onboard --force": async () => {
    const { initAgent } = await import(src + "/init.ts");
    const agent = { name, role: "coder", provider: "ollama", model: "m1" };
    const keys = root + "/keys";
    initAgent({ ...agent, agentsRoot: root, flairKeysDir: keys, skipFlair: true, noClobber: false });
  },
  "bob models": async () => (await import(src + "/models.ts")).applyModelScaffold(name, root),
};
run["a start with fallbacks"] = run["a start"];
const said = [];
const login = {
  name,
  agentsRoot: root,
  piBin: "pi",
  stdinIsTTY: true,
  stdoutIsTTY: true,
  out: () => {},
  err: (line) => said.push(line),
  spawnFn: () => {
    throw new Error("pi was started");
  },
};
await run[what]().catch((err) => said.push(err.message));
console.log(JSON.stringify(said));
process.exit(0);
`;

const notRegular = (path: string, file: string) =>
  `bob: ${path} is not a regular file. Remedy: put the agent's ${file} there, or remove it, then run the command again.`;
const notProven = (path: string) =>
  `bob: refusing to start a session — bob cannot prove ${path} carries no reserved provider entry (could not read it).`;

describe("a named pipe in place of models.json or auth.json", () => {
  const cases: Array<[string, string, (path: string, file: string) => string]> = [
    ["a start", "models.json", notRegular],
    ["a start", "auth.json", notRegular],
    ["a start with fallbacks", "models.json", notRegular],
    ["a start with fallbacks", "auth.json", notRegular],
    ["a voice model", "models.json", notRegular],
    ["a voice model", "auth.json", notRegular],
    ["bob login", "models.json", notRegular],
    ["bob login", "auth.json", (p) => `bob login agent-a: cannot read ${p} (not a regular file)`],
    ["bob logout", "models.json", notRegular],
    ["bob logout", "auth.json", (p) => `bob logout agent-a: cannot read ${p} (not a regular file)`],
    ["bob onboard --force", "models.json", notProven],
    ["bob onboard --force", "auth.json", notProven],
    [
      "bob models",
      "models.json",
      (p) => `bob models: refusing non-file, symlink, or hard-linked ${p}`,
    ],
    ["bob models", "auth.json", notProven],
  ];
  // In a child process with a limit: a read by path would wait for a writer.
  it.each(cases)(
    "%s refuses %s",
    (what, file, refusal) => {
      const agent = join(root, "agent-a");
      const piDir = join(agent, ".pi-agent");
      mkdirSync(join(agent, "work"), { recursive: true });
      mkdirSync(piDir);
      writeFileSync(
        join(agent, "bob.yaml"),
        [
          "agent:",
          "  id: agent-a",
          "  role: coder",
          "provider:",
          "  name: ollama",
          "  model: m1",
          "  context_window: 65536",
          "  base_url: http://127.0.0.1:9/v1",
          ...(what === "a start with fallbacks"
            ? [
                "  fallbacks:",
                "    - name: ollama-newton",
                "      model: m2",
                "      context_window: 32768",
                "      base_url: http://127.0.0.1:9/v1",
              ]
            : []),
          "tools:",
          "  allow:",
          "    - read",
          "",
        ].join("\n"),
      );
      const path = join(piDir, file);
      expect(spawnSync("mkfifo", [path], { timeout: 10_000 }).status).toBe(0);
      const probe = join(root, "probe.ts");
      writeFileSync(probe, PROBE);
      const src = fileURLToPath(new URL("../../src/shell", import.meta.url));
      const run = spawnSync(process.execPath, [probe, src, what, root, piDir], {
        encoding: "utf8",
        env: { ...process.env, HOME: root },
        timeout: 10_000,
        killSignal: "SIGKILL",
      });
      expect([run.status, run.signal]).toEqual([0, null]);
      expect(JSON.parse(run.stdout)).toEqual([refusal(path, file)]);
    },
    20_000,
  );
});
