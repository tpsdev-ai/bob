// bob#356 — the guided listening test for the real device, as a library.
//
// A person sits in front of the speakerphone and follows the steps; the
// transcripts reach this terminal and nothing else. What a line from the sidecar
// means is decided by bob's own functions, imported from the built capability;
// how often a step has to succeed is decided here.
import { randomUUID } from "node:crypto";
import { UnixSocketReachyClient } from "../../dist/capabilities/reachy/client.js";
import {
  ECHO_WINDOW_MS,
  estimatedPlaybackMs,
  PLAYBACK_MARGIN_MS,
  SYNTHESIS_ALLOWANCE_MS,
} from "../../dist/capabilities/reachy/echo.js";
import { afterName, saysSomething } from "../../dist/capabilities/reachy/policy.js";
import {
  checkEarsHealth,
  checkMouthHealth,
  configureArgs,
  decodeLine,
  EARS_CODES,
  earsFailureLabel,
} from "../../dist/capabilities/reachy/wire.js";

/** Every wait, in milliseconds; a test passes smaller ones. `say` is how long bob waits for
 *  `started`. The wait for `ended` depends on the line, as in bob; a test sets it as `ended`. */
export const DEFAULT_LIMITS = {
  connect: 3_000,
  handshake: 5_000,
  listen: 60_000,
  phrase: 20_000,
  pause: 20_000,
  talk: 60_000,
  say: SYNTHESIS_ALLOWANCE_MS + PLAYBACK_MARGIN_MS,
  echo: ECHO_WINDOW_MS,
  mute: 30_000,
  cable: 30_000,
};

/** The step of `playback`: a short text that carries the wake name. */
export function playbackSentence(wakeName) {
  return `Hey ${wakeName}, this is the listening test. Nobody has to answer this.`;
}

/** The step of `long-line`: 500 characters, the last one a full stop; the wake
 *  name is not put in. */
export const LONG_LINE = `${"This line is long on purpose. ".repeat(18).slice(0, 499)}.`;

const TIMEOUT = Symbol("timeout");
const SKIP = Symbol("skip");

