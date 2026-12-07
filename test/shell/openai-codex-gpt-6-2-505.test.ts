// bob#505: an agent whose bob.yaml model setting names openai-codex
// gpt-6.2-sol or gpt-6.2-astra gets that model from pi 1.7.0's catalog through
// bob's run config and session factory. The agent is created with model-a, so
// its models.json declares no gpt-6.2 entry. No prompt is sent; fetch is
// replaced with one that refuses, and the test asserts it was not called.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { initAgent } from "../../src/shell/init.js";
import { resolveRunConfig } from "../../src/shell/run.js";
import { createBobRuntimeFactory } from "../../src/shell/session.js";

let root: string;
let realFetch: typeof fetch;
let fetches: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-505-codex-"));
  fetches = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    fetches.push(String(url));
    throw new Error("no network in this test");
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  rmSync(root, { recursive: true, force: true });
});

describe("bob#505: openai-codex gpt-6.2 models through bob's model selection", () => {
  it.each(["gpt-6.2-sol", "gpt-6.2-astra"])(
    "an agent whose bob.yaml selects openai-codex %s gets pi's catalog model",
    async (model) => {
      const agentsRoot = join(root, "agents");
      const { agentDir } = initAgent({
        name: "agent-a",
        role: "ea",
        provider: "openai-codex",
        model: "model-a",
        contextWindow: 200_000,
        agentsRoot,
        flairKeysDir: join(root, "keys"),
        skipFlair: true,
      });
      // The model setting names the gpt-6.2 model; no capabilities (so no
      // Flair call) and no tools.
      const yamlPath = join(agentDir, "bob.yaml");
      const yaml = readFileSync(yamlPath, "utf8");
      const tools = yaml.indexOf("\ntools:\n");
      if (tools < 0 || !yaml.includes("  model: model-a\n")) {
        throw new Error("unexpected scaffolded bob.yaml");
      }
      writeFileSync(
        yamlPath,
        `${yaml.slice(0, tools).replace("  model: model-a\n", `  model: ${model}\n`)}\ntools:\n  allow: []\n`,
      );

      const { config, policy } = resolveRunConfig({ name: "agent-a", agentsRoot });
      expect([config.provider, config.model]).toEqual(["openai-codex", model]);
      const { session } = await createBobRuntimeFactory({
        config,
        policy,
        deps: { log: () => {}, exit: () => {} },
      })({ sessionManager: SessionManager.inMemory(config.cwd) });
      try {
        const selected = (session as unknown as { model?: Record<string, unknown> }).model;
        // api, reasoning and maxTokens are the catalog entry's.
        expect([
          selected?.provider,
          selected?.id,
          selected?.api,
          selected?.reasoning,
          selected?.maxTokens,
        ]).toEqual(["openai-codex", model, "openai-codex-responses", true, 128_000]);
      } finally {
        session.dispose();
      }
      expect(fetches).toEqual([]);
    },
    30_000,
  );
});
