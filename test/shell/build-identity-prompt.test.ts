// bob#534: the appended system prompt ends with the build-identity line, and
// a real pi session carries that append after the soul text.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { initAgent } from "../../src/shell/init.js";
import {
  buildAppendSystemPrompt,
  type RunSessionConfig,
  resolveRunConfig,
} from "../../src/shell/run.js";
import { createBobRuntimeFactory } from "../../src/shell/session.js";

const STUB_PROVIDER = "bob-stub";
const STUB_MODEL = "stub-1";
const SOUL_SENTINEL = "SOUL-SENTINEL-534";
const INFO = { version: "1.2.3", commit: "abcdef1234567890", dirty: true };
const LINE = "Running bob 1.2.3, commit abcdef123456, with uncommitted changes";

let root: string;
let agentsRoot: string;
let agentDir: string;
let cwd: string;
let piAgentDir: string;

beforeEach(() => {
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
  it("ends with the build-identity line, after the soul text", async () => {
    const append = buildAppendSystemPrompt(agentDir, INFO);
    expect(append.endsWith(LINE)).toBe(true);

    const runtime = await stubRuntime();
    const config: RunSessionConfig = {
      ...resolveRunConfig({ name: "testbot", agentsRoot }).config,
      provider: STUB_PROVIDER,
      providerRecord: undefined,
      model: STUB_MODEL,
      modelLimits: { provider: STUB_PROVIDER, model: STUB_MODEL, contextWindow: 200_000 },
      extensionSources: [],
      tools: ["read"],
      appendSystemPrompt: append,
    };
    const factory = createBobRuntimeFactory({
      config,
      policy: { tools: config.tools, excludeTools: [], resident: false, allowResidentShell: false },
      modelRuntime: runtime,
    });
    const result = (await factory({
      cwd,
      agentDir: piAgentDir,
      sessionManager: SessionManager.inMemory(cwd) as never,
    })) as unknown as { session: { systemPrompt?: string; dispose(): void } };
    const prompt = result.session.systemPrompt ?? "";
    result.session.dispose();

    expect(prompt).toContain(SOUL_SENTINEL);
    expect(prompt).toContain(append);
    expect(prompt.indexOf(LINE)).toBeGreaterThan(prompt.indexOf(SOUL_SENTINEL));
  });
});
