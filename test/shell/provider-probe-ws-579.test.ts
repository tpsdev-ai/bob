// bob#579 slice 4 — a probe is one bounded request on each transport the real
// Codex adapter uses. A local server refuses, or accepts and stays silent:
// every case sees exactly one model request, and the turn ends as an error.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PersistentHandle, startPersistent } from "../../src/shell/persistent.js";
import type { RunSession } from "../../src/shell/run.js";

const MODEL = "gpt-5.6-sol";
const LIMIT_BODY = JSON.stringify({ error: { type: "usage_limit_reached", message: "limit" } });

type Transport = "SSE" | "WebSocket";
type Mode = "refuse" | "silent";

const handles: PersistentHandle[] = [];
let root: string;
let server: ReturnType<typeof Bun.serve> | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-probe-ws-579-"));
});
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.shutdown();
  server?.stop(true);
  server = undefined;
  rmSync(root, { recursive: true, force: true });
});

async function startCodexAgent(base: string): Promise<PersistentHandle> {
  const dir = join(root, "agent-a");
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"), { recursive: true });
  writeFileSync(join(dir, "soul.md"), "You are Testbot.");
  writeFileSync(
    join(dir, "bob.yaml"),
    `agent:\n  id: agent-a\n  role: coder\nprovider:\n  name: openai-codex\n  model: ${MODEL}\n  context_window: 65536\ntools:\n  allow:\n    - read\n`,
  );
  writeFileSync(
    join(dir, ".pi-agent", "models.json"),
    JSON.stringify({ providers: { "openai-codex": { baseUrl: base } } }),
  );
  const token = `x.${btoa(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account-a" } }),
  )}.x`;
  writeFileSync(
    join(dir, ".pi-agent", "auth.json"),
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: token,
        refresh: "fixture-refresh",
        expires: Date.now() + 86_400_000,
        accountId: "account-a",
      },
    }),
    { mode: 0o600 },
  );
  const handle = await startPersistent({ name: "agent-a", agentsRoot: root, log: () => {} });
  handles.push(handle);
  return handle;
}

describe("a probe over each transport (#579 slice 4)", () => {
  for (const transport of ["SSE", "WebSocket"] as const) {
    for (const mode of ["refuse", "silent"] as const) {
      it(`${transport}, ${mode}: one request, and the turn ends as an error`, async () => {
        let posts = 0;
        let frames = 0;
        server = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch(request, self) {
            if (request.headers.get("upgrade") === "websocket") {
              if (transport === "WebSocket" && self.upgrade(request)) return undefined;
              return new Response(null, { status: 404 });
            }
            if (transport !== "SSE") return new Response(null, { status: 404 });
            posts += 1;
            if (mode === "refuse") {
              return new Response(LIMIT_BODY, {
                status: 429,
                headers: { "content-type": "application/json" },
              });
            }
            // Accept and never answer: the probe's own timeout ends it.
            return new Promise<Response>(() => {});
          },
          websocket: {
            message(socket) {
              frames += 1;
              if (mode === "refuse") {
                const { error } = JSON.parse(LIMIT_BODY);
                socket.send(
                  JSON.stringify({ type: "error", error, status_code: 429, headers: {} }),
                );
              }
            },
          },
        });
        const handle = await startCodexAgent(`http://127.0.0.1:${server.port}`);
        const session = handle.session as RunSession;
        const restore = session.beginProbe?.(1_000);
        expect(restore).toBeDefined();
        try {
          await handle.session.prompt("probe");
        } catch {
          // A prompt that timed out may reject; the message state is the evidence.
        } finally {
          restore?.();
        }
        const messages = (handle.session as unknown as { messages: Array<Record<string, unknown>> })
          .messages;
        const last = [...messages].reverse().find((message) => message.role === "assistant");
        expect(last?.stopReason).toBe("error");
        if (transport === "SSE") expect(posts).toBe(1);
        else expect(frames).toBe(1);
        // The wording differs per transport; the fact is that it ended as an error.
        expect(String(last?.errorMessage ?? "").length).toBeGreaterThan(0);
      }, 20_000);
    }
  }
});
