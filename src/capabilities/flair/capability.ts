// The testable core of the flair (memory) capability, decoupled from pi's real
// ExtensionAPI so it can be unit-tested with fakes (no live Flair, no real key,
// no network). `index.ts` is the thin factory that builds the real
// FlairHttpClient and calls this.
//
// What this wires — four OUTBOUND tools via pi.registerTool:
//   flair_search  — semantic recall over the agent's long-term memory
//   flair_write   — store a durable memory (with a durability tier)
//   flair_get     — fetch a specific memory by id
//   flair_list    — request this agent's memories with paging
// There is NO inbound listener (unlike cap-discord): memory is pull/push only,
// driven by the agent, so the capability does not "serve" a gateway.

import { type TSchema, Type } from "typebox";
import type { Durability, FlairClient, FlairMemory, FlairSearchHit } from "./client.js";

// The minimal slice of pi's ExtensionAPI this core needs — declared structurally
// so a tiny test fake and the real ExtensionAPI both satisfy it.
export interface PiLike {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: TSchema;
    // pi runs this on the raw arguments, before schema validation and before
    // pi coerces integers.
    prepareArguments?: (args: unknown) => Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
    ) => Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown }>;
  }): void;
}

export interface WireOptions {
  pi: PiLike;
  client: FlairClient;
  // Logger seam — defaults to console.error. NOTHING here ever logs the key
  // (it lives only inside the client).
  log?: (msg: string) => void;
}

// Search results are rendered compactly; a single tool result is bounded so a
// huge recall can't blow the model's context.
const MAX_RESULT_CHARS = 6000;
const DEFAULT_SEARCH_LIMIT = 5;
const MAX_SEARCH_LIMIT = 25;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 50;
const LIST_CONTENT_CHARS = 200;

const DURABILITY_VALUES: Durability[] = ["ephemeral", "standard", "persistent", "permanent"];

// The same agent-id rule bob uses for agent names: lowercase letters, digits
// and hyphens.
const AGENT_ID = /^[a-z0-9-]+$/;

function ok(text: string): { content: Array<{ type: "text"; text: string }>; details: unknown } {
  return { content: [{ type: "text", text }], details: {} };
}

// Every displayed field keeps to one line: each control character, DEL, a C1
// character and the two Unicode line/paragraph separators becomes a space.
function oneLine(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    out +=
      code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029
        ? " "
        : ch;
  }
  return out;
}

// At most LIST_CONTENT_CHARS Unicode code points (a surrogate pair is never
// split). When the content is longer, a trailing ellipsis is added and does not
// count toward those LIST_CONTENT_CHARS code points.
function truncateContent(content: string): string {
  const points = Array.from(content);
  if (points.length <= LIST_CONTENT_CHARS) return content;
  return `${points.slice(0, LIST_CONTENT_CHARS).join("")}…`;
}

// One memory on one line: id, createdAt, durability, nonempty subject, then
// the content shortened as above.
function renderListRow(m: FlairMemory): string {
  const text = truncateContent(oneLine(m.content ?? ""));
  const parts = [
    oneLine(String(m.id)),
    oneLine(String(m.createdAt ?? "?")),
    oneLine(String(m.durability ?? "?")),
  ];
  if (typeof m.subject === "string" && m.subject.length > 0)
    parts.push(`subject=${oneLine(m.subject)}`);
  parts.push(text);
  return parts.join(" ");
}

interface ListArguments {
  since?: string;
  limit: number;
  offset: number;
  source?: string;
}

