import { expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  FlairHttpClient,
  loadFlairPrivateKey,
  tpsEd25519AuthHeader,
} from "../../../src/capabilities/flair/client.js";
import { type PiLike, wireFlairCapability } from "../../../src/capabilities/flair/index.js";
import {
  PR_MEMORY_PRUNE_PROTECTION_MS,
  prMemoryKey,
  recallPrMemoryRound,
  writePrMemoryRound,
} from "../../../src/shell/pr-memory.js";
import type { TurnOrigin } from "../../../src/shell/turn-origin.js";

const url = process.env.BOB_TEST_FLAIR_URL;
const ownerId = process.env.BOB_TEST_FLAIR_OWNER_ID;
const ownerKey = process.env.BOB_TEST_FLAIR_OWNER_KEY;
const readerId = process.env.BOB_TEST_FLAIR_READER_ID;
const readerKey = process.env.BOB_TEST_FLAIR_READER_KEY;
const configured = !!(url && ownerId && ownerKey && readerId && readerKey);

// Runs the live fixture's setup and cleanup, reporting both failures even when
// cleanup fails after setup did.
async function runLiveFixture(
  setup: () => Promise<void>,
  cleanup: () => Promise<void>,
): Promise<void> {
  let setupError: unknown;
  try {
    await setup();
  } catch (error) {
    setupError = error;
  }
  let cleanupError: unknown;
  try {
    await cleanup();
  } catch (error) {
    cleanupError = error;
  }
  if (setupError !== undefined && cleanupError !== undefined)
    throw new AggregateError([setupError, cleanupError], "setup and cleanup both failed");
  if (cleanupError !== undefined) throw cleanupError;
  if (setupError !== undefined) throw setupError;
}

it("reports setup and cleanup failures together, including a cleanup aggregate", async () => {
  const setupFailure = new Error("setup failed");
  const cleanupFailure = new Error("cleanup failed");
  const both = await runLiveFixture(
    async () => {
      throw setupFailure;
    },
    async () => {
      throw cleanupFailure;
    },
  ).then(
    () => null,
    (error: unknown) => error,
  );
  expect(both).toBeInstanceOf(AggregateError);
  expect((both as AggregateError).errors).toEqual([setupFailure, cleanupFailure]);

  const nested = new AggregateError([cleanupFailure], "row cleanup failed");
  const nestedBoth = await runLiveFixture(
    async () => {
      throw setupFailure;
    },
    async () => {
      throw nested;
    },
  ).then(
    () => null,
    (error: unknown) => error,
  );
  expect(nestedBoth).toBeInstanceOf(AggregateError);
  expect((nestedBoth as AggregateError).errors[0]).toBe(setupFailure);
  const nestedAggregate = (nestedBoth as AggregateError).errors[1];
  expect(nestedAggregate).toBe(nested);
  expect((nestedAggregate as AggregateError).errors).toHaveLength(1);
  expect((nestedAggregate as AggregateError).errors[0]).toBe(cleanupFailure);
});

it.skipIf(!configured)(
  "propagates real Flair's cross-owner PUT and private by-id refusals",
  async () => {
    if (!url || !ownerId || !ownerKey || !readerId || !readerKey)
      throw new Error("missing Flair test configuration");
    expect(ownerId).not.toBe(readerId);
    const owner = new FlairHttpClient({ url, agentId: ownerId, keyFile: ownerKey });
    const reader = new FlairHttpClient({ url, agentId: readerId, keyFile: readerKey });
    const id = `bob-pr-memory-contract-${randomUUID()}`;
    const bounds = { timeoutMs: 2_000, maxResponseBytes: 64 * 1024 };
    await expect(
      owner.write("private round", {
        id,
        visibility: "private",
        durability: "ephemeral",
        ...bounds,
      }),
    ).resolves.toMatchObject({ id });
    await expect(owner.get(id, bounds)).resolves.toMatchObject({
      id,
      agentId: ownerId,
      visibility: "private",
      content: "private round",
    });
    await expect(reader.get(id, bounds)).resolves.toBeNull();
    await expect(
      reader.write("cross-owner round", { id, authorId: ownerId, ...bounds }),
    ).rejects.toThrow("403");
    await expect(owner.get(id, bounds)).resolves.toMatchObject({ content: "private round" });
  },
);

