// bob#488: a private session holds only the tools allowed for every reason its
// provenance tag was made private with. `voice-transcript` allows `reachy_say`;
// `google-read` allows the calendar and mail read tools.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { initAgent } from "../../src/shell/init.js";
import { ProvenanceTag } from "../../src/shell/provenance-guard.js";
import { resolveRunConfig } from "../../src/shell/run.js";
import { type BobFactoryInput, createBobRuntimeFactory } from "../../src/shell/session.js";
import { AGENT } from "./google-fake-478.js";

let root: string;
let agentsRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-488-reasons-"));
  agentsRoot = join(root, "agents");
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
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const SAY = "reachy_say";
const notOnGoogleRead = new RegExp(`${SAY} is not on the google-read session's tool allow-list`);

/** A session through bob's factory on `tag`, holding `tools`; pi's session is scripted. */
async function sessionOnTag(
  tag: ProvenanceTag,
  tools: string[],
  extra: Partial<BobFactoryInput> = {},
) {
  const { config } = resolveRunConfig({ name: AGENT, agentsRoot });
  const exits: number[] = [];
  let disposals = 0;
  const session = {
    getActiveToolNames: () => [...tools],
    reload: async () => {},
    bindExtensions: async () => {},
    dispose: () => {
      disposals += 1;
    },
    agent: { streamFunction: () => undefined },
    settingsManager: {
      getCompactionSettings: () => ({ enabled: false, reserveTokens: 1, keepRecentTokens: 1 }),
    },
    steer: () => {},
    subscribe: () => () => {},
  };
  const factory = createBobRuntimeFactory({
    config: { ...config, extensionSources: [], capabilityBySource: {}, resident: false },
    policy: { tools: [...tools], excludeTools: [], resident: false, allowResidentShell: false },
    buildSession: (async () => ({ session })) as never,
    deps: { log: () => {}, exit: (code) => exits.push(code) },
    provenance: tag,
    ...extra,
  });
  const cwd = join(agentsRoot, AGENT, "work");
  const created = await factory({
    cwd,
    agentDir: config.piAgentDir,
    sessionManager: SessionManager.inMemory(cwd) as never,
  }).then(
    () => "created",
    (err: Error) => err.message,
  );
  return { created, exits, session, disposals: () => disposals };
}

function voiceTag(): ProvenanceTag {
  const tag = new ProvenanceTag();
  tag.write("private", "voice-transcript");
  return tag;
}

describe("bob#488 every private reason's allow-list", () => {
  it("a session configured google-read on a tag already private for voice-transcript is refused at configuration when it holds reachy_say", async () => {
    const refused = await sessionOnTag(voiceTag(), [SAY], { privateSession: "google-read" });
    expect(refused.created).toMatch(notOnGoogleRead);
    // Control: the same session holding no tool is created.
    const control = await sessionOnTag(voiceTag(), [], { privateSession: "google-read" });
    expect(control.created).toBe("created");
  });

  it("a session on a tag that records a second reason is refused by its reload audit when it holds a tool that reason does not allow", async () => {
    const tag = voiceTag();
    const s = await sessionOnTag(tag, [SAY]);
    expect(s.created).toBe("created");
    try {
      tag.write("private", "google-read");
    } catch {
      // the promotion-time refusal is the next case; this one is about the reload audit
    }
    const reload = await s.session.reload().then(
      () => "no refusal",
      (err: Error) => err.message,
    );
    expect({ exited: s.exits.includes(1), reload }).toEqual({
      exited: true,
      reload: expect.stringMatching(notOnGoogleRead),
    });
  });

  it("a promotion that adds a stricter reason refuses a session holding a tool that reason does not allow", async () => {
    const tag = voiceTag();
    const s = await sessionOnTag(tag, [SAY]);
    expect(s.created).toBe("created");
    const promotion = (() => {
      try {
        tag.write("private", "google-read");
        return "no refusal";
      } catch (err) {
        return (err as Error).message;
      }
    })();
    expect({ promotion, exits: s.exits, disposals: s.disposals() }).toEqual({
      promotion: expect.stringMatching(notOnGoogleRead),
      exits: [1],
      disposals: 1,
    });
  });
});
