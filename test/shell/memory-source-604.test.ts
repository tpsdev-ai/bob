// bob#604: the source of a memory as a pure value (which path gives which source, what the
// decoder refuses), and the list of the places in src/ that write one.
import { describe, expect, it, spyOn } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  decodeMemorySource,
  encodeMemorySource,
  MEMORY_SOURCE_MAX_CHARS,
  type MemoryPath,
  type MemorySource,
  memorySource,
  memorySourceField,
} from "../../src/shell/memory-source.js";
import { isolatedLoaderOptions } from "../../src/shell/session.js";
import {
  boundOrigin,
  createTurnAdmission,
  getSessionOrigin,
  getTurnAdmission,
  isMailTurn,
} from "../../src/shell/turn-admission.js";

const CHANNEL = "111111111111111111";
const voice = { speakerVerified: true, utteranceId: "u", correlationId: "c" };

describe("which source a path gives (#604)", () => {
  it.each<[string, MemoryPath | undefined, string]>([
    ["a one-shot run", { kind: "run" }, '"via":"run","author":"self","label":"office"'],
    ["a job", { kind: "cron", job: "brief" }, '"via":"job","author":"self","label":"office"'],
    [
      "a server channel",
      { kind: "discord", channelId: CHANNEL, guildId: "2" },
      '"via":"channel","author":"unknown","label":"office"',
    ],
    [
      "a direct message",
      { kind: "discord", channelId: CHANNEL },
      '"via":"dm","author":"unknown","label":"office"',
    ],
    [
      "the owner in a server channel (#609)",
      { kind: "discord", channelId: CHANNEL, guildId: "2", owner: true },
      '"via":"channel","author":"owner","label":"office"',
    ],
    [
      "the owner in a direct message (#609)",
      { kind: "discord", channelId: CHANNEL, owner: true },
      '"via":"dm","author":"owner","label":"office"',
    ],
    [
      "an owner field that is not true (#609)",
      { kind: "discord", channelId: CHANNEL, owner: "yes" } as never,
      '"via":"dm","author":"unknown","label":"office"',
    ],
    [
      "an interactive launch (#609)",
      { kind: "launch" },
      '"via":"run","author":"self","label":"office"',
    ],
    [
      "a mail with its sender",
      { kind: "mail", from: "agent-b" },
      '"via":"mail","author":"unknown","label":"office"',
    ],
    ["a mail turn", { kind: "mail" }, '"via":"mail","author":"unknown","label":"office"'],
    [
      "the pinned direct message",
      { kind: "discord-dm", channelId: CHANNEL, principalId: "3" },
      '"via":"dm","author":"owner","label":"private"',
    ],
    ["the room", { kind: "voice" }, '"via":"voice","author":"unknown","label":"private"'],
    [
      "a voice turn, also of a speaker the sidecar calls verified",
      { kind: "voice", ...voice },
      '"via":"voice","author":"unknown","label":"private"',
    ],
    ["no known path", undefined, '"author":"unknown","label":"private"'],
    ["a kind without a case", { kind: "sms" } as never, '"author":"unknown","label":"private"'],
  ])("%s", (_name, path, rest) => {
    const field = memorySourceField(path);
    expect(field).toBe(`{"v":1,${rest}}`);
    expect(decodeMemorySource(field)).toEqual(memorySource(path));
  });
});

