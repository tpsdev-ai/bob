import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BobYamlError,
  readAgentRole,
  readBlock,
  readBobYamlText,
  readCapabilities,
  readCron,
  readExplorationBudget,
  readPrivateAnswers,
  readProviderField,
  readProviderLimits,
  readResident,
  readRunLimits,
  readSessionBudget,
  readToolLoopLimit,
  readTools,
  readWorkRoot,
} from "../../src/shell/bob-yaml.js";

describe("readCapabilities", () => {
  it("reads a block-sequence list", () => {
    const yaml = [
      "agent:",
      "  id: pulse",
      "",
      "capabilities:",
      "  - discord",
      "  - flair",
      "  - mail",
      "",
      "tools:",
      "  allow:",
      "    - read",
      "",
    ].join("\n");
    expect(readCapabilities(yaml)).toEqual(["discord", "flair", "mail"]);
  });

  it("reads an inline-flow list", () => {
    expect(readCapabilities("capabilities: [discord, flair]")).toEqual(["discord", "flair"]);
  });

  it("strips quotes from list items", () => {
    const yaml = ["capabilities:", '  - "discord"', "  - 'flair'", ""].join("\n");
    expect(readCapabilities(yaml)).toEqual(["discord", "flair"]);
  });

  it("returns [] when the field is absent", () => {
    expect(readCapabilities("provider:\n  name: anthropic\n")).toEqual([]);
  });

  it("returns [] for an empty inline list", () => {
    expect(readCapabilities("capabilities: []")).toEqual([]);
  });

  it("keeps an unquoted number in an inline list as text", () => {
    expect(readCapabilities("capabilities: [001, 123456789012345678]")).toEqual([
      "001",
      "123456789012345678",
    ]);
  });

  it("keeps every digit of a quoted number in an inline list", () => {
    expect(readCapabilities('capabilities: ["123456789012345678"]')).toEqual([
      "123456789012345678",
    ]);
  });

  it("takes a comment off a block item after a bracket in the value", () => {
    expect(readCapabilities("capabilities:\n  - prefix['x # a note\n")).toEqual(["prefix['x"]);
  });

  it("stops at the next top-level key", () => {
    const yaml = [
      "capabilities:",
      "  - discord",
      "provider:",
      "  name: anthropic",
      "  model: x",
      "",
    ].join("\n");
    // `name`/`model` under provider must NOT bleed into the list.
    expect(readCapabilities(yaml)).toEqual(["discord"]);
  });

  it("skips comments inside the block", () => {
    const yaml = ["capabilities:", "  # a comment", "  - discord", ""].join("\n");
    expect(readCapabilities(yaml)).toEqual(["discord"]);
  });
});

