// bob#356 V2b part 3c-2 — microphone.py, in the real sidecar. A library that the
// test builds from stand-in.c takes the place of CoreAudio, AudioToolbox and the
// permission; the last cases use the real CoreAudio and the real profile. No case
// opens an input or asks for the microphone. Node built-ins only: the macOS job
// runs this without an install.
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanUp,
  connect,
  type Options,
  SIDECAR,
  type Started,
  settled,
  sha256,
  start,
  until,
} from "./voice-listen.js";

const DARWIN = process.platform === "darwin";
const DIR = realpathSync(join(SIDECAR, ".."));
const MICROPHONE = join(DIR, "microphone.py");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rv-mic-")));
setDefaultTimeout(30_000);
afterAll(() => {
  cleanUp();
  rmSync(scratch, { recursive: true, force: true });
});

const standIn = join(scratch, "stand-in.dylib");
if (DARWIN) {
  const source = join(import.meta.dirname, "../../fixtures/reachy-voice/microphone/stand-in.c");
  const built = spawnSync(
    "cc",
    ["-Wall", "-Werror", "-dynamiclib", "-o", standIn, source, "-framework", "CoreFoundation"],
    { encoding: "utf8" },
  );
  if (built.status !== 0) throw new Error(`stand-in.c: ${built.stderr}`);
}

const MISSING = "error VOICE_DEVICE_UNAVAILABLE";
const SILENT = "error VOICE_CAPTURE_INCONCLUSIVE";
const ASKED = "error VOICE_MIC_PERMISSION_REQUIRED";
const TEXT = "text: what time is it";

/** A client that asks for capture: each line in a few words. */
async function client(sc: Started, capture = true) {
  const seen: string[] = [];
  const link = await connect(sc, { capture, generation: 1, reads: true }, (line) => {
    const got = JSON.parse(line);
    if (got.type === "playback") seen.push(got.phase);
    else if (got.type === "transcript") seen.push(`text: ${got.text}`);
    else {
      const { state, code } = got.ears;
      seen.push([state, code, got.muted ? "muted" : null].filter(Boolean).join(" "));
    }
  });
  const take = async (count: number) => {
    await until(() => seen.length >= count, `${count} lines: ${seen}`);
    return seen.splice(0);
  };
  return { ...link, seen, take };
}

/** A function that makes a change and lets bob configure: the last line that he gets,
 *  and the last reason in the log since then. */
function trying(sc: Started, b: Awaited<ReturnType<typeof client>>) {
  let generation = 1;
  return async (change: string) => {
    const from = sc.log().length;
    await sc.run(change);
    await settled(sc);
    await b.configure(++generation);
    await until(() => sc.log().includes(`configured generation=${generation}\n`), "configure");
    await settled(sc);
    return { last: b.seen.splice(0).at(-1), reason: (await reasons(sc, from)).at(-1) };
  };
}
const refused = (reason: string) => ({ last: MISSING, reason });
const ACCEPTED = { last: SILENT, reason: undefined };

/** The sidecar with a record of "the uid" and the stand-in, after `first`. */
async function room(first: string, options: Options = {}) {
  const sc = await start({ standIn, record: "the uid\n", ...options });
  await sc.run(first);
  return sc;
}
const calls = (sc: Started): Promise<string[]> => sc.run("notes()");
let marks = 0;
/** What the log said, before this call and since `from`, of inputs that were refused. */
async function reasons(sc: Started, from = 0) {
  // The log comes through a pipe of its own, and may come after bob's line.
  const mark = `mark ${++marks}\n`;
  await sc.run(`sys.stderr.write(${JSON.stringify(mark)}) and sys.stderr.flush()`);
  await until(() => sc.log().includes(mark), "the log");
  const found = sc
    .log()
    .slice(from)
    .matchAll(/input\.\S+ code=\S+ reason=(\S+)/g);
  return [...found].map((match) => match[1]);
}

const PREPARED = ["NewInput 48000 signed16 1 2 2 1", "SetProperty the uid", "GetProperty"];
const OPENED = [...PREPARED, "Start 10 of 1920", "GetProperty"];
const CLOSED = ["Stop now", "Dispose now"];
const STARTS = [
  "NewInput",
  "SetProperty",
  "AllocateBuffer",
  "EnqueueBuffer",
  "Start",
  "GetProperty",
];

