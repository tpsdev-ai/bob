// bob#613: what bob keeps of the lines of the talk's own model program, and a start with no file left
// to open. The rest of it is in talk-613.test.ts, with the built talk in a terminal.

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

/** What a process of its own prints that starts `program` with the built code, under Node. With
 *  `noFileLeft`, it has all the files open then that it may open. */
function underNode(program: string, noFileLeft = false) {
  const script = `
import { closeSync, openSync } from "node:fs";
import { startPrivateModel } from ${JSON.stringify(BUILT)};
const [, program, noFileLeft] = process.argv;
const say = (what) => console.log(JSON.stringify(what));
const held = [];
try {
  while (noFileLeft) held.push(openSync("/dev/null"));
} catch {}
const paths = { program, modelFile: "/model.gguf" };
const server = startPrivateModel(paths, 8192, (last) => say({ last }));
for (const file of held) closeSync(file);
server.then(say);
`;
  // A small limit: all these files are open soon.
  const command = 'ulimit -n 256; exec node --input-type=module -e "$0" "$@"';
  const args = [script, program, ...(noFileLeft ? ["yes"] : [])];
  const node = Bun.spawnSync(["sh", "-c", command, ...args], { timeout: WAIT_MS });
  const lines = node.stdout.toString().split("\n").filter(Boolean);
  return { out: lines.map((line) => JSON.parse(line)), err: node.stderr.toString() };
}

it.each([
  "listening on http://localhost:4242",
  "server is listening on http://127.0.0.1:4242 - starting the main loop",
])("own-model-lines: under Node, a line that came together with '%s' is not told", (ready) => {
  const root = mkdtempSync(join(tmpdir(), "bob-613-model-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const program = join(root, "program");
  // One write for both lines, and then the end.
  writeFileSync(program, `#!/bin/sh\nprintf '${ready}\\nmark-text\\n'\n`, { mode: 0o755 });
  const { out, err } = underNode(program);
  expect(err).toBe("");
  const key = expect.stringMatching(/^[0-9a-f]{64}$/);
  expect(out).toEqual([{ endpoint: "http://127.0.0.1:4242/v1", key }, { last: "" }]);
});

it("own-model-lines: under Node, a start with no file left to open is told once, with its reason", () => {
  const { out, err } = underNode("/bin/echo", true);
  expect(err).toBe("");
  expect(out).toEqual([{ last: "spawn /bin/sh EMFILE" }]);
});