describe("readBlock", () => {
  it("reads a flat scalar block, coercing types", () => {
    const yaml = [
      "discord:",
      "  bot_token_file: ~/.tps/secrets/pulse-discord",
      "  dispatch_all: true",
      "  max_retries: 3",
      "",
      "provider:",
      "  name: anthropic",
      "",
    ].join("\n");
    expect(readBlock(yaml, "discord")).toEqual({
      bot_token_file: "~/.tps/secrets/pulse-discord",
      dispatch_all: true,
      max_retries: 3,
    });
  });

  it("returns undefined when the block is absent", () => {
    expect(readBlock("provider:\n  name: anthropic\n", "discord")).toBeUndefined();
  });

  it("returns {} for a present-but-empty block", () => {
    const yaml = ["discord:", "", "provider:", "  name: anthropic", ""].join("\n");
    expect(readBlock(yaml, "discord")).toEqual({});
  });

  it("does not read keys from a sibling block", () => {
    const yaml = ["discord:", "  token: a", "flair:", "  url: b", ""].join("\n");
    expect(readBlock(yaml, "discord")).toEqual({ token: "a" });
    expect(readBlock(yaml, "flair")).toEqual({ url: "b" });
  });

  it("strips quotes from scalar values", () => {
    const yaml = ["discord:", '  token: "secret"', ""].join("\n");
    expect(readBlock(yaml, "discord")).toEqual({ token: "secret" });
  });

  it("reads a nested block-sequence list (channelIds)", () => {
    const yaml = [
      "discord:",
      "  tokenFile: ~/.tps/secrets/pulse-discord",
      "  channelIds:",
      "    - '111'",
      "    - '222'",
      "  dispatchAll: true",
      "",
      "provider:",
      "  name: anthropic",
      "",
    ].join("\n");
    expect(readBlock(yaml, "discord")).toEqual({
      tokenFile: "~/.tps/secrets/pulse-discord",
      channelIds: ["111", "222"],
      dispatchAll: true,
    });
  });

  it("reads a nested inline-flow list", () => {
    const yaml = ["discord:", "  channelIds: [111, 222, 333]", ""].join("\n");
    expect(readBlock(yaml, "discord")).toEqual({ channelIds: [111, 222, 333] });
  });

  it("treats an empty list key as []", () => {
    const yaml = ["discord:", "  channelIds:", "  tokenFile: /p", ""].join("\n");
    expect(readBlock(yaml, "discord")).toEqual({ channelIds: [], tokenFile: "/p" });
  });

  it("does not let a sibling block's list bleed in", () => {
    const yaml = ["discord:", "  channelIds:", "    - '111'", "flair:", "  url: b", ""].join("\n");
    expect(readBlock(yaml, "discord")).toEqual({ channelIds: ["111"] });
    expect(readBlock(yaml, "flair")).toEqual({ url: "b" });
  });
});

// A block sequence whose items are one-level mappings. The observatory
// capability's `agents` needs this: before it was supported, `- agentId: x`
// coerced to the STRING "agentId: x", the item's second key was hoisted into
// the enclosing block, and every later item was dropped — a wrong value that
// looked plausible enough to ship. See issue #77.
describe("readBlock — block sequence of mappings", () => {
  it("reads a list of single-key mappings", () => {
    const yaml = ["observatory:", "  agents:", "    - agentId: testbot", ""].join("\n");
    expect(readBlock(yaml, "observatory")).toEqual({ agents: [{ agentId: "testbot" }] });
  });

  it("reads multi-key items, keeping each item's keys in that item", () => {
    const yaml = [
      "observatory:",
      "  observatoryUrl: http://127.0.0.1:9926",
      "  officeId: rockit",
      "  agents:",
      "    - agentId: flint",
      "      name: Flint",
      "      role: Strategy",
      "    - agentId: anvil",
      "      type: agent",
      "  staleThresholdSeconds: 600",
      "",
      "provider:",
      "  name: anthropic",
      "",
    ].join("\n");
    // Every assertion here fails under the old reader: `agents` was
    // ["agentId: flint", "agentId: anvil"], `name`/`role`/`type` were hoisted
    // to the block, and `staleThresholdSeconds` still landed correctly only by
    // accident of ordering.
    expect(readBlock(yaml, "observatory")).toEqual({
      observatoryUrl: "http://127.0.0.1:9926",
      officeId: "rockit",
      agents: [
        { agentId: "flint", name: "Flint", role: "Strategy" },
        { agentId: "anvil", type: "agent" },
      ],
      staleThresholdSeconds: 600,
    });
  });

  it("coerces item values the same way scalar sub-keys are coerced", () => {
    const yaml = [
      "observatory:",
      "  agents:",
      "    - agentId: a",
      "      port: 9926",
      "      enabled: true",
      "      quoted: '9926'",
      "      path: /a/b.key",
      "",
    ].join("\n");
    expect(readBlock(yaml, "observatory")).toEqual({
      agents: [{ agentId: "a", port: 9926, enabled: true, quoted: "9926", path: "/a/b.key" }],
    });
  });

  it("supports an inline-flow list as an item value", () => {
    const yaml = ["observatory:", "  agents:", "    - agentId: a", "      tags: [x, y]", ""].join(
      "\n",
    );
    expect(readBlock(yaml, "observatory")).toEqual({
      agents: [{ agentId: "a", tags: ["x", "y"] }],
    });
  });

  it("ends the list at a sibling sub-key and at the next column-0 key", () => {
    const yaml = [
      "observatory:",
      "  agents:",
      "    - agentId: a",
      "  officeId: rockit",
      "flair:",
      "  url: b",
      "",
    ].join("\n");
    expect(readBlock(yaml, "observatory")).toEqual({
      agents: [{ agentId: "a" }],
      officeId: "rockit",
    });
    expect(readBlock(yaml, "flair")).toEqual({ url: "b" });
  });

  it("skips comments and blank lines between items", () => {
    const yaml = [
      "observatory:",
      "  agents:",
      "    # the first agent",
      "    - agentId: a",
      "",
      "    - agentId: b",
      "",
    ].join("\n");
    expect(readBlock(yaml, "observatory")).toEqual({
      agents: [{ agentId: "a" }, { agentId: "b" }],
    });
  });

  // The colon-must-be-followed-by-space rule. Without it a list of URLs turns
  // into a list of objects keyed `http`, which is the same class of silent
  // wrong parse this fix exists to remove.
  it("keeps a scalar item that merely CONTAINS a colon a scalar", () => {
    const yaml = [
      "discord:",
      "  hosts:",
      "    - http://a.example",
      "    - 09:00",
      "    - 'k: v'",
      "",
    ].join("\n");
    expect(readBlock(yaml, "discord")).toEqual({
      hosts: ["http://a.example", "09:00", "k: v"],
    });
  });
});

