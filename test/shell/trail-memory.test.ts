// bob#625 step E: what an agent read from Flair, what it wrote there, whose it was, and
// what bob held back from a turn. Real client, a local HTTP server as Flair, and the
// recorder with a home of its own.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wireFlairCapability } from "../../src/capabilities/flair/capability.js";
import { FlairHttpClient } from "../../src/capabilities/flair/client.js";
import { auditTrail, formatReport } from "../../src/shell/trail/audit.js";
import { openTrail, type TrailRecorder } from "../../src/shell/trail/record.js";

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
}
interface FakeFlair {
  url: string;
  asked: Asked[];
  close: () => Promise<void>;
}

async function flare(answer: (asked: Asked) => Reply): Promise<FakeFlair> {
  const asked: Asked[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      const got = { method: req.method ?? "", path: req.url ?? "", body };
      asked.push(got);
      const reply = answer(got);
      if (reply.hang) {
        req.socket.destroy();
        return;
      }
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(reply.text ?? JSON.stringify(reply.body ?? {}));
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

function told(): Line[] {
  return auditTrail(A, home)
    .files.flatMap((file) => file.lines)
    .filter((line) => line.k === "mem" || line.k === "mem.row" || line.k === "mem.held");
}

describe("the memory steps", () => {
  it("each op is written once, with the rows its request brought back", async () => {
    const flair = await flare((asked) => {
      if (asked.path === "/SemanticSearch")
        return { body: { results: [{ id: `${B}-${TWO}`, agentId: B, visibility: "shared" }] } };
      if (asked.path === "/BootstrapMemories") return { body: { context: "ctx" } };
      if (asked.path === `/Memory/${A}-${ONE}` && asked.method === "GET")
        return { body: { id: `${A}-${ONE}`, agentId: A, visibility: "private" } };
      if (asked.path.startsWith("/Memory/?"))
        return { body: [{ id: `${A}-${THREE}`, agentId: A, visibility: "shared" }] };
      if (asked.path === `/Memory/${A}-${ONE}` && asked.method === "PUT") return { body: {} };
      if (asked.path === `/Memory/${A}-${TWO}` && asked.method === "DELETE") return { body: true };
      if (asked.path === `/Soul/${A}%3Anote` && asked.method === "PUT") return { body: {} };
      if (asked.path === `/Soul/${A}%3Anote` && asked.method === "GET")
        return {
          body: { id: `${A}:note`, agentId: A, key: "note", value: "v", durability: "permanent" },
        };
      if (asked.path === `/Agent/${B}`) return { body: { id: B } };
      return { status: 500, body: {} };
    });
    const trail = opened();
    try {
      const client = clientAt(flair.url);
      await client.search("q", 5);
      await client.get(`${A}-${ONE}`);
      await client.listOwn({ limit: 1 });
      await client.write("body", { id: `${A}-${ONE}` });
      await client.deleteMemory(`${A}-${TWO}`);
      await client.bootstrap({ maxTokens: 10 });
      await client.soulSet("note", "v");
      await client.soulGet("note");
      await client.agentGet(B);
      expect(told()).toEqual([
        mem(2, { op: "search", res: "ok", st: 200, rows: 1, ms: expect.any(Number) }),
        row(3, 2, { id: `${B}-${TWO}`, of: B, vis: "shared" }),
        mem(4, { op: "get", res: "ok", st: 200, rows: 1, ms: expect.any(Number) }),
        row(5, 4, { id: `${A}-${ONE}`, of: A, vis: "private" }),
        mem(6, { op: "list", res: "ok", st: 200, rows: 1, ms: expect.any(Number) }),
        row(7, 6, { id: `${A}-${THREE}`, of: A, vis: "shared" }),
        mem(8, { op: "write", res: "ok", st: 200, rows: 1, ms: expect.any(Number) }),
        row(9, 8, { id: `${A}-${ONE}`, of: A, vis: "unknown" }),
        mem(10, { op: "delete", res: "ok", st: 200, rows: 1, ms: expect.any(Number) }),
        row(11, 10, { id: `${A}-${TWO}`, vis: "unknown" }),
        mem(12, { op: "start", res: "ok", st: 200, ms: expect.any(Number) }),
        mem(13, { op: "soul", res: "ok", st: 200, rows: 1, ms: expect.any(Number) }),
        row(14, 13, { id: "other", of: A, vis: "unknown" }),
        mem(15, { op: "soul", res: "ok", st: 200, rows: 1, ms: expect.any(Number) }),
        row(16, 15, { id: "other", of: A, vis: "unknown" }),
        mem(17, { op: "other", res: "ok", st: 200, rows: 0, ms: expect.any(Number) }),
      ]);
    } finally {
      trail.stop(0);
      await flair.close();
    }
  });
});

it("an answer that is not ok names the outcome, the status when there is one", async () => {
  const flair = await flare((asked) => {
    if (asked.path === `/Memory/${A}-${ONE}`) return { status: 404, body: {} };
    if (asked.path === `/Memory/${A}-${TWO}`) return { status: 401, body: {} };
    if (asked.path === `/Memory/${A}-${THREE}`) return { status: 403, body: {} };
    if (asked.path === `/Memory/${B}-${ONE}`) return { status: 500, body: {} };
    return { hang: true };
  });
  const trail = opened();
  try {
    const client = clientAt(flair.url);
    expect(await client.get(`${A}-${ONE}`)).toBeNull();
    for (const id of [`${A}-${TWO}`, `${A}-${THREE}`, `${B}-${ONE}`]) {
      await expect(client.get(id)).rejects.toThrow();
    }
    await expect(client.get(`${B}-${TWO}`)).rejects.toThrow();
    expect(told()).toEqual([
      mem(2, { op: "get", res: "not-found", st: 404, rows: 0, ms: expect.any(Number) }),
      mem(3, { op: "get", res: "refused", st: 401, rows: 0, ms: expect.any(Number) }),
      mem(4, { op: "get", res: "refused", st: 403, rows: 0, ms: expect.any(Number) }),
      mem(5, { op: "get", res: "failed", st: 500, rows: 0, ms: expect.any(Number) }),
      mem(6, { op: "get", res: "failed", rows: 0, ms: expect.any(Number) }),
    ]);
  } finally {
    trail.stop(0);
    await flair.close();
  }
});

it("a row names its owner and its visibility, and leaves out what it does not say", async () => {
  const flair = await flare(() => ({
    body: {
      results: [
        { id: `${B}-${TWO}`, agentId: B, visibility: "private" },
        { id: `${A}-${ONE}`, agentId: A, visibility: "shared" },
        { id: `${A}-${THREE}` },
      ],
    },
  }));
  const trail = opened();
  try {
    await clientAt(flair.url).search("q", 5);
    expect(told()).toEqual([
      mem(2, { op: "search", res: "ok", st: 200, rows: 3, ms: expect.any(Number) }),
      row(3, 2, { id: `${B}-${TWO}`, of: B, vis: "private" }),
      row(4, 2, { id: `${A}-${ONE}`, of: A, vis: "shared" }),
      row(5, 2, { id: `${A}-${THREE}`, vis: "unknown" }),
    ]);
  } finally {
    trail.stop(0);
    await flair.close();
  }
});

it("an id of bob's own form stays, any other text becomes other", async () => {
  const flair = await flare(() => ({
    body: {
      results: [
        { id: `${A}-${ONE}`, agentId: A, visibility: "private" },
        { id: `${B}-my-own-words`, agentId: B, visibility: "private" },
      ],
    },
  }));
  const trail = opened();
  try {
    await clientAt(flair.url).search("q", 5);
    expect(told()).toEqual([
      mem(2, { op: "search", res: "ok", st: 200, rows: 2, ms: expect.any(Number) }),
      row(3, 2, { id: `${A}-${ONE}`, of: A, vis: "private" }),
      row(4, 2, { id: "other", of: B, vis: "private" }),
    ]);
  } finally {
    trail.stop(0);
    await flair.close();
  }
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
    const flair = await flare(() => ({
      body: {
        results: [
          { id: `${A}-${ONE}`, agentId: A, source: source("dm", "unknown") },
          { id: `${A}-${TWO}`, agentId: A, visibility: "private" },
          { id: `${A}-${THREE}`, agentId: A, source: source("channel", "unknown") },
          { id: `${B}-${ONE}`, agentId: B, visibility: "private" },
        ],
      },
    }));
    const trail = opened();
    try {
      const tools = wired(flair.url, () => ({ kind: "discord", channelId: "111" }));
      const turn = trail.record("turn", { org: "discord-dm" });
      await trail.runInTurn({ n: turn }, async () => {
        await tools.get("flair_search")?.execute("call", { query: "q", limit: 5 });
      });
      expect(told()).toEqual([
        mem(3, { turn: 2, op: "search", res: "ok", st: 200, rows: 4, ms: expect.any(Number) }),
        row(4, 3, { turn: 2, id: `${A}-${ONE}`, of: A, vis: "unknown" }),
        row(5, 3, { turn: 2, id: `${A}-${TWO}`, of: A, vis: "private" }),
        row(6, 3, { turn: 2, id: `${A}-${THREE}`, of: A, vis: "unknown" }),
        row(7, 3, { turn: 2, id: `${B}-${ONE}`, of: B, vis: "private" }),
        mem(8, { turn: 2, k: "mem.held", rows: 2, h: expect.any(String) }),
      ]);
    } finally {
      trail.stop(0);
      await flair.close();
    }
  });

  it("a turn that may see every row writes no held-back line", async () => {
    const flair = await flare(() => ({
      body: {
        results: [
          { id: `${A}-${ONE}`, agentId: A, source: source("channel", "unknown") },
          { id: `${A}-${TWO}`, agentId: A, source: source("run", "self") },
        ],
      },
    }));
    const trail = opened();
    try {
      const tools = wired(flair.url, () => ({ kind: "discord", channelId: "111", guildId: "222" }));
      const turn = trail.record("turn", { org: "discord" });
      await trail.runInTurn({ n: turn }, async () => {
        await tools.get("flair_search")?.execute("call", { query: "q", limit: 5 });
      });
      expect(told().filter((line) => line.k === "mem.held")).toEqual([]);
    } finally {
      trail.stop(0);
      await flair.close();
    }
  });
});