function nowMs() {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

/** Race a promise against `ms`; resolves TIMEOUT when the wait runs out. */
function bounded(promise, ms) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** The lines from the sidecar, in order, with a bounded take. A failure of the
 *  connection is final: nothing is added after it, what still waits is thrown
 *  away, and every take gives the failure. Every line carries the time of its
 *  arrival. */
function createStream(now) {
  const items = [];
  const waiters = [];
  let fatal = null;
  let delivered = false;
  let sealed = false;
  function flush() {
    while (waiters.length > 0 && (fatal !== null || items.length > 0)) {
      const waiter = waiters.shift();
      if (fatal !== null) {
        delivered = true;
        waiter({ fatal });
      } else {
        waiter({ item: items.shift() });
      }
    }
  }
  return {
    push(item) {
      if (fatal !== null) return;
      items.push({ ...item, at: now() });
      flush();
    },
    fail(reason) {
      if (fatal !== null || sealed) return;
      fatal = reason;
      items.length = 0;
      flush();
    },
    /** The failure no step has taken yet, or null. */
    pendingFatal() {
      return fatal !== null && !delivered ? fatal : null;
    },
    /** The pending failure, taken by the step that is about to run. */
    claimFatal() {
      if (fatal === null || delivered) return null;
      delivered = true;
      return fatal;
    },
    /** The run is over: a close the run itself causes is not a failure. */
    seal() {
      sealed = true;
    },
    /** What waits now, without waiting: a line that came in time is not lost
     *  when the window ends. */
    takeNow() {
      if (fatal !== null) {
        delivered = true;
        return { fatal };
      }
      if (items.length > 0) return { item: items.shift() };
      return { none: true };
    },
    /** Everything that waits now, in arrival order. */
    drain() {
      return items.splice(0, items.length);
    },
    take(ms) {
      if (fatal !== null) {
        delivered = true;
        return { promise: Promise.resolve({ fatal }), cancel: () => {} };
      }
      if (items.length > 0) {
        return { promise: Promise.resolve({ item: items.shift() }), cancel: () => {} };
      }
      let cancel = () => {};
      const promise = new Promise((resolve) => {
        let live = true;
        const waiter = (result) => {
          if (!live) return;
          live = false;
          clearTimeout(timer);
          resolve(result);
        };
        const timer = setTimeout(() => {
          if (!live) return;
          live = false;
          const at = waiters.indexOf(waiter);
          if (at >= 0) waiters.splice(at, 1);
          resolve({ timeout: true });
        }, ms);
        waiters.push(waiter);
        // A caller that stops waiting (a skip) takes its waiter out again, so a
        // later line is never handed to a step that has already ended.
        cancel = () => {
          if (!live) return;
          live = false;
          clearTimeout(timer);
          const at = waiters.indexOf(waiter);
          if (at >= 0) waiters.splice(at, 1);
        };
      });
      return { promise, cancel };
    },
  };
}

/** Enter alone (an empty line) asks to skip the step that runs. One reader for
 *  the whole run; a line that is not empty is ignored. */
function skipSource(lines) {
  let armed = false;
  let deliver = () => {};
  (async () => {
    try {
      for await (const line of lines ?? []) {
        if (armed && typeof line === "string" && line === "") {
          const fire = deliver;
          armed = false;
          deliver = () => {};
          fire();
        }
      }
    } catch {
      // The input ended: there is nothing left that could ask for a skip.
    }
  })();
  return function arm() {
    armed = true;
    return new Promise((resolve) => {
      deliver = () => resolve(SKIP);
    });
  };
}

/** The table at the end: the step, its result and the times it measured, with
 *  no transcript in it. */
export function renderTable(rows) {
  const out = ["--- steps ---"];
  for (const row of rows) {
    const times = Object.entries(row.times ?? {})
      .map(([key, value]) => `${key}=${Math.round(value)}ms`)
      .join(" ");
    const reason = row.reason ? `: ${row.reason}` : "";
    const note = row.note ? `  ${row.note}` : "";
    out.push(`${row.step}  ${row.result}${reason}${note}${times ? `  ${times}` : ""}`);
  }
  return out;
}

/** What the person can do about the two codes that a setup fixes. */
const CODE_HINTS = {
  VOICE_MIC_PERMISSION_REQUIRED: "allow the microphone on the screen of the sidecar's account",
  VOICE_DEVICE_UNAVAILABLE: "check the cable and the record of the microphone",
};

/** The run ends here: a line the decoder refuses, or a closed connection. The
 *  reason never carries the line's text. */
class FatalRun extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/** A transcript is printed as one line; control characters are not printed. */
export function printable(text) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
}

/** The ears are listening: bob's ears check is empty, the state is `listening`, and
 *  the device does not report muted. */
export function earsAreListening(health, expect) {
  return (
    health.muted === false &&
    health.ears?.state === "listening" &&
    checkEarsHealth(health, expect).length === 0
  );
}

/** A health line that the steps outside `listening` accept: the device is not
 *  muted, the ears check is empty and the state is `listening` or `playing`. Any
 *  other line stops the step, with bob's code when it knows it. */
function earsStopped(health, expect) {
  if (health.muted) return { result: "failed", reason: "the device reports muted" };
  const ears = health.ears;
  if (checkEarsHealth(health, expect).length === 0) {
    if (ears?.state === "listening" || ears?.state === "playing") return null;
  }
  const code = EARS_CODES.find((known) => known === ears?.code);
  return {
    result: "failed",
    reason: `the ears stopped listening${code === undefined ? "" : ` (${code})`}`,
  };
}

/** The event loop reads once more before a window is called over: a line that
 *  arrived in time is waiting in the stream, not lost. */
async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

/** The state each step shares: the expected handshake, the limits, the output,
 *  and a take that stops waiting when the person asks to skip. */
