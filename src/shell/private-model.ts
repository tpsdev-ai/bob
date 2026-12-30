// bob#613: the talk's own model program, a llama-server that runs as long as the talk. It takes a
// question only with a key that only this process has, and names its port on a pipe that only this
// process reads: no other account can ask it or take its place.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import type { PrivateModelProgram } from "./bob-yaml.js";

/** Where the talk's own model answers, and the key it asks for. */
export interface PrivateModelServer {
  readonly endpoint: string;
  readonly key: string;
}

/** `kill` runs when the pipe from bob closes, also after a SIGKILL of bob. `$$` is the program. */
const WITH_BOB =
  'exec 3<&0 2>&1; (read -r _ <&3; kill $$) >/dev/null 2>&1 & exec "$0" "$@" </dev/null 3<&-';

/** Starts the program; resolves when the model is loaded. `ended` is called when it is gone, before
 *  or after that, with its last line from before the first question. */
export async function startPrivateModel(
  { program, modelFile }: PrivateModelProgram,
  contextWindow: number,
  ended: (lastLine: string) => void,
): Promise<PrivateModelServer> {
  const key = randomBytes(32).toString("hex");
  const flags = [
    ...["--model", modelFile, "--host", "127.0.0.1", "--port", "0", "--offline"],
    ...["--no-ui", "--no-slots", "--parallel", "1", "--cache-ram", "0"],
    ...["--ctx-size", String(contextWindow)],
  ];
  const child = spawn("/bin/sh", ["-c", WITH_BOB, program, ...flags], {
    stdio: ["pipe", "pipe", "ignore"],
    // Nothing of bob's environment: a variable could turn on a log of the questions. The program
    // also looks for its libraries where it is started: not in a folder of this account.
    env: { LLAMA_API_KEY: key },
    cwd: "/",
  });
  return await new Promise((resolve) => {
    let last = "it wrote nothing";
    let ready = false;
    // Read to the end: the program must not stop at a full pipe. After the first line no text is kept.
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (ready) return;
      last = line;
      const port = /listening on http:\/\/[^\s:]+:(\d+)$/.exec(line)?.[1];
      if (port === undefined) return;
      ready = true;
      resolve({ endpoint: `http://127.0.0.1:${port}/v1`, key });
    });
    child.on("error", (err) => ended(err.message));
    child.on("close", () => ended(ready ? "" : last));
  });
}