// Shapes the reader deliberately does NOT support. Each must throw rather than
// return something plausible — a silent wrong parse is how #77 reached a
// published package.
describe("readBlock — unsupported shapes throw", () => {
  const cases: Array<[string, string[]]> = [
    ["a nested mapping under a sub-key", ["x:", "  a:", "    b: 1"]],
    ["a nested mapping under a valued sub-key", ["x:", "  a: 1", "    b: 2"]],
    ["a sub-key with no value inside a list item", ["x:", "  l:", "    - a: 1", "      b:"]],
    ["a nested list inside a list item", ["x:", "  l:", "    - a: 1", "      - b"]],
    ["a list of lists", ["x:", "  l:", "    - - a"]],
    ["an empty dash", ["x:", "  l:", "    -", "      a: 1"]],
    ["a list mixing scalar then mapping items", ["x:", "  l:", "    - a", "    - b: 1"]],
    ["a list mixing mapping then scalar items", ["x:", "  l:", "    - b: 1", "    - a"]],
    ["a flow mapping as a sub-key value", ["x:", "  a: { b: 1 }"]],
    ["a flow mapping as an item value", ["x:", "  l:", "    - a: { b: 1 }"]],
    ["a flow mapping as a whole item", ["x:", "  l:", "    - { a: 1 }"]],
    ["ragged list-item indentation", ["x:", "  l:", "    - a: 1", "      - a: 2"]],
    ["a list item with no sub-key opening a list", ["x:", "  a: 1", "  - b"]],
    ["a block that is itself a list", ["x:", "  - a", "  - b"]],
    ["an unrecognized line", ["x:", "  not a key value pair"]],
    ["an unrecognized line inside a list item", ["x:", "  l:", "    - a: 1", "      nope"]],
    ["an outdented line", ["x:", "    a: 1", "  b: 2"]],
  ];

  for (const [label, lines] of cases) {
    it(`throws on ${label}`, () => {
      expect(() => readBlock(`${lines.join("\n")}\n`, "x")).toThrow(BobYamlError);
    });
  }

  it("names the block and the 1-based line, and never echoes a value", () => {
    const yaml = [
      "other:",
      "  k: v",
      "x:",
      "  token: super-secret-value",
      "    nested: 1",
      "",
    ].join("\n");
    let err: unknown;
    try {
      readBlock(yaml, "x");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BobYamlError);
    const e = err as BobYamlError;
    expect(e.key).toBe("x");
    expect(e.line).toBe(5);
    expect(e.message).toContain('bob.yaml "x:" block, line 5');
    // The value on the preceding line must never reach the message/log.
    expect(e.message).not.toContain("super-secret-value");
  });

  it("only throws for the block asked for, not a malformed sibling", () => {
    const yaml = ["good:", "  a: 1", "bad:", "  n:", "    m: 2", ""].join("\n");
    expect(readBlock(yaml, "good")).toEqual({ a: 1 });
    expect(() => readBlock(yaml, "bad")).toThrow(BobYamlError);
  });
});