function stepContext({ expect, lim, write, stream, skip, latest, send, now, showText }) {
  return {
    expect,
    lim,
    write,
    /** The last health line that arrived, also when a window was over by then. */
    latest,
    send,
    now,
    async take(ms) {
      const pending = stream.take(ms);
      const result = await Promise.race([pending.promise, skip]);
      if (result === SKIP) {
        pending.cancel();
        return { skip: true };
      }
      return result;
    },
    /** The next line whose arrival is inside the window that ends at
     *  `deadline`: `item`, `late` (a line that arrived after it), `none`,
     *  `skip` or `fatal`/`timeout`. */
    async waitUntil(deadline) {
      const left = deadline - now();
      let next = left > 0 ? await this.take(left) : { timeout: true };
      if (next.skip || next.fatal) return next;
      if (next.timeout) {
        await settle();
        next = stream.takeNow();
        if (next.none) return { none: true };
        if (next.fatal) return { fatal: next.fatal };
      }
      if (next.item.at > deadline) return { late: next.item };
      return { item: next.item };
    },
    /** A step, and each prompt inside one, begins with what comes after it: what
     *  waits is dropped. The last health line that arrived decides whether the ears
     *  are still there. */
    begin() {
      stream.drain();
      return earsStopped(latest(), expect);
    },
    fatal(reason) {
      return new FatalRun(reason);
    },
    /** A transcript, or how long it is: the words only on a terminal. */
    transcript(text) {
      write(
        `heard: ${showText ? printable(text) : `${text.length} characters, shown only on a terminal`}`,
      );
    },
    /** What came after the name, or how long it is. */
    after(text) {
      if (text === undefined) return "(nothing)";
      return showText ? printable(text) : `${text.length} characters, shown only on a terminal`;
    },
  };
}

/** 1. `listening`: the ears report `listening` and the ears check is empty. */
async function stepListening(ctx) {
  const started = ctx.now();
  ctx.begin();
  ctx.write("Wait while the ears start listening; do not speak.");
  const printed = new Set();
  let health = ctx.latest();
  const failedOutcome = () => ({
    result: "failed",
    reason: `no acceptable report of listening within ${ctx.lim.listen} ms`,
    times: { wait: ctx.now() - started },
  });
  for (;;) {
    if (health) {
      const ears = health.ears;
      // Only a code that bob knows is printed.
      const code = EARS_CODES.find((known) => known === ears?.code);
      if (code !== undefined && !printed.has(code)) {
        printed.add(code);
        const hint = CODE_HINTS[code];
        ctx.write(`code ${code}${hint ? `: ${hint}` : ""}`);
      }
      if (health.muted && !printed.has("muted")) {
        printed.add("muted");
        ctx.write("the device reports muted: press its mute button");
      }
      const failed = checkEarsHealth(health, ctx.expect).map(earsFailureLabel);
      if (earsAreListening(health, ctx.expect)) {
        return { result: "ok", times: { wait: ctx.now() - started } };
      }
      if (failed.length > 0 && !code) {
        ctx.write(`ears: ${failed.join(", ")}`);
      }
    }
    const next = await ctx.waitUntil(started + ctx.lim.listen);
    if (next.skip) return { result: "skipped" };
    if (next.none) return failedOutcome();
    if (next.late) return failedOutcome();
    if (next.fatal) throw ctx.fatal(next.fatal);
    if (next.item.kind === "health") health = next.item.health;
    else if (next.item.kind === "transcript") ctx.transcript(next.item.transcript.text);
  }
}

/** The steps in the order the person meets them. */
const STEPS = [
  { name: "listening", run: stepListening },
  { name: "phrase", run: stepPhrase },
  { name: "pause", run: stepPause },
  { name: "talk", run: stepTalk },
  { name: "playback", run: stepPlayback },
  { name: "long-line", run: stepLongLine },
  { name: "mute", run: stepMute },
  { name: "cable", run: stepCable },
];

/** The next transcript, or `none` when the wait runs out, or `skip`, or the
 *  outcome of a health line that shows the ears are gone. */
async function waitTranscript(ctx, ms) {
  const deadline = ctx.now() + ms;
  for (;;) {
    const next = await ctx.waitUntil(deadline);
    if (next.skip) return { skip: true };
    if (next.fatal) throw ctx.fatal(next.fatal);
    if (next.none) return { none: true };
    // A line that arrived after the window is not an answer to it.
    if (next.late) return { none: true };
    if (next.item.kind === "health") {
      const stopped = earsStopped(next.item.health, ctx.expect);
      if (stopped) return { failed: stopped };
      continue;
    }
    if (next.item.kind === "transcript") return { transcript: next.item.transcript.text };
  }
}

