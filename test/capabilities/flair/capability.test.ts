import { describe, expect, it } from "bun:test";
import { generateKeyPairSync, verify as verifyEd25519, webcrypto } from "node:crypto";
import { createServer } from "node:http";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { wrapRegisteredTool } from "@earendil-works/pi-coding-agent";
import {
  CONFIG_ENV_VAR,
  type FlairClient,
  FlairHttpClient,
  type FlairMemory,
  type FlairSearchHit,
  loadConfigFromEnv,
  type PiLike,
  wireFlairCapability,
} from "../../../src/capabilities/flair/index.js";
import type { TurnOrigin } from "../../../src/shell/turn-origin.js";

const { subtle } = webcrypto;

// --- a tiny fake pi that records registered tools + lets a test invoke them --
type RegisteredToolLike = Parameters<PiLike["registerTool"]>[0];

class FakePi implements PiLike {
  readonly tools = new Map<string, RegisteredToolLike>();
  registerTool(tool: RegisteredToolLike): void {
    this.tools.set(tool.name, tool);
  }
  async call(name: string, params: Record<string, unknown>): Promise<string> {
    const t = this.tools.get(name);
    if (!t) throw new Error(`no tool ${name}`);
    const r = await t.execute("tc-1", params);
    return r.content.map((c) => c.text).join("");
  }
}

// Run one call through pi's real wrapper and call loop: prepareArguments, then
// schema validation, then execute — the same path a model-issued call takes.
async function callThroughPi(pi: FakePi, name: string, args: Record<string, unknown>) {
  const def = pi.tools.get(name);
  if (!def) throw new Error(`no tool ${name}`);
  const tool = wrapRegisteredTool(
    {
      definition: {
        name: def.name,
        label: def.label,
        description: def.description,
        parameters: def.parameters,
        prepareArguments: def.prepareArguments,
        execute: async (id, params) => def.execute(id, params as Record<string, unknown>),
      },
      sourceInfo: { path: "<test>", source: "test", scope: "temporary", origin: "top-level" },
    },
    { createToolContext: () => ({}) as never },
  );
  return runToolCall(
    { type: "toolCall", id: "tc-1", name, arguments: args },
    { tools: [tool], assistantMessage: {} as never, context: {} as never },
  );
}

function toolText(outcome: { result: { content: Array<{ type: "text"; text: string }> } }): string {
  return outcome.result.content.map((c) => c.text).join("");
}

// --- a fake FlairClient that records calls + returns canned data -------------
class FakeClient implements FlairClient {
  searchCalls: Array<{ query: string; limit?: number }> = [];
  writeCalls: Array<{ content: string; opts?: unknown }> = [];
  getCalls: string[] = [];
  listCalls: Array<{ since?: string; limit: number; offset?: number }> = [];
  sourceCalls: Array<{ source: string; since?: string; limit: number; offset?: number }> = [];
  hits: FlairSearchHit[] = [];
  // Returns the rows it is given in that order; it does not model Flair's
  // ordering.
  listRows: FlairMemory[] = [];
  sourceRows: FlairMemory[] = [];
  sourceDropped = 0;
  async search(query: string, limit?: number) {
    this.searchCalls.push({ query, limit });
    return this.hits;
  }
  async write(content: string, opts?: { durability?: never; supersedes?: string }) {
    this.writeCalls.push({ content, opts });
    return { id: "pulse-123" };
  }
  async get(id: string) {
    this.getCalls.push(id);
    return id === "pulse-123" ? { id, content: "hello" } : null;
  }
  async listOwn(opts: { since?: string; limit: number; offset?: number }) {
    this.listCalls.push(opts);
    const start = opts.offset ?? 0;
    return this.listRows.slice(start, start + opts.limit);
  }
  async listOwnPage(opts: { since?: string; limit: number; offset?: number }) {
    this.listCalls.push(opts);
    const start = opts.offset ?? 0;
    return {
      rows: this.listRows.slice(start, start + opts.limit),
      more: this.listRows.length > start + opts.limit,
    };
  }
  async listBySource(source: string, opts: { since?: string; limit: number; offset?: number }) {
    this.sourceCalls.push({ source, ...opts });
    const start = opts.offset ?? 0;
    const fetched = this.sourceRows.slice(start, start + opts.limit + 1);
    return {
      rows: fetched.slice(0, opts.limit),
      dropped: this.sourceDropped,
      more: fetched.length > opts.limit,
    };
  }
  async bootstrap() {
    return { context: "fake context" };
  }
}

describe("loadConfigFromEnv", () => {
  const good = JSON.stringify({
    url: "http://127.0.0.1:9926",
    agentId: "pulse",
    keyFile: "/home/x/.flair/keys/pulse.key",
  });

  it("parses a valid config block", () => {
    const cfg = loadConfigFromEnv({ [CONFIG_ENV_VAR]: good } as NodeJS.ProcessEnv);
    expect(cfg.agentId).toBe("pulse");
    expect(cfg.url).toBe("http://127.0.0.1:9926");
  });

  it("throws when the env var is missing", () => {
    expect(() => loadConfigFromEnv({} as NodeJS.ProcessEnv)).toThrow(CONFIG_ENV_VAR);
  });

  it("throws on invalid JSON without echoing the blob", () => {
    expect(() => loadConfigFromEnv({ [CONFIG_ENV_VAR]: "{not json" } as NodeJS.ProcessEnv)).toThrow(
      "not valid JSON",
    );
  });

  it("rejects an unknown field (additionalProperties:false)", () => {
    const bad = JSON.stringify({
      url: "http://x",
      agentId: "pulse",
      keyFile: "/k",
      token: "should-not-be-here",
    });
    expect(() => loadConfigFromEnv({ [CONFIG_ENV_VAR]: bad } as NodeJS.ProcessEnv)).toThrow(
      "config is invalid",
    );
  });

  it("rejects an agentId with illegal characters", () => {
    const bad = JSON.stringify({ url: "http://x", agentId: "Pulse!", keyFile: "/k" });
    expect(() => loadConfigFromEnv({ [CONFIG_ENV_VAR]: bad } as NodeJS.ProcessEnv)).toThrow(
      "config is invalid",
    );
  });
});

