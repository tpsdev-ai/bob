// bob#356 round 2: the reachy audit and memory writes are OWNED by the
// authenticated agent. Flair's Memory owner guard refuses a body whose agentId
// is another agent (a non-admin signer); the HTTP double models that guard, and
// the real FlairHttpClient talks to it. bob#356 V2a: the double's session
// bootstrap models Flair's MemoryBootstrap identity check the same way. bob#604: the
// source of the records that the extension sends to it; the stub sidecar supplies events.
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlairHttpClient, tpsEd25519AuthHeader } from "../../../src/capabilities/flair/client.js";
import * as reachyCapability from "../../../src/capabilities/reachy/capability.js";
import { orgEventRecordId } from "../../../src/capabilities/reachy/capability.js";
import { flairMemoryWriter, flairOrgEventStore } from "../../../src/capabilities/reachy/client.js";
import reachyExtension from "../../../src/capabilities/reachy/index.js";
import { explainMemory } from "../../../src/capabilities/reachy/query.js";
import { runtimeEventBus } from "../../../src/shell/turn-admission.js";
import { createBoundAdmission as createTurnAdmission } from "../../shell/bound-admission.js";
import { type FlairDouble, startFlairDouble } from "./flair-double.js";

let dir: string;
let keyFile: string;
let privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
let flair: FlairDouble;
let client: FlairHttpClient;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rv-owner-"));
  privateKey = generateKeyPairSync("ed25519").privateKey;
  keyFile = join(dir, "voicebot.key");
  writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));
  chmodSync(keyFile, 0o600);
  flair = await startFlairDouble({ voicebot: privateKey, otherbot: privateKey });
  client = new FlairHttpClient({ url: flair.url, agentId: "voicebot", keyFile });
});
afterAll(() => {
  flair.close();
  rmSync(dir, { recursive: true, force: true });
});

const event = {
  id: "evt_reachy.say_1",
  kind: "reachy.say",
  authorId: "jarvis", // the event's own label, inside its content
  summary: "admitted say (confidence 1)",
  targetIds: [],
  createdAt: new Date(0).toISOString(),
  nonce: "n",
  tsMs: 0,
};