/** One sentence for the person, and what the transcript gave after the name. */
async function onePhrase(ctx, label, ms) {
  const stopped = ctx.begin();
  if (stopped) return stopped;
  ctx.write(label);
  const got = await waitTranscript(ctx, ms);
  if (got.skip) return { skip: true };
  if (got.failed) return got.failed;
  if (got.none || got.transcript === undefined) return { heard: false };
  ctx.transcript(got.transcript);
  const after = afterName(got.transcript, ctx.expect.wakeName);
  const heard = saysSomething(after);
  ctx.write(`after: ${ctx.after(heard ? after : undefined)}`);
  return { heard };
}

/** 2. `phrase`: the name and the question, five times. */
async function stepPhrase(ctx) {
  const stopped = ctx.begin();
  if (stopped) return stopped;
  const say = `Say: Hey ${ctx.expect.wakeName}, what time is it?`;
  let heard = 0;
  for (let i = 1; i <= 5; i++) {
    const got = await onePhrase(ctx, `${say} (${i}/5)`, ctx.lim.phrase);
    if (got.skip) return { result: "skipped" };
    if (got.result === "failed") return got;
    if (got.heard) heard += 1;
  }
  return {
    result: heard >= 4 ? "ok" : "failed",
    reason: heard >= 4 ? undefined : `only ${heard} of 5 gave a text after the name`,
    note: `after-name ${heard}/5`,
  };
}

/** 3. `pause`: the name, two seconds, then the question. */
async function stepPause(ctx) {
  const stopped = ctx.begin();
  if (stopped) return stopped;
  ctx.write("Say the name, wait two seconds, then ask the question, three times.");
  let heard = 0;
  for (let i = 1; i <= 3; i++) {
    const got = await onePhrase(
      ctx,
      `Say: Hey ${ctx.expect.wakeName}, what time is it? (${i}/3)`,
      ctx.lim.pause,
    );
    if (got.skip) return { result: "skipped" };
    if (got.result === "failed") return got;
    if (got.heard) heard += 1;
  }
  return {
    result: heard >= 2 ? "ok" : "failed",
    reason: heard >= 2 ? undefined : `only ${heard} of 3 gave a text after the name`,
    note: `after-name ${heard}/3`,
  };
}

/** 4. `talk`: 60 s without the name; no transcript may carry it. */
async function stepTalk(ctx) {
  const stopped = ctx.begin();
  if (stopped) return stopped;
  ctx.write(`Talk for ${Math.round(ctx.lim.talk / 1000)} seconds without the name.`);
  const deadline = ctx.now() + ctx.lim.talk;
  let quiet = 0;
  let named = 0;
  for (;;) {
    const next = await ctx.waitUntil(deadline);
    if (next.skip) return { result: "skipped" };
    if (next.fatal) throw ctx.fatal(next.fatal);
    if (next.none || next.late) break;
    if (next.item.kind === "health") {
      const earsGone = earsStopped(next.item.health, ctx.expect);
      if (earsGone) return earsGone;
      continue;
    }
    if (next.item.kind !== "transcript") continue;
    const text = next.item.transcript.text;
    ctx.transcript(text);
    if (afterName(text, ctx.expect.wakeName) === undefined) quiet += 1;
    else named += 1;
  }
  return {
    result: named === 0 ? "ok" : "failed",
    reason: named === 0 ? undefined : `${named} of the transcripts had the name`,
    note: `without-name ${quiet}, with-name ${named}`,
  };
}

/** The next health line that satisfies `ok`, or `timeout`/`skip`. Transcripts
 *  are printed as they come. */
async function waitHealth(ctx, ms, ok) {
  const deadline = ctx.now() + ms;
  for (;;) {
    const next = await ctx.waitUntil(deadline);
    if (next.skip) return { skip: true };
    if (next.fatal) throw ctx.fatal(next.fatal);
    if (next.none || next.late) return { timeout: true };
    const item = next.item;
    if (item.kind === "health" && ok(item.health)) return { health: item.health };
    if (item.kind === "transcript") ctx.transcript(item.transcript.text);
  }
}