describe("wireFlairCapability", () => {
  function wired() {
    const pi = new FakePi();
    const client = new FakeClient();
    wireFlairCapability({ pi, client, log: () => {} });
    return { pi, client };
  }

  function hit(id: string, content: string, score = 0.9): FlairSearchHit {
    return { id, content, score, createdAt: "2026-12-01T00:00:00Z" };
  }

  it("registers exactly the four memory tools", () => {
    const { pi } = wired();
    expect([...pi.tools.keys()].sort()).toEqual([
      "flair_get",
      "flair_list",
      "flair_search",
      "flair_write",
    ]);
  });

  it("flair_search passes query+limit and renders hits", async () => {
    const { pi, client } = wired();
    client.hits = [
      {
        id: "pulse-1",
        content: "moved to dtrt-pulse",
        createdAt: "2026-05-29T00:00:00Z",
        score: 0.91,
      },
    ];
    const out = await pi.call("flair_search", { query: "dtrt-pulse", limit: 3 });
    expect(client.searchCalls).toEqual([{ query: "dtrt-pulse", limit: 3 }]);
    expect(out).toContain("pulse-1");
    expect(out).toContain("moved to dtrt-pulse");
    expect(out).toContain("0.910");
    expect(out).toContain("2026-05-29");
  });

  it("flair_search caps the limit at 25", async () => {
    const { pi, client } = wired();
    await pi.call("flair_search", { query: "x", limit: 999 });
    expect(client.searchCalls[0]?.limit).toBe(25);
  });

  it("flair_search reports empty cleanly", async () => {
    const { pi } = wired();
    const out = await pi.call("flair_search", { query: "nothing" });
    expect(out).toBe("(no memories found)");
  });

  it("flair_search renders the reported cut hit with its full header, shown content and marker", async () => {
    const { pi, client } = wired();
    client.hits = [
      ...Array.from({ length: 9 }, (_, i) => hit(`hit-${i + 1}`, "a".repeat(1600))),
      hit("hit-10", "b".repeat(11425)),
    ];
    const out = await pi.call("flair_search", { query: "big", limit: 10 });
    for (let i = 1; i <= 10; i++) expect(out).toContain(`hit-${i}:`);
    expect(Array.from(out).length).toBeLessThanOrEqual(6000);

    const line = out.split("\n").find((l) => l.includes("hit-10: ")) as string;
    const prefix = "[0.900] 2026-12-01 hit-10: ";
    const markerStart = line.lastIndexOf("… [cut: showing ");
    expect(line.startsWith(prefix)).toBe(true);
    expect(markerStart).toBeGreaterThan(prefix.length);
    const shownContent = line.slice(prefix.length, markerStart);
    const marker = line.slice(markerStart);
    const shown = Number(marker.slice("… [cut: showing ".length).split(" ")[0]);
    expect(shownContent).toBe("b".repeat(shownContent.length));
    expect(shownContent.length).toBe(shown);
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(11425);
    expect(marker).toBe(
      `… [cut: showing ${shown} of 11425 characters; flair_get hit-10 reads the whole record]`,
    );
  });

  it("flair_search names each cut hit's own id and shown count in its marker", async () => {
    const { pi, client } = wired();
    client.hits = [hit("hit-a", "A".repeat(5000)), hit("hit-b", "B".repeat(5000))];
    const out = await pi.call("flair_search", { query: "two" });
    for (const [id, letter] of [
      ["hit-a", "A"],
      ["hit-b", "B"],
    ] as const) {
      const line = out.split("\n").find((l) => l.includes(`${id}: `)) as string;
      const prefix = `[0.900] 2026-12-01 ${id}: `;
      const markerStart = line.lastIndexOf("… [cut: showing ");
      expect(line.startsWith(prefix)).toBe(true);
      const shownContent = line.slice(prefix.length, markerStart);
      const marker = line.slice(markerStart);
      const shown = Number(marker.slice("… [cut: showing ".length).split(" ")[0]);
      expect(shownContent).toBe(letter.repeat(shownContent.length));
      expect(shownContent.length).toBe(shown);
      expect(marker).toContain(`of 5000 characters; flair_get ${id} reads the whole record]`);
      expect(shown).toBeGreaterThan(0);
    }
  });

  it("flair_search returns the fixed error when the full rendering exceeds the budget and headers, newlines and markers alone do not fit", async () => {
    const { pi, client } = wired();
    client.hits = Array.from({ length: 25 }, (_, i) =>
      hit(String(i).padStart(100, "i"), "c".repeat(1000)),
    );
    const out = await pi.call("flair_search", { query: "many" });
    expect(out).toBe(
      "flair_search: 25 results do not fit in the 6000-character result; ask for fewer (limit).",
    );
    expect(Array.from(out).length).toBeLessThanOrEqual(6000);
  });

  it("flair_search returns a fitting rendering unchanged even when reserved markers would not fit", async () => {
    const { pi, client } = wired();
    client.hits = Array.from({ length: 25 }, (_, i) => hit(String(i).padStart(100, "i"), "c"));
    const out = await pi.call("flair_search", { query: "many short" });
    expect(out).toBe(client.hits.map((h) => `[0.900] 2026-12-01 ${h.id}: c`).join("\n"));
    expect(out).not.toContain("[cut:");
  });

  it("flair_search returns fitting hits exactly as rendered, with no marker", async () => {
    const { pi, client } = wired();
    client.hits = [hit("hit-a", "alpha", 0.5), hit("hit-b", "beta", 0.75)];
    const out = await pi.call("flair_search", { query: "small" });
    expect(out).toBe("[0.500] 2026-12-01 hit-a: alpha\n[0.750] 2026-12-01 hit-b: beta");
    expect(out).not.toContain("[cut:");
  });

  it("flair_search keeps a hit whole when it fits its share and cuts the long one", async () => {
    const { pi, client } = wired();
    const shorts = [0, 1, 2, 3].map((i) => ("short" + i).padEnd(100, "s"));
    client.hits = [hit("long", "L".repeat(9000)), ...shorts.map((c, i) => hit(`short-${i}`, c))];
    const out = await pi.call("flair_search", { query: "mixed" });
    const lines = out.split("\n");
    for (const [i, c] of shorts.entries()) {
      expect(lines[i + 1]).toBe(`[0.900] 2026-12-01 short-${i}: ${c}`);
    }
    expect(out).toContain("of 9000 characters");
    expect(out).toContain("long: ");
    expect(Array.from(out).length).toBeLessThanOrEqual(6000);
    expect(Array.from(out).length).toBeGreaterThan(5500);
  });

  it("flair_search cuts by code points and never splits a surrogate pair", async () => {
    const { pi, client } = wired();
    client.hits = [hit("emoji-1", "a" + "\u{1F600}".repeat(7000))];
    const out = await pi.call("flair_search", { query: "emoji" });
    expect(out).toContain("[cut:");
    expect(out).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
    expect(Array.from(out).filter((ch) => ch === "\u{1F600}").length).toBeGreaterThan(0);
    const contentStart = out.indexOf("emoji-1: ") + "emoji-1: ".length;
    const markerStart = out.indexOf("… [cut: ");
    const shownContent = out.slice(contentStart, markerStart);
    expect(out.slice(markerStart)).toBe(
      `… [cut: showing ${Array.from(shownContent).length} of 7001 characters; flair_get emoji-1 reads the whole record]`,
    );
  });

  it("flair_write forwards content + durability + supersedes and returns the id", async () => {
    const { pi, client } = wired();
    const out = await pi.call("flair_write", {
      content: "remember this",
      durability: "persistent",
      supersedes: "pulse-0",
    });
    expect(client.writeCalls[0]?.content).toBe("remember this");
    expect(client.writeCalls[0]?.opts).toEqual({ durability: "persistent", supersedes: "pulse-0" });
    expect(out).toContain("pulse-123");
  });

  it("flair_get returns the memory, or (not found)", async () => {
    const { pi } = wired();
    expect(await pi.call("flair_get", { id: "pulse-123" })).toContain("hello");
    expect(await pi.call("flair_get", { id: "missing" })).toBe("(not found)");
  });

  it("flair_search's cut marker leads flair_get to the complete record through the pi call loop", async () => {
    const long = "L".repeat(9000);
    const rows: FlairMemory[] = [
      {
        id: "feed-1",
        content: long,
        createdAt: "2026-12-01T00:00:00.000Z",
        durability: "standard",
        agentId: "pulse",
        source: "a note",
      } as FlairMemory,
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `short-${i}`,
        content: `short${i}`.padEnd(100, "s"),
        createdAt: "2026-12-01T00:00:00.000Z",
        durability: "standard",
        agentId: "pulse",
      })),
    ];
    const { pi } = wiredWithServer(rows);
    const searchText = toolText(
      await callThroughPi(pi, "flair_search", { query: "feed", limit: 5 }),
    );
    const line = searchText.split("\n").find((l) => l.includes("feed-1: ")) as string;
    const marker = line.slice(line.lastIndexOf("… [cut: showing "));
    const id = marker.split("flair_get ")[1]!.split(" ")[0]!;
    expect(id).toBe("feed-1");
    const getText = toolText(await callThroughPi(pi, "flair_get", { id }));
    expect(JSON.parse(getText)).toMatchObject({ content: long, source: "a note" });
  });

  function wiredWithServer(rows: FlairMemory[]) {
    const pi = new FakePi();
    const requests: Array<{ method: string; url: string }> = [];
    const ownerId = "pulse";
    const { privateKey } = generateKeyPairSync("ed25519");
    const keyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const client = new FlairHttpClient({
      url: "http://flair.test",
      agentId: ownerId,
      keyFile: "/unused",
      readFile: () => Buffer.from(keyPem),
      fetchImpl: async (url, init) => {
        requests.push({ method: init.method, url });
        const parsed = new URL(url);
        if (init.method === "POST" && parsed.pathname === "/SemanticSearch") {
          const body = JSON.parse(String(init.body)) as { limit?: number };
          const limit = typeof body.limit === "number" ? body.limit : rows.length;
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                results: rows.slice(0, limit).map((row) => ({
                  id: row.id,
                  content: row.content,
                  createdAt: row.createdAt,
                  _score: 0.9,
                })),
              }),
          };
        }
        if (
          init.method === "GET" &&
          parsed.pathname.startsWith("/Memory/") &&
          parsed.pathname.length > "/Memory/".length
        ) {
          const id = decodeURIComponent(parsed.pathname.slice("/Memory/".length));
          const row = rows.find((r) => String(r.id) === id);
          if (!row) return { ok: false, status: 404, text: async () => "not found" };
          return { ok: true, status: 200, text: async () => JSON.stringify(row) };
        }
        const raw = parsed.search;
        if (!raw.includes("&sort(-createdAt,-id)&"))
          throw new Error(`unrecognised sort clause in ${raw}`);
        if (parsed.searchParams.get("agentId") !== ownerId)
          throw new Error(`unexpected owner in ${raw}`);
        const sinceValue = parsed.searchParams.get("createdAt");
        const since = sinceValue?.startsWith("ge=") ? sinceValue.slice(3) : undefined;
        const filtered = rows.filter((row) => {
          if (row.agentId !== ownerId) return false;
          return since === undefined || String(row.createdAt ?? "") >= since;
        });
        const sorted = [...filtered].sort((a, b) => {
          const ac = String(a.createdAt ?? "");
          const bc = String(b.createdAt ?? "");
          const cmp = ac < bc ? -1 : ac > bc ? 1 : 0;
          const tie =
            cmp !== 0
              ? cmp
              : String(a.id) < String(b.id)
                ? -1
                : String(a.id) > String(b.id)
                  ? 1
                  : 0;
          return -tie;
        });
        const window = /limit\((\d+(?:,\d+)?)\)/.exec(raw)?.[1] ?? "";
        const [first, second] = window.split(",");
        const start = second === undefined ? 0 : Number(first);
        const end = second === undefined ? Number(first) : Number(second);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(sorted.slice(start, end)),
        };
      },
    });
    wireFlairCapability({ pi, client, log: () => {} });
    return { pi, requests };
  }

  // bob#534 — every displayed field keeps to one line, content is capped at 200
  // code points plus an ellipsis, and `more` comes from the limit+1 probe.
  it("flair_list renders exact lines and reports more", async () => {
    const rows: FlairMemory[] = [
      {
        id: "pulse-3",
        content: "third",
        createdAt: "2026-12-03T00:00:00.000Z",
        durability: "standard",
        agentId: "pulse",
      },
      {
        id: "pulse-2",
        content: "second",
        createdAt: "2026-12-02T00:00:00.000Z",
        durability: "persistent",
        subject: "topic-a",
        agentId: "pulse",
      },
      {
        id: "pulse-1",
        content: "first",
        createdAt: "2026-12-01T00:00:00.000Z",
        durability: "ephemeral",
        agentId: "pulse",
      },
      {
        id: "other-1",
        content: "not mine",
        createdAt: "2026-12-04T00:00:00.000Z",
        durability: "standard",
        agentId: "agent-b",
      },
    ];
    const { pi, requests } = wiredWithServer(rows);
    const out = await pi.call("flair_list", { since: "2026-12-01T00:00:00Z", limit: 2 });
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.url).toContain("createdAt=ge=2026-12-01T00%3A00%3A00.000Z");
    expect(out.split("\n")).toEqual([
      "pulse-3 2026-12-03T00:00:00.000Z standard third",
      "pulse-2 2026-12-02T00:00:00.000Z persistent subject=topic-a second",
      "more: true",
    ]);

    const all = await pi.call("flair_list", { limit: 5 });
    expect(all.split("\n")).toHaveLength(4);
    expect(all.split("\n")[3]).toBe("more: false");
    expect(all).not.toContain("other-1");
  });

  it("flair_list renders control characters and content boundaries", async () => {
    const rows: FlairMemory[] = [
      {
        id: "id-1",
        createdAt: "2026-12-01T00:00:01.000Z",
        durability: "standard",
        content: "a".repeat(199),
        agentId: "pulse",
      },
      {
        id: "id-2",
        createdAt: "2026-12-01T00:00:02.000Z",
        durability: "standard",
        content: "b".repeat(200),
        agentId: "pulse",
      },
      {
        id: "id-3",
        createdAt: "2026-12-01T00:00:03.000Z",
        durability: "standard",
        content: "c".repeat(201),
        agentId: "pulse",
      },
      {
        id: "id-4",
        createdAt: "2026-12-01T00:00:04.000Z",
        durability: "standard",
        content: `${"a".repeat(199)}😀b`,
        agentId: "pulse",
      },
      {
        id: "id-5",
        createdAt: "2026-12-01T00:00:05.000Z",
        durability: "standard",
        content: "one\ntwo",
        subject: "line one\nline two",
        agentId: "pulse",
      },
      {
        id: "id\t6",
        createdAt: "2026-12-01T00:00:06.000Z",
        durability: "stand\nard",
        content: "x",
        subject: "s",
        agentId: "pulse",
      },
    ];
    const { pi } = wiredWithServer(rows);
    const lines = (await pi.call("flair_list", { limit: 20 })).split("\n");
    expect(lines).toEqual([
      "id 6 2026-12-01T00:00:06.000Z stand ard subject=s x",
      "id-5 2026-12-01T00:00:05.000Z standard subject=line one line two one two",
      `id-4 2026-12-01T00:00:04.000Z standard ${"a".repeat(199)}😀…`,
      `id-3 2026-12-01T00:00:03.000Z standard ${"c".repeat(200)}…`,
      `id-2 2026-12-01T00:00:02.000Z standard ${"b".repeat(200)}`,
      `id-1 2026-12-01T00:00:01.000Z standard ${"a".repeat(199)}`,
      "more: false",
    ]);
  });

  for (const [label, row, line] of [
    [
      "a line break in createdAt",
      { id: "br-1", createdAt: "2026-12-01T00:00:07.000Z\nnext", content: "a\u2028b" },
      "br-1 2026-12-01T00:00:07.000Z next standard a b",
    ],
    [
      "DEL",
      { id: "del-1", createdAt: "2026-12-01T00:00:08.000Z", content: "x\u007fy\u2028z" },
      "del-1 2026-12-01T00:00:08.000Z standard x y z",
    ],
    [
      "a C1 character",
      {
        id: "c1-1",
        createdAt: "2026-12-01T00:00:09.000Z",
        content: "p\u0085q",
        subject: "s\u0085t\u2028u",
      },
      "c1-1 2026-12-01T00:00:09.000Z standard subject=s t u p q",
    ],
    [
      "U+2028",
      { id: "sep-1", createdAt: "2026-12-01T00:00:10.000Z", content: "a\u2028b\u2029c" },
      "sep-1 2026-12-01T00:00:10.000Z standard a b c",
    ],
    [
      "U+2029",
      { id: "sep-2", createdAt: "2026-12-01T00:00:11.000Z", content: "d\u2029e\u2028f" },
      "sep-2 2026-12-01T00:00:11.000Z standard d e f",
    ],
  ] as Array<[string, FlairMemory, string]>) {
    it(`flair_list renders ${label} on one line`, async () => {
      const { pi } = wiredWithServer([{ ...row, durability: "standard", agentId: "pulse" }]);
      expect(await pi.call("flair_list", { limit: 5 })).toBe(`${line}\nmore: false`);
    });
  }

  it("flair_list renders the tied createdAt fixture", async () => {
    const rows: FlairMemory[] = [
      listRow("pulse-4z", "2026-12-05T00:00:00.000Z", "tied first"),
      listRow("pulse-5a", "2026-12-05T00:00:00.000Z", "tied second"),
      listRow("pulse-3", "2026-12-04T00:00:00.000Z", "earlier"),
    ];
    const { pi } = wiredWithServer(rows);
    const ids = (await pi.call("flair_list", { limit: 10 }))
      .split("\n")
      .map((line) => line.split(" ")[0]);
    expect(ids).toEqual(["pulse-5a", "pulse-4z", "pulse-3", "more:"]);
  });

  it("flair_list uses the defaults and forwards the page window", async () => {
    const { pi, client } = wired();
    await pi.call("flair_list", {});
    await pi.call("flair_list", { limit: 1 });
    await pi.call("flair_list", { limit: 50 });
    await pi.call("flair_list", { limit: 3, offset: 7 });
    expect(client.listCalls).toEqual([
      { limit: 20, offset: 0 },
      { limit: 1, offset: 0 },
      { limit: 50, offset: 0 },
      { limit: 3, offset: 7 },
    ]);
  });

  // bob#534 — a source listing is the real client over a stub server: a
  // private row and a row of another agent are dropped, and the count is shown.
  it("flair_list with source drops a private row and another agent's row and shows the count", async () => {
    const pi = new FakePi();
    const { privateKey } = generateKeyPairSync("ed25519");
    const keyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const requests: string[] = [];
    const rows: FlairMemory[] = [
      {
        id: "agent-b-2",
        agentId: "agent-b",
        visibility: "shared",
        createdAt: "2026-12-02T00:00:00.000Z",
        durability: "standard",
        content: "shared two",
      },
      {
        id: "agent-b-private",
        agentId: "agent-b",
        visibility: "private",
        createdAt: "2026-12-01T00:00:00.000Z",
        durability: "standard",
        content: "private",
      },
      {
        id: "agent-c-1",
        agentId: "agent-c",
        visibility: "shared",
        createdAt: "2026-12-01T00:00:00.000Z",
        durability: "standard",
        content: "another agent",
      },
    ];
    const client = new FlairHttpClient({
      url: "http://flair.test",
      agentId: "agent-a",
      keyFile: "/unused",
      readFile: () => Buffer.from(keyPem),
      fetchImpl: async (url) => {
        requests.push(url);
        return { ok: true, status: 200, text: async () => JSON.stringify(rows) };
      },
    });
    wireFlairCapability({ pi, client, log: () => {} });
    const out = await pi.call("flair_list", { source: "agent-b", limit: 5 });
    expect(requests[0]).toContain("agentId=agent-b");
    expect(out).toBe(
      "agent-b-2 2026-12-02T00:00:00.000Z standard shared two\nmore: false\ndropped: 2",
    );
  });

  it("flair_list with source equal to the configured agent id pages own private rows", async () => {
    const { pi, requests } = wiredSourceServer([
      sourceRow("own-two", "agent-a", "private", "2026-12-02T00:00:00.000Z", "two"),
      sourceRow("own-one", "agent-a", "private", "2026-12-01T00:00:00.000Z", "one"),
    ]);
    expect(await pi.call("flair_list", { source: "agent-a", limit: 1 })).toBe(
      "own-two 2026-12-02T00:00:00.000Z standard two\nmore: true",
    );
    expect(await pi.call("flair_list", { source: "agent-a", limit: 1, offset: 1 })).toBe(
      "own-one 2026-12-01T00:00:00.000Z standard one\nmore: false",
    );
    expect(requests.map((request) => request.url)).toEqual([
      "http://flair.test/Memory/?agentId=agent-a&sort(-createdAt,-id)&limit(2)",
      "http://flair.test/Memory/?agentId=agent-a&sort(-createdAt,-id)&limit(1,3)",
    ]);
  });

  // bob#564 — an own listing is the server's caller-scoped query: any served row
  // with a missing or nonmatching agentId refuses the page, without
  // and with the caller's own id as source.
  it("flair_list refuses an own-listing page carrying another agent's row", async () => {
    const rows = [
      sourceRow("own-1", "agent-a", "private", "2026-12-02T00:00:00.000Z", "mine"),
      sourceRow("other-1", "agent-b", "shared", "2026-12-03T00:00:00.000Z", "not mine"),
      {
        id: "ownerless-1",
        visibility: "shared",
        createdAt: "2026-12-01T00:00:00.000Z",
        durability: "standard",
        content: "no owner",
      },
    ];
    const { pi } = wiredSourceServer(rows);
    for (const args of [{ limit: 5 }, { source: "agent-a", limit: 5 }]) {
      const outcome = await callThroughPi(pi, "flair_list", args);
      expect(outcome.isError).toBe(true);
      const text = toolText(outcome);
      expect(text).toContain(
        "flair returned 2 row(s) with a missing or nonmatching agentId for an own listing",
      );
      expect(text).not.toContain("own-1 ");
      expect(text).not.toContain("not mine");
      expect(text).not.toContain("no owner");
    }
  });

  // bob#564 — an all-own page of limit + 1 rows reports `more`, and the next page
  // starts at the server's offset + limit.
  it("flair_list own listings page limit + 1 rows and continue at the next offset", async () => {
    const { pi, requests } = wiredSourceServer([
      sourceRow("own-3", "agent-a", "shared", "2026-12-03T00:00:00.000Z", "three"),
      sourceRow("own-2", "agent-a", "shared", "2026-12-02T00:00:00.000Z", "two"),
      sourceRow("own-1", "agent-a", "shared", "2026-12-01T00:00:00.000Z", "one"),
    ]);
    expect(await pi.call("flair_list", { limit: 2 })).toBe(
      [
        "own-3 2026-12-03T00:00:00.000Z standard three",
        "own-2 2026-12-02T00:00:00.000Z standard two",
        "more: true",
      ].join("\n"),
    );
    expect(await pi.call("flair_list", { limit: 2, offset: 2 })).toBe(
      "own-1 2026-12-01T00:00:00.000Z standard one\nmore: false",
    );
    expect(requests.map((request) => request.url)).toEqual([
      "http://flair.test/Memory/?agentId=agent-a&sort(-createdAt,-id)&limit(3)",
      "http://flair.test/Memory/?agentId=agent-a&sort(-createdAt,-id)&limit(2,5)",
    ]);
  });

  it("flair_list refuses an invalid source and names the rule", async () => {
    const { pi } = wired();
    await expect(pi.call("flair_list", { source: "Agent B" })).rejects.toThrow(
      "flair_list: source is not a valid agent id",
    );
    expect(() => pi.tools.get("flair_list")?.prepareArguments?.({ source: "Agent B" })).toThrow(
      "flair_list: source is not a valid agent id",
    );
  });

  function listRow(id: string, createdAt: string, content: string): FlairMemory {
    return { id, createdAt, content, durability: "standard", agentId: "pulse" };
  }

  function sourceRow(
    id: string,
    agentId: string,
    visibility: string,
    createdAt: string,
    content: string,
  ): FlairMemory {
    return { id, agentId, visibility, createdAt, durability: "standard", content };
  }

  // A stub Flair server that honors the `limit(start,end)` window over the rows
  // it is given, so a caller can page through them.
  function wiredSourceServer(rows: FlairMemory[]) {
    const pi = new FakePi();
    const requests: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const { privateKey } = generateKeyPairSync("ed25519");
    const keyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const client = new FlairHttpClient({
      url: "http://flair.test",
      agentId: "agent-a",
      keyFile: "/unused",
      readFile: () => Buffer.from(keyPem),
      fetchImpl: async (url, init) => {
        requests.push({ method: init.method, url, headers: init.headers });
        const parsed = new URL(url);
        const window = /limit\((\d+(?:,\d+)?)\)/.exec(parsed.search)?.[1] ?? "";
        const [first, second] = window.split(",");
        const start = second === undefined ? 0 : Number(first);
        const end = second === undefined ? Number(first) : Number(second);
        return { ok: true, status: 200, text: async () => JSON.stringify(rows.slice(start, end)) };
      },
    });
    wireFlairCapability({ pi, client, log: () => {} });
    return { pi, requests };
  }

  // bob#534 — the source listing runs through pi's real wrapper, the real client
  // and a local HTTP server: the query names the source, the request is signed as
  // the caller, and the rendered page carries `more`.
  it("flair_list lists source through pi against a local HTTP server, signed as the caller", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const keyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const captured: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const rows = [
      sourceRow("agent-b-4", "agent-b", "shared", "2026-12-11T00:00:00.000Z", "fourth"),
      sourceRow("agent-b-3", "agent-b", "shared", "2026-12-10T12:00:00.000Z", "third"),
      sourceRow("agent-b-2", "agent-b", "shared", "2026-12-10T06:00:00.000Z", "second"),
      sourceRow("agent-b-1", "agent-b", "shared", "2026-12-10T01:00:00.000Z", "first"),
    ];
    const server = createServer((req, res) => {
      captured.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers as Record<string, string>,
      });
      const parsed = new URL(req.url ?? "", "http://127.0.0.1");
      const window = /limit\((\d+(?:,\d+)?)\)/.exec(parsed.search)?.[1] ?? "";
      const [first, second] = window.split(",");
      const start = second === undefined ? 0 : Number(first);
      const end = second === undefined ? Number(first) : Number(second);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(rows.slice(start, end)));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing server port");
      const pi = new FakePi();
      const client = new FlairHttpClient({
        url: `http://127.0.0.1:${address.port}`,
        agentId: "agent-a",
        keyFile: "/unused",
        readFile: () => Buffer.from(keyPem),
        now: () => 1_700_000_000_000,
        uuid: () => "nonce-r2",
      });
      wireFlairCapability({ pi, client, log: () => {} });
      const schema = pi.tools.get("flair_list")?.parameters as
        | { properties?: Record<string, { type?: string }> }
        | undefined;
      expect(schema?.properties?.source?.type).toBe("string");
      const outcome = await callThroughPi(pi, "flair_list", {
        source: "agent-b",
        agentId: "agent-c",
        since: "2026-12-10T08:00:00+08:00",
        limit: 2,
        offset: 1,
      });
      expect(outcome.isError).toBe(false);
      const path =
        "/Memory/?agentId=agent-b&createdAt=ge=2026-12-10T00%3A00%3A00.000Z&sort(-createdAt,-id)&limit(1,4)";
      expect(captured[0]?.method).toBe("GET");
      expect(captured[0]?.url).toBe(path);
      const auth = captured[0]?.headers.authorization ?? "";
      expect(auth.startsWith("TPS-Ed25519 agent-a:")).toBe(true);
      const [signedAgent, ts, nonce, sigB64] = auth.slice("TPS-Ed25519 ".length).split(":");
      expect(signedAgent).toBe("agent-a");
      expect(ts).toBe("1700000000000");
      expect(nonce).toBe("nonce-r2");
      const payload = `agent-a:1700000000000:nonce-r2:GET:${path}`;
      expect(
        verifyEd25519(null, Buffer.from(payload), publicKey, Buffer.from(sigB64 ?? "", "base64")),
      ).toBe(true);
      expect(toolText(outcome)).toBe(
        [
          "agent-b-3 2026-12-10T12:00:00.000Z standard third",
          "agent-b-2 2026-12-10T06:00:00.000Z standard second",
          "more: true",
        ].join("\n"),
      );
    } finally {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // bob#534 — both the pi wrapper and a direct execute refuse the same invalid
  // source values with the complete rule text, before any listing call.
  for (const [label, value] of [
    ["an empty string", ""],
    ["an uppercase id", "Agent-B"],
    ["a number", 5],
    ["a parent path", "../x"],
    ["an encoded slash", "a%2Fb"],
  ] as Array<[string, unknown]>) {
    it(`flair_list refuses ${label} as source through pi and direct execute`, async () => {
      const { pi, client } = wired();
      const message = "flair_list: source is not a valid agent id (must match /^[a-z0-9-]+$/)";
      const outcome = await callThroughPi(pi, "flair_list", { source: value });
      expect(outcome.isError).toBe(true);
      expect(toolText(outcome)).toContain(message);
      await expect(pi.call("flair_list", { source: value })).rejects.toThrow(message);
      expect(client.listCalls).toEqual([]);
      expect(client.sourceCalls).toEqual([]);
    });
  }

  it("flair_list source pages by server rows and reports a page drop", async () => {
    const { pi } = wiredSourceServer([
      sourceRow("kept-a", "agent-b", "shared", "2026-12-03T00:00:00.000Z", "A"),
      sourceRow("private-foreign", "agent-b", "private", "2026-12-02T00:00:00.000Z", "P"),
      sourceRow("kept-b", "agent-b", "shared", "2026-12-01T00:00:00.000Z", "B"),
    ]);
    expect(await pi.call("flair_list", { source: "agent-b", limit: 2 })).toBe(
      ["kept-a 2026-12-03T00:00:00.000Z standard A", "more: true", "dropped: 1"].join("\n"),
    );
    expect(await pi.call("flair_list", { source: "agent-b", limit: 2, offset: 2 })).toBe(
      "kept-b 2026-12-01T00:00:00.000Z standard B\nmore: false",
    );
  });

  for (const [label, agentId, visibility] of [
    ["private", "agent-b", "private"],
    ["foreign", "agent-c", "shared"],
  ]) {
    it(`flair_list source keeps a ${label} extra row out of this page's drop count`, async () => {
      const { pi } = wiredSourceServer([
        sourceRow("kept-a", "agent-b", "shared", "2026-12-03T00:00:00.000Z", "A"),
        sourceRow("kept-b", "agent-b", "shared", "2026-12-02T00:00:00.000Z", "B"),
        sourceRow("extra", agentId, visibility, "2026-12-01T00:00:00.000Z", "C"),
      ]);
      expect(await pi.call("flair_list", { source: "agent-b", limit: 2 })).toBe(
        [
          "kept-a 2026-12-03T00:00:00.000Z standard A",
          "kept-b 2026-12-02T00:00:00.000Z standard B",
          "more: true",
        ].join("\n"),
      );
      expect(await pi.call("flair_list", { source: "agent-b", limit: 2, offset: 2 })).toBe(
        "more: false\ndropped: 1",
      );
    });
  }

  it("flair_list source reports more: true for three clean rows at limit 2", async () => {
    const { pi } = wiredSourceServer([
      sourceRow("row-c", "agent-b", "shared", "2026-12-02T00:00:00.000Z", "c"),
      sourceRow("row-b", "agent-b", "shared", "2026-12-02T00:00:00.000Z", "b"),
      sourceRow("row-a", "agent-b", "shared", "2026-12-01T00:00:00.000Z", "a"),
    ]);
    expect(await pi.call("flair_list", { source: "agent-b", limit: 2 })).toBe(
      [
        "row-c 2026-12-02T00:00:00.000Z standard c",
        "row-b 2026-12-02T00:00:00.000Z standard b",
        "more: true",
      ].join("\n"),
    );
  });

  it("flair_list source reports more: false for two clean rows at limit 2", async () => {
    const { pi } = wiredSourceServer([
      sourceRow("row-b", "agent-b", "shared", "2026-12-02T00:00:00Z", "b"),
      sourceRow("row-a", "agent-b", "shared", "2026-12-02T00:00:00.500Z", "a"),
    ]);
    expect(await pi.call("flair_list", { source: "agent-b", limit: 2 })).toBe(
      [
        "row-b 2026-12-02T00:00:00Z standard b",
        "row-a 2026-12-02T00:00:00.500Z standard a",
        "more: false",
      ].join("\n"),
    );
  });

  it("flair_list source keeps a row with no visibility field", async () => {
    const { pi } = wiredSourceServer([
      {
        id: "no-vis",
        agentId: "agent-b",
        createdAt: "2026-12-01T00:00:00.000Z",
        durability: "standard",
        content: "shared by default",
      },
    ]);
    expect(await pi.call("flair_list", { source: "agent-b", limit: 2 })).toBe(
      "no-vis 2026-12-01T00:00:00.000Z standard shared by default\nmore: false",
    );
  });

  it("flair_list source counts a private foreign row once", async () => {
    const { pi } = wiredSourceServer([
      sourceRow("private-foreign", "agent-c", "private", "2026-12-02T00:00:00.000Z", "P"),
      sourceRow("kept", "agent-b", "shared", "2026-12-01T00:00:00.000Z", "K"),
    ]);
    expect(await pi.call("flair_list", { source: "agent-b", limit: 2 })).toBe(
      "kept 2026-12-01T00:00:00.000Z standard K\nmore: false\ndropped: 1",
    );
  });

  it("flair_list leaves out an empty subject", async () => {
    const { pi } = wiredWithServer([
      { ...listRow("pulse-9", "2026-12-04T00:00:00.000Z", "plain"), subject: "" },
    ]);
    expect(await pi.call("flair_list", { limit: 3 })).toBe(
      "pulse-9 2026-12-04T00:00:00.000Z standard plain\nmore: false",
    );
  });

  // bob#534 — `more` comes from the limit+1 probe, so it is false at exactly
  // `limit` rows and true only when the server returned one row past the page.
  it("flair_list reports more: false for zero rows", async () => {
    const { pi } = wiredWithServer([]);
    expect(await pi.call("flair_list", { limit: 3 })).toBe("more: false");
  });

  it("flair_list reports more: false for exactly limit rows", async () => {
    const { pi } = wiredWithServer([
      listRow("pulse-2", "2026-12-02T00:00:00.000Z", "two"),
      listRow("pulse-1", "2026-12-01T00:00:00.000Z", "one"),
    ]);
    expect(await pi.call("flair_list", { limit: 2 })).toBe(
      [
        "pulse-2 2026-12-02T00:00:00.000Z standard two",
        "pulse-1 2026-12-01T00:00:00.000Z standard one",
        "more: false",
      ].join("\n"),
    );
  });

  it("flair_list reports more: true for limit + 1 rows and renders the first limit", async () => {
    const { pi } = wiredWithServer([
      listRow("pulse-3", "2026-12-03T00:00:00.000Z", "three"),
      listRow("pulse-2", "2026-12-02T00:00:00.000Z", "two"),
      listRow("pulse-1", "2026-12-01T00:00:00.000Z", "one"),
    ]);
    expect(await pi.call("flair_list", { limit: 2 })).toBe(
      [
        "pulse-3 2026-12-03T00:00:00.000Z standard three",
        "pulse-2 2026-12-02T00:00:00.000Z standard two",
        "more: true",
      ].join("\n"),
    );
  });

  it("flair_list renders the mixed createdAt fixture", async () => {
    const { pi } = wiredWithServer([
      listRow("m-z", "2026-12-01T00:00:00Z", "late"),
      listRow("m-ms", "2026-12-01T00:00:00.000Z", "millis"),
    ]);
    expect(await pi.call("flair_list", { limit: 5 })).toBe(
      [
        "m-z 2026-12-01T00:00:00Z standard late",
        "m-ms 2026-12-01T00:00:00.000Z standard millis",
        "more: false",
      ].join("\n"),
    );
  });

  const pageRows = [
    { ...listRow("pulse-3", "2026-12-03T00:00:00.000Z", "third"), visibility: "private" },
    listRow("pulse-2", "2026-12-02T00:00:00.000Z", "second"),
    listRow("pulse-1", "2026-12-01T00:00:00.000Z", "first"),
  ];
  const allLines = [
    "pulse-3 2026-12-03T00:00:00.000Z standard third",
    "pulse-2 2026-12-02T00:00:00.000Z standard second",
    "pulse-1 2026-12-01T00:00:00.000Z standard first",
  ];
  for (const [label, args, query, lines] of [
    ["no arguments", {}, "limit(21)", [...allLines, "more: false"]],
    ["defaults", { agentId: "agent-b" }, "limit(21)", [...allLines, "more: false"]],
    ["limit 1", { agentId: "agent-b", limit: 1 }, "limit(2)", [allLines[0], "more: true"]],
    ["limit 50", { agentId: "agent-b", limit: 50 }, "limit(51)", [...allLines, "more: false"]],
    [
      "an offset",
      { agentId: "agent-b", limit: 2, offset: 1 },
      "limit(1,4)",
      [allLines[1], allLines[2], "more: false"],
    ],
    [
      "a since",
      { agentId: "agent-b", since: "2026-12-02T00:00:00Z", limit: 2 },
      "createdAt=ge=2026-12-02T00%3A00%3A00.000Z&sort(-createdAt,-id)&limit(3)",
      [allLines[0], allLines[1], "more: false"],
    ],
    [
      "a since with milliseconds and a zone offset",
      { since: "2026-12-01T16:00:00.123-08:00", limit: 2 },
      "createdAt=ge=2026-12-02T00%3A00%3A00.123Z&sort(-createdAt,-id)&limit(3)",
      [allLines[0], "more: false"],
    ],
    [
      "an attempted agentId",
      { agentId: "agent-b", limit: 5 },
      "limit(6)",
      [...allLines, "more: false"],
    ],
  ] as Array<[string, Record<string, unknown>, string, string[]]>) {
    it(`flair_list accepts ${label} through the real pi path`, async () => {
      const { pi, requests } = wiredWithServer(pageRows);
      const outcome = await callThroughPi(pi, "flair_list", args);
      expect(outcome.isError).toBe(false);
      expect(requests.map((request) => request.url)).toEqual([
        `http://flair.test/Memory/?agentId=pulse&${
          query.startsWith("createdAt") ? query : `sort(-createdAt,-id)&${query}`
        }`,
      ]);
      expect(toolText(outcome)).toBe(lines.join("\n"));
    });
  }

  // bob#534 — pi coerces a fractional integer before execute runs, so the raw
  // values are checked in prepareArguments, ahead of schema validation.
  for (const [label, args, message] of [
    ["a fractional limit", { limit: 50.9 }, "limit must be an integer between 1 and 50"],
    ["a fractional offset", { offset: 0.5 }, "offset must be a non-negative integer"],
    ["a null limit", { limit: null }, "limit must be an integer between 1 and 50"],
    ["a null offset", { offset: null }, "offset must be a non-negative integer"],
    ["a numeric-string limit", { limit: "5" }, "limit must be an integer between 1 and 50"],
    ["a numeric-string offset", { offset: "5" }, "offset must be a non-negative integer"],
    ["a limit out of range", { limit: 51 }, "limit must be an integer between 1 and 50"],
    ["a negative offset", { offset: -1 }, "offset must be a non-negative integer"],
    ["an empty since", { since: "" }, "since must be a non-empty ISO-8601 time"],
    ["a null since", { since: null }, "since must be a non-empty ISO-8601 time"],
    ["a numeric since", { since: 2026 }, "since must be a non-empty ISO-8601 time"],
    [
      "an overflowing page",
      { limit: 50, offset: Number.MAX_SAFE_INTEGER - 20 },
      "offset plus limit is too large",
    ],
  ] as Array<[string, Record<string, unknown>, string]>) {
    it(`flair_list refuses ${label} through the real pi path`, async () => {
      const { pi, client } = wired();
      const outcome = await callThroughPi(pi, "flair_list", args);
      expect(outcome.isError).toBe(true);
      expect(JSON.stringify(outcome.result.content)).toContain(message);
      expect(client.listCalls).toEqual([]);
    });
  }

  // bob#534 — execute refuses the same values when it is reached without
  // prepareArguments (a fractional number, null, a numeric string).
  it("flair_list refuses null, numeric-string and fractional paging at execution", async () => {
    const { pi, client } = wired();
    for (const args of [
      { limit: null },
      { offset: null },
      { limit: "5" },
      { offset: "5" },
      { limit: 2.5 },
      { offset: 1.5 },
    ]) {
      await expect(pi.call("flair_list", args as Record<string, unknown>)).rejects.toThrow(
        "flair_list",
      );
    }
    expect(client.listCalls).toEqual([]);
  });

  it("flair_list refuses an overflowing page in prepareArguments", () => {
    const { pi } = wired();
    const prepare = pi.tools.get("flair_list")?.prepareArguments;
    if (!prepare) throw new Error("flair_list has no prepareArguments");
    expect(() => prepare({ limit: 50, offset: Number.MAX_SAFE_INTEGER - 20 })).toThrow(
      "offset plus limit is too large",
    );
  });

  // bob#534 — with limit 1, the last accepted offset leaves the page plus one
  // row inside the safe-integer range; one more is refused.
  it("flair_list accepts the last safe offset and refuses the next", async () => {
    const { pi, client } = wired();
    await pi.call("flair_list", { limit: 1, offset: Number.MAX_SAFE_INTEGER - 2 });
    expect(client.listCalls).toEqual([{ limit: 1, offset: Number.MAX_SAFE_INTEGER - 2 }]);
    await expect(
      pi.call("flair_list", { limit: 1, offset: Number.MAX_SAFE_INTEGER - 1 }),
    ).rejects.toThrow("offset plus limit is too large");
    expect(client.listCalls).toHaveLength(1);
  });

  it("flair_list rejects an unparseable since and out-of-range paging", async () => {
    const { pi, client } = wired();
    await expect(pi.call("flair_list", { since: "not-a-date" })).rejects.toThrow(
      "since is not a valid ISO-8601 time",
    );
    await expect(pi.call("flair_list", { limit: 0 })).rejects.toThrow(
      "limit must be an integer between 1 and 50",
    );
    await expect(pi.call("flair_list", { limit: 51 })).rejects.toThrow(
      "limit must be an integer between 1 and 50",
    );
    await expect(pi.call("flair_list", { offset: -1 })).rejects.toThrow(
      "offset must be a non-negative integer",
    );
    expect(client.listCalls).toEqual([]);
  });
});