describe.skipIf(!DARWIN)("bob#356 V2b 3c-2 — the microphone, with a stand-in for CoreAudio", () => {
  it.concurrent("the device of the record gives the program its sound; a code holds until the first sample that is not 0, and later zeros do not bring it back", async () => {
    // Two devices of one name, as a speakerphone is, beside another microphone.
    const sc = await room(
      "plug(5, 'built in', transport='bltn') or plug(6, 'the uid out', streams=0) or plug(7)",
    );
    const b = await client(sc);
    expect(await b.take(1)).toEqual([SILENT]);
    await sc.run("microphone.hear(bytes(96000))");
    await until(() => sc.run("waiting() == 0"), "the zeros");
    await settled(sc);
    expect(b.seen).toEqual([]);
    // The program gets what was said and no zeros before it: the ears had none.
    const sound = await sc.run("say_aloud(1.0)");
    expect(await b.take(2)).toEqual(["listening", TEXT]);
    expect(sc.stt.got.map((u) => sha256(u.sound))).toEqual([sound]);
    await b.say("hello");
    expect(await b.take(4)).toEqual(["playing", "started", "ended", "listening"]);
    await sc.run("microphone.hear(bytes(9600))");
    await b.configure(2);
    expect(await b.take(1)).toEqual(["listening"]);
    expect(await calls(sc)).toEqual([...OPENED, ...CLOSED, ...OPENED, ...CLOSED, ...OPENED]);
    expect(await sc.run("dirty()")).toBe(0);
  });

  it.concurrent("refuses each device that is not the accepted one, and each stream that does not start, with its reason; the mouth speaks", async () => {
    const sc = await room("None", { record: "the uid" });
    const b = await client(sc);
    expect(await b.take(1)).toEqual([MISSING]);
    const tried = trying(sc, b);
    const gone = "audio.unplug(7) or audio.unplug(8)";
    expect(await tried("plug(8, 'the uid, but longer')")).toEqual(refused("no-device"));
    expect(await tried(`${gone} or plug(8, 'the uid\\0')`)).toEqual(refused("no-device"));
    expect(await tried(`${gone} or plug(7) or plug(8)`)).toEqual(refused("two-devices"));
    // One whose UID cannot be read may be a second one.
    expect(await tried(`${gone} or plug(7) or plug(8, None)`)).toEqual(refused("unreadable-uid"));
    expect(await tried(`${gone} or plug(7) or audio.set_alive(7, 0)`)).toEqual(
      refused("not-alive"),
    );
    for (const transport of ["blue", "virt", "grup", "ccwd", "eth "]) {
      const other = await tried(`${gone} or plug(7, transport='${transport}')`);
      expect(other, transport).toEqual(refused("transport"));
    }
    expect(await tried(`${gone} or plug(7, streams=0)`)).toEqual(refused("no-input-stream"));
    expect(await tried(`${gone} or plug(7, rate=44100)`)).toEqual(refused("rate"));
    expect(await calls(sc)).toEqual([]); // until here no stream was tried
    await sc.run(`${gone} or plug(7)`);
    for (const call of STARTS) {
      const failed = await tried(`put(fails='AudioQueue${call}')`);
      expect(failed, call).toEqual(refused(`AudioQueue${call}:-1`));
      const last = (await calls(sc)).slice(-2);
      if (call === "NewInput") expect(last[1]).toBe(OPENED[0]);
      else expect(last).toEqual(CLOSED);
    }
    // The queue's device is compared before the start and after it.
    for (const [wrong, reason, until_then] of [
      ["uses_another=2", "another-device", PREPARED],
      ["uses_another=1", "another-device", OPENED],
      ["uses_another=0, uid_size=4", "unreadable-device", PREPARED],
    ] as const) {
      expect(await tried(`put(fails='', ${wrong})`), wrong).toEqual(refused(reason));
      expect(await calls(sc), wrong).toEqual([...until_then, ...CLOSED]);
    }
    await b.say("hello");
    expect(await b.take(2)).toEqual(["started", "ended"]);
    await until(() => sc.run("it._tail_until is None"), "the tail");
    expect(await tried("put(uid_size=8)")).toEqual(ACCEPTED);
    await calls(sc);
    expect(await tried("put(fails='AudioQueueStop')")).toEqual(ACCEPTED);
    expect(await calls(sc)).toEqual([...CLOSED, ...OPENED]);
    // While a queue is not disposed of, there is no other one.
    const left = refused("AudioQueueDispose:-1");
    expect(await tried("put(fails='AudioQueueStop AudioQueueDispose')")).toEqual(left);
    expect(await calls(sc)).toEqual(CLOSED);
    expect(await tried("None")).toEqual(left);
    expect(await calls(sc)).toEqual(CLOSED);
    expect(await tried("put(fails='')")).toEqual(ACCEPTED);
    expect(await calls(sc)).toEqual([...CLOSED, ...OPENED]);
    expect(await tried(`${gone} or plug(7, transport='bltn')`)).toEqual(ACCEPTED);
  });

  it.concurrent("the record is read each time: one that is a link, no regular file, another account's or writable for others is refused", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    const tried = trying(sc, b);
    const [at, away] = ["sys.argv[-1]", "sys.argv[-1] + '.away'"];
    const back = `os.rename(${away}, ${at})`;
    for (const [change, reason, undo] of [
      [`os.rename(${at}, ${away}) or os.symlink(${away}, ${at})`, "OSError", back],
      [`os.rename(${at}, ${away}) or os.mkdir(${at})`, "record-file", `os.rmdir(${at}) or ${back}`],
      [`os.rename(${at}, ${away}) or os.mkfifo(${at})`, "record-file", back],
      [`os.chmod(${at}, 0o664)`, "record-file", `os.chmod(${at}, 0o644)`],
      [`os.chmod(${at}, 0o646)`, "record-file", `os.chmod(${at}, 0o644)`],
      ["setattr(microphone_py, 'RECORD_OWNER', 0)", "record-file", "None"],
    ]) {
      expect(await tried(change), change).toEqual(refused(reason));
      if (undo !== "None") expect(await tried(undo), undo).toEqual(ACCEPTED);
    }
  });

  it.concurrent.each([
    ["a file that is not there", undefined, "FileNotFoundError"],
    ["an empty file", "", "record"],
    ["two lines", "the uid\nthe uid\n", "record"],
  ])(
    "with %s for a record the code says that there is no device, and the mouth speaks",
    async (_, record, reason) => {
      const sc = await room("plug()", { record: record ?? "" });
      if (record === undefined) await sc.run(`os.rename(sys.argv[-1], sys.argv[-1] + ".away")`);
      const b = await client(sc);
      expect(await b.take(1)).toEqual([MISSING]);
      expect(await reasons(sc)).toEqual([reason]);
      await b.say("hello");
      expect(await b.take(2)).toEqual(["started", "ended"]);
      // The record is read again when bob configures and when the devices change.
      await sc.run(`open(sys.argv[-1], "w").write("the uid")`);
      await until(() => sc.run("it._tail_until is None"), "the tail");
      await b.configure(2);
      expect(await b.take(1)).toEqual([SILENT]);
      const other = `open(sys.argv[-1], "w", encoding="utf-8").write("caf\\u00e9")`;
      await sc.run(`${other} and plug(8, "caf\\u00e9")`);
      await settled(sc);
      const used = (await calls(sc)).filter((call) => call.startsWith("Set"));
      expect(used).toEqual(["SetProperty the uid", "SetProperty caf\u00e9"]);
      expect(await sc.run("[audio.listening(7), audio.listening(8)]")).toEqual([0, 4]);
    },
  );

  it.concurrent("the permission: refused, nothing opens; not decided, it opens and the code holds until sound comes; granted or unreadable, it opens as inconclusive", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    let generation = 1;
    const withStatus = async (given: string) => {
      await sc.run(given);
      await calls(sc);
      await b.configure(++generation);
      const [line] = await b.take(1);
      return [line, (await calls(sc)).filter((call) => call.startsWith("Start")).length];
    };
    expect(await withStatus("put(permission=1)")).toEqual([ASKED, 0]);
    expect(await withStatus("put(permission=2)")).toEqual([ASKED, 0]);
    expect(await withStatus("put(permission=0)")).toEqual([ASKED, 1]);
    expect(await withStatus("put(permission=3)")).toEqual([SILENT, 1]);
    expect(await withStatus("put(permission=2, has_class=0)")).toEqual([SILENT, 1]);
    const library = "microphone_py.LIBRARIES";
    expect(await withStatus("put(has_class=1)")).toEqual([ASKED, 0]);
    expect(await withStatus(`${library}.update(AVFoundation='/none')`)).toEqual([SILENT, 1]);
    expect(
      await withStatus(`put(permission=0) or ${library}.update(AVFoundation=options['standIn'])`),
    ).toEqual([ASKED, 1]);
    await sc.run("say_aloud()");
    expect(await b.take(2)).toEqual(["listening", TEXT]);
    // No answer any more counts after sound too; then sound shows again that it works.
    expect(await withStatus("put(permission=0)")).toEqual([ASKED, 1]);
    await sc.run("say_aloud()");
    expect(await b.take(2)).toEqual(["listening", TEXT]);
    // The answer counts at each opening, and sound from before still counts after a refusal.
    await sc.run("put(permission=2)");
    await calls(sc);
    await b.say("hello");
    expect(await b.take(4)).toEqual(["playing", "started", "ended", ASKED]);
    expect(await calls(sc)).toEqual(CLOSED);
    expect(await withStatus("put(permission=3)")).toEqual(["listening", 1]);
    // A refusal is asked for again when the device is another one.
    expect(await withStatus("put(permission=2)")).toEqual([ASKED, 0]);
    await sc.run("put(permission=3) or plug(9, 'another')");
    await settled(sc);
    expect([b.seen, (await calls(sc)).length]).toEqual([[], 0]);
    await sc.run("audio.unplug(7)");
    expect(await b.take(1)).toEqual([MISSING]);
    await sc.run("plug(8)");
    expect(await b.take(1)).toEqual([SILENT]);
  });

  it.concurrent("a lost device: what was heard is gone, the input is closed and a say works; when the device is back it listens again, and only its own sound shows that it works", async () => {
    const sc = await room("plug()", { manner: "wait" });
    const b = await client(sc);
    expect(await b.take(1)).toEqual([SILENT]);
    await sc.run("microphone.hear(at_48k(speech(hit=False, end=False)))");
    expect(await b.take(1)).toEqual(["listening"]);
    for (const [lose, left] of [
      ["audio.unplug(7)", "None"],
      ["audio.set_alive(7, 0)", "audio.unplug(7)"],
    ]) {
      const first = sc.stt.got.length;
      await sc.run("say_aloud(1.0) and say_aloud(1.0, end=False)");
      const before = await until(() => sc.stt.got[first], "the utterance");
      await until(() => before.whole, "its sound");
      await calls(sc);
      await sc.run(lose);
      expect(await b.take(1)).toEqual([MISSING]);
      await before.reply("from before");
      await settled(sc);
      expect(await calls(sc)).toEqual(CLOSED);
      expect(await sc.run("dirty()")).toBe(0);
      await b.say("hello");
      expect(await b.take(2)).toEqual(["started", "ended"]);
      await until(() => sc.run("it._tail_until is None"), "the tail");
      await sc.run(`${left} or plug()`);
      expect(await b.take(1)).toEqual([SILENT]);
      const sound = await sc.run("say_aloud(0.5)");
      expect(await b.take(1)).toEqual(["listening"]);
      const next = await until(() => sc.stt.got[first + 1], "the next utterance");
      await until(() => next.whole, "its sound");
      expect(sha256(next.sound)).toBe(sound);
      await next.reply("since then");
      expect(await b.take(1)).toEqual(["text: since then"]);
    }
    // Another device that comes and goes does not close the input.
    await calls(sc);
    await sc.run("plug(9, 'another', transport='blue')");
    await settled(sc);
    await sc.run("audio.unplug(9)");
    await settled(sc);
    expect([b.seen, await calls(sc)]).toEqual([[], []]);
  });

  const again = {
    mute: "audio.set_mute(7, 1) or audio.set_mute(7, 0)",
    life: "audio.set_alive(7, 0) or audio.set_alive(7, 1)",
  };
  it.concurrent.each([
    ["the mute goes on and off", again.mute],
    ["the device dies and is alive", again.life],
  ])(
    "when %s before the loop looks, what was heard is gone and the input is another one",
    async (_, cycle) => {
      const sc = await room("plug()", { manner: "wait" });
      const b = await client(sc);
      expect(await b.take(1)).toEqual([SILENT]);
      await sc.run("say_aloud(1.0) and say_aloud(1.0, end=False)");
      expect(await b.take(1)).toEqual(["listening"]);
      const first = await until(() => sc.stt.got[0], "the utterance");
      await until(() => first.whole, "its sound");
      await until(() => sc.run("waiting() == 0"), "the ears");
      await calls(sc);
      // A text that the loop has not seen, and blocks that it has not seen.
      await sc.run("gate.shut()");
      await first.reply("from before");
      const there = "len(real_select.select([it._hearing._text.conn], [], [], 0)[0])";
      await until(() => sc.run(there), "the text");
      await sc.run(`say_aloud(0.2, hit=False) and (${cycle})`);
      await settled(sc);
      expect(await sc.run("dirty()")).toBe(0);
      expect([b.seen, await calls(sc)]).toEqual([[], [...CLOSED, ...OPENED]]);
      const sound = await sc.run("say_aloud(0.4)");
      const next = await until(() => sc.stt.got[1], "the next utterance");
      await until(() => next.whole, "its sound");
      expect(sha256(next.sound)).toBe(sound);
    },
  );

  /** The loop's next call of this method waits for the test, before or after its work. */
  const waiting = (sc: Started, object: string, method: string, does: string) =>
    sc.run(`setattr(${object}, "${method}", lambda *args, works=${object}.${method}: ${does})`);
  const reached = (sc: Started) =>
    until(() => sc.run("pause.reached.is_set()"), "the loop at that place");

  it.concurrent("a mute that comes while the loop looks counts before a say and a text that are there", async () => {
    const sc = await room("plug()", { manner: "wait" });
    const b = await client(sc);
    await b.take(1);
    await sc.run("say_aloud()");
    await b.take(1);
    const first = await until(() => sc.stt.got[0], "the utterance");
    await until(() => first.whole, "its sound");
    // The loop waits for the test before a round, and the mute comes in that round's look.
    await waiting(sc, "it", "_wait", "[pause.here(), works(*args)][1]");
    await sc.run("plug(9, 'another')");
    await reached(sc);
    await sc.run("plug(8, 'a third')");
    const once = "noted or noted.append(audio.set_mute(7, 1))";
    await waiting(sc, "it._hearing", "look", `[works(*args), ${once}][0]`);
    await first.reply("from before");
    await b.say("hello");
    const there = "real_select.select([it._link.conn, it._hearing._text.conn], [], [], 0)[0]";
    await until(() => sc.run(`len(${there}) == 2`), "the say and the text");
    await sc.run("pause.over.set()");
    expect(await b.take(2)).toEqual(["failed", "listening muted"]);
    await settled(sc);
    expect(b.seen).toEqual([]);
  });

  it.concurrent.each([
    ["commands", "it", "_serve", "it._hearing._text", [0]],
    ["program", "it._hearing", "step", "waiting()", []],
  ])(
    "a mute that comes while the loop is at the %s: no sound from before goes to the program",
    async (_, object, method, when, sent) => {
      const sc = await room("plug()");
      const b = await client(sc);
      await b.take(1);
      await waiting(sc, object, method, `(pause.here() if ${when} else None) or works(*args)`);
      await sc.run("say_aloud()");
      await reached(sc);
      await sc.run(again.mute);
      await sc.run("pause.over.set()");
      await settled(sc);
      await until(() => sc.stt.got.every((u) => u.whole || u.over), "the end");
      expect(sc.stt.got.map((u) => u.sound.length)).toEqual(sent);
      expect(await sc.run("dirty()")).toBe(0);
    },
  );

  it.concurrent("the mute goes off while bob's end, a configure without capture or a state request is there: only for the last one is there an input, and its answer knows it", async () => {
    const sc = await room("plug(mute=1)");
    const readable = "len(real_select.select([it._link.conn], [], [], 0)[0])";
    for (const [ask, lines, opened] of [
      ["end", [], []],
      ["off", ["off"], []],
      ["state", [ASKED, ASKED], OPENED],
    ] as const) {
      const b = await client(sc);
      expect(await b.take(1)).toEqual([`${SILENT} muted`]);
      await sc.run("gate.shut() or put(permission=0, asked=0) or audio.set_mute(7, 0)");
      if (ask === "end") b.conn.end();
      else if (ask === "off") await b.configure(2, false);
      else await b.send("state");
      await until(() => sc.run(readable), ask);
      await settled(sc);
      expect(await b.take(lines.length), ask).toEqual([...lines]);
      const asked = "ctypes.c_int.in_dll(audio, 'asked').value";
      expect([await calls(sc), await sc.run(asked)], ask).toEqual([
        [...opened],
        opened.length && 1,
      ]);
      b.conn.destroy();
      await sc.run("audio.set_mute(7, 1)");
    }
  });

  it.concurrent("a rate or streams that change: the input is closed, and with the right ones it opens again", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    for (const [wrong, right, reason] of [
      ["audio.set_rate(7, 44100)", "audio.set_rate(7, 48000)", "rate"],
      ["audio.set_streams(7, 0)", "audio.set_streams(7, 1)", "no-input-stream"],
    ]) {
      await calls(sc);
      await sc.run(wrong);
      expect(await b.take(1), wrong).toEqual([MISSING]);
      expect((await reasons(sc)).at(-1)).toBe(reason);
      await sc.run(right);
      expect(await b.take(1), right).toEqual([SILENT]);
      expect(await calls(sc)).toEqual([...CLOSED, ...OPENED]);
    }
  });

  it.concurrent("the device and its mute are read before each opening: a change that nobody told of keeps the input closed", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    for (const [change, line] of [
      ["audio.set_mute(7, 1)", `${SILENT} muted`],
      ["audio.set_rate(7, 44100)", MISSING],
    ]) {
      await sc.run("output.plays.clear()");
      await b.say("hello");
      expect(await b.take(2)).toEqual(["playing", "started"]);
      await calls(sc);
      await sc.run(`put(untold=1) or ${change} or put(untold=0) or output.plays.set()`);
      expect(await b.take(2), change).toEqual(["ended", line]);
      expect(await calls(sc), change).toEqual([]);
      if (line !== MISSING) await sc.run("audio.set_mute(7, 0)");
      if (line !== MISSING) expect(await b.take(1)).toEqual([SILENT]);
    }
  });

  it.concurrent("when a buffer does not go back to the queue the input is closed until the next configure; when a stop is why, that is no fault", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    await calls(sc);
    await sc.run("put(fails='AudioQueueEnqueueBuffer') or microphone.hear(bytes(1920))");
    expect(await b.take(1)).toEqual([MISSING]);
    const broken = ["AudioQueueEnqueueBuffer:-1"];
    expect(await reasons(sc)).toEqual(broken);
    await sc.run("put(fails='') or plug(9, 'another')");
    await settled(sc);
    expect([b.seen, await calls(sc)]).toEqual([[], CLOSED]);
    await b.configure(2);
    expect(await b.take(1)).toEqual([SILENT]);
    // A stop waits for the callback, whose buffer the queue then refuses.
    await sc.run("globals().update(system=it._hearing._microphone._system)");
    await sc.run("setattr(system, 'AudioQueueEnqueueBuffer', lambda *_: pause.here() or -1)");
    await sc.run(
      "setattr(system, 'AudioQueueStop', lambda *args, works=system.AudioQueueStop: [pause.over.set(), late.join(), works(*args)][-1])",
    );
    await sc.run(
      "[late := threading.Thread(target=microphone.hear, args=(bytes(1920),)), late.start()][1]",
    );
    await until(() => sc.run("pause.reached.is_set()"), "the callback");
    await sc.run("put(permission=2)"); // so that no other input opens
    await b.configure(3);
    expect(await b.take(1)).toEqual([ASKED]);
    expect(await reasons(sc)).toEqual([...broken, "permission"]);
  });

  it.concurrent("a buffer is overwritten and goes back also when the sidecar cannot take its sound", async () => {
    const sc = await room("plug()");
    await sc.run("setattr(sidecar.Input, 'take', lambda *_: 1 / 0)");
    const b = await client(sc);
    await b.take(1);
    const more = "[audio.deliver(bytes([1]) * 20, 20) for _ in range(20)]"; // than the queue has
    expect(await sc.run(more)).toEqual(Array(20).fill(1));
    expect(await calls(sc)).toEqual(OPENED);
  });

  it.concurrent("sound from before says nothing about a device of the same number with another UID, nor after capture was off or the client left", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    const heard = async (link: typeof b) => {
      await sc.run("say_aloud()");
      expect(await link.take(2)).toEqual(["listening", TEXT]);
    };
    await heard(b);
    await calls(sc);
    // The loop reads once, after the one device took the other's place.
    await sc.run(
      `gate.shut() or audio.unplug(7) or open(sys.argv[-1], "w").write("another") and plug(7, "another")`,
    );
    await settled(sc);
    expect(await b.take(1)).toEqual([SILENT]);
    const used = [OPENED[0], "SetProperty another", ...OPENED.slice(2)];
    expect(await calls(sc)).toEqual([...CLOSED, ...used]);
    await heard(b);
    await b.configure(2, false);
    expect(await b.take(1)).toEqual(["off"]);
    await b.configure(3);
    expect(await b.take(1)).toEqual([SILENT]);
    await heard(b);
    b.conn.destroy();
    expect(await (await client(sc)).take(1)).toEqual([SILENT]);
  });

  it.concurrent("the mute of the device: read and watched while a client with capture on is connected; off it is what --device-mute says, and so without the device", async () => {
    const sc = await room("plug(mute=1)");
    const b = await client(sc);
    expect(await b.take(1)).toEqual([`${SILENT} muted`]);
    expect(await calls(sc)).toEqual([]);
    await sc.run("audio.set_mute(7, 0)");
    expect(await b.take(1)).toEqual([SILENT]);
    await sc.run("say_aloud()");
    expect(await b.take(2)).toEqual(["listening", TEXT]);
    await sc.run("audio.set_mute(7, 1)");
    expect(await b.take(1)).toEqual(["listening muted"]);
    await b.say("hello");
    expect(await b.take(1)).toEqual(["failed"]);
    const unreadable = "error VOICE_MUTE_UNREADABLE muted";
    await sc.run("audio.set_mute(7, -1)");
    expect(await b.take(1)).toEqual([unreadable]);
    await b.say("hello");
    expect(await b.take(1)).toEqual(["failed"]);
    await sc.run("audio.set_mute(7, 0)");
    expect(await b.take(1)).toEqual(["listening"]);
    // A mute that could change unseen counts as one that cannot be read.
    await sc.run("put(refuses_listener=int.from_bytes(b'mute', 'big')) or audio.unplug(7)");
    await b.take(1);
    await sc.run("plug()");
    expect(await b.take(1)).toEqual([unreadable]);
    await sc.run("put(refuses_listener=0) or audio.unplug(7)");
    expect(await b.take(1)).toEqual([MISSING]);
    const listeners = "[audio.listening(1), audio.listening(7)]";
    await sc.run("plug(mute=1)");
    expect(await b.take(1)).toEqual([`${SILENT} muted`]);
    expect(await sc.run(listeners)).toEqual([1, 4]);
    await b.configure(2, false);
    expect(await b.take(1)).toEqual(["off"]);
    expect(await sc.run(listeners)).toEqual([0, 0]);
    await b.configure(3);
    expect(await b.take(1)).toEqual([`${SILENT} muted`]);
    expect(await sc.run(listeners)).toEqual([1, 4]);
    b.conn.destroy();
    const off = await client(sc, false);
    expect(await off.take(1)).toEqual(["off"]);
    expect(await sc.run(listeners)).toEqual([0, 0]);
    await off.say("hello");
    await until(() => sc.log().includes("say.spoken"), "the line");
  });

  it.concurrent("without the device --device-mute unknown mutes; the device's own mute counts when it is there", async () => {
    const sc = await room("None", { mute: "unknown" });
    const b = await client(sc);
    expect(await b.take(1)).toEqual([`${MISSING} muted`]);
    await sc.run("plug()");
    expect(await b.take(1)).toEqual([SILENT]);
    await sc.run("audio.unplug(7)");
    expect(await b.take(1)).toEqual([`${MISSING} muted`]);
  });

  it.concurrent("without a listener on the devices or on this one there is no microphone", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    for (const [at, selector] of ["dev#", "livn", "nsrt", "stm#"].entries()) {
      await sc.run(`put(refuses_listener=int.from_bytes(b'${selector}', 'big'))`);
      b.conn.destroy();
      const next = await client(sc);
      expect(await next.take(1), selector).toEqual([MISSING]);
      expect(await reasons(sc)).toEqual(Array(at + 1).fill("no-listener"));
      next.conn.destroy();
      await until(() => sc.log().split("disconnected").length === at + 3, "the end");
    }
  });

  it.concurrent("a device that comes, a mute that goes on and a device that dies while they are read are not missed", async () => {
    const sc = await room("put(while_sized=1)");
    const b = await client(sc);
    await until(() => b.seen.at(-1) === SILENT, "the device");
    expect(await reasons(sc)).toEqual(["no-list-of-devices"]);
    await sc.run("audio.unplug(7)");
    await until(() => b.seen.at(-1) === MISSING, "the loss");
    await sc.run("put(while_read=int.from_bytes(b'dev#', 'big')) or plug(9, 'another')");
    await until(() => b.seen.at(-1) === SILENT, "the device");
    await sc.run("audio.unplug(7)");
    await until(() => b.seen.at(-1) === MISSING, "the loss");
    await sc.run("put(while_read=int.from_bytes(b'mute', 'big')) or plug()");
    await until(() => b.seen.at(-1) === `${SILENT} muted`, "the mute");
    await sc.run("audio.unplug(7)");
    await until(() => b.seen.at(-1) === MISSING, "the loss");
    b.seen.splice(0);
    await calls(sc);
    await sc.run("put(while_read=int.from_bytes(b'livn', 'big')) or plug()");
    await settled(sc);
    expect((await reasons(sc)).at(-1)).toBe("not-alive");
    expect([b.seen, await calls(sc)]).toEqual([[], []]);
  });

  it.concurrent("without a record, or with a microphone.py that does not load, the sidecar has no microphone", async () => {
    const sc = await room("None");
    expect(await sc.run("sidecar.load_microphone(None)")).toBe(null);
    const none = "[setattr(sidecar, 'load_beside', None), sidecar.load_microphone('a record')]";
    expect(await sc.run(none)).toEqual([null, null]);
    const line = "microphone.not_loaded error=TypeError\n";
    await until(() => sc.log().includes(line), "the line in the log");
  });

  it.concurrent("a change that is told after capture went off, or after the client left, reads no device", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    const listeners = "[audio.listening(1), audio.listening(7)]";
    expect(await sc.run(listeners)).toEqual([1, 4]);
    await b.configure(2, false);
    expect(await b.take(1)).toEqual(["off"]);
    await sc.run("it._changed(True)");
    await settled(sc);
    expect(await sc.run(`${listeners} + [it._losses.waiting]`)).toEqual([0, 0, 0]);
    b.conn.destroy();
    await until(() => sc.log().includes("disconnected"), "the end");
    await sc.run("it._changed(True)");
    await settled(sc);
    expect(await sc.run(`${listeners} + [it._losses.waiting]`)).toEqual([0, 0, 0]);
    expect(await (await client(sc)).take(1)).toEqual([SILENT]);
  });

  it.concurrent("when each start of a stream changes the list of devices, the input stays open and hears", async () => {
    const sc = await room("put(starts_noisily=1) or plug()");
    const b = await client(sc);
    expect(await b.take(1)).toEqual([SILENT]);
    await settled(sc);
    await sc.run("say_aloud()");
    expect(await b.take(2)).toEqual(["listening", TEXT]);
    expect(await calls(sc)).toEqual(OPENED);
  });

  it("--list prints each device with an input, as its record needs it, and opens no stream", () => {
    const listed = spawnSync(
      "/usr/bin/python3",
      [
        "-I",
        "-c",
        `
import ctypes, importlib.util, json, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("microphone", sys.argv[1])
microphone = importlib.util.module_from_spec(spec)
spec.loader.exec_module(microphone)
audio = ctypes.CDLL(sys.argv[2])
microphone.LIBRARIES.update({name: sys.argv[2] for name in ("CoreAudio", "AudioToolbox", "objc")})
four, rate = microphone.four, ctypes.c_double
audio.plug(3, "Caf\\u00e9 1:2".encode(), 9, "Caf\\u00e9".encode(), four("usb "), rate(48000), 1, 0)
audio.plug(4, b"out", 3, b"Caf", four("usb "), rate(48000), 0, 0)
audio.plug(5, b"a\\0b" * 400, 1200, b"Headset", four("blue"), rate(16000), 2, -1)
microphone.main(["--list"])
half = ctypes.CDLL(microphone.LIBRARIES["CoreFoundation"]).CFStringCreateWithCharacters
half.restype, half.argtypes = ctypes.c_void_p, [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_long]
print(json.dumps(microphone.System().text(half(None, (ctypes.c_uint16 * 1)(0xD800), 1))))
sys.stderr.write((ctypes.c_char * 64).in_dll(audio, "notes").value.decode())
`,
        MICROPHONE,
        standIn,
      ],
      { encoding: "utf8", env: {} },
    );
    expect([listed.status, listed.stderr]).toEqual([0, ""]);
    const lines = listed.stdout.trim().split("\n");
    expect(lines[0]).toContain('"uid": "Caf\u00e9 1:2"');
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        name: "Caf\u00e9",
        uid: "Caf\u00e9 1:2",
        transport: "usb",
        rate: 48000,
        muteReadable: true,
      },
      {
        name: "Headset",
        uid: "a\0b".repeat(400),
        transport: "blue",
        rate: 16000,
        muteReadable: false,
      },
      "\ufffd", // half of a surrogate pair does not end the list
    ]);
  });
});