/** 7. `mute`: the hardware button reports muted, then unmuted and listening. */
async function stepMute(ctx) {
  const started = ctx.now();
  ctx.begin();
  ctx.write("Press the mute button on the device.");
  const on = await waitHealth(ctx, ctx.lim.mute, (h) => h.muted === true);
  if (on.skip) return { result: "skipped" };
  if (on.timeout) {
    return { result: "failed", reason: `no muted line within ${ctx.lim.mute} ms` };
  }
  const muted = ctx.now() - started;
  ctx.write("Press it again.");
  const off = await waitHealth(ctx, ctx.lim.mute, (h) => earsAreListening(h, ctx.expect));
  if (off.skip) return { result: "skipped" };
  if (off.timeout) {
    return {
      result: "failed",
      reason: `no unmuted, listening line within ${ctx.lim.mute} ms`,
      times: { muted },
    };
  }
  return { result: "ok", times: { muted, unmuted: ctx.now() - started - muted } };
}

/** 8. `cable`: the device reports unavailable, then listens again. */
async function stepCable(ctx) {
  const started = ctx.now();
  ctx.begin();
  ctx.write("Pull out the cable.");
  const out = await waitHealth(
    ctx,
    ctx.lim.cable,
    (h) => h.ears?.code === "VOICE_DEVICE_UNAVAILABLE",
  );
  if (out.skip) return { result: "skipped" };
  if (out.timeout) {
    return {
      result: "failed",
      reason: `no VOICE_DEVICE_UNAVAILABLE within ${ctx.lim.cable} ms`,
    };
  }
  const unplugged = ctx.now() - started;
  ctx.write("Plug it in again.");
  const back = await waitHealth(ctx, ctx.lim.cable, (h) => earsAreListening(h, ctx.expect));
  if (back.skip) return { result: "skipped" };
  if (back.timeout) {
    return {
      result: "failed",
      reason: `no listening line within ${ctx.lim.cable} ms after the cable went back`,
      times: { unplugged },
    };
  }
  return { result: "ok", times: { unplugged, replugged: ctx.now() - started - unplugged } };
}

/** Send one `say` and watch its playback lines: `started`, then `ended`. A
 *  transcript from the send until `ECHO_WINDOW_MS` after the end fails the step. */