describe("FlairHttpClient protocol + Ed25519 signing", () => {
  // Generate a real keypair so we can verify the client's signature end-to-end.
  async function makeClientWithCapture() {
    const kp = (await subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pkcs8b64 = Buffer.from(await subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");

    const captured: {
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
    }[] = [];
    const fetchImpl = async (
      url: string,
      init: { method: string; headers: Record<string, string>; body?: string },
    ) => {
      captured.push({ url, method: init.method, headers: init.headers, body: init.body });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ results: [{ id: "pulse-9", content: "c", _score: 0.5 }] }),
      };
    };

    const client = new FlairHttpClient({
      url: "http://127.0.0.1:9926/",
      agentId: "pulse",
      keyFile: "/unused",
      fetchImpl,
      now: () => 1_700_000_000_000, // fixed ms timestamp
      uuid: () => "nonce-abc",
      readFile: () => Buffer.from(pkcs8b64),
    });
    return { client, captured, verifyKey: kp.publicKey };
  }

  it("signs search with a verifiable TPS-Ed25519 header over agentId:ts:nonce:METHOD:path", async () => {
    const { client, captured, verifyKey } = await makeClientWithCapture();
    const hits = await client.search("hello", 5);
    expect(hits).toEqual([{ id: "pulse-9", content: "c", createdAt: undefined, score: 0.5 }]);

    const req = captured[0];
    expect(req?.method).toBe("POST");
    expect(req?.url).toBe("http://127.0.0.1:9926/SemanticSearch"); // trailing slash on base dropped
    expect(JSON.parse(req?.body ?? "{}")).toEqual({ agentId: "pulse", q: "hello", limit: 5 });

    const auth = req?.headers.Authorization ?? "";
    expect(auth.startsWith("TPS-Ed25519 ")).toBe(true);
    const [agentId, ts, nonce, sigB64] = auth.slice("TPS-Ed25519 ".length).split(":");
    expect(agentId).toBe("pulse");
    expect(ts).toBe("1700000000000"); // milliseconds, not seconds
    expect(nonce).toBe("nonce-abc");

    const payload = `pulse:1700000000000:nonce-abc:POST:/SemanticSearch`;
    const okSig = await subtle.verify(
      "Ed25519",
      verifyKey,
      Buffer.from(sigB64 ?? "", "base64"),
      new TextEncoder().encode(payload),
    );
    expect(okSig).toBe(true);
  });

  it("write PUTs /Memory/<id> with durability + a derived id", async () => {
    const { client, captured } = await makeClientWithCapture();
    const { id, createdAt } = await client.write("note", { durability: "persistent" });
    // The default id is `agent + a random UUID` (here the injected uuid seam),
    // never a counter and never wall-clock alone (bob#180 round 4).
    expect(id).toBe("pulse-nonce-abc");
    const req = captured[0];
    expect(req?.method).toBe("PUT");
    expect(req?.url).toBe(`http://127.0.0.1:9926/Memory/${id}`);
    const body = JSON.parse(req?.body ?? "{}");
    expect(body.agentId).toBe("pulse");
    expect(body.content).toBe("note");
    expect(body.durability).toBe("persistent");
    expect(createdAt).toBe(body.createdAt);
  });

  it("expands a leading ~/ in keyFile to homedir", async () => {
    const { homedir } = await import("node:os");
    const kp = (await subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pkcs8b64 = Buffer.from(await subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
    let readPath = "";
    const client = new FlairHttpClient({
      url: "http://h",
      agentId: "a",
      keyFile: "~/.flair/keys/a.key",
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
      now: () => 1,
      uuid: () => "n",
      readFile: (p) => {
        readPath = p;
        return Buffer.from(pkcs8b64);
      },
    });
    await client.get("x");
    expect(readPath).toBe(`${homedir()}/.flair/keys/a.key`);
  });

  // Regression for ops-kvz6: `bob flair-pair` writes the private key as PEM
  // PKCS8 (-----BEGIN PRIVATE KEY-----), but loadKey() used to base64-decode
  // the file then subtle.importKey("pkcs8", …), which throws a DataError on
  // PEM. Net: EVERY agent's flair_search/write/get failed to sign. This proves
  // a key in flairPair's ACTUAL on-disk format round-trips through the signer.
  it("signs with a key in `bob flair-pair`'s PEM PKCS8 output format (ops-kvz6)", async () => {
    // Reproduce flair-pair.ts's exact key serialization.
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    // Sanity-check we built the format the bug report names: PEM, ~119B, 3 lines.
    expect(privPem.startsWith("-----BEGIN PRIVATE KEY-----")).toBe(true);
    expect(privPem.trim().split("\n").length).toBe(3);

    let captured: Record<string, string> = {};
    const client = new FlairHttpClient({
      url: "http://127.0.0.1:9926",
      agentId: "rivet",
      keyFile: "/unused",
      fetchImpl: async (_url, init) => {
        captured = init.headers;
        return { ok: true, status: 200, text: async () => "{}" };
      },
      now: () => 1_700_000_000_000,
      uuid: () => "nonce-pem",
      readFile: () => Buffer.from(privPem), // the PEM the cap-flair client used to choke on
    });

    // Before the fix this throws ("Invalid keyData") instead of signing.
    await client.get("rivet-1");

    const auth = captured.Authorization ?? "";
    expect(auth.startsWith("TPS-Ed25519 ")).toBe(true);
    const [agentId, ts, nonce, sigB64] = auth.slice("TPS-Ed25519 ".length).split(":");
    expect(agentId).toBe("rivet");
    expect(ts).toBe("1700000000000");
    expect(nonce).toBe("nonce-pem");

    // The signature must verify against the PEM key's matching public key.
    const spki = publicKey.export({ format: "der", type: "spki" });
    const verifyKey = await subtle.importKey("spki", spki, { name: "Ed25519" }, false, ["verify"]);
    const payload = `rivet:1700000000000:nonce-pem:GET:/Memory/rivet-1`;
    const ok = await subtle.verify(
      "Ed25519",
      verifyKey,
      Buffer.from(sigB64 ?? "", "base64"),
      new TextEncoder().encode(payload),
    );
    expect(ok).toBe(true);
  });
});

// ── Presence beat (POST /Presence) + agent record read (GET /Agent/<name>) ─────
//
// These tests prove the presence capability's wire protocol against a Flair
// store (using a real Ed25519 key so the TPS-Ed25519 signature verifies):
//   1. a liveness-only beat sends an EMPTY body — the assertion that the beacon
//      can't erase a busy stamp.
//   2. a busy beat sends exactly { activity, currentTask } — no other keys, so
//      no prompt/model/tool text can ride along.
//   3. an idle beat sends { activity: "idle", currentTask: null } — the
//      explicit null CLEARS the running task on the server (the prior
//      behavior dropped it, so the roster stayed "busy").
//   4. the request is signed with a MILLISECOND ts (the 1000x trap, named here).
//   5. agentGet GETs /Agent/<name> and surfaces a 404 as null.

async function makePresenceClient() {
  const kp = (await subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const pkcs8b64 = Buffer.from(await subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
  type Cap = {
    url: string;
    method: string;
    body?: string;
    headers: Record<string, string>;
  };
  const captured: Cap[] = [];
  const fetchImpl = async (
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> => {
    if (url.includes("/Agent/")) {
      // Simulate Flair returning 404 for an unregistered agent so the
      // agentGet null-on-404 path is exercised.
      captured.push({ url, method: init.method, body: init.body, headers: init.headers });
      return { ok: false, status: 404, text: async () => "not found" };
    }
    captured.push({ url, method: init.method, body: init.body, headers: init.headers });
    return { ok: true, status: 200, text: async () => "{}" };
  };
  const client = new FlairHttpClient({
    url: "http://127.0.0.1:9926",
    agentId: "pulse",
    keyFile: "/unused",
    fetchImpl,
    now: () => 1_700_000_000_000,
    uuid: () => "nonce-presence",
    readFile: () => pkcs8b64,
  });
  return { client, captured, verifyKey: kp.publicKey };
}

describe("FlairHttpClient.presenceBeat — POST /Presence (metadata only)", () => {
  it("a liveness-only beat sends an empty body (no activity/currentTask keys)", async () => {
    const { client, captured } = await makePresenceClient();
    await client.presenceBeat({});
    expect(captured[0]?.method).toBe("POST");
    expect(captured[0]?.url).toBe("http://127.0.0.1:9926/Presence");
    // The load-bearing assertion: an empty body means the server preserves
    // the prior activity stamp (natural presence) — the beacon can't erase busy.
    expect(captured[0]?.body).toBe("{}");
  });

  it("a busy beat sends exactly {activity, currentTask} — no other keys", async () => {
    const { client, captured } = await makePresenceClient();
    await client.presenceBeat({ activity: "coding", currentTask: "mail from flint" });
    const body = JSON.parse(captured[0]?.body ?? "{}");
    expect(body).toEqual({ activity: "coding", currentTask: "mail from flint" });
    // exactly two keys — no prompt/model/tool text has a field to hide in
    expect(Object.keys(body).sort()).toEqual(["activity", "currentTask"]);
  });

  it("an idle beat sends {activity:'idle', currentTask:null} — explicit null clears the task", async () => {
    const { client, captured } = await makePresenceClient();
    await client.presenceBeat({ activity: "idle", currentTask: null });
    const body = JSON.parse(captured[0]?.body ?? "{}");
    // The explicit null is SENT so the server clears the running currentTask;
    // it is NOT omitted (the prior behavior dropped it and left the roster "busy").
    expect(body).toEqual({ activity: "idle", currentTask: null });
    expect(body.currentTask).toBeNull();
  });

  it("an empty-string currentTask is sent as-is (it was passed)", async () => {
    const { client, captured } = await makePresenceClient();
    await client.presenceBeat({ activity: "debugging", currentTask: "" });
    const body = JSON.parse(captured[0]?.body ?? "{}");
    // A passed value (even "") is sent; only an absent key is omitted.
    expect(body).toEqual({ activity: "debugging", currentTask: "" });
  });

  // The 1000x trap: ts MUST be in milliseconds. A seconds value signs a
  // payload the server rejects (401). This test asserts the timestamp is the
  // full millisecond value AND the signature verifies over it.
  it("signs with a MILLIsecond timestamp (the 1000x trap) that verifies", async () => {
    const { client, captured, verifyKey } = await makePresenceClient();
    await client.presenceBeat({ activity: "planning", currentTask: "cron daily-brief" });
    const auth = captured[0]?.headers.Authorization ?? "";
    expect(auth.startsWith("TPS-Ed25519 ")).toBe(true);
    const [agentId, ts, nonce, sigB64] = auth.slice("TPS-Ed25519 ".length).split(":");
    expect(agentId).toBe("pulse");
    expect(ts).toBe("1700000000000"); // 13 digits = ms, not 10-digit seconds
    expect(Number(ts) > 1_000_000_000_000).toBe(true); // > a trillion: impossible for seconds
    expect(nonce).toBe("nonce-presence");
    const payload = "pulse:1700000000000:nonce-presence:POST:/Presence";
    const ok = await subtle.verify(
      "Ed25519",
      verifyKey,
      Buffer.from(sigB64 ?? "", "base64"),
      new TextEncoder().encode(payload),
    );
    expect(ok).toBe(true);
  });
});

describe("FlairHttpClient.agentGet — GET /Agent/<name>", () => {
  it("GETs /Agent/<name> and surfaces a 404 as null", async () => {
    const { client, captured } = await makePresenceClient();
    const got = await client.agentGet("pulse");
    expect(captured[0]?.method).toBe("GET");
    expect(captured[0]?.url).toBe("http://127.0.0.1:9926/Agent/pulse");
    expect(got).toBeNull();
  });

  it("signs the GET /Agent/<name> request with a ms timestamp that verifies", async () => {
    const { client, captured, verifyKey } = await makePresenceClient();
    // Use a name the fake fetch returns 200 for (anything not /Agent/ in the
    // helper, but agentGet always hits /Agent/ → 404 → null; still signed).
    await client.agentGet("flint");
    const auth = captured[0]?.headers.Authorization ?? "";
    const ts = auth.slice("TPS-Ed25519 ".length).split(":")[1];
    expect(ts).toBe("1700000000000");
    const payload = "pulse:1700000000000:nonce-presence:GET:/Agent/flint";
    const ok = await subtle.verify(
      "Ed25519",
      verifyKey,
      Buffer.from(auth.slice("TPS-Ed25519 ".length).split(":")[3] ?? "", "base64"),
      new TextEncoder().encode(payload),
    );
    expect(ok).toBe(true);
  });
});

describe("FlairHttpClient — record ids are unique per write (bob#180 round 4)", () => {
  it("two writes in the SAME millisecond get distinct ids (never wall-clock alone)", async () => {
    const kp = generateKeyPairSync("ed25519");
    const pkcs8 = kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const client = new FlairHttpClient({
      url: "http://127.0.0.1:9926/",
      agentId: "jarvis",
      keyFile: "/unused",
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
      now: () => 1_700_000_000_000, // FIXED clock
      uuid: (() => {
        let i = 0;
        return () => `u${++i}`;
      })(),
      readFile: () => Buffer.from(pkcs8),
    });
    const a = await client.write("the audit record", { id: "orgevent-evt-1" });
    const b = await client.write("the memory it audits");
    const c = await client.write("another memory");
    expect(a.id).toBe("orgevent-evt-1"); // explicit id honoured
    expect(b.id).not.toBe(a.id);
    expect(c.id).not.toBe(b.id); // same fixed clock → still distinct
  });

  it("TWO PROCESSES with the SAME agentId write distinct records, and BOTH remain readable", async () => {
    // Two fresh clients = two processes: neither shares the other's state. Both
    // start from the same agentId and the same clock; ids must still differ, or
    // A's first record is overwritten by B's first (bob#180 round 4).
    const kp = generateKeyPairSync("ed25519");
    const pkcs8 = kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const store = new Map<string, string>(); // the fake Flair's Memory store
    const mk = () =>
      new FlairHttpClient({
        url: "http://127.0.0.1:9926/",
        agentId: "jarvis",
        keyFile: "/unused",
        now: () => 1_700_000_000_000, // SAME fixed clock in both
        fetchImpl: async (u, i) => {
          const url = String(u);
          if ((i?.method ?? "GET") === "PUT") {
            const id = decodeURIComponent(url.split("/Memory/")[1] ?? "");
            store.set(id, String(i?.body ?? ""));
            return { ok: true, status: 200, text: async () => "{}" };
          }
          const id = decodeURIComponent(url.split("/Memory/")[1] ?? "");
          const body = store.get(id);
          return {
            ok: body !== undefined,
            status: body !== undefined ? 200 : 404,
            text: async () => body ?? "{}",
          };
        },
        readFile: () => Buffer.from(pkcs8),
      });
    const a = mk();
    const b = mk(); // a second "process"
    const wa = await a.write("A's memory");
    const wb = await b.write("B's memory");
    expect(wa.id).not.toBe(wb.id); // NOT a deterministic collision
    expect((await a.get(wa.id))?.content).toBe("A's memory"); // both remain readable
    expect((await b.get(wb.id))?.content).toBe("B's memory");
    expect(store.size).toBe(2);
  });
});

describe("what the reading tools show with private_memories (#609)", () => {
  const OWNER_DM: TurnOrigin = { kind: "discord", channelId: "111", owner: true };
  const CHANNEL_TURN: TurnOrigin = { kind: "discord", channelId: "222", guildId: "333" };
  const OFFICE = '{"v":1,"via":"channel","author":"unknown","label":"office"}';
  const IN_DM = '{"v":1,"via":"dm","author":"owner","label":"office"}';
  const BY_MAIL = '{"v":1,"via":"mail","author":"unknown","label":"office"}';
  const row = (id: string, source?: string, over: object = {}) => ({
    ...{ id, agentId: "agent-a", content: `text of ${id}`, durability: "standard" },
    ...{ visibility: "private", createdAt: "2026-12-26T10:00:00.000Z", source, ...over },
  });

  // The real client over a fetch that answers from `rows` and keeps each request. Search preserves
  // input order, assigns a numeric score and skips fixture rows with a defined `validTo`. Lists are
  // newest first.
  function flair(rows: Array<Record<string, unknown>>, origin: unknown, options: object = {}) {
    const time = (one: Record<string, unknown>) => `${one.createdAt} ${one.id}`;
    const hits = rows
      .filter((one) => one.validTo === undefined)
      .map((one) => ({ _score: 0.5, ...one }));
    const newest = [...rows].sort((a, b) => (time(a) < time(b) ? 1 : -1));
    const pi = new FakePi();
    const requests: string[] = [];
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const client = new FlairHttpClient({
      ...{ url: "http://127.0.0.1:9926", agentId: "agent-a", keyFile: "/unused" },
      readFile: () => Buffer.from(pem),
      fetchImpl: async (url, init) => {
        const { pathname, search } = new URL(url);
        requests.push(`${init.method} ${pathname}${search} ${init.body ?? ""}`.trim());
        const [, from = "0", to] = /limit\((?:(\d+),)?(\d+)\)/.exec(search) ?? [];
        const id = pathname.replace("/Memory/", "");
        const answer =
          pathname === "/SemanticSearch"
            ? { results: hits.slice(0, JSON.parse(String(init.body)).limit) }
            : id === ""
              ? newest.slice(Number(from), Number(to))
              : rows.find((one) => one.id === id);
        const status = answer === undefined ? 404 : 200;
        return { ok: status === 200, status, text: async () => JSON.stringify(answer ?? {}) };
      },
    });
    const wiring = { privateMemories: true, agentId: "agent-a", readOrigin: () => origin };
    wireFlairCapability({ pi, client, log: () => {}, ...(wiring as object), ...options });
    return { pi, requests };
  }

  it("flair_search asks for 25 whatever the limit, leaves rows out, then cuts to the limit", async () => {
    const hidden = Array.from({ length: 22 }, (_, i) => row(`secret-${i}`, IN_DM));
    const old = row("old", undefined, { visibility: "shared" });
    const rows = [...hidden, row("a", OFFICE), row("b", OFFICE), old, row("c", OFFICE)];
    const { pi, requests } = flair(rows, CHANNEL_TURN);
    expect(await pi.call("flair_search", { query: "q", limit: 2 })).toBe(
      "[0.500] 2026-12-26 a (from: a channel): text of a\n[0.500] 2026-12-26 b (from: a channel): text of b",
    );
    // The 26th row, c, is past what bob asks for.
    const all = await pi.call("flair_search", { query: "q", limit: 10 });
    expect(all.split("\n").map((line) => line.split(" ")[2])).toEqual(["a", "b", "old:"]);
    expect(await pi.call("flair_search", { query: "q" })).toBe(all);
    const asked = 'POST /SemanticSearch {"agentId":"agent-a","q":"q","limit":25}';
    expect(requests).toEqual([asked, asked, asked]);
  });

  it.each([
    ["on", {}, 25, 10],
    ["absent", { privateMemories: undefined }, 5, 25],
    ["false", { privateMemories: false }, 5, 25],
  ])(
    "flair_search through pi, setting %s: the first five, or the number that the model asks for, from one on",
    async (_name, options, asked, most) => {
      const rows = Array.from({ length: 30 }, (_, i) => row(`m${i}`, OFFICE));
      const { pi, requests } = flair(rows, CHANNEL_TURN, options);
      const search = async (limit: object) => {
        const { result, isError } = await callThroughPi(pi, "flair_search", {
          query: "q",
          ...limit,
        });
        const [{ text } = { text: "" }] = result.content as Array<{ text: string }>;
        return isError ? "refused" : text.split("\n").map((line) => /m\d+/.exec(line)?.[0]);
      };
      expect(await search({})).toEqual(["m0", "m1", "m2", "m3", "m4"]);
      expect(requests).toEqual([
        `POST /SemanticSearch {"agentId":"agent-a","q":"q","limit":${asked}}`,
      ]);
      expect(await search({ limit: 1 })).toEqual(["m0"]);
      expect(await search({ limit: most })).toHaveLength(most);
      for (const limit of [-1, 0, most + 1]) expect(await search({ limit })).toBe("refused");
      expect(requests).toHaveLength(3);
    },
  );

  it("flair_search gives at most 10: with 15 of 25 left out it is as full as with none", async () => {
    for (const hidden of [0, 15, 16]) {
      const rows = Array.from({ length: 25 }, (_, i) => row(`m${i}`, i < hidden ? IN_DM : OFFICE));
      const { pi } = flair(rows, CHANNEL_TURN);
      for (const limit of [10, 11, 25]) {
        const lines = (await pi.call("flair_search", { query: "q", limit })).split("\n");
        expect(lines).toHaveLength(hidden === 16 ? 9 : 10);
      }
    }
  });

  it("flair_search: hits that do not fit are counted without those left out", async () => {
    const long = Array.from({ length: 10 }, (_, i) =>
      row(`${"x".repeat(400)}-${i}`, i < 9 ? OFFICE : IN_DM, { content: "y".repeat(500) }),
    );
    const { pi } = flair(long, CHANNEL_TURN);
    expect(await pi.call("flair_search", { query: "q", limit: 10 })).toStartWith(
      "flair_search: 9 results do not fit",
    );
  });

  it("flair_search: a hit that is cut stays within 6000 characters with where it came from; flair_get has the full content", async () => {
    const content = "y".repeat(9_000);
    const { pi } = flair([row("secret-1", IN_DM), row("a", OFFICE, { content })], CHANNEL_TURN);
    const text = await pi.call("flair_search", { query: "q" });
    const [, header, shown = "", marker] = /^(.*?: a channel\): )(y+)(.*)$/.exec(text) ?? [];
    expect(header).toBe("[0.500] 2026-12-26 a (from: a channel): ");
    expect(marker).toBe(
      `… [cut: showing ${shown.length} of 9000 characters; flair_get a reads the whole record]`,
    );
    expect(text).toHaveLength(6_000);
    expect(JSON.parse(await pi.call("flair_get", { id: "a" }))).toMatchObject({ content });
  });

  it("flair_list pages as Flair does and leaves rows out inside the page: one can be empty while more is true", async () => {
    const at = (minute: number) => ({ createdAt: `2026-12-26T10:0${minute}:00.000Z` });
    const rows = [
      row("a", OFFICE, { ...at(5), subject: "s", durability: "permanent" }),
      ...[row("secret-1", BY_MAIL, at(4)), row("secret-2", IN_DM, at(3))],
      row("secret-3", IN_DM, at(2)),
      row("b", undefined, { ...at(1), visibility: "shared" }),
    ];
    const { pi, requests } = flair(rows, CHANNEL_TURN);
    const page = (offset: number, source?: string) =>
      pi.call("flair_list", { limit: 2, offset, ...(source ? { source } : {}) });
    const first =
      "a 2026-12-26T10:05:00.000Z permanent (from: a channel) subject=s text of a\nmore: true";
    expect(await page(0)).toBe(first);
    expect(await page(0, "agent-a")).toBe(first);
    expect(await page(2)).toBe("more: true");
    expect(await page(2, "agent-a")).toBe("more: true");
    expect(await page(4)).toBe("b 2026-12-26T10:01:00.000Z standard text of b\nmore: false");
    expect(requests.map((request) => request.split("&").at(-1))).toEqual([
      ...["limit(3)", "limit(3)", "limit(2,5)", "limit(2,5)", "limit(4,7)"],
    ]);
  });

  // The complete result of a call through pi.
  const answer = async (pi: FakePi, name: string, args: Record<string, unknown>) => {
    const { result, isError } = await callThroughPi(pi, name, args);
    return { result, isError };
  };
  const complete = (text: string) => ({
    result: { content: [{ type: "text", text }], details: {} },
    isError: false,
  });

  it("the complete results: flair_get's for a memory that it leaves out and for an id that no memory has, flair_search's and flair_list's with and without memories to leave out", async () => {
    const hidden = [row("secret-1", IN_DM), row("secret-2", BY_MAIL)];
    const { pi } = flair(hidden, CHANNEL_TURN);
    for (const id of ["secret-1", "secret-2", "nobody"])
      expect(await answer(pi, "flair_get", { id })).toEqual(complete("(not found)"));
    const seen = row("a", OFFICE);
    const line = "2026-12-26T10:00:00.000Z standard (from: a channel) text of a\n";
    for (const [rows, found, listed] of [
      [[], "(no memories found)", ""],
      [[seen], "[0.500] 2026-12-26 a (from: a channel): text of a", `a ${line}`],
    ] as const)
      for (const others of [[], hidden]) {
        const { pi } = flair([...others, ...rows], CHANNEL_TURN);
        const search = await answer(pi, "flair_search", { query: "q" });
        expect(search).toEqual(complete(found));
        for (const args of [{}, { source: "agent-a" }]) {
          const list = await answer(pi, "flair_list", args);
          expect(list).toEqual(complete(`${listed}more: false`));
        }
      }
  });

  it("an own shared memory whose source bob does not recognize is left out in a channel, one with no source or a null one is not; the owner's direct message shows all four", async () => {
    const shared = { visibility: "shared" };
    const rows = [
      row("seeded", "seed", shared),
      row("plain", undefined, shared),
      row("null", undefined, { ...shared, source: null }),
      row("empty", "", shared),
    ];
    for (const [origin, ids] of [
      [CHANNEL_TURN, ["plain", "null"]],
      [OWNER_DM, ["seeded", "plain", "null", "empty"]],
    ] as const) {
      const { pi } = flair(rows, origin);
      const hits = ids.map((id) => `[0.500] 2026-12-26 ${id}: text of ${id}`);
      expect(await answer(pi, "flair_search", { query: "q" })).toEqual(complete(hits.join("\n")));
      const lines = ids.map((id) => `${id} 2026-12-26T10:00:00.000Z standard text of ${id}\n`);
      for (const args of [{}, { source: "agent-a" }])
        expect(await answer(pi, "flair_list", args)).toEqual(
          complete(`${lines.join("")}more: false`),
        );
      for (const id of ["seeded", "plain", "null", "empty"] as const) {
        const record = JSON.stringify(row(id, undefined, shared));
        const shown = (ids as readonly string[]).includes(id);
        const got = await answer(pi, "flair_get", { id });
        expect(got).toEqual(complete(shown ? record : "(not found)"));
      }
    }
  });

  const LONG = {
    ...{ contentHash: "h", embedding: [1], supersedes: "secret-1", derivedFrom: ["secret-2"] },
    ...{ parentId: "secret-3", metadata: "{}", provenance: "{}", instanceToken: "t" },
    ...{ updatedAt: "2026-12-27T10:00:00.000Z", validTo: "2026-12-27T10:00:00.000Z" },
    ...{ retrievalCount: 3, sessionId: "s", newField: "n" },
  };

  it("flair_get shows the fields it names, and where the memory came from in words", async () => {
    const shown = {
      ...{ id: "a", agentId: "agent-a", content: "text of a", subject: "s", summary: "short" },
      ...{ trigger: "when", type: "note", tags: ["t"], durability: "standard" },
      ...{ visibility: "private", createdAt: "2026-12-26T10:00:00.000Z" },
      ...{ expiresAt: "2027-01-01T00:00:00.000Z", _safetyFlags: ["f"] },
    };
    const get = async (origin: TurnOrigin, source: string) => {
      // The predecessor is hidden from the channel and visible to the owner.
      const rows = [{ ...LONG, ...shown, source }, row("secret-1", IN_DM)];
      const { pi } = flair(rows, origin);
      return answer(pi, "flair_get", { id: "a" });
    };
    const shows = (from: object) => complete(JSON.stringify({ ...shown, ...from }));
    expect(await get(CHANNEL_TURN, OFFICE)).toEqual(shows({ from: "a channel" }));
    const byOwner = { from: "the owner, in a direct message" };
    expect(await get(OWNER_DM, IN_DM)).toEqual(shows(byOwner));
    expect(await get(OWNER_DM, "seed")).toEqual(shows({}));
  });

  it("another agent's memory is shown in a channel too, without where it came from", async () => {
    const theirs = row("t", IN_DM, { agentId: "agent-b", visibility: "shared" });
    const { pi } = flair([theirs], CHANNEL_TURN);
    expect(await pi.call("flair_search", { query: "q" })).toBe("[0.500] 2026-12-26 t: text of t");
    expect(await pi.call("flair_list", { source: "agent-b" })).toBe(
      "t 2026-12-26T10:00:00.000Z standard text of t\nmore: false",
    );
    const { source: _source, ...shown } = theirs;
    expect(await pi.call("flair_get", { id: "t" })).toBe(JSON.stringify(shown));
  });

  it("without an origin reader, with one that throws, or without the agent's id, no tool shows a channel turn a memory from a direct message", async () => {
    const calls = [
      ["flair_search", { query: "q" }, "(no memories found)"],
      ["flair_list", {}, "more: false"],
      ["flair_get", { id: "secret-1" }, "(not found)"],
    ] as const;
    const broken = () => {
      throw new Error("no origin");
    };
    for (const [tool, args, answer] of calls) {
      for (const missing of [{ readOrigin: undefined }, { agentId: undefined }]) {
        const { pi } = flair([row("secret-1", IN_DM)], CHANNEL_TURN, missing);
        expect(await pi.call(tool, args)).toBe(answer);
      }
      const failing = flair([row("secret-1", IN_DM)], undefined, { readOrigin: broken });
      await expect(failing.pi.call(tool, args)).rejects.toThrow("no origin");
    }
  });

  it.each([
    ["absent", { privateMemories: undefined }],
    ["false", { privateMemories: false }],
  ])(
    "setting %s: no additional turn-based filtering, and the descriptions name no turn",
    async (_name, off) => {
      const rows = [
        row("d", IN_DM, { ...LONG, createdAt: "2026-12-26T09:00:00.000Z" }),
        row("a", IN_DM, { createdAt: "2026-12-26T12:00:00.000Z" }),
        row("b", BY_MAIL, { createdAt: "2026-12-26T11:00:00.000Z" }),
        row("c"),
      ];
      const { pi, requests } = flair(rows, CHANNEL_TURN, off);
      expect(await pi.call("flair_search", { query: "q", limit: 2 })).toBe(
        "[0.500] 2026-12-26 a: text of a\n[0.500] 2026-12-26 b: text of b",
      );
      expect(await pi.call("flair_list", { limit: 2 })).toBe(
        "a 2026-12-26T12:00:00.000Z standard text of a\nb 2026-12-26T11:00:00.000Z standard text of b\nmore: true",
      );
      expect(await pi.call("flair_get", { id: "d" })).toBe(JSON.stringify(rows[0]));
      expect(requests).toEqual([
        'POST /SemanticSearch {"agentId":"agent-a","q":"q","limit":2}',
        "GET /Memory/?agentId=agent-a&sort(-createdAt,-id)&limit(3)",
        "GET /Memory/d",
      ]);
      expect(told(pi)).toEqual({
        flair_search: SEARCH,
        flair_get: GET,
        flair_list: LIST,
        limit: { maximum: 25, description: "How many memories to return (1-25, default 5)." },
      });
    },
  );

  const SEARCH =
    "Semantic search over your own long-term memory. Use it to recall facts, decisions, and context from past sessions before answering. A hit stays whole when it fits its share; each hit's share is computed after reserving room for its cut marker, so some of the 6000-code-point result budget can go unused. A cut hit names flair_get <id> for the whole record; when the full rendering exceeds the budget and the headers, newlines and markers alone do not fit, the tool returns an error asking for a smaller limit.";
  const GET = "Fetch a single memory by its id (e.g. one returned by flair_search).";
  const LIST =
    "List memories, sorted by stored createdAt and then id, both descending; one line per memory, then `more`. Without `source`, or with your own id, flair_list lists your own memories, private ones included; with another agent's id it lists that agent's shared memories. Use flair_search for topic recall.";
  const told = (pi: FakePi) => {
    const search = pi.tools.get("flair_search") as unknown as {
      parameters: { properties: { limit: { maximum: number; description: string } } };
    };
    const { maximum, description } = search.parameters.properties.limit;
    const names = ["flair_search", "flair_get", "flair_list"];
    const texts = names.map((name) => [name, pi.tools.get(name)?.description]);
    return { ...Object.fromEntries(texts), limit: { maximum, description } };
  };

  it("the descriptions say what is left out where", () => {
    const leftOut =
      " In a channel or a job, your own memories marked as from direct messages, mail or the microphone are left out, and so are your private ones that do not say where they came from.";
    const search = SEARCH.replace(
      "your own long-term memory",
      "your own memories and other agents' memories that Flair returns",
    )
      .replace("the whole record", "the full content")
      .replace("the tool returns an error asking", "the tool returns a message asking");
    const list = LIST.replace("shared memories", "memories that are not private");
    expect(told(flair([], CHANNEL_TURN).pi)).toEqual({
      flair_search: search + leftOut,
      flair_get: GET + leftOut,
      flair_list: `${list + leftOut} So a page can be short or empty while \`more\` is true.`,
      limit: { maximum: 10, description: "How many memories to return (1-10, default 5)." },
    });
  });
});

describe("flair_write with private_memories (#600)", () => {
  const CONFIG = { url: "http://127.0.0.1:9926", agentId: "agent-a", keyFile: "/unused" };
  const GUILD_TURN: TurnOrigin = { kind: "discord", channelId: "111", guildId: "222" };
  const CRON_TURN: TurnOrigin = { kind: "cron", job: "brief" };

  type WithProperties = { parameters: { properties: Record<string, { description?: string }> } };

  // The real client, signing over a fake fetch that records every request.
  function wired(options: {
    privateMemories?: boolean;
    readOrigin?: () => unknown;
    status?: number;
  }) {
    const pi = new FakePi();
    const requests: Array<{ method: string; body: string }> = [];
    const { status = 200, ...wiring } = options;
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const client = new FlairHttpClient({
      ...CONFIG,
      now: () => 1_700_000_000_000,
      uuid: () => "u1",
      readFile: () => Buffer.from(pem),
      fetchImpl: async (_url, init) => {
        requests.push({ method: init.method, body: String(init.body) });
        return { ok: status === 200, status, text: async () => "{}" };
      },
    });
    wireFlairCapability({ pi, client, log: () => {}, ...(wiring as object) });
    return { pi, requests };
  }
  const on = (origin: unknown) => wired({ privateMemories: true, readOrigin: () => origin });
  const keys = (pi: FakePi) =>
    Object.keys((pi.tools.get("flair_write") as WithProperties).parameters.properties);

  it.each([
    ["absent", {}],
    ["false", { privateMemories: false, readOrigin: () => GUILD_TURN }],
  ])("setting %s: the tool, the request body and the answer have no visibility", async (_n, o) => {
    const { pi, requests } = wired(o);
    const tool = pi.tools.get("flair_write");
    expect(tool?.description).toBe(
      "Store a durable memory worth remembering across sessions. Prefer persistent/permanent for stable facts; standard for working notes.",
    );
    expect(keys(pi)).toEqual(["content", "durability", "supersedes"]);
    expect((tool as WithProperties).parameters.properties.supersedes?.description).toBe(
      "Id of an existing memory this one replaces.",
    );
    expect(tool?.prepareArguments).toBeUndefined();
    const args = { content: "a fact", durability: "persistent", supersedes: "old" };
    expect(await pi.call("flair_write", { ...args, share: true })).toBe("stored memory agent-a-u1");
    expect(requests).toEqual([
      {
        method: "PUT",
        body: '{"id":"agent-a-u1","agentId":"agent-a","content":"a fact","durability":"persistent","createdAt":"2023-11-14T22:13:20.000Z","supersedes":"old"}',
      },
    ]);
  });

  it("setting on: the tool has a share parameter and says what private and shared mean", () => {
    const { pi } = on(GUILD_TURN);
    expect(keys(pi)).toEqual(["content", "durability", "supersedes", "share"]);
    expect(pi.tools.get("flair_write")?.description).toContain(
      "A memory is private by default: only you and a Flair admin can read it. Every agent of the office can read one stored with share: true.",
    );
    const parameters = JSON.stringify(pi.tools.get("flair_write")?.parameters);
    expect(parameters).toContain(
      "If that one is shared, it stays shared: the other agents may still be able to list it and read it by its id.",
    );
    expect(parameters).toContain(
      "Refused with durability ephemeral, and in a turn that came from a direct message",
    );
  });

  it.each([undefined, "permanent", "persistent", "standard", "ephemeral"])(
    "stores a memory of durability %p privately by default, also in a direct message",
    async (durability) => {
      for (const origin of [GUILD_TURN, { kind: "discord", channelId: "111" }, undefined]) {
        for (const share of [undefined, false]) {
          const { pi, requests } = on(origin);
          const args = { content: "a fact", durability, share, supersedes: "old" };
          expect(await pi.call("flair_write", args)).toBe("stored memory agent-a-u1 (private)");
          expect(requests).toHaveLength(1);
          expect(JSON.parse(requests[0]?.body ?? "")).toMatchObject({
            content: "a fact",
            visibility: "private",
            durability: durability ?? "standard",
            supersedes: "old",
          });
        }
      }
    },
  );

  it.each([
    ["a server channel", GUILD_TURN, '"via":"channel","author":"unknown"'],
    ["a scheduled job", CRON_TURN, '"via":"job","author":"self"'],
    ["a run", { kind: "run" }, '"via":"run","author":"self"'],
  ])("share: true in %s stores a shared memory", async (_name, origin, source) => {
    for (const durability of [undefined, "standard", "persistent", "permanent"]) {
      for (const supersedes of [undefined, "old"]) {
        const { pi, requests } = on(origin);
        const args = {
          content: "a fact",
          share: true,
          source: "a claim",
          ...(durability !== undefined ? { durability } : {}),
          ...(supersedes !== undefined ? { supersedes } : {}),
        };
        const outcome = await callThroughPi(pi, "flair_write", args);
        expect(outcome.isError).toBe(false);
        expect(toolText(outcome)).toBe("stored memory agent-a-u1 (shared with the office)");
        expect(requests.map((r) => r.method)).toEqual(["PUT"]);
        const body = JSON.parse(requests[0]?.body ?? "");
        expect([body.content, body.visibility]).toEqual(["a fact", "shared"]);
        expect([body.durability, body.supersedes]).toEqual([durability ?? "standard", supersedes]);
        expect(body.source).toBe(`{"v":1,${source},"label":"office"}`);
      }
    }
  });

  it("a share that is not a boolean is refused before pi converts it, and null counts as left out", async () => {
    for (const share of [1, 0, "1", "true", "TRUE", "false", [true], {}]) {
      const { pi, requests } = on(GUILD_TURN);
      const outcome = await callThroughPi(pi, "flair_write", { content: "a fact", share });
      expect(outcome.isError).toBe(true);
      expect(toolText(outcome)).toContain("share must be true or false");
      expect(requests).toEqual([]);
    }
    const { pi, requests } = on(GUILD_TURN);
    const outcome = await callThroughPi(pi, "flair_write", { content: "a fact", share: null });
    expect(toolText(outcome)).toBe("stored memory agent-a-u1 (private)");
    expect(requests.map((r) => JSON.parse(r.body).visibility)).toEqual(["private"]);
  });

  it.each([400, 403, 409])(
    "Flair refuses the write with %s: an error, and no second request",
    async (status) => {
      for (const share of [true, false]) {
        const { pi, requests } = wired({
          privateMemories: true,
          readOrigin: () => GUILD_TURN,
          status,
        });
        const args = { content: "a fact", share, supersedes: "old" };
        const outcome = await callThroughPi(pi, "flair_write", args);
        expect(outcome.isError).toBe(true);
        expect(toolText(outcome)).toContain(String(status));
        expect(toolText(outcome)).not.toContain("stored memory");
        expect(requests.map((r) => JSON.parse(r.body).visibility)).toEqual([
          share ? "shared" : "private",
        ]);
      }
    },
  );

  it.each([
    ["a DM", { kind: "discord", channelId: "111" }, "a direct message"],
    ["a mail", { kind: "mail", from: "agent-b" }, "a mail"],
    ["the microphone", { kind: "voice" }, "the microphone"],
    ["an unbound turn", undefined, "cannot tell where this turn came from"],
    ["a kind it does not know", { kind: "sms" }, "cannot tell where this turn came from"],
  ])("share: true from %s is refused and stores nothing", async (_name, origin, reason) => {
    const { pi, requests } = on(origin);
    const outcome = await callThroughPi(pi, "flair_write", { content: "a fact", share: true });
    expect(outcome.isError).toBe(true);
    expect(toolText(outcome)).toContain(reason);
    expect(toolText(outcome)).toContain("Nothing was stored");
    expect(requests).toEqual([]);
  });

  it("share: true without an origin reader, or with one that throws, stores nothing", async () => {
    const broken = () => {
      throw new Error("no origin");
    };
    for (const readOrigin of [undefined, broken]) {
      const { pi, requests } = wired({ privateMemories: true, readOrigin });
      await expect(pi.call("flair_write", { content: "a fact", share: true })).rejects.toThrow();
      expect(requests).toEqual([]);
    }
  });

  it("share: true with durability ephemeral is refused with the ways out", async () => {
    const { pi, requests } = on(CRON_TURN);
    const args = { content: "a fact", share: true, durability: "ephemeral" };
    await expect(pi.call("flair_write", args)).rejects.toThrow(
      /an ephemeral memory is always private.*standard, persistent or permanent/,
    );
    expect(requests).toEqual([]);
  });

  it("the config block takes private_memories as true or false only", () => {
    const load = (value: unknown) =>
      loadConfigFromEnv({
        [CONFIG_ENV_VAR]: JSON.stringify({ ...CONFIG, private_memories: value }),
      } as NodeJS.ProcessEnv);
    expect(load(true).private_memories).toBe(true);
    expect(load(false).private_memories).toBe(false);
    expect(() => load("yes")).toThrow("config is invalid");
  });
});
