#!/usr/bin/env node
// bob#356 — the listening test on the real device.
//
//   node scripts/reachy-listening-test.mjs --socket <path> --wake-name <name> \
//     --version <sidecar version> --wake-model-sha256 <hex> --stt-model-sha256 <hex> \
//     [--only <exercise>[,<exercise>...]]
//
// The command SHOWS what the sidecar reports and one person judges it with the
// table in sidecar/reachy-voice/RUNBOOK.md, section 9. Exit 0 says only that
// the exercises were run.
import { randomInt, randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import { Value } from "typebox/value";
import { UnixSocketReachyClient } from "../dist/capabilities/reachy/client.js";
import { WAKE_NAME_SCHEMA } from "../dist/capabilities/reachy/config.js";
import { afterName, saysSomething } from "../dist/capabilities/reachy/policy.js";
import {
  checkEarsHealth,
  checkMouthHealth,
  configureArgs,
  decodeLine,
  EARS_CODES,
  EARS_STATES,
  earsFailureLabel,
} from "../dist/capabilities/reachy/wire.js";

export const EXERCISES = ["phrase", "pause", "talk", "playback", "long-line", "mute", "cable"];

const USAGE =
  "usage: node scripts/reachy-listening-test.mjs --socket <path> --wake-name <name> " +
  "--version <sidecar version> --wake-model-sha256 <hex> --stt-model-sha256 <hex> " +
  "[--only <exercise>[,<exercise>...]]";

/** A text from outside, as one printable line: no control or format characters. */
export function printable(text) {
  return String(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
}

const FLAGS = {
  "--socket": "socket",
  "--wake-name": "wakeName",
  "--version": "version",
  "--wake-model-sha256": "wakeModelSha256",
  "--stt-model-sha256": "sttModelSha256",
  "--only": "only",
};

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const key = FLAGS[flag];
    if (!key) throw new Error(`unknown argument: ${flag}`);
    if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
    const value = argv[i + 1];
    i += 1;
    if (out[key] !== undefined) throw new Error(`${flag} is given twice`);
    if (key === "only") {
      const names = value.split(",").filter((name) => name !== "");
      if (names.length === 0) throw new Error("--only names no exercise");
      const unknown = names.find((name) => !EXERCISES.includes(name));
      if (unknown !== undefined) throw new Error(`unknown exercise: ${unknown}`);
      out.only = names;
    } else {
      out[key] = value;
    }
  }
  for (const key of ["socket", "wakeName", "version", "wakeModelSha256", "sttModelSha256"]) {
    if (!out[key])
      throw new Error(`missing --${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
  if (!Value.Check(WAKE_NAME_SCHEMA, out.wakeName)) throw new Error("the wake name is not valid");
  return out;
}

const nowMs = () => Number(process.hrtime.bigint() / 1_000_000n);
const TIMEOUT = Symbol("timeout");
const FATAL = Symbol("fatal");

function bounded(promise, ms) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** The one writer: every line this command prints on stdout passes through
 *  `printable`; the client writes its own errors to stderr. */
function createWriter() {
  return (line) => writeSync(1, `${printable(line)}\n`);
}

/** The enters typed on stdin: one per `\n`. What stands there without a `\n`
 *  when stdin ends is nothing. */
function readStdin(input) {
  const queue = [];
  const waiters = [];
  let buffer = "";
  let ended = false;
  const deliver = (line) => {
    const waiter = waiters.shift();
    if (waiter === undefined) queue.push(line);
    else waiter({ done: false, value: line });
  };
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buffer += chunk;
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      deliver(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }
  });
  input.on("end", () => {
    ended = true;
    while (waiters.length > 0) waiters.shift()({ done: true, value: undefined });
  });
  return {
    ended: () => ended && queue.length === 0,
    next() {
      if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() });
      if (ended) return Promise.resolve({ done: true, value: undefined });
      return new Promise((resolve) => waiters.push(resolve));
    },
    close() {
      input.pause();
      input.removeAllListeners("data");
      input.removeAllListeners("end");
    },
  };
}

function healthText(health, expect) {
  const ears = health.ears ?? {};
  const state = EARS_STATES.find((known) => known === ears.state);
  const code = EARS_CODES.find((known) => known === ears.code);
  let text;
  if (state === undefined) text = "ears: unknown state";
  else if (state === "error") text = `ears: error ${code ?? "unknown code"}`;
  else text = `ears: ${state}`;
  if (health.muted) text += ", muted";
  const refused = checkEarsHealth(health, expect).map((failure) =>
    failure.field === "capture" && health.capture === false
      ? `${failure.field} (the sidecar reports it off)`
      : earsFailureLabel(failure),
  );
  if (refused.length > 0) text += `, not as this test needs it: ${refused.join(", ")}`;
  return text;
}

/** Connect, configure and take the client's first line (it skips blank ones). Returns null, or the reason the
 *  handshake failed. */
async function handshake(client, expect, state) {
  const opened = await bounded(client.connect(), 5_000).catch((err) => err);
  if (opened === TIMEOUT) return "the connection did not open within 5 s";
  if (opened instanceof Error) return `the connection failed: ${opened.message}`;
  const sent = await bounded(client.send("configure", configureArgs(expect)), 5_000).catch(
    (err) => err,
  );
  if (sent === TIMEOUT) return "the configure write did not complete within 5 s";
  if (sent instanceof Error) return "the configure write failed";
  const first = await bounded(state.first, 5_000);
  if (first === TIMEOUT) return "the client delivered no line within 5 s";
  return state.reason;
}

export async function runListeningTest({
  socket,
  expect,
  only,
  lines,
  out,
  showText,
  makeClient = (path) => new UnixSocketReachyClient({ socket: path }),
}) {
  const started = nowMs();
  const elapsed = () => `${((nowMs() - started) / 1000).toFixed(1)}s`;
  let current = null;
  let lastHealth = null;
  let finished = false;
  const state = { reason: null, first: null, resolveFirst: null };
  state.first = new Promise((resolve) => {
    state.resolveFirst = resolve;
  });
  let signalFatal = () => {};
  const fatal = new Promise((resolve) => {
    signalFatal = resolve;
  });
  const endRun = (reason) => {
    if (state.reason !== null || finished) return;
    state.reason = reason;
    out(reason);
    signalFatal();
  };
  const client = makeClient(socket);

  function printHealth(health) {
    const text = healthText(health, expect);
    if (text === lastHealth) return;
    lastHealth = text;
    out(`${elapsed()} ${text}`);
    if (current !== null) current.ears += 1;
  }

  function printTranscript(transcript) {
    const text = transcript.text;
    const after = afterName(text, expect.wakeName);
    const said = saysSomething(after) ? after : undefined;
    const words = (value) => `(${value.length} UTF-16 units, shown only on a terminal)`;
    let line = showText ? `heard: ${text}` : `heard: ${words(text)}`;
    if (after === undefined) line += ", no name in it";
    else if (said === undefined) line += ", after the name: no letter or number";
    else line += `, after the name: ${showText ? said : words(said)}`;
    out(`${elapsed()} ${line}`);
    if (current !== null) {
      current.transcripts += 1;
      if (said !== undefined) current.after += 1;
    }
  }

  let sawFirst = false;
  client.onLine((raw) => {
    if (finished || state.reason !== null) return;
    const decoded = decodeLine(raw);
    if (!sawFirst) {
      sawFirst = true;
      if (decoded.kind !== "health") {
        endRun(
          decoded.kind === "malformed"
            ? `the decoder refused a line: ${decoded.reason}`
            : "the client's first line is not a health line",
        );
      } else {
        const bad = checkMouthHealth(decoded.health, expect);
        if (bad.length > 0)
          endRun(`the first health line failed the mouth check: ${bad.join(", ")}`);
        else printHealth(decoded.health);
      }
      state.resolveFirst();
      return;
    }
    if (decoded.kind === "malformed") {
      endRun(`the decoder refused a line: ${decoded.reason}`);
    } else if (decoded.kind === "health") {
      const bad = checkMouthHealth(decoded.health, expect);
      if (bad.length > 0) endRun(`a health line failed the mouth check: ${bad.join(", ")}`);
      else printHealth(decoded.health);
    } else if (decoded.kind === "transcript") {
      printTranscript(decoded.transcript);
    } else if (decoded.kind === "playback") {
      const { playbackId, phase } = decoded.playback;
      if (current !== null && playbackId === current.playbackId)
        out(`${elapsed()} playback ${phase}`);
      else out(`${elapsed()} another playback: ${phase}`);
    }
  });
  client.onClose(() => {
    if (!finished && state.reason === null) endRun("the sidecar closed the connection");
    state.resolveFirst();
  });

  const reason = await handshake(client, expect, state);
  if (reason !== null) {
    finished = true;
    client.disconnect();
    if (state.reason === null) out(reason);
    return 1;
  }

  /** Waits for the person's Enter; false when the run has ended before it. */
  const enter = async () => {
    const next = await Promise.race([lines.next(), fatal.then(() => FATAL)]);
    if (next === FATAL || state.reason !== null) return false;
    if (next.done) endRun("the end of stdin");
    return !next.done;
  };

  const wanted = only && only.length > 0 ? only : EXERCISES;
  // These two send their line at once; in the others the person acts, and can wait.
  const sendsFirst = wanted[0] === "playback" || wanted[0] === "long-line";
  out(
    `Say something. Wait until the last ears line is listening, without muted and without anything not as this test needs it${sendsFirst ? ", then press Enter" : ""}.`,
  );
  const ready = !sendsFirst || (await enter());
  for (const name of ready ? wanted : []) {
    if (state.reason !== null) break;
    if (lines.ended?.()) {
      endRun("the end of stdin");
      break;
    }
    current = { playbackId: null, transcripts: 0, after: 0, ears: 0 };
    if (name === "phrase") {
      out(`phrase: ask five questions, each "Hey ${expect.wakeName}, ...".`);
      out("Press Enter after five questions; check what comes after the name.");
    } else if (name === "pause") {
      out(`pause: say the name, wait two seconds, then ask. Do that three times.`);
      out("Press Enter after the third question.");
    } else if (name === "talk") {
      out("talk: talk for a minute without saying the name.");
      out("Press Enter after a minute by your own clock.");
    } else if (name === "playback" || name === "long-line") {
      const text =
        name === "playback"
          ? `Hey ${expect.wakeName}, this is the listening test. Nobody has to answer this.`
          : `${"This line is long on purpose. ".repeat(18).slice(0, 499)}.`;
      current.playbackId = `play_${randomUUID()}`;
      out(`${name}: the command asks the sidecar to speak one line.`);
      out('Press Enter ten seconds after "playback ended".');
      try {
        await client.send("say", { text, playbackId: current.playbackId });
      } catch {
        endRun("the say could not be written");
        break;
      }
      if (state.reason !== null) break;
    } else if (name === "mute") {
      out("mute: press the device's mute button, then press it again.");
      out("Press Enter after the second press.");
    } else {
      out("cable: pull the cable out, put it back, then say something.");
      out("Press Enter when the last ears line is listening, or after a minute.");
    }
    if (!(await enter())) break;
    const counts = current;
    out(
      `${name}: ${counts.transcripts} transcripts, ${counts.after} with a letter or number after the name, ${counts.ears} changes of the ears`,
    );
  }

  finished = true;
  client.disconnect();
  if (state.reason !== null) return 1;
  out("the exercises were run; compare with the table in the RUNBOOK");
  return 0;
}

async function main() {
  const write = createWriter();
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    write(`listening test: ${err.message}`);
    write(USAGE);
    return 2;
  }
  process.on("SIGINT", () => {
    write("interrupted");
    process.exit(130);
  });
  const lines = readStdin(process.stdin);
  const expect = {
    version: args.version,
    profile: "voice",
    wakeName: args.wakeName,
    generation: randomInt(1, 2 ** 31),
    capture: true,
    wakeModelSha256: args.wakeModelSha256,
    sttModelSha256: args.sttModelSha256,
  };
  write(`listening test on ${args.socket} for the wake name ${args.wakeName}`);
  const code = await runListeningTest({
    socket: args.socket,
    expect,
    only: args.only,
    lines,
    out: write,
    showText: process.stdout.isTTY === true,
  });
  lines.close();
  return code;
}

if (import.meta.main) {
  process.exitCode = await main();
}