async function sayAndWatch(ctx, { text, onEnded }) {
  const stopped = ctx.begin();
  if (stopped) return stopped;
  const playbackId = `play_${randomUUID()}`;
  const endLimit = ctx.lim.ended ?? estimatedPlaybackMs(text) + PLAYBACK_MARGIN_MS;
  const sent = ctx.now();
  const wrote = await bounded(
    ctx.send("say", { text, playbackId }).then(
      () => "ok",
      () => "failed",
    ),
    ctx.lim.say,
  );
  if (wrote !== "ok") {
    return { result: "failed", reason: "the write of the say was not confirmed" };
  }
  let startedAt = 0;
  let endedAt = 0;

  // `started`, within the say budget, which the write itself counts against.
  const startDeadline = sent + ctx.lim.say;
  for (;;) {
    const next = await ctx.waitUntil(startDeadline);
    if (next.skip) return { result: "skipped" };
    if (next.fatal) throw ctx.fatal(next.fatal);
    if (next.none || next.late) {
      return { result: "failed", reason: `no started within ${ctx.lim.say} ms` };
    }
    const item = next.item;
    if (item.kind === "health") {
      const earsGone = earsStopped(item.health, ctx.expect);
      if (earsGone) return earsGone;
      continue;
    }
    if (item.kind === "playback" && item.playback.playbackId === playbackId) {
      if (item.playback.phase !== "started") {
        return {
          result: "failed",
          reason: `the playback ${item.playback.phase} before it started`,
        };
      }
      startedAt = item.at;
      ctx.write(`started ${startedAt - sent} ms after the send; it has ${endLimit} ms to end`);
      break;
    }
    if (item.kind === "transcript") {
      ctx.transcript(item.transcript.text);
      return { result: "failed", reason: "a transcript arrived before the sound started" };
    }
  }

  // `ended`, as long after `started` as bob waits for this line, with no transcript in between.
  const endDeadline = startedAt + endLimit;
  for (;;) {
    const next = await ctx.waitUntil(endDeadline);
    if (next.skip) return { result: "skipped" };
    if (next.fatal) throw ctx.fatal(next.fatal);
    if (next.none || next.late) {
      return { result: "failed", reason: `no ended within ${endLimit} ms` };
    }
    const item = next.item;
    if (item.kind === "health") {
      const earsGone = earsStopped(item.health, ctx.expect);
      if (earsGone) return earsGone;
      continue;
    }
    if (item.kind === "playback" && item.playback.playbackId === playbackId) {
      if (item.playback.phase === "ended") {
        endedAt = item.at;
        onEnded?.(endedAt - startedAt);
        break;
      }
      if (item.playback.phase === "failed" || item.playback.phase === "cancelled") {
        return { result: "failed", reason: `the playback ${item.playback.phase}` };
      }
      continue;
    }
    if (item.kind === "transcript") {
      ctx.transcript(item.transcript.text);
      return { result: "failed", reason: "a transcript arrived during the playback" };
    }
  }

  // Any transcript now fails the step; whose sound it was is not known.
  const echoDeadline = endedAt + ctx.lim.echo;
  for (;;) {
    const next = await ctx.waitUntil(echoDeadline);
    if (next.skip) return { result: "skipped" };
    if (next.fatal) throw ctx.fatal(next.fatal);
    if (next.none) break;
    const item = next.item;
    if (item.kind === "health") {
      const earsGone = earsStopped(item.health, ctx.expect);
      if (earsGone) return earsGone;
      continue;
    }
    if (item.kind === "transcript" && !next.late) {
      ctx.transcript(item.transcript.text);
      return { result: "failed", reason: "a transcript arrived after the playback" };
    }
  }
  return { result: "ok", times: { start: startedAt - sent, play: endedAt - startedAt } };
}

/** 5. `playback`: the device says a short text that carries the wake name. */
async function stepPlayback(ctx) {
  ctx.write("The device will say one sentence; stay quiet until this step ends.");
  return sayAndWatch(ctx, {
    text: playbackSentence(ctx.expect.wakeName),
  });
}

/** 6. `long-line`: the same with 500 characters. */
async function stepLongLine(ctx) {
  ctx.write("The device will read a long line; stay quiet until this step ends.");
  return sayAndWatch(ctx, {
    text: LONG_LINE,
    onEnded: (ms) => ctx.write(`ended ${ms} ms after it started`),
  });
}

/** The `configure` write plus the reply that decides the mouth. */
async function handshake({ client, stream, expect, lim, now }) {
  const started = now();
  const time = () => ({ connect: now() - started });
  const opened = await bounded(
    client.connect().then(
      () => "ok",
      () => "refused",
    ),
    lim.connect,
  );
  if (opened !== "ok") {
    return {
      row: {
        step: "handshake",
        result: "failed",
        reason:
          opened === TIMEOUT
            ? `no listener accepted the connect within ${lim.connect} ms`
            : "no listener on the socket accepted the connect (the sidecar serves one connection at a time)",
        times: time(),
      },
    };
  }
  const sent = await bounded(
    client.send("configure", configureArgs(expect)).then(
      () => "ok",
      () => "failed",
    ),
    lim.handshake,
  );
  if (sent !== "ok") {
    return {
      row: {
        step: "handshake",
        result: "failed",
        reason:
          sent === TIMEOUT
            ? `the configure write did not complete within ${lim.handshake} ms`
            : "the configure write failed",
        times: time(),
      },
    };
  }
  const first = await stream.take(lim.handshake);
  const reply = await first.promise;
  if (reply.timeout) {
    return {
      row: {
        step: "handshake",
        result: "failed",
        reason: `no health line arrived within ${lim.handshake} ms`,
        times: time(),
      },
    };
  }
  if (reply.fatal) {
    return {
      row: { step: "handshake", result: "failed", reason: reply.fatal, times: time() },
    };
  }
  const line = reply.item;
  if (line.kind !== "health") {
    return {
      row: {
        step: "handshake",
        result: "failed",
        reason: `the first line is not a health line (${line.kind})`,
        times: time(),
      },
    };
  }
  const bad = checkMouthHealth(line.health, expect);
  if (bad.length > 0) {
    return {
      row: {
        step: "handshake",
        result: "failed",
        reason: `the health line fails bob's mouth check (${bad.join(", ")})`,
        times: time(),
      },
    };
  }
  return { row: { step: "handshake", result: "ok", times: time() } };
}

