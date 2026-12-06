// bob#345 — `bob doctor` must report a `provider` block with no `name` as a
// failure, matching the session's refusal, and name the remedy. Each case
// builds a real bob.yaml in a temp HOME and runs the real `bob doctor` entry
// point; the nameless case also runs the real session resolver, which refuses
// the same document.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DoctorCheck, runDoctor } from "../../src/shell/doctor.js";
import { resolveRunConfig } from "../../src/shell/run.js";

describe("bob#345 — doctor reports a provider block with no name", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bob-345-doctor-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function writeAgentBobYaml(yaml: string): void {
    const agentDir = join(home, "agents", "testbot");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "bob.yaml"), yaml);
  }

  function doctorChecks(): DoctorCheck[] {
    return runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      homeDir: home,
      flairKeysDir: join(home, ".flair", "keys"),
    }).checks;
  }

  function subscriptionCheck(): DoctorCheck | undefined {
    return doctorChecks().find((c) => c.name === "subscription auth");
  }

  it("fails a provider block with no name, naming the remedy, and the session refuses the same document", () => {
    writeAgentBobYaml("provider: {model: m, context_window: 100}\n");

    // The session's own resolution refuses this document (no provider.name)...
    let sessionRefusal: string | undefined;
    try {
      resolveRunConfig({ name: "testbot", agentsRoot: join(home, "agents") });
    } catch (err) {
      sessionRefusal = err instanceof Error ? err.message : String(err);
    }
    expect(sessionRefusal).toBeDefined();
    expect(sessionRefusal).toContain("missing provider.name");

    // ...and doctor reports the missing name as a failure that names the remedy.
    const check = subscriptionCheck();
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("provider.name is not declared");
    expect(check?.fix).toContain('add "name: <provider>" under "provider:"');
  });

  it("reports no provider-name failure for a config with no provider block", () => {
    writeAgentBobYaml("agent:\n  id: testbot\n  name: Testbot\n  role: builder-local\n");

    // bob#345's check is bounded to a DECLARED provider block: with no provider
    // block there is nothing to resolve, so the missing-provider-name failure
    // must not fire.
    const providerNameFailure = doctorChecks().find(
      (c) => c.status === "fail" && (c.detail ?? "").includes("provider.name is not declared"),
    );
    expect(providerNameFailure).toBeUndefined();
  });

  it("still runs the subscription check for a named provider, as before", () => {
    writeAgentBobYaml("provider:\n  name: openai-codex\n  model: gpt-5\n");
    const piAgent = join(home, "agents", "testbot", ".pi-agent");
    mkdirSync(piAgent, { recursive: true });
    writeFileSync(
      join(piAgent, "auth.json"),
      '{"openai-codex":{"type":"oauth","access":"a","refresh":"r","expires":123}}\n',
      { mode: 0o600 },
    );
    const check = subscriptionCheck();
    expect(check?.status).toBe("ok");
    expect(check?.detail).toContain("credential stored for openai-codex");
  });

  it.each(["azure", "typesafe"])(
    "fails a provider bob does not support (%s) with the remedy, as the session refuses it",
    (provider) => {
      writeAgentBobYaml(`provider:\n  name: ${provider}\n  model: m\n`);
      expect(() => resolveRunConfig({ name: "testbot", agentsRoot: join(home, "agents") })).toThrow(
        /does not support/,
      );
      const check = subscriptionCheck();
      expect(check?.status).toBe("fail");
      expect(check?.detail).toContain(`pi's "${provider}" provider, which bob does not support`);
      expect(check?.fix).toContain("choose another provider.name");
    },
  );
});