it.skipIf(!configured)(
  "writes a PR-memory round beside another owner's row at the key, leaving it unchanged",
  async () => {
    if (!url || !ownerId || !ownerKey || !readerId || !readerKey)
      throw new Error("missing Flair test configuration");
    const repository = `github.com/bob-contract/${randomUUID()}`;
    const ref = { repository, number: 1 };
    const identity = { agentId: readerId, repository, prNumber: 1 };
    const id = prMemoryKey(readerId, repository, 1);
    const owner = new FlairHttpClient({ url, agentId: ownerId, keyFile: ownerKey });
    const reader = new FlairHttpClient({ url, agentId: readerId, keyFile: readerKey });
    const bounds = { timeoutMs: 2_000, maxResponseBytes: 64 * 1024 };
    await owner.write("foreign history", {
      id,
      visibility: "private",
      durability: "ephemeral",
      ...bounds,
    });
    await expect(reader.get(id, bounds)).resolves.toBeNull();
    await expect(reader.write("replacement", { id, ...bounds })).rejects.toThrow("403");
    expect(
      (
        await writePrMemoryRound({
          target: { url, agentId: readerId, keyFile: readerKey },
          ref,
          identity,
          evidence: { endedAt: "now", outcome: "completed", filesTouched: [], testEvidence: [] },
        })
      ).status,
    ).toBe("written");
    await expect(owner.get(id, bounds)).resolves.toMatchObject({
      agentId: ownerId,
      content: "foreign history",
    });
    const listed = await reader.listOwnBySubject(id, { limit: 6, ...bounds });
    expect(listed.map((row) => String(row.id).startsWith(`${id}-r`))).toEqual([true]);
  },
  30_000,
);

// bob#318 — the round records of one fresh PR, written with the given clock.
function roundsFor(readerId: string, readerKey: string, url: string, now?: () => number) {
  const repository = `github.com/bob-contract/${randomUUID()}`;
  const key = loadFlairPrivateKey(readFileSync(readerKey), readerKey);
  const options = {
    target: { url, agentId: readerId, keyFile: readerKey },
    ref: { repository, number: 1 },
    identity: { agentId: readerId, repository, prNumber: 1 },
    seams: {
      ...(now !== undefined ? { now } : {}),
      fetchImpl: async (requestUrl: string, init: Parameters<typeof fetch>[1]) => {
        const parsed = new URL(requestUrl);
        return fetch(requestUrl, {
          ...init,
          headers: {
            ...init?.headers,
            Authorization: tpsEd25519AuthHeader({
              agentId: readerId,
              key,
              method: init?.method ?? "GET",
              path: parsed.pathname + parsed.search,
              tsMs: Date.now(),
              nonce: randomUUID(),
            }),
          },
        });
      },
    },
  };
  const write = (day: number) =>
    writePrMemoryRound({
      ...options,
      evidence: {
        runId: `run-${day}`,
        endedAt: `2026-10-0${day}T00:00:00.000Z`,
        outcome: "completed",
        filesTouched: [`day-${day}.ts`],
        testEvidence: [],
      },
    });
  const recalledDays = async () =>
    [...String((await recallPrMemoryRound(options)).block).matchAll(/day-(\d+)\.ts/g)].map((m) =>
      Number(m[1]),
    );
  const stored = async () =>
    (
      await new FlairHttpClient({ url, agentId: readerId, keyFile: readerKey }).listOwnBySubject(
        prMemoryKey(readerId, repository, 1),
        { limit: 8, timeoutMs: 2_000, maxResponseBytes: 512 * 1024 },
      )
    ).map((row) => Number(/day-(\d+)\.ts/.exec(String(row.content))?.[1]));
  return { options, write, recalledDays, stored };
}

it.skipIf(!configured)(
  "records and recalls concurrent rounds, then prunes aged rows (bob#318)",
  async () => {
    if (!url || !readerId || !readerKey) throw new Error("missing Flair test configuration");
    let at = Date.now();
    const pr = roundsFor(readerId, readerKey, url, () => at);
    const both = await Promise.all([pr.write(1), pr.write(2)]);
    expect(both.map((r) => r.status)).toEqual(["written", "written"]);
    expect((await pr.recalledDays()).sort()).toEqual([1, 2]);
    for (const day of [3, 4, 5, 6]) {
      at += PR_MEMORY_PRUNE_PROTECTION_MS + 1;
      expect((await pr.write(day)).status).toBe("written");
    }
    expect(await pr.stored()).toEqual([6, 5, 4]);
    expect(await pr.recalledDays()).toEqual([6, 5, 4]);
  },
  60_000,
);

