import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readPrivateAnswers } from "../../src/shell/bob-yaml.js";
import { formatReport, runDoctor } from "../../src/shell/doctor.js";
import { Secret } from "../../src/shell/google-broker/keychain.js";
import {
  googlePolicyPath,
  readGooglePolicy,
  writeGooglePolicy,
} from "../../src/shell/google-broker/policy.js";
import { runGoogleSetup } from "../../src/shell/google-broker/setup.js";
import { MailConsumer, tpsMailStatsPath } from "../../src/shell/mail-consumer.js";
import { createPrivateAnswers } from "../../src/shell/private-answers.js";
import { resolveRunConfig } from "../../src/shell/run.js";
import { sessionModelLimits } from "../../src/shell/session.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";
import {
  keyResolver,
  mailRecord,
  signTestEnvelope,
  testKey,
  writeRecord,
} from "../capabilities/tps-mail/helpers.js";
import * as fake from "./google-fake-478.js";

// Build a complete-and-healthy agent layout for doctor to scan. Tests
// then delete/chmod individual pieces to drive specific failure paths.
function makeHealthyAgent(opts: { home: string; name: string }): {
  agentDir: string;
  flairKeysDir: string;
} {
  const agentDir = join(opts.home, "agents", opts.name);
  const flairKeysDir = join(opts.home, ".flair", "keys");
  mkdirSync(join(agentDir, "bin"), { recursive: true });
  mkdirSync(join(agentDir, ".pi-agent"), { recursive: true });
  mkdirSync(flairKeysDir, { recursive: true });
  mkdirSync(join(opts.home, ".tps", "mail", opts.name, "new"), { recursive: true });
  mkdirSync(join(opts.home, ".tps", "mail", opts.name, "cur"), { recursive: true });

  writeFileSync(join(agentDir, "soul.md"), "stub soul");
  // A healthy agent has a readable role + a tool allowlist: doctor FAILs a
  // missing policy now, so the healthy fixture must carry one (the reviewer
  // role allows `read`; ea/jarvis no longer do, bob#230).
  writeFileSync(
    join(agentDir, "bob.yaml"),
    [
      "agent:",
      "  id: testbot",
      "  name: Testbot",
      "  role: reviewer",
      "",
      "provider:",
      "  name: anthropic",
      "  model: claude-x",
      "  context_window: 262144",
      "",
      "tools:",
      "  allow:",
      "    - read",
      "",
    ].join("\n"),
  );

  const launcher = join(agentDir, "bin", opts.name);
  writeFileSync(launcher, "#!/bin/sh\necho ok\n");
  chmodSync(launcher, 0o755);

  const priv = join(flairKeysDir, `${opts.name}.key`);
  writeFileSync(priv, "stub private");
  chmodSync(priv, 0o600);
  writeFileSync(join(flairKeysDir, `${opts.name}.pub`), "stub public");

  const piAuth = join(agentDir, ".pi-agent", "auth.json");
  writeFileSync(piAuth, '{"anthropic": {"type": "api_key", "key": "x"}}');
  chmodSync(piAuth, 0o600);
  writeFileSync(join(agentDir, ".pi-agent", "models.json"), "{}");

  return { agentDir, flairKeysDir };
}

