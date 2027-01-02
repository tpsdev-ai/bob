// bob#579 slice 3 — `provider.fallbacks`: the reader's checks, the start-time
// checks, and the per-entry session the factory builds. No switching happens
// here; slice 4 is the switch.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { wireDiscordCapability } from "../../src/capabilities/discord/capability.js";
import { readProviderField, readProviderLimits } from "../../src/shell/bob-yaml.js";
import { piOpenAiCompletionsModel } from "../../src/shell/init.js";
import { applyModelScaffold } from "../../src/shell/models.js";
import { defaultPersistentFactory, startPersistent } from "../../src/shell/persistent.js";
import { deriveOperatorVariable } from "../../src/shell/provider-custody.js";
import { createProviderEpisode } from "../../src/shell/provider-episode.js";
import { fallbackSessionConfig, prepareFallbacks } from "../../src/shell/provider-fallbacks.js";
import { ProviderRefusedError } from "../../src/shell/provider-refusal.js";
import { loadProviderRegistry, type ProviderRegistry } from "../../src/shell/provider-registry.js";
import { type RunSession, resolveRunConfig } from "../../src/shell/run.js";
import { createBobRuntimeFactory } from "../../src/shell/session.js";

const KEY_A = "sk-fixture-RESIDENT-KEY-DO-NOT-WRITE";
const KEY_B = "sk-fixture-FALLBACK-KEY-DO-NOT-WRITE";
const PRIMARY = "agent-a";
const SECOND = "agent-b";
const DISK = "openai";

let root: string;
const savedEnv = new Map<string, string | undefined>();
const envNames = [
  deriveOperatorVariable(PRIMARY),
  deriveOperatorVariable(SECOND),
  "OPENROUTER_API_KEY",
];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-579-fallback-"));
  for (const name of envNames) savedEnv.set(name, process.env[name]);
});
afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  rmSync(root, { recursive: true, force: true });
});

// Neutral fixture rows: two keyed env rows and three keyless rows (agent-f
// declares no API). The disk row the tests use is bob's own `openai`. The
// request tests give agent-c an address that is not its row's endpoint.
const REGISTRY_YAML = `version: 1
providers:
  - id: agent-a
    aliases: [agent-a-two]
    runtime: agent-a-runtime
    auth: bob/env
    endpoint: https://agent-a.example/v1
    api: openai-completions
  - id: agent-b
    aliases: [agent-b-two]
    runtime: agent-b-runtime
    auth: bob/env
    endpoint: https://agent-b.example/v1
    api: openai-completions
  - id: agent-c
    aliases: []
    runtime: agent-c-runtime
    auth: bob/none
    endpoint: https://agent-c.example/v1
    api: openai-completions
    override: {}
  - id: agent-e
    aliases: []
    runtime: agent-e-runtime
    auth: bob/none
    endpoint: https://agent-e.example/v1
    api: openai-completions
    override: {}
  - id: agent-f
    aliases: []
    runtime: agent-f-runtime
    auth: bob/none
    endpoint: https://agent-f.example/v1
    override: {}
`;

function registry(): ProviderRegistry {
  const path = join(root, "providers.yaml");
  writeFileSync(path, REGISTRY_YAML);
  return loadProviderRegistry({ path });
}

function writeAgent(
  name: string,
  body: {
    provider?: string;
    model?: string;
    baseUrl?: string;
    fallbacks?: string[];
    sections?: string[];
  },
): string {
  const dir = join(root, name);
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"), { recursive: true });
  writeFileSync(
    join(dir, "bob.yaml"),
    [
      "agent:",
      `  id: ${name}`,
      "  role: coder",
      "",
      "provider:",
      `  name: ${body.provider ?? PRIMARY}`,
      `  model: ${body.model ?? "resident-model"}`,
      "  context_window: 65536",
      ...(body.baseUrl !== undefined ? [`  base_url: ${body.baseUrl}`] : []),
      ...(body.fallbacks ?? []),
      "",
      "tools:",
      "  allow:",
      "    - read",
      ...(body.sections ?? []),
      "",
    ].join("\n"),
  );
  return dir;
}

function fallbacksBlock(entries: string[]): string[] {
  return ["  fallbacks:", ...entries];
}

function fakeSession(): RunSession {
  return {
    subscribe: () => () => {},
    async prompt() {},
    dispose() {},
  };
}

async function startError(
  name: string,
  body: { provider?: string; model?: string; sections?: string[] },
  entries: string[],
): Promise<Error> {
  writeAgent(name, { ...body, fallbacks: fallbacksBlock(entries) });
  const err = await startPersistent({
    name,
    agentsRoot: root,
    registry: registry(),
    sessionFactory: async () => fakeSession(),
    log: () => {},
  }).catch((error: unknown) => error);
  if (!(err instanceof Error)) throw new Error("expected a refusal");
  return err;
}

const VALID_BLOCK = [
  "provider:",
  "  name: ollama",
  "  model: primary-model",
  "  context_window: 65536",
  "  fallbacks:",
  "    - name: ollama-newton",
  "      model: newton-model",
  "      context_window: 32768",
  "      base_url: https://newton.example/v1",
  "    - name: openrouter",
  "      model: vendor/model-b",
  "      context_window: 65536",
  "",
].join("\n");

