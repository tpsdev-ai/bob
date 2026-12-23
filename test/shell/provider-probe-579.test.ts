// bob#579 slice 4 — after a probe the session's own retry setting is as before.
// Through the real pi session (the built-in Codex adapter, a local server) and
// the real admission: a server that answers 500 gets the same number of
// requests before any probe and after a probe that answered and one refused.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { type PersistentHandle, startPersistent } from "../../src/shell/persistent.js";
import type { RunSession } from "../../src/shell/run.js";

const MODEL = "gpt-x";

type Mode = "fail" | "ok";

const servers: Server[] = [];
const handles: PersistentHandle[] = [];
let root: string;

function answerStream(): string {
  const chunk = (delta: unknown, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 0,
      model: MODEL,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  return `${chunk({ role: "assistant", content: "pong" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
}

async function start(mode: {
  current: () => Mode;
}): Promise<{ handle: PersistentHandle; seen: number[] }> {
  const seen: number[] = [];
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      seen.push(Date.now());
      if (mode.current() === "ok") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(answerStream());
        return;
      }
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "boom", type: "server_error" } }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const dir = join(root, "agent-a");
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, ".pi-agent"), { recursive: true });
  writeFileSync(join(dir, "soul.md"), "You are Testbot.");
  writeFileSync(
    join(dir, "bob.yaml"),
    `agent:\n  id: agent-a\n  role: coder\nprovider:\n  name: openai\n  model: ${MODEL}\n  context_window: 65536\ntools:\n  allow:\n    - read\n`,
  );
  writeFileSync(
    join(dir, ".pi-agent", "models.json"),
    JSON.stringify({
      providers: {
        openai: {
          baseUrl: base,
          api: "openai-completions",
          models: [
            {
              id: MODEL,
              name: "fixture",
              api: "openai-completions",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 65536,
              maxTokens: 4096,
            },
          ],
        },
      },
    }),
  );
  writeFileSync(
    join(dir, ".pi-agent", "auth.json"),
    JSON.stringify({ openai: { type: "api_key", key: "sk-fixture" } }),
    { mode: 0o600 },
  );
  const handle = await startPersistent({ name: "agent-a", agentsRoot: root, log: () => {} });
  handles.push(handle);
  return { handle, seen };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bob-probe-579-"));
});
afterEach(async () => {
  while (handles.length > 0) await handles.pop()?.shutdown();
  while (servers.length > 0) {
    const server = servers.pop();
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
  rmSync(root, { recursive: true, force: true });
});

describe("the session's retry setting after a probe (#579 slice 4)", () => {
  it("the same number of requests reaches a 500 server before and after a probe", async () => {
    const mode = { current: (): Mode => "fail" };
    const { handle, seen } = await start(mode);
    const attempt = async (): Promise<number> => {
      const before = seen.length;
      // pi waits 2, 4 and 8 seconds between its own retries; the test only counts
      // them. A probe rebuilds the settings, so this is set for each attempt.
      (
        handle.session as unknown as {
          settingsManager: { applyOverrides(overrides: object): void };
        }
      ).settingsManager.applyOverrides({ retry: { baseDelayMs: 5 } });
      await handle.admitTurn({ kind: "cron", job: "a" }, "go").catch(() => undefined);
      const retry = (
        handle.session as unknown as {
          settingsManager: {
            getProviderRetrySettings(): { maxRetries?: number; timeoutMs?: number };
          };
        }
      ).settingsManager.getProviderRetrySettings();
      // The attempt's values were in the stream options, not the settings: the
      // session's own retry state is exactly as it was.
      expect(retry.maxRetries).toBeUndefined();
      expect(retry.timeoutMs).toBeUndefined();
      return seen.length - before;
    };
    const probe = async (probeMode: Mode): Promise<number> => {
      mode.current = () => probeMode;
      const before = seen.length;
      const session = handle.session as RunSession;
      const { agent } = handle.session as unknown as { agent: { streamFunction: unknown } };
      const own = agent.streamFunction;
      const restore = session.beginProbe?.(2_000);
      if (restore === undefined) throw new Error("the session has no probe control");
      try {
        await handle.session.prompt("probe");
      } finally {
        restore();
      }
      expect(agent.streamFunction).toBe(own);
      const retry = (
        handle.session as unknown as {
          settingsManager: {
            getProviderRetrySettings(): { maxRetries?: number; timeoutMs?: number };
          };
        }
      ).settingsManager.getProviderRetrySettings();
      // The attempt's values were in the stream options, not the settings: the
      // session's own retry state is exactly as it was.
      expect(retry.maxRetries).toBeUndefined();
      expect(retry.timeoutMs).toBeUndefined();
      return seen.length - before;
    };

    // pi's own default: one request and three agent retries per failed turn.
    const baseline = await attempt();
    expect(baseline).toBe(4);

    // A probe that answered is one request; the next failed turn still retries
    // exactly as it did before any probe.
    expect(await probe("ok")).toBe(1);
    mode.current = () => "fail";
    expect(await attempt()).toBe(baseline);

    // A probe that was refused is one request too, and the retries are unchanged.
    expect(await probe("fail")).toBe(1);
    mode.current = () => "fail";
    expect(await attempt()).toBe(baseline);
  });
});