/**
 * Drive the sidecar through the guided test. `lines` is an async iterable of
 * what the person types (Enter alone asks for a skip), `out` takes one line of
 * terminal output, `limits` replaces any wait. Returns `{ exit, rows }`.
 */
export async function listeningTest({
  socket,
  expect,
  only,
  lines,
  out,
  limits,
  now,
  showText,
} = {}) {
  const clock = now ?? nowMs;
  const names = STEPS.map((step) => step.name);
  const unknown = (only ?? []).find((name) => !names.includes(name));
  if (unknown !== undefined) {
    throw new Error(`there is no step "${unknown}"; the steps are ${names.join(", ")}`);
  }
  const lim = { ...DEFAULT_LIMITS, ...(limits ?? {}) };
  const write = (line) => {
    if (out) out(line);
  };
  const stream = createStream(clock);
  let healthLines = 0;
  let latest;
  const client = new UnixSocketReachyClient({ socket });
  client.onLine((raw) => {
    const decoded = decodeLine(raw);
    if (decoded.kind === "malformed") {
      stream.fail(`the sidecar sent a line the decoder refuses (${decoded.reason})`);
      return;
    }
    if (decoded.kind === "health") {
      healthLines += 1;
      // The first health line is the handshake's reply, judged by the handshake;
      // every later one is judged here, when it arrives.
      const bad = healthLines > 1 ? checkMouthHealth(decoded.health, expect) : [];
      if (bad.length > 0) {
        stream.fail(`the health line fails bob's mouth check (${bad.join(", ")})`);
        return;
      }
      latest = decoded.health;
    }
    stream.push(decoded);
  });
  client.onClose(() => stream.fail("the sidecar closed the connection"));
  const arm = skipSource(lines);
  const want = new Set(only && only.length > 0 ? ["listening", ...only] : names);
  const rows = [];
  let blocked = null;
  try {
    const opened = await handshake({ client, stream, expect, lim, now: clock });
    rows.push(opened.row);
    if (opened.row.result !== "ok") blocked = "the handshake failed";
    for (const step of STEPS) {
      if (!want.has(step.name)) continue;
      if (blocked) {
        rows.push({ step: step.name, result: "skipped", reason: blocked });
        continue;
      }
      // A failure of the connection that is already known ends the step before it
      // speaks, so no prompt is written for it.
      const pending = stream.claimFatal();
      if (pending !== null) {
        rows.push({ step: step.name, result: "failed", reason: pending });
        blocked = `the run ended: ${pending}`;
        continue;
      }
      let outcome;
      try {
        outcome = await step.run(
          stepContext({
            expect,
            lim,
            write,
            stream,
            skip: arm(),
            latest: () => latest,
            send: (command, args) => client.send(command, args),
            now: clock,
            showText: showText === true,
          }),
        );
      } catch (err) {
        if (!(err instanceof FatalRun)) throw err;
        rows.push({ step: step.name, result: "failed", reason: err.reason });
        blocked = `the run ended: ${err.reason}`;
        continue;
      }
      rows.push({ step: step.name, ...outcome });
      write(
        `${step.name}: ${outcome.result === "failed" ? `failed: ${outcome.reason}` : outcome.result}`,
      );
      if (step.name === "listening" && outcome.result !== "ok") {
        blocked = "the listening step did not pass";
      }
    }
  } finally {
    // A failure of the connection that no step has taken ends the run too; the
    // close this run causes itself is not one.
    const leftover = stream.pendingFatal();
    if (leftover !== null) {
      rows.push({ step: "connection", result: "failed", reason: leftover });
    }
    stream.seal();
    client.disconnect();
  }
  for (const line of renderTable(rows)) write(line);
  return { exit: rows.every((row) => row.result === "ok") ? 0 : 1, rows };
}
