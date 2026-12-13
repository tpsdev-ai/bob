// bob#534: a non-web runtime session carries the identity line and a contract.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { buildIdentityLine, readBuildInfo } from "../../src/shell/build-info.js";
import { initAgent } from "../../src/shell/init.js";
import {
  buildAppendSystemPrompt,
  type RunSessionConfig,
  resolveRunConfig,
} from "../../src/shell/run.js";
import {
  auditWebSession,
  contractBlockFor,
  createBobRuntimeFactory,
} from "../../src/shell/session.js";

const STUB_PROVIDER = "bob-stub";
const STUB_MODEL = "stub-1";
const SOUL_SENTINEL = "SOUL-SENTINEL-534";
const INFO = { version: "1.2.3", commit: "abcdef1234567890abcdef1234567890abcdef12", dirty: true };
const LINE = "Running bob 1.2.3, commit abcdef123456, with uncommitted changes";

let root: string;
let agentsRoot: string;
let agentDir: string;
let cwd: string;
let piAgentDir: string;
let savedWeb: string | undefined;

beforeEach(() => {
  savedWeb = process.env.BOB_CAP_WEB;
  root = mkdtempSync(join(tmpdir(), "bob-build-identity-"));
  agentsRoot = join(root, "agents");
  const res = initAgent({
    name: "testbot",
    role: "ea",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    contextWindow: 200_000,
    agentsRoot,
    flairKeysDir: join(root, ".flair", "keys"),
    skipFlair: true,
  });
  agentDir = res.agentDir;
  cwd = join(agentDir, "work");
  piAgentDir = join(agentDir, ".pi-agent");
  writeFileSync(join(agentDir, "soul.md"), `${SOUL_SENTINEL}\n`);
});

afterEach(() => {
  if (savedWeb === undefined) delete process.env.BOB_CAP_WEB;
  else process.env.BOB_CAP_WEB = savedWeb;
  rmSync(root, { recursive: true, force: true });
});

async function stubRuntime(): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({ modelsPath: null });
  runtime.registerProvider(STUB_PROVIDER, {
    name: "Bob Stub",
    apiKey: "stub-key",
    api: "bob-stub-api",
    baseUrl: "http://localhost:0",
    streamSimple: (() => {
      throw new Error("the stub model must not be called");
    }) as never,
    models: [
      {
        id: STUB_MODEL,
        name: "Stub",
        api: "bob-stub-api",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 4096,
      },
    ],
  });
  return runtime;
}

describe("the appended system prompt", () => {
  for (const soul of ["absent", "empty"] as const) {
    it(`a non-web runtime configuration with the soul ${soul} carries only the identity line`, () => {
      if (soul === "absent") rmSync(join(agentDir, "soul.md"));
      else writeFileSync(join(agentDir, "soul.md"), "");
      const resolved = resolveRunConfig({ name: "testbot", agentsRoot });
      expect(resolved.config.appendSystemPrompt).toBe(buildIdentityLine(readBuildInfo()));
    });
  }

  it("Bob adds one build-identity line after any soul text in non-web runtime configurations.", async () => {
    const append = buildAppendSystemPrompt(agentDir, INFO);
    expect(append).toBe(`${SOUL_SENTINEL}\n${LINE}`);

    const runtime = await stubRuntime();
    const resolved = resolveRunConfig({ name: "testbot", agentsRoot });
    const config: RunSessionConfig = {
      ...resolved.config,
      provider: STUB_PROVIDER,
      providerRecord: undefined,
      model: STUB_MODEL,
      modelLimits: { provider: STUB_PROVIDER, model: STUB_MODEL, contextWindow: 200_000 },
      taskContract: "report the fixture result",
    };
    const factory = createBobRuntimeFactory({
      config,
      policy: resolved.policy,
      modelRuntime: runtime,
    });
    const result = (await factory({
      cwd,
      agentDir: piAgentDir,
      sessionManager: SessionManager.inMemory(cwd) as never,
    })) as unknown as { session: { systemPrompt?: string; dispose(): void } };
    try {
      const prompt = result.session.systemPrompt ?? "";
      const line = buildIdentityLine(readBuildInfo());
      expect(prompt).toContain(SOUL_SENTINEL);
      expect(prompt).toContain(line);
      expect(prompt.split(line)).toHaveLength(2);
      expect(prompt.match(/^Running bob /gm)).toHaveLength(1);
      expect(prompt).toContain(contractBlockFor(config) as string);
      expect(prompt.indexOf(line)).toBeGreaterThan(prompt.indexOf(SOUL_SENTINEL));
    } finally {
      result.session.dispose();
    }
  });
});

for (const withSoul of [false, true]) {
  it(`starts a resolved web session without an identity line, soul present: ${withSoul}`, async () => {
    const web = initAgent({
      name: "webbot",
      role: "ea",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      contextWindow: 200_000,
      agentsRoot,
      skipFlair: true,
      capabilities: ["web"],
      toolAllow: ["web_fetch"],
    });
    if (!withSoul) rmSync(join(web.agentDir, "soul.md"));
    const { config, policy } = resolveRunConfig({ name: "webbot", agentsRoot });
    config.provider = STUB_PROVIDER;
    config.providerRecord = undefined;
    config.model = STUB_MODEL;
    config.modelLimits = { provider: STUB_PROVIDER, model: STUB_MODEL, contextWindow: 200_000 };
    config.taskContract = "fetch the page named by the operator";
    expect(config.appendSystemPrompt).toBe("");
    const factory = createBobRuntimeFactory({ config, policy, modelRuntime: await stubRuntime() });
    const result = await factory({
      cwd: config.cwd,
      agentDir: config.piAgentDir,
      sessionManager: SessionManager.inMemory(config.cwd) as never,
    });
    const session = result.session as unknown as {
      readonly systemPrompt: string;
      readonly sessionManager: unknown;
      getActiveToolNames(): string[];
      dispose(): void;
    };
    try {
      expect(session.systemPrompt).not.toContain("Running bob ");
      expect(() =>
        auditWebSession({
          session,
          loader: result.services.resourceLoader,
          config,
          contractBlock: contractBlockFor(config) as string,
          checkedSessionManager: session.sessionManager,
        }),
      ).not.toThrow();
    } finally {
      session.dispose();
    }
  });
}
