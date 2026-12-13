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

// bob#534 — run one listOwn test against a local HTTP server, recording each
// request's method and URL and answering with the given body.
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

// bob#534 — listOwn GETs this agent's rows in descending stored createdAt
// string order, then descending id, with the page window and a since
// canonicalized to Flair's UTC millisecond form.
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
          url: `${base}/Memory/?agentId=agent-a&createdAt=ge=2026-12-10T00%3A00%3A00.000Z&sort(-createdAt,-id)&limit(2,5)`,
        },
        {
          method: "GET",
          url: `${base}/Memory/?agentId=agent-a&sort(-createdAt,-id)&limit(3)`,
        },
      ]);
    },
  );
});

it("listOwn canonicalizes since to one UTC millisecond instant", async () => {
  await withListServer(
    () => "[]",
    async (client, requests, base) => {
      await client.listOwn({ since: "2026-12-10T00:00:00Z", limit: 1 });
      await client.listOwn({ since: "2026-12-10T00:00:00.000Z", limit: 1 });
      await client.listOwn({ since: "2026-12-09T16:00:00-08:00", limit: 1 });
      const encoded = `${base}/Memory/?agentId=agent-a&createdAt=ge=2026-12-10T00%3A00%3A00.000Z&sort(-createdAt,-id)&limit(1)`;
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
    for (const rows of [[{}, {}, {}], [null], [1], [[]]]) {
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
