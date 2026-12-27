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
import {
  googlePolicyPath,
  pinnedDm,
  writeGooglePolicy,
} from "../../src/shell/google-broker/policy.js";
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
import { getPrivateDm } from "../../src/shell/turn-admission.js";
import { createBoundAdmission as createTurnAdmission } from "./bound-admission.js";
import { AGENT, basePolicy, DM, HUMAN } from "./google-fake-478.js";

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
  const JARVIS_TOOLS = loadRole("jarvis").tools.allow;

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
  function jarvis(
    kind: "web" | "office",
    { name = AGENT, tools = JARVIS_TOOLS, channelIds = [GUILD], ownerUserId = "" } = {},
  ) {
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
      `  allow: [${tools.join(", ")}]`,
      "  allowResidentWeb: false",
      "capabilities: [flair, discord, presence]",
      "flair:",
      ...flair,
      "presence:",
      ...flair,
      "discord:",
      `  tokenFile: ${tokenFile}`,
      "  channelIds:",
      ...channelIds.map((id) => `    - "${id}"`),
      ...(ownerUserId === "" ? [] : [`  ownerUserId: "${ownerUserId}"`]),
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
      expect(refusal).toContain("refusing a Google-granted agent's session at configuration");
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

  it("policy-source: a malformed installed policy refuses before the session composes; an absent one starts, as does a name no policy can hold", async () => {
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
    scaffold(name);
    expect(await BUILDERS.createPiRunSession(jarvis("office", { name }))).toContain(
      "discord_reply",
    );
  });

  it("policy-timing: a policy installed after the config was resolved applies, for a 64-character name", async () => {
    const name = "a".repeat(64);
    scaffold(name);
    const resolved = jarvis("office", { name, channelIds: [GUILD, DM] });
    for (const [builder, start] of Object.entries(BUILDERS)) {
      writeGooglePolicy(hostRoot, { ...basePolicy(), agent: name });
      await expect(start(resolved), builder).rejects.toThrow("discord: protected DM cannot appear");
      rmSync(googlePolicyPath(hostRoot, name));
      expect(await start(resolved), builder).toContain("discord_reply");
    }
  });

  it("setup-session: onboarding a granted agent starts with the inherited web flag, and still refuses a listed DM", async () => {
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
    jarvis("office", { channelIds: [GUILD, DM] });
    await expect(onboard()).rejects.toThrow("discord: protected DM cannot appear in channelIds");
  });

  it("overlap: a Discord capability whose channelIds lists the DM stops startup, with no tool on the allow-list", async () => {
    const start = (channelIds: string[]) =>
      BUILDERS.createPiRunSession(jarvis("office", { tools: [], channelIds }));
    await expect(start([GUILD, DM])).rejects.toThrow(
      "discord: protected DM cannot appear in channelIds; remove it from the discord block's channelIds.",
    );
    expect(await start([GUILD])).toEqual([]);
    // Without the capability, a block that lists the DM does not stop startup.
    jarvis("office", { tools: [], channelIds: [GUILD, DM] });
    const path = join(agentsRoot, AGENT, "bob.yaml");
    const undeclared = readFileSync(path, "utf8").replace("[flair, discord, presence]", "[flair]");
    expect(undeclared).toContain(`    - "${DM}"`);
    writeFileSync(path, undeclared);
    const resolved = resolveRunConfig({ name: AGENT, agentsRoot, hostRoot });
    expect(await BUILDERS.createPiRunSession(resolved)).toEqual([]);
  });

  it("same-owner (#609): discord.ownerUserId starts with the policy's own human or without a policy; another one stops startup, and the line names the settings, not the ids", async () => {
    const refusal =
      "bob: discord.ownerUserId in bob.yaml and principalId in the agent's Google policy name different people; correct or remove discord.ownerUserId.";
    for (const [builder, start] of Object.entries(BUILDERS)) {
      writeGooglePolicy(hostRoot, basePolicy());
      expect(await start(jarvis("office", { ownerUserId: HUMAN })), builder).toContain(
        "discord_reply",
      );
      const other = jarvis("office", { ownerUserId: GUILD });
      const said = await start(other).catch((err: Error) => err.message);
      expect(said, builder).toBe(refusal);
      rmSync(googlePolicyPath(hostRoot, AGENT));
      expect(await start(other), builder).toContain("discord_reply");
    }
  });

  it("dm-stays-private: an active, revoking, revoked or expired policy in the default host root protects its DM; the guild channel works", async () => {
    // The sessions below use a fresh resolution without an explicit host root, and
    // bob.yaml names another agent than its directory.
    const homedir = spyOn(os, "homedir").mockReturnValue(root);
    const realFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const { pathname } = new URL(String(url));
      requests.push(`${init?.method} ${pathname}`);
      const author = { id: HUMAN, username: "someone" };
      const mentioning = { id: "8", channel_id: GUILD, author, content: `<#${DM}>` };
      return Response.json(init?.method === "GET" ? [mentioning] : { id: "9" });
    }) as unknown as typeof fetch;
    try {
      jarvis("office");
      const path = join(agentsRoot, AGENT, "bob.yaml");
      const yaml = readFileSync(path, "utf8");
      writeFileSync(
        path,
        yaml.replace(/^ {2}id: .*\n {2}name: .*$/m, "  id: agent-b\n  name: agent-b"),
      );
      for (const [over, admitted] of [
        [{}, true],
        [{ status: "revoking" }, false],
        [{ status: "revoked" }, true],
        [{ expiresAt: "2001-01-01T00:00:00Z" }, false],
      ] as const) {
        writeGooglePolicy(join(root, ".bob", "host"), basePolicy(over));
        const { agent, config } = resolveRunConfig({ name: AGENT, agentsRoot });
        expect(agent).toMatchObject({ id: "agent-b", name: "agent-b" });
        if (admitted) config.turnAdmission = createTurnAdmission({ log: () => {} });
        const session = (await createPiRunSession(config)) as unknown as Built;
        const call = (name: string, params: Record<string, unknown>) =>
          session._toolRegistry.get(name)?.execute("call", params, undefined, undefined);
        const label = JSON.stringify(over);
        requests.length = 0;
        for (const [name, args] of [
          ["discord_reply", { text: "x" }],
          ["discord_react", { messageId: "1", emoji: "✅" }],
          ["discord_fetch", {}],
        ] as const) {
          await expect(call(name, { channelId: DM, ...args }), `${name} ${label}`).rejects.toThrow(
            "discord: protected DM unavailable",
          );
        }
        expect(requests, label).toEqual([]);
        await call("discord_reply", { channelId: GUILD, text: "x" });
        await call("discord_fetch", { channelId: GUILD });
        const messages = `/api/v10/channels/${GUILD}/messages`;
        expect(requests, label).toEqual([`POST ${messages}`, `GET ${messages}`]);
        session.dispose();
      }
    } finally {
      globalThis.fetch = realFetch;
      homedir.mockRestore();
    }
  });

  it("queued-policy: the session's ingress serves a DM only under the unchanged, unexpired policy, on entry and off the queue", async () => {
    const write = (over = {}) => writeGooglePolicy(hostRoot, basePolicy(over));
    const { config } = jarvis("office");
    const probe = join(root, "probe.js");
    writeFileSync(probe, "export default (pi) => { globalThis.bob478(pi); };\n");
    let dm: ReturnType<typeof getPrivateDm>;
    const hooks = globalThis as unknown as Record<string, unknown>;
    hooks.bob478 = (pi: never) => (dm = getPrivateDm(pi));
    const expire = () =>
      void spyOn(Date, "now").mockReturnValue(Date.parse(basePolicy().expiresAt));
    const resume = () => spyOn(Date, "now").mockRestore();
    const seen: string[] = [];
    let started = Promise.withResolvers<void>();
    let finish = Promise.withResolvers<void>();
    const admission = createTurnAdmission({
      privateDm: async (_turn, text) => {
        seen.push(text);
        started.resolve();
        await finish.promise;
      },
    });
    admission.bind({ subscribe() {} } as never);
    config.turnAdmission = admission;
    config.extensionSources.push(probe);
    config.capabilityBySource = { ...config.capabilityBySource, [probe]: "probe" };
    const send = async (text: string) => dm?.admit(text).catch((err: Error) => err.message);
    const refused = "bob: private DM not admitted: closing, or the policy is not current";
    try {
      (await createPiRunSession(config)).dispose();
      expect(dm).toMatchObject({ channelId: DM, principalId: HUMAN });
      for (const [name, change] of [
        ["revision", () => write({ revision: 2 })],
        ["channel", () => write({ dmChannelId: GUILD })],
        ["no file", () => rmSync(googlePolicyPath(hostRoot, AGENT))],
        ["expiry", expire],
      ] as const) {
        started = Promise.withResolvers();
        finish = Promise.withResolvers();
        change();
        const early = send("early");
        write();
        resume();
        const first = send(name);
        const queued = send("queued");
        await started.promise;
        change();
        finish.resolve();
        const results = await Promise.all([early, first, queued]);
        expect(results, name).toEqual([refused, undefined, refused]);
        write();
        resume();
      }
      expect(seen).toEqual(["revision", "channel", "no file", "expiry"]);
      for (const over of [{ status: "revoked" }, { expiresAt: "2001-01-01T00:00:00Z" }]) {
        write(over);
        (await createPiRunSession(config)).dispose();
        expect(await send("closed")).toBe(refused);
      }
      // The grant expires as the read begins.
      write();
      const granted = Object.defineProperty(basePolicy(), "agent", {
        enumerable: true,
        get: () => {
          expire();
          return AGENT;
        },
      });
      expect(pinnedDm(hostRoot, granted).isCurrent()).toBe(false);
    } finally {
      resume();
      delete hooks.bob478;
    }
  });
});
