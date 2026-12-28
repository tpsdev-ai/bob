// bob#234 — the key of a conversation, and one that goes although its session fails to
// become idle. test/shell/job-conversations-234.test.ts runs the rest in the persistent
// runtime.
import { describe, expect, it } from "bun:test";
import { conversationKey, createConversations } from "../../src/shell/conversations.js";
import type { RunSession } from "../../src/shell/run.js";

describe("the conversations that are kept (#234)", () => {
  it("have one key for each channel id, and a direct message another one than a server channel", () => {
    const keys = [{}, { guildId: "900" }, { guildId: "900", channelId: "101" }].map((place) =>
      conversationKey({ kind: "discord", channelId: "100", ...place }),
    );
    expect(keys).toEqual([
      '["discord","dm","100"]',
      '["discord","server","100"]',
      '["discord","server","101"]',
    ]);
  });

  it("close a session whose wait for idle fails", async () => {
    const conversations = createConversations(1);
    const closed: string[] = [];
    const session = {
      waitForIdle: () => Promise.reject(new Error("stale")),
    } as unknown as RunSession;
    const none = () => new Error("closed");
    const first = await conversations.take("first", none);
    first.sessions.set(0, { session, close: () => void closed.push("first") });
    conversations.ended(first, Promise.resolve());
    expect((await conversations.take("second", none)).sessions.size).toBe(0);
    expect(closed).toEqual(["first"]);
  });
});