describe("runDoctor", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bob-doctor-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("judges a bob.yaml that is indented as a whole like the same file without that indentation (bob#602)", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    const path = join(agentDir, "bob.yaml");
    const plain = `${readFileSync(path, "utf8")}capabilities:\n  - web\n`;
    const checks = (text: string) => {
      writeFileSync(path, text);
      const roots = { agentsRoot: join(home, "agents"), homeDir: home };
      return runDoctor({ name: "testbot", ...roots, flairKeysDir: join(home, ".flair", "keys") })
        .checks;
    };
    const wanted = checks(plain);
    expect(wanted.find((c) => c.name === "tool allowlist")?.status).toBe("ok");
    expect(wanted.some((c) => c.name.startsWith("web"))).toBe(true);
    expect(checks(plain.replace(/^(?=.)/gm, "  "))).toEqual(wanted);

    const wrong = plain.replace("  context_window:", "  context_windw:");
    expect(wrong).not.toBe(plain);
    const line = wrong.split("\n").findIndex((l) => l.includes("context_windw")) + 1;
    const refused = checks(wrong);
    expect(refused.find((c) => c.name === "provider.context_window")?.detail).toContain(
      `line ${line}`,
    );
    expect(checks(wrong.replace(/^(?=.)/gm, "  "))).toEqual(refused);
  });

  it("all-green report for a healthy agent", () => {
    makeHealthyAgent({ home, name: "testbot" });
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    expect(report.summary.fail).toBe(0);
    expect(report.summary.warn).toBe(0);
    // skip is OK — pi auth/models may be absent for non-gateway providers
    expect(report.checks.some((c) => c.name === "soul.md" && c.status === "ok")).toBe(true);
    expect(report.checks.some((c) => c.name === "bob.yaml" && c.status === "ok")).toBe(true);
    expect(report.checks.some((c) => c.name === "launcher" && c.status === "ok")).toBe(true);
  });

  it("FAIL on missing agent dir — short-circuits subsequent checks", () => {
    const report = runDoctor({
      name: "ghostbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    expect(report.summary.fail).toBeGreaterThanOrEqual(1);
    // The host-level bun check runs before the layout, so the agent dir is the
    // LAST check: nothing after it ran.
    const last = report.checks[report.checks.length - 1];
    expect(last.name).toBe("agent dir");
    expect(last.status).toBe("fail");
    expect(last.fix).toMatch(/bob onboard/);
  });

  it("FAIL on missing launcher", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    rmSync(join(agentDir, "bin", "testbot"));
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const launcher = report.checks.find((c) => c.name === "launcher");
    expect(launcher?.status).toBe("fail");
    expect(launcher?.fix).toMatch(/bob onboard.*--force/);
  });

  it("FAIL on non-executable launcher", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    chmodSync(join(agentDir, "bin", "testbot"), 0o644);
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const launcher = report.checks.find((c) => c.name === "launcher");
    expect(launcher?.status).toBe("fail");
    expect(launcher?.fix).toMatch(/chmod \+x/);
  });

  it("WARN on private key mode != 0600", () => {
    makeHealthyAgent({ home, name: "testbot" });
    chmodSync(join(home, ".flair", "keys", "testbot.key"), 0o644);
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const key = report.checks.find((c) => c.name === "Ed25519 private key");
    expect(key?.status).toBe("warn");
    expect(key?.fix).toMatch(/chmod 600/);
  });

  it("SKIP on absent pi auth/models (legitimate for non-gateway providers)", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    rmSync(join(agentDir, ".pi-agent", "auth.json"));
    rmSync(join(agentDir, ".pi-agent", "models.json"));
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    expect(report.summary.fail).toBe(0);
    expect(report.checks.find((c) => c.name === "pi auth.json")?.status).toBe("skip");
    expect(report.checks.find((c) => c.name === "pi models.json")?.status).toBe("skip");
  });

  it("FAIL + fix on an unmapped tool name in bob.yaml", () => {
    // Existing agents' bob.yaml carry the pre-fix names (Bash, Read,
    // WebFetch, mcp__plugin_discord_discord__reply). pi ignores unknown tool
    // names silently, so doctor has to name them and the replacement.
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: ea",
        "",
        "tools:",
        "  allow:",
        "    - Bash",
        "    - flair_search",
        "    - mcp__plugin_discord_discord__reply",
        "",
      ].join("\n"),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const check = report.checks.find((c) => c.name === "tool allowlist");
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("Bash");
    expect(check?.detail).toContain("mcp__plugin_discord_discord__reply");
    expect(check?.fix).toContain("bash");
    expect(check?.fix).toContain("discord_reply");
  });

  it("FAIL when bob.yaml declares no tools: block at all", () => {
    // A missing policy is a FAIL, not "ok, pi's defaults apply": pi's defaults
    // are not a decision the config made, and a session on them holds whatever
    // pi ships.
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      ["agent:", "  id: testbot", "  role: ea", "", "provider:", "  name: anthropic", ""].join(
        "\n",
      ),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const check = report.checks.find((c) => c.name === "tool allowlist");
    expect(check?.status).toBe("fail");
    expect(check?.detail).toMatch(/no tools: block/);
    expect(check?.fix).toMatch(/allow/);
  });

  it("FAIL when bob.yaml widens the allowlist past the role", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: ea",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "    - bash",
        "",
      ].join("\n"),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const check = report.checks.find((c) => c.name === "tool allowlist");
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("bash");
    expect(check?.detail).toMatch(/role/);
  });

  it("FAIL when the agent's role does not exist, naming the role and the generic fix (bob#674)", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      readFileSync(join(agentDir, "bob.yaml"), "utf8").replace(
        "role: reviewer",
        "role: no-such-role",
      ),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const check = report.checks.find((c) => c.name === "tool allowlist");
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("unknown role: no-such-role");
    expect(check?.fix).toBe(
      "correct what the message names (the role is agent.role in bob.yaml), then run bob doctor again",
    );
  });

  it("OK on a bob.yaml whose tool allowlist is all real names the agent can have", () => {
    // `flair_search` is a real name AND this agent declares flair, so the
    // session would hold it (round 3 reports a capability tool whose
    // capability is not declared as a FAIL, so the OK case has to declare it).
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: reviewer",
        "",
        "provider:",
        "  name: anthropic",
        "  model: claude-x",
        "  context_window: 262144",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "    - flair_search",
        "",
        "capabilities:",
        "  - flair",
        "",
        "flair:",
        "  url: http://127.0.0.1:19926",
        "  agentId: testbot",
        "  keyFile: ~/.flair/keys/testbot.key",
        "",
      ].join("\n"),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    expect(report.checks.find((c) => c.name === "tool allowlist")?.status).toBe("ok");
    expect(report.summary.fail).toBe(0);
  });

  it("WARN when a resident agent's allowlist lists tools the resident policy drops", () => {
    // qa, not coder: the coder role grants tools.allowResidentShell, so its
    // allowlist is not dropped. The warning is for a role that does NOT grant
    // it while its resident allowlist still lists a shell tool.
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: qa",
        "",
        "resident: true",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "    - bash",
        "",
      ].join("\n"),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const check = report.checks.find((c) => c.name === "tool allowlist");
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("bash");
    // The grant lives in the ROLE, not in bob.yaml (round 3): bob.yaml may only
    // narrow the role, so an advice line telling the user to set
    // tools.allowResidentShell: true in bob.yaml would send them into a load
    // error. Name roles/<role>/role.json.
    expect(check?.fix).toContain("allowResidentShell");
    expect(check?.fix).toContain("roles/qa/role.json");
    expect(check?.fix).not.toMatch(/set tools\.allowResidentShell: true to keep them/);
  });

  it("FAIL — not WARN — when a resident agent trips both the drop and an undeclared capability tool", () => {
    // Both conditions at once: the resident policy drops `bash`, AND
    // `flair_search` needs a capability this agent does not declare. The
    // missing capability is the FAILURE — the session refuses it at load — so
    // it must not be buried under the resident warning, which is only advice.
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: qa",
        "",
        "resident: true",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "    - bash",
        "    - flair_search",
        "",
      ].join("\n"),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const check = report.checks.find((c) => c.name === "tool allowlist");
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("flair_search");
    expect(check?.detail).toContain("flair");
    expect(check?.fix).toContain("capabilities:");
  });

  it("does not require a capability for a tool bob.yaml removes (the session drops it first)", () => {
    // `flair_search` is allowlisted AND excluded: the session's audit skips a
    // name the denylist removes (absent on purpose), so doctor must not fail a
    // valid narrowed policy for a capability the agent does not need.
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: reviewer",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "    - flair_search",
        "  exclude:",
        "    - flair_search",
        "",
      ].join("\n"),
    );
    const report = runDoctor({ name: "testbot", agentsRoot: join(home, "agents") });
    const check = report.checks.find((c) => c.name === "tool allowlist");
    expect(check?.status).toBe("ok");
  });

  it("names the explicit bob.yaml denial in the resident-shell fix", () => {
    // The coder role GRANTS tools.allowResidentShell, so the resolver would keep
    // `bash` — except bob.yaml sets the flag `false`, which narrows the grant
    // away. Setting the role's grant to true would not restore the tools, so
    // the fix has to name the denial too.
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: coder",
        "",
        "resident: true",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "    - bash",
        "  allowResidentShell: false",
        "",
      ].join("\n"),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const check = report.checks.find((c) => c.name === "tool allowlist");
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("bash");
    expect(check?.fix).toContain("roles/coder/role.json");
    expect(check?.fix, "the bob.yaml denial is named").toContain("tools.allowResidentShell: false");
    expect(check?.fix).toContain("bob.yaml");
  });

  it("FAIL when an allowlisted capability tool's capability is not declared", () => {
    // A name can be real in bob's catalog and still not exist for THIS agent:
    // pi enables only what the loaded capabilities register, and a session
    // refuses such a name at load (round 3's audit). Doctor must not report OK
    // for a config whose next run fails.
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        `  role: ea`,
        "",
        "provider:",
        "  name: anthropic",
        "  model: claude-x",
        "",
        "tools:",
        "  allow:",
        "    - discord_reply",
        "",
        "capabilities:",
        "  - flair",
        "",
      ].join("\n"),
    );
    const report = runDoctor({ name: "testbot", agentsRoot: join(home, "agents") });
    const check = report.checks.find((c) => c.name === "tool allowlist");
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("discord_reply");
    expect(check?.detail).toContain("discord");
    expect(check?.fix).toContain("capabilities:");
  });

  it("OK when the capability an allowlisted tool needs IS declared", () => {
    // The flair capability is declared in the scaffold, so its tools are fine.
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: reviewer",
        "",
        "provider:",
        "  name: anthropic",
        "  model: claude-x",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "    - flair_search",
        "",
        "capabilities:",
        "  - flair",
        "",
      ].join("\n"),
    );
    const report = runDoctor({ name: "testbot", agentsRoot: join(home, "agents") });
    const check = report.checks.find((c) => c.name === "tool allowlist");
    expect(check?.status).toBe("ok");
  });

  it("WARNs when a resident agent holds read beside a chat capability (bob#230)", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: reviewer",
        "",
        "resident: true",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "",
        "capabilities:",
        "  - discord",
        "",
        "discord:",
        "  tokenFile: /tmp/bob-test.token",
        "  channelIds:",
        '    - "123"',
        "",
      ].join("\n"),
    );
    const report = runDoctor({ name: "testbot", agentsRoot: join(home, "agents") });
    const check = report.checks.find((c) => c.name === "tool allowlist");
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("read");
    expect(check?.detail).toContain("discord");
  });

  // bob#230: an inbound chat capability is served only by the persistent
  // runtime, which is resident by definition — so doctor judges a chat-facing
  // agent by the policy its service holds, `resident: true` or not.
  function chatAgentYaml(opts: { resident: boolean; tools: string[] }): string {
    return [
      "agent:",
      "  id: testbot",
      "  role: reviewer",
      "",
      ...(opts.resident ? ["resident: true", ""] : []),
      "tools:",
      "  allow:",
      ...opts.tools.map((t) => `    - ${t}`),
      "",
      "capabilities:",
      "  - discord",
      "",
      "discord:",
      "  tokenFile: /tmp/bob-test.token",
      "  channelIds:",
      '    - "123"',
      "",
    ].join("\n");
  }

  it("WARNs on read beside discord even WITHOUT `resident: true` (the persistent service) (bob#230)", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(join(agentDir, "bob.yaml"), chatAgentYaml({ resident: false, tools: ["read"] }));
    const report = runDoctor({ name: "testbot", agentsRoot: join(home, "agents") });
    const check = report.checks.find((c) => c.name === "tool allowlist");
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("persistent service");
    expect(check?.detail).toMatch(/holds read alongside an inbound chat capability \(discord\)/);
    expect(check?.fix).toContain("drop read from tools.allow");
  });

  it("reports BOTH the dropped writer tool and read-beside-discord when both apply (bob#230)", () => {
    for (const resident of [false, true]) {
      const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
      writeFileSync(
        join(agentDir, "bob.yaml"),
        chatAgentYaml({ resident, tools: ["read", "bash"] }),
      );
      const report = runDoctor({ name: "testbot", agentsRoot: join(home, "agents") });
      const check = report.checks.find((c) => c.name === "tool allowlist");
      expect(check?.status, `resident: ${resident}`).toBe("warn");
      // The dropped writer tool …
      expect(check?.detail, `resident: ${resident}`).toMatch(/drops bash, which the role allows/);
      expect(check?.fix).toContain("roles/reviewer/role.json");
      // … does not hide the read-and-chat warning.
      expect(check?.detail, `resident: ${resident}`).toMatch(
        /holds read alongside an inbound chat capability \(discord\)/,
      );
      expect(check?.fix).toContain("drop read from tools.allow");
    }
  });

  it("stays quiet when the resident agent does NOT allow read (bob#230)", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: ea",
        "",
        "resident: true",
        "",
        "tools:",
        "  allow:",
        "    - discord_reply",
        "",
        "capabilities:",
        "  - discord",
        "",
        "discord:",
        "  tokenFile: /tmp/bob-test.token",
        "  channelIds:",
        '    - "123"',
        "",
      ].join("\n"),
    );
    const report = runDoctor({ name: "testbot", agentsRoot: join(home, "agents") });
    expect(report.checks.find((c) => c.name === "tool allowlist")?.status).toBe("ok");
  });

  it("stays quiet when no chat capability is declared (bob#230)", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: reviewer",
        "",
        "resident: true",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "",
      ].join("\n"),
    );
    const report = runDoctor({ name: "testbot", agentsRoot: join(home, "agents") });
    expect(report.checks.find((c) => c.name === "tool allowlist")?.status).toBe("ok");
  });

  it("WARN on pi auth.json mode != 0600 (contains API key)", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    chmodSync(join(agentDir, ".pi-agent", "auth.json"), 0o644);
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const auth = report.checks.find((c) => c.name === "pi auth.json");
    expect(auth?.status).toBe("warn");
    expect(auth?.fix).toMatch(/chmod 600/);
  });

  it("WARN on missing TPS mail inbox", () => {
    makeHealthyAgent({ home, name: "testbot" });
    rmSync(join(home, ".tps", "mail", "testbot"), { recursive: true });
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const mail = report.checks.find((c) => c.name === "TPS mail inbox");
    expect(mail?.status).toBe("warn");
  });

  it("rejects path-traversal in name, and a name of 65 characters", () => {
    expect(() =>
      runDoctor({
        name: "../../etc",
        homeDir: home,
      }),
    ).toThrow(/invalid agent name/);
    expect(() => runDoctor({ name: "a".repeat(65), homeDir: home })).toThrow(/invalid agent name/);
  });

  it("counts mail items in new + cur", () => {
    makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(join(home, ".tps", "mail", "testbot", "new", "msg1.json"), "{}");
    writeFileSync(join(home, ".tps", "mail", "testbot", "cur", "msg2.json"), "{}");
    writeFileSync(join(home, ".tps", "mail", "testbot", "cur", "msg3.json"), "{}");
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const mail = report.checks.find((c) => c.name === "TPS mail inbox");
    expect(mail?.detail).toContain("new=1");
    expect(mail?.detail).toContain("cur=2");
  });

  // bob#225 (item 4): a session for bob.yaml's provider.model refuses to start
  // without provider.context_window (bob does not guess a window; a guess can
  // disagree with the server). Doctor reports it during doctor, with the exact line to add.
  it("OK when bob.yaml declares provider.model and provider.context_window", () => {
    makeHealthyAgent({ home, name: "testbot" });
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const c = report.checks.find((x) => x.name === "provider.context_window");
    expect(c?.status).toBe("ok");
    expect(c?.detail).toContain("262144");
    expect(c?.detail).toContain("claude-x");
  });

  it("FAIL when bob.yaml declares provider.model but no provider.context_window, naming the exact line to add", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: ea",
        "",
        "provider:",
        "  name: anthropic",
        "  model: claude-x",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "",
      ].join("\n"),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const c = report.checks.find((x) => x.name === "provider.context_window");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toMatch(/provider\.context_window is not declared/);
    expect(c?.detail).toContain("claude-x");
    expect(c?.detail).toMatch(/refuses to start/);
    // The remedy is the exact line to add, in this agent's bob.yaml.
    expect(c?.fix).toBe(
      `add "context_window: <tokens>" under "provider:" in ${join(agentDir, "bob.yaml")}`,
    );
    expect(report.summary.fail).toBeGreaterThanOrEqual(1);
  });

  it("SKIPs the window check when bob.yaml declares no provider.model to key it to", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      ["agent:", "  id: testbot", "  role: ea", "", "provider:", "  name: anthropic", ""].join(
        "\n",
      ),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const c = report.checks.find((x) => x.name === "provider.context_window");
    expect(c?.status).toBe("skip");
  });

  // provider.model is read the way the session resolver reads it (the scalar
  // text), not as a parsed YAML type: `model: 123` is the model "123".
  it("reads provider.model as the session resolver does: `model: 123` with no window FAILs, and a session refuses it", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: reviewer",
        "",
        "provider:",
        "  name: anthropic",
        "  model: 123",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "",
      ].join("\n"),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const c = report.checks.find((x) => x.name === "provider.context_window");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain("not declared for 123");
    expect(c?.fix).toBe(
      `add "context_window: <tokens>" under "provider:" in ${join(agentDir, "bob.yaml")}`,
    );

    // The resolver's outcome for the same file: model "123", and the session
    // refuses it for the undeclared window.
    const resolved = resolveRunConfig({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      hostRoot: join(home, ".bob", "host"),
    });
    expect(resolved.model).toBe("123");
    expect(() => sessionModelLimits(resolved.config)).toThrow(/without a declared context window/);
  });

  it("SKIPs, not OK, a declared window when bob.yaml declares no provider.model (the resolver refuses the missing model first)", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: reviewer",
        "",
        "provider:",
        "  name: anthropic",
        "  context_window: 262144",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "",
      ].join("\n"),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const c = report.checks.find((x) => x.name === "provider.context_window");
    expect(c?.status).toBe("skip");
    expect(c?.detail).toBe("no provider.model declared");

    expect(() =>
      resolveRunConfig({
        name: "testbot",
        agentsRoot: join(home, "agents"),
        hostRoot: join(home, ".bob", "host"),
      }),
    ).toThrow(/missing provider\.name and\/or provider\.model/);
  });

  it("FAILs, not SKIPs, when bob.yaml cannot be read, with a readable-file remedy", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    const yamlPath = join(agentDir, "bob.yaml");
    chmodSync(yamlPath, 0o000);
    try {
      const report = runDoctor({
        name: "testbot",
        agentsRoot: join(home, "agents"),
        flairKeysDir: join(home, ".flair", "keys"),
        homeDir: home,
      });
      const c = report.checks.find((x) => x.name === "provider.context_window");
      expect(c?.status).toBe("fail");
      expect(c?.detail).toContain(`${yamlPath} unreadable`);
      expect(c?.detail).toContain("the context window cannot be checked");
      expect(c?.fix).toBe(
        `make ${yamlPath} a regular file this user can read, then re-run bob doctor`,
      );
      // The bob.yaml file check stats the file and does not read it, so it
      // alone would not report this.
      expect(report.checks.find((x) => x.name === "bob.yaml")?.status).toBe("ok");
      expect(report.summary.fail).toBeGreaterThanOrEqual(1);
    } finally {
      chmodSync(yamlPath, 0o600);
    }
  });

  it("FAILs an unparseable provider: block before choosing a model or window outcome (no SKIP for the missing model)", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: reviewer",
        "",
        "provider:",
        "  name: anthropic",
        "  context_window: 262144",
        "  context_windw: 1",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "",
      ].join("\n"),
    );
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });
    const c = report.checks.find((x) => x.name === "provider.context_window");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain('unknown key "context_windw"');
    expect(c?.fix).toBe("fix the shape of the provider: block in bob.yaml");
  });
});

