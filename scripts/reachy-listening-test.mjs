#!/usr/bin/env node
// bob#356 — the guided listening test, run by a person at the device.
//
//   node scripts/reachy-listening-test.mjs --socket <path> --wake-name <name> \
//     --version <sidecar version> --wake-model-sha256 <hex> --stt-model-sha256 <hex> \
//     [--only <step>[,<step>...]]
//
// The listening step always runs first, also with --only: without it the rest
// would say nothing about the ears.
//
// Run from a built checkout. The steps are in lib/reachy-listening-test.mjs; this
// file only parses the arguments, reads the person's Enter and prints lines.
import { randomInt } from "node:crypto";
import { writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { listeningTest, printable } from "./lib/reachy-listening-test.mjs";

const USAGE =
  "usage: node scripts/reachy-listening-test.mjs --socket <path> --wake-name <name> " +
  "--version <sidecar version> --wake-model-sha256 <hex> --stt-model-sha256 <hex> " +
  "[--only <step>[,<step>...]]\n" +
  "--only adds steps after the listening step, which always runs first.";

function parseArgs(argv) {
  const out = {};
  const names = {
    "--socket": "socket",
    "--wake-name": "wakeName",
    "--version": "version",
    "--wake-model-sha256": "wakeModelSha256",
    "--stt-model-sha256": "sttModelSha256",
    "--only": "only",
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const key = names[flag];
    if (!key) throw new Error(`unknown argument: ${flag}`);
    if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
    const value = argv[i + 1];
    i += 1;
    if (out[key] !== undefined) throw new Error(`${flag} is given twice`);
    if (key === "only") {
      const steps = value.split(",").filter((name) => name !== "");
      if (steps.length === 0) throw new Error("--only names no step");
      out.only = steps;
    } else {
      out[key] = value;
    }
  }
  for (const key of ["socket", "wakeName", "version", "wakeModelSha256", "sttModelSha256"]) {
    if (!out[key])
      throw new Error(`missing --${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
  return out;
}

const write = (line) => {
  writeSync(1, `${line}\n`);
};
let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err) {
  write(`listening test: ${printable(err.message)}`);
  write(USAGE);
  process.exit(2);
}

process.on("SIGINT", () => {
  write("interrupted");
  process.exit(130);
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lines = rl[Symbol.asyncIterator]();

const expect = {
  version: args.version,
  profile: "voice",
  wakeName: args.wakeName,
  generation: randomInt(1, 2 ** 31),
  capture: true,
  wakeModelSha256: args.wakeModelSha256,
  sttModelSha256: args.sttModelSha256,
};

write(`listening test on ${printable(args.socket)} for the wake name ${printable(args.wakeName)}`);
write("Press Enter alone to skip the step that runs; Ctrl-C ends the run.");

let result;
try {
  result = await listeningTest({
    socket: args.socket,
    expect,
    only: args.only,
    lines,
    out: write,
    showText: process.stdout.isTTY === true,
  });
} catch (err) {
  write(`listening test: ${printable(err instanceof Error ? err.message : String(err))}`);
  process.exit(1);
}
rl.close();
write(
  result.exit === 0 ? "exit: every step that was asked for is ok" : "exit: a step did not pass",
);
process.exit(result.exit);