// Checks since, limit, offset and source. Both prepareArguments (on the raw
// arguments) and execute call it.
function assertListArguments(args: {
  since?: unknown;
  limit?: unknown;
  offset?: unknown;
  source?: unknown;
}): ListArguments {
  let since: string | undefined;
  if (args.since !== undefined) {
    if (typeof args.since !== "string" || args.since.length === 0)
      throw new Error("flair_list: since must be a non-empty ISO-8601 time");
    const parsed = new Date(args.since);
    if (Number.isNaN(parsed.getTime()))
      throw new Error(`flair_list: since is not a valid ISO-8601 time: ${args.since}`);
    since = parsed.toISOString();
  }
  let limit = DEFAULT_LIST_LIMIT;
  if (args.limit !== undefined) {
    if (
      typeof args.limit !== "number" ||
      !Number.isInteger(args.limit) ||
      args.limit < 1 ||
      args.limit > MAX_LIST_LIMIT
    )
      throw new Error(`flair_list: limit must be an integer between 1 and ${MAX_LIST_LIMIT}`);
    limit = args.limit;
  }
  let offset = 0;
  if (args.offset !== undefined) {
    if (typeof args.offset !== "number" || !Number.isInteger(args.offset) || args.offset < 0)
      throw new Error("flair_list: offset must be a non-negative integer");
    offset = args.offset;
  }
  if (offset + limit + 1 > Number.MAX_SAFE_INTEGER)
    throw new Error("flair_list: offset plus limit is too large");
  let source: string | undefined;
  if (args.source !== undefined) {
    if (typeof args.source !== "string" || !AGENT_ID.test(args.source))
      throw new Error(`flair_list: source is not a valid agent id (must match ${AGENT_ID})`);
    source = args.source;
  }
  return {
    ...(since !== undefined ? { since } : {}),
    limit,
    offset,
    ...(source !== undefined ? { source } : {}),
  };
}

function searchHitHeader(hit: FlairSearchHit): string {
  const score = typeof hit.score === "number" ? hit.score.toFixed(3) : "?";
  const date = hit.createdAt?.slice(0, 10) ?? "?";
  return `[${score}] ${date} ${hit.id}: `;
}

function cutMarker(shown: number, total: number, id: string): string {
  return `… [cut: showing ${shown} of ${total} characters; flair_get ${id} reads the whole record]`;
}

// In a result that renders hits, every hit keeps its full header. A hit stays
// whole when it fits its share; each hit's share is computed after reserving
// room for its cut marker, so some of the budget can go unused. A cut hit
// carries the marker. When the full rendering exceeds the budget and the
// headers, newlines and reserved markers alone do not fit, the result is a fixed
// error asking for fewer hits.
function renderSearchResult(hits: FlairSearchHit[]): string {
  const headers = hits.map(searchHitHeader);
  const contents = hits.map((h) => Array.from(h.content));
  const full = hits.map((h, i) => headers[i] + h.content).join("\n");
  if (Array.from(full).length <= MAX_RESULT_CHARS) return full;

  const headerChars = headers.reduce((n, h) => n + Array.from(h).length, 0);
  // Reserve the widest marker each hit can need (shown = total).
  const markerChars = contents.reduce(
    (n, c, i) => n + Array.from(cutMarker(c.length, c.length, hits[i].id)).length,
    0,
  );
  const overhead = headerChars + (hits.length - 1) + markerChars;
  if (overhead > MAX_RESULT_CHARS)
    return `flair_search: ${hits.length} results do not fit in the ${MAX_RESULT_CHARS}-character result; ask for fewer (limit).`;
  let remaining = MAX_RESULT_CHARS - overhead;
  const shown = new Array<number>(hits.length).fill(0);
  const order = hits.map((_, i) => i).sort((a, b) => contents[a].length - contents[b].length);
  let left = hits.length;
  for (const i of order) {
    const take = Math.min(contents[i].length, Math.max(0, Math.floor(remaining / left)));
    shown[i] = take;
    remaining -= take;
    left -= 1;
  }
  return hits
    .map((h, i) => {
      const points = contents[i];
      if (shown[i] >= points.length) return headers[i] + h.content;
      return (
        headers[i] + points.slice(0, shown[i]).join("") + cutMarker(shown[i], points.length, h.id)
      );
    })
    .join("\n");
}

