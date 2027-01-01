import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readCapabilities } from "../../src/shell/bob-yaml.js";
import { initAgent, stampedToolAllowlist } from "../../src/shell/init.js";
import { loadRole } from "../../src/shell/role-loader.js";
import { createPiRunSession, resolveRunConfig } from "../../src/shell/run.js";
import { knownToolNames } from "../../src/shell/tool-allowlist.js";

// Pull the `tools:` block's list out of a generated bob.yaml. Deliberately
// hand-parsed (same shape `bob init` emits) so the test does not depend on the
// reader it is checking.
function toolsAllowFromYaml(yaml: string): string[] {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((l) => /^tools\s*:/.test(l));
  if (start < 0) return [];
  const names: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^[A-Za-z0-9_-]+\s*:/.test(line)) break;
    const m = line.match(/^\s+-\s+(.*)$/);
    if (m) names.push(m[1].trim());
  }
  return names;
}

// Every name a shipped role may allow: pi's lowercase built-ins plus the tool
// names the blessed capabilities actually register. A name outside this set is
// a load error (see tool-allowlist.ts), so a shipped role must not carry one.
const REAL_TOOL_NAMES = new Set([
  "read",
  "bash",
  "edit",
  "replace_lines",
  "write",
  "grep",
  "find",
  "ls",
  "powershell",
  "bob_fixture_noop",
  "discord_fetch",
  "discord_react",
  "discord_reply",
  "flair_get",
  "flair_list",
  "flair_search",
  "flair_write",
  "observatory_report",
]);

