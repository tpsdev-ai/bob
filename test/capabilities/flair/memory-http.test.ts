import { expect, it } from "bun:test";
import { createServer } from "node:http";
import { FlairHttpClient } from "../../../src/capabilities/flair/client.js";

for (const method of ["GET", "PUT"] as const) {
  for (const failure of ["deadline", "bytes", "oversized 404"] as const) {
    if (method === "PUT" && failure === "oversized 404") continue;
    it(`${method} refuses the HTTP server's ${failure} response`, async () => {
      const timers: ReturnType<typeof setTimeout>[] = [];
      const server = createServer((_req, res) => {
        if (failure === "deadline") {
          timers.push(setTimeout(() => res.end('{"id":"row"}'), 200));
        } else {
          res.writeHead(failure === "oversized 404" ? 404 : 200);
          res.write('{"id":"row","content":"');
          res.end(`${"€".repeat(64)}"}`);
        }
      });
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("missing server port");
        const client = new FlairHttpClient({
          url: `http://127.0.0.1:${address.port}`,
          agentId: "anvil",
          keyFile: "/unused",
          readFile: () => Buffer.alloc(32, 7),
        });
        const bounds = { timeoutMs: failure === "deadline" ? 30 : 1_000, maxResponseBytes: 64 };
        const pending =
          method === "GET"
            ? client.get("row", bounds)
            : client.write("round", { id: "row", ...bounds });
        await expect(pending).rejects.toThrow(
          failure === "deadline"
            ? "flair request timed out"
            : "flair response exceeded the size bound",
        );
      } finally {
        for (const timer of timers) clearTimeout(timer);
        server.closeAllConnections();
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  }
}

it("a 503 response raises an error naming the method, path and status but not the response body", async () => {
  const marker = "distinctive-response-body";
  const server = createServer((_req, res) => {
    res.writeHead(503, { "content-type": "text/plain" });
    res.end(`upstream unavailable ${marker}`);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing server port");
    const client = new FlairHttpClient({
      url: `http://127.0.0.1:${address.port}`,
      agentId: "agent-a",
      keyFile: "/unused",
      readFile: () => Buffer.alloc(32, 7),
    });
    let caught: unknown;
    try {
      await client.get("row");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toBe("flair GET /Memory/row -> 503");
    expect(message).not.toContain(marker);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function withListServer(
  body: () => string,
  run: (
    client: FlairHttpClient,
    requests: Array<{ method: string; url: string }>,
    base: string,
  ) => Promise<void>,
) {
  const requests: Array<{ method: string; url: string }> = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "" });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body());
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing server port");
    const base = `http://127.0.0.1:${address.port}`;
    const client = new FlairHttpClient({
      url: base,
      agentId: "agent-a",
      keyFile: "/unused",
      readFile: () => Buffer.alloc(32, 7),
    });
    await run(client, requests, base);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

it("listOwn sends GET with the encoded since, descending createdAt string sort and page window", async () => {
  await withListServer(
    () => "[]",
    async (client, requests, base) => {
      await client.listOwn({ since: "2026-12-10T00:00:00Z", limit: 3, offset: 2 });
      await client.listOwn({ limit: 3 });
      expect(
        requests.map((request) => ({ method: request.method, url: `${base}${request.url}` })),
      ).toEqual([
        {
          method: "GET",
          url: `${base}/Memory/?agentId=agent-a&createdAt=ge=2026-12-10T00%3A00%3A00.000Z&sort(-createdAt,-id)&limit(2,6)`,
        },
        {
          method: "GET",
          url: `${base}/Memory/?agentId=agent-a&sort(-createdAt,-id)&limit(4)`,
        },
      ]);
    },
  );
});

it("listOwn sends the same since bound for the supplied timestamp forms", async () => {
  await withListServer(
    () => "[]",
    async (client, requests, base) => {
      await client.listOwn({ since: "2026-12-10T00:00:00Z", limit: 1 });
      await client.listOwn({ since: "2026-12-10T00:00:00.000Z", limit: 1 });
      await client.listOwn({ since: "2026-12-09T16:00:00-08:00", limit: 1 });
      const encoded = `${base}/Memory/?agentId=agent-a&createdAt=ge=2026-12-10T00%3A00%3A00.000Z&sort(-createdAt,-id)&limit(2)`;
      expect(requests.map((request) => `${base}${request.url}`)).toEqual([
        encoded,
        encoded,
        encoded,
      ]);
    },
  );
});

it("listOwn rejects an empty or unparseable since without a request", async () => {
  await withListServer(
    () => "[]",
    async (client, requests) => {
      await expect(client.listOwn({ since: "", limit: 1 })).rejects.toThrow(
        "since must be a non-empty ISO-8601 time",
      );
      await expect(client.listOwn({ since: "not-a-date", limit: 1 })).rejects.toThrow(
        "since is not a valid ISO-8601 time",
      );
      expect(requests).toEqual([]);
    },
  );
});

it("listOwn refuses a page carrying rows with a missing or nonmatching agentId, naming the count", async () => {
  const rows = [
    {
      id: "foreign-1",
      agentId: "agent-b",
      content: "theirs",
      createdAt: "2026-12-03T00:00:00.000Z",
    },
    {
      id: "own-private",
      agentId: "agent-a",
      visibility: "private",
      content: "mine",
      createdAt: "2026-12-02T00:00:00.000Z",
    },
    {
      id: "ownerless-1",
      content: "no owner",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  ];
  await withListServer(
    () => JSON.stringify(rows),
    async (client) => {
      await expect(client.listOwn({ limit: 5 })).rejects.toThrow(
        "flair returned 2 row(s) with a missing or nonmatching agentId for an own listing",
      );
    },
  );
});

for (const [label, rows] of [
  [
    "an ownerless row alone",
    [{ id: "ownerless-1", content: "no owner", createdAt: "2026-12-01T00:00:00.000Z" }],
  ],
  [
    "an own row and an ownerless lookahead row",
    [
      { id: "own-1", agentId: "agent-a", content: "mine", createdAt: "2026-12-02T00:00:00.000Z" },
      { id: "ownerless-1", content: "no owner", createdAt: "2026-12-01T00:00:00.000Z" },
    ],
  ],
] as const) {
  it(`listOwn refuses a one-row page with ${label}`, async () => {
    await withListServer(
      () => JSON.stringify(rows),
      async (client) => {
        await expect(client.listOwn({ limit: 1 })).rejects.toThrow(
          new Error(
            "flair returned 1 row(s) with a missing or nonmatching agentId for an own listing",
          ),
        );
      },
    );
  });
}

it("listOwn refuses a one-row page whose lookahead row has a nonmatching agentId", async () => {
  const rows = [
    { id: "own-1", agentId: "agent-a", content: "mine", createdAt: "2026-12-02T00:00:00.000Z" },
    {
      id: "foreign-1",
      agentId: "agent-b",
      content: "theirs",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  ];
  await withListServer(
    () => JSON.stringify(rows),
    async (client) => {
      await expect(client.listOwn({ limit: 1 })).rejects.toThrow(
        new Error(
          "flair returned 1 row(s) with a missing or nonmatching agentId for an own listing",
        ),
      );
    },
  );
});

it("listBySource sends GET for the source with the page plus one window and reports page, drop and more", async () => {
  // The private row is deliberate overdelivery to exercise the client filter.
  const rows = [
    {
      id: "kept-a",
      agentId: "agent-b",
      visibility: "shared",
      createdAt: "2026-12-03T00:00:00.000Z",
      durability: "standard",
      content: "A",
    },
    {
      id: "private-b",
      agentId: "agent-b",
      visibility: "private",
      createdAt: "2026-12-02T00:00:00.000Z",
      durability: "standard",
      content: "P",
    },
    {
      id: "kept-c",
      agentId: "agent-b",
      visibility: "shared",
      createdAt: "2026-12-01T00:00:00.000Z",
      durability: "standard",
      content: "C",
    },
  ];
  const captured: Array<{ method: string; url: string; authorization: string }> = [];
  const server = createServer((req, res) => {
    captured.push({
      method: req.method ?? "",
      url: req.url ?? "",
      authorization: req.headers.authorization ?? "",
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
    const client = new FlairHttpClient({
      url: `http://127.0.0.1:${address.port}`,
      agentId: "agent-a",
      keyFile: "/unused",
      readFile: () => Buffer.alloc(32, 7),
    });
    let reads = 0;
    let current = 2;
    const pending = client.listBySource("agent-b", {
      since: "2026-11-30T16:00:00-08:00",
      get limit() {
        reads++;
        return current;
      },
    });
    current = 3;
    const listing = await pending;
    expect(reads).toBe(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.method).toBe("GET");
    expect(captured[0]?.url).toBe(
      "/Memory/?agentId=agent-b&createdAt=ge=2026-12-01T00%3A00%3A00.000Z&sort(-createdAt,-id)&limit(3)",
    );
    expect(captured[0]?.authorization.startsWith("TPS-Ed25519 agent-a:")).toBe(true);
    expect(listing.rows.map((row) => row.id)).toEqual(["kept-a"]);
    expect(listing.dropped).toBe(1);
    expect(listing.more).toBe(true);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

for (const bound of ["deadline", "bytes"] as const) {
  it(`listBySource enforces the ${bound} bound`, async () => {
    const client = new FlairHttpClient({
      url: "http://flair.test",
      agentId: "agent-a",
      keyFile: "/unused",
      readFile: () => Buffer.alloc(32, 7),
      fetchImpl: async () => {
        if (bound === "deadline") await new Promise((resolve) => setTimeout(resolve, 80));
        return new Response("[]");
      },
    });
    const opts = bound === "deadline" ? { timeoutMs: 20 } : { maxResponseBytes: 1 };
    await expect(client.listBySource("agent-b", { limit: 1, ...opts })).rejects.toThrow(
      bound === "deadline" ? "flair request timed out" : "flair response exceeded the size bound",
    );
  });
}

it("listBySource rejects an invalid source without a request", async () => {
  await withListServer(
    () => "[]",
    async (client, requests) => {
      const message = "flair_list: source is not a valid agent id (must match /^[a-z0-9-]+$/)";
      for (const bad of ["", "Agent-B", 5, "../x", "a%2Fb"]) {
        let caught: unknown;
        try {
          await client.listBySource(bad as string, { limit: 1 });
        } catch (err) {
          caught = err;
        }
        expect((caught as Error).message).toBe(message);
      }
      expect(requests).toEqual([]);
    },
  );
});

it("listBySource rejects invalid paging without a request", async () => {
  const requests: string[] = [];
  const client = new FlairHttpClient({
    url: "http://flair.test",
    agentId: "agent-a",
    keyFile: "/unused",
    readFile: () => Buffer.alloc(32, 7),
    fetchImpl: async (url) => {
      requests.push(url);
      return { ok: true, status: 200, text: async () => "[]" };
    },
  });
  for (const limit of [0, -1, 1.5, null, false, "1", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(client.listBySource("agent-b", { limit: limit as number })).rejects.toThrow(
      "limit must be a positive integer",
    );
  }
  await expect(client.listBySource("agent-b", { limit: 1, offset: -1 })).rejects.toThrow(
    "offset must be a non-negative integer",
  );
  await expect(
    client.listBySource("agent-b", { limit: 1, offset: Number.MAX_SAFE_INTEGER }),
  ).rejects.toThrow("page window exceeds the integer range");
  expect(requests).toEqual([]);
});

type ListCall = (
  client: FlairHttpClient,
  opts: { limit: number; offset?: number },
) => Promise<unknown>;

const listings: Array<[string, ListCall]> = [
  ["listOwn", (client, opts) => client.listOwn(opts)],
  ["listOwnBySubject", (client, opts) => client.listOwnBySubject("topic-a", opts)],
];

for (const [name, list] of listings) {
  it(`${name} rejects invalid paging without a request`, async () => {
    await withListServer(
      () => "[]",
      async (client, requests) => {
        await expect(list(client, { limit: 0 })).rejects.toThrow(
          "limit must be a positive integer",
        );
        await expect(list(client, { limit: 1.5 })).rejects.toThrow(
          "limit must be a positive integer",
        );
        await expect(list(client, { offset: -1, limit: 1 })).rejects.toThrow(
          "offset must be a non-negative integer",
        );
        await expect(list(client, { offset: 0.5, limit: 1 })).rejects.toThrow(
          "offset must be a non-negative integer",
        );
        await expect(list(client, { offset: Number.MAX_SAFE_INTEGER, limit: 1 })).rejects.toThrow(
          "page window exceeds the integer range",
        );
        expect(requests).toEqual([]);
      },
    );
  });

  // bob#534 — an offset is defaulted only when absent; null and a numeric
  // string are refused before any request.
  it(`${name} rejects a null or numeric-string offset without a request`, async () => {
    await withListServer(
      () => "[]",
      async (client, requests) => {
        await expect(list(client, { offset: null as unknown as number, limit: 1 })).rejects.toThrow(
          "offset must be a non-negative integer",
        );
        await expect(list(client, { offset: "5" as unknown as number, limit: 1 })).rejects.toThrow(
          "offset must be a non-negative integer",
        );
        expect(requests).toEqual([]);
      },
    );
  });

  it(`${name} refuses an array longer than requested or a non-row element`, async () => {
    for (const rows of [[{}, {}, {}, {}], [null], [1], [[]]]) {
      await withListServer(
        () => JSON.stringify(rows),
        async (client) => {
          await expect(list(client, { limit: 2 })).rejects.toThrow(
            "flair list returned an invalid body",
          );
        },
      );
    }
  });

  it(`${name} refuses a response body that is not an array of rows`, async () => {
    await withListServer(
      () => '{"rows":[]}',
      async (client) => {
        await expect(list(client, { limit: 3 })).rejects.toThrow(
          "flair list returned an invalid body",
        );
      },
    );
  });
}
