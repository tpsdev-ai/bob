// bob#600: who can read a memory that the jarvis role saves, from bob.yaml to the request
// Flair receives. Real: the runtime, the built flair extension, pi's tool loop and the turn
// admission. Fake, on 127.0.0.1: the model and Flair.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import flairExtension from "../../../src/capabilities/flair/index.js";
import { projectPrivateMemories } from "../../../src/shell/capability-loader.js";
import { runDoctor } from "../../../src/shell/doctor.js";
import { initAgent } from "../../../src/shell/init.js";
import { applyModelScaffold } from "../../../src/shell/models.js";
import { overridesDir } from "../../../src/shell/overrides.js";
import { type PersistentHandle, startPersistent } from "../../../src/shell/persistent.js";
import { adoptAgent } from "../../../src/shell/position-runtime.js";
import { loadProviderRegistry } from "../../../src/shell/provider-registry.js";
import { resolveRunConfig, runAgent } from "../../../src/shell/run.js";
import { createTurnAdmission, runtimeEventBus } from "../../../src/shell/turn-admission.js";
import type { TurnOrigin } from "../../../src/shell/turn-origin.js";

const AGENT = "agent-a";
const CHANNEL = "111111111111111111";
const GUILD = "222222222222222222";
const ENV = ["BOB_CAP_FLAIR", "BOB_PERSISTENT"] as const;

let root: string;
let server: Server | undefined;
let handle: PersistentHandle | undefined;
let saved: Array<string | undefined>;
let quiet: { mockRestore(): void };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-600-"));
  saved = ENV.map((name) => process.env[name]);
  quiet = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await handle?.shutdown();
  handle = undefined;
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  quiet.mockRestore();
  for (const [i, name] of ENV.entries()) {
    if (saved[i] === undefined) delete process.env[name];
    else process.env[name] = saved[i];
  }
  rmSync(root, { recursive: true, force: true });
});

