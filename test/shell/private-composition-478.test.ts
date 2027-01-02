// bob#478 stage 1: the composition audits of a Google-granted agent and the
// private-session tool-set rule, through bob's ONE factory.
//
// A Google-granted agent is one with a Google policy under the host root (no
// gmail capability exists until stage 3, so "beside gmail" is "on an agent
// with a Google policy"). Its sessions are audited at configuration, creation,
// bind and reload; each stage is pinned below by its own refusal, in every
// session kind (resident, run, mail, voice, setup). The test runs bob's runtime
// factory (createBobRuntimeFactory) on a real run config and Google policy file.
// Creation, bind and reload inject a scripted built session (the buildSession
// seam) whose active tools the test controls; logging and exit are injected
// callbacks. No test-supplied extension loads; the setup case loads the
// factory's inline write_soul extension.

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { googlePolicyPath, writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { initAgent } from "../../src/shell/init.js";
import { runOnboard } from "../../src/shell/onboard.js";
import {
  dropUnclassifiedTools,
  grantedCompositionProblems,
  PRIVATE_SESSION_TOOLS,
  privateSessionToolProblems,
} from "../../src/shell/private-composition.js";
import type { PrivateReason } from "../../src/shell/provenance-guard.js";
import { loadRole } from "../../src/shell/role-loader.js";
import { createPiRunSession, resolveRunConfig } from "../../src/shell/run.js";
import {
  createBobRuntimeFactory,
  runInteractiveSession,
  SETUP_TOOL_POLICY,
} from "../../src/shell/session.js";
import { MAIL_TURN_ALLOWED_TOOLS, type ToolPolicy } from "../../src/shell/tool-allowlist.js";
import { AGENT, basePolicy } from "./google-fake-478.js";

let root: string;
let agentsRoot: string;
let hostRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(os.tmpdir(), "bob-478-composition-"));
  agentsRoot = join(root, "agents");
  hostRoot = join(root, "host");
  scaffold(AGENT);
  writeGooglePolicy(hostRoot, basePolicy());
});

function scaffold(name: string) {
  initAgent({
    name,
    role: "ea",
    provider: "ollama",
    model: "m",
    contextWindow: 262_144,
    baseUrl: "http://127.0.0.1:11434/v1",
    agentsRoot,
    flairKeysDir: join(root, ".flair", "keys"),
    skipFlair: true,
  });
}

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

type Kind = "resident" | "run" | "mail" | "voice" | "setup";
const KINDS: readonly Kind[] = ["resident", "run", "mail", "voice", "setup"];

function kindInputs(kind: Kind): {
  tools: string[];
  resident: boolean;
  setup: boolean;
  privateSession?: PrivateReason;
} {
  switch (kind) {
    case "resident":
      return { tools: ["read"], resident: true, setup: false };
    case "run":
      return { tools: ["read"], resident: false, setup: false };
    case "mail":
      return { tools: [...MAIL_TURN_ALLOWED_TOOLS], resident: false, setup: false };
    case "voice":
      return {
        tools: ["reachy_say"],
        resident: false,
        setup: false,
        privateSession: "voice-transcript",
      };
    case "setup":
      return { tools: [...SETUP_TOOL_POLICY.tools], resident: false, setup: true };
  }
}

/** A scripted built session: the active tool list is the test's. */
function scripted(active: string[]) {
  const session = {
    getActiveToolNames: () => [...active],
    reload: async () => {},
    bindExtensions: async () => {},
    dispose: () => {},
    agent: { streamFunction: () => undefined },
    settingsManager: {
      getCompactionSettings: () => ({ enabled: false, reserveTokens: 1, keepRecentTokens: 1 }),
    },
    steer: () => {},
    subscribe: () => () => {},
  };
  return session;
}