describe("formatReport", () => {
  it("renders an all-green report with 'All green.'", () => {
    const home = mkdtempSync(join(tmpdir(), "bob-doctor-fmt-"));
    try {
      makeHealthyAgent({ home, name: "testbot" });
      const report = runDoctor({
        name: "testbot",
        agentsRoot: join(home, "agents"),
        flairKeysDir: join(home, ".flair", "keys"),
        homeDir: home,
      });
      const out = formatReport(report);
      expect(out).toContain("[bob doctor testbot]");
      expect(out).toContain("All green.");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("includes 'FAILING' summary line when any check fails", () => {
    const home = mkdtempSync(join(tmpdir(), "bob-doctor-fmt-"));
    try {
      const report = runDoctor({
        name: "ghostbot",
        agentsRoot: join(home, "agents"),
        flairKeysDir: join(home, ".flair", "keys"),
        homeDir: home,
      });
      const out = formatReport(report);
      expect(out).toMatch(/FAILING/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// ─── tps-mail (bob#200 §6, §7; F2, F9, F10; #134) ───────────────────────────
//
// ACCEPTANCE (doctor half): "an empty allow-list makes the capability refuse
// to load, and doctor fails" — (d2).

// `tps mail --help` as a CLI that takes the reply contract prints it (the
// relevant lines of tpsdev-ai/cli main after #431), and as 0.7.0 prints it.
const TPS_MAIL_USAGE_WITH_CONTRACT = [
  "Usage:",
  "  tps mail send <agent> <message>   Send signed mail to a local or remote agent",
  "  tps mail send <agent> --stdin [--reply-to <messageId>]  Read the body from stdin; --reply-to threads it to a signed messageId",
  "  tps mail check [agent]             Read available messages (leases processing)",
  "",
].join("\n");
const TPS_MAIL_USAGE_070 = [
  "Usage:",
  "  tps mail send <agent> <message>   Send mail to a local or remote agent",
  "  tps mail check [agent]             Read available messages (leases processing)",
  "",
].join("\n");

describe("runDoctor — tps-mail", () => {
  let home: string;
  let pathDir: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bob-doctor-mail-"));
    makeHealthyAgent({ home, name: "testbot" });
    // A fake tps on a private PATH (never the real CLI), an office identity so
    // this host is a delivery target, and the tps-mail capability declared.
    pathDir = join(home, "bin");
    mkdirSync(pathDir, { recursive: true });
    fakeTps(TPS_MAIL_USAGE_WITH_CONTRACT);
    mkdirSync(join(home, ".tps", "identity"), { recursive: true });
    writeFileSync(join(home, ".tps", "identity", "host.seed"), "stub");
    writeYaml({});
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  // A fake tps on the private PATH: `tps mail --help` prints `usage` (from a
  // file, so no quoting is involved) and exits `code`; any other argv exits 0.
  function fakeTps(usage: string, code = 0, extra = "") {
    writeFileSync(join(pathDir, "tps-usage.txt"), usage);
    writeFileSync(
      join(pathDir, "tps"),
      `#!/bin/sh\n${extra}if [ "$1" = mail ] && [ "$2" = --help ]; then /bin/cat "${join(pathDir, "tps-usage.txt")}"; exit ${code}; fi\nexit 0\n`,
    );
    chmodSync(join(pathDir, "tps"), 0o755);
  }

  function writeYaml(o: {
    senders?: string[];
    flair?: boolean;
    capability?: boolean;
    legacy?: boolean;
  }) {
    const senders = o.senders ?? ["flint"];
    writeFileSync(
      join(home, "agents", "testbot", "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  role: reviewer",
        "",
        "provider:",
        "  name: anthropic",
        "  model: claude-x",
        "  context_window: 262144",
        "",
        ...(o.legacy ? ["channels:", "  tps_mail:", "    inbox: ~/.tps/mail/testbot", ""] : []),
        "tools:",
        "  allow:",
        "    - read",
        "",
        ...(o.capability === false ? [] : ["capabilities:", "  - tps-mail", ""]),
        ...(o.capability === false
          ? []
          : [
              "tps-mail:",
              "  inbox: ~/.tps/mail/testbot",
              "  senders:",
              ...senders.map((s) => `    - ${s}`),
              "",
            ]),
        ...(o.flair === false
          ? []
          : [
              "flair:",
              "  url: http://127.0.0.1:19926",
              "  agentId: testbot",
              "  keyFile: ~/.flair/keys/testbot.key",
              "",
            ]),
      ].join("\n"),
    );
  }

  const doctor = (pathEnv?: string) =>
    runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
      pathEnv: pathEnv ?? pathDir,
    });
  const check = (report: ReturnType<typeof runDoctor>, name: string) =>
    report.checks.find((c) => c.name === name);

  it("(d1) a configured tps-mail agent on a delivery target is green", () => {
    const report = doctor();
    expect(report.summary.fail).toBe(0);
    expect(check(report, "tps-mail config")?.detail).toContain("flint");
    expect(check(report, "tps-mail inbox")?.status).toBe("ok");
    expect(check(report, "tps-mail delivery")?.status).toBe("ok");
    expect(check(report, "tps-mail reply transport")?.detail).toBe(join(pathDir, "tps"));
    // The capability's own inbox check replaces the generic one.
    expect(check(report, "TPS mail inbox")).toBeUndefined();
  });

  it("(d2) FAILS on an empty senders allow-list", () => {
    writeYaml({ senders: [] });
    const report = doctor();
    const c = check(report, "tps-mail config");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toMatch(/\/senders/);
    expect(report.summary.fail).toBeGreaterThan(0);
  });

  it("(d3) FAILS on a channels.tps_mail nothing honours (the old onboard scaffold)", () => {
    writeYaml({ capability: false, legacy: true });
    const c = check(doctor(), "tps-mail");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain("looks mail-capable and is not");
  });

  it("(d4) FAILS when the inbox is missing", () => {
    rmSync(join(home, ".tps", "mail", "testbot"), { recursive: true });
    expect(check(doctor(), "tps-mail inbox")?.status).toBe("fail");
  });

  it("(d5) FAILS when this host is not a TPS delivery target (#134)", () => {
    rmSync(join(home, ".tps", "identity"), { recursive: true });
    const c = check(doctor(), "tps-mail delivery");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain("not a TPS delivery target");
  });

  it("a joined branch is a target; a stopped branch daemon WARNs", () => {
    rmSync(join(home, ".tps", "identity", "host.seed"));
    writeFileSync(join(home, ".tps", "identity", "host.json"), "{}");
    expect(check(doctor(), "tps-mail delivery")?.status).toBe("warn");
    writeFileSync(join(home, ".tps", "branch.pid"), String(process.pid));
    expect(check(doctor(), "tps-mail delivery")?.status).toBe("ok");
  });

  it("(d6) FAILS when the tps CLI is not on PATH, or the signing key is missing", () => {
    const noTps = doctor(join(home, "empty-path"));
    expect(check(noTps, "tps-mail reply transport")?.status).toBe("fail");
    // No CLI, nothing to probe: the transport failure is the report.
    expect(check(noTps, "tps-mail reply contract")).toBeUndefined();
    rmSync(join(home, ".flair", "keys", "testbot.key"));
    const c = check(doctor(), "tps-mail reply transport");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain("unsigned");
  });

  it("(d7) FAILS when the agent has no Flair identity to verify and sign with", () => {
    writeYaml({ flair: false });
    expect(check(doctor(), "tps-mail identity")?.status).toBe("fail");
  });

  it("(d8) surfaces refused counts per reason, dispatch failures and reply failures", () => {
    const refused = join(home, ".tps", "mail", "testbot", "refused");
    mkdirSync(refused, { recursive: true });
    writeFileSync(join(refused, "a.json"), "{}");
    writeFileSync(join(refused, "a.json.reason"), "reason: bad-signature\n");
    writeFileSync(join(refused, "b.json"), "{}");
    writeFileSync(join(refused, "b.json.reason"), "reason: sender-not-allowed\n");
    mkdirSync(join(home, ".bob"), { recursive: true });
    writeFileSync(
      join(home, ".bob", "testbot.tps-mail-stats.json"),
      JSON.stringify({
        replied: 3,
        noReply: 1,
        dispatchFailed: 2,
        timeouts: 1,
        replyFailed: { "cli-missing": 4 },
        verifyUnavailable: 0,
        markerFailed: 1,
      }),
    );
    const c = check(doctor(), "tps-mail activity");
    expect(c?.status).toBe("warn");
    expect(c?.detail).toContain("refused=2");
    expect(c?.detail).toContain("bad-signature=1");
    expect(c?.detail).toContain("sender-not-allowed=1");
    expect(c?.detail).toContain("dispatch failures=2 (timeouts 1)");
    expect(c?.detail).toContain("reply failures=4 (cli-missing=4)");
    expect(c?.detail).toContain("marker failures=1");
  });

  // Gauge round 6, blocker 1: doctor probes the ACTUAL replied/ directory — it
  // can sit on another filesystem than the inbox root. A replied/ that cannot
  // be opened for fsync (here: unreadable) fails, while the root is fine.
  it("(d9) FAILS when the replied/ directory itself cannot be fsynced, even though the inbox root can", () => {
    const replied = join(home, ".tps", "mail", "testbot", "replied");
    mkdirSync(replied, { recursive: true });
    chmodSync(replied, 0o000);
    try {
      const c = check(doctor(), "tps-mail inbox");
      expect(c?.status).toBe("fail");
      expect(c?.detail).toContain(`${replied}: cannot fsync the directory`);
    } finally {
      chmodSync(replied, 0o700);
    }
    expect(check(doctor(), "tps-mail inbox")?.detail).toContain("replied/ can fsync a directory");
  });

  // Round 7: doctor inspects the ACTUAL replied/ entry without following it.
  it("(d11) FAILS a replied/ that is a BROKEN symlink — never falls back to the healthy root", () => {
    const replied = join(home, ".tps", "mail", "testbot", "replied");
    symlinkSync(join(home, "no-such-dir"), replied);
    const c = check(doctor(), "tps-mail inbox");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain(`${replied}: cannot fsync the directory (a broken symlink)`);
  });

  it("(d12) FAILS a replied/ that is not a directory", () => {
    const replied = join(home, ".tps", "mail", "testbot", "replied");
    writeFileSync(replied, "a regular file");
    const c = check(doctor(), "tps-mail inbox");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain(`${replied}: cannot fsync the directory (not a directory)`);
  });

  // Round 7: an exhausted reap that fires AFTER stop() reaches doctor, which
  // reads the stats FILE.
  it("(d13) an exhausted reap after stop() is visible to doctor", async () => {
    const inbox = join(home, ".tps", "mail", "testbot");
    const flint = testKey();
    writeRecord(
      inbox,
      "1.json",
      mailRecord(
        signTestEnvelope({ from: "flint", to: "testbot", body: "x", messageId: "m-1" }, flint),
      ),
    );
    const launcher = join(home, "launcher");
    writeFileSync(
      launcher,
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"bobMailTurn":1,"outcome":"final","text":"ok"}'\nexit 0\n`,
    );
    chmodSync(launcher, 0o755);
    const consumer = new MailConsumer({
      name: "testbot",
      identity: "testbot",
      inboxRoot: inbox,
      senders: ["flint"],
      resolveKey: keyResolver({ flint }),
      launcherPath: launcher,
      lockFile: join(home, ".bob", "testbot.lock"),
      statsFile: tpsMailStatsPath(home, "testbot"),
      pollIntervalMs: 60_000,
      log: () => {},
      sendReply: async () => ({ ok: true }),
      turnRunner: {
        killGraceMs: 50,
        reapLimitMs: 150,
        groupOps: { exists: () => true, signal: () => {} }, // a group that never goes away
      },
    });
    consumer.start();
    await consumer.poll();
    await consumer.stop(); // its last stats write happens BEFORE the reap gives up
    const deadline = Date.now() + 3000;
    while (consumer.stats.reapExhausted === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(consumer.stats.reapExhausted).toBe(1);
    expect(check(doctor(), "tps-mail activity")?.detail).toContain("reap exhausted=1");
  }, 10_000);

  it("(d10) surfaces mail HELD for inspection, marker read failures and an exhausted reap", () => {
    const heldDir = join(home, ".tps", "mail", "testbot", "held");
    mkdirSync(heldDir, { recursive: true });
    writeFileSync(join(heldDir, "h.json"), "{}");
    writeFileSync(join(heldDir, "h.json.reason"), "reason: marker-malformed\n");
    mkdirSync(join(home, ".bob"), { recursive: true });
    writeFileSync(
      join(home, ".bob", "testbot.tps-mail-stats.json"),
      JSON.stringify({
        markerReadFailed: 2,
        reapExhausted: 1,
        resultCollectedAfterReapExhausted: 1,
      }),
    );
    const c = check(doctor(), "tps-mail activity");
    expect(c?.status).toBe("warn");
    expect(c?.detail).toContain("held for inspection=1 (marker-malformed=1)");
    expect(c?.detail).toContain("marker read failures=2");
    expect(c?.detail).toContain("reap exhausted=1");
    expect(c?.detail).toContain("result collected after reap exhaustion=1");
  });

  // The reply contract (tpsdev-ai/cli#431): bob replies with `tps mail send
  // <to> --stdin --reply-to <messageId>`, so doctor asks the tps on PATH
  // whether it takes that. Every unknown answer FAILS; none passes.
  it("(rc1) a tps whose mail usage names --stdin and --reply-to passes", () => {
    const report = doctor();
    const c = check(report, "tps-mail reply contract");
    expect(c?.status).toBe("ok");
    expect(c?.detail).toBe(`${join(pathDir, "tps")} takes 'mail send --stdin --reply-to'`);
    expect(report.summary.fail).toBe(0);
  });

  it("(rc2) a 0.7.0-shaped tps (no --stdin, no --reply-to) FAILS naming both flags and the remedy", () => {
    fakeTps(TPS_MAIL_USAGE_070);
    const report = doctor();
    const c = check(report, "tps-mail reply contract");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain("names no --stdin or --reply-to");
    expect(c?.detail).toContain("every reply would fail closed");
    expect(c?.fix).toContain("tpsdev-ai/cli#431");
    expect(report.summary.fail).toBeGreaterThan(0);
    // The CLI and the key are there: only the contract fails.
    expect(check(report, "tps-mail reply transport")?.status).toBe("ok");
  });

  it("(rc3) a usage naming only --stdin FAILS naming --reply-to", () => {
    fakeTps("  tps mail send <agent> --stdin   Read the body from stdin\n");
    const c = check(doctor(), "tps-mail reply contract");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain("names no --reply-to");
  });

  it("(rc4) a probe that exits non-zero FAILS, even when its output names both flags", () => {
    fakeTps(TPS_MAIL_USAGE_WITH_CONTRACT, 3);
    const c = check(doctor(), "tps-mail reply contract");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain("exited 3");
  });

  it("(rc5) a probe past its timeout is killed and FAILS", () => {
    fakeTps(TPS_MAIL_USAGE_WITH_CONTRACT, 0, "exec /bin/sleep 30\n");
    const started = Date.now();
    const report = runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
      pathEnv: pathDir,
      tpsProbeTimeoutMs: 300,
    });
    expect(Date.now() - started).toBeLessThan(10_000);
    const c = check(report, "tps-mail reply contract");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain("did not finish within 300ms");
  }, 15_000);

  it("(rc6) a probe that cannot start FAILS instead of throwing", () => {
    writeFileSync(join(pathDir, "tps"), "#!/nonexistent/interpreter\n");
    chmodSync(join(pathDir, "tps"), 0o755);
    const c = check(doctor(), "tps-mail reply contract");
    expect(c?.status).toBe("fail");
    expect(c?.detail).toContain("could not be run");
  });

  it("(rc7) the probe gets PATH and HOME only — no ambient variable reaches it", () => {
    const envOut = join(home, "probe-env.txt");
    fakeTps(TPS_MAIL_USAGE_WITH_CONTRACT, 0, `/usr/bin/env > "${envOut}"\n`);
    process.env.BOB_DOCTOR_PROBE_SENTINEL = "ambient";
    try {
      expect(check(doctor(), "tps-mail reply contract")?.status).toBe("ok");
    } finally {
      delete process.env.BOB_DOCTOR_PROBE_SENTINEL;
    }
    const seen = readFileSync(envOut, "utf8");
    expect(seen).toContain(`HOME=${home}\n`);
    expect(seen).toContain(`PATH=${pathDir}\n`);
    expect(seen).not.toContain("BOB_DOCTOR_PROBE_SENTINEL");
  });
});

describe("runDoctor — provider refusal (#579 slice 4)", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bob-doctor-refusal-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const report = () =>
    runDoctor({
      name: "testbot",
      agentsRoot: join(home, "agents"),
      flairKeysDir: join(home, ".flair", "keys"),
      homeDir: home,
    });

  const SINCE = "2026-12-22T12:00:00.000Z";
  // doctor compares the next try with the real clock: keep both ahead of it.
  const SOON = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const LATER = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();

  function row(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      provider: "anthropic",
      model: "claude-x",
      class: "limit",
      since: SINCE,
      resetsAt: SOON,
      nextTry: LATER,
      tries: 1,
      ...over,
    };
  }

  function writeEpisode(agentDir: string, refusals: unknown[], everyRefused?: string): void {
    writeFileSync(
      join(agentDir, "provider-refusal.json"),
      JSON.stringify({ version: 2, refusals, ...(everyRefused ? { everyRefused } : {}) }),
    );
  }

  function withFallback(agentDir: string): void {
    writeFileSync(
      join(agentDir, "bob.yaml"),
      [
        "agent:",
        "  id: testbot",
        "  name: Testbot",
        "  role: reviewer",
        "",
        "provider:",
        "  name: anthropic",
        "  model: claude-x",
        "  context_window: 262144",
        "  fallbacks:",
        "    - name: provider-b",
        "      model: model-b",
        "      context_window: 65536",
        "",
        "tools:",
        "  allow:",
        "    - read",
        "",
      ].join("\n"),
    );
  }

  it("is OK with none recorded when there is no file", () => {
    makeHealthyAgent({ home, name: "testbot" });
    const check = report().checks.find((c) => c.name === "provider refusal");
    expect(check?.status).toBe("ok");
    expect(check?.detail).toBe("none recorded");
  });

  it("lists one refused provider of two and names the next turn", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    withFallback(agentDir);
    writeEpisode(agentDir, [row()]);
    const check = report().checks.find((c) => c.name === "provider refusal");
    expect(check?.status).toBe("warn");
    expect(check?.detail).toBe(
      `anthropic/claude-x: limit since ${SINCE}, resets ${SOON}, next try ${LATER}; next turn: provider-b/model-b`,
    );
    expect(check?.fix).toBe(
      "a refused provider that bob.yaml lists can take channel and scheduled turns again from its next try on",
    );
  });

  it("says when no provider can take the next turn", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    withFallback(agentDir);
    writeEpisode(
      agentDir,
      [
        row(),
        row({ provider: "provider-b", model: "model-b", class: "down", resetsAt: undefined }),
      ],
      SINCE,
    );
    const check = report().checks.find((c) => c.name === "provider refusal");
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("no provider can take the next turn");
    expect(check?.detail).toContain("provider-b/model-b: down");
  });

  it("names no next try for an agent with one provider: bob asks it on every turn", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeEpisode(agentDir, [row()]);
    const check = report().checks.find((c) => c.name === "provider refusal");
    expect(check?.detail).toBe(`anthropic/claude-x: limit since ${SINCE}, resets ${SOON}`);
    expect(check?.fix).toBe("bob tries the provider again at the next turn");
  });

  it("marks a record bob.yaml no longer lists, and names the restart that drops it", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    const gone = row({ provider: "provider-z", model: "model-z" });
    const payment = { class: "payment", resetsAt: undefined };
    const restart =
      "restart the agent: a start drops the record of a provider that bob.yaml does not list";
    const billing = "check the billing of the provider account";
    const look = (rows: Parameters<typeof writeEpisode>[1]) => {
      writeEpisode(agentDir, rows);
      return report().checks.find((c) => c.name === "provider refusal");
    };
    const check = look([gone]);
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("provider-z/model-z: limit");
    expect(check?.detail).toContain("(not listed in bob.yaml)");
    expect(check?.fix).toBe(restart);
    // The bill of an account that the agent no longer uses is not the remedy.
    expect(look([{ ...gone, ...payment }])?.fix).toBe(restart);
    expect(look([row(), gone])?.fix).toBe(restart);
    expect(look([row(payment), gone])?.fix).toBe(billing);
    withFallback(agentDir);
    expect(look([row(), gone])?.fix).toBe(restart);
  });

  it("names no restart for another model of a listed provider: with --model a start keeps its record", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    const fix = (over: Record<string, unknown>) => {
      writeEpisode(agentDir, [row({ model: "claude-y", ...over })]);
      return report().checks.find((c) => c.name === "provider refusal")?.fix;
    };
    const payment = { class: "payment", resetsAt: undefined };
    expect(fix({})).toBe("bob tries the provider again at the next turn");
    expect(fix(payment)).toBe("check the billing of the provider account");
    withFallback(agentDir);
    expect(fix({})).toBe(
      "a refused provider that bob.yaml lists can take channel and scheduled turns again from its next try on",
    );
    expect(fix(payment)).toBe("check the billing of the provider account");
  });

  it("names no next turn when bob.yaml does not say which providers there are", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeEpisode(agentDir, [row()]);
    const path = join(agentDir, "bob.yaml");
    const agent = "agent:\n  id: testbot\n";
    for (const text of [
      agent,
      `${agent}provider:\n  name: anthropic\n`,
      `${agent}provider:\n  model: claude-x\n`,
      undefined,
    ]) {
      if (text === undefined) rmSync(path);
      else writeFileSync(path, text);
      const check = report().checks.find((c) => c.name === "provider refusal");
      expect(check?.detail, text).toBe(
        `anthropic/claude-x: limit since ${SINCE}, resets ${SOON}, next try ${LATER}`,
      );
      expect(check?.fix, text).toBe(
        "correct bob.yaml first: this check cannot read there which providers the agent has",
      );
    }
    // Also for a payment refusal: the list says whether the agent still uses that account.
    writeEpisode(agentDir, [row({ class: "payment", resetsAt: undefined })]);
    expect(report().checks.find((c) => c.name === "provider refusal")?.fix).toStartWith(
      "correct bob.yaml first",
    );
  });

  it("names the billing fix for a payment refusal", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    writeEpisode(agentDir, [row({ class: "payment", resetsAt: undefined })]);
    const check = report().checks.find((c) => c.name === "provider refusal");
    expect(check?.status).toBe("warn");
    expect(check?.detail).toBe(`anthropic/claude-x: payment since ${SINCE}`);
    expect(check?.fix).toBe("check the billing of the provider account");
  });

  it("warns on an unreadable file and never prints its content", () => {
    const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
    const path = join(agentDir, "provider-refusal.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        provider: "provider-a",
        model: "secret\u0001model",
        class: "limit",
        since: SINCE,
      }),
    );
    const r = report();
    const check = r.checks.find((c) => c.name === "provider refusal");
    expect(check?.status).toBe("warn");
    expect(check?.fix).toBe(`remove ${path}`);
    const out = formatReport(r);
    expect(out).not.toContain("secret");
    expect(out).not.toContain("\u0001");
  });

  // In a child process with a limit: a read of the pipe would wait for ever.
  it.each(["folder", "named pipe"])(
    "warns on a provider-refusal.json that is a %s, and ends",
    (what) => {
      const { agentDir } = makeHealthyAgent({ home, name: "testbot" });
      const path = join(agentDir, "provider-refusal.json");
      if (what === "folder") mkdirSync(path);
      else expect(spawnSync("mkfifo", [path], { timeout: 10_000 }).status).toBe(0);
      const opts = {
        name: "testbot",
        agentsRoot: join(home, "agents"),
        flairKeysDir: join(home, ".flair", "keys"),
        homeDir: home,
      };
      const probe = join(home, "doctor-probe-refusal.ts");
      const doctor = fileURLToPath(new URL("../../src/shell/doctor.ts", import.meta.url));
      writeFileSync(
        probe,
        `import { runDoctor } from ${JSON.stringify(doctor)};
const { checks } = runDoctor(${JSON.stringify(opts)});
console.log(JSON.stringify(checks.find((c) => c.name === "provider refusal")));
`,
      );
      const run = spawnSync(process.execPath, [probe], {
        encoding: "utf8",
        timeout: 10_000,
        killSignal: "SIGKILL",
      });
      expect([run.status, run.signal, run.stderr]).toEqual([0, null, ""]);
      expect(JSON.parse(run.stdout)).toEqual({
        name: "provider refusal",
        status: "warn",
        detail: `${path} is unreadable`,
        fix: `remove ${path}`,
      });
    },
    20_000,
  );
});