const chunk = (delta: object, finish: string | null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** An agent of `role` whose model calls flair_write once per turn, with `office.args`. */
async function open(role: string) {
  const office = {
    args: {} as Record<string, unknown>,
    /** The bodies of the memory writes Flair received. */
    writes: [] as Array<Record<string, unknown>>,
    /** What flair_write answered the model, in order. */
    answers: [] as string[],
    /** The parameter names of flair_write as the model got them. */
    parameters: [] as string[],
    registry: undefined as never as ReturnType<typeof loadProviderRegistry>,
  };
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (part) => {
      text += part;
    });
    req.on("end", () => {
      const body = text === "" ? {} : JSON.parse(text);
      if (req.method === "PUT") office.writes.push(body);
      if (!req.url?.startsWith("/v1/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ context: "" }));
        return;
      }
      office.parameters = Object.keys(body.tools[0].function.parameters.properties);
      const last = body.messages.at(-1);
      const call = { name: "flair_write", arguments: JSON.stringify(office.args) };
      const calls = [{ index: 0, id: "t1", type: "function", function: call }];
      if (last.role === "tool") office.answers.push(JSON.stringify(last.content));
      const done = last.role === "tool";
      const delta = done ? { content: "done" } : { tool_calls: calls };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `${chunk({ role: "assistant", ...delta }, null)}${chunk({}, done ? "stop" : "tool_calls")}data: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const dir = join(root, AGENT);
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"), { recursive: true });
  writeFileSync(join(dir, "soul.md"), "You are Testbot.");
  const keyFile = join(root, "agent.key");
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  writeFileSync(
    join(root, "providers.yaml"),
    `version: 1
providers:
  - id: model-a
    aliases: []
    runtime: model-a-runtime
    auth: bob/none
    endpoint: ${base}/v1
    api: openai-completions
    override: {}
    request: { idleTimeoutMs: 5000, totalTimeoutMs: 0, maxRetries: 0 }
    budget: { maxOutputTokens: 4096, reasoning: off }
`,
  );
  writeFileSync(
    join(dir, "bob.yaml"),
    `agent:
  id: ${AGENT}
  role: ${role}
provider:
  name: model-a
  model: m
  context_window: 65536
  base_url: ${base}/v1
tools:
  allow:
    - flair_write
capabilities:
  - flair
flair:
  url: ${base}
  agentId: ${AGENT}
  keyFile: ${keyFile}
`,
  );
  office.registry = loadProviderRegistry({ path: join(root, "providers.yaml") });
  applyModelScaffold(AGENT, root, office.registry);
  return office;
}

const visibilities = (office: { writes: Array<Record<string, unknown>> }) =>
  office.writes.map((body) => body.visibility);

describe("who can read a memory of the jarvis role (#600)", () => {
  it("the persistent runtime: private by default, shared from a server channel and a scheduled job, refused from a direct message", async () => {
    const office = await open("jarvis");
    handle = await startPersistent({
      name: AGENT,
      agentsRoot: root,
      hostRoot: join(root, "host"),
      registry: office.registry,
      log: () => {},
    });
    const turn = async (origin: TurnOrigin, args: Record<string, unknown>) => {
      office.args = { content: "a fact", durability: "persistent", ...args };
      await handle?.admitTurn(origin, "remember this");
      return office.answers.at(-1);
    };
    const guild: TurnOrigin = { kind: "discord", channelId: CHANNEL, guildId: GUILD };
    const dm: TurnOrigin = { kind: "discord", channelId: CHANNEL };
    const cron: TurnOrigin = { kind: "cron", job: "brief" };

    expect(await turn(guild, {})).toContain("(private)");
    expect(await turn(guild, { share: true })).toContain("(shared with the office)");
    expect(await turn(cron, { share: true })).toContain("(shared with the office)");
    expect(visibilities(office)).toEqual(["private", "shared", "shared"]);

    expect(await turn(dm, { share: true })).toContain("direct message");
    expect(await turn({ kind: "mail", from: "agent-b" }, { share: true })).toContain("a mail");
    expect(office.writes).toHaveLength(3);
    expect(await turn(dm, {})).toContain("(private)");
    expect(visibilities(office)).toEqual(["private", "shared", "shared", "private"]);
    expect(office.parameters).toEqual(["content", "durability", "supersedes", "share"]);
  }, 60_000);

  it("one-shot: `bob run` may share; a session without a declared origin may not", async () => {
    const office = await open("jarvis");
    office.args = { content: "a fact", share: true };
    const run = (declared: object) =>
      runAgent({
        name: AGENT,
        prompt: "remember this",
        agentsRoot: root,
        hostRoot: join(root, "host"),
        registry: office.registry,
        captureStdout: true,
        ...declared,
      });
    await run({ sessionOrigin: { kind: "run" } });
    expect(office.answers.at(-1)).toContain("(shared with the office)");
    await run({});
    expect(office.answers.at(-1)).toContain("cannot tell where this turn came from");
    expect(visibilities(office)).toEqual(["shared"]);
  }, 60_000);

  it("the extension in a persistent session: a call outside every admitted turn may not share", async () => {
    const office = await open("jarvis");
    const url = `http://127.0.0.1:${((server as Server).address() as { port: number }).port}`;
    const keyFile = join(root, "agent.key");
    process.env.BOB_CAP_FLAIR = JSON.stringify({
      ...{ url, agentId: AGENT, keyFile },
      private_memories: true,
    });
    type Tool = { name: string; execute(id: string, args: object): Promise<unknown> };
    const tools = new Map<string, Tool>();
    const admission = createTurnAdmission({ log: () => {} });
    const events = runtimeEventBus({ admission });
    await flairExtension({ events, registerTool: (t: Tool) => tools.set(t.name, t) } as never);
    const share = async () =>
      tools.get("flair_write")?.execute("t1", { content: "a fact", share: true });

    await expect(share()).rejects.toThrow("cannot tell where this turn came from");
    let listener: ((event: object) => void) | undefined;
    admission.bind({
      subscribe(next: (event: object) => void) {
        listener = next;
        return () => {};
      },
      async waitForIdle() {},
      async prompt() {
        await share();
        const content = [{ type: "text", text: "done" }];
        listener?.({ type: "agent_end", messages: [{ role: "assistant", content }] });
      },
      dispose() {},
    } as never);
    await admission.admitTurn({ kind: "discord", channelId: CHANNEL, guildId: GUILD }, "hi");
    expect(visibilities(office)).toEqual(["shared"]);
    await expect(share()).rejects.toThrow("cannot tell where this turn came from");
    expect(office.writes).toHaveLength(1);
  }, 60_000);

  it("another role: no share parameter, no visibility in the request, the same answer", async () => {
    const office = await open("ea");
    handle = await startPersistent({
      name: AGENT,
      agentsRoot: root,
      hostRoot: join(root, "host"),
      registry: office.registry,
      log: () => {},
    });
    office.args = { content: "a fact", durability: "persistent" };
    await handle.admitTurn({ kind: "cron", job: "brief" }, "remember this");
    expect(office.parameters).toEqual(["content", "durability", "supersedes"]);
    const [body] = office.writes;
    expect(Object.keys(body ?? {})).toEqual([
      "id",
      "agentId",
      "content",
      "durability",
      "createdAt",
    ]);
    expect(office.answers.at(-1)).toContain(`stored memory ${body?.id}"`);
  }, 60_000);
});