/** A script under /usr/bin/python3 with microphone.py loaded, under the real profile
 *  with these parameters, or with no profile at all. */
function script(source: string, args: string[] = [], parameters?: Record<string, string>) {
  const load = `
import ctypes, importlib.util, json, os, plistlib, sys, threading
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("microphone", sys.argv[1])
microphone = importlib.util.module_from_spec(spec)
spec.loader.exec_module(microphone)
`;
  const shown = spawnSync(
    "/usr/bin/python3",
    [
      "-I",
      "-c",
      "import os,sys;print(os.path.realpath(sys.executable), os.path.realpath(sys.base_prefix))",
    ],
    { encoding: "utf8" },
  );
  const [python, prefix] = shown.stdout.trim().split(" ");
  const given = Object.entries({
    ...{ PYTHON_PREFIX: prefix, SIDECAR_DIR: DIR, TTS_DIR: join(scratch, "tts") },
    ...{ WORK_DIR: join(scratch, "work"), SOCKET: join(scratch, "s.sock") },
    ...parameters,
  }).flatMap(([name, value]) => ["-D", `${name}=${value}`]);
  const confined = ["/usr/bin/sandbox-exec", "-f", join(DIR, "reachy-voice.sb"), ...given];
  const command = [
    ...(parameters === undefined ? [] : confined),
    ...[python, "-I", "-c", load + source, MICROPHONE, ...args],
  ];
  const ran = spawnSync(command[0], command.slice(1), { encoding: "utf8", timeout: 20_000 });
  if (ran.status !== 0) throw new Error(`status ${ran.status}: ${ran.stderr}`);
  return ran.stdout.trim();
}