describe("initAgent", () => {
  let tmpRoot: string;
  let keysRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "bob-init-"));
    keysRoot = mkdtempSync(join(tmpdir(), "bob-keys-"));
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
    rmSync(keysRoot, { recursive: true, force: true });
  });

  // Shared default opts — every test routes Flair keys into a temp dir
  // so we never touch ~/.flair/keys/. Tests that need to vary something
  // override via spread.
  const baseOpts = () => ({
    name: "testbot",
    role: "ea" as const,
    provider: "ollama-cloud",
    model: "kimi-k2.6",
    contextWindow: 262_144,
    agentsRoot: tmpRoot,
    flairKeysDir: keysRoot,
  });

  it("creates the full directory tree", () => {
    const res = initAgent(baseOpts());
    expect(res.agentDir).toBe(join(tmpRoot, "testbot"));
    expect(existsSync(join(res.agentDir, "bin"))).toBe(true);
    expect(existsSync(join(res.agentDir, "work"))).toBe(true);
    expect(existsSync(join(res.agentDir, "memory"))).toBe(true);
    expect(existsSync(join(res.agentDir, ".pi-agent"))).toBe(true);
  });

  it("writes soul.md from the role template", () => {
    const res = initAgent(baseOpts());
    const soul = readFileSync(join(res.agentDir, "soul.md"), "utf8");
    expect(soul).toContain("EA");
    expect(soul.length).toBeGreaterThan(500);
  });

  it("stamps agent identity (name/id/role) at the top of soul.md (#89)", () => {
    // --no-interactive agents get no hiring interview — soul.md is the only
    // thing the launcher feeds the model, so the identity must be IN it.
    const res = initAgent(baseOpts());
    const soul = readFileSync(join(res.agentDir, "soul.md"), "utf8");
    // Header comes FIRST, before any template content.
    expect(soul.startsWith("# You are Testbot (`testbot`)")).toBe(true);
    expect(soul).toContain("hired into the `ea` role");
    expect(soul).toContain("your Flair agent id is `testbot`");
    // Role-template content is preserved intact below the header.
    expect(soul).toContain("# EA (Executive Assistant) — base role soul");
    expect(soul.indexOf("# You are Testbot")).toBeLessThan(
      soul.indexOf("# EA (Executive Assistant)"),
    );
  });

  it("writes bob.yaml with provider + model + tools", () => {
    const res = initAgent({ ...baseOpts(), provider: "exe-dev-gateway", model: "claude-opus-4-7" });
    const yaml = readFileSync(join(res.agentDir, "bob.yaml"), "utf8");
    expect(yaml).toContain('id: "testbot"');
    expect(yaml).toContain("role: ea");
    expect(yaml).toContain("name: exe-dev-gateway");
    expect(yaml).toContain("model: claude-opus-4-7");
    // bob#230: the ea role no longer allows read, so init stamps none.
    expect(yaml).not.toContain("- read");
    // Memory tools come from the flair capability (not the dead mcp__flair__* names).
    expect(yaml).toContain("- flair_write");
    expect(yaml).toContain("- flair_search");
  });

  it("bob#200: scaffolds NO channels.tps_mail it cannot honour — tps-mail stays a commented template", () => {
    const res = initAgent(baseOpts());
    const yaml = readFileSync(join(res.agentDir, "bob.yaml"), "utf8");
    const live = yaml
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"))
      .join("\n");
    expect(live).not.toContain("channels:");
    expect(live).not.toContain("tps_mail");
    expect(live).not.toContain("tps-mail");
    expect(readCapabilities(yaml)).not.toContain("tps-mail");
    // The template tells the operator the allow-list is required and what it grants.
    expect(yaml).toContain("# tps-mail:");
    expect(yaml).toContain("#   senders:");
    expect(yaml).toContain("grants it this agent's read scope");
  });

  it("stamps real pi + capability tool names for EVERY shipped role", () => {
    // role.json's tools.allow goes straight into bob.yaml. The shipped names
    // were OpenClaw/Claude-Code casings (Bash, Read, WebFetch,
    // mcp__plugin_discord_discord__reply) that pi's registry does not know, so
    // every role's allowlist was inert. Assert against the whole set, per role,
    // so a bad rename names the role it came from.
    for (const role of ["ea", "jarvis", "writer", "reviewer", "coder", "qa", "custom"] as const) {
      const res = initAgent({ ...baseOpts(), name: `bot-${role}`, role });
      const names = toolsAllowFromYaml(readFileSync(join(res.agentDir, "bob.yaml"), "utf8"));
      expect(names.length).toBeGreaterThan(0);
      const unknown = names.filter((n) => !REAL_TOOL_NAMES.has(n));
      expect({ role, unknown }).toEqual({ role, unknown: [] });
    }
  });

  it("keeps read, bash, edit and write for the coder (builder) role", () => {
    // The builder role writes code and opens PRs; it cannot do that without
    // shell + file-writing tools.
    const res = initAgent({ ...baseOpts(), name: "bot-coder-check", role: "coder" });
    const names = toolsAllowFromYaml(readFileSync(join(res.agentDir, "bob.yaml"), "utf8"));
    for (const tool of ["read", "bash", "edit", "write"]) {
      expect(names).toContain(tool);
    }
  });

  it("stamps the tools of the capabilities it declares — and only those", () => {
    // The stamped allowlist is the role's CEILING intersected with what can
    // actually be enabled for this agent: pi's built-ins plus the tools of the
    // capabilities bob init stamps. `flair` is stamped, so the flair tools are
    // in; `discord_*` is in the ea role's ceiling but NOT stamped here, so a
    // fresh ea agent never carries a name nothing can register (round 3).
    const res = initAgent({ ...baseOpts(), name: "bot-ea-check", role: "ea" });
    const names = toolsAllowFromYaml(readFileSync(join(res.agentDir, "bob.yaml"), "utf8"));
    for (const tool of ["flair_search", "flair_write", "flair_get"]) {
      expect(names).toContain(tool);
    }
    expect(names).not.toContain("discord_reply");
    expect(names).not.toContain("discord_fetch");
    expect(names).not.toContain("discord_react");
    expect(names.join(",")).not.toContain("mcp__");
  });

  it("builder-local stamps neither bash nor run (work capability is not declared)", () => {
    // builder-local's role allows run/run_status/run_cancel, but only the
    // flair capability is stamped by bob init. work is NOT stamped, so those
    // tools cannot exist. bash is a pi built-in but also NOT in the builder-local
    // role's ceiling. A stamped builder-local agent carries only the read-only
    // built-ins (grep, find, ls) and the four flair tools.
    const res = initAgent({ ...baseOpts(), name: "bot-bl-check", role: "builder-local" });
    const names = toolsAllowFromYaml(readFileSync(join(res.agentDir, "bob.yaml"), "utf8"));
    expect(names).toEqual([
      "grep",
      "find",
      "ls",
      "flair_search",
      "flair_list",
      "flair_write",
      "flair_get",
    ]);
    // With work among the capabilities, the run tools are stamped; bash never is.
    const withWork = stampedToolAllowlist(loadRole("builder-local").tools.allow, ["flair", "work"]);
    for (const tool of ["run", "run_status", "run_cancel"]) expect(withWork).toContain(tool);
    expect(withWork).not.toContain("bash");
  });

  it("loads a freshly initialised agent of EVERY role (allowlist ⊆ what can exist)", () => {
    // The consequence the round-3 spec names: every role's stamped agent must
    // resolve a policy that holds. Anything the role's ceiling allows but no
    // stamped capability provides is dropped, so the stamped list is always a
    // subset of pi's built-ins + the stamped capabilities' tools.
    const roles = ["ea", "jarvis", "writer", "reviewer", "coder", "qa", "custom"] as const;
    for (const role of roles) {
      const res = initAgent({ ...baseOpts(), name: `bot-${role}`, role });
      const names = toolsAllowFromYaml(readFileSync(join(res.agentDir, "bob.yaml"), "utf8"));
      expect(names.length, `${role}: a stamped agent has a policy`).toBeGreaterThan(0);
      const { config } = resolveRunConfig({ name: `bot-${role}`, agentsRoot: tmpRoot });
      // The policy resolves, and every name in it is one the agent can have:
      // a pi built-in or a tool of the capability bob stamps.
      expect(config.tools, `${role}: stamped = resolved`).toEqual(names);
      for (const name of names) {
        expect(knownToolNames(), `${role}: ${name} is a known tool`).toContain(name);
      }
    }
  });

  it("LOADS a freshly initialised agent of EVERY role (a real session, not just a policy)", async () => {
    // The consequence the round-3 spec names. "Loads" is the operative word:
    // build the real session for a freshly stamped agent of each role and check
    // that every name in its stamped policy is actually ACTIVE — the audit that
    // runs at creation is the same check, so a stamped agent that could not
    // hold its policy would fail here.
    const roles = ["ea", "jarvis", "writer", "reviewer", "coder", "qa", "custom"] as const;
    for (const role of roles) {
      const res = initAgent({
        ...baseOpts(),
        name: `load-${role}`,
        role,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
      });
      const { config } = resolveRunConfig({ name: `load-${role}`, agentsRoot: tmpRoot });
      const session = (await createPiRunSession(config)) as unknown as {
        getActiveToolNames(): string[];
        dispose(): void;
      };
      try {
        const active = new Set(session.getActiveToolNames());
        for (const name of config.tools) {
          expect(active, `${role}: ${name} is active`).toContain(name);
        }
      } finally {
        session.dispose();
      }
      expect(res.agentDir.endsWith(`load-${role}`)).toBe(true);
    }
  });

  it("a model that its provider does not have, set in bob.yaml, is refused with bob's own reason (#579)", async () => {
    const opts = { name: "gone", provider: "anthropic", model: "claude-sonnet-4-6" };
    const { agentDir } = initAgent({ ...baseOpts(), ...opts });
    const file = join(agentDir, "bob.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replaceAll(opts.model, "claude-gone"));
    const { config } = resolveRunConfig({ name: "gone", agentsRoot: tmpRoot });
    await expect(createPiRunSession(config)).rejects.toThrow(
      `bob: model not found: anthropic/claude-gone (check bob.yaml provider/model and ${join(agentDir, ".pi-agent", "models.json")})`,
    );
  });

  it("scaffolds the flair memory capability + config block", () => {
    const res = initAgent({ ...baseOpts(), name: "memo" });
    const yaml = readFileSync(join(res.agentDir, "bob.yaml"), "utf8");
    expect(yaml).toContain("capabilities:");
    expect(yaml).toContain("- flair");
    expect(yaml).toContain("flair:");
    expect(yaml).toContain('agentId: "memo"');
    expect(yaml).toContain("keyFile: ~/.flair/keys/memo.key");
    // No dead OpenClaw-era mcp__flair__* names anywhere.
    expect(yaml).not.toContain("mcp__flair__");
  });

  // Without quotes, YAML reads 123 and 001 as numbers and true as a boolean; a "-" there is an error.
  it.each([
    ["testbot", "Testbot"],
    ["123", "123"],
    ["001", "001"],
    ["true", "True"],
    ["-", "-"],
  ])(
    "the bob.yaml written for an agent named %s is read with that name, and %s to show",
    (name, shown) => {
      initAgent({ ...baseOpts(), name, capabilities: ["flair"] });
      const { agent, config } = resolveRunConfig({ name, agentsRoot: tmpRoot });
      expect(agent).toMatchObject({ id: name, name: shown });
      expect(JSON.parse(config.capabilityEnv.BOB_CAP_FLAIR ?? "{}").agentId).toBe(name);
    },
  );

  it("generates an executable bin/<name> launcher", () => {
    const res = initAgent(baseOpts());
    const bin = join(res.agentDir, "bin", "testbot");
    const launcher = readFileSync(bin, "utf8");
    expect(launcher).toContain("#!/bin/sh");
    // The launcher starts its session through `bob launch` — the path that
    // resolves the tool policy — not by invoking pi itself.
    expect(launcher).toContain("launch testbot");
    expect(launcher).not.toContain("exec pi");
    expect(launcher).toContain("PI_CODING_AGENT_DIR=");
    const mode = statSync(bin).mode & 0o777;
    expect(mode & 0o111).toBeGreaterThan(0);
  });

  it("uses sh shebang (not zsh) — preserves env-prefix invocations", () => {
    const res = initAgent(baseOpts());
    const launcher = readFileSync(join(res.agentDir, "bin", "testbot"), "utf8");
    expect(launcher.startsWith("#!/bin/sh")).toBe(true);
    expect(launcher.startsWith("#!/bin/zsh")).toBe(false);
  });

  it("refuses to clobber an existing agent dir by default", () => {
    const opts = baseOpts();
    initAgent(opts);
    expect(() => initAgent(opts)).toThrow(/already exists/);
  });

  it("overwrites when noClobber=false", () => {
    const opts = baseOpts();
    initAgent(opts);
    const res = initAgent({ ...opts, noClobber: false });
    expect(res.files.length).toBeGreaterThan(0);
  });

  it("takes a name of 64 characters and refuses one of 65 before it makes the agent's directory", () => {
    for (const skipFlair of [false, true]) {
      const name = "a".repeat(65);
      expect(() =>
        initAgent({
          ...baseOpts(),
          name,
          skipFlair,
          beforePublish: (path) => {
            throw new Error(`published ${path}`);
          },
        }),
      ).toThrow(/^invalid agent name/);
      expect(existsSync(join(tmpRoot, name))).toBe(false);
    }
    expect(initAgent({ ...baseOpts(), name: "a".repeat(64) }).files.length).toBeGreaterThan(0);
  });

  it("rejects invalid agent names (path-traversal guard)", () => {
    expect(() => initAgent({ ...baseOpts(), name: "../etc" })).toThrow(/invalid agent name/);
  });

  it("propagates loadRole's invalid-role rejection", () => {
    expect(() =>
      initAgent({
        ...baseOpts(),
        // @ts-expect-error — bad role
        role: "../../../etc",
      }),
    ).toThrow(/invalid role name/);
  });

  it("generates a Flair Ed25519 keypair by default", () => {
    const res = initAgent(baseOpts());
    expect(res.flair).toBeDefined();
    expect(res.flair?.publicKeyBase64.length).toBe(44);
    expect(existsSync(res.flair?.privateKeyPath)).toBe(true);
    expect(existsSync(res.flair?.publicKeyPath)).toBe(true);
    expect(res.files).toContain(res.flair?.privateKeyPath);
    expect(res.files).toContain(res.flair?.publicKeyPath);
  });

  it("skips Flair keypair when skipFlair=true", () => {
    const res = initAgent({ ...baseOpts(), skipFlair: true });
    expect(res.flair).toBeUndefined();
    expect(res.flairConfig).toBeUndefined();
    // Files list shouldn't include any .key/.pub paths
    expect(res.files.some((f) => f.endsWith(".key"))).toBe(false);
    expect(res.files.some((f) => f.endsWith(".pub"))).toBe(false);
  });

  // bob#310: the flair capability is what makes a session bootstrap Flair, so
  // --no-flair (skipFlair) omits it — its capabilities: entry, its tools and its
  // config block — rather than leaving a session pointed at a Flair URL.
  it("skipFlair omits the flair capability, its tools and its config block", () => {
    const res = initAgent({ ...baseOpts(), skipFlair: true });
    const yaml = readFileSync(join(res.agentDir, "bob.yaml"), "utf8");
    expect(readCapabilities(yaml)).toEqual([]);
    expect(yaml).not.toMatch(/^ {2}- flair$/m);
    expect(yaml).not.toMatch(/^flair:$/m);
    expect(yaml).not.toMatch(/^ {4}- flair_(?:search|write|get)$/m);
  });

  it("skipFlair removes manifest tools from an explicit allowlist and preserves other tools", () => {
    const res = initAgent({
      ...baseOpts(),
      skipFlair: true,
      capabilities: ["flair", "discord"],
      toolAllow: ["read", "flair_search", "discord_reply", "flair_write", "flair_get"],
    });
    const yaml = readFileSync(join(res.agentDir, "bob.yaml"), "utf8");
    expect(readCapabilities(yaml)).toEqual(["discord"]);
    expect(toolsAllowFromYaml(yaml)).toEqual(["read", "discord_reply"]);
    expect(yaml).not.toMatch(/^flair:$/m);
  });

  it("an explicitly empty capability list omits the flair config block without skipFlair", () => {
    const res = initAgent({ ...baseOpts(), capabilities: [] });
    const yaml = readFileSync(join(res.agentDir, "bob.yaml"), "utf8");
    expect(readCapabilities(yaml)).toEqual([]);
    expect(yaml).not.toMatch(/^flair:$/m);
  });

  // The control: without the opt-out the capability entry, its tools and its
  // config block are still stamped together.
  it("without skipFlair the flair capability, its tools and its config block are stamped", () => {
    const res = initAgent(baseOpts());
    const yaml = readFileSync(join(res.agentDir, "bob.yaml"), "utf8");
    expect(readCapabilities(yaml)).toEqual(["flair"]);
    expect(yaml).toMatch(/^flair:$/m);
    expect(yaml).toMatch(/^ {4}- flair_search$/m);
  });

  // #93: the caller registers the Agent record, so it needs the SAME url and
  // key path the scaffold baked into bob.yaml + the launcher. Re-deriving the
  // default in the caller is how an agent gets registered on one instance and
  // configured to talk to another.
  it("returns the flair wiring it actually emitted", () => {
    const res = initAgent(baseOpts());
    const yaml = readFileSync(join(res.agentDir, "bob.yaml"), "utf8");
    expect(res.flairConfig).toBeDefined();
    expect(res.flairConfig?.agentId).toBe("testbot");
    expect(res.flairConfig?.keyPath).toBe(res.flair?.privateKeyPath ?? "");
    expect(yaml).toContain(`url: ${res.flairConfig?.url}`);
    expect(yaml).toContain(`keyFile: ${res.flairConfig?.keyFile}`);
  });

  it("--flair-url reaches bob.yaml, the launcher AND the returned config together", () => {
    const url = "http://hub.example:19926";
    const res = initAgent({ ...baseOpts(), flairUrl: url });
    const yaml = readFileSync(join(res.agentDir, "bob.yaml"), "utf8");
    const launcher = readFileSync(join(res.agentDir, "bin", "testbot"), "utf8");
    expect(res.flairConfig?.url).toBe(url);
    expect(yaml).toContain(`url: ${url}`);
    expect(yaml).toContain(`flair_url: ${url}`);
    expect(launcher).toContain(`export FLAIR_URL="${url}"`);
    // …and the old default is gone from all three, not merely joined by the new one.
    expect(yaml).not.toContain("127.0.0.1:19926");
    expect(launcher).not.toContain("127.0.0.1:19926");
  });

  it("private key is mode 0600", () => {
    const res = initAgent(baseOpts());
    const mode = statSync(res.flair?.privateKeyPath).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  describe("the generated launcher", () => {
    it("starts every session through `bob launch` — never pi directly", () => {
      // The launcher used to `exec pi --provider … --model …` itself, which is a
      // launch path with no tool policy at all. It now hands off to bob, which
      // resolves the agent's role allowlist + bob.yaml and passes the result to
      // pi. A launcher with its own `exec pi` would be that hole again.
      const res = initAgent(baseOpts());
      const launcher = readFileSync(join(res.agentDir, "bin", "testbot"), "utf8");
      expect(launcher).toContain('launch testbot -- "$@"');
      expect(launcher).toContain("BOB_BIN");
      expect(launcher).not.toContain("--provider");
      expect(launcher).not.toContain("exec pi");
    });

    it("forwards its own args to the session after `--`", () => {
      // A prompt or a pi flag given to bin/<name> has to survive the hand-off to
      // bob (and then to pi) instead of being eaten as a bob flag.
      const res = initAgent(baseOpts());
      const launcher = readFileSync(join(res.agentDir, "bin", "testbot"), "utf8");
      expect(launcher).toContain('-- "$@"');
    });

    it("exports FLAIR_AGENT_ID / FLAIR_URL / FLAIR_KEY_PATH from the flair config (#90)", () => {
      // pi-flair reads exactly these three env names (flair
      // packages/pi-flair/src/index.ts) — without them the agent can't
      // reach its own memory scope. Fixture paths only; no real keys.
      const res = initAgent(baseOpts());
      const launcher = readFileSync(join(res.agentDir, "bin", "testbot"), "utf8");
      expect(launcher).toContain('export FLAIR_AGENT_ID="testbot"');
      expect(launcher).toContain('export FLAIR_URL="http://127.0.0.1:19926"');
      expect(launcher).toContain('export FLAIR_KEY_PATH="$HOME/.flair/keys/testbot.key"');
    });

    it("omits FLAIR_* exports entirely when skipFlair=true (no empty exports)", () => {
      const res = initAgent({ ...baseOpts(), skipFlair: true });
      const launcher = readFileSync(join(res.agentDir, "bin", "testbot"), "utf8");
      expect(launcher).not.toContain("FLAIR_AGENT_ID");
      expect(launcher).not.toContain("FLAIR_URL");
      expect(launcher).not.toContain("FLAIR_KEY_PATH");
      expect(launcher).not.toContain('export FLAIR_URL=""');
    });

    it("defaults every Flair URL to :19926 — :9926 is a dead port (#90 mutation guard)", () => {
      // Stock `flair init` serves 19926 (flair cli.ts DEFAULT_PORT). The
      // `:`-anchored negative assertions fail if anything flips back to
      // 9926 while still matching the 1 in :19926.
      const res = initAgent(baseOpts());
      const yaml = readFileSync(join(res.agentDir, "bob.yaml"), "utf8");
      const launcher = readFileSync(join(res.agentDir, "bin", "testbot"), "utf8");
      expect(yaml).toContain("url: http://127.0.0.1:19926");
      expect(yaml).toContain("flair_url: http://127.0.0.1:19926");
      expect(launcher).toContain("http://127.0.0.1:19926");
      expect(yaml).not.toContain(":9926");
      expect(launcher).not.toContain(":9926");
    });

    it("opt-in sources $HOME/.tps/secrets/<name>-github-pat into GH_TOKEN", () => {
      // Pattern: intel-gathering agents (Pulse, future EAs) hit GitHub for
      // releases.atom + REST API. Anonymous = 60/hr; authenticated = 5000/hr.
      // The launcher reads from a 0600 file so the token never lands in
      // process listings or env-dump output, and silently skips when absent.
      const res = initAgent({ ...baseOpts(), name: "pulse" });
      const launcher = readFileSync(join(res.agentDir, "bin", "pulse"), "utf8");
      expect(launcher).toContain('GH_PAT_FILE="$HOME/.tps/secrets/pulse-github-pat"');
      expect(launcher).toContain('if [ -r "$GH_PAT_FILE" ]; then');
      expect(launcher).toContain("export GH_TOKEN");
    });
  });

  describe("pi agent config (.pi-agent/{models,auth}.json)", () => {
    it("writes models.json + auth.json for exe-dev-gateway provider (regression)", () => {
      const res = initAgent({
        ...baseOpts(),
        provider: "exe-dev-gateway",
        model: "claude-opus-4-7",
      });
      const modelsPath = join(res.agentDir, ".pi-agent", "models.json");
      const authPath = join(res.agentDir, ".pi-agent", "auth.json");
      expect(existsSync(modelsPath)).toBe(true);
      expect(existsSync(authPath)).toBe(true);
      expect(res.files).toContain(modelsPath);
      expect(res.files).toContain(authPath);

      const models = JSON.parse(readFileSync(modelsPath, "utf8"));
      expect(models.providers.anthropic.baseUrl).toBe(
        "http://169.254.169.254/gateway/llm/anthropic",
      );
      // Core fix applies here too — the model must be declared so
      // ModelRegistry.find(provider, model) resolves it.
      expect(models.providers.anthropic.models[0].id).toBe("claude-opus-4-7");

      const auth = JSON.parse(readFileSync(authPath, "utf8"));
      expect(auth.anthropic.type).toBe("api_key");
      // Placeholder value — the gateway uses VM identity, not the literal key
      expect(auth.anthropic.key).toBe("exe-gateway-placeholder");
    });

    it("auth.json is mode 0600 (credentials must not be world-readable)", () => {
      const res = initAgent({
        ...baseOpts(),
        provider: "exe-dev-gateway",
        model: "claude-opus-4-7",
      });
      const authPath = join(res.agentDir, ".pi-agent", "auth.json");
      const mode = statSync(authPath).mode & 0o777;
      expect(mode).toBe(0o600);
    });

    it("writes a runnable config for non-gateway providers, declaring the model", () => {
      const res = initAgent({
        ...baseOpts(),
        provider: "ollama-cloud",
        model: "deepseek-v4-pro",
      });
      const modelsPath = join(res.agentDir, ".pi-agent", "models.json");
      const authPath = join(res.agentDir, ".pi-agent", "auth.json");
      expect(existsSync(modelsPath)).toBe(true);
      expect(existsSync(authPath)).toBe(true);
      expect(res.files).toContain(modelsPath);
      expect(res.files).toContain(authPath);

      const models = JSON.parse(readFileSync(modelsPath, "utf8"));
      expect(models.providers["ollama-cloud"].models[0].id).toBe("deepseek-v4-pro");
      expect(models.providers["ollama-cloud"].baseUrl).toBe("https://ollama.com/v1");
      // bob#132: `api` and `compat` on the provider block.
      expect(models.providers["ollama-cloud"].api).toBe("openai-completions");
      expect(models.providers["ollama-cloud"].compat).toEqual({
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
      });
      expect(models.providers["ollama-cloud"].models[0].reasoning).toBe(false);
      expect(models.providers["ollama-cloud"].models[0].input).toEqual(["text"]);
      expect(models.providers["ollama-cloud"].models[0].contextWindow).toBe(262_144);
      expect(models.providers["ollama-cloud"].models[0].maxTokens).toBeGreaterThan(0);
      expect(models.providers["ollama-cloud"].models[0].cost).toEqual({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      });

      const auth = JSON.parse(readFileSync(authPath, "utf8"));
      expect(auth["ollama-cloud"].type).toBe("api_key");
      // Clearly-labeled placeholder — human must supply the real key.
      expect(auth["ollama-cloud"].key).toBe("REPLACE_WITH_YOUR_API_KEY");

      const mode = statSync(authPath).mode & 0o777;
      expect(mode).toBe(0o600);
    });

    it("declares the model for built-in providers without a baseUrl override", () => {
      const res = initAgent({
        ...baseOpts(),
        provider: "anthropic",
        model: "claude-opus-4-7",
      });
      const modelsPath = join(res.agentDir, ".pi-agent", "models.json");
      const models = JSON.parse(readFileSync(modelsPath, "utf8"));
      expect(models.providers.anthropic.models[0].id).toBe("claude-opus-4-7");
      expect(models.providers.anthropic.baseUrl).toBeUndefined();

      const authPath = join(res.agentDir, ".pi-agent", "auth.json");
      const auth = JSON.parse(readFileSync(authPath, "utf8"));
      expect(auth.anthropic.key).toBe("REPLACE_WITH_YOUR_API_KEY");
    });

    it("nudges to set the API key on stderr for non-gateway providers, not for the gateway", () => {
      const originalError = console.error;
      const calls: unknown[][] = [];
      console.error = (...args: unknown[]) => {
        calls.push(args);
      };
      try {
        initAgent({ ...baseOpts(), name: "nudge-nongw", provider: "ollama-cloud" });
        initAgent({ ...baseOpts(), name: "nudge-gw", provider: "exe-dev-gateway" });
      } finally {
        console.error = originalError;
      }
      const messages = calls.map((c) => c.join(" "));
      expect(messages.some((m) => m.includes("nudge-nongw") && m.includes("ollama-cloud"))).toBe(
        true,
      );
      expect(messages.some((m) => m.includes("nudge-gw"))).toBe(false);
    });
  });
});

// bob#214: the context window is written into bob.yaml, never guessed.
describe("initAgent — the context window (bob#214)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bob-init-214-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const opts = (name: string) => ({
    name,
    role: "builder-local" as const,
    provider: "ollama-cloud",
    model: "kimi-k2.6",
    agentsRoot: root,
    skipFlair: true,
  });

  it("writes provider.context_window when given, and resolveRunConfig binds it to the model", () => {
    initAgent({ ...opts("cw-set"), contextWindow: 262_144 });
    const yaml = readFileSync(join(root, "cw-set", "bob.yaml"), "utf8");
    expect(yaml).toMatch(/^ {2}context_window: 262144$/m);
    const { config } = resolveRunConfig({ name: "cw-set", agentsRoot: root });
    expect(config.modelLimits).toEqual({
      provider: "ollama-cloud",
      model: "kimi-k2.6",
      contextWindow: 262_144,
    });
    // The builder-local role's session budget reaches the config.
    expect(config.compactionThreshold).toBe(0.5);
    expect(config.thinking).toBe("low");
  });

  it("without one, writes a commented placeholder, warns, and leaves the window UNDECLARED", () => {
    const originalError = console.error;
    const calls: string[] = [];
    console.error = (...args: unknown[]) => {
      calls.push(args.join(" "));
    };
    try {
      initAgent(opts("cw-unset"));
    } finally {
      console.error = originalError;
    }
    const yaml = readFileSync(join(root, "cw-unset", "bob.yaml"), "utf8");
    expect(yaml).toContain("# context_window: <tokens>");
    expect(yaml).not.toMatch(/^ {2}context_window:/m);
    expect(calls.some((m) => m.includes("provider.context_window"))).toBe(true);
    const { config } = resolveRunConfig({ name: "cw-unset", agentsRoot: root });
    expect(config.modelLimits).toBeUndefined();
  });

  it("refuses a context window that is not a positive whole number", () => {
    expect(() => initAgent({ ...opts("cw-bad"), contextWindow: 0 })).toThrow(
      /positive whole number/,
    );
    expect(() => initAgent({ ...opts("cw-bad2"), contextWindow: 1.5 })).toThrow(
      /positive whole number/,
    );
  });
});