export function wireFlairCapability(opts: WireOptions): void {
  const { pi, client } = opts;
  const log = opts.log ?? ((m: string) => console.error(m));

  // --- flair_search ------------------------------------------------------
  pi.registerTool({
    name: "flair_search",
    label: "Flair Memory Search",
    description:
      "Semantic search over your own long-term memory. Use it to recall facts, decisions, and context from past sessions before answering. A hit stays whole when it fits its share; each hit's share is computed after reserving room for its cut marker, so some of the 6000-code-point result budget can go unused. A cut hit names flair_get <id> for the whole record; when the full rendering exceeds the budget and the headers, newlines and markers alone do not fit, the tool returns an error asking for a smaller limit.",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, description: "What you want to recall." }),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_SEARCH_LIMIT,
          description: `How many memories to return (1-${MAX_SEARCH_LIMIT}, default ${DEFAULT_SEARCH_LIMIT}).`,
        }),
      ),
    }),
    async execute(_id, params) {
      const query = params.query as string;
      const limit = Math.min(
        (params.limit as number | undefined) ?? DEFAULT_SEARCH_LIMIT,
        MAX_SEARCH_LIMIT,
      );
      const hits = await client.search(query, limit);
      if (hits.length === 0) return ok("(no memories found)");
      return ok(renderSearchResult(hits));
    },
  });

  // --- flair_write -------------------------------------------------------
  pi.registerTool({
    name: "flair_write",
    label: "Flair Memory Write",
    description:
      "Store a durable memory worth remembering across sessions. Prefer persistent/permanent for stable facts; standard for working notes.",
    parameters: Type.Object({
      content: Type.String({ minLength: 1, description: "The memory to store." }),
      durability: Type.Optional(
        Type.Union(
          DURABILITY_VALUES.map((d) => Type.Literal(d)),
          {
            description:
              "ephemeral < standard < persistent < permanent (default standard). Higher = kept longer/through consolidation.",
          },
        ),
      ),
      supersedes: Type.Optional(
        Type.String({ description: "Id of an existing memory this one replaces." }),
      ),
    }),
    async execute(_id, params) {
      const content = params.content as string;
      const durability = params.durability as Durability | undefined;
      const supersedes = params.supersedes as string | undefined;
      const { id } = await client.write(content, { durability, supersedes });
      return ok(`stored memory ${id}`);
    },
  });

  // --- flair_get ---------------------------------------------------------
  pi.registerTool({
    name: "flair_get",
    label: "Flair Memory Get",
    description: "Fetch a single memory by its id (e.g. one returned by flair_search).",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: "The memory id." }),
    }),
    async execute(_id, params) {
      const id = params.id as string;
      const mem = await client.get(id);
      if (!mem) return ok("(not found)");
      return ok(JSON.stringify(mem));
    },
  });

  // --- flair_list --------------------------------------------------------
  pi.registerTool({
    name: "flair_list",
    label: "Flair Memory List",
    description:
      "List memories, sorted by stored createdAt and then id, both descending; one line per memory, then `more`. Without `source`, or with your own id, flair_list lists your own memories, private ones included; with another agent's id it lists that agent's shared memories. Use flair_search for topic recall.",
    parameters: Type.Object({
      since: Type.Optional(
        Type.String({
          description:
            "Lower bound on stored createdAt strings, converted to ISO-8601 (e.g. 2026-12-01T00:00:00Z).",
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_LIST_LIMIT,
          description: `How many memories to return (1-${MAX_LIST_LIMIT}, default ${DEFAULT_LIST_LIMIT}).`,
        }),
      ),
      offset: Type.Optional(
        Type.Integer({ minimum: 0, description: "Memories to skip (default 0)." }),
      ),
      agentId: Type.Optional(
        Type.String({ description: "Ignored: the configured agent's own memories are listed." }),
      ),
      source: Type.Optional(
        Type.String({
          description:
            "List this agent's shared memories. With your own id, lists your own memories, private ones included.",
        }),
      ),
    }),
    prepareArguments(args) {
      if (typeof args !== "object" || args === null || Array.isArray(args))
        throw new Error("flair_list: arguments must be an object");
      const raw = args as Record<string, unknown>;
      assertListArguments({
        since: raw.since,
        limit: raw.limit,
        offset: raw.offset,
        source: raw.source,
      });
      return raw;
    },
    async execute(_id, params) {
      const { since, limit, offset, source } = assertListArguments({
        since: params.since,
        limit: params.limit,
        offset: params.offset,
        source: params.source,
      });
      const pageOptions = {
        ...(since !== undefined ? { since } : {}),
        limit,
        offset,
      };
      if (source !== undefined) {
        const listing = await client.listBySource(source, pageOptions);
        const lines = listing.rows.map(renderListRow);
        lines.push(`more: ${listing.more}`);
        if (listing.dropped > 0) lines.push(`dropped: ${listing.dropped}`);
        return ok(lines.join("\n"));
      }
      // `more: true` means this response returned an extra row past the page.
      // Rows the server leaves out can make a page shorter than `limit`.
      const rows = await client.listOwn({ ...pageOptions, limit: limit + 1 });
      const more = rows.length > limit;
      const page = more ? rows.slice(0, limit) : rows;
      const lines = page.map(renderListRow);
      lines.push(`more: ${more}`);
      return ok(lines.join("\n"));
    },
  });

  log("flair capability: registered flair_search / flair_write / flair_get / flair_list");
}