it.skipIf(!configured)(
  "breaks a createdAt tie by id on a real Flair (bob#318)",
  async () => {
    if (!url || !readerId || !readerKey) throw new Error("missing Flair test configuration");
    const at = Date.now();
    const pr = roundsFor(readerId, readerKey, url, () => at);
    for (const day of [3, 1, 4, 2]) expect((await pr.write(day)).status).toBe("written");
    expect(await pr.stored()).toEqual([4, 3, 2, 1]);
    expect(await pr.recalledDays()).toEqual([4, 3, 2]);
  },
  60_000,
);

it.skipIf(!configured)(
  "keeps its own write under a createdAt tie on real Flair, then prunes on the next write",
  async () => {
    if (!url || !readerId || !readerKey) throw new Error("missing Flair test configuration");
    let at = Date.now();
    const pr = roundsFor(readerId, readerKey, url, () => at);
    for (const day of [4, 5, 6]) expect((await pr.write(day)).status).toBe("written");
    expect((await pr.write(1)).status).toBe("written");
    expect(await pr.stored()).toEqual([6, 5, 4, 1]);
    at += PR_MEMORY_PRUNE_PROTECTION_MS + 1;
    expect((await pr.write(7)).status).toBe("written");
    expect(await pr.stored()).toEqual([7, 6, 5]);
  },
  60_000,
);