describe.skipIf(!DARWIN)("bob#356 V2b 3c-2 — the microphone, with the real CoreAudio", () => {
  it.concurrent("a UID that no device has: the code, and the mouth speaks", async () => {
    const sc = await start({ microphone: false, record: "no such device\n" });
    const b = await client(sc);
    expect(await b.take(1)).toEqual([MISSING]);
    expect(await reasons(sc)).toEqual(["no-device"]);
    await b.say("hello");
    expect(await b.take(2)).toEqual(["started", "ended"]);
  });

  it("the listener is called when a private aggregate device of this process comes and goes", () => {
    const record = join(scratch, "unknown.record");
    writeFileSync(record, "no such device\n");
    const seen = script(
      `
changed, microphone.RECORD_OWNER = threading.Event(), os.getuid()
input_ = microphone.Microphone(sys.argv[2])
def look():
    try:
        input_.look(lambda lost: changed.set())
    except microphone.Refused as refused:
        return refused.reason
system = [look(), input_._system][1]
plist = plistlib.dumps({"uid": "bob356.test.%d" % os.getpid(), "name": "bob356 test", "private": 1})
CF = ctypes.CDLL(microphone.LIBRARIES["CoreFoundation"])
CF.CFDataCreate.restype = CF.CFPropertyListCreateWithData.restype = ctypes.c_void_p
CF.CFDataCreate.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long]
CF.CFPropertyListCreateWithData.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_void_p]
described = CF.CFPropertyListCreateWithData(None, CF.CFDataCreate(None, plist, len(plist)), 0, None, None)
audio, made = ctypes.CDLL(microphone.LIBRARIES["CoreAudio"]), ctypes.c_uint32()
before = len(system.devices())
steps = [audio.AudioHardwareCreateAggregateDevice(ctypes.c_void_p(described), ctypes.byref(made))]
steps += [changed.wait(10), len(system.devices()) - before]
changed.clear()
steps += [audio.AudioHardwareDestroyAggregateDevice(made), changed.wait(10), len(system.devices()) - before]
input_.leave()
print(json.dumps([look()] + steps))
`,
      [record],
    );
    expect(JSON.parse(seen)).toEqual(["no-device", 0, true, 1, 0, true, 0]);
  });

  it("--list ends with 0 and prints devices only", () => {
    const listed = spawnSync("/usr/bin/python3", ["-I", MICROPHONE, "--list"], {
      encoding: "utf8",
    });
    expect([listed.status, listed.stderr]).toEqual([0, ""]);
    for (const line of listed.stdout.split("\n").filter(Boolean)) {
      expect(Object.keys(JSON.parse(line)).sort().join()).toBe(
        "muteReadable,name,rate,transport,uid",
      );
    }
    const wrong = spawnSync("/usr/bin/python3", ["-I", MICROPHONE], { encoding: "utf8" });
    expect([wrong.status, wrong.stderr]).toEqual([1, "usage: microphone.py --list\n"]);
  });

  it("only with its parameter the profile allows the microphone and the permission's true status", () => {
    mkdirSync(join(scratch, "tts"), { recursive: true });
    mkdirSync(join(scratch, "work"), { recursive: true });
    // sandbox_check is 0 for what the calling process may do, and 1 for what it may not.
    const look = `
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
def asked(operation):
    return libc.sandbox_check(os.getpid(), operation.encode(), 0)
print(json.dumps([asked("device-microphone"), asked("device-camera"), microphone.System().permission()]))
`;
    const DENIED = 2; // what the status reads as when nobody can be asked for it
    const [microphone, camera, status] = JSON.parse(script(look));
    expect([microphone, camera]).toEqual([0, 0]);
    if (status === DENIED) {
      throw new Error(
        "cannot tell: this account refused the microphone, with or without a profile",
      );
    }
    const given = { MICROPHONE: "any value" };
    expect(JSON.parse(script(look, [], given))).toEqual([0, 1, status]);
    expect(JSON.parse(script(look, [], {}))).toEqual([1, 1, DENIED]);
  });
});
