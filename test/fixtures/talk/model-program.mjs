// bob#613: stands in for llama-server in test/shell/talk-613.test.ts. It asks for the key, and
// answers a question with a lookup first and then with `own: <question>`, and `after <question>` for
// the one before it, when that came with its own answer. It writes no question down.
import { appendFileSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [root, mode, ...args] = process.argv.slice(2);
/** Waits when the pipe is full, as the real program does. */
const say = (line) => writeSync(1, `${line}\n`);
process.on("SIGTERM", () => {
  writeFileSync(join(root, "program-told"), "to end");
  if (mode !== "stubborn") process.exit(0);
});
if (mode === "stubborn") process.on("SIGHUP", () => {});
if (mode === "no model") {
  console.error("error: no such model");
  process.exit(1);
}
const server = createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${process.env.LLAMA_API_KEY}`) {
    res.writeHead(401).end();
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  appendFileSync(join(root, "program-asked"), "a question\n");
  const { messages } = JSON.parse(body);
  const question = messages.find(({ role }) => role === "user").content;
  say(`0.1 I srv the text of a careless version: ${question}`);
  if (mode === "dies") process.exit(1);
  // More than a pipe holds: bob has to go on reading.
  say("0.1 I srv a long line".repeat(20_000));
  const day = { start: "2026-12-23T00:00:00", end: "2026-12-24T00:00:00" };
  const call = { name: "calendar_events", arguments: JSON.stringify(day) };
  // What bob hands over of earlier questions comes as a result too, and is no lookup.
  const isEarlier = (m) => m.role === "tool" && m.tool_call_id === "earlier_in_this_talk";
  const lookedUp = (m) => m.role === "tool" && !isEarlier(m);
  const handedOver = messages.find(isEarlier);
  const last = handedOver && JSON.parse(handedOver.content).earlier.at(-1);
  const after = last?.answer.startsWith(`own: ${last.question}`) ? `, after ${last.question}` : "";
  const said = messages.some(lookedUp)
    ? { delta: { content: `own: ${question}${after}` }, finish_reason: "stop" }
    : {
        delta: { tool_calls: [{ index: 0, id: "c", type: "function", function: call }] },
        finish_reason: "tool_calls",
      };
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = JSON.stringify({ id: "1", choices: [{ index: 0, ...said }] });
  res.end(`data: ${chunk}\n\ndata: [DONE]\n\n`);
});
server.listen(0, "127.0.0.1", async () => {
  const { port } = server.address();
  const { env } = process;
  const started = { args, cwd: process.cwd(), env: Object.keys(env), key: env.LLAMA_API_KEY };
  writeFileSync(
    join(root, "program.json"),
    JSON.stringify({ ...started, port, pid: process.pid, bob: process.ppid }),
  );
  if (mode === "late") await sleep(1_500);
  if (mode === "never ready") return;
  say("0.1 I srv load_model: loading model");
  const ready = `0.2 I srv server_on_li: listening on http://localhost:${port}`;
  if (mode === "ready and gone") {
    // In one write: bob reads both lines together.
    say(`${ready}\n0.3 I srv a line behind it`);
    process.exit(1);
  }
  say(ready);
});
