import { afterEach, describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { realSession } from "./real-session-harness.js";

// Harness and its substitutions: real-session-harness.ts.

const fixture = fileURLToPath(
  new URL("../../fixtures/discord/production-extension.ts", import.meta.url),
);

let live: Awaited<ReturnType<typeof realSession>> | undefined;
afterEach(async () => {
  await live?.cleanup();
  live = undefined;
});

describe("discord capability — a real pi session with a scripted model (bob#527)", () => {
  it("a turn whose model calls discord_reply and then answers makes one post; the next turn's final text posts", async () => {
    live = await realSession([
      { tool: "discord_reply", args: { channelId: "111", text: "tool post" } },
      { text: "final one" },
      { text: "final two" },
    ]);
    live.fire("1001", "<@1> first");
    await live.settle();
    expect(live.client.replies).toEqual([
      { channelId: "111", text: "tool post", replyTo: undefined },
    ]);
    const result = live.messages.find((message) => message.role === "toolResult");
    expect(result?.toolName).toBe("discord_reply");
    expect(result?.content).toEqual([{ type: "text", text: "posted to 111 as message msg-1" }]);
    expect(result?.details).toEqual({ channelId: "111", messageId: "msg-1" });
    live.fire("1002", "<@1> second");
    await live.settle();
    expect(live.client.replies).toEqual([
      { channelId: "111", text: "tool post", replyTo: undefined },
      { channelId: "111", text: "final two", replyTo: undefined },
    ]);
  }, 30_000);

  it("the production extension entry point gives discord_reply the caller's admission: one post for tool reply plus final text", async () => {
    // mock.module is process-wide in bun, so the fixture runs in its own process.
    const proc = Bun.spawn([process.execPath, fixture], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill(), 60_000);
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    clearTimeout(timer);
    expect(code).toBe(0);
    expect(JSON.parse(out.trim().split("\n").pop() ?? "")).toEqual([
      { channelId: "111", text: "tool post" },
    ]);
  }, 90_000);
});
