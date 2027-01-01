// A local HTTP Flair double for the reachy audit path (bob#356 round 2). It is a
// real HTTP server the real FlairHttpClient talks to, and it models these
// Flair checks of a Memory PUT, in this order, and no other:
//   * the TPS-Ed25519 signature: `Authorization: TPS-Ed25519
//     <agentId>:<tsMs>:<nonce>:<sig>` over `<agentId>:<ts>:<nonce>:<METHOD>:<path>`,
//     verified with the agent's public key (401 when it does not verify);
//   * the address: a body `id` is the id in the path, and a row that is there is
//     the signing agent's own (403 otherwise);
//   * the type of `metadata`: a string, null or nothing (400 otherwise, bob#497);
//   * the Memory OWNER guard: a non-admin agent may only write a Memory whose
//     body `agentId` is itself (403 otherwise — what Flair's Memory.put does
//     for a body owned by another agent).
// A GET of a Memory by its id answers the signing agent with its own row, and 404 when there is
// none or it is another agent's.
// When it is given a bootstrap context, it also models Flair's MemoryBootstrap
// identity check (bob#356 V2a: the session bootstrap a warm session loads): a
// signed POST /BootstrapMemories whose body `agentId` is the SIGNING agent, or
// names no agent (Flair then pins the request to the signer), answers
// `{ context }` with it; a body naming ANOTHER agent gets 403, as Flair answers
// a non-admin signer (resources/MemoryBootstrap.ts), and no context.
// An unsigned or badly signed request gets 401 first, on any route; a signed
// request to any other route gets 404. It accepts no admin credential: every
// caller here is an ordinary agent.

import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { createServer, type Server } from "node:http";

export interface FlairDouble {
  url: string;
  /** OrgEvents written (parsed from the Memory content), in order. */
  audits: Array<{ kind: string; summary: string; owner: string }>;
  /** The body of each Memory PUT with a valid signature and valid JSON, in order, refused or not. */
  memories: Array<Record<string, unknown>>;
  /** Every refusal, with its reason. */
  refusals: Array<{ status: number; reason: string }>;
  close(): void;
}

export async function startFlairDouble(
  agents: Record<string, KeyObject>,
  opts: { bootstrap?: string } = {},
): Promise<FlairDouble> {
  const audits: FlairDouble["audits"] = [];
  const memories: FlairDouble["memories"] = [];
  const refusals: FlairDouble["refusals"] = [];
  const rows = new Map<string, { id: string; agentId?: string }>();
  const keys = new Map(Object.entries(agents).map(([id, k]) => [id, createPublicKey(k)]));
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const refuse = (status: number, reason: string) => {
        refusals.push({ status, reason });
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: reason }));
      };
      const auth = req.headers.authorization ?? "";
      const m = /^TPS-Ed25519 ([a-z0-9-]+):(\d+):([^:]+):(.+)$/.exec(auth);
      if (!m) return refuse(401, "missing signature");
      const [, agentId, ts, nonce, sig] = m;
      const key = keys.get(agentId ?? "");
      const path = req.url ?? "";
      const payload = `${agentId}:${ts}:${nonce}:${req.method}:${path}`;
      if (!key || !verify(null, Buffer.from(payload), key, Buffer.from(sig ?? "", "base64"))) {
        return refuse(401, "signature does not verify");
      }
      if (req.method === "POST" && path === "/BootstrapMemories" && opts.bootstrap !== undefined) {
        let parsed: { agentId?: unknown };
        try {
          parsed = JSON.parse(body === "" ? "{}" : body);
        } catch {
          return refuse(400, "not JSON");
        }
        // Flair: `bodyAgentId && bodyAgentId !== authenticatedAgent` → 403 for a
        // non-admin signer, and this double has no admin.
        if (parsed.agentId && parsed.agentId !== agentId) {
          return refuse(403, "forbidden: agentId must match authenticated agent");
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ context: opts.bootstrap }));
        return;
      }
      if (req.method === "PUT" && path.startsWith("/Memory/")) {
        let parsed: { id?: string; agentId?: string; content?: string; metadata?: unknown };
        try {
          parsed = JSON.parse(body);
        } catch {
          return refuse(400, "not JSON");
        }
        memories.push(parsed);
        const id = decodeURIComponent(path.slice("/Memory/".length));
        const owner = rows.get(path)?.agentId ?? agentId;
        if ((parsed.id ?? id) !== id) return refuse(403, "the body names another id");
        if (owner !== agentId) return refuse(403, `the row belongs to ${owner}`);
        // As Flair's schema, where `metadata` is a String that can be null (bob#497).
        if (parsed.metadata != null && typeof parsed.metadata !== "string") {
          return refuse(400, "metadata must be a string");
        }
        if (parsed.agentId !== agentId) {
          return refuse(403, `owner ${parsed.agentId} is not the signing agent ${agentId}`);
        }
        try {
          const event = JSON.parse(parsed.content ?? "") as { kind: string; summary: string };
          audits.push({ kind: event.kind, summary: event.summary, owner: parsed.agentId });
        } catch {
          /* a memory that is not an OrgEvent */
        }
        rows.set(path, { ...parsed, id });
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      const row = req.method === "GET" ? rows.get(path) : undefined;
      if (row !== undefined && row.agentId === agentId) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(row));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}`;
  return { url, audits, memories, refusals, close: () => server.close() };
}
