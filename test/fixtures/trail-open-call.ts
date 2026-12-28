// bob#625 step B: a process left in the middle of a model request. The parent
// test kills it with SIGKILL and reads the trail it left behind.
//
// BOB_TRAIL_HOME names the home whose .bob/trail receives the lines;
// BOB_TRAIL_AGENT names the agent.

import { recordModelStream } from "../../src/shell/trail/model-call.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";

const home = process.env.BOB_TRAIL_HOME;
const agent = process.env.BOB_TRAIL_AGENT;
if (home === undefined || agent === undefined) {
  console.error("a trail home and agent are required");
  process.exit(2);
}

const recorder = new TrailRecorder({ agent, home });
recorder.start({ ver: "1.0.0", pid: process.pid });
const stream = recordModelStream(
  () => new Promise(() => {}),
  recorder,
  () => "turn",
);
void stream({ provider: "prov-a", id: "model-a" } as never, {} as never);

// A pending promise alone does not keep the loop alive; this does.
setInterval(() => {}, 1_000);