it.skipIf(!configured)(
  "protects tied concurrent PUTs before either real Flair prune lists, then prunes aged rows",
  async () => {
    if (!url || !readerId || !readerKey) throw new Error("missing Flair test configuration");
    let at = Date.now();
    const pr = roundsFor(readerId, readerKey, url, () => at);
    for (const day of [4, 5, 6]) expect((await pr.write(day)).status).toBe("written");
    let completedPuts = 0;
    let release: () => void = () => {};
    const putsComplete = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deleted: string[] = [];
    const ids: string[] = [];
    const fetchImpl = pr.options.seams.fetchImpl;
    const options = {
      ...pr.options,
      seams: {
        ...pr.options.seams,
        fetchImpl: async (requestUrl: string, init: Parameters<typeof fetch>[1]) => {
          if (init?.method === "GET") await putsComplete;
          if (init?.method === "DELETE") deleted.push(new URL(requestUrl).pathname);
          const response = await fetchImpl(requestUrl, init);
          if (init?.method === "PUT") {
            expect(response.ok).toBe(true);
            ids.push(String(JSON.parse(String(init.body)).id));
            if (++completedPuts === 2) release();
          }
          return response;
        },
      },
    };
    const results = await Promise.all(
      [1, 2].map((day) =>
        writePrMemoryRound({
          ...options,
          evidence: {
            endedAt: `2026-10-0${day}T00:00:00.000Z`,
            outcome: "completed",
            filesTouched: [`day-${day}.ts`],
            testEvidence: [],
          },
        }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(["written", "written"]);
    for (const id of ids) expect(deleted).not.toContain(`/Memory/${id}`);
    expect(await pr.stored()).toEqual([6, 5, 4, 2, 1]);
    at += PR_MEMORY_PRUNE_PROTECTION_MS + 1;
    expect((await pr.write(7)).status).toBe("written");
    expect(await pr.stored()).toEqual([7, 6, 5]);
  },
  60_000,
);

// bob#534 — seeds one row before the since cutoff, one exactly at it, one
// after it, and one written by another agent that this agent can read, then
// lists: only this agent's rows at or after the cutoff, in descending stored
// createdAt string order.
it.skipIf(!configured)(
  "lists only this agent's rows at or after since, descending stored createdAt strings (bob#534)",
  async () => {
    if (!url || !ownerId || !ownerKey || !readerId || !readerKey)
      throw new Error("missing Flair test configuration");
    const base = Date.now();
    // Put the cutoff after the earlier writes in this file.
    const cutoff = base + 24 * 60 * 60 * 1000;
    const bounds = { timeoutMs: 2_000, maxResponseBytes: 64 * 1024 };
    const ids = {
      before: `${readerId}-list-${randomUUID()}`,
      at: `${readerId}-list-${randomUUID()}`,
      after: `${readerId}-list-${randomUUID()}`,
      foreign: `${readerId}-list-${randomUUID()}`,
    };
    const writer = (agentId: string, keyFile: string, at: number) =>
      new FlairHttpClient({ url, agentId, keyFile, now: () => at }, { signedAt: Date.now });
    await writer(readerId, readerKey, cutoff - 1).write("before row", {
      id: ids.before,
      durability: "ephemeral",
      ...bounds,
    });
    await writer(readerId, readerKey, cutoff).write("at row", {
      id: ids.at,
      durability: "ephemeral",
      ...bounds,
    });
    await writer(readerId, readerKey, cutoff + 1).write("after row", {
      id: ids.after,
      durability: "ephemeral",
      ...bounds,
    });
    await writer(ownerId, ownerKey, cutoff + 2).write("foreign row", {
      id: ids.foreign,
      durability: "standard",
      visibility: "shared",
      ...bounds,
    });

    const reader = writer(readerId, readerKey, base);
    try {
      await expect(reader.get(ids.foreign, bounds)).resolves.toMatchObject({
        content: "foreign row",
      });
      const rows = await reader.listOwn({
        since: new Date(cutoff).toISOString(),
        limit: 50,
        ...bounds,
      });
      expect(rows.map((row) => row.id)).toEqual([ids.after, ids.at]);
    } finally {
      const owner = new FlairHttpClient({ url, agentId: ownerId, keyFile: ownerKey });
      await expect(owner.deleteMemory(ids.foreign, bounds)).resolves.toBe(true);
    }
  },
  30_000,
);

// bob#534 — a reader lists another agent's shared rows in descending stored
// `createdAt` string order, then descending `id`; the private row stays out.
it.skipIf(!configured)(
  "lists another agent's shared rows in descending stored `createdAt` string order, then descending `id` (bob#534)",
  async () => {
    if (!url || !ownerId || !ownerKey || !readerId || !readerKey)
      throw new Error("missing Flair test configuration");
    const base = Date.now();
    const bounds = { timeoutMs: 2_000, maxResponseBytes: 64 * 1024 };
    const ids = {
      shared1: `${ownerId}-source-${randomUUID()}`,
      shared2: `${ownerId}-source-${randomUUID()}`,
      shared3: `${ownerId}-source-${randomUUID()}`,
      sharedOld: `${ownerId}-source-${randomUUID()}`,
      private1: `${ownerId}-source-${randomUUID()}`,
    };
    const writer = (at: number) =>
      new FlairHttpClient(
        {
          url: url as string,
          agentId: ownerId as string,
          keyFile: ownerKey as string,
          now: () => at,
        },
        { signedAt: Date.now },
      );
    const reader = new FlairHttpClient({ url, agentId: readerId, keyFile: readerKey });
    const tools = new Map<
      string,
      {
        execute: (
          id: string,
          params: Record<string, unknown>,
        ) => Promise<{ content: Array<{ type: "text"; text: string }> }>;
      }
    >();
    wireFlairCapability({
      pi: {
        registerTool: (tool) => {
          tools.set(tool.name, tool);
        },
      } as unknown as PiLike,
      client: reader,
      log: () => {},
    });
    const pageIds = (text: string) =>
      text
        .split("\n")
        .filter((line) => !line.startsWith("more: ") && !line.startsWith("dropped: "))
        .map((line) => line.split(" ")[0]);
    const listTool = tools.get("flair_list");
    if (!listTool) throw new Error("flair_list is not registered");
    const recordedIds: string[] = [];
    await runLiveFixture(
      async () => {
        recordedIds.push(ids.sharedOld);
        await writer(base - 2).write("shared old", {
          id: ids.sharedOld,
          visibility: "shared",
          durability: "standard",
          ...bounds,
        });
        recordedIds.push(ids.shared1);
        await writer(base).write("shared one", {
          id: ids.shared1,
          visibility: "shared",
          durability: "standard",
          ...bounds,
        });
        recordedIds.push(ids.private1);
        await writer(base + 1).write("private one", {
          id: ids.private1,
          visibility: "private",
          durability: "ephemeral",
          ...bounds,
        });
        recordedIds.push(ids.shared2);
        await writer(base + 2).write("shared two", {
          id: ids.shared2,
          visibility: "shared",
          durability: "standard",
          ...bounds,
        });
        recordedIds.push(ids.shared3);
        await writer(base + 2).write("shared three", {
          id: ids.shared3,
          visibility: "shared",
          durability: "standard",
          ...bounds,
        });
        const page1 = await listTool.execute("tc-1", {
          source: ownerId,
          since: new Date(base - 1).toISOString(),
          limit: 2,
        });
        const page2 = await listTool.execute("tc-2", {
          source: ownerId,
          since: new Date(base - 1).toISOString(),
          limit: 2,
          offset: 2,
        });
        const text1 = page1.content.map((c) => c.text).join("");
        const text2 = page2.content.map((c) => c.text).join("");
        expect(pageIds(text1)).toEqual([ids.shared3, ids.shared2].sort().reverse());
        expect(text1).toContain("more: true");
        expect(pageIds(text2)).toEqual([ids.shared1]);
        expect(text2).toContain("more: false");
        expect(text1).not.toContain("dropped:");
        expect(text2).not.toContain("dropped:");
        expect(text1).not.toContain(ids.private1);
        expect(text2).not.toContain(ids.private1);
        expect(text1).not.toContain(ids.sharedOld);
        expect(text2).not.toContain(ids.sharedOld);
      },
      async () => {
        const owner = new FlairHttpClient({ url, agentId: ownerId, keyFile: ownerKey });
        const failures: unknown[] = [];
        for (const id of recordedIds) {
          try {
            if (!(await owner.deleteMemory(id, bounds))) failures.push(`${id}: not deleted`);
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length > 0) throw new AggregateError(failures, "row cleanup failed");
      },
    );
  },
  30_000,
);

it.skipIf(!configured)(
  "with private_memories: a direct message's memories, one like another and one that replaces another, keep their source in real Flair; a channel turn finds none of them, the owner does (bob#609)",
  async () => {
    if (!url || !readerId || !readerKey) throw new Error("missing Flair test configuration");
    const client = new FlairHttpClient({ url, agentId: readerId, keyFile: readerKey });
    const bounds = { timeoutMs: 5_000, maxResponseBytes: 512 * 1024 };
    type Tool = {
      execute: (id: string, params: object) => Promise<{ content: Array<{ text: string }> }>;
    };
    const tools = new Map<string, Tool>();
    let origin: object = {};
    wireFlairCapability({
      pi: {
        registerTool: (tool: { name: string }) => tools.set(tool.name, tool as unknown as Tool),
      } as unknown as PiLike,
      ...{ client, log: () => {}, privateMemories: true, agentId: readerId },
      readOrigin: () => origin as TurnOrigin,
    });
    const call = async (name: string, params: object) =>
      (await tools.get(name)?.execute("t", params))?.content[0]?.text ?? "?";
    const owner = { kind: "discord", channelId: "111", owner: true };
    const channel = { kind: "discord", channelId: "222", guildId: "333" };
    const topic = `the blue bicycle ${randomUUID()}`;
    // The other tests of this file leave memories of the same agent.
    const since = new Date().toISOString();
    const ids: string[] = [];
    const write = async (from: object, content: string, more: object = {}) => {
      origin = from;
      const answer = await call("flair_write", { content, ...more });
      const [, id = "?"] = /stored memory (\S+)/.exec(answer) ?? [];
      ids.push(id);
      return id;
    };
    /** Which of these memories each tool shows a turn of `from`. */
    const found = async (from: object) => {
      origin = from;
      const search = await call("flair_search", { query: topic, limit: 5 });
      const list = await call("flair_list", { since, limit: 50 });
      const records = await Promise.all(ids.map((id) => call("flair_get", { id })));
      return {
        search: ids.filter((id) => search.includes(id)),
        list: ids.filter((id) => list.includes(id)),
        get: ids.filter((_, i) => records[i] !== "(not found)"),
      };
    };
    await runLiveFixture(
      async () => {
        const first = await write(owner, `${topic} is in the cellar`);
        const alike = await write(owner, `${topic} is in the cellar.`);
        const next = await write(owner, `${topic} is in the garden`, { supersedes: first });
        const open = await write(channel, `${topic} needs a new chain`);
        const sources = await Promise.all(ids.map((id) => client.get(id, bounds)));
        const note = (via: string, author: string) =>
          JSON.stringify({ v: 1, via, author, label: "office" });
        const dm = note("dm", "owner");
        expect(sources.map((row) => row?.source)).toEqual([dm, dm, dm, note("channel", "unknown")]);
        // Flair's search leaves out a memory that another one replaced.
        const all = await found(owner);
        expect(all.search).toEqual([alike, next, open]);
        expect(all.get).toEqual(ids);
        expect(all.list).toEqual(expect.arrayContaining([alike, next, open]));
        expect(await found(channel)).toEqual({ search: [open], list: [open], get: [open] });
      },
      async () => {
        for (const id of ids) await client.deleteMemory(id, bounds);
      },
    );
  },
  60_000,
);