describe("bob#356 round 2 — reachy's Flair writes are owned by the signing agent", () => {
  it("the OrgEvent store's write is accepted: its owner is the authenticated agent", async () => {
    await flairOrgEventStore(client).write(event);
    expect(flair.audits.at(-1)).toMatchObject({ kind: "reachy.say", owner: "voicebot" });
    expect(flair.refusals.filter((r) => r.status === 403)).toEqual([]);
  });

  it("the memory writer's write is accepted under the same owner", async () => {
    await flairMemoryWriter(client).writePrivate({
      content: "the fire drill is on Tuesday",
      visibility: "private",
      authorId: "jarvis",
      metadata: { speakerId: "spk-1", correlationId: "c", orgEventId: "o" },
    });
    expect(flair.refusals.filter((r) => r.status === 403)).toEqual([]);
  });

  it("metadata goes out as a string, the only form besides null that Flair takes (#497)", async () => {
    await flairOrgEventStore(client).write(event);
    const { id, metadata } = flair.memories.at(-1) ?? {};
    expect(metadata).toBe(JSON.stringify({ kind: "reachy.say", orgEventId: id }));
    await client.write("a receipt", { metadata: '{ "v": 1 }' });
    expect(flair.memories.at(-1)?.metadata).toBe('{ "v": 1 }');
    await client.write("without any", { metadata: "" });
    expect(Object.hasOwn(flair.memories.at(-1) ?? {}, "metadata")).toBe(false);
    expect(flair.refusals.filter((r) => r.status === 400)).toEqual([]);
  });

  it("explainMemory explains a memory read through the real client (#497)", async () => {
    // The id of the `written` event is made before the memory is written
    // (capability.ts: `orgEventRecordId(written)`), so the memory carries it.
    const written = {
      id: `evt_reachy.memory.written_${crypto.randomUUID()}`,
      kind: "reachy.memory.written",
      authorId: "jarvis",
      summary: "",
      refId: "orgevent-evt_reachy.memory.attempt_1",
      targetIds: [],
      createdAt: new Date(0).toISOString(),
      nonce: crypto.randomUUID(),
      tsMs: 0,
    };
    const { id } = await flairMemoryWriter(client).writePrivate({
      content: "the fire drill is on Tuesday",
      visibility: "private",
      authorId: "jarvis",
      metadata: { speakerId: "spk-1", correlationId: "c", orgEventId: orgEventRecordId(written) },
    });
    await flairOrgEventStore(client).write({ ...written, summary: `wrote ${id}`, targetIds: [id] });
    const why = await explainMemory(id, {
      getMemory: (memoryId) => client.get(memoryId),
      store: flairOrgEventStore(client),
    });
    expect(why?.orgEvent.kind).toBe("reachy.memory.written");
    expect(why?.orgEvent.targetIds).toEqual([id]);
    expect(why?.speakerId).toBe("spk-1");
  });

  it("CONTROL: what the stand-in refuses changes no row, and a row goes to its owner alone", async () => {
    const put = async (agentId: string, id: string, body: object, key = privateKey) => {
      const path = `/Memory/${id}`;
      const [tsMs, nonce] = [Date.now(), crypto.randomUUID()];
      const signer = { agentId, key };
      const authorization = tpsEd25519AuthHeader({ ...signer, method: "PUT", path, tsMs, nonce });
      const headers = { authorization, "content-type": "application/json" };
      const request = { method: "PUT", headers, body: JSON.stringify(body) };
      return (await fetch(`${flair.url}${path}`, request)).status;
    };
    type Agent = { own: object; get: (id: string) => Promise<unknown> };
    const [voicebot, otherbot] = ["voicebot", "otherbot"].map((agentId) => {
      const reader = new FlairHttpClient({ url: flair.url, agentId, keyFile });
      return { own: { agentId, content: `of ${agentId}` }, get: (id: string) => reader.get(id) };
    }) as [Agent, Agent];
    const metadata = { kind: "x" };
    const mismatch = { ...voicebot.own, id: "one", metadata };
    const [bodies, refusals] = [flair.memories.length, flair.refusals.length];
    const cases: Array<[signer: string, id: string, body: object, status: number]> = [
      ["voicebot", "one", { ...voicebot.own, metadata }, 400],
      ["voicebot", "one", { ...voicebot.own, metadata: ["x"] }, 400],
      ["voicebot", "one", { ...voicebot.own, metadata: 1 }, 400],
      ["voicebot", "one", { ...voicebot.own, metadata: true }, 400],
      ["voicebot", "none", { ...otherbot.own, metadata }, 400],
      ["voicebot", "none", otherbot.own, 403],
      ["voicebot", "none", { ...voicebot.own, id: "one" }, 403],
      ["voicebot", "none", mismatch, 403],
      ["voicebot", "one", { ...voicebot.own, id: "one", metadata: "x" }, 200],
      ["voicebot", "two", { ...voicebot.own, metadata: null }, 200],
      ["otherbot", "one", { ...otherbot.own, metadata }, 403],
      ["otherbot", "one", { ...otherbot.own, metadata: "y" }, 403],
      ["voicebot", "one", { ...voicebot.own, content: "new", metadata: 1 }, 400],
    ];
    for (const [signer, id, body, status] of cases) {
      expect(await put(signer, id, body), JSON.stringify([signer, id, body])).toBe(status);
    }
    // The signature comes first: the id, the row's owner, the metadata and the body's owner are wrong too.
    const stranger = generateKeyPairSync("ed25519").privateKey;
    expect(await put("otherbot", "one", { ...mismatch, id: "two" }, stranger)).toBe(401);
    expect(flair.memories.slice(bodies)).toEqual(cases.map(([, , body]) => ({ ...body })));
    const refused = cases.map(([, , , status]) => status).filter((status) => status !== 200);
    expect(flair.refusals.slice(refusals).map(({ status }) => status)).toEqual([...refused, 401]);
    expect(await voicebot.get("one")).toEqual({ ...voicebot.own, id: "one", metadata: "x" });
    expect(await voicebot.get("two")).toEqual({ ...voicebot.own, id: "two", metadata: null });
    expect(await voicebot.get("none")).toBeNull();
    expect(await otherbot.get("none")).toBeNull();
    expect(await otherbot.get("one")).toBeNull();
  });

  it("CONTROL: a body owned by another agent (round 1's `authorId: jarvis`) is REFUSED by the guard", async () => {
    await expect(client.write(JSON.stringify(event), { authorId: "jarvis" })).rejects.toThrow();
    expect(flair.refusals.at(-1)).toMatchObject({ status: 403 });
    expect(flair.refusals.at(-1)?.reason).toContain(
      "owner jarvis is not the signing agent voicebot",
    );
  });
});