function factoryFor(
  kind: Kind,
  opts: {
    policyTools: string[];
    active?: string[];
    google?: boolean;
    policy?: Partial<ToolPolicy>;
  },
) {
  const { config } = resolveRunConfig({ name: AGENT, agentsRoot });
  const inputs = kindInputs(kind);
  const logs: string[] = [];
  const exits: number[] = [];
  const built = opts.active !== undefined ? scripted(opts.active) : undefined;
  // What the factory handed pi's session builder.
  const handed: { tools?: unknown; excludeTools?: unknown } = {};
  const factory = createBobRuntimeFactory({
    config: {
      ...config,
      extensionSources: [],
      capabilityBySource: {},
      resident: inputs.resident,
      ...(inputs.setup ? { setupSoulPath: join(agentsRoot, AGENT, "soul.md") } : {}),
    },
    policy: {
      tools: opts.policyTools,
      excludeTools: [],
      resident: inputs.resident,
      allowResidentShell: false,
      ...opts.policy,
    },
    ...(built !== undefined
      ? {
          buildSession: (async (o: { tools?: unknown; excludeTools?: unknown }) => {
            handed.tools = o.tools;
            handed.excludeTools = o.excludeTools;
            return { session: built };
          }) as never,
        }
      : {}),
    deps: { log: (m) => logs.push(m), exit: (code) => exits.push(code) },
    ...(opts.google === false ? {} : { privateSetPoints: { google: { hostRoot, agent: AGENT } } }),
    ...(inputs.privateSession !== undefined ? { privateSession: inputs.privateSession } : {}),
  });
  const run = () => {
    const cwd = join(agentsRoot, AGENT, "work");
    return factory({
      cwd,
      agentDir: config.piAgentDir,
      sessionManager: SessionManager.inMemory(cwd) as never,
    });
  };
  return { run, logs, exits, built, handed };
}

async function refusalAt(
  kind: Kind,
  tool: string,
  stage: "configuration" | "creation" | "bind" | "reload",
) {
  const base = kindInputs(kind).tools;
  if (stage === "configuration") {
    const f = factoryFor(kind, { policyTools: [...base, tool] });
    return f.run().then(
      () => "no refusal",
      (err: Error) => err.message,
    );
  }
  if (stage === "creation") {
    const f = factoryFor(kind, { policyTools: base, active: [...base, tool] });
    return f.run().then(
      () => "no refusal",
      (err: Error) => err.message,
    );
  }
  const active = [...base];
  const f = factoryFor(kind, { policyTools: base, active });
  await f.run();
  // The bind or reload brings the tool in; the audit after it refuses.
  active.push(tool);
  const session = f.built as ReturnType<typeof scripted>;
  const call = stage === "bind" ? session.bindExtensions({}) : session.reload();
  const message = await call.then(
    () => "no refusal",
    (err: Error) => err.message,
  );
  expect(f.exits, `${kind} ${stage}`).toEqual([1]);
  return message;
}

describe("bob#478 — a Google-granted agent's composition audits", () => {
  for (const tool of ["write", "web_fetch"]) {
    for (const stage of ["configuration", "creation", "bind", "reload"] as const) {
      it(`\`${tool}\` beside gmail refuses at ${stage} in every session kind`, async () => {
        for (const kind of KINDS) {
          const message = await refusalAt(kind, tool, stage);
          expect(message, `${kind} kind`).toContain(
            `refusing a Google-granted agent's session at ${stage}`,
          );
          expect(message).toContain(
            tool === "write" ? "write is a writer" : "the session holds web",
          );
        }
      });
    }
  }

  it("`write_soul` outside setup refuses; inside setup it is the one writer exempted", async () => {
    expect(await refusalAt("run", "write_soul", "configuration")).toContain(
      "write_soul is a writer",
    );
    expect(await refusalAt("resident", "write_soul", "creation")).toContain(
      "write_soul is a writer",
    );
    const setup = factoryFor("setup", {
      policyTools: [...SETUP_TOOL_POLICY.tools],
      active: [...SETUP_TOOL_POLICY.tools],
    });
    await setup.run();
    expect(setup.exits).toEqual([]);
  });

  it("derived: a granted agent with allowResidentShell or allowResidentWeb true refuses", async () => {
    for (const flag of [{ allowResidentShell: true }, { allowResidentWeb: true }]) {
      const f = factoryFor("resident", { policyTools: ["read"], policy: flag });
      await expect(f.run()).rejects.toThrow(
        new RegExp(`at configuration: ${Object.keys(flag)[0]} is true`),
      );
    }
  });

  it("unclassified names drop from the policy at configuration, and an unclassified active name refuses", () => {
    const effects = { read: "read-only" } as const;
    const policy: ToolPolicy = {
      tools: ["read", "mystery_tool"],
      excludeTools: [],
      resident: false,
      allowResidentShell: false,
    };
    expect(dropUnclassifiedTools(policy, effects)).toEqual({
      ...policy,
      excludeTools: ["mystery_tool"],
    });
    expect(dropUnclassifiedTools({ ...policy, tools: ["read"] }, effects)).toEqual({
      ...policy,
      tools: ["read"],
    });
    expect(
      grantedCompositionProblems(
        { extensions: [], tools: [{ name: "mystery_tool", sources: [] }] },
        { setup: false, effects },
      ),
    ).toEqual(["mystery_tool is unclassified"]);
  });

  it("the factory drops an unclassified name from a granted agent's policy at configuration", async () => {
    const f = factoryFor("run", { policyTools: ["read", "mystery_tool"], active: ["read"] });
    await f.run();
    expect(f.exits).toEqual([]);
    expect(f.handed.tools).toEqual(["read", "mystery_tool"]);
    expect(f.handed.excludeTools).toContain("mystery_tool");
  });

  it("a revoking or revoked agent's sessions still drop an unclassified name", async () => {
    for (const status of ["revoking", "revoked"]) {
      writeGooglePolicy(hostRoot, basePolicy({ status }));
      const f = factoryFor("run", { policyTools: ["read", "mystery_tool"], active: ["read"] });
      await f.run();
      expect(f.exits, status).toEqual([]);
      expect(f.handed.excludeTools, status).toContain("mystery_tool");
    }
  });

  it("an agent with no Google policy entry gets none of these audits", async () => {
    rmSync(join(hostRoot, "google"), { recursive: true, force: true });
    const f = factoryFor("run", { policyTools: ["read"], active: ["read", "write"] });
    // No granted audit: the existing active-tool audit is what refuses `write` here.
    await expect(f.run()).rejects.toThrow(/active tool outside the effective policy: write/);
  });
});