// bob#132 — a fresh onboard's .pi-agent files must RESOLVE in pi. This drives
// pi's real ModelRuntime over the generated models.json/auth.json with NO
// network (ModelRuntime.create refreshes from the network only when allowModelNetwork is true), so it fails
// on a scaffold pi cannot resolve.
describe("initAgent — the generated provider resolves in pi (bob#132)", () => {
  let tmpRoot: string;
  let keysRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "bob-init-132-"));
    keysRoot = mkdtempSync(join(tmpdir(), "bob-keys-132-"));
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
    rmSync(keysRoot, { recursive: true, force: true });
  });

  it("resolves ollama-cloud/<model> from a fresh onboard's files, with no network", async () => {
    const res = initAgent({
      name: "testbot",
      role: "ea",
      provider: "ollama-cloud",
      model: "deepseek-v4-pro",
      contextWindow: 262_144,
      agentsRoot: tmpRoot,
      flairKeysDir: keysRoot,
    });
    const piDir = join(res.agentDir, ".pi-agent");
    const runtime = await ModelRuntime.create({
      authPath: join(piDir, "auth.json"),
      modelsPath: join(piDir, "models.json"),
    });

    const model = runtime.getModel("ollama-cloud", "deepseek-v4-pro") as
      | {
          api?: string;
          contextWindow?: number;
          maxTokens?: number;
          reasoning?: boolean;
          input?: readonly string[];
          compat?: { supportsDeveloperRole?: boolean; supportsReasoningEffort?: boolean };
        }
      | undefined;
    expect(model, "ollama-cloud/deepseek-v4-pro resolves").toBeDefined();
    expect(model?.api).toBe("openai-completions");
    expect(model?.contextWindow).toBe(262_144);
    expect(model?.maxTokens).toBeGreaterThan(0);
    expect(model?.reasoning).toBe(false);
    expect(model?.input).toEqual(["text"]);
    expect(model?.compat?.supportsDeveloperRole).toBe(false);
    expect(model?.compat?.supportsReasoningEffort).toBe(false);

    // The key stays in auth.json and pi's auth storage resolves it for the
    // custom provider.
    const auth = await runtime.getAuth("ollama-cloud");
    expect(auth?.auth?.apiKey).toBe("REPLACE_WITH_YOUR_API_KEY");
  }, 10_000);
});
