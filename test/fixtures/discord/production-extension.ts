// Runs the production discord extension (src/capabilities/discord/index.ts)
// in a real pi session with the real turn admission, in its own process
// because mock.module is process-wide. RecordingClient stands in for
// DiscordJsClient. Prints the channel posts as one JSON line.
import { mock } from "bun:test";
import * as realDiscordJsClient from "../../../src/capabilities/discord/discord-js-client.js";
import { RecordingClient, realSession } from "../../capabilities/discord/real-session-harness.js";

mock.module("../../../src/capabilities/discord/discord-js-client.js", () => ({
  ...realDiscordJsClient,
  DiscordJsClient: RecordingClient,
}));

const live = await realSession(
  [{ tool: "discord_reply", args: { channelId: "111", text: "tool post" } }, { text: "final" }],
  "production",
);
try {
  live.fire("1001", "<@1> first");
  await live.settle();
  console.log(
    JSON.stringify(live.client.replies.map((r) => ({ channelId: r.channelId, text: r.text }))),
  );
} finally {
  await live.cleanup();
}
process.exit(0);
