// bob#674 — a named pipe in the place of a file in .pi-agent never stops bob.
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

const ENTRY =
  "{ name: ollama-newton, model: m2, context_window: 32768, base_url: http://127.0.0.1:9/v1 }";

const PROBE = `const [src, what, root, piDir] = process.argv.slice(2);
const print = (value) => console.log(JSON.stringify(value));
try {
  if (what === "the sign-ins") {
    const { storedCredentialProviders } = await import(src + "/login.ts");
    print(storedCredentialProviders(piDir).reason ?? "none");
  } else if (what === "a voice model") {
    const { assertVoiceProvider } = await import(src + "/provider-fallbacks.ts");
    const { resolveRunConfig } = await import(src + "/run.ts");
    const { config } = resolveRunConfig({ name: "agent-a", agentsRoot: root });
    const entry = { name: "ollama", model: "m2", contextWindow: 32768, baseUrl: "http://127.0.0.1:9/v1" };
    await assertVoiceProvider({ agent: "agent-a", config, agentDir: piDir }, entry);
    print("none");
  } else {
    const { startPersistent } = await import(src + "/persistent.ts");
    await startPersistent({ name: "agent-a", agentsRoot: root, log: () => {} });
    print("none");
  }
} catch (err) {
  print(err.message);
}
process.exit(0);
`;

describe("a named pipe in place of a file in .pi-agent", () => {
  // In a child process with a limit: a read by path would wait for a writer.
  it.each([
    ["a start", "models.json"],
    ["a start", "auth.json"],
    ["a start with fallbacks", "models.json"],
    ["a start with fallbacks", "auth.json"],
    ["a voice model", "models.json"],
    ["a voice model", "auth.json"],
    ["the sign-ins", "auth.json"],
  ])(
    "%s: %s is refused",
    (what, file) => {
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
          ...(what === "a start with fallbacks" ? ["  fallbacks:", `    - ${ENTRY}`] : []),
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
      expect(JSON.parse(run.stdout)).toBe(
        what === "the sign-ins"
          ? `cannot read ${path} (not a regular file)`
          : `bob: ${path} is not a regular file. Remedy: put the agent's ${file} there, or remove it, then start again.`,
      );
    },
    20_000,
  );
});
