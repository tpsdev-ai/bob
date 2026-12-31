// bob#613: what bob keeps of the lines of the talk's own model program. The rest of it is in
// talk-613.test.ts, with the built talk in a terminal.

import { afterEach, expect, it, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startPrivateModel } from "../../src/shell/private-model.js";
import { until, WAIT_MS } from "./terminal-613.js";

const BUILT = fileURLToPath(new URL("../../dist/shell/private-model.js", import.meta.url));

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("own-model-lines: once the model is loaded, bob empties the pipe, keeps no text and says no last line", async () => {
  const root = mkdtempSync(join(tmpdir(), "bob-613-model-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const program = join(root, "program");
  // Two long texts, one with an end of line and one without: each is more than a pipe holds.
  const text = `/usr/bin/awk 'BEGIN { for (i = 0; i < 20000; i++) printf "mark-text " }'`;
  writeFileSync(
    program,
    `#!/bin/sh
echo "loading"
echo "listening on http://localhost:4242"
until [ -e '${root}/go' ]; do /bin/sleep 0.02; done
${text}; echo; ${text}
: > '${root}/written'
until [ -e '${root}/end' ]; do /bin/sleep 0.02; done
`,
    { mode: 0o755 },
  );
  const spawned = spyOn(childProcess, "spawn");
  cleanups.push(() => spawned.mockRestore());
  const ended: string[] = [];
  const paths = { program, modelFile: join(root, "model.gguf") };
  const server = await startPrivateModel(paths, 8192, (last) => ended.push(last));
  expect(server.endpoint).toBe("http://127.0.0.1:4242/v1");
  const child = spawned.mock.results[0]?.value as childProcess.ChildProcess;
  cleanups.push(() => child.kill("SIGKILL"));

  // Nobody gets the text, and it does not wait in the stream either.
  expect(child.stdout?.listenerCount("data")).toBe(0);
  writeFileSync(join(root, "go"), "");
  await until(
    () => existsSync(join(root, "written")),
    () => "the program stopped at a full pipe",
  );
  await until(
    () => child.stdout?.readableLength === 0,
    () => "text is left in the stream",
  );
  expect(child.stdout?.readableFlowing).toBe(true);
  writeFileSync(join(root, "end"), "");
  await until(
    () => ended.length > 0,
    () => "the end was not told",
  );
  expect(ended).toEqual([""]);
});

it("own-model-lines: under Node, a line that came together with the one that names the port is not told", () => {
  const root = mkdtempSync(join(tmpdir(), "bob-613-model-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const program = join(root, "program");
  // One write for both lines, and then the end.
  const both = "listening on http://localhost:4242\\nmark-text\\n";
  writeFileSync(program, `#!/bin/sh\nprintf '${both}'\n`, { mode: 0o755 });
  const start = `
import { startPrivateModel } from ${JSON.stringify(BUILT)};
const [, program] = process.argv;
const say = (what) => console.log(JSON.stringify(what));
const server = await startPrivateModel({ program, modelFile: "/model.gguf" }, 8192, (last) => say({ last }));
say(server.endpoint);
`;
  const node = Bun.spawnSync(["node", "--input-type=module", "-e", start, program], {
    timeout: WAIT_MS,
  });
  expect(node.stderr.toString()).toBe("");
  expect(node.stdout.toString()).toBe('"http://127.0.0.1:4242/v1"\n{"last":""}\n');
  expect(node.exitCode).toBe(0);
});