describe("readProviderLimits — provider.fallbacks (#579)", () => {
  it("keeps the owner's order and each entry's fields", () => {
    const limits = readProviderLimits(VALID_BLOCK);
    expect(limits.fallbacks?.map((entry) => entry.name)).toEqual(["ollama-newton", "openrouter"]);
    expect(limits.fallbacks?.[0]).toEqual({
      name: "ollama-newton",
      model: "newton-model",
      contextWindow: 32768,
      baseUrl: "https://newton.example/v1",
    });
    expect(limits.fallbacks?.[1]?.baseUrl).toBeUndefined();
  });

  it("reads four entries, trimmed, beside a primary bob does not support", () => {
    const names = ['" ollama-newton "', "openrouter", "anthropic", "openai"];
    const text = [
      "provider:",
      "  name: azure",
      "  fallbacks:",
      ...names.flatMap((name) => [
        `    - name: ${name}`,
        '      model: " m "',
        "      context_window: 65536",
        ...(name.includes("newton") ? ["      base_url: https://NEWTON.example/v1"] : []),
      ]),
      "",
    ].join("\n");
    const plain = { model: "m", contextWindow: 65536 };
    expect(readProviderLimits(text).fallbacks).toEqual([
      { name: "ollama-newton", ...plain, baseUrl: "https://newton.example/v1" },
      { name: "openrouter", ...plain },
      { name: "anthropic", ...plain },
      { name: "openai", ...plain },
    ]);
  });

  it("reads a provider field as its scalar text", () => {
    for (const [value, expected] of [
      ["123", "123"],
      [`"'omlx'"`, "omlx"],
      ['" omlx "', "omlx"],
      ['" "', undefined],
      ["", undefined],
    ] as const) {
      expect(readProviderField(`provider:\n  name: ${value}\n`, "name")).toBe(expected);
    }
  });

  it("is absent when bob.yaml declares none", () => {
    expect(readProviderLimits("provider:\n  name: ollama\n").fallbacks).toBeUndefined();
  });

  const refusals: Array<[string, string[], string]> = [
    [
      "an unknown key",
      ["    - name: ollama-newton", "      model: m", "      window: 1"],
      "unknown key",
    ],
    ["a missing name", ["    - model: m", "      context_window: 65536"], 'needs a "name"'],
    [
      "a name that is a number",
      ["    - name: 5", "      model: m", "      context_window: 65536"],
      'needs a "name"',
    ],
    [
      "a model that is a number",
      ["    - name: ollama-newton", "      model: 5", "      context_window: 65536"],
      'needs a "model"',
    ],
    [
      "a missing model",
      ["    - name: ollama-newton", "      context_window: 65536"],
      'needs a "model"',
    ],
    [
      "a missing window",
      ["    - name: ollama-newton", "      model: m"],
      'needs a "context_window"',
    ],
    [
      "a pair listed twice",
      [
        "    - name: ollama-newton",
        "      model: m",
        "      context_window: 65536",
        "    - name: ollama-newton",
        "      model: m",
        "      context_window: 65536",
      ],
      "twice",
    ],
    [
      "the primary's pair",
      ["    - name: ollama", "      model: primary-model", "      context_window: 65536"],
      "twice",
    ],
    [
      "a repeated runtime id",
      [
        "    - name: anthropic",
        "      model: m",
        "      context_window: 65536",
        "    - name: exe-dev-gateway",
        "      model: m2",
        "      context_window: 65536",
      ],
      'resolve to pi\'s "anthropic" provider',
    ],
    ["an entry that is not a mapping", ["    - ollama-newton"], "must be a mapping"],
    ["an empty entry", ["    -"], "must be a mapping"],
    ["an entry that is a list", ["    - [ollama-newton]"], "must be a mapping"],
    [
      "a provider bob does not support",
      ["    - name: azure", "      model: m", "      context_window: 65536"],
      "which bob does not support",
    ],
    [
      "a base_url that is not a string",
      [
        "    - name: ollama-newton",
        "      model: m",
        "      context_window: 65536",
        "      base_url: 1",
      ],
      '"base_url" must be an http/https URL string',
    ],
    [
      "a base_url with a query",
      [
        "    - name: ollama-newton",
        "      model: m",
        "      context_window: 65536",
        "      base_url: https://x.example/v1?k=1",
      ],
      "query string",
    ],
  ];
  for (const [title, entries, needle] of refusals) {
    it(`refuses ${title}, naming the entry and the line of the list`, () => {
      const text = [
        "provider:",
        "  name: ollama",
        "  model: primary-model",
        "  context_window: 65536",
        "  fallbacks:",
        ...entries,
        "",
      ].join("\n");
      expect(() => readProviderLimits(text)).toThrow("line 5: provider.fallbacks[");
      expect(() => readProviderLimits(text)).toThrow(needle);
    });
  }

  it.each([
    [
      ["    - model: m", "      context_window: 65536"],
      'needs a "name" (the provider to fall back to).',
    ],
    [["    - ollama-newton"], "each entry must be a mapping with name, model and context_window."],
  ])("says %j and nothing else about it", (entries, said) => {
    const head = ["provider:", "  name: ollama", "  model: own", "  context_window: 65536"];
    // The line is that of the key, in quotes too.
    for (const key of ["fallbacks", "'fallbacks'"]) {
      let message = "";
      try {
        readProviderLimits([...head, `  ${key}:`, ...entries, ""].join("\n"));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe(`bob.yaml "provider:" block, line 5: provider.fallbacks[0]: ${said}`);
    }
  });

  it("refuses a provider's second name, naming the entry that repeats it", () => {
    const read = (...names: string[]) =>
      readProviderLimits(
        [
          "provider:",
          "  name: agent-a",
          "  fallbacks:",
          ...names.flatMap((name) => [
            `    - name: ${name}`,
            "      model: m",
            "      context_window: 65536",
          ]),
          "",
        ].join("\n"),
        registry(),
      );
    expect(() => read("agent-a-two")).toThrow(
      'provider.fallbacks[0]: agent-a-two and agent-a both resolve to pi\'s "agent-a-runtime"',
    );
    expect(() => read("agent-b", "agent-b-two")).toThrow(
      'provider.fallbacks[1]: agent-b-two and agent-b both resolve to pi\'s "agent-b-runtime"',
    );
  });

  it("names the entry and the key for a bad context_window", () => {
    const text = [
      "provider:",
      "  name: ollama",
      "  model: primary-model",
      "  context_window: 65536",
      "  fallbacks:",
      "    - name: ollama-newton",
      "      model: m",
      "      context_window: nope",
      "",
    ].join("\n");
    expect(() => readProviderLimits(text)).toThrow("provider.fallbacks[0]:");
    expect(() => readProviderLimits(text)).toThrow(
      '"context_window" must be a positive whole number of tokens',
    );
  });

  it("reads the primary's name as a number, so an entry cannot repeat its runtime", () => {
    const text = [
      "provider:",
      "  name: 123",
      "  model: primary-model",
      "  context_window: 65536",
      "  fallbacks:",
      '    - name: "123"',
      "      model: m",
      "      context_window: 65536",
      "",
    ].join("\n");
    expect(() => readProviderLimits(text)).toThrow("provider.fallbacks[0]");
    expect(() => readProviderLimits(text)).toThrow("lists 123 twice");
  });

  it("refuses an empty list and more than four entries", () => {
    const head = ["provider:", "  name: ollama", "  model: p", "  context_window: 65536"];
    expect(() => readProviderLimits([...head, "  fallbacks: []"].join("\n"))).toThrow(
      "provider.fallbacks: must list 1 to 4 entries.",
    );
    expect(() => readProviderLimits([...head, "  fallbacks: omlx"].join("\n"))).toThrow(
      "provider.fallbacks: must be a list",
    );
    const five = Array.from({ length: 5 }, (_, i) => [
      `    - name: ollama-newton`,
      `      model: m${i}`,
      "      context_window: 65536",
    ]).flat();
    expect(() => readProviderLimits([...head, "  fallbacks:", ...five].join("\n"))).toThrow(
      "1 to 4 entries",
    );
  });
});

it("the README's bob.yaml example is one the reader accepts (#579)", () => {
  const readme = readFileSync(join(import.meta.dir, "../../README.md"), "utf8");
  const example = readme.match(/## Model budget\n[\s\S]*?```yaml\n([\s\S]*?)```/)?.[1] ?? "";
  expect(readProviderLimits(example).fallbacks?.map((entry) => entry.name)).toEqual([
    "omlx",
    "anthropic",
  ]);
});

describe("prepareFallbacks at start (#579)", () => {
  function setKeys(): void {
    process.env[deriveOperatorVariable(PRIMARY)] = KEY_A;
    process.env[deriveOperatorVariable(SECOND)] = KEY_B;
  }

  it("refuses an unset env key, naming the entry and the variable", async () => {
    setKeys();
    delete process.env[deriveOperatorVariable(SECOND)];
    const err = await startError(PRIMARY, {}, [
      `    - name: ${SECOND}`,
      "      model: fallback-model",
      "      context_window: 65536",
    ]);
    expect(err.message).toContain("provider.fallbacks[0]");
    expect(err.message).toContain(deriveOperatorVariable(SECOND));
    expect(err.message).not.toContain(KEY_A);
    // The key's own refusal starts with "bob: " too; the line has it once.
    expect(err.message.match(/bob: /g)).toHaveLength(1);
  });

  it("refuses a disk row with no stored credential", async () => {
    setKeys();
    writeAgent(PRIMARY, {});
    writeFileSync(join(root, PRIMARY, ".pi-agent", "auth.json"), "{}");
    const err = await startError(PRIMARY, {}, [
      `    - name: ${DISK}`,
      "      model: disk-model",
      "      context_window: 65536",
    ]);
    expect(err.message).toContain("provider.fallbacks[0]");
    expect(err.message).toContain("no stored credential");
  });

  it.each([
    ["amazon-bedrock", "bedrock-converse-stream"],
    ["google-vertex", "google-vertex"],
    ["agent-g", "bedrock-converse-stream"],
  ])(
    "refuses %s on %s, as the primary and as an entry: a probe has no limit there",
    async (provider, api) => {
      setKeys();
      const files = join(root, PRIMARY, ".pi-agent");
      mkdirSync(files, { recursive: true });
      writeFileSync(
        join(files, "models.json"),
        JSON.stringify({
          providers: {
            [provider]: {
              baseUrl: "http://127.0.0.1:9",
              api,
              models: [{ ...piOpenAiCompletionsModel({ model: "m" }), api }],
            },
          },
        }),
      );
      writeFileSync(
        join(files, "auth.json"),
        JSON.stringify({ [provider]: { type: "api_key", key: "fixture" } }),
      );
      const entry = (name: string) => [
        `    - name: ${name}`,
        "      model: m",
        "      context_window: 65536",
      ];
      const asPrimary = await startError(PRIMARY, { provider, model: "m" }, entry(SECOND));
      expect(asPrimary.message).toContain(
        `bob: provider: ${provider}/m is not supported with provider.fallbacks yet`,
      );
      // Without a credential too: a login would not help.
      for (const stored of [undefined, "{}"]) {
        if (stored !== undefined) writeFileSync(join(files, "auth.json"), stored);
        const asEntry = await startError(PRIMARY, {}, entry(provider));
        expect(asEntry.message).toContain(
          `bob: provider.fallbacks[0]: ${provider}/m is not supported as a fallback yet`,
        );
      }
    },
  );

  it("refuses a primary whose stored key is an environment reference", async () => {
    setKeys();
    const files = join(root, PRIMARY, ".pi-agent");
    mkdirSync(files, { recursive: true });
    const entry = [`    - name: ${SECOND}`, "      model: m", "      context_window: 65536"];
    const body = { provider: "openai", model: "gpt-5.6-sol" };
    writeFileSync(
      join(files, "auth.json"),
      JSON.stringify({ openai: { type: "api_key", key: "$OPENAI_API_KEY" } }),
    );
    const err = await startError(PRIMARY, body, entry);
    expect(err.message).toContain(
      "bob: provider: the stored key for openai refers to an environment variable",
    );
    expect(err.message).toContain(`bob login ${PRIMARY} openai`);
    // `bob login` refuses a damaged store, so the login is no remedy there.
    writeFileSync(
      join(files, "auth.json"),
      JSON.stringify({
        openai: { type: "api_key", key: "$OPENAI_API_KEY" },
        other: { type: "api_key", key: 1 },
      }),
    );
    const damaged = await startError(PRIMARY, body, entry);
    expect(damaged.message).toContain("bob: provider: ");
    expect(damaged.message).toContain("Remedy: repair that file, then start again.");
    expect(damaged.message).not.toContain("bob login");
    // The key itself is accepted.
    writeFileSync(
      join(files, "auth.json"),
      JSON.stringify({ openai: { type: "api_key", key: "sk-fixture" } }),
    );
    setKeys();
    const handle = await startPersistent({
      name: PRIMARY,
      agentsRoot: root,
      registry: registry(),
      sessionFactory: async () => fakeSession(),
      log: () => {},
    });
    await handle.shutdown();
  });

  it("starts a keyless primary although auth.json has an environment reference for it: it uses no stored key", async () => {
    setKeys();
    const entry = [`    - name: ${SECOND}`, "      model: m", "      context_window: 65536"];
    writeAgent(PRIMARY, { provider: "agent-c", model: "m", fallbacks: fallbacksBlock(entry) });
    writeFileSync(
      join(root, PRIMARY, ".pi-agent", "auth.json"),
      JSON.stringify({ "agent-c-runtime": { type: "api_key", key: "$OPENAI_API_KEY" } }),
    );
    const handle = await startPersistent({
      name: PRIMARY,
      agentsRoot: root,
      registry: registry(),
      sessionFactory: async () => fakeSession(),
      log: () => {},
    });
    await handle.shutdown();
  });

  it("leaves an entry in the agent's files for an `env` row to the session build, which says to remove it", async () => {
    const files = join(root, PRIMARY, ".pi-agent");
    const lines = (name: string, model: string) => [
      `    - name: ${name}`,
      `      model: ${model}`,
      "      context_window: 65536",
    ];
    const openai = { type: "api_key", key: "sk-fixture" };
    const reference = { type: "api_key", key: "$OPENAI_API_KEY" };
    const bedrock = {
      baseUrl: "http://127.0.0.1:9",
      api: "bedrock-converse-stream",
      models: [{ ...piOpenAiCompletionsModel({ model: "m" }), api: "bedrock-converse-stream" }],
    };
    const residentBedrock = {
      ...bedrock,
      models: [
        {
          ...piOpenAiCompletionsModel({ model: "resident-model" }),
          api: "bedrock-converse-stream",
        },
      ],
    };
    for (const [auth, providers, named] of [
      [{ openai, "agent-a-runtime": reference }, {}, "an auth.json entry for agent-a-runtime"],
      [{ openai }, { "agent-b-runtime": bedrock }, "a providers.agent-b-runtime entry"],
      [{ openai }, { "agent-a-runtime": residentBedrock }, "a providers.agent-a-runtime entry"],
    ] as const) {
      setKeys();
      const entries = [...lines(SECOND, "m"), ...lines(DISK, "gpt-5.6-sol")];
      writeAgent(PRIMARY, { fallbacks: fallbacksBlock(entries) });
      writeFileSync(join(files, "auth.json"), JSON.stringify(auth));
      writeFileSync(join(files, "models.json"), JSON.stringify({ providers }));
      const start = startPersistent({
        name: PRIMARY,
        agentsRoot: root,
        registry: registry(),
        log: () => {},
      });
      const err = await start.catch((error: unknown) => error as Error);
      expect((err as Error).message).toContain(`carries ${named}`);
      expect((err as Error).message).toContain("Remove this entry.");
    }
  });

  it("refuses a stored key that is an environment reference", async () => {
    setKeys();
    writeAgent(PRIMARY, {});
    writeFileSync(
      join(root, PRIMARY, ".pi-agent", "auth.json"),
      JSON.stringify({ openai: { type: "api_key", key: "${GEMINI_API_KEY}" } }),
    );
    const err = await startError(PRIMARY, {}, [
      `    - name: ${DISK}`,
      "      model: disk-model",
      "      context_window: 65536",
    ]);
    expect(err.message).toContain("provider.fallbacks[0]");
    expect(err.message).toContain("refers to an environment variable");
    expect(err.message).toContain(`bob login ${PRIMARY} openai`);
  });

  it.each([
    ["an empty key", { type: "api_key", key: "" }],
    ["no key", { type: "api_key" }],
    ["bob's placeholder", { type: "api_key", key: "REPLACE_WITH_YOUR_API_KEY" }],
    ["a command", { type: "api_key", key: "!printf key" }],
  ])("refuses a stored credential with %s, naming the login", async (_title, credential) => {
    setKeys();
    writeAgent(PRIMARY, {});
    writeFileSync(
      join(root, PRIMARY, ".pi-agent", "auth.json"),
      JSON.stringify({ openai: credential }),
    );
    const err = await startError(PRIMARY, {}, [
      `    - name: ${DISK}`,
      "      model: gpt-5.4",
      "      context_window: 65536",
    ]);
    expect(err.message).toContain("provider.fallbacks[0]");
    expect(err.message).toContain("cannot be used");
    expect(err.message).toContain('not an empty value, a placeholder or a "!" command');
    expect(err.message).toContain(`bob login ${PRIMARY} openai`);
  });

  it.each([
    ["not JSON", "{oops"],
    ["null for this provider", '{"openai":null}'],
    ["invalid for another provider", '{"openai":{"type":"api_key","key":"k"},"zai":{"type":"x"}}'],
  ])("refuses an auth.json that is %s, naming the file and no login", async (_title, auth) => {
    setKeys();
    writeAgent(PRIMARY, {});
    writeFileSync(join(root, PRIMARY, ".pi-agent", "auth.json"), auth);
    const err = await startError(PRIMARY, {}, [
      `    - name: ${DISK}`,
      "      model: gpt-5.4",
      "      context_window: 65536",
    ]);
    expect(err.message).toContain("provider.fallbacks[0]");
    expect(err.message).toContain("auth.json");
    expect(err.message).not.toContain("bob login");
  });

  it("starts a VM-authenticated entry whose address and stand-in key are in the agent's files, as its own row and window", async () => {
    setKeys();
    writeAgent(PRIMARY, {
      fallbacks: [
        "  max_output_tokens: 1000",
        ...fallbacksBlock([
          "    - name: exe-dev-gateway",
          "      model: claude-sonnet-4-6",
          "      context_window: 200000",
        ]),
      ],
    });
    const files = join(root, PRIMARY, ".pi-agent");
    const endpoint = "http://169.254.169.254/gateway/llm/anthropic";
    const settings = (baseUrl: string | undefined, key: string) => {
      const anthropic = baseUrl === undefined ? undefined : { baseUrl };
      writeFileSync(
        join(files, "models.json"),
        JSON.stringify({ providers: anthropic === undefined ? {} : { anthropic } }),
      );
      writeFileSync(join(files, "auth.json"), key);
    };
    const key = '{"anthropic":{"type":"api_key","key":"exe-gateway-placeholder"}}';
    const repair = "Remedy: repair that file, then start again.";
    for (const [baseUrl, stored, said = "exe-dev-gateway needs its address and a stand-in key"] of [
      [undefined, key],
      ["https://api.anthropic.com", key],
      [endpoint, "{}"],
      [endpoint, key.replace("anthropic", "openai")],
      [endpoint, "{oops", `auth.json is not valid JSON. ${repair}`],
      [
        endpoint,
        key.replace("}}", '},"openai":{"type":"api_key","key":1}}'),
        `provider "openai" fails bob's conservative store validation. ${repair}`,
      ],
      [endpoint, '{"anthropic":{"type":"api_key"}}'],
      [endpoint, key.replace("exe-gateway-placeholder", "")],
      [endpoint, key.replace("exe-gateway-placeholder", "$ANTHROPIC_API_KEY")],
      [endpoint, key.replace("exe-gateway-placeholder", "!printf k")],
      [endpoint, '{"anthropic":{"type":"oauth","access":"a","refresh":"r","expires":1}}'],
    ] as Array<[string | undefined, string, string?]>) {
      settings(baseUrl, stored);
      const err = await startPersistent({
        name: PRIMARY,
        agentsRoot: root,
        registry: registry(),
        sessionFactory: async () => fakeSession(),
        log: () => {},
      }).catch((error: unknown) => error as Error);
      expect((err as Error).message).toContain("bob: provider.fallbacks[0]: ");
      expect((err as Error).message).toContain(said);
    }
    settings(endpoint, key);
    const handle = await startPersistent({
      name: PRIMARY,
      agentsRoot: root,
      registry: registry(),
      sessionFactory: async () => fakeSession(),
      log: () => {},
    });
    await handle.shutdown();
    const reg = registry();
    const { config, fallbacks } = resolveRunConfig({
      name: PRIMARY,
      agentsRoot: root,
      registry: reg,
    });
    const own = fallbackSessionConfig(config, fallbacks?.[0] as never, reg);
    expect(own.providerRecord?.id).toBe("exe-dev-gateway");
    expect(config.modelLimits?.maxOutputTokens).toBe(1000);
    // The output cap is the primary's own.
    expect(own.modelLimits).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      contextWindow: 200000,
    });
    expect(own.yamlModel).toEqual({ provider: "anthropic", model: "claude-sonnet-4-6" });
  });

  it("refuses a keyless entry whose model models.json does not have, naming bob models", async () => {
    setKeys();
    const entry = ["    - name: agent-e", "      model: m", "      context_window: 65536"];
    const address = "      base_url: https://own.example/v1";
    for (const [lines, needs, remedy] of [
      [entry, "https://agent-e.example/v1", "give this entry a base_url and"],
      [[...entry, address], "https://own.example/v1", "check the model id and"],
    ] as const) {
      const err = await startError(PRIMARY, {}, [...lines]);
      expect(err.message).toContain("provider.fallbacks[0]: a keyless entry needs");
      expect(err.message).toContain(`model at ${needs} in models.json`);
      expect(err.message).toContain(`${remedy} run bob models ${PRIMARY}.`);
    }
  });

  it("says nothing about fallbacks at the start of an agent without them", async () => {
    setKeys();
    writeAgent(PRIMARY, {});
    const lines: string[] = [];
    const handle = await startPersistent({
      name: PRIMARY,
      agentsRoot: root,
      registry: registry(),
      sessionFactory: async () => fakeSession(),
      log: (line) => lines.push(line),
    });
    await handle.shutdown();
    expect(lines.filter((line) => line.includes("fallbacks"))).toEqual([]);
  });

  it("refuses a provider pi does not know, naming models.json before the login", async () => {
    setKeys();
    const err = await startError(PRIMARY, {}, [
      "    - name: ollama-cloud",
      "      model: some-model",
      "      context_window: 65536",
    ]);
    expect(err.message).toContain("provider.fallbacks[0]: pi does not know the provider");
    expect(err.message).toContain(join(root, PRIMARY, ".pi-agent", "models.json"));
    expect(err.message).toContain(`then run bob login ${PRIMARY} ollama-cloud`);
  });

  it("refuses a model pi does not know, naming the model id remedy", async () => {
    setKeys();
    writeAgent(PRIMARY, {});
    writeFileSync(
      join(root, PRIMARY, ".pi-agent", "auth.json"),
      JSON.stringify({ openai: { type: "api_key", key: "stored-key" } }),
    );
    writeFileSync(join(root, PRIMARY, ".pi-agent", "models.json"), '{"providers":{}}');
    const err = await startError(PRIMARY, {}, [
      `    - name: ${DISK}`,
      "      model: unknown-model",
      "      context_window: 65536",
    ]);
    expect(err.message).toContain("provider.fallbacks[0]");
    expect(err.message).toContain("check the model id");
  });

  it("refuses a window too small to compact, with and without a threshold", async () => {
    setKeys();
    const entries = [
      `    - name: ${SECOND}`,
      "      model: fallback-model",
      "      context_window: 36384",
    ];
    const err = await startError(PRIMARY, {}, entries);
    expect(err.message).toContain("provider.fallbacks[0]");
    expect(err.message).toContain("no room to compact");
    setKeys();
    const withThreshold = await startError(
      PRIMARY,
      { sections: ["session:", "  compaction_threshold: 0.5"] },
      [`    - name: ${SECOND}`, "      model: fallback-model", "      context_window: 40000"],
    );
    expect(withThreshold.message).toContain("provider.fallbacks[0]");
    expect(withThreshold.message).toContain("too small to compact");
  });

  it("refuses a discord agent with no notice_channel", async () => {
    setKeys();
    const err = await startError(
      PRIMARY,
      {
        sections: [
          "capabilities:",
          "  - discord",
          "discord:",
          `  tokenFile: ${join(root, "discord.token")}`,
          "  channelIds:",
          '    - "123456789012345678"',
        ],
      },
      [`    - name: ${SECOND}`, "      model: fallback-model", "      context_window: 65536"],
    );
    expect(err.message).toContain("provider.fallbacks[0]");
    expect(err.message).toContain("provider.notice_channel");
  });

  it("starts a discord agent with a notice_channel, and with a window that has room", async () => {
    const discord = [
      "capabilities:",
      "  - discord",
      "discord:",
      `  tokenFile: ${join(root, "discord.token")}`,
      "  channelIds:",
      '    - "123456789012345678"',
    ];
    const threshold = ["session:", "  compaction_threshold: 0.5"];
    for (const [provider, sections, window] of [
      [['  notice_channel: "123456789012345678"'], discord, 65536],
      [[], threshold, 65536],
      [[], [], 36385],
    ] as const) {
      setKeys();
      const entry = [`    - name: ${SECOND}`, "      model: m", `      context_window: ${window}`];
      writeAgent(PRIMARY, {
        fallbacks: [...provider, ...fallbacksBlock(entry)],
        sections: [...sections],
      });
      const lines: string[] = [];
      const handle = await startPersistent({
        name: PRIMARY,
        agentsRoot: root,
        registry: registry(),
        sessionFactory: async () => fakeSession(),
        log: (line) => lines.push(line),
      });
      await handle.shutdown();
      expect(lines.join("\n")).toContain("provider.fallbacks: 1 checked");
    }
  });

  it("names the second entry when that one is wrong, and counts both when they pass", async () => {
    const lines: string[] = [];
    const start = (window: number) => {
      setKeys();
      process.env.OPENROUTER_API_KEY = KEY_B;
      writeAgent(PRIMARY, {
        fallbacks: fallbacksBlock([
          `    - name: ${SECOND}`,
          "      model: m",
          "      context_window: 65536",
          "    - name: openrouter",
          "      model: vendor/model-b",
          `      context_window: ${window}`,
        ]),
      });
      return startPersistent({
        name: PRIMARY,
        agentsRoot: root,
        registry: registry(),
        sessionFactory: async () => fakeSession(),
        log: (line) => lines.push(line),
      });
    };
    await expect(start(10000)).rejects.toThrow("provider.fallbacks[1]: a 10000-token window");
    expect(lines.join("\n")).not.toContain("provider.fallbacks");
    const handle = await start(65536);
    await handle.shutdown();
    expect(lines.join("\n")).toContain("[bob] provider.fallbacks: 2 checked; a refused turn runs");
  });

  it("checks an entry against bob's own providers when the start is given no registry", async () => {
    process.env.OPENROUTER_API_KEY = KEY_B;
    const entry = ["    - name: openrouter", "      model: m", "      context_window: 65536"];
    writeAgent(PRIMARY, { provider: "ollama", fallbacks: fallbacksBlock(entry) });
    const lines: string[] = [];
    const handle = await startPersistent({
      name: PRIMARY,
      agentsRoot: root,
      sessionFactory: async () => fakeSession(),
      log: (line) => lines.push(line),
    });
    await handle.shutdown();
    expect(lines.join("\n")).toContain("provider.fallbacks: 1 checked");
    expect(process.env.OPENROUTER_API_KEY).toBeUndefined();
  });

  it("starts a reachy agent with its listed fallback", async () => {
    setKeys();
    writeAgent(PRIMARY, {
      sections: [
        "capabilities:",
        "  - reachy",
        "reachy:",
        `  socket: ${join(root, "reachy.sock")}`,
        '  sidecarVersion: "1"',
      ],
      fallbacks: fallbacksBlock([
        `    - name: ${SECOND}`,
        "      model: fallback-model",
        "      context_window: 65536",
      ]),
    });
    const logs: string[] = [];
    const handle = await startPersistent({
      name: PRIMARY,
      agentsRoot: root,
      registry: registry(),
      sessionFactory: async () => fakeSession(),
      log: (line) => logs.push(line),
    });
    await handle.shutdown();
    expect(logs).toContain(
      "[bob] provider.fallbacks: 1 checked; a refused turn runs on the next listed provider",
    );
  });

  it("refuses an env key of two spaces, naming the variable", async () => {
    setKeys();
    process.env[deriveOperatorVariable(SECOND)] = "  ";
    const err = await startError(PRIMARY, {}, [
      `    - name: ${SECOND}`,
      "      model: fallback-model",
      "      context_window: 65536",
    ]);
    expect(err.message).toContain("provider.fallbacks[0]");
    expect(err.message).toContain(deriveOperatorVariable(SECOND));
  });

  it("takes every listed key out of the environment", async () => {
    setKeys();
    process.env.OPENROUTER_API_KEY = KEY_B;
    writeAgent(PRIMARY, {
      fallbacks: fallbacksBlock([
        `    - name: ${SECOND}`,
        "      model: fallback-model",
        "      context_window: 65536",
        "    - name: openrouter",
        "      model: vendor/model-b",
        "      context_window: 65536",
      ]),
    });
    const { custodyKeys } = await prepareFallbacks({
      agent: PRIMARY,
      config: resolveRunConfig({ name: PRIMARY, agentsRoot: root, registry: registry() }).config,
      entries:
        readProviderLimits(readFileSync(join(root, PRIMARY, "bob.yaml"), "utf8")).fallbacks ?? [],
      agentDir: join(root, PRIMARY, ".pi-agent"),
      registry: registry(),
      capabilities: [],
    });
    expect(process.env[deriveOperatorVariable(SECOND)]).toBeUndefined();
    expect(process.env.OPENROUTER_API_KEY).toBeUndefined();
    expect(custodyKeys.get(deriveOperatorVariable(SECOND))).toBe(KEY_B);
    expect(custodyKeys.get("OPENROUTER_API_KEY")).toBe(KEY_B);
  });

  it("takes the keys before the first session, which removes them from the environment", async () => {
    setKeys();
    process.env.OPENROUTER_API_KEY = KEY_B;
    writeAgent(PRIMARY, {
      fallbacks: fallbacksBlock([
        "    - name: openrouter",
        "      model: vendor/model-b",
        "      context_window: 65536",
      ]),
    });
    // The real session factory: no stand-in session.
    const handle = await startPersistent({
      name: PRIMARY,
      agentsRoot: root,
      registry: registry(),
      log: () => {},
    });
    await handle.shutdown();
    expect(process.env.OPENROUTER_API_KEY).toBeUndefined();
  });

  it("checks a provider bob has no row for: openai-codex needs a stored login", async () => {
    setKeys();
    writeAgent(PRIMARY, {});
    writeFileSync(join(root, PRIMARY, ".pi-agent", "auth.json"), "{}");
    const entries = [
      "    - name: openai-codex",
      "      model: gpt-5.6-luna",
      "      context_window: 65536",
    ];
    const err = await startError(PRIMARY, {}, entries);
    expect(err.message).toContain("provider.fallbacks[0]");
    expect(err.message).toContain("no stored credential for openai-codex");
    expect(err.message).toContain(`bob login ${PRIMARY} openai-codex`);

    writeFileSync(
      join(root, PRIMARY, ".pi-agent", "auth.json"),
      JSON.stringify({
        "openai-codex": { type: "oauth", access: "fixture", refresh: "fixture", expires: 1 },
      }),
    );
    const logs: string[] = [];
    const handle = await startPersistent({
      name: PRIMARY,
      agentsRoot: root,
      registry: registry(),
      sessionFactory: async () => fakeSession(),
      log: (m) => logs.push(m),
    });
    expect(logs).toContain(
      "[bob] provider.fallbacks: 1 checked; a refused turn runs on the next listed provider",
    );
    await handle.shutdown();
  });

  it("starts a keyless entry at its row's endpoint without a base_url", async () => {
    setKeys();
    writeAgent(PRIMARY, {
      fallbacks: fallbacksBlock([
        "    - name: agent-c",
        "      model: entry-model",
        "      context_window: 65536",
      ]),
    });
    const model = piOpenAiCompletionsModel({ model: "entry-model", contextWindow: 65536 });
    Object.assign(model, { baseUrl: "https://agent-c.example/v1", api: "openai-completions" });
    writeFileSync(
      join(root, PRIMARY, ".pi-agent", "models.json"),
      JSON.stringify({
        providers: {
          "agent-c-runtime": {
            baseUrl: "https://agent-c.example/v1",
            api: "openai-completions",
            models: [model],
          },
        },
      }),
    );
    const logs: string[] = [];
    const handle = await startPersistent({
      name: PRIMARY,
      agentsRoot: root,
      registry: registry(),
      sessionFactory: async () => fakeSession(),
      log: (m) => logs.push(m),
    });
    expect(logs).toContain(
      "[bob] provider.fallbacks: 1 checked; a refused turn runs on the next listed provider",
    );
    await handle.shutdown();
  });

  it.each([
    ["address is not its row's endpoint", "http://127.0.0.1:9/v1", "openai-completions"],
    ["API is not openai-completions", "https://agent-c.example/v1", "anthropic-messages"],
  ])("refuses a keyless entry whose models.json %s", async (_title, baseUrl, api) => {
    setKeys();
    writeAgent(PRIMARY, {});
    const model = piOpenAiCompletionsModel({ model: "entry-model", contextWindow: 32768 });
    Object.assign(model, { baseUrl, api });
    writeFileSync(
      join(root, PRIMARY, ".pi-agent", "models.json"),
      JSON.stringify({ providers: { "agent-c-runtime": { baseUrl, api, models: [model] } } }),
    );
    const err = await startError(PRIMARY, {}, [
      "    - name: agent-c",
      "      model: entry-model",
      "      context_window: 32768",
    ]);
    expect(err.message).toContain("provider.fallbacks[0]");
    expect(err.message).toContain("give this entry a base_url");
    expect(err.message).toContain(`run bob models ${PRIMARY}`);
  });

  it("starts and logs one line when every entry passes", async () => {
    setKeys();
    writeAgent(PRIMARY, {
      fallbacks: fallbacksBlock([
        `    - name: ${SECOND}`,
        "      model: fallback-model",
        "      context_window: 65536",
      ]),
    });
    const logs: string[] = [];
    const handle = await startPersistent({
      name: PRIMARY,
      agentsRoot: root,
      registry: registry(),
      sessionFactory: async () => fakeSession(),
      log: (m) => logs.push(m),
    });
    expect(logs).toContain(
      "[bob] provider.fallbacks: 1 checked; a refused turn runs on the next listed provider",
    );
    await handle.shutdown();
    expect(logs.join("\n")).not.toContain(KEY_A);
    expect(logs.join("\n")).not.toContain(KEY_B);
  });
});

