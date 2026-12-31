// bob#613: the talk's own model program, a llama-server that is told to end when the talk is over. It
// takes a question only with a random key, which it gets in its environment, and names its port on a
// pipe that only bob reads.

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { PrivateModelProgram } from "./bob-yaml.js";

/** Where the talk's own model answers, and the key it asks for. */
export interface PrivateModelServer {
  readonly endpoint: string;
  readonly key: string;
}

/** The part in brackets waits until the pipe from bob closes, also after a SIGKILL of bob. It asks the
 *  program, which is `$$`, to end, and after five seconds ends it. A closed terminal does not stop it. */
const WITH_BOB = [
  "exec 3<&0 2>&1;",
  '(trap "" HUP INT TERM; read -r _ <&3; kill $$;',
  "for _ in 1 2 3 4 5; do /bin/sleep 1; kill -0 $$ || exit; done; kill -9 $$)",
  '>/dev/null 2>&1 & exec "$0" "$@" </dev/null 3<&-',
].join(" ");

/** Starts the program; resolves when the model is loaded. `ended` is called once and never before this
 *  returns, when the program is gone or cannot be started: with the reason or its last line when it was
 *  never ready, else with "". */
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
  return await new Promise((resolve) => {
    let last = "it wrote nothing";
    let over = false;
    const end = (why: string): void => {
      if (!over) ended(why);
      over = true;
    };
    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      child = spawn("/bin/sh", ["-c", WITH_BOB, program, ...flags], {
        stdio: ["pipe", "pipe", "ignore"],
        // No variable of bob's: one could turn on a log of the questions. Node would pass on the
        // second one by itself. The program also looks for its libraries where it is started: not
        // in a folder of this account.
        env: { LLAMA_API_KEY: key, NODE_V8_COVERAGE: undefined },
        cwd: "/",
      });
    } catch (err) {
      // For example a path that is too long for any program.
      setImmediate(end, (err as Error).message);
      return;
    }
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      last = line;
      const port = /listening on http:\/\/[^\s:]+:(\d+)$/.exec(line)?.[1];
      if (port === undefined) return;
      // From here on no text is kept, but the pipe is emptied: the program must not stop at a full one.
      last = "";
      lines.close();
      child.stdout.resume();
      resolve({ endpoint: `http://127.0.0.1:${port}/v1`, key });
    });
    child.on("error", (err) => end(err.message));
    child.on("close", () => end(last));
  });
}
