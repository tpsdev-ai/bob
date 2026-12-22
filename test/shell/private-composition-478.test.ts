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

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { googlePolicyPath, writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { initAgent } from "../../src/shell/init.js";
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
import { AGENT, basePolicy, DM } from "./google-fake-478.js";

let root: string;
let agentsRoot: string;
let hostRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-478-composition-"));
  agentsRoot = join(root, "agents");
  hostRoot = join(root, "host");
  initAgent({
    name: AGENT,
    role: "ea",
    provider: "ollama",
    model: "m",
    contextWindow: 262_144,
    baseUrl: "http://127.0.0.1:11434/v1",
    agentsRoot,
    flairKeysDir: join(root, ".flair", "keys"),
    skipFlair: true,
  });
  writeGooglePolicy(hostRoot, basePolicy());
});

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

// Both production session builders on a REAL resolved jarvis: bob.yaml and the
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

  /** Rewrite the agent as a resident jarvis: a web agent, or an office one with explicit web false. */
  function jarvis(kind: "web" | "office") {
    const path = join(agentsRoot, AGENT, "bob.yaml");
    const tokenFile = join(root, "bot.token");
    writeFileSync(tokenFile, "not-a-real-token\n");
    const flair = [
      "  url: http://127.0.0.1:19926",
      `  agentId: ${AGENT}`,
      `  keyFile: ${join(root, "a.key")}`,
    ];
    const [head] = readFileSync(path, "utf8")
      .replace("role: ea", "role: jarvis")
      .split(/^(?:resident|tools):/m);
    const body =
      kind === "web"
        ? ["tools:", "  allow: [web_fetch]", "capabilities: [web]"]
        : [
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
    writeFileSync(path, [head, "resident: true", ...body, ""].join("\n"));
    return resolveRunConfig({ name: AGENT, agentsRoot, hostRoot });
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
    it(`production-policy (${builder}): inherited web refuses naming the setting; explicit false starts; without a policy it starts`, async () => {
      const refusal = await start(jarvis("web")).then(
        (active) => `started with ${active.join(", ")}`,
        (err: Error) => err.message,
      );
      expect(refusal).toContain("refusing a Google-granted agent's session at configuration");
      expect(refusal).toContain("allowResidentWeb is true (set tools.allowResidentWeb: false");
      expect(refusal).toContain("the session holds web");

      expect(await start(jarvis("office"))).toEqual(
        JARVIS_TOOLS.filter((name) => !name.startsWith("web_")).sort(),
      );

      rmSync(join(hostRoot, "google"), { recursive: true, force: true });
      expect(await start(jarvis("web"))).toEqual(["web_fetch"]);
    });
  }

  it("policy-source: a malformed installed policy refuses before the session composes; an absent one starts", async () => {
    delete process.env.BOB_CAP_DISCORD;
    writeFileSync(googlePolicyPath(hostRoot, AGENT), "{}\n");
    await expect(BUILDERS.createPiRunSession(jarvis("office"))).rejects.toThrow(
      /is malformed .*refusing/,
    );
    // The factory sets the capability environment only after the policy read.
    expect(process.env.BOB_CAP_DISCORD).toBeUndefined();
    rmSync(googlePolicyPath(hostRoot, AGENT));
    expect(await BUILDERS.createPiRunSession(jarvis("office"))).toContain("discord_reply");
  });

  it("closed-stays-private: a revoking, revoked or expired policy still protects its DM; the guild channel works", async () => {
    const realFetch = globalThis.fetch;
    const posts: string[] = [];
    globalThis.fetch = (async (url: unknown) => {
      posts.push(new URL(String(url)).pathname);
      return Response.json({ id: "9" });
    }) as unknown as typeof fetch;
    try {
      for (const over of [
        { status: "revoking" },
        { status: "revoked" },
        { expiresAt: "2001-01-01T00:00:00Z" },
      ]) {
        writeGooglePolicy(hostRoot, basePolicy(over));
        const session = (await createPiRunSession(jarvis("office").config)) as unknown as Built;
        const call = (name: string, params: Record<string, unknown>) =>
          session._toolRegistry.get(name)?.execute("call", params, undefined, undefined);
        const label = JSON.stringify(over);
        posts.length = 0;
        for (const [name, args] of [
          ["discord_reply", { text: "x" }],
          ["discord_react", { messageId: "1", emoji: "ok" }],
          ["discord_fetch", {}],
        ] as const) {
          await expect(call(name, { channelId: DM, ...args }), `${name} ${label}`).rejects.toThrow(
            "discord: protected DM unavailable",
          );
        }
        expect(posts, label).toEqual([]);
        await call("discord_reply", { channelId: GUILD, text: "x" });
        expect(posts, label).toEqual([`/api/v10/channels/${GUILD}/messages`]);
        session.dispose();
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