describe("readToolLoopLimit (bob#143)", () => {
  it("reads the limit, and rejects an unknown key", () => {
    expect(readToolLoopLimit("run:\n  tool_loop_limit: 3\n")).toBe(3);
    expect(readToolLoopLimit("agent:\n  id: x\n")).toBeUndefined();
    expect(() => readToolLoopLimit("run:\n  tool_loop_limt: 3\n")).toThrow(
      /unknown key "tool_loop_limt"/,
    );
  });

  it("rejects a __proto__ key instead of losing it", () => {
    for (const value of ["1", "[a]", "x"]) {
      let err: unknown;
      try {
        readToolLoopLimit(`run:\n  __proto__: ${value}\n`);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(BobYamlError);
      expect((err as BobYamlError).message).toBe(
        'bob.yaml "run:" block, line 2: "__proto__" is a reserved key and is not supported.',
      );
    }
  });
});

describe("readBlock — reserved keys", () => {
  it("rejects __proto__ as a direct sub-key and inside a list item", () => {
    expect(() => readBlock("x:\n  __proto__: 1\n", "x")).toThrow(/"__proto__" is a reserved key/);
    expect(() => readBlock("x:\n  items:\n    - name: a\n      __proto__: 1\n", "x")).toThrow(
      /line 4: "__proto__" is a reserved key/,
    );
    expect(() => readBlock("x:\n  items:\n    - __proto__: 1\n", "x")).toThrow(
      /line 3: "__proto__" is a reserved key/,
    );
  });
});

describe("readProviderLimits — notice_channel (#579)", () => {
  const block = (value: string): string =>
    `provider:\n  name: anthropic\n  model: m\n  context_window: 100000\n${value}`;

  it("reads a quoted 17-20 digit channel id as a string", () => {
    expect(
      readProviderLimits(block('  notice_channel: "123456789012345678"\n')).noticeChannel,
    ).toBe("123456789012345678");
  });

  it("refuses an unquoted number and says to quote it", () => {
    expect(() => readProviderLimits(block("  notice_channel: 123456789012345678\n"))).toThrow(
      "must be quoted",
    );
    expect(() => readProviderLimits(block("  notice_channel: 123456789012345678\n"))).toThrow(
      "may round",
    );
  });

  it("refuses the wrong length or a non-digit", () => {
    expect(() => readProviderLimits(block('  notice_channel: "1234567890123456"\n'))).toThrow(
      "must be a string of 17 to 20 digits",
    );
    expect(() => readProviderLimits(block('  notice_channel: "12345678901234567a"\n'))).toThrow(
      "must be a string of 17 to 20 digits",
    );
  });

  it("leaves noticeChannel undefined when absent", () => {
    expect(readProviderLimits(block("")).noticeChannel).toBeUndefined();
  });
});

// tpsdev-ai/bob#619: a `#` comment behind a value, a list item, an inline list
// or a name is not part of the value.
describe("readBlock — YAML comments (#619)", () => {
  const cases: Array<[name: string, yaml: string, expected: Record<string, unknown>]> = [
    ["behind a value", ["b:", "  key: value # a note", ""].join("\n"), { key: "value" }],
    [
      "behind a double-quoted value",
      ["b:", '  key: "Look at #team" # a note', ""].join("\n"),
      { key: "Look at #team" },
    ],
    [
      "behind a single-quoted value",
      ["b:", "  key: 'c # d' # a note", ""].join("\n"),
      { key: "c # d" },
    ],
    [
      "behind a list item",
      ["b:", "  key:", "    - item # a note", ""].join("\n"),
      { key: ["item"] },
    ],
    ["behind an inline list", ["b:", "  key: [a, b] # a note", ""].join("\n"), { key: ["a", "b"] }],
    [
      "behind a value with a tab before the hash",
      ["b:", "  key: value\t# a note", ""].join("\n"),
      { key: "value" },
    ],
    [
      "after an apostrophe in a bracket in the middle of a value",
      ["b:", "  key: prefix['x # a note", ""].join("\n"),
      { key: "prefix['x" },
    ],
    [
      "after a double quote in a bracket in the middle of a value",
      ["b:", '  key: prefix["x # a note', ""].join("\n"),
      { key: 'prefix["x' },
    ],
    [
      "behind a name that opens a list",
      ["b:", "  key: # a note", "    - one", ""].join("\n"),
      { key: ["one"] },
    ],
    [
      "behind a name that opens a block",
      ["b: # a note", "  key: value", ""].join("\n"),
      { key: "value" },
    ],
    ["with no space before the hash", ["b:", "  key: a#b # a note", ""].join("\n"), { key: "a#b" }],
    [
      "after a URL fragment",
      ["b:", "  key: http://host/#part # a note", ""].join("\n"),
      { key: "http://host/#part" },
    ],
    [
      "after an apostrophe inside an unquoted value",
      ["b:", "  key: it's # a note", ""].join("\n"),
      { key: "it's" },
    ],
  ];
  for (const [name, yaml, expected] of cases) {
    it(`takes the comment off ${name}`, () => {
      expect(readBlock(yaml, "b")).toEqual(expected);
    });
  }

  it("keeps a quoted value and a comma in an inline list as text", () => {
    const yaml = ["b:", "  key: [\"123456789012345678\", 'a, b'] # a note", ""].join("\n");
    expect(readBlock(yaml, "b")).toEqual({ key: ["123456789012345678", "a, b"] });
  });

  it("keeps a quoted text with a hash in an inline list", () => {
    const yaml = ["b:", "  key: [\"one # two\", 'three # four'] # note", ""].join("\n");
    expect(readBlock(yaml, "b")).toEqual({ key: ["one # two", "three # four"] });
  });

  it("keeps a quoted list item that holds a hash", () => {
    const yaml = ["b:", "  key:", '    - "a # b" # a note', ""].join("\n");
    expect(readBlock(yaml, "b")).toEqual({ key: ["a # b"] });
  });

  it("keeps every digit of a quoted number in a mapping item", () => {
    const yaml = [
      "b:",
      "  rows:",
      "    - name: a",
      '      ids: ["123456789012345678"] # a note',
      "",
    ].join("\n");
    expect(readBlock(yaml, "b")).toEqual({
      rows: [{ name: "a", ids: ["123456789012345678"] }],
    });
  });
});

describe("readBlock — an escape holds a quoted text open (#619)", () => {
  const escapedDouble = 'say \\"hi\\" in #team # now';
  const escapedSingle = "it''s in #team # now";

  it("keeps a backslash-escaped quote and the text after it", () => {
    const yaml = ["b:", `  key: "${escapedDouble}" # a note`, ""].join("\n");
    expect(readBlock(yaml, "b")).toEqual({ key: escapedDouble });
  });

  it("keeps two single quotes and the text after them", () => {
    const yaml = ["b:", `  key: '${escapedSingle}' # a note`, ""].join("\n");
    expect(readBlock(yaml, "b")).toEqual({ key: escapedSingle });
  });

  it("does not split a list item at a comma after an escape", () => {
    const yaml = ["b:", "  key: [\"a \\\"b\\\", c\", 'it''s, d'] # a note", ""].join("\n");
    expect(readBlock(yaml, "b")).toEqual({ key: ['a \\"b\\", c', "it''s, d"] });
  });

  it("keeps a quoted text that ends in an escaped backslash", () => {
    const yaml = ["b:", '  key: "C:\\\\" # a note', ""].join("\n");
    expect(readBlock(yaml, "b")).toEqual({ key: "C:\\\\" });
  });

  it("ends an unquoted value at a space and a hash, and keeps a quoted one", () => {
    expect(readBlock(["b:", "  key: Post it in #team", ""].join("\n"), "b")).toEqual({
      key: "Post it in",
    });
    expect(readBlock(["b:", '  key: "Post it in #team"', ""].join("\n"), "b")).toEqual({
      key: "Post it in #team",
    });
  });

  it("readCron keeps both escapes", () => {
    const yaml = [
      "cron:",
      "  - name: a",
      `    prompt: "${escapedDouble}" # a note`,
      "  - name: b",
      `    prompt: '${escapedSingle}' # a note`,
      "",
    ].join("\n");
    expect(readCron(yaml)).toEqual([
      { name: "a", prompt: escapedDouble },
      { name: "b", prompt: escapedSingle },
    ]);
  });
});

describe("every bob.yaml reader takes a comment off the line (#619)", () => {
  it("readCapabilities", () => {
    const blockForm = ["capabilities: # a note", "  - discord # a note", "  - flair", ""].join(
      "\n",
    );
    expect(readCapabilities(blockForm)).toEqual(["discord", "flair"]);
    expect(readCapabilities("capabilities: [discord, flair] # a note")).toEqual([
      "discord",
      "flair",
    ]);
  });

  it("readTools", () => {
    const yaml = [
      "tools: # a note",
      "  allow:",
      "    - read # a note",
      "  allowResidentShell: false # a note",
      "",
    ].join("\n");
    expect(readTools(yaml)).toEqual({ allow: ["read"], allowResidentShell: false });
  });

  it("readAgentRole", () => {
    expect(readAgentRole("agent:\n  role: ea # a note\n")).toBe("ea");
  });

  it("readResident", () => {
    expect(readResident("resident: true # a note\n")).toBe(true);
  });

  it("readSessionBudget", () => {
    const yaml = [
      "session: # a note",
      "  compaction_threshold: 0.5 # a note",
      "  thinking: low # a note",
      "",
    ].join("\n");
    expect(readSessionBudget(yaml)).toEqual({ compactionThreshold: 0.5, thinking: "low" });
  });

  it("readRunLimits, readToolLoopLimit and readExplorationBudget", () => {
    const yaml = [
      "run: # a note",
      "  wall_clock_seconds: 1800 # a note",
      "  tool_loop_limit: 4 # a note",
      "  exploration_budget: 6 # a note",
      "",
    ].join("\n");
    expect(readRunLimits(yaml)).toEqual({ wallClockSeconds: 1800 });
    expect(readToolLoopLimit(yaml)).toBe(4);
    expect(readExplorationBudget(yaml)).toBe(6);
  });

  it("readCron", () => {
    const yaml = [
      "cron:",
      "  - name: morning # a note",
      '    schedule: "0 9 * * *" # a note',
      '    prompt: "Compose # the brief." # a note',
      "",
    ].join("\n");
    expect(readCron(yaml)).toEqual([
      { name: "morning", schedule: "0 9 * * *", prompt: "Compose # the brief." },
    ]);
  });

  it("readPrivateAnswers", () => {
    const yaml = [
      "private_answers: # a note",
      "  model: llama3 # a note",
      "  context_window: 16384 # a note",
      "  time_zone: America/Chicago # a note",
      "  calendars:",
      "    work: cal-1 # a note",
      "",
    ].join("\n");
    expect(readPrivateAnswers(yaml)).toEqual({
      model: "llama3",
      contextWindow: 16384,
      timeZone: "America/Chicago",
      calendars: { work: "cal-1" },
    });
  });

  it("readPrivateAnswers refuses a receipts_identity line", () => {
    const yaml = [
      "private_answers:",
      "  model: llama3",
      "  context_window: 16384",
      "  time_zone: America/Chicago",
      "  calendars:",
      "    work: cal-1",
      "  receipts_identity: agent-one",
      "",
    ].join("\n");
    expect(() => readPrivateAnswers(yaml)).toThrow(
      '"receipts_identity" is not a setting any more: bob writes its receipts into the audit trail. Take the line out.',
    );
  });

  it("readPrivateAnswers: the talk's own model program has two absolute paths and nothing else", () => {
    const lines = (...server: string[]) =>
      [
        "private_answers:",
        "  model: llama3",
        "  context_window: 16384",
        "  time_zone: America/Chicago",
        "  calendars:",
        "    work: cal-1",
        ...server,
        "",
      ].join("\n");
    expect(readPrivateAnswers(lines())).toEqual({
      model: "llama3",
      contextWindow: 16384,
      timeZone: "America/Chicago",
      calendars: { work: "cal-1" },
    });
    const both = [
      "  server:",
      "    program: /opt/talk/llama-server",
      "    model_file: /opt/talk/m.gguf",
    ];
    expect(readPrivateAnswers(lines(...both))).toEqual({
      model: "llama3",
      contextWindow: 16384,
      timeZone: "America/Chicago",
      calendars: { work: "cal-1" },
      server: { program: "/opt/talk/llama-server", modelFile: "/opt/talk/m.gguf" },
    });
    const said =
      '"server" must be absent, or "program" and "model_file", each with an absolute path.';
    for (const refused of [
      ["  server: /opt/talk/llama-server"],
      ["  server:"],
      ["  server:", "    program: /opt/talk/llama-server"],
      ["  server:", "    program: /opt/talk/llama-server", "    model_file: model.gguf"],
      ["  server:", "    program: /opt/talk/llama-server", "    model_file: 5"],
      ["  server:", "    model_file: /opt/talk/m.gguf"],
      ["  server:", "    program: llama-server", "    model_file: /opt/talk/m.gguf"],
      ["  server:", "    program: [/opt/talk/a]", "    model_file: /opt/talk/m.gguf"],
      ["  server:", '    program: "/opt/talk/a\\0b"', "    model_file: /opt/talk/m.gguf"],
      ["  server:", "    program: /opt/talk/a", '    model_file: "/opt/talk/m\\0.gguf"'],
      ["  server:", '    "model_file,program": /opt/talk/a'],
      ["  server:", "    program: /opt/talk/a", "    model-file: /opt/talk/m.gguf"],
      both.concat("    log_file: /tmp/log"),
    ]) {
      expect(() => readPrivateAnswers(lines(...refused))).toThrow(said);
    }
  });

  it("readProviderLimits and readProviderField (not line based)", () => {
    const yaml = [
      "provider: # a note",
      "  name: ollama # a note",
      "  model: some-model # a note",
      "  context_window: 262144 # a note",
      "  max_output_tokens: 32000 # a note",
      '  notice_channel: "123456789012345678" # a note',
      "  models: # a note",
      "    - id: other-model # a note",
      "      context_window: 131072 # a note",
      "",
    ].join("\n");
    expect(readProviderField(yaml, "name")).toBe("ollama");
    expect(readProviderLimits(yaml)).toEqual({
      contextWindow: 262144,
      maxOutputTokens: 32000,
      noticeChannel: "123456789012345678",
      models: { "other-model": { contextWindow: 131072 } },
    });
  });

  it("readWorkRoot (not line based)", () => {
    expect(readWorkRoot("work_root: /tmp # a note\n")).toBe("/tmp");
  });
});

describe("readBobYamlText", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bob-yaml-file-674-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const message = (path: string) =>
    `bob: ${path} is not a regular file. Put the agent's bob.yaml there as a text file, then run the command again.`;

  it("refuses a folder in place of bob.yaml, naming the path", () => {
    const path = join(dir, "bob.yaml");
    mkdirSync(path);
    expect(() => readBobYamlText(path)).toThrow(message(path));
  });

  it("reads a bob.yaml that is a link to a regular file", () => {
    const target = join(dir, "bob-copy.yaml");
    writeFileSync(target, "agent:\n  id: agent-a\n");
    symlinkSync(target, join(dir, "bob.yaml"));
    expect(readBobYamlText(join(dir, "bob.yaml"))).toBe("agent:\n  id: agent-a\n");
  });

  it("throws ENOENT for a bob.yaml that is absent", () => {
    const path = join(dir, "bob.yaml");
    let code: string | undefined;
    try {
      readBobYamlText(path);
    } catch (err) {
      code = (err as NodeJS.ErrnoException).code;
    }
    expect(code).toBe("ENOENT");
  });
});