describe("what the file never holds", () => {
  const MARK = "MARKER-WORD-IN-TRAIL";

  it("no word of a query, a memory, a subject, a tag, metadata or an error text", async () => {
    const flair = await flare((asked) => {
      if (asked.path === "/SemanticSearch")
        return {
          body: {
            results: [{ id: `${A}-${ONE}`, agentId: A, content: `content ${MARK}` }],
          },
        };
      if (asked.path === `/Memory/${A}-${TWO}`) return { body: {} };
      return { status: 500, text: `upstream said ${MARK}` };
    });
    const trail = opened();
    try {
      const client = clientAt(flair.url);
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
    } finally {
      trail.stop(0);
      await flair.close();
    }
  });

  it("a presence beat writes no line", async () => {
    const flair = await flare(() => ({ body: {} }));
    const trail = opened();
    try {
      await clientAt(flair.url).presenceBeat({ activity: "busy", currentTask: "work" });
      expect(told()).toEqual([]);
      expect(flair.asked.map((one) => one.path)).toEqual(["/Presence"]);
    } finally {
      trail.stop(0);
      await flair.close();
    }
  });
});

describe("the same client, and the turn that asked", () => {
  it("gives the same answer when nothing listens to the channel", async () => {
    const flair = await flare(() => ({
      body: { results: [{ id: `${B}-${TWO}`, agentId: B, visibility: "shared", content: "c" }] },
    }));
    const trail = opened();
    try {
      const here = await clientAt(flair.url).search("q", 5);
      const script = [
        "const { FlairHttpClient } = await import(process.env.CLIENT);",
        'const client = new FlairHttpClient({ url: process.env.URL, agentId: "agent-a", keyFile: "/unused", readFile: () => Buffer.alloc(32, 7) });',
        'console.log(JSON.stringify(await client.search("q", 5)));',
      ].join("\n");
      const child = Bun.spawn([process.execPath, "-e", script], {
        env: {
          ...process.env,
          CLIENT: join(import.meta.dir, "../../src/capabilities/flair/client.ts"),
          URL: flair.url,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => child.kill(), 20_000);
      const out = await new Response(child.stdout).text();
      const status = await child.exited;
      clearTimeout(timer);
      expect(status).toBe(0);
      const last = out.trim().split("\n").at(-1) ?? "null";
      expect(JSON.parse(last)).toEqual(here);
    } finally {
      trail.stop(0);
      await flair.close();
    }
  });

  it("names the turn that asked, one turn beside another", async () => {
    const flair = await flare((asked) => {
      if (asked.path === "/SemanticSearch")
        return {
          body: {
            results: [
              { id: `${A}-${ONE}`, agentId: A, visibility: "private" },
              { id: `${A}-${TWO}`, agentId: A, visibility: "shared" },
            ],
          },
        };
      return { body: { id: `${A}-${THREE}`, agentId: A, visibility: "private" } };
    });
    const trail = opened();
    try {
      const client = clientAt(flair.url);
      const first = trail.record("turn", { org: "discord" });
      await trail.runInTurn({ n: first }, () => client.search("q", 5));
      const second = trail.record("turn", { org: "discord-dm" });
      await trail.runInTurn({ n: second }, () => client.get(`${A}-${THREE}`));
      expect(told()).toEqual([
        mem(3, { turn: 2, op: "search", res: "ok", st: 200, rows: 2, ms: expect.any(Number) }),
        row(4, 3, { turn: 2, id: `${A}-${ONE}`, of: A, vis: "private" }),
        row(5, 3, { turn: 2, id: `${A}-${TWO}`, of: A, vis: "shared" }),
        mem(7, { turn: 6, op: "get", res: "ok", st: 200, rows: 1, ms: expect.any(Number) }),
        row(8, 7, { turn: 6, id: `${A}-${THREE}`, of: A, vis: "private" }),
      ]);
    } finally {
      trail.stop(0);
      await flair.close();
    }
  });
});

describe("the report's memory clause", () => {
  it("names a turn's memory use in one clause, and a request outside a turn in a line", async () => {
    const flair = await flare((asked) => {
      if (asked.body.includes('"q":"second"')) return { status: 500, body: {} };
      return {
        body: {
          results: [
            { id: `${A}-${ONE}`, agentId: A, visibility: "private" },
            { id: `${A}-${TWO}`, agentId: A, visibility: "shared" },
          ],
        },
      };
    });
    const trail = opened();
    try {
      const client = clientAt(flair.url);
      const turn = trail.record("turn", { org: "run" });
      await trail.runInTurn({ n: turn }, async () => {
        await client.search("q", 5);
        trail.record("turn.end", { org: "run", res: "ok", ms: 3 });
      });
      await expect(client.search("second", 5)).rejects.toThrow();
      const clock = new Date(CLOCK).toLocaleString("sv-SE");
      const report = formatReport(auditTrail(A, home));
      expect(report).toContain(`${clock} turn run: ok — memory: search 1 (2 memories: 2 own)`);
      expect(report).toContain(`${clock} memory: search failed 1`);
      expect(report).not.toContain("Not recorded yet: memory");
    } finally {
      trail.stop(0);
      await flair.close();
    }
  });
});