describe("the source of reachy's records (#604)", () => {
  const FIXTURE = join(import.meta.dir, "../../fixtures/reachy-stub");
  const FIELDS = ["id", "agentId", "content", "durability", "createdAt", "visibility", "metadata"];
  const ENV = ["BOB_CAP_REACHY", "BOB_CAP_FLAIR"] as const;

  /** Starts the stub sidecar's replay, waits until the transcript's memory is written and its audit
   *  record read back, then calls `reachy_say` in a job's turn and waits until the line is at the
   *  sidecar; the rest of the replay may come later. Gives the bodies of the records that the
   *  extension sent. */
  async function replay(name: string, setting: object): Promise<Array<Record<string, unknown>>> {
    const own = await startFlairDouble({ voicebot: privateKey });
    // What bob decided about the transcript of the enrolled speaker.
    let decided: Promise<unknown> | undefined;
    const wireIt = reachyCapability.wireReachyCapability;
    const wire = spyOn(reachyCapability, "wireReachyCapability").mockImplementation((opts) => {
      const wired = wireIt(opts);
      const handleLine = (line: unknown) => {
        const decision = wired.handleLine(line);
        if ((line as { speakerId?: string }).speakerId === "spk-1") decided = decision;
        return decision;
      };
      return { ...wired, handleLine };
    });
    const written = (text: string) => own.memories.some((m) => String(m.content).includes(text));
    const until = async (what: string, done: () => boolean) => {
      const deadline = Date.now() + 10_000;
      while (!done()) {
        if (Date.now() > deadline) throw new Error(`never happened: ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const saved = ENV.map((variable) => process.env[variable]);
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const socket = join(dir, `${name}.sock`);
    const events = join(FIXTURE, "events.jsonl");
    const sidecar = spawn(
      "python3",
      [join(FIXTURE, "sidecar.py"), socket, events, "stub-1", "hold"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let received = "";
    sidecar.stdout.on("data", (bytes) => {
      received += bytes;
    });
    let shutdown = () => {};
    try {
      await until("the sidecar listens", () => existsSync(socket));
      process.env.BOB_CAP_REACHY = JSON.stringify({
        ...{ socket, sidecarVersion: "stub-1", profile: "reachy", wakeName: "jarvis" },
        ...{ enrolledSpeakers: { "spk-1": "member-1" }, roomSpeechOrigins: ["cron:brief"] },
      });
      process.env.BOB_CAP_FLAIR = JSON.stringify({
        ...{ url: own.url, agentId: "voicebot", keyFile },
        ...setting,
      });
      type Tool = { name: string; execute(id: string, args: object): Promise<unknown> };
      const tools = new Map<string, Tool>();
      const admission = createTurnAdmission({ log: () => {} });
      await reachyExtension({
        events: runtimeEventBus({ admission }),
        registerTool: (tool: Tool) => tools.set(tool.name, tool),
        on: (event: string, handler: () => void) => {
          if (event === "session_shutdown") shutdown = handler;
        },
      } as never);
      await until("the transcript's memory is written", () => written("reachy.memory.written"));
      expect(written("the fire drill is on Tuesday")).toBe(true);
      expect(await decided).toMatchObject({ kind: "memory" });
      expect(written("reachy.memory.failed")).toBe(false);
      expect(written('"kind":"reachy.say"')).toBe(false);
      let end: ((event: object) => void) | undefined;
      const session = {
        subscribe(next: (event: object) => void) {
          end = next;
          return () => {};
        },
        async waitForIdle() {},
        async prompt() {
          await tools.get("reachy_say")?.execute("t1", { text: "the brief is ready" });
          const content = [{ type: "text", text: "done" }];
          end?.({ type: "agent_end", messages: [{ role: "assistant", content }] });
        },
        dispose() {},
      } as never;
      admission.bind(session);
      await admission.admitTurn({ kind: "cron", job: "brief" }, "say it");
      expect(written('"kind":"reachy.say"')).toBe(true);
      await until("the line is at the sidecar", () => /the brief is ready.*\n/.test(received));
      const commands = received
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const say = commands.filter(({ command }) => command === "say");
      expect(say).toMatchObject([{ command: "say", args: { text: "the brief is ready" } }]);
      expect(own.refusals).toEqual([]);
      return own.memories;
    } finally {
      shutdown();
      sidecar.kill();
      own.close();
      wire.mockRestore();
      quiet.mockRestore();
      for (const [i, variable] of ENV.entries()) {
        if (saved[i] === undefined) delete process.env[variable];
        else process.env[variable] = saved[i];
      }
    }
  }

  it("with private_memories each record is `voice` and `private`, also in a job's turn", async () => {
    const bodies = await replay("on", { private_memories: true });
    const source = '{"v":1,"via":"voice","author":"unknown","label":"private"}';
    expect(bodies.length).toBeGreaterThan(2);
    for (const body of bodies) {
      expect(Object.keys(body)).toEqual([...FIELDS, "source"]);
      expect(body.source).toBe(source);
    }
  }, 30_000);

  // The writer that the extension builds for a transcript, called directly.
  async function checkTranscript(setting: object, fields: readonly string[]) {
    const own = await startFlairDouble({ voicebot: privateKey });
    const wire = spyOn(reachyCapability, "wireReachyCapability");
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const saved = ENV.map((variable) => process.env[variable]);
    try {
      process.env.BOB_CAP_REACHY = JSON.stringify({
        ...{ socket: join(dir, "none.sock"), sidecarVersion: "stub-1", profile: "reachy" },
        ...{ wakeName: "jarvis", mute: true }, // no connection to a sidecar
      });
      process.env.BOB_CAP_FLAIR = JSON.stringify({
        ...{ url: own.url, agentId: "voicebot", keyFile, ...setting },
      });
      const admission = createTurnAdmission({ log: () => {} });
      const pi = { events: runtimeEventBus({ admission }), registerTool() {}, on() {} };
      await reachyExtension(pi as never);
      expect(wire).toHaveBeenCalledTimes(1);
      await wire.mock.calls[0]?.[0].memory.writePrivate({
        content: "the fire drill is on Tuesday",
        visibility: "private",
        authorId: "jarvis",
        metadata: { speakerId: "spk-1", correlationId: "c", orgEventId: "o" },
      });
      expect(own.refusals).toEqual([]);
      expect(own.memories).toHaveLength(1);
      expect(own.memories[0]).toMatchObject({ agentId: "voicebot", visibility: "private" });
      const metadata = { speakerId: "spk-1", correlationId: "c", orgEventId: "o" };
      expect(own.memories[0]?.metadata).toBe(JSON.stringify(metadata));
      expect(Object.keys(own.memories[0] ?? {})).toEqual([...fields]);
      return own.memories[0]?.source;
    } finally {
      wire.mockRestore();
      quiet.mockRestore();
      own.close();
      for (const [i, variable] of ENV.entries()) {
        if (saved[i] === undefined) delete process.env[variable];
        else process.env[variable] = saved[i];
      }
    }
  }

  it("with private_memories the extension's writer for a transcript sends the source `voice`", async () => {
    expect(await checkTranscript({ private_memories: true }, [...FIELDS, "source"])).toBe(
      '{"v":1,"via":"voice","author":"unknown","label":"private"}',
    );
  });

  it.each([
    ["absent", {}],
    ["false", { private_memories: false }],
  ])(
    "private_memories %s: no record has a source",
    async (name, setting) => {
      await checkTranscript(setting, FIELDS);
      const bodies = await replay(name, setting);
      expect(bodies.length).toBeGreaterThan(2);
      for (const body of bodies) expect(Object.keys(body)).toEqual(FIELDS);
    },
    30_000,
  );
});

describe("bob#356 V2a — the double models Flair's non-admin bootstrap guard", () => {
  const CONTEXT = "PRIVATE-BOOTSTRAP-356: the signing agent's own context";
  let bootDir: string;
  let boot: FlairDouble;
  let key: ReturnType<typeof generateKeyPairSync>["privateKey"];
  beforeAll(async () => {
    bootDir = mkdtempSync(join(tmpdir(), "rv-boot-"));
    key = generateKeyPairSync("ed25519").privateKey;
    boot = await startFlairDouble({ voicebot: key }, { bootstrap: CONTEXT });
  });
  afterAll(() => {
    boot.close();
    rmSync(bootDir, { recursive: true, force: true });
  });

  /** A POST /BootstrapMemories signed by voicebot with bob's own signer. */
  const signedBootstrap = (body: unknown) =>
    fetch(`${boot.url}/BootstrapMemories`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: tpsEd25519AuthHeader({
          agentId: "voicebot",
          key,
          method: "POST",
          path: "/BootstrapMemories",
          tsMs: Date.now(),
          nonce: crypto.randomUUID(),
        }),
      },
      body: JSON.stringify(body),
    });

  it("the real client's own bootstrap gets the context", async () => {
    const keyFile = join(bootDir, "voicebot.key");
    writeFileSync(keyFile, key.export({ type: "pkcs8", format: "pem" }));
    chmodSync(keyFile, 0o600);
    const own = new FlairHttpClient({ url: boot.url, agentId: "voicebot", keyFile });
    expect((await own.bootstrap()).context).toBe(CONTEXT);
  });

  it("a validly signed request naming ANOTHER agent is refused 403 and gets no context", async () => {
    const res = await signedBootstrap({ agentId: "otherbot" });
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).not.toContain(CONTEXT);
    expect(text).toContain("agentId must match authenticated agent");
    expect(boot.refusals.at(-1)).toMatchObject({ status: 403 });
  });

  it("CONTROL: the same signer naming itself, or no agent, gets the context", async () => {
    const self = await signedBootstrap({ agentId: "voicebot" });
    expect(self.status).toBe(200);
    expect(await self.text()).toContain(CONTEXT);
    const pinned = await signedBootstrap({});
    expect(pinned.status).toBe(200);
    expect(await pinned.text()).toContain(CONTEXT);
  });
});