describe("bob#478 — the private-session tool-set rule", () => {
  it("the voice set point's private session holds reachy_say and not flair_write; adding flair_write to it refuses at creation", async () => {
    expect(PRIVATE_SESSION_TOOLS["voice-transcript"]).toEqual(["reachy_say"]);
    const ok = factoryFor("voice", {
      policyTools: ["reachy_say"],
      active: ["reachy_say"],
      google: false,
    });
    await ok.run();
    expect(ok.exits).toEqual([]);
    const withMemory = factoryFor("voice", {
      policyTools: ["reachy_say", "flair_write"],
      active: ["reachy_say", "flair_write"],
      google: false,
    });
    await expect(withMemory.run()).rejects.toThrow(
      /refusing a private \(voice-transcript\) session: flair_write writes to a store an untagged session can read/,
    );
  });

  it("a Google-less voice session that comes to hold flair_write refuses at creation, bind and reload", async () => {
    const reason =
      "refusing a private (voice-transcript) session: flair_write writes to a store an untagged session can read";
    const atCreation = factoryFor("voice", {
      policyTools: ["reachy_say"],
      active: ["reachy_say", "flair_write"],
      google: false,
    });
    await expect(atCreation.run()).rejects.toThrow(reason);
    for (const stage of ["bind", "reload"] as const) {
      const active = ["reachy_say"];
      const f = factoryFor("voice", { policyTools: ["reachy_say"], active, google: false });
      await f.run();
      active.push("flair_write");
      const session = f.built as ReturnType<typeof scripted>;
      const call = stage === "bind" ? session.bindExtensions({}) : session.reload();
      await expect(call, stage).rejects.toThrow(reason);
      expect(f.exits, stage).toEqual([1]);
    }
  });

  it("a private session holds only its set point's allow-list, and never a store-writing tool", () => {
    expect(privateSessionToolProblems("voice-transcript", ["reachy_say"])).toEqual([]);
    expect(privateSessionToolProblems("voice-transcript", ["read"])).toEqual([
      "read is not on the voice-transcript session's tool allow-list",
    ]);
    for (const reason of ["google-read", "broker-result", "interpreter-input"] as const) {
      expect(privateSessionToolProblems(reason, ["reachy_say"])).toEqual([
        `reachy_say is not on the ${reason} session's tool allow-list`,
      ]);
    }
    for (const name of [
      "flair_write",
      "mail_send",
      "discord_reply",
      "observatory_report",
      "write",
      "bash",
    ]) {
      expect(privateSessionToolProblems("voice-transcript", [name])).toEqual([
        `${name} writes to a store an untagged session can read`,
      ]);
    }
  });
});