// bob#478: one row for each state of the answers of `bob talk`. `start` is
// "no grant" without a policy, "on" when createPrivateAnswers accepts the settings and
// the policy, else the error of the step that refused.
describe("private answers check (bob#478)", () => {
  const OWNER = "owner-a@example.com";
  const BLOCK = `private_answers:
  model: local-a
  context_window: 16384
  time_zone: America/Chicago
  calendars:
    personal: ${OWNER}
    family: ${fake.SHARED_CALENDAR}
`;
  const SETUP =
    "'bob google setup --agent agent-a --grant <file>' or, on your own computer, 'bob talk --ssh <login>'";
  const REVOKE = "'bob google revoke --agent agent-a'";
  const YAML_FIX = "correct what the message names";
  const OFF = "bob: private answers are off: ";
  const SET_UP = "set up; doctor checked local files only, bob talk uses the model and Google";
  // The messages the start gives, which doctor repeats.
  const FORM =
    'bob.yaml "private_answers:" block, line 18: "time_zone" must be an IANA name (for example America/Chicago).';
  const FIT =
    'bob.yaml "private_answers:" block: "calendars" must give one name to each calendar the Google grant shares, and to no other.';
  const NOT_JSON =
    'bob: the Google policy for "agent-a" at ~/.bob/host/google/agent-a/policy.json is not JSON; refusing. Restore the file, or run bob google revoke and remove the file only when that says so.';
  const UNKNOWN_KEY =
    'bob: the Google policy for "agent-a" at ~/.bob/host/google/agent-a/policy.json is malformed (the policy has an unknown key; it may hold version, status, agent, account, operations, calendars, labels, fields, revision, limits, lanModelPins); refusing. Restore the file, or run bob google revoke and remove the file only when that says so.';
  const WRONG_ROLE =
    'bob: the Google policy for "agent-a" at ~/.bob/host/google/agent-a/policy.json is malformed (a share calendar entry must be reader); refusing. Restore the file, or run bob google revoke and remove the file only when that says so.';
  const POLICY_FIX = `do what the message says; the revoke command is ${REVOKE}. Once the file may be removed and the revoke is complete, run 'bob google setup --agent agent-a --grant <file>' on macOS with a usable login keychain or, on your own computer, 'bob talk --ssh <login>'`;
  interface Row {
    block?: string;
    /** What the policy says instead of the set-up one's values, its raw text, or no policy. */
    policy?: object | string | null;
    /** The token that the policy file holds; left out for a grant that keeps its tokens in the keychain. */
    token?: string;
    capabilities?: string;
    line?: { status: string; detail: string; fix?: string };
    start: string;
  }
  const GONE =
    'bob.yaml "private_answers:" block, line 22: "receipts_identity" is not a setting any more: bob writes its receipts into the audit trail. Take the line out.';
  const FILE_TOKEN = "1//refresh-in-the-file";
  const STATES: Record<string, Row> = {
    "no block and no policy": { block: "", policy: null, start: "no grant" },
    "a block without a policy": {
      policy: null,
      line: { status: "skip", detail: `off: the agent has no Google policy; ${SETUP} can add it` },
      start: "no grant",
    },
    "a policy without a block": {
      block: "",
      line: {
        status: "skip",
        detail: "off: bob.yaml has no private_answers block; add one to turn them on",
      },
      start: `${OFF}bob.yaml has no private_answers block`,
    },
    "a setting with a wrong form": {
      block: BLOCK.replace("America/Chicago", OWNER),
      line: { status: "fail", detail: FORM, fix: YAML_FIX },
      start: FORM,
    },
    "a setting that does not fit the grant": {
      block: BLOCK.replace(/ {4}family.*\n/, ""),
      line: { status: "fail", detail: FIT, fix: YAML_FIX },
      start: FIT,
    },
    "a policy that is not JSON": {
      policy: `{"account":"${fake.ACCOUNT}"`,
      line: {
        status: "fail",
        detail: NOT_JSON,
        fix: POLICY_FIX,
      },
      start: NOT_JSON,
    },
    "a policy with a key it may not hold": {
      policy: JSON.stringify({ version: 4, [OWNER]: true }),
      line: { status: "fail", detail: UNKNOWN_KEY, fix: POLICY_FIX },
      start: UNKNOWN_KEY,
    },
    "a policy with a private value in the place of a calendar role": {
      policy: JSON.stringify({
        ...fake.basePolicy(),
        calendars: [{ id: OWNER, role: "share", accessRole: OWNER, deleted: false }],
      }),
      line: { status: "fail", detail: WRONG_ROLE, fix: POLICY_FIX },
      start: WRONG_ROLE,
    },
    "a revoked grant": {
      policy: { status: "revoked" },
      line: {
        status: "fail",
        detail: "the Google grant is revoked",
        fix: `run ${SETUP}`,
      },
      start: `${OFF}the Google grant is not active`,
    },
    "a half revoked grant": {
      policy: { status: "revoking" },
      line: {
        status: "fail",
        detail: "the Google grant is revoking",
        fix: `run ${REVOKE} until it says revoked, then ${SETUP}`,
      },
      start: `${OFF}the Google grant is not active`,
    },
    "a grant that can look nothing up": {
      policy: { operations: ["messages.get"] },
      line: {
        status: "fail",
        detail:
          "the Google grant allows neither events.list nor messages.list with messages.get, so there is nothing to look up",
        fix: `run ${REVOKE} until it says revoked, add the operations to the grant, run ${SETUP}`,
      },
      start: "on",
    },
    "a grant that can look nothing up, with a model file that is not there": {
      block: `${BLOCK}  server:\n    program: /bin/sh\n    model_file: /nowhere/model.gguf\n`,
      policy: { operations: ["messages.get"] },
      line: {
        status: "fail",
        detail:
          "the Google grant allows neither events.list nor messages.list with messages.get, so there is nothing to look up",
        fix: `run ${REVOKE} until it says revoked, add the operations to the grant, run ${SETUP}`,
      },
      start: "on",
    },
    "a grant with mail and no calendar list": {
      policy: { operations: ["messages.list", "messages.get"] },
      line: { status: "ok", detail: SET_UP },
      start: "on",
    },
    "an agent without discord": {
      capabilities: "[tps-mail]",
      line: { status: "ok", detail: SET_UP },
      start: "on",
    },
    "a receipts_identity line": {
      block: `${BLOCK}  receipts_identity: receipts-a\n`,
      line: { status: "fail", detail: GONE, fix: YAML_FIX },
      start: GONE,
    },
    "a model program that may not be run": {
      block: `${BLOCK}  server:\n    program: /etc/hosts\n    model_file: /etc/hosts\n`,
      line: {
        status: "fail",
        detail:
          'private_answers.server: the file of "program" is not there, or this account may not use it',
        fix: "correct the path in bob.yaml or the file",
      },
      start: "on",
    },
    "a model file that is not there": {
      block: `${BLOCK}  server:\n    program: /bin/sh\n    model_file: /nowhere/model.gguf\n`,
      line: {
        status: "fail",
        detail:
          'private_answers.server: the file of "model_file" is not there, or this account may not use it',
        fix: "correct the path in bob.yaml or the file",
      },
      start: "on",
    },
    "a model program and a model file that are not there": {
      block: `${BLOCK}  server:\n    program: /nowhere/program\n    model_file: /nowhere/model.gguf\n`,
      line: {
        status: "fail",
        detail:
          'private_answers.server: the file of "program" is not there, or this account may not use it',
        fix: "correct the path in bob.yaml or the file",
      },
      start: "on",
    },
    "a folder in place of the model program": {
      block: `${BLOCK}  server:\n    program: /bin\n    model_file: /etc/hosts\n`,
      line: {
        status: "fail",
        detail:
          'private_answers.server: the file of "program" is not there, or this account may not use it',
        fix: "correct the path in bob.yaml or the file",
      },
      start: "on",
    },
    "a folder in place of the model file": {
      block: `${BLOCK}  server:\n    program: /bin/sh\n    model_file: /etc\n`,
      line: {
        status: "fail",
        detail:
          'private_answers.server: the file of "model_file" is not there, or this account may not use it',
        fix: "correct the path in bob.yaml or the file",
      },
      start: "on",
    },
    "a model program that is not there, without a policy": {
      block: `${BLOCK}  server:\n    program: /nowhere/program\n    model_file: /etc/hosts\n`,
      policy: null,
      line: { status: "skip", detail: `off: the agent has no Google policy; ${SETUP} can add it` },
      start: "no grant",
    },
    "a model file that this account may not read": {
      block: `${BLOCK}  server:\n    program: /bin/sh\n    model_file: HOME/locked.gguf\n`,
      line: {
        status: "fail",
        detail:
          'private_answers.server: the file of "model_file" is not there, or this account may not use it',
        fix: "correct the path in bob.yaml or the file",
      },
      start: "on",
    },
    "a model program and its file": {
      block: `${BLOCK}  server:\n    program: /bin/sh\n    model_file: /etc/hosts\n`,
      line: { status: "ok", detail: SET_UP },
      start: "on",
    },
    "everything present": { line: { status: "ok", detail: SET_UP }, start: "on" },
    "everything present, the token in the policy file": {
      token: FILE_TOKEN,
      line: { status: "ok", detail: SET_UP },
      start: "on",
    },
  };

  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bob-doctor-answers-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  /** The report on an agent in this state, and the result of those steps. */
  function look({ block = BLOCK, policy, token, capabilities = "[discord, tps-mail]" }: Row) {
    const { agentDir, flairKeysDir } = makeHealthyAgent({ home, name: fake.AGENT });
    const healthy = readFileSync(join(agentDir, "bob.yaml"), "utf8");
    // The tps-mail checks end the report, so the line has to come before them.
    const yaml = `${healthy}capabilities: ${capabilities}\n${block.replace("HOME", home)}`;
    if (block.includes("HOME")) writeFileSync(join(home, "locked.gguf"), "", { mode: 0o000 });
    writeFileSync(join(agentDir, "bob.yaml"), yaml);
    const hostRoot = join(home, ".bob", "host");
    const shared = [OWNER, fake.SHARED_CALENDAR].map((id) => {
      return { id, role: "share", accessRole: "reader", deleted: false };
    });
    const over = typeof policy === "string" ? {} : policy;
    if (policy !== null) {
      const refreshToken = token === undefined ? undefined : new Secret(token);
      writeGooglePolicy(hostRoot, fake.basePolicy({ calendars: shared, ...over }), refreshToken);
    }
    if (typeof policy === "string") writeFileSync(googlePolicyPath(hostRoot, fake.AGENT), policy);
    let start = "no grant";
    try {
      const settings = readPrivateAnswers(yaml);
      const google = { hostRoot, agent: fake.AGENT };
      const granted = readGooglePolicy(hostRoot, fake.AGENT);
      if (granted !== undefined) {
        createPrivateAnswers({
          google,
          granted,
          settings,
          trail: new TrailRecorder({ agent: fake.AGENT, home }),
        });
        start = "on";
      }
    } catch (err) {
      start = (err as Error).message;
    }
    const dirs = { agentsRoot: join(home, "agents"), flairKeysDir, homeDir: home, pathEnv: home };
    const report = runDoctor({ name: fake.AGENT, ...dirs });
    return { report, start: start.replaceAll(home, "~") };
  }

  for (const [state, row] of Object.entries(STATES)) {
    // The root account may read this file, too.
    const rooted = process.getuid?.() === 0 && row.block?.includes("HOME");
    it.skipIf(rooted === true)(`reports ${state} as ${row.line?.status ?? "no line"}`, () => {
      const { report, start } = look(row);
      const lines = report.checks.filter((c) => c.name === "private answers");
      const expected = row.line ? [{ name: "private answers", ...row.line }] : [];
      expect(JSON.parse(JSON.stringify(lines).replaceAll(home, "~"))).toEqual(expected);
      expect(start).toBe(row.start);
    });
  }

  it("an agent whose bob.yaml has a receipts_identity line does not start", () => {
    const start = (row: Row) => {
      look({ ...row, capabilities: "[]" });
      const agentsRoot = join(home, "agents");
      return resolveRunConfig({
        name: fake.AGENT,
        agentsRoot,
        hostRoot: join(home, ".bob", "host"),
      });
    };
    expect(() => start(STATES["a receipts_identity line"] as Row)).toThrow(GONE);
    expect(start(STATES["everything present"] as Row).privateAnswers?.model).toBe("local-a");
  });

  it("docs/private-answers.md: setup accepts the grant request, and the settings fit it", async () => {
    const page = readFileSync(join(import.meta.dir, "../../docs/private-answers.md"), "utf8");
    const example = (language: string) =>
      page.match(new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\`\`\``))?.[1] ?? "";
    const hostRoot = join(home, ".bob", "host");
    const grantPath = join(home, "grant.json");
    writeFileSync(grantPath, example("json"));
    const lines: string[] = [];
    // Setup reads the grant request first; it stops at the OAuth client, which is not there.
    await runGoogleSetup({
      hostRoot,
      agent: "agent-a",
      grantPath,
      out: (line) => lines.push(line),
    } as never);
    expect(lines).toContain(
      "setup refused: GOOGLE_CLIENT_INVALID: the OAuth client file is missing or invalid",
    );

    const grant = JSON.parse(example("json"));
    const calendars = grant.calendars.map((entry: object) => {
      return { ...entry, accessRole: "reader", deleted: false };
    });
    const granted = { ...grant, version: 4, status: "active", revision: 1, calendars };
    writeGooglePolicy(hostRoot, granted);
    const google = { hostRoot, agent: "agent-a" };
    const settings = readPrivateAnswers(example("yaml"));
    expect(
      createPrivateAnswers({
        google,
        granted,
        settings,
        trail: new TrailRecorder({ agent: "agent-a", home }),
      }),
    ).toBeFunction();
  });

  it("prints no calendar id, account or key in any of these states", () => {
    for (const [state, row] of Object.entries(STATES)) {
      const output = formatReport(look(row).report);
      for (const value of [OWNER, fake.SHARED_CALENDAR, fake.ACCOUNT, FILE_TOKEN]) {
        expect(output.includes(value), state).toBe(false);
      }
      rmSync(home, { recursive: true, force: true });
    }
  });
});
