// bob#625 step E: what an agent read from Flair, what it wrote there, whose it was, and
// what bob held back from a turn. The real client, with a local HTTP server or an injected
// `fetch` as Flair, and the real recorder.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PiLike, wireFlairCapability } from "../../src/capabilities/flair/capability.js";
import { FlairBootstrapError, FlairHttpClient } from "../../src/capabilities/flair/client.js";
import { readBuildInfo } from "../../src/shell/build-info.js";
import { runLaunch } from "../../src/shell/run.js";
import { auditTrail, formatReport } from "../../src/shell/trail/audit.js";
import { openTrail, type TrailRecorder } from "../../src/shell/trail/record.js";
import type { TurnOrigin } from "../../src/shell/turn-origin.js";

const A = "agent-a";
const B = "agent-b";
const BOOT = "fedcba9876543210";
const CLOCK = Date.UTC(2026, 11, 28, 9, 0, 0);
const STAMP = "2026-12-28T09:00:00.000Z";
const ONE = "11111111-2222-3333-4444-555555555555";
const TWO = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const THREE = "01234567-89ab-cdef-0123-456789abcdef";

let home: string;
/** The recorder's monotonic clock, in milliseconds. */
let tick: number;
beforeEach(() => {
  tick = 0;
  home = mkdtempSync(join(tmpdir(), "bob-trail-memory-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function opened(agent = A): TrailRecorder {
  return openTrail({
    agent,
    home,
    boot: BOOT,
    now: () => new Date(CLOCK),
    mono: () => tick,
  });
}

function clientAt(
  url: string,
  more: Partial<ConstructorParameters<typeof FlairHttpClient>[0]> = {},
): FlairHttpClient {
  return new FlairHttpClient({
    url,
    agentId: A,
    keyFile: "/unused",
    readFile: () => Buffer.alloc(32, 7),
    now: () => CLOCK,
    ...more,
  });
}

interface Asked {
  method: string;
  path: string;
  body: string;
}
interface Reply {
  status?: number;
  body?: unknown;
  text?: string;
  hang?: boolean;
}
interface FakeFlair {
  url: string;
  asked: Asked[];
  close: () => Promise<void>;
}

async function flare(answer: (asked: Asked) => Reply | Promise<Reply>): Promise<FakeFlair> {
  const asked: Asked[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      const got = { method: req.method ?? "", path: req.url ?? "", body };
      asked.push(got);
      void Promise.resolve(answer(got)).then((reply) => {
        if (reply.hang) {
          req.socket.destroy();
          return;
        }
        res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
        res.end(reply.text ?? JSON.stringify(reply.body === undefined ? {} : reply.body));
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing server port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    asked,
    close: async () => {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface Line {
  [key: string]: unknown;
}

const mem = (n: number, fields: Line): Line => ({
  v: 1,
  agent: A,
  boot: BOOT,
  n,
  t: STAMP,
  mt: 0,
  k: "mem",
  h: expect.any(String),
  ...fields,
});

const row = (n: number, step: number, fields: Line): Line => ({
  v: 1,
  agent: A,
  boot: BOOT,
  n,
  t: STAMP,
  mt: 0,
  k: "mem.row",
  step,
  h: expect.any(String),
  ...fields,
});

const held = (n: number, fields: Line): Line => mem(n, { k: "mem.held", ...fields });

function told(): Line[] {
  return auditTrail(A, home)
    .files.flatMap((file) => file.lines)
    .filter((line) => line.k === "mem" || line.k === "mem.row" || line.k === "mem.held");
}

async function withFlair(
  answer: (asked: Asked) => Reply | Promise<Reply>,
  work: (flair: FakeFlair, client: FlairHttpClient, trail: TrailRecorder) => Promise<void>,
): Promise<void> {
  const flair = await flare(answer);
  const trail = opened();
  try {
    await work(flair, clientAt(flair.url), trail);
  } finally {
    trail.stop(0);
    await flair.close();
  }
}

type Outcome =
  | { ok: true; value: unknown }
  | { ok: false; name: string; message: string; failure?: string; status?: number };

async function outcomeOf(call: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { ok: true, value: await call() };
  } catch (err) {
    const { name, message, failure, status } = Object(err) as {
      name?: string;
      message?: string;
      failure?: string;
      status?: number;
    };
    return {
      ok: false,
      name: String(name),
      message: String(message),
      ...(failure !== undefined ? { failure } : {}),
      ...(status !== undefined ? { status } : {}),
    };
  }
}

type ClientStep = readonly [keyof FlairHttpClient, ...unknown[]];

async function runSteps(client: FlairHttpClient, steps: readonly ClientStep[]): Promise<Outcome[]> {
  const out: Outcome[] = [];
  for (const [method, ...args] of steps) {
    const fn = client[method] as (...a: unknown[]) => Promise<unknown>;
    out.push(await outcomeOf(() => fn.apply(client, args)));
  }
  return out;
}

async function withoutTrail(url: string, steps: readonly ClientStep[]): Promise<Outcome[]> {
  const script = [
    "const { FlairHttpClient } = await import(process.env.CLIENT);",
    "const client = new FlairHttpClient({",
    '  url: process.env.URL, agentId: "agent-a", keyFile: "/unused",',
    "  readFile: () => Buffer.alloc(32, 7), now: () => Number(process.env.CLOCK),",
    "});",
    "const out = [];",
    "for (const [method, ...args] of JSON.parse(process.env.STEPS)) {",
    "  try {",
    "    out.push({ ok: true, value: await client[method](...args) });",
    "  } catch (err) {",
    "    const { name, message, failure, status } = Object(err);",
    "    out.push({",
    "      ok: false,",
    "      name: String(name),",
    "      message: String(message),",
    "      ...(failure !== undefined ? { failure } : {}),",
    "      ...(status !== undefined ? { status } : {}),",
    "    });",
    "  }",
    "}",
    "console.log(JSON.stringify(out));",
  ].join("\n");
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: {
      ...process.env,
      CLIENT: join(import.meta.dir, "../../src/capabilities/flair/client.ts"),
      CLOCK: String(CLOCK),
      STEPS: JSON.stringify(steps),
      URL: url,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill(), 20_000);
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const status = await child.exited;
  clearTimeout(timer);
  expect(status, err).toBe(0);
  const last = out.trim().split("\n").at(-1) ?? "[]";
  return JSON.parse(last) as Outcome[];
}

/** What Flair answers when it has stored a memory; it names the visibility that it gave it. */
const writtenAs = (id: string, visibility: string) => ({
  id,
  written: true,
  deduplicated: false,
  visibility,
});

describe("the memory steps", () => {
  it("each op is written once, with the rows that it returned, wrote or deleted", async () => {
    // As Flair writes it: the soul, then the memories.
    const context = "## Identity\n**role:** r\n\n## Recent Context\n📝 content-word (2026-12-28)";
    await withFlair(
      (asked) => {
        if (asked.path === "/SemanticSearch")
          return { body: { results: [{ id: `${B}-${TWO}`, agentId: B, visibility: "shared" }] } };
        // Flair sends its memories beside the text too; bob takes the text.
        if (asked.path === "/BootstrapMemories")
          return {
            body: {
              context,
              agentId: A,
              soul: { role: "r" },
              skills: [],
              memories: [
                {
                  id: `${A}-${ONE}`,
                  content: "content-word",
                  durability: "standard",
                  createdAt: STAMP,
                  updatedAt: STAMP,
                  agentId: A,
                  subject: null,
                  section: "recent",
                },
              ],
              predicted: [],
              teammateFindings: [],
              events: [],
              tokenEstimate: 321,
            },
          };
        if (asked.path === `/Memory/${A}-${ONE}` && asked.method === "GET")
          return { body: { id: `${A}-${ONE}`, agentId: A, visibility: "private" } };
        if (asked.path.startsWith("/Memory/?"))
          return { body: [{ id: `${A}-${THREE}`, agentId: A, visibility: "shared" }] };
        if (asked.path === `/Memory/${A}-${ONE}` && asked.method === "PUT")
          return { body: writtenAs(`${A}-${ONE}`, "private") };
        if (asked.path === `/Memory/${A}-${TWO}` && asked.method === "DELETE")
          return { body: true };
        // Over HTTP Flair takes a soul entry with an operator's credentials only.
        if (asked.path === `/Soul/${A}%3Anote` && asked.method === "PUT")
          return { status: 403, body: { error: "soul_write_requires_operator" } };
        if (asked.path === `/Soul/${A}%3Anote` && asked.method === "GET")
          return {
            body: { id: `${A}:note`, agentId: A, key: "note", value: "v", durability: "permanent" },
          };
        return { status: 500, body: {} };
      },
      async (_flair, client) => {
        await client.search("q", 5);
        await client.get(`${A}-${ONE}`);
        await client.listOwn({ limit: 1 });
        await client.listOwnBySubject("subject-word", { limit: 1 });
        await client.write("body", { id: `${A}-${ONE}` });
        await client.deleteMemory(`${A}-${TWO}`);
        expect(await client.bootstrap({ maxTokens: 4000 })).toEqual({
          context,
          tokenEstimate: 321,
        });
        await expect(client.soulSet("note", "v")).rejects.toThrow("-> 403");
        await client.soulGet("note");
        expect(told()).toEqual([
          mem(2, { op: "search", res: "ok", rows: 1, ms: 0 }),
          row(3, 2, { id: `${B}-${TWO}`, of: B, vis: "shared" }),
          mem(4, { op: "get", res: "ok", rows: 1, ms: 0 }),
          row(5, 4, { id: `${A}-${ONE}`, of: A, vis: "private" }),
          mem(6, { op: "list", res: "ok", rows: 1, ms: 0 }),
          row(7, 6, { id: `${A}-${THREE}`, of: A, vis: "shared" }),
          mem(8, { op: "list", res: "ok", rows: 1, ms: 0 }),
          row(9, 8, { id: `${A}-${THREE}`, of: A, vis: "shared" }),
          mem(10, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(11, 10, { id: `${A}-${ONE}`, of: A, vis: "unknown" }),
          mem(12, { op: "delete", res: "ok", rows: 1, ms: 0 }),
          row(13, 12, { id: `${A}-${TWO}`, vis: "unknown" }),
          mem(14, { op: "start", res: "ok", ms: 0 }),
          mem(15, { op: "soul", res: "refused", ms: 0 }),
          mem(16, { op: "soul", res: "ok", rows: 1, ms: 0 }),
          row(17, 16, { id: "other", of: A, vis: "unknown" }),
        ]);
        const text = readFileSync(auditTrail(A, home).files[0].path, "utf8");
        for (const word of ["subject-word", "content-word"]) expect(text).not.toContain(word);
      },
    );
  });

  it("a write that leaves the visibility to Flair has unknown, for a standard and a persistent memory", async () => {
    // Flair shares a new persistent memory when nothing else is asked for.
    const answers = [
      { body: writtenAs(`${A}-${ONE}`, "private") },
      { body: writtenAs(`${A}-${TWO}`, "shared") },
    ];
    await withFlair(
      () => answers.shift() ?? { status: 500 },
      async (flair, client) => {
        await client.write("one body", { id: `${A}-${ONE}` });
        await client.write("another body", { id: `${A}-${TWO}`, durability: "persistent" });
        const sent = flair.asked.map(({ body }) => JSON.parse(body));
        expect(sent.map(({ durability, visibility }) => [durability, visibility])).toEqual([
          ["standard", undefined],
          ["persistent", undefined],
        ]);
        expect(told()).toEqual([
          mem(2, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(3, 2, { id: `${A}-${ONE}`, of: A, vis: "unknown" }),
          mem(4, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(5, 4, { id: `${A}-${TWO}`, of: A, vis: "unknown" }),
        ]);
      },
    );
  });

  it("write and soulSet write ok and the row for 200 empty, null, and text bodies, if Flair takes both", async () => {
    const replies: Reply[] = [{ text: "" }, { body: null }, { text: "saved" }];
    let writeCalls = 0;
    let soulCalls = 0;
    await withFlair(
      (asked) => {
        if (asked.path.startsWith("/Memory/")) return replies[writeCalls++] ?? { status: 500 };
        if (asked.path.startsWith("/Soul/")) return replies[soulCalls++] ?? { status: 500 };
        return { status: 500 };
      },
      async (_flair, client) => {
        for (let i = 0; i < replies.length; i += 1) {
          expect(await client.write("body", { id: `${A}-${ONE}`, visibility: "private" })).toEqual({
            id: `${A}-${ONE}`,
            createdAt: STAMP,
          });
          expect(await client.soulSet("note", "v")).toEqual({ id: `${A}:note` });
        }
        expect(told()).toEqual([
          mem(2, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(3, 2, { id: `${A}-${ONE}`, of: A, vis: "private" }),
          mem(4, { op: "soul", res: "ok", rows: 1, ms: 0 }),
          row(5, 4, { id: "other", of: A, vis: "unknown" }),
          mem(6, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(7, 6, { id: `${A}-${ONE}`, of: A, vis: "private" }),
          mem(8, { op: "soul", res: "ok", rows: 1, ms: 0 }),
          row(9, 8, { id: "other", of: A, vis: "unknown" }),
          mem(10, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(11, 10, { id: `${A}-${ONE}`, of: A, vis: "private" }),
          mem(12, { op: "soul", res: "ok", rows: 1, ms: 0 }),
          row(13, 12, { id: "other", of: A, vis: "unknown" }),
        ]);
      },
    );
  });

  it("a written row says what bob asked for, whatever Flair answers, and a refused one has no row", async () => {
    // The first four name visibilities that do not fit to each other or to what bob asked for.
    const answers: Reply[] = [
      { body: writtenAs(`${A}-${ONE}`, "private") },
      { body: writtenAs(`${A}-${ONE}`, "shared") },
      { body: writtenAs(`${A}-${ONE}`, "shared") },
      { body: writtenAs(`${A}-${TWO}`, "private") },
      // Flair takes a memory in another agent's name from some callers only.
      { status: 403, body: { error: "forbidden" } },
      { status: 401, body: { error: "unauthorized" } },
    ];
    await withFlair(
      () => answers.shift() ?? { status: 500 },
      async (_flair, client) => {
        await client.write("body", { id: `${A}-${ONE}` });
        await client.write("body", { id: `${A}-${ONE}` });
        await client.write("body", { id: `${A}-${ONE}`, visibility: "private" });
        await client.write("body", { id: `${A}-${TWO}`, authorId: B, visibility: "shared" });
        await expect(client.write("body", { authorId: B })).rejects.toThrow("-> 403");
        await expect(client.write("body")).rejects.toThrow("-> 401");
        expect(told()).toEqual([
          mem(2, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(3, 2, { id: `${A}-${ONE}`, of: A, vis: "unknown" }),
          mem(4, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(5, 4, { id: `${A}-${ONE}`, of: A, vis: "unknown" }),
          mem(6, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(7, 6, { id: `${A}-${ONE}`, of: A, vis: "private" }),
          mem(8, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(9, 8, { id: `${A}-${TWO}`, of: B, vis: "shared" }),
          mem(10, { op: "write", res: "refused", ms: 0 }),
          mem(11, { op: "write", res: "refused", ms: 0 }),
        ]);
      },
    );
  });

  it("an answer without a row is ok with rows 0", async () => {
    const others = [{ id: `${B}-${ONE}`, agentId: B, visibility: "private" }];
    await withFlair(
      (asked) => {
        if (asked.path === "/SemanticSearch") return { body: { results: [] } };
        return { body: asked.path.includes(`agentId=${B}`) ? others : [] };
      },
      async (_flair, client) => {
        expect(await client.search("q", 5)).toEqual([]);
        expect(await client.listOwn({ limit: 5 })).toEqual([]);
        expect(await client.listOwnBySubject("s", { limit: 5 })).toEqual([]);
        expect((await client.listBySource(B, { limit: 5 })).rows).toEqual([]);
        expect(told()).toEqual([
          mem(2, { op: "search", res: "ok", rows: 0, ms: 0 }),
          mem(3, { op: "list", res: "ok", rows: 0, ms: 0 }),
          mem(4, { op: "list", res: "ok", rows: 0, ms: 0 }),
          mem(5, { op: "list", res: "ok", rows: 0, ms: 0 }),
          held(6, { rows: 1 }),
        ]);
      },
    );
  });

  it("not-found writes rows 0 for get 404, delete false, and soulGet absent forms", async () => {
    const soulReplies: Reply[] = [
      { status: 404, body: {} },
      { body: {} },
      { text: "" },
      { body: null },
    ];
    let soulCalls = 0;
    await withFlair(
      (asked) => {
        if (asked.path === `/Memory/${A}-${ONE}` && asked.method === "GET")
          return { status: 404, body: {} };
        if (asked.path === `/Memory/${A}-${TWO}` && asked.method === "DELETE")
          return { body: false };
        if (asked.path.startsWith("/Soul/")) return soulReplies[soulCalls++] ?? { status: 500 };
        return { status: 500 };
      },
      async (_flair, client) => {
        expect(await client.get(`${A}-${ONE}`)).toBeNull();
        expect(await client.deleteMemory(`${A}-${TWO}`)).toBe(false);
        for (let i = 0; i < soulReplies.length; i += 1) {
          expect(await client.soulGet("note")).toBeNull();
        }
        expect(told()).toEqual([
          mem(2, { op: "get", res: "not-found", rows: 0, ms: 0 }),
          mem(3, { op: "delete", res: "not-found", rows: 0, ms: 0 }),
          mem(4, { op: "soul", res: "not-found", rows: 0, ms: 0 }),
          mem(5, { op: "soul", res: "not-found", rows: 0, ms: 0 }),
          mem(6, { op: "soul", res: "not-found", rows: 0, ms: 0 }),
          mem(7, { op: "soul", res: "not-found", rows: 0, ms: 0 }),
        ]);
      },
    );
  });

  it("refused for 401 and 403 and failed for 500 or hang, also for bootstrap", async () => {
    const bootReplies: Reply[] = [
      { status: 401, body: {} },
      { status: 403, body: {} },
      { status: 500, body: {} },
      { hang: true },
    ];
    let bootCalls = 0;
    await withFlair(
      (asked) => {
        if (asked.path === "/BootstrapMemories") return bootReplies[bootCalls++] ?? { hang: true };
        if (asked.path === `/Memory/${A}-${ONE}`) return { status: 401, body: {} };
        if (asked.path === `/Memory/${A}-${TWO}`) return { status: 403, body: {} };
        if (asked.path === `/Memory/${A}-${THREE}`) return { status: 500, body: {} };
        return { hang: true };
      },
      async (_flair, client) => {
        for (const id of [`${A}-${ONE}`, `${A}-${TWO}`, `${A}-${THREE}`, `${B}-${ONE}`]) {
          await expect(client.get(id)).rejects.toThrow();
        }
        for (let i = 0; i < bootReplies.length; i += 1) {
          await expect(client.bootstrap()).rejects.toThrow(FlairBootstrapError);
        }
        expect(told()).toEqual([
          mem(2, { op: "get", res: "refused", ms: 0 }),
          mem(3, { op: "get", res: "refused", ms: 0 }),
          mem(4, { op: "get", res: "failed", ms: 0 }),
          mem(5, { op: "get", res: "failed", ms: 0 }),
          mem(6, { op: "start", res: "refused", ms: 0 }),
          mem(7, { op: "start", res: "refused", ms: 0 }),
          mem(8, { op: "start", res: "failed", ms: 0 }),
          mem(9, { op: "start", res: "failed", ms: 0 }),
        ]);
      },
    );
  });

  it("failed for wrong shapes on get, list, own list, delete, and bootstrap", async () => {
    let listCalls = 0;
    await withFlair(
      (asked) => {
        if (asked.path === `/Memory/${A}-${ONE}` && asked.method === "GET") return { body: [] };
        if (asked.path.startsWith("/Memory/?")) {
          listCalls += 1;
          return { body: listCalls === 1 ? {} : [{ id: `${B}-${ONE}`, agentId: B }] };
        }
        if (asked.path === `/Memory/${A}-${TWO}` && asked.method === "DELETE") return { body: {} };
        if (asked.path === "/BootstrapMemories") return { body: {} };
        return { status: 500 };
      },
      async (_flair, client) => {
        await expect(client.get(`${A}-${ONE}`)).rejects.toThrow(
          "flair read returned an invalid body",
        );
        await expect(client.listOwn({ limit: 1 })).rejects.toThrow(
          "flair list returned an invalid body",
        );
        await expect(client.listOwn({ limit: 1 })).rejects.toThrow(/nonmatching agentId/);
        await expect(client.deleteMemory(`${A}-${TWO}`)).rejects.toThrow(
          "flair delete returned an invalid body",
        );
        await expect(client.bootstrap()).rejects.toThrow(FlairBootstrapError);
        expect(told()).toEqual([
          mem(2, { op: "get", res: "failed", ms: 0 }),
          mem(3, { op: "list", res: "failed", ms: 0 }),
          mem(4, { op: "list", res: "failed", ms: 0 }),
          mem(5, { op: "delete", res: "failed", ms: 0 }),
          mem(6, { op: "start", res: "failed", ms: 0 }),
        ]);
      },
    );
  });

  it("a body past maxResponseBytes writes failed and keeps the no-trail error", async () => {
    await withFlair(
      (asked) => {
        if (asked.path === `/Memory/${A}-${ONE}`)
          return { body: { id: `${A}-${ONE}`, agentId: A, content: "x".repeat(64) } };
        return { body: { context: "x".repeat(64) } };
      },
      async (flair, client) => {
        const steps: ClientStep[] = [
          ["get", `${A}-${ONE}`, { maxResponseBytes: 16 }],
          ["bootstrap", { maxResponseBytes: 16 }],
        ];
        const here = await runSteps(client, steps);
        expect(here).toEqual([
          { ok: false, name: "Error", message: "flair response exceeded the size bound" },
          {
            ok: false,
            name: "FlairBootstrapError",
            message: "flair bootstrap: the response exceeded the size bound",
            failure: "too_large",
          },
        ]);
        expect(told()).toEqual([
          mem(2, { op: "get", res: "failed", ms: 0 }),
          mem(3, { op: "start", res: "failed", ms: 0 }),
        ]);
        expect(await withoutTrail(flair.url, steps)).toEqual(here);
      },
    );
  });

  it("a write has no line while Flair has it, and ends as failed when Flair had it and answered 500", async () => {
    const kept: unknown[] = [];
    await withFlair(
      async (asked) => {
        kept.push([asked.path.startsWith("/Memory/"), told()]);
        return { status: 500, body: {} };
      },
      async (_flair, client) => {
        expect((await outcomeOf(() => client.write("a memory", {}))).ok).toBe(false);
        expect(kept).toEqual([[true, []]]);
        expect(told()).toEqual([mem(2, { op: "write", res: "failed", ms: 0 })]);
      },
    );
  });

  it("a time limit writes one failed line, also when the answer still comes", async () => {
    const trail = opened();
    const answers: Array<(answer: Response) => void> = [];
    // It does not end with the signal that it is given.
    const fetchImpl = () => new Promise<Response>((resolve) => answers.push(resolve));
    const client = clientAt("http://flair.example", { fetchImpl });
    expect(await outcomeOf(() => client.get(`${A}-${ONE}`, { timeoutMs: 20 }))).toEqual({
      ok: false,
      name: "Error",
      message: "flair request timed out",
    });
    expect(await outcomeOf(() => client.bootstrap({ timeoutMs: 20 }))).toEqual({
      ok: false,
      name: "FlairBootstrapError",
      message: "flair bootstrap: the request timed out",
      failure: "timeout",
    });
    const lines = [
      mem(2, { op: "get", res: "failed", ms: 0 }),
      mem(3, { op: "start", res: "failed", ms: 0 }),
    ];
    expect(told()).toEqual(lines);
    answers[0]?.(Response.json({ id: `${A}-${ONE}`, agentId: A }));
    answers[1]?.(Response.json({ context: "late" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(told()).toEqual(lines);
    trail.stop(0);
  });

  it("leaves an error that is not Flair's answer as it is, and calls none of them refused", async () => {
    const trail = opened();
    const errors = [
      { message: { toString: "no text" } },
      { status: 401 },
      new Error("given up -> 403"),
      "-> 401",
      undefined,
    ];
    for (const error of errors) {
      const client = clientAt("http://flair.example", { fetchImpl: () => Promise.reject(error) });
      const caught = await client.get(`${A}-${ONE}`).then(
        () => "no error",
        (err: unknown) => [err],
      );
      expect(caught[0]).toBe(error as string);
    }
    // Nor an answer that is over the size limit, whatever its status.
    const fetchImpl = async () => new Response("x".repeat(64), { status: 401 });
    const client = clientAt("http://flair.example", { fetchImpl });
    await expect(client.get(`${A}-${ONE}`, { maxResponseBytes: 16 })).rejects.toThrow("size bound");
    expect(told()).toEqual(
      [2, 3, 4, 5, 6, 7].map((n) => mem(n, { op: "get", res: "failed", ms: 0 })),
    );
    trail.stop(0);
  });

  it("a call that the client refuses itself writes one failed line and asks Flair nothing", async () => {
    await withFlair(
      () => ({ status: 500 }),
      async (flair, client) => {
        const own = clientAt(flair.url, { agentId: "Agent_A" });
        const calls = [
          () => client.listOwnBySubject("s", { limit: 0 }),
          () => client.listOwn({ limit: 0 }),
          () => client.listBySource("Agent_B", { limit: 2 }),
          () => client.listBySource(B, { limit: 0 }),
          () => own.listBySource("Agent_A", { limit: 2 }),
          () => client.write("x", { id: "\ud800" }),
          () => client.get("\ud800"),
          () => client.deleteMemory("\ud800"),
          () => client.soulSet("\ud800", "v"),
          () => client.soulGet("\ud800"),
        ];
        for (const call of calls) expect((await outcomeOf(call)).ok).toBe(false);
        const ops = "list list list list list write get delete soul soul".split(" ");
        expect(told()).toEqual(ops.map((op, at) => mem(at + 2, { op, res: "failed", ms: 0 })));
        expect(flair.asked).toEqual([]);
      },
    );
  });

  it("has the milliseconds from the call to its end, when it is ok and when it failed", async () => {
    await withFlair(
      (asked) => {
        tick += asked.method === "PUT" ? 40 : 25;
        return asked.method === "PUT" ? { body: {} } : { status: 500 };
      },
      async (_flair, client) => {
        tick = 100;
        await client.write("body", { id: `${A}-${ONE}` });
        tick = 200;
        await expect(client.get(`${A}-${ONE}`)).rejects.toThrow();
        expect(told()).toEqual([
          mem(2, { mt: 140, op: "write", res: "ok", rows: 1, ms: 40 }),
          row(3, 2, { mt: 140, id: `${A}-${ONE}`, of: A, vis: "unknown" }),
          mem(4, { mt: 225, op: "get", res: "failed", ms: 25 }),
        ]);
      },
    );
  });

  it("keeps the id that bob gives a new memory, also for a name that begins with a hyphen", async () => {
    await withFlair(
      () => ({ body: {} }),
      async (flair, client) => {
        const { id } = await client.write("body", { visibility: "shared" });
        const other = clientAt(flair.url, { agentId: "-worker" });
        const second = await other.write("body");
        expect(id).toMatch(/^agent-a-[0-9a-f-]{36}$/);
        expect(told()).toEqual([
          mem(2, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(3, 2, { id, of: A, vis: "shared" }),
          mem(4, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(5, 4, { id: second.id, of: "-worker", vis: "unknown" }),
        ]);
      },
    );
  });

  it("a row that names no id has the id other", async () => {
    await withFlair(
      () => ({ body: { agentId: A, visibility: "private" } }),
      async (_flair, client) => {
        await client.get(`${A}-${ONE}`);
        expect(told()).toEqual([
          mem(2, { op: "get", res: "ok", rows: 1, ms: 0 }),
          row(3, 2, { id: "other", of: A, vis: "private" }),
        ]);
      },
    );
  });

  it("a row maps absent owners, non-agent owners, and unknown visibilities", async () => {
    await withFlair(
      () => ({
        body: {
          results: [
            { id: `${B}-${TWO}`, agentId: B, visibility: "private" },
            { id: `${A}-${ONE}`, agentId: A, visibility: "shared" },
            { id: `${A}-${THREE}` },
            { id: `${A}-${ONE}`, agentId: null, visibility: "team" },
            { id: `${A}-${ONE}`, agentId: "a/b:c", visibility: "shared" },
            { id: `${A}-${ONE}`, agentId: "Marker Word", visibility: "shared" },
            { id: `${A}-${ONE}`, agentId: "a".repeat(65), visibility: "shared" },
            { id: `${A}-${ONE}`, agentId: "a".repeat(64), visibility: "shared" },
          ],
        },
      }),
      async (_flair, client) => {
        await client.search("q", 8);
        expect(told()).toEqual([
          mem(2, { op: "search", res: "ok", rows: 8, ms: 0 }),
          row(3, 2, { id: `${B}-${TWO}`, of: B, vis: "private" }),
          row(4, 2, { id: `${A}-${ONE}`, of: A, vis: "shared" }),
          row(5, 2, { id: `${A}-${THREE}`, vis: "unknown" }),
          row(6, 2, { id: `${A}-${ONE}`, vis: "unknown" }),
          row(7, 2, { id: `${A}-${ONE}`, of: "another name", vis: "shared" }),
          row(8, 2, { id: `${A}-${ONE}`, of: "another name", vis: "shared" }),
          row(9, 2, { id: `${A}-${ONE}`, of: "another name", vis: "shared" }),
          row(10, 2, { id: `${A}-${ONE}`, of: "a".repeat(64), vis: "shared" }),
        ]);
      },
    );
  });

  it("an id that is a short name and a UUID in small letters stays, any other text becomes other", async () => {
    const CAPITALS = "ABCDEF00-2222-4333-8444-55555555555A";
    // More rows than asked for, one of them private and another agent's: Flair would not answer so.
    await withFlair(
      () => ({
        body: {
          results: [
            { id: `${A}-${ONE}`, agentId: A, visibility: "private" },
            { id: `${B}-my-own-words`, agentId: B, visibility: "private" },
            { id: `${"a".repeat(65)}-${ONE}`, agentId: B, visibility: "shared" },
            { id: "not-a-uuid", agentId: B, visibility: "shared" },
            { id: `${"a".repeat(64)}-${ONE}`, agentId: B, visibility: "shared" },
            { id: `${A}-${CAPITALS}`, agentId: B, visibility: "shared" },
            { id: `Agent-A-${ONE}`, agentId: B, visibility: "shared" },
          ],
        },
      }),
      async (_flair, client) => {
        await client.search("q", 5);
        expect(told()).toEqual([
          mem(2, { op: "search", res: "ok", rows: 7, ms: 0 }),
          row(3, 2, { id: `${A}-${ONE}`, of: A, vis: "private" }),
          row(4, 2, { id: "other", of: B, vis: "private" }),
          row(5, 2, { id: "other", of: B, vis: "shared" }),
          row(6, 2, { id: "other", of: B, vis: "shared" }),
          row(7, 2, { id: `${"a".repeat(64)}-${ONE}`, of: B, vis: "shared" }),
          row(8, 2, { id: "other", of: B, vis: "shared" }),
          row(9, 2, { id: "other", of: B, vis: "shared" }),
        ]);
      },
    );
  });
});

type Tool = Parameters<PiLike["registerTool"]>[0];

function wired(url: string, readOrigin: () => unknown) {
  const tools = new Map<string, Tool>();
  const pi: PiLike = {
    registerTool: (tool) => {
      tools.set(tool.name, tool);
    },
  };
  wireFlairCapability({
    pi,
    client: clientAt(url),
    log: () => {},
    privateMemories: true,
    agentId: A,
    readOrigin: readOrigin as () => TurnOrigin,
  });
  return tools;
}

const source = (via: string, author: string): string =>
  JSON.stringify({ v: 1, via, author, label: "office" });

describe("what a turn holds back", () => {
  it("a direct message that may see only some rows keeps the others out and says how many", async () => {
    await withFlair(
      () => ({
        body: {
          results: [
            { id: `${A}-${ONE}`, agentId: A, source: source("dm", "unknown") },
            { id: `${A}-${TWO}`, agentId: A, visibility: "private" },
            { id: `${A}-${THREE}`, agentId: A, source: source("channel", "unknown") },
            { id: `${B}-${ONE}`, agentId: B, visibility: "shared" },
          ],
        },
      }),
      async (flair, _client, trail) => {
        const tools = wired(flair.url, () => ({ kind: "discord", channelId: "111" }));
        const turn = trail.record("turn", { org: "discord-dm" });
        await trail.runInTurn({ n: turn }, async () => {
          await tools.get("flair_search")?.execute("call", { query: "q", limit: 5 });
        });
        expect(told()).toEqual([
          mem(3, { turn: 2, op: "search", res: "ok", rows: 4, ms: 0 }),
          row(4, 3, { turn: 2, id: `${A}-${ONE}`, of: A, vis: "unknown" }),
          row(5, 3, { turn: 2, id: `${A}-${TWO}`, of: A, vis: "private" }),
          row(6, 3, { turn: 2, id: `${A}-${THREE}`, of: A, vis: "unknown" }),
          row(7, 3, { turn: 2, id: `${B}-${ONE}`, of: B, vis: "shared" }),
          held(8, { turn: 2, rows: 2 }),
        ]);
      },
    );
  });

  it("listBySource of another agent drops private and foreign rows into mem.held", async () => {
    await withFlair(
      () => ({
        body: [
          { id: `${B}-${ONE}`, agentId: B, visibility: "shared" },
          { id: `${B}-${TWO}`, agentId: B, visibility: "private" },
          { id: `${A}-${THREE}`, agentId: A, visibility: "shared" },
        ],
      }),
      async (_flair, client, trail) => {
        const turn = trail.record("turn", { org: "run" });
        const page = await trail.runInTurn({ n: turn }, () => client.listBySource(B, { limit: 3 }));
        expect(page.rows.map((item) => item.id)).toEqual([`${B}-${ONE}`]);
        expect(page.dropped).toBe(2);
        expect(told()).toEqual([
          mem(3, { turn: 2, op: "list", res: "ok", rows: 1, ms: 0 }),
          row(4, 3, { turn: 2, id: `${B}-${ONE}`, of: B, vis: "shared" }),
          held(5, { turn: 2, rows: 2 }),
        ]);
      },
    );
  });

  it("listBySource writes one `mem` line for a page, and nothing about the row that it reads ahead", async () => {
    const older = new Date(CLOCK - 60_000).toISOString();
    const page = (agentId: string, visibility: string) => [
      { id: `${agentId}-${ONE}`, agentId, content: "c", visibility, createdAt: STAMP },
      { id: `${agentId}-${TWO}`, agentId, content: "c", visibility: "shared", createdAt: older },
    ];
    let first = "shared";
    await withFlair(
      (asked) => ({ body: page(asked.path.includes(`agentId=${B}`) ? B : A, first) }),
      async (_flair, client) => {
        const list = async (from: string) => {
          const { rows, more } = await client.listBySource(from, { limit: 1 });
          return [rows.length, more];
        };
        expect([await list(A), await list(B)]).toEqual([
          [1, true],
          [1, true],
        ]);
        first = "private";
        expect(await list(B)).toEqual([0, true]);
        expect(told()).toEqual([
          mem(2, { op: "list", res: "ok", rows: 1, ms: 0 }),
          row(3, 2, { id: `${A}-${ONE}`, of: A, vis: "shared" }),
          mem(4, { op: "list", res: "ok", rows: 1, ms: 0 }),
          row(5, 4, { id: `${B}-${ONE}`, of: B, vis: "shared" }),
          mem(6, { op: "list", res: "ok", rows: 0, ms: 0 }),
          held(7, { rows: 1 }),
        ]);
      },
    );
  });

  it("counts what flair_get and flair_list keep from a direct message", async () => {
    const hidden = { id: `${A}-${ONE}`, agentId: A, visibility: "private", createdAt: STAMP };
    const open = {
      id: `${A}-${TWO}`,
      agentId: A,
      createdAt: STAMP,
      source: source("channel", "unknown"),
    };
    const others = [
      { id: `${B}-${ONE}`, agentId: B, visibility: "shared", createdAt: STAMP },
      { id: `${B}-${TWO}`, agentId: B, visibility: "private", createdAt: STAMP },
    ];
    await withFlair(
      (asked) => {
        if (asked.path === `/Memory/${A}-${ONE}`) return { body: hidden };
        return { body: asked.path.includes(`agentId=${B}`) ? others : [hidden, open, hidden] };
      },
      async (flair, _client, trail) => {
        const tools = wired(flair.url, () => ({ kind: "discord", channelId: "111" }));
        const use = async (tool: string, params: Record<string, unknown>) =>
          JSON.stringify(await tools.get(tool)?.execute("call", params));
        const turn = trail.record("turn", { org: "discord-dm" });
        const [one, own, listed] = await trail.runInTurn({ n: turn }, async () => [
          await use("flair_get", { id: `${A}-${ONE}` }),
          await use("flair_list", { limit: 5 }),
          await use("flair_list", { source: B, limit: 5 }),
        ]);
        expect(one).toContain("(not found)");
        expect(own).toContain(TWO);
        expect(own).not.toContain(ONE);
        expect(listed).toContain(ONE);
        expect(listed).not.toContain(TWO);
        const seen = told().filter((line) => line.k !== "mem.row");
        expect(seen).toEqual([
          mem(3, { turn: 2, op: "get", res: "ok", rows: 1, ms: 0 }),
          held(5, { turn: 2, rows: 1 }),
          mem(6, { turn: 2, op: "list", res: "ok", rows: 3, ms: 0 }),
          held(10, { turn: 2, rows: 2 }),
          mem(11, { turn: 2, op: "list", res: "ok", rows: 1, ms: 0 }),
          held(13, { turn: 2, rows: 1 }),
        ]);
      },
    );
  });

  it("writes no held-back line for what a limit cuts off", async () => {
    const found = [ONE, TWO, THREE].map((id) => ({
      id: `${A}-${id}`,
      agentId: A,
      createdAt: STAMP,
      source: source("channel", "unknown"),
    }));
    await withFlair(
      (asked) => ({ body: asked.path === "/SemanticSearch" ? { results: found } : found }),
      async (flair) => {
        const tools = wired(flair.url, () => ({ kind: "discord", channelId: "111" }));
        await tools.get("flair_search")?.execute("call", { query: "q", limit: 1 });
        await tools.get("flair_list")?.execute("call", { limit: 2 });
        expect(told().filter((line) => line.k !== "mem.row")).toEqual([
          mem(2, { op: "search", res: "ok", rows: 3, ms: 0 }),
          mem(6, { op: "list", res: "ok", rows: 2, ms: 0 }),
        ]);
      },
    );
  });

  it("a turn that may see every row writes no held-back line", async () => {
    await withFlair(
      () => ({
        body: {
          results: [
            { id: `${A}-${ONE}`, agentId: A, source: source("channel", "unknown") },
            { id: `${A}-${TWO}`, agentId: A, source: source("run", "self") },
          ],
        },
      }),
      async (flair, _client, trail) => {
        const tools = wired(flair.url, () => ({
          kind: "discord",
          channelId: "111",
          guildId: "222",
        }));
        const turn = trail.record("turn", { org: "discord" });
        await trail.runInTurn({ n: turn }, async () => {
          await tools.get("flair_search")?.execute("call", { query: "q", limit: 5 });
        });
        expect(told()).toEqual([
          mem(3, { turn: 2, op: "search", res: "ok", rows: 2, ms: 0 }),
          row(4, 3, { turn: 2, id: `${A}-${ONE}`, of: A, vis: "unknown" }),
          row(5, 3, { turn: 2, id: `${A}-${TWO}`, of: A, vis: "unknown" }),
        ]);
      },
    );
  });
});

describe("what the file never holds", () => {
  const MARK = "MARKER-WORD-IN-TRAIL";

  it("no word of a query, memory, subject, tag, metadata or error, and no owner or vis of another form", async () => {
    await withFlair(
      (asked) => {
        if (asked.path === "/SemanticSearch")
          return {
            body: {
              results: [
                { id: `${A}-${ONE}`, agentId: A, content: `content ${MARK}` },
                { id: `${A}-${MARK}`, agentId: MARK, visibility: MARK, content: `c ${MARK}` },
              ],
            },
          };
        if (asked.path === `/Memory/${A}-${TWO}`)
          return { body: { ...writtenAs(`${A}-${TWO}`, "private"), note: MARK } };
        return { status: 500, text: `upstream said ${MARK}` };
      },
      async (_flair, client, trail) => {
        await client.search(`query ${MARK}`, 5);
        await client.write(`written ${MARK}`, {
          id: `${A}-${TWO}`,
          subject: `subject ${MARK}`,
          tags: [`tag ${MARK}`],
          metadata: JSON.stringify({ note: `meta ${MARK}` }),
        });
        await expect(client.get(`${A}-${THREE}`)).rejects.toThrow();
        const fetchImpl = () => Promise.reject(new Error(`no way to ${MARK}`));
        const cut = clientAt("http://flair.example", { fetchImpl });
        await expect(cut.get(`${A}-${THREE}`)).rejects.toThrow(MARK);
        const text = readFileSync(trail.path, "utf8");
        expect(text).not.toContain(MARK);
        expect(text).toContain('"k":"mem"');
        expect(told()).toEqual([
          mem(2, { op: "search", res: "ok", rows: 2, ms: 0 }),
          row(3, 2, { id: `${A}-${ONE}`, of: A, vis: "unknown" }),
          row(4, 2, { id: "other", of: "another name", vis: "unknown" }),
          mem(5, { op: "write", res: "ok", rows: 1, ms: 0 }),
          row(6, 5, { id: `${A}-${TWO}`, of: A, vis: "unknown" }),
          mem(7, { op: "get", res: "failed", ms: 0 }),
          mem(8, { op: "get", res: "failed", ms: 0 }),
        ]);
      },
    );
  });

  it("a presence beat and an agent read write no memory line", async () => {
    await withFlair(
      () => ({ body: {} }),
      async (flair, client) => {
        await client.presenceBeat({ activity: "coding", currentTask: "work" });
        await client.agentGet(B);
        expect(told()).toEqual([]);
        expect(flair.asked.map((one) => one.path)).toEqual(["/Presence", `/Agent/${B}`]);
      },
    );
  });
});

describe("the same client, and the turn that asked", () => {
  it("returns or throws the same when nothing listens to the channel", async () => {
    await withFlair(
      (asked) => {
        if (asked.path === "/SemanticSearch")
          return {
            body: {
              results: [{ id: `${B}-${TWO}`, agentId: B, visibility: "shared", content: "c" }],
            },
          };
        if (asked.path === `/Soul/${A}%3Anote`) return { body: null };
        if (asked.path === `/Memory/${A}-${ONE}` && asked.method === "GET")
          return { status: 404, body: {} };
        if (asked.path === `/Memory/${A}-${ONE}` && asked.method === "PUT")
          return { text: "not json" };
        if (asked.path === `/Memory/${A}-${THREE}` && asked.method === "GET")
          return { text: "not json" };
        if (asked.path.startsWith("/Memory/?")) return { body: {} };
        if (asked.path === `/Memory/${B}-${ONE}` && asked.method === "GET")
          return { status: 500, text: "secret" };
        return { status: 500, body: {} };
      },
      async (flair, client) => {
        const steps: ClientStep[] = [
          ["search", "q", 5],
          ["soulGet", "note"],
          ["get", `${A}-${ONE}`],
          ["write", "body", { id: `${A}-${ONE}` }],
          ["get", `${A}-${THREE}`],
          ["listOwn", { limit: 1 }],
          ["get", `${B}-${ONE}`],
        ];
        const here = await runSteps(client, steps);
        expect(here).toEqual([
          {
            ok: true,
            value: [{ id: `${B}-${TWO}`, content: "c", agentId: B, visibility: "shared" }],
          },
          { ok: true, value: null },
          { ok: true, value: null },
          { ok: true, value: { id: `${A}-${ONE}`, createdAt: STAMP } },
          { ok: false, name: "Error", message: "flair read returned an invalid body" },
          { ok: false, name: "Error", message: "flair list returned an invalid body" },
          { ok: false, name: "Error", message: `flair GET /Memory/${B}-${ONE} -> 500` },
        ]);
        expect(await withoutTrail(flair.url, steps)).toEqual(here);
      },
    );
  });

  it("a soul key that cannot be sent fails as before, and before the clock is read", async () => {
    opened();
    let read = 0;
    const client = clientAt("http://flair.example", {
      now: () => {
        read += 1;
        return CLOCK;
      },
    });
    await expect(client.soulSet("\ud800", "v")).rejects.toThrow(URIError);
    expect(read).toBe(0);
    expect(told()).toEqual([mem(2, { op: "soul", res: "failed", ms: 0 })]);
  });

  it("names the turn that asked, also when the requests of two turns overlap and end out of order", async () => {
    const firstAsked = Promise.withResolvers<void>();
    const firstGate = Promise.withResolvers<void>();
    await withFlair(
      async (asked) => {
        if (asked.path === "/SemanticSearch") {
          firstAsked.resolve();
          await firstGate.promise;
          return {
            body: {
              results: [
                { id: `${A}-${ONE}`, agentId: A, visibility: "private" },
                { id: `${A}-${TWO}`, agentId: A, visibility: "shared" },
              ],
            },
          };
        }
        return { body: { id: `${A}-${THREE}`, agentId: A, visibility: "private" } };
      },
      async (_flair, client, trail) => {
        try {
          const first = trail.record("turn", { org: "discord" });
          const pendingFirst = trail.runInTurn({ n: first }, () => client.search("q", 5));
          await firstAsked.promise;
          const second = trail.record("turn", { org: "discord-dm" });
          await trail.runInTurn({ n: second }, () => client.get(`${A}-${THREE}`));
          firstGate.resolve();
          await pendingFirst;
          expect(told()).toEqual([
            mem(4, { turn: 3, op: "get", res: "ok", rows: 1, ms: 0 }),
            row(5, 4, { turn: 3, id: `${A}-${THREE}`, of: A, vis: "private" }),
            mem(6, { turn: 2, op: "search", res: "ok", rows: 2, ms: 0 }),
            row(7, 6, { turn: 2, id: `${A}-${ONE}`, of: A, vis: "private" }),
            row(8, 6, { turn: 2, id: `${A}-${TWO}`, of: A, vis: "shared" }),
          ]);
        } finally {
          firstGate.resolve();
        }
      },
    );
  });
});

describe("a use that ends after its turn", () => {
  it("belongs to the turn in which it began, and to none when none was open then", async () => {
    const gate = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    let calls = 0;
    await withFlair(
      async () => {
        calls += 1;
        if (calls === 3) asked.resolve();
        await gate.promise;
        return {
          body: [
            { id: `${B}-${ONE}`, agentId: B, visibility: "shared" },
            { id: `${B}-${TWO}`, agentId: B, visibility: "private" },
          ],
        };
      },
      async (_flair, client, trail) => {
        const list = () => client.listBySource(B, { limit: 5 });
        const first = { n: trail.record("turn", { org: "discord" }) };
        const before = trail.runInTurn(first, list);
        const lone = list();
        trail.endTurn(first, { org: "discord", res: "ok", ms: 1 });
        trail.sessionTurn = { n: trail.record("turn", { org: "run" }) };
        const within = list();
        try {
          await asked.promise;
        } finally {
          gate.resolve();
        }
        await Promise.all([before, lone, within]);
        const turns = (kind: string) => told().filter((line) => line.k === kind);
        const has = (turn: unknown) => [turn, turn, turn];
        for (const turn of [2, undefined, 4]) {
          const one = turns("mem").find((line) => line.turn === turn);
          const found = turns("mem.row").find((line) => line.step === one?.n);
          const kept = turns("mem.held").filter((line) => line.turn === turn);
          expect(kept).toHaveLength(1);
          expect([one?.turn, found?.turn, kept[0]?.turn]).toEqual(has(turn));
        }
        expect(turns("mem")).toHaveLength(3);
        expect(formatReport(auditTrail(A, home)).join("\n")).toContain(
          "turn discord: ok — memory: list 1, 1 read (agent-b 1), 1 held back",
        );
      },
    );
  });
});

describe("a tool's filter that runs after the turn", () => {
  it("counts what it keeps back for the turn that asked, not for the one that is open then", async () => {
    const gate = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    await withFlair(
      async () => {
        asked.resolve();
        await gate.promise;
        return { body: { id: `${A}-${ONE}`, agentId: A, visibility: "private" } };
      },
      async (flair, _client, trail) => {
        const tools = wired(flair.url, () => ({ kind: "discord", channelId: "111" }));
        const first = { n: trail.record("turn", { org: "discord-dm" }) };
        const answer = trail.runInTurn(first, async () =>
          JSON.stringify(await tools.get("flair_get")?.execute("call", { id: `${A}-${ONE}` })),
        );
        try {
          await asked.promise;
          trail.endTurn(first, { org: "discord-dm", res: "ok", ms: 1 });
          trail.sessionTurn = { n: trail.record("turn", { org: "run" }) };
        } finally {
          gate.resolve();
        }
        expect(await answer).toContain("(not found)");
        expect(told()).toEqual([
          mem(5, { turn: 2, op: "get", res: "ok", rows: 1, ms: 0 }),
          row(6, 5, { turn: 2, id: `${A}-${ONE}`, of: A, vis: "private" }),
          held(7, { turn: 2, rows: 1 }),
        ]);
      },
    );
  });
});

describe("the report's memory clause", () => {
  it("keeps agents whose names are its own words apart, and counts reads without their lines", async () => {
    const owners = [A, "own", "other", "Agent_B", undefined];
    const results = owners.map((agentId) => ({ id: `${A}-${ONE}`, agentId }));
    await withFlair(
      () => ({ body: { results } }),
      async (_flair, client, trail) => {
        const clause = () => formatReport(auditTrail(A, home)).filter((x) => x.includes("memory:"));
        const cut = () => {
          const lines = readFileSync(trail.path, "utf8").trimEnd().split("\n");
          writeFileSync(trail.path, `${lines.slice(0, -1).join("\n")}\n`);
        };
        const turn = trail.record("turn", { org: "run" });
        await trail.runInTurn({ n: turn }, () => client.search("q", 5));
        const whose = "its own 1, own 1, other 1, another name 1, no owner 1";
        expect(clause().map((line) => line.slice(line.indexOf("memory:")))).toEqual([
          `memory: search 1, 5 read (${whose})`,
        ]);
        cut();
        const short = "its own 1, own 1, other 1, another name 1, without a line 1";
        expect(clause()[0]).toEndWith(`memory: search 1, 5 read (${short})`);
      },
    );
  });

  it("says its own for the rows of an agent that is named other", async () => {
    const trail = opened("other");
    const owners = ["other", A, "Agent_B"];
    const results = owners.map((agentId) => ({ id: `${A}-${ONE}`, agentId }));
    const fetchImpl = async () => Response.json({ results });
    const client = clientAt("http://flair.example", { fetchImpl, agentId: "other" });
    await client.search("q", 5);
    trail.stop(0);
    expect(formatReport(auditTrail("other", home)).join("\n")).toContain(
      "memory: search 1, 3 read (its own 1, agent-a 1, another name 1)",
    );
  });

  it("counts a read outside a turn whose rows have no lines", async () => {
    await withFlair(
      () => ({ body: { results: [{ id: `${A}-${ONE}`, agentId: A }] } }),
      async (_flair, client, trail) => {
        await client.search("q", 5);
        const lines = readFileSync(trail.path, "utf8").trimEnd().split("\n");
        writeFileSync(trail.path, `${lines.slice(0, -1).join("\n")}\n`);
        expect(formatReport(auditTrail(A, home))[1]).toEndWith(
          "memory: search 1, 1 read (without a line 1)",
        );
      },
    );
  });

  it("names a turn's memory, none for a quiet turn, and lone mem and mem.held", async () => {
    const parent = process.env.BOB_TRAIL_PARENT;
    const clock = new Date(CLOCK).toLocaleString("sv-SE");
    const startParent =
      parent === undefined ? "" : `, parent ${/^[0-9a-f]{16}$/.test(parent) ? parent : "unknown"}`;
    await withFlair(
      (asked) => {
        if (asked.path === "/SemanticSearch") {
          if (asked.body.includes('"q":"one"')) {
            return {
              body: {
                results: [
                  { id: `${A}-${ONE}`, agentId: A, source: source("dm", "unknown") },
                  { id: `${A}-${TWO}`, agentId: A, source: source("channel", "unknown") },
                  { id: `${B}-${ONE}`, agentId: B, visibility: "shared" },
                ],
              },
            };
          }
          return {
            body: {
              results: [
                { id: `${A}-${THREE}`, agentId: A, visibility: "private" },
                { id: `${B}-${TWO}`, visibility: "shared" },
              ],
            },
          };
        }
        if (asked.path === `/Memory/${A}-${ONE}` && asked.method === "PUT") return { body: {} };
        if (asked.path === `/Memory/${A}-${TWO}` && asked.method === "GET")
          return { status: 403, body: {} };
        if (asked.path === `/Memory/${A}-${THREE}` && asked.method === "GET")
          return {
            body: {
              id: `${A}-${THREE}`,
              agentId: A,
              content: "get-content-word",
              createdAt: STAMP,
              visibility: "private",
            },
          };
        if (asked.path.startsWith("/Memory/?")) {
          return {
            body: [
              { id: `${B}-${ONE}`, agentId: B, visibility: "shared" },
              { id: `${B}-${TWO}`, agentId: B, visibility: "private" },
            ],
          };
        }
        return { status: 500, body: {} };
      },
      async (flair, client, trail) => {
        const tools = wired(flair.url, () => ({ kind: "discord", channelId: "111" }));
        const first = trail.record("turn", { org: "discord-dm" });
        await trail.runInTurn({ n: first }, async () => {
          await tools.get("flair_search")?.execute("c1", { query: "one", limit: 5 });
          await tools.get("flair_search")?.execute("c2", { query: "two", limit: 5 });
          await client.write("body", { id: `${A}-${ONE}` });
          await client.get(`${A}-${THREE}`);
          await expect(client.get(`${A}-${TWO}`)).rejects.toThrow();
          trail.record("turn.end", { org: "discord-dm", res: "ok", ms: 3 });
        });
        const quiet = trail.record("turn", { org: "run" });
        trail.record("turn.end", { org: "run", res: "ok", ms: 1 }, { turn: quiet });
        await client.listBySource(B, { limit: 2 });
        trail.stop(0);
        expect(readFileSync(trail.path, "utf8")).not.toContain("get-content-word");

        const ver = readBuildInfo().version;
        const startVer = /^[0-9]{1,9}(?:\.[0-9]{1,9}){0,3}$/.test(ver) ? ver : "other";
        expect(formatReport(auditTrail(A, home))).toEqual([
          `${clock} start, version ${startVer}, process ${process.pid}${startParent}`,
          `${clock} turn discord-dm: ok — memory: search 2, write 1, get 1, get refused 1, ` +
            "6 read (its own 4, agent-b 1, no owner 1), 2 held back",
          `${clock} turn run: ok`,
          `${clock} memory: list 1, 1 read (agent-b 1)`,
          `${clock} memory: 1 held back`,
          `${clock} stop, exit code 0`,
          "No faults found in the files.",
          "What a program does that a tool starts is not recorded.",
          "The agent's own account writes these files.",
        ]);
      },
    );
  });
});

describe("bob launch", () => {
  it("opens its trail before it asks Flair for the start context", async () => {
    const parent = process.env.BOB_TRAIL_PARENT;
    const keyFile = join(home, `${A}.key`);
    const pem = generateKeyPairSync("ed25519").privateKey.export({
      type: "pkcs8",
      format: "pem",
    }) as string;
    writeFileSync(keyFile, pem);

    const agentsRoot = join(home, "agents");
    const agentDir = join(agentsRoot, A);
    mkdirSync(join(agentDir, "work"), { recursive: true });
    mkdirSync(join(agentDir, ".pi-agent"), { recursive: true });
    writeFileSync(join(agentDir, "soul.md"), "You are Agent A.");

    let seenAtAsk: unknown[] = [];
    const flair = await flare((asked) => {
      if (asked.path === "/BootstrapMemories") {
        seenAtAsk = auditTrail(A).files.flatMap((file) => file.lines.map((line) => line.k));
        return { body: { context: "ctx" } };
      }
      return { status: 404, body: {} };
    });
    let openedTrail: TrailRecorder | undefined;
    try {
      writeFileSync(
        join(agentDir, "bob.yaml"),
        [
          "agent:",
          `  id: ${A}`,
          "  name: Agent A",
          "  role: reviewer",
          "",
          "provider:",
          "  name: anthropic",
          "  model: claude-sonnet-4-6",
          "  context_window: 200000",
          "",
          "tools:",
          "  allow:",
          "    - read",
          "",
          "capabilities:",
          "  - flair",
          "",
          "flair:",
          `  url: ${flair.url}`,
          `  agentId: ${A}`,
          `  keyFile: ${keyFile}`,
          "",
        ].join("\n"),
      );
      const code = await runLaunch({
        name: A,
        agentsRoot,
        interactive: async ({ config }) => {
          openedTrail = config.trail;
          return 0;
        },
      });
      expect(code).toBe(0);
      expect(seenAtAsk).toEqual(["start"]);
      const read = auditTrail(A);
      expect(read.findings).toEqual([]);
      expect(read.files).toHaveLength(1);
      const boot = read.files[0]?.lines[0]?.boot;
      expect(typeof boot).toBe("string");
      expect(read.files[0].lines).toEqual([
        {
          v: 1,
          agent: A,
          boot,
          n: 1,
          t: expect.any(String),
          mt: expect.any(Number),
          k: "start",
          ver: expect.any(String),
          pid: process.pid,
          ...(parent !== undefined
            ? { parent: /^[0-9a-f]{16}$/.test(parent) ? parent : "unknown" }
            : {}),
          h: expect.any(String),
        },
        {
          v: 1,
          agent: A,
          boot,
          n: 2,
          t: expect.any(String),
          mt: expect.any(Number),
          k: "mem",
          op: "start",
          res: "ok",
          ms: expect.any(Number),
          h: expect.any(String),
        },
      ]);
    } finally {
      openedTrail?.stop(0);
      await flair.close();
    }
  });
});
