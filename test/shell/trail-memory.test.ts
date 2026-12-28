// bob#625 step E: what an agent read from Flair, what it wrote there, whose it was, and
// what bob held back from a turn. Real client, a local HTTP server as Flair, and the
// recorder with a home of its own.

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
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-trail-memory-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function opened(): TrailRecorder {
  return openTrail({
    agent: A,
    home,
    boot: BOOT,
    now: () => new Date(CLOCK),
    mono: () => 0,
  });
}

function clientAt(url: string): FlairHttpClient {
  return new FlairHttpClient({
    url,
    agentId: A,
    keyFile: "/unused",
    readFile: () => Buffer.alloc(32, 7),
    now: () => CLOCK,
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
  done?: () => void;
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
        try {
          if (reply.hang) {
            req.socket.destroy();
            return;
          }
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
            res.end(reply.text ?? JSON.stringify(reply.body === undefined ? {} : reply.body));
          }
        } finally {
          reply.done?.();
        }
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

describe("the memory steps", () => {
  it("each op is written once, with the rows its request brought back", async () => {
    await withFlair(
      (asked) => {
        if (asked.path === "/SemanticSearch")
          return { body: { results: [{ id: `${B}-${TWO}`, agentId: B, visibility: "shared" }] } };
        if (asked.path === "/BootstrapMemories") return { body: { context: "ctx" } };
        if (asked.path === `/Memory/${A}-${ONE}` && asked.method === "GET")
          return { body: { id: `${A}-${ONE}`, agentId: A, visibility: "private" } };
        if (asked.path.startsWith("/Memory/?"))
          return { body: [{ id: `${A}-${THREE}`, agentId: A, visibility: "shared" }] };
        if (asked.path === `/Memory/${A}-${ONE}` && asked.method === "PUT") return { body: {} };
        if (asked.path === `/Memory/${A}-${TWO}` && asked.method === "DELETE")
          return { body: true };
        if (asked.path === `/Soul/${A}%3Anote` && asked.method === "PUT") return { body: {} };
        if (asked.path === `/Soul/${A}%3Anote` && asked.method === "GET")
          return {
            body: { id: `${A}:note`, agentId: A, key: "note", value: "v", durability: "permanent" },
          };
        if (asked.path === `/Agent/${B}`) return { body: { id: B } };
        if (asked.path === "/Presence") return { body: {} };
        return { status: 500, body: {} };
      },
      async (_flair, client) => {
        await client.search("q", 5);
        await client.get(`${A}-${ONE}`);
        await client.listOwn({ limit: 1 });
        await client.listOwnBySubject("subject-word", { limit: 1 });
        await client.write("body", { id: `${A}-${ONE}` });
        await client.deleteMemory(`${A}-${TWO}`);
        await client.bootstrap({ maxTokens: 10 });
        await client.soulSet("note", "v");
        await client.soulGet("note");
        await client.agentGet(B);
        await client.presenceBeat({ activity: "coding", currentTask: "work" });
        expect(told()).toEqual([
          mem(2, { op: "search", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(3, 2, { id: `${B}-${TWO}`, of: B, vis: "shared" }),
          mem(4, { op: "get", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(5, 4, { id: `${A}-${ONE}`, of: A, vis: "private" }),
          mem(6, { op: "list", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(7, 6, { id: `${A}-${THREE}`, of: A, vis: "shared" }),
          mem(8, { op: "list", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(9, 8, { id: `${A}-${THREE}`, of: A, vis: "shared" }),
          mem(10, { op: "write", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(11, 10, { id: `${A}-${ONE}`, of: A, vis: "unknown" }),
          mem(12, { op: "delete", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(13, 12, { id: `${A}-${TWO}`, vis: "unknown" }),
          mem(14, { op: "start", res: "ok", ms: expect.any(Number) }),
          mem(15, { op: "soul", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(16, 15, { id: "other", of: A, vis: "unknown" }),
          mem(17, { op: "soul", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(18, 17, { id: "other", of: A, vis: "unknown" }),
        ]);
        const [file] = auditTrail(A, home).files;
        expect(readFileSync(file.path, "utf8")).not.toContain("subject-word");
      },
    );
  });

  it("write and soulSet write ok and the row for 200 empty, null, and text bodies", async () => {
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
          mem(2, { op: "write", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(3, 2, { id: `${A}-${ONE}`, of: A, vis: "private" }),
          mem(4, { op: "soul", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(5, 4, { id: "other", of: A, vis: "unknown" }),
          mem(6, { op: "write", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(7, 6, { id: `${A}-${ONE}`, of: A, vis: "private" }),
          mem(8, { op: "soul", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(9, 8, { id: "other", of: A, vis: "unknown" }),
          mem(10, { op: "write", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(11, 10, { id: `${A}-${ONE}`, of: A, vis: "private" }),
          mem(12, { op: "soul", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(13, 12, { id: "other", of: A, vis: "unknown" }),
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
          mem(2, { op: "get", res: "not-found", rows: 0, ms: expect.any(Number) }),
          mem(3, { op: "delete", res: "not-found", rows: 0, ms: expect.any(Number) }),
          mem(4, { op: "soul", res: "not-found", rows: 0, ms: expect.any(Number) }),
          mem(5, { op: "soul", res: "not-found", rows: 0, ms: expect.any(Number) }),
          mem(6, { op: "soul", res: "not-found", rows: 0, ms: expect.any(Number) }),
          mem(7, { op: "soul", res: "not-found", rows: 0, ms: expect.any(Number) }),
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
          mem(2, { op: "get", res: "refused", ms: expect.any(Number) }),
          mem(3, { op: "get", res: "refused", ms: expect.any(Number) }),
          mem(4, { op: "get", res: "failed", ms: expect.any(Number) }),
          mem(5, { op: "get", res: "failed", ms: expect.any(Number) }),
          mem(6, { op: "start", res: "refused", ms: expect.any(Number) }),
          mem(7, { op: "start", res: "refused", ms: expect.any(Number) }),
          mem(8, { op: "start", res: "failed", ms: expect.any(Number) }),
          mem(9, { op: "start", res: "failed", ms: expect.any(Number) }),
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
          mem(2, { op: "get", res: "failed", ms: expect.any(Number) }),
          mem(3, { op: "list", res: "failed", ms: expect.any(Number) }),
          mem(4, { op: "list", res: "failed", ms: expect.any(Number) }),
          mem(5, { op: "delete", res: "failed", ms: expect.any(Number) }),
          mem(6, { op: "start", res: "failed", ms: expect.any(Number) }),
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
          mem(2, { op: "get", res: "failed", ms: expect.any(Number) }),
          mem(3, { op: "start", res: "failed", ms: expect.any(Number) }),
        ]);
        expect(await withoutTrail(flair.url, steps)).toEqual(here);
      },
    );
  });

  it("a write has no line while Flair has it, and ends as failed when Flair kept it and answered 500", async () => {
    const kept: unknown[] = [];
    await withFlair(
      async (asked) => {
        kept.push([asked.path.startsWith("/Memory/"), told()]);
        return { status: 500, body: {} };
      },
      async (_flair, client) => {
        expect((await outcomeOf(() => client.write("a memory", {}))).ok).toBe(false);
        expect(kept).toEqual([[true, []]]);
        expect(told()).toEqual([mem(2, { op: "write", res: "failed", ms: expect.any(Number) })]);
      },
    );
  });

  it("a timeout writes one failed line on rejection, stays one after late reply", async () => {
    const getGate = Promise.withResolvers<void>();
    const getSent = Promise.withResolvers<void>();
    const bootGate = Promise.withResolvers<void>();
    const bootSent = Promise.withResolvers<void>();
    const wake: Array<() => void> = [];
    let getCalls = 0;
    let bootCalls = 0;
    const delay = () =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        wake.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    await withFlair(
      async (asked) => {
        if (asked.path === `/Memory/${A}-${ONE}`) {
          getCalls += 1;
          if (getCalls === 1) {
            await getGate.promise;
            return { body: { id: `${A}-${ONE}`, agentId: A }, done: () => getSent.resolve() };
          }
          await delay();
          return { body: { id: `${A}-${ONE}`, agentId: A } };
        }
        bootCalls += 1;
        if (bootCalls === 1) {
          await bootGate.promise;
          return { body: { context: "late" }, done: () => bootSent.resolve() };
        }
        await delay();
        return { body: { context: "late" } };
      },
      async (flair, client) => {
        try {
          const getHere = await outcomeOf(() => client.get(`${A}-${ONE}`, { timeoutMs: 20 }));
          expect(getHere).toEqual({
            ok: false,
            name: "Error",
            message: "flair request timed out",
          });
          expect(told()).toEqual([mem(2, { op: "get", res: "failed", ms: expect.any(Number) })]);
          getGate.resolve();
          await getSent.promise;
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(told()).toEqual([mem(2, { op: "get", res: "failed", ms: expect.any(Number) })]);

          const bootHere = await outcomeOf(() => client.bootstrap({ timeoutMs: 20 }));
          expect(bootHere).toEqual({
            ok: false,
            name: "FlairBootstrapError",
            message: "flair bootstrap: the request timed out",
            failure: "timeout",
          });
          expect(told()).toEqual([
            mem(2, { op: "get", res: "failed", ms: expect.any(Number) }),
            mem(3, { op: "start", res: "failed", ms: expect.any(Number) }),
          ]);
          bootGate.resolve();
          await bootSent.promise;
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(told()).toEqual([
            mem(2, { op: "get", res: "failed", ms: expect.any(Number) }),
            mem(3, { op: "start", res: "failed", ms: expect.any(Number) }),
          ]);

          const there = await withoutTrail(flair.url, [
            ["get", `${A}-${ONE}`, { timeoutMs: 20 }],
            ["bootstrap", { timeoutMs: 20 }],
          ]);
          expect(there).toEqual([getHere, bootHere]);
        } finally {
          getGate.resolve();
          bootGate.resolve();
          for (const done of wake) done();
        }
      },
    );
  });

  it("a row that names no id has the id other", async () => {
    await withFlair(
      () => ({ body: { agentId: A, visibility: "private" } }),
      async (_flair, client) => {
        await client.get(`${A}-${ONE}`);
        expect(told()).toEqual([
          mem(2, { op: "get", res: "ok", rows: 1, ms: expect.any(Number) }),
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
        await client.search("q", 5);
        expect(told()).toEqual([
          mem(2, { op: "search", res: "ok", rows: 8, ms: expect.any(Number) }),
          row(3, 2, { id: `${B}-${TWO}`, of: B, vis: "private" }),
          row(4, 2, { id: `${A}-${ONE}`, of: A, vis: "shared" }),
          row(5, 2, { id: `${A}-${THREE}`, vis: "unknown" }),
          row(6, 2, { id: `${A}-${ONE}`, vis: "unknown" }),
          row(7, 2, { id: `${A}-${ONE}`, of: "other", vis: "shared" }),
          row(8, 2, { id: `${A}-${ONE}`, of: "other", vis: "shared" }),
          row(9, 2, { id: `${A}-${ONE}`, of: "other", vis: "shared" }),
          row(10, 2, { id: `${A}-${ONE}`, of: "a".repeat(64), vis: "shared" }),
        ]);
      },
    );
  });

  it("an id of bob's own form stays, any other text becomes other", async () => {
    await withFlair(
      () => ({
        body: {
          results: [
            { id: `${A}-${ONE}`, agentId: A, visibility: "private" },
            { id: `${B}-my-own-words`, agentId: B, visibility: "private" },
            { id: `${"a".repeat(65)}-${ONE}`, agentId: B, visibility: "shared" },
            { id: "not-a-uuid", agentId: B, visibility: "shared" },
            { id: `${"a".repeat(64)}-${ONE}`, agentId: B, visibility: "shared" },
          ],
        },
      }),
      async (_flair, client) => {
        await client.search("q", 5);
        expect(told()).toEqual([
          mem(2, { op: "search", res: "ok", rows: 5, ms: expect.any(Number) }),
          row(3, 2, { id: `${A}-${ONE}`, of: A, vis: "private" }),
          row(4, 2, { id: "other", of: B, vis: "private" }),
          row(5, 2, { id: "other", of: B, vis: "shared" }),
          row(6, 2, { id: "other", of: B, vis: "shared" }),
          row(7, 2, { id: `${"a".repeat(64)}-${ONE}`, of: B, vis: "shared" }),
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
            { id: `${B}-${ONE}`, agentId: B, visibility: "private" },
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
          mem(3, { turn: 2, op: "search", res: "ok", rows: 4, ms: expect.any(Number) }),
          row(4, 3, { turn: 2, id: `${A}-${ONE}`, of: A, vis: "unknown" }),
          row(5, 3, { turn: 2, id: `${A}-${TWO}`, of: A, vis: "private" }),
          row(6, 3, { turn: 2, id: `${A}-${THREE}`, of: A, vis: "unknown" }),
          row(7, 3, { turn: 2, id: `${B}-${ONE}`, of: B, vis: "private" }),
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
          mem(3, { turn: 2, op: "list", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(4, 3, { turn: 2, id: `${B}-${ONE}`, of: B, vis: "shared" }),
          held(5, { turn: 2, rows: 2 }),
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
          mem(3, { turn: 2, op: "search", res: "ok", rows: 2, ms: expect.any(Number) }),
          row(4, 3, { turn: 2, id: `${A}-${ONE}`, of: A, vis: "unknown" }),
          row(5, 3, { turn: 2, id: `${A}-${TWO}`, of: A, vis: "unknown" }),
        ]);
      },
    );
  });
});

describe("what the file never holds", () => {
  const MARK = "MARKER-WORD-IN-TRAIL";

  it("no word of query, memory, subject, tag, metadata, owner, vis or error", async () => {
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
        if (asked.path === `/Memory/${A}-${TWO}`) return { body: {} };
        return { status: 500, text: `upstream said ${MARK}` };
      },
      async (_flair, client, trail) => {
        await client.search(`query ${MARK}`, 5);
        await client.write(`written ${MARK}`, {
          id: `${A}-${TWO}`,
          subject: `subject ${MARK}`,
          tags: [`tag ${MARK}`],
          metadata: { note: `meta ${MARK}` },
        });
        await expect(client.get(`${A}-${THREE}`)).rejects.toThrow();
        const text = readFileSync(trail.path, "utf8");
        expect(text).not.toContain(MARK);
        expect(text).toContain('"k":"mem"');
        expect(told()).toEqual([
          mem(2, { op: "search", res: "ok", rows: 2, ms: expect.any(Number) }),
          row(3, 2, { id: `${A}-${ONE}`, of: A, vis: "unknown" }),
          row(4, 2, { id: "other", of: "other", vis: "unknown" }),
          mem(5, { op: "write", res: "ok", rows: 1, ms: expect.any(Number) }),
          row(6, 5, { id: `${A}-${TWO}`, of: A, vis: "unknown" }),
          mem(7, { op: "get", res: "failed", ms: expect.any(Number) }),
        ]);
      },
    );
  });

  it("a presence beat and an agent read write no line", async () => {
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

  it("names the turn that asked, also when two turns overlap and finish out of order", async () => {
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
            mem(4, { turn: 3, op: "get", res: "ok", rows: 1, ms: expect.any(Number) }),
            row(5, 4, { turn: 3, id: `${A}-${THREE}`, of: A, vis: "private" }),
            mem(6, { turn: 2, op: "search", res: "ok", rows: 2, ms: expect.any(Number) }),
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

describe("the report's memory clause", () => {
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
          await expect(client.get(`${A}-${TWO}`)).rejects.toThrow();
          trail.record("turn.end", { org: "discord-dm", res: "ok", ms: 3 });
        });
        const quiet = trail.record("turn", { org: "run" });
        trail.record("turn.end", { org: "run", res: "ok", ms: 1 }, { turn: quiet });
        await client.listBySource(B, { limit: 2 });
        trail.stop(0);

        const ver = readBuildInfo().version;
        const startVer = /^[0-9]{1,9}(?:\.[0-9]{1,9}){0,3}$/.test(ver) ? ver : "other";
        expect(formatReport(auditTrail(A, home))).toEqual([
          `${clock} start, version ${startVer}, process ${process.pid}${startParent}`,
          `${clock} turn discord-dm: ok — memory: search 2, write 1, get refused 1, ` +
            "5 read (own 3, agent-b 1, no owner 1), 2 held back",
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