describe("decodeMemorySource (#604)", () => {
  const OFFICE = '{"v":1,"via":"channel","author":"owner","label":"office"}';

  it("reads back 39 of the 42 combinations; `office` without `via` is undefined", () => {
    let count = 0;
    for (const via of ["channel", "dm", "mail", "job", "run", "voice", undefined] as const)
      for (const author of ["owner", "self", "unknown"] as const)
        for (const label of ["office", "private"] as const) {
          const source: MemorySource = { v: 1, ...(via ? { via } : {}), author, label };
          const field = encodeMemorySource(source);
          expect(field.length).toBeLessThanOrEqual(MEMORY_SOURCE_MAX_CHARS);
          const known = via !== undefined || label === "private";
          expect(decodeMemorySource(field)).toEqual(known ? source : undefined);
          count += 1;
        }
    expect(count).toBe(42);
  });

  it.each<[string, unknown]>([
    ["no field", undefined],
    ["null", null],
    ["an object", { v: 1, via: "channel", author: "owner", label: "office" }],
    ["an empty text", ""],
    ["no JSON", "channel"],
    ["a JSON null", "null"],
    ["a JSON number", "1"],
    ["a JSON array", "[]"],
    ["another version", OFFICE.replace('"v":1', '"v":2')],
    ["a version as text", OFFICE.replace('"v":1', '"v":"1"')],
    ["no version", OFFICE.replace('"v":1,', "")],
    ["an unknown via", OFFICE.replace("channel", "sms")],
    [
      "an unknown via with the label private",
      OFFICE.replace("channel", "sms").replace("office", "private"),
    ],
    ["an unknown author", OFFICE.replace("owner", "boss")],
    ["no author", OFFICE.replace('"author":"owner",', "")],
    ["an unknown label", OFFICE.replace("office", "public")],
    ["no label", OFFICE.replace(',"label":"office"', "")],
    ["an extra key", `${OFFICE.slice(0, -1)},"ref":"1"}`],
    ["a key twice", `${OFFICE.slice(0, -1)},"label":"office"}`],
    ["other spacing", `${OFFICE} `],
  ])("%s is undefined", (_name, field) => {
    expect(decodeMemorySource(field)).toBeUndefined();
  });

  it("a text past the length bound is not parsed", () => {
    const parse = spyOn(JSON, "parse");
    try {
      const decode = (length: number) => decodeMemorySource(OFFICE.padEnd(length));
      expect(decode(MEMORY_SOURCE_MAX_CHARS)).toBeUndefined();
      expect(parse).toHaveBeenCalledTimes(1);
      expect(decode(MEMORY_SOURCE_MAX_CHARS + 1)).toBeUndefined();
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });
});

describe("the mail turn's declaration (#604)", () => {
  // What the extensions of a session with this config can read, on the bus that the
  // session factory builds.
  const told = (config: object) => {
    const session = { extensionSources: [], appendSystemPrompt: "", ...config };
    const events = isolatedLoaderOptions(session as never).eventBus;
    if (events === undefined) return undefined;
    const services = {
      admission: getTurnAdmission({ events }),
      sessionOrigin: getSessionOrigin({ events }),
    };
    return [isMailTurn({ events }), services.sessionOrigin, boundOrigin(services)];
  };

  it("a mail turn is told that it is one, and has no origin", () => {
    expect(told({ mailTurn: true })).toEqual([true, undefined, undefined]);
  });

  it("a run, a persistent session and a session without a declaration are not told so", () => {
    const run = { kind: "run" };
    expect(told({ sessionOrigin: run })).toEqual([false, run, run]);
    const turnAdmission = createTurnAdmission({ log: () => {} });
    expect(told({ turnAdmission })).toEqual([false, undefined, undefined]);
    expect(told({})).toBeUndefined();
  });
});

// A textual inventory, not a parse: each simple `<receiver>.write(` in src/ except the process's
// own streams, with `+source` when the word `source` is in the call. Bun's transpiler removes
// comments and types first. It does not see a destructured or computed `write`, and a bracket
// or the word `source` inside a string misleads it.
const SRC = join(import.meta.dir, "../../src");
const transpiler = new Bun.Transpiler({ loader: "ts" });

function writeCalls(file: string, source: string): string[] {
  const code = transpiler.transformSync(source.replace(/^#![^\n]*/, ""));
  return [...code.matchAll(/([\w$.?)\]]+)\.write\(/g)].flatMap((match) => {
    const receiver = match[1] ?? "";
    if (/^process\.std(?:out|err)$/.test(receiver)) return [];
    let end = match.index + match[0].length;
    for (let open = 1; open > 0 && end < code.length; end += 1)
      open += code[end] === "(" ? 1 : code[end] === ")" ? -1 : 0;
    const call = code.slice(match.index, end);
    return [`${file} ${receiver}${/\bsource\b/.test(call) ? " +source" : ""}`];
  });
}

describe("the places that write a memory: simple receivers and the literal route (#604)", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .sort();
  const read = (file: string) => readFileSync(join(SRC, file), "utf8");

  it("the scan sees a writer without a source, and one with it", () => {
    const text = (source: string) =>
      `export async function save(client: Client) { await client.write(text(1), { durability: "standard"${source} }); }`;
    expect(writeCalls("a.ts", text(""))).toEqual(["a.ts client"]);
    expect(writeCalls("a.ts", text(", source"))).toEqual(["a.ts client +source"]);
    expect(writeCalls("a.ts", "clientFor(x).write(text);")).toEqual(["a.ts x)"]);
    expect(writeCalls("a.ts", "// client.write(text)\nprocess.stderr.write(text);")).toEqual([]);
  });

  it("the literal route `/Memory/` is in the Flair client alone", () => {
    const route = (file: string) => transpiler.transformSync(read(file)).includes("/Memory/");
    expect(files.filter(route)).toEqual(["capabilities/flair/client.ts"]);
  });

  // A new line here is a new `write` call. If it stores a memory of the agent, it gets
  // `memorySourceField(<the path>)` when `flair.private_memories` is on.
  it("the `.write(` calls are these, and those for the agent's memories name a source", () => {
    expect(files.flatMap((file) => writeCalls(file, read(file)))).toEqual([
      "capabilities/flair/capability.ts client", // private_memories is off
      "capabilities/flair/capability.ts client +source",
      "capabilities/presence/capability.ts flair +source",
      "capabilities/reachy/capability.ts store", // the store of reachy/client.ts
      "capabilities/reachy/capability.ts store",
      "capabilities/reachy/client.ts this", // the sidecar's socket
      "capabilities/reachy/client.ts this",
      "capabilities/reachy/client.ts sock",
      "capabilities/reachy/client.ts client +source",
      "capabilities/reachy/client.ts client +source",
      "shell/bob-edit-tools.ts fh", // a file
      // Google receipts: written under the issuer's or the receipts identity, not the agent's.
      "shell/google-broker/core.ts state.receipts",
      "shell/google-broker/core.ts state.receipts",
      "shell/google-broker/html-text.ts parser",
      "shell/google-broker/receipts.ts client",
      "shell/google-broker/setup.ts opts.receipts",
      "shell/google-broker/setup.ts opts.keychain",
      "shell/pr-memory.ts client +source",
      "shell/private-answers.ts tag", // a provenance tag
      "shell/provenance-guard.ts this",
      "shell/session.ts tag",
      "shell/talk.ts output", // the terminal
      "shell/talk.ts output",
      "shell/talk.ts output",
      "shell/write-soul.ts fs",
    ]);
  });
});