describe("where the setting comes from (#600)", () => {
  const FLAIR = `{"url":"http://127.0.0.1:9","agentId":"agent-a","keyFile":"/unused"`;

  /** Writes bob.yaml for `role`; `own` is the value of flair.private_memories. */
  function agent(role: string, own?: string): void {
    const dir = join(root, AGENT);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "soul.md"), "You are Testbot.");
    writeFileSync(
      join(dir, "bob.yaml"),
      `agent:
  id: ${AGENT}
  role: ${role}
provider:
  name: anthropic
  model: m
  context_window: 65536
tools:
  allow:
    - flair_write
capabilities:
  - flair
flair:
  url: http://127.0.0.1:9
  agentId: ${AGENT}
  keyFile: /unused
${own === undefined ? "" : `  private_memories: ${own}\n`}`,
    );
  }
  const hosts = () => ({ hostRoot: join(root, "host"), positionsRoot: join(root, "positions") });
  const flairEnv = () =>
    resolveRunConfig({ name: AGENT, agentsRoot: root, ...hosts() }).config.capabilityEnv
      .BOB_CAP_FLAIR;
  const doctor = () =>
    runDoctor({
      name: AGENT,
      agentsRoot: root,
      flairKeysDir: join(root, "keys"),
      homeDir: root,
      ...hosts(),
    }).checks.find((check) => check.name === "private memories");

  it.each([
    ["jarvis", undefined, `${FLAIR},"private_memories":true}`],
    ["jarvis", "true", `${FLAIR},"private_memories":true}`],
    ["ea", undefined, `${FLAIR}}`],
    ["ea", "true", `${FLAIR},"private_memories":true}`],
    ["ea", "false", `${FLAIR},"private_memories":false}`],
  ])("role %s with private_memories %p: the flair config is %s", (role, own, env) => {
    agent(role, own);
    expect(flairEnv()).toBe(env);
    expect(doctor()).toBeUndefined();
  });

  it.each([
    ["jarvis", "false", /beyond the "jarvis" role: flair.private_memories is false/],
    ["jarvis", "maybe", /"private_memories" must be true or false/],
    ["ea", "maybe", /"private_memories" must be true or false/],
  ])("role %s with private_memories %s is refused, and doctor says so", (role, own, message) => {
    agent(role, own);
    expect(flairEnv).toThrow(message);
    expect(flairEnv).toThrow(/line 17/);
    const check = doctor();
    expect(check?.status).toBe("fail");
    expect(check?.detail).toMatch(message);
  });

  it("doctor does not judge the value of an agent that does not declare the flair capability", () => {
    agent("jarvis", "false");
    const file = join(root, AGENT, "bob.yaml");
    const text = readFileSync(file, "utf8");
    writeFileSync(file, text.replace("capabilities:\n  - flair\n", "capabilities: []\n"));
    expect(doctor()).toBeUndefined();
  });

  it("a role whose privateMemories is false leaves the flair block as it is", () => {
    const block = { url: "http://127.0.0.1:9" };
    const role = { role: "ea", privateMemories: false } as const;
    expect(projectPrivateMemories(block, "", role)).toEqual(block);
  });

  it("an agent that adopted a position of the jarvis role gets the setting too, unless flair is switched off", () => {
    const position = join(root, "positions", "office");
    mkdirSync(position, { recursive: true });
    const manifest = {
      name: "office",
      version: "1.0.0",
      role: "jarvis",
      tools: ["flair_write"],
      capabilities: { permitted: ["flair"], default: ["flair"] },
      files: [{ path: "soul.md", kind: "soul" }],
    };
    writeFileSync(join(position, "position.json"), JSON.stringify(manifest));
    writeFileSync(join(position, "soul.md"), "seed soul\n");
    initAgent({
      name: AGENT,
      role: "jarvis",
      provider: "anthropic",
      model: "m",
      agentsRoot: root,
      flairKeysDir: join(root, "keys"),
      toolAllow: ["flair_write"],
      contextWindow: 65536,
    });
    adoptAgent({ name: AGENT, positionName: "office", agentsRoot: root, ...hosts() });
    expect(JSON.parse(flairEnv() ?? "{}").private_memories).toBe(true);

    const file = join(root, AGENT, "bob.yaml");
    const text = readFileSync(file, "utf8");
    writeFileSync(file, text.replace(/^flair:\n/m, "flair:\n  private_memories: false\n"));
    expect(flairEnv).toThrow(/flair.private_memories is false/);
    expect(doctor()?.status).toBe("fail");
    // Switched off in the agent's overrides, flair is not started and the value is not read.
    const off = { disable: { tools: ["flair_write"], capabilities: ["flair"] }, files: [] };
    mkdirSync(overridesDir(join(root, AGENT)), { recursive: true });
    writeFileSync(join(overridesDir(join(root, AGENT)), "overrides.json"), JSON.stringify(off));
    expect(flairEnv()).toBeUndefined();
    expect(doctor()).toBeUndefined();
    // Nor does doctor name it when the agent cannot start for another reason.
    writeFileSync(join(position, "soul.md"), "changed soul\n");
    expect(flairEnv).toThrow();
    expect(flairEnv).not.toThrow(/private_memories/);
    expect(doctor()).toBeUndefined();
    // Overrides that cannot be read do not say whether flair is off: the finding stays, but
    // only for an agent that declares flair.
    writeFileSync(join(overridesDir(join(root, AGENT)), "overrides.json"), "{");
    const finding = doctor();
    expect(finding?.status).toBe("fail");
    expect(finding?.detail).toContain("flair.private_memories is false");
    const current = readFileSync(file, "utf8");
    const undeclared = current.replace(/^capabilities:\n {2}- flair$/m, "capabilities: []");
    expect(undeclared).not.toBe(current);
    writeFileSync(file, undeclared);
    expect(doctor()).toBeUndefined();
  });
});