// Both production session builders on a REAL resolved agent: bob.yaml and the
// policy file on disk, resolveRunConfig, pi's session and the built capability
// extensions. No prompt is sent.
describe("bob#478 — production sessions of an agent with a Google policy", () => {
  const GUILD = "333333333333333333";
  const REFUSED = "refusing a Google-granted agent's session at configuration";
  // These agents have no reachy capability, so a list with its tool is refused.
  const JARVIS_TOOLS = loadRole("jarvis").tools.allow.filter((name) => name !== "reachy_say");

  type Built = {
    getActiveToolNames(): string[];
    _toolRegistry: Map<string, { execute(...a: unknown[]): Promise<unknown> }>;
    dispose(): void;
  };

  /** Rewrite an agent's bob.yaml as a resident of `role`, and resolve it. */
  function residentAs(role: string, body: string[], name = AGENT) {
    const path = join(agentsRoot, name, "bob.yaml");
    const [head] = readFileSync(path, "utf8")
      .replace(/role: \w+/, `role: ${role}`)
      .split(/^(?:resident|tools):/m);
    writeFileSync(path, [head, "resident: true", ...body, ""].join("\n"));
    return resolveRunConfig({ name, agentsRoot, hostRoot });
  }

  /** A jarvis with web, or an office one with explicit web false. */
  function jarvis(kind: "web" | "office", { name = AGENT } = {}) {
    if (kind === "web") {
      return residentAs("jarvis", ["tools:", "  allow: [web_fetch]", "capabilities: [web]"], name);
    }
    const tokenFile = join(root, "bot.token");
    writeFileSync(tokenFile, "not-a-real-token\n");
    const flair = [
      "  url: http://127.0.0.1:19926",
      `  agentId: ${name}`,
      `  keyFile: ${join(root, "a.key")}`,
    ];
    const body = [
      "tools:",
      `  allow: [${JARVIS_TOOLS.join(", ")}]`,
      "  allowResidentWeb: false",
      "capabilities: [flair, discord, presence]",
      "flair:",
      ...flair,
      "presence:",
      ...flair,
      "discord:",
      `  tokenFile: ${tokenFile}`,
      "  channelIds:",
      `    - "${GUILD}"`,
    ];
    return residentAs("jarvis", body, name);
  }

  /** Each builder, run to a live session's active tools. */
  const BUILDERS = {
    createPiRunSession: async (resolved: ReturnType<typeof jarvis>) => {
      const session = (await createPiRunSession(resolved.config)) as unknown as Built;
      const active = session.getActiveToolNames().sort();
      session.dispose();
      return active;
    },
    runInteractiveSession: async (resolved: ReturnType<typeof jarvis>) => {
      let active: string[] = [];
      await runInteractiveSession({
        config: resolved.config,
        policy: resolved.policy,
        modeFactory: (runtime) => ({
          run: async () => {
            active = (runtime.session as unknown as Built).getActiveToolNames().sort();
            await runtime.dispose();
          },
        }),
      });
      return active;
    },
  };

  for (const [builder, start] of Object.entries(BUILDERS)) {
    it(`production-policy (${builder}): an inherited web or shell flag refuses naming the setting; explicit false starts; without a policy it starts`, async () => {
      const refusal = await start(jarvis("web")).then(
        (active) => `started with ${active.join(", ")}`,
        (err: Error) => err.message,
      );
      expect(refusal).toContain(REFUSED);
      expect(refusal).toContain("allowResidentWeb is true (set tools.allowResidentWeb: false");
      expect(refusal).toContain("the session holds web");
      // Each inherited flag refuses by itself, with no shell or web tool on the list.
      for (const [role, tools, flag] of [
        ["coder", ["read"], "allowResidentShell"],
        ["jarvis", [], "allowResidentWeb"],
      ] as const) {
        const body = ["tools:", `  allow: [${tools.join(", ")}]`];
        await expect(start(residentAs(role, [...body, "capabilities: []"])), role).rejects.toThrow(
          `at configuration: ${flag} is true (set tools.${flag}: false in bob.yaml). A Google`,
        );
        const off = [...body, `  ${flag}: false`, "capabilities: []"];
        expect(await start(residentAs(role, off)), role).toEqual([...tools]);
      }

      expect(await start(jarvis("office"))).toEqual(
        JARVIS_TOOLS.filter((name) => !name.startsWith("web_")).sort(),
      );

      rmSync(join(hostRoot, "google"), { recursive: true, force: true });
      expect(await start(jarvis("web"))).toEqual(["web_fetch"]);
    });
  }

  it("private-reads-stay-out: a resident's bob.yaml cannot allow a google-read tool, its session registers none, and one that is active anyway refuses", async () => {
    const names = PRIVATE_SESSION_TOOLS["google-read"];
    expect(names).toEqual(expect.arrayContaining(["mail_search", "mail_read"]));
    for (const name of names) {
      const f = factoryFor("run", { policyTools: ["read"], active: ["read", name] });
      const refusal = `active tool outside the effective policy: ${name}`;
      await expect(f.run(), name).rejects.toThrow(refusal);
    }
    for (const name of names) {
      const allow = () => residentAs("jarvis", ["tools:", `  allow: [${name}]`]);
      expect(allow, name).toThrow(`not a tool pi can enable: ${name} (remove it`);
    }
    const session = (await createPiRunSession(jarvis("office").config)) as unknown as Built;
    const registered = [...session._toolRegistry.keys()];
    session.dispose();
    expect(registered).toContain("discord_reply");
    expect(registered.filter((name) => names.includes(name))).toEqual([]);
  });

  it("policy-source: a malformed installed policy refuses before the session composes; an absent one starts; a name of 65 characters is refused with the config", async () => {
    delete process.env.BOB_CAP_DISCORD;
    writeFileSync(googlePolicyPath(hostRoot, AGENT), "{}\n");
    await expect(BUILDERS.createPiRunSession(jarvis("office"))).rejects.toThrow(
      /is malformed .*refusing/,
    );
    // The factory sets the capability environment only after the policy read.
    expect(process.env.BOB_CAP_DISCORD).toBeUndefined();
    rmSync(googlePolicyPath(hostRoot, AGENT));
    expect(await BUILDERS.createPiRunSession(jarvis("office"))).toContain("discord_reply");
    const name = "a".repeat(65);
    expect(() => resolveRunConfig({ name, agentsRoot, hostRoot })).toThrow(/invalid agent name/);
  });

  it("policy-timing: a policy installed after the config was resolved applies, for a 64-character name", async () => {
    const name = "a".repeat(64);
    scaffold(name);
    const resolved = jarvis("web", { name });
    for (const [builder, start] of Object.entries(BUILDERS)) {
      writeGooglePolicy(hostRoot, { ...basePolicy(), agent: name });
      await expect(start(resolved), builder).rejects.toThrow(REFUSED);
      rmSync(googlePolicyPath(hostRoot, name));
      expect(await start(resolved), builder).toEqual(["web_fetch"]);
    }
  });

  it("setup-session: onboarding a granted agent starts with the inherited web flag", async () => {
    const onboard = async () => {
      let active: string[] = [];
      await runOnboard({
        name: AGENT,
        role: "jarvis",
        agentDir: join(agentsRoot, AGENT),
        provider: "ollama",
        model: "m",
        hostRoot,
        sessionRunner: (input) =>
          runInteractiveSession({
            ...input,
            modeFactory: (runtime) => ({
              run: async () => {
                active = (runtime.session as unknown as Built).getActiveToolNames().sort();
                await runtime.dispose();
              },
            }),
          }),
      });
      return active;
    };
    residentAs("jarvis", ["tools:", "  allow: []", "capabilities: []"]);
    expect(await onboard()).toEqual(["read", "write_soul"]);
  });

  it("policy-place: the policy in the default host root applies, for the name of the agent's directory", async () => {
    const homedir = spyOn(os, "homedir").mockReturnValue(root);
    try {
      jarvis("web");
      const path = join(agentsRoot, AGENT, "bob.yaml");
      const renamed = readFileSync(path, "utf8").replace(
        /^ {2}id: .*\n {2}name: .*$/m,
        "  id: agent-b\n  name: agent-b",
      );
      writeFileSync(path, renamed);
      const start = () =>
        BUILDERS.createPiRunSession(resolveRunConfig({ name: AGENT, agentsRoot }));
      expect(await start()).toEqual(["web_fetch"]);
      for (const [label, over] of [
        ["active", { status: "active" }],
        ["revoking", { status: "revoking" }],
        ["revoked", { status: "revoked" }],
      ] as const) {
        writeGooglePolicy(join(root, ".bob", "host"), basePolicy(over));
        await expect(start(), label).rejects.toThrow(REFUSED);
      }
    } finally {
      homedir.mockRestore();
    }
  });
});