// ── the factory per entry: its own key, its own address, its own model ──────

const CTX = {
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
};

function sse(): string {
  return (
    'data: {"id":"1","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n' +
    'data: {"id":"1","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n' +
    "data: [DONE]\n\n"
  );
}

function stubFetch() {
  const seen: Array<{ url: string; auth?: string; model?: string }> = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { headers?: HeadersInit; body?: unknown }) => {
    const u = typeof url === "string" ? url : (url as { url: string }).url;
    const headers = new Headers(init?.headers ?? {});
    let model: string | undefined;
    if (typeof init?.body === "string") {
      try {
        model = (JSON.parse(init.body) as { model?: string }).model;
      } catch {
        model = undefined;
      }
    }
    seen.push({ url: u, auth: headers.get("authorization") ?? undefined, model });
    return new Response(sse(), { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof globalThis.fetch;
  return { seen, restore: () => (globalThis.fetch = real) };
}

async function request(rt: ModelRuntime, provider: string, model: string) {
  const stream = rt.streamSimple(rt.getModel(provider, model) as never, CTX as never, {} as never);
  await stream.result?.().catch(() => undefined);
}

describe("the real factory builds a session per entry (#579)", () => {
  it("sends each request to the entry's own address with its own key and model", async () => {
    process.env[deriveOperatorVariable(PRIMARY)] = KEY_A;
    process.env.OPENROUTER_API_KEY = KEY_B;
    const baseUrl = "http://127.0.0.1:9/v1";
    writeAgent(PRIMARY, {});
    const piDir = join(root, PRIMARY, ".pi-agent");
    const model = piOpenAiCompletionsModel({ model: "keyless-model", contextWindow: 40000 });
    Object.assign(model, { baseUrl, api: "openai-completions" });
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "agent-c-runtime": { baseUrl, api: "openai-completions", models: [model] },
        },
      }),
    );
    const reg = registry();
    const { config, policy } = resolveRunConfig({ name: PRIMARY, agentsRoot: root, registry: reg });
    const entries = [
      { name: "openrouter", model: "vendor/model-b", contextWindow: 65536 },
      { name: "agent-c", model: "keyless-model", contextWindow: 40000, baseUrl },
    ];
    const { custodyKeys } = await prepareFallbacks({
      agent: PRIMARY,
      config,
      entries,
      agentDir: config.piAgentDir,
      registry: reg,
      capabilities: [],
    });
    const stub = stubFetch();
    try {
      const resident = await createBobRuntimeFactory({
        config,
        policy,
        registry: reg,
        custodyKeys,
      })({ sessionManager: SessionManager.inMemory(config.cwd) as never });
      await request(
        resident.services.modelRuntime as unknown as ModelRuntime,
        "agent-a-runtime",
        "resident-model",
      );
      const second = await createBobRuntimeFactory({
        config: fallbackSessionConfig(config, entries[0] as never, reg),
        policy,
        registry: reg,
        custodyKeys,
      })({ sessionManager: SessionManager.inMemory(config.cwd) as never });
      await request(
        second.services.modelRuntime as unknown as ModelRuntime,
        "openrouter",
        "vendor/model-b",
      );
      expect(stub.seen.map((s) => s.url)).toEqual([
        "https://agent-a.example/v1/chat/completions",
        "https://openrouter.ai/api/v1/chat/completions",
      ]);
      expect(stub.seen[0]?.auth).toBe(`Bearer ${KEY_A}`);
      expect(stub.seen[1]?.auth).toBe(`Bearer ${KEY_B}`);
      expect(stub.seen[0]?.model).toBe("resident-model");
      expect(stub.seen[1]?.model).toBe("vendor/model-b");
      expect(stub.seen[1]?.auth).not.toContain(KEY_A);

      const keyless = await createBobRuntimeFactory({
        config: fallbackSessionConfig(config, entries[1] as never, reg),
        policy,
        registry: reg,
        custodyKeys,
      })({ sessionManager: SessionManager.inMemory(config.cwd) as never });
      await request(
        keyless.services.modelRuntime as unknown as ModelRuntime,
        "agent-c-runtime",
        "keyless-model",
      );
      expect(stub.seen[2]?.url).toBe("http://127.0.0.1:9/v1/chat/completions");
      // The keyless row carries bob's fixed placeholder, never another provider's key.
      expect(stub.seen[2]?.auth).toBe("Bearer bob-base-url-placeholder-not-a-secret");
      expect(stub.seen[2]?.auth).not.toContain(KEY_A);
      expect(stub.seen[2]?.auth).not.toContain(KEY_B);
      expect(stub.seen[2]?.model).toBe("keyless-model");
      (resident.session as unknown as { dispose(): void }).dispose();
      (second.session as unknown as { dispose(): void }).dispose();
      (keyless.session as unknown as { dispose(): void }).dispose();
    } finally {
      stub.restore();
    }
  });

  it("an entry without a base_url does not inherit the primary's address", async () => {
    process.env[deriveOperatorVariable(PRIMARY)] = KEY_A;
    process.env.OPENROUTER_API_KEY = KEY_B;
    const primaryBase = "http://127.0.0.1:9/v1";
    writeAgent(PRIMARY, { provider: "agent-c", model: "primary-model", baseUrl: primaryBase });
    const piDir = join(root, PRIMARY, ".pi-agent");
    const primaryModel = piOpenAiCompletionsModel({
      model: "primary-model",
      contextWindow: 65536,
    });
    Object.assign(primaryModel, { baseUrl: primaryBase, api: "openai-completions" });
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "agent-c-runtime": {
            baseUrl: primaryBase,
            api: "openai-completions",
            models: [primaryModel],
          },
        },
      }),
    );
    const reg = registry();
    const { config, policy } = resolveRunConfig({ name: PRIMARY, agentsRoot: root, registry: reg });
    const entry = { name: "openrouter", model: "vendor/model-b", contextWindow: 65536 };
    const { custodyKeys } = await prepareFallbacks({
      agent: PRIMARY,
      config,
      entries: [entry],
      agentDir: config.piAgentDir,
      registry: reg,
      capabilities: [],
    });
    const stub = stubFetch();
    try {
      const resident = await createBobRuntimeFactory({
        config,
        policy,
        registry: reg,
        custodyKeys,
      })({ sessionManager: SessionManager.inMemory(config.cwd) as never });
      await request(
        resident.services.modelRuntime as unknown as ModelRuntime,
        "agent-c-runtime",
        "primary-model",
      );
      const second = await createBobRuntimeFactory({
        config: fallbackSessionConfig(config, entry, reg),
        policy,
        registry: reg,
        custodyKeys,
      })({ sessionManager: SessionManager.inMemory(config.cwd) as never });
      await request(
        second.services.modelRuntime as unknown as ModelRuntime,
        "openrouter",
        "vendor/model-b",
      );
      expect(stub.seen.map((s) => s.url)).toEqual([
        `${primaryBase}/chat/completions`,
        "https://openrouter.ai/api/v1/chat/completions",
      ]);
      expect(stub.seen[1]?.auth).toBe(`Bearer ${KEY_B}`);
      (resident.session as unknown as { dispose(): void }).dispose();
      (second.session as unknown as { dispose(): void }).dispose();
    } finally {
      stub.restore();
    }
  });

  it("a second keyed entry fails without the custody step (its variable is removed by the first session)", async () => {
    process.env[deriveOperatorVariable(PRIMARY)] = KEY_A;
    process.env.OPENROUTER_API_KEY = KEY_B;
    writeAgent(PRIMARY, {});
    const reg = registry();
    const { config, policy } = resolveRunConfig({ name: PRIMARY, agentsRoot: root, registry: reg });
    const stub = stubFetch();
    try {
      await createBobRuntimeFactory({ config, policy, registry: reg, custodyKeys: new Map() })({
        sessionManager: SessionManager.inMemory(config.cwd) as never,
      });
      const entry = { name: "openrouter", model: "vendor/model-b", contextWindow: 65536 };
      const err = await createBobRuntimeFactory({
        config: fallbackSessionConfig(config, entry, reg),
        policy,
        registry: reg,
        custodyKeys: new Map(),
      })({ sessionManager: SessionManager.inMemory(config.cwd) as never }).catch(
        (error: unknown) => error as Error,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("OPENROUTER_API_KEY");
      expect((err as Error).message).not.toContain(KEY_B);
    } finally {
      stub.restore();
    }
  });

  it("a keyless entry fails without its address in the config", async () => {
    process.env[deriveOperatorVariable(PRIMARY)] = KEY_A;
    const baseUrl = "http://127.0.0.1:9/v1";
    writeAgent(PRIMARY, {});
    const piDir = join(root, PRIMARY, ".pi-agent");
    const model = piOpenAiCompletionsModel({ model: "keyless-model", contextWindow: 40000 });
    Object.assign(model, { baseUrl, api: "openai-completions" });
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: { "agent-c-runtime": { baseUrl, api: "openai-completions", models: [model] } },
      }),
    );
    const reg = registry();
    const { config, policy } = resolveRunConfig({ name: PRIMARY, agentsRoot: root, registry: reg });
    const entry = { name: "agent-c", model: "keyless-model", contextWindow: 40000, baseUrl };
    const { baseUrl: _drop, ...withoutAddress } = fallbackSessionConfig(config, entry, reg);
    const err = await createBobRuntimeFactory({ config: withoutAddress, policy, registry: reg })({
      sessionManager: SessionManager.inMemory(config.cwd) as never,
    }).catch((error: unknown) => error as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("bob/none requires");
  });

  it("the entry's session is not persistent, writes no session file by default and stays resident", async () => {
    process.env[deriveOperatorVariable(PRIMARY)] = KEY_A;
    writeAgent(PRIMARY, {});
    const reg = registry();
    // As startPersistent resolves it: the resident session is the persistent one.
    const { config } = resolveRunConfig({
      name: PRIMARY,
      agentsRoot: root,
      registry: reg,
      persistent: true,
    });
    config.persistent = true;
    const sessions = join(config.piAgentDir, "sessions");
    expect(existsSync(sessions)).toBe(false);
    const factory = defaultPersistentFactory(reg);
    const entry = { name: "agent-a", model: "agent-a-model", contextWindow: 65536 };
    const own = fallbackSessionConfig(config, entry, reg);
    // `read` stays the confined one: that follows the residency, not `persistent`.
    expect(own.resident).toBe(true);
    const fallback = await factory(own);
    fallback.dispose();
    expect(existsSync(sessions)).toBe(false);
    config.sessionFile = true;
    await factory(config);
    expect(existsSync(sessions)).toBe(true);
  });
});

describe("bob models writes every target with a base_url (#579)", () => {
  function bobYaml(primaryBaseUrl: boolean): void {
    const dir = join(root, PRIMARY);
    mkdirSync(join(dir, ".pi-agent"), { recursive: true });
    writeFileSync(
      join(dir, "bob.yaml"),
      [
        "agent:",
        `  id: ${PRIMARY}`,
        "  role: coder",
        "provider:",
        "  name: agent-c",
        "  model: primary-model",
        "  context_window: 65536",
        ...(primaryBaseUrl ? ["  base_url: http://127.0.0.1:9/v1"] : []),
        "  fallbacks:",
        "    - name: anthropic",
        "      model: no-address",
        "      context_window: 200000",
        "    - name: agent-e",
        "      model: entry-model",
        "      context_window: 32768",
        "      base_url: https://agent-e.example/v1",
        "tools:",
        "  allow:",
        "    - read",
        "",
      ].join("\n"),
    );
  }

  it("writes the primary and the entry with a base_url in one file, and no other entry", () => {
    bobYaml(true);
    const path = applyModelScaffold(PRIMARY, root, registry());
    const document = JSON.parse(readFileSync(path, "utf8")) as {
      providers: Record<
        string,
        { baseUrl: string; models: Array<{ id: string; contextWindow: number }> }
      >;
    };
    expect(Object.keys(document.providers).sort()).toEqual(["agent-c-runtime", "agent-e-runtime"]);
    expect(document.providers["agent-c-runtime"]?.baseUrl).toBe("http://127.0.0.1:9/v1");
    expect(document.providers["agent-e-runtime"]?.baseUrl).toBe("https://agent-e.example/v1");
    const written = document.providers["agent-e-runtime"]?.models ?? [];
    expect(written.map((m) => [m.id, m.contextWindow])).toEqual([["entry-model", 32768]]);
  });

  it("updates an entry's model in place and keeps what models.json has", () => {
    bobYaml(true);
    const path = join(root, PRIMARY, ".pi-agent", "models.json");
    const written = (url: string) => ({ baseUrl: url, api: "openai-completions" });
    const other = { models: [{ id: "x" }] };
    const model = { id: "entry-model", maxTokens: 5 };
    const models = [{ id: "kept" }, { ...model, baseUrl: "https://old.example/v1" }];
    const providers = { other, "agent-e-runtime": { note: "kept", models } };
    writeFileSync(path, JSON.stringify({ providers }));
    applyModelScaffold(PRIMARY, root, registry());
    const document = JSON.parse(readFileSync(path, "utf8")) as {
      providers: Record<string, { models: unknown[] }>;
    };
    const entry = written("https://agent-e.example/v1");
    expect(document.providers.other).toEqual(other);
    expect(document.providers["agent-e-runtime"]).toEqual({
      note: "kept",
      ...entry,
      models: [{ id: "kept" }, { ...model, ...entry }],
    });
    expect(document.providers["agent-c-runtime"]?.models).toEqual([
      expect.objectContaining({
        id: "primary-model",
        contextWindow: 65536,
        ...written("http://127.0.0.1:9/v1"),
      }),
    ]);
  });

  it("allows an agent whose primary has no base_url but whose entry has one", () => {
    bobYaml(false);
    const path = applyModelScaffold(PRIMARY, root, registry());
    const document = JSON.parse(readFileSync(path, "utf8")) as {
      providers: Record<string, unknown>;
    };
    expect(Object.keys(document.providers)).toEqual(["agent-e-runtime"]);
  });

  const PAIR = ["  name: agent-c", "  model: primary-model"];
  const WINDOW = "  context_window: 65536";
  const ENTRY = [
    "  fallbacks:",
    "    - name: agent-e",
    "      model: entry-model",
    "      context_window: 32768",
    "      base_url: https://agent-e.example/v1",
  ];
  it.each([
    ["no target names a base_url", [...PAIR, WINDOW], "{}", "provider.base_url is required"],
    [
      "the primary has a base_url and no window",
      [...PAIR, "  base_url: http://127.0.0.1:9/v1"],
      "{}",
      "provider.context_window is required",
    ],
    [
      "providers is not a mapping",
      [...PAIR, WINDOW, ...ENTRY],
      '{"providers":[]}',
      "invalid providers in",
    ],
    [
      "an entry's provider is not a mapping",
      [...PAIR, WINDOW, ...ENTRY],
      '{"providers":{"agent-e-runtime":[]}}',
      "invalid provider agent-e-runtime",
    ],
    [
      "an entry's provider holds models that are not a list",
      [...PAIR, WINDOW, ...ENTRY],
      '{"providers":{"agent-e-runtime":{"models":{}}}}',
      "invalid provider agent-e-runtime",
    ],
    [
      "an entry's provider holds an empty model",
      [...PAIR, WINDOW, ...ENTRY],
      '{"providers":{"agent-e-runtime":{"models":[null]}}}',
      "invalid model entry",
    ],
    [
      "an entry's provider holds a model without an id",
      [...PAIR, WINDOW, ...ENTRY],
      '{"providers":{"agent-e-runtime":{"models":[{}]}}}',
      "invalid model entry",
    ],
  ])("refuses when %s, and leaves the file as it was", (_title, provider, before, needle) => {
    const dir = join(root, PRIMARY);
    mkdirSync(join(dir, ".pi-agent"), { recursive: true });
    writeFileSync(
      join(dir, "bob.yaml"),
      [
        "agent:",
        `  id: ${PRIMARY}`,
        "  role: coder",
        "provider:",
        ...provider,
        "tools:",
        "  allow:",
        "    - read",
        "",
      ].join("\n"),
    );
    const path = join(dir, ".pi-agent", "models.json");
    writeFileSync(path, before);
    expect(() => applyModelScaffold(PRIMARY, root, registry())).toThrow(needle);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("writes nothing when an entry is refused", () => {
    const dir = join(root, PRIMARY);
    mkdirSync(join(dir, ".pi-agent"), { recursive: true });
    writeFileSync(
      join(dir, "bob.yaml"),
      [
        "agent:",
        `  id: ${PRIMARY}`,
        "  role: coder",
        "provider:",
        "  name: agent-c",
        "  model: primary-model",
        "  context_window: 65536",
        "  base_url: http://127.0.0.1:9/v1",
        "  fallbacks:",
        "    - name: agent-f",
        "      model: entry-model",
        "      context_window: 32768",
        "      base_url: https://agent-f.example/v1",
        "tools:",
        "  allow:",
        "    - read",
        "",
      ].join("\n"),
    );
    const path = join(dir, ".pi-agent", "models.json");
    const before = '{"providers":{"keep":{"baseUrl":"https://keep.example/v1"}}}\n';
    writeFileSync(path, before);
    expect(() => applyModelScaffold(PRIMARY, root, registry())).toThrow(
      "declares no supported API",
    );
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});

// A fallback session's config must not hand over the one notice slot: the session
// closes, and the owner must still be told. No session is built here.
describe("a fallback session does not take the notice slot (#579 slice 4)", () => {
  it("the all-refused notice goes out through the resident session's sender", async () => {
    const replies: string[] = [];
    const fallbackReplies: string[] = [];
    const clientFor = (into: string[]) =>
      ({
        on() {},
        async reply(_channelId: string, text: string) {
          into.push(text);
          return { messageId: "m1" };
        },
      }) as never;
    const client = clientFor(replies);
    const episode = createProviderEpisode({
      path: join(root, "provider-refusal.json"),
      providers: [
        { provider: "agent-a-runtime", model: "model-a" },
        { provider: "agent-b-runtime", model: "model-b" },
      ],
      log: () => {},
      now: () => new Date(0),
    });
    const residentNotice = { channelId: "111", setSender: episode.setNoticeSender };
    const pi = { registerTool() {}, on() {} } as never;
    wireDiscordCapability({
      pi,
      client,
      config: { tokenFile: join(root, "discord.token"), channelIds: ["111"] },
      notice: residentNotice,
      log: () => {},
    });
    // With the hand-over in its config, a fallback session's capability would
    // become the sender.
    const config = fallbackSessionConfig(
      { providerNotice: residentNotice } as never,
      { name: SECOND, model: "model-b", contextWindow: 65_536 } as never,
      registry(),
    );
    if (config.providerNotice !== undefined) {
      wireDiscordCapability({
        pi,
        client: clientFor(fallbackReplies),
        config: { tokenFile: join(root, "discord.token"), channelIds: ["111"] },
        notice: config.providerNotice,
        log: () => {},
      });
    }

    episode.turnRefused(
      0,
      new ProviderRefusedError({ class: "limit", provider: "agent-a-runtime", model: "model-a" }),
    );
    episode.turnRefused(
      1,
      new ProviderRefusedError({ class: "down", provider: "agent-b-runtime", model: "model-b" }),
    );
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    // The hand-over line and then the all-refused line go out through the resident
    // session's capability; the fallback's sends none.
    expect(replies).toHaveLength(2);
    expect(replies[1]).toContain("None of my model providers answers now.");
    expect(fallbackReplies).toHaveLength(0);
  });
});
