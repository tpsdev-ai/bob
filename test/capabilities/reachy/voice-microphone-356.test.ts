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
const NOT_STARTED = [...PREPARED, ...CLOSED];
const SYSTEM = "it._hearing._microphone._system";
/** Whether there is something of bob's that the loop has not read. */
const COMMAND = "len(real_select.select([it._link.conn], [], [], 0)[0])";
const STARTS = [
  "NewInput",
  "SetProperty",
  "AllocateBuffer",
  "EnqueueBuffer",
  "Start",
  "GetProperty",
];

describe.skipIf(!DARWIN)("bob#356 V2b 3c-2 — the microphone, with a stand-in for CoreAudio", () => {
  it.concurrent("the device of the record gives the program its sound; a code holds until sound comes, and later zeros do not bring it back", async () => {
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
    // While a queue that was stopped is not disposed of, there is no other one.
    const left = refused("AudioQueueDispose:-1");
    expect(await tried("put(fails='AudioQueueDispose')")).toEqual(left);
    expect(await calls(sc)).toEqual(CLOSED);
    expect(await tried("None")).toEqual(left);
    expect(await calls(sc)).toEqual(CLOSED);
    expect(await tried("put(fails='')")).toEqual(ACCEPTED);
    expect(await calls(sc)).toEqual([...CLOSED, ...OPENED]);
    expect(await tried(`${gone} or plug(7, transport='bltn')`)).toEqual(ACCEPTED);
  });

  it.concurrent("the record is read each time: one that is a link, has a second hard link, is no regular file, another account's or by its mode writable for others is refused", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    const tried = trying(sc, b);
    const [at, away] = ["sys.argv[-1]", "sys.argv[-1] + '.away'"];
    const back = `os.rename(${away}, ${at})`;
    for (const [change, reason, undo] of [
      [`os.rename(${at}, ${away}) or os.symlink(${away}, ${at})`, "OSError", back],
      [`os.link(${at}, ${away})`, "record-file", `os.unlink(${away})`],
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

  it.concurrent("the permission refused, not decided, granted and unreadable, one after the other, before sound and after it: the code, and whether an input starts", async () => {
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
    // The consent alone does not change the code: sound or another opening does.
    await sc.run("put(permission=3)");
    await b.send("state");
    expect(await b.take(1)).toEqual([ASKED]);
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
    // A decision that is open again counts after sound too; then sound shows again that it works.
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
    // After an opening before the decision it does not.
    expect(await withStatus("put(permission=0)")).toEqual([ASKED, 1]);
    expect(await withStatus("put(permission=3)")).toEqual([SILENT, 1]);
    // A refusal stays the code beside a mute that cannot be read.
    expect(await withStatus("put(permission=2)")).toEqual([ASKED, 0]);
    await sc.run("audio.set_mute(7, -1)");
    expect(await b.take(1)).toEqual([`${ASKED} muted`]);
    await sc.run("audio.set_mute(7, 0)");
    expect(await b.take(1)).toEqual([ASKED]);
    // It is asked for again when the device is another one.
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
    rate: "audio.set_rate(7, 44100) or audio.set_rate(7, 48000)",
    streams: "audio.set_streams(7, 0) or audio.set_streams(7, 1)",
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

  it.concurrent("a mute that comes while the loop reads the device: a text that is there does not go out, and a say that is there is still spoken", async () => {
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
    expect(await b.take(4)).toEqual(["playing muted", "started", "ended", "listening muted"]);
    await settled(sc);
    expect(b.seen).toEqual([]);
  });

  // What comes, the lines for bob, and what is done to the input.
  const REOPENED = [...CLOSED, ...OPENED];
  const LOST: [string, string, string[], string[]][] = [
    ["the mute goes on and off", again.mute, [], REOPENED],
    ["the device goes", "audio.unplug(7)", [MISSING], CLOSED],
    ["its rate changes", "audio.set_rate(7, 44100)", [MISSING], CLOSED],
    ["its input streams go", "audio.set_streams(7, 0)", [MISSING], CLOSED],
  ];
  const HARMLESS = ["another device comes", "plug(9, 'another')"] as const;
  const BACK = [
    HARMLESS,
    ["its rate goes to 44100 and back", again.rate],
    ["its input streams go and come back", again.streams],
  ] as const;

  it.concurrent("a device that tells of its rate and streams at each start of its input: one start, and it listens", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    await calls(sc);
    await waiting(
      sc,
      SYSTEM,
      "AudioQueueStart",
      `[works(*args), ${again.rate}, ${again.streams}][0]`,
    );
    await b.configure(2);
    expect(await b.take(1)).toEqual([SILENT]);
    await settled(sc);
    expect(await calls(sc)).toEqual([...CLOSED, ...OPENED]);
    await sc.run("say_aloud()");
    expect(await b.take(2)).toEqual(["listening", TEXT]);
  });

  it.concurrent.each([
    ...LOST,
    ...BACK.map(([what, notice]): (typeof LOST)[number] => [
      what,
      notice,
      ["text: from before"],
      [],
    ]),
  ])("when %s (%s) while a text is being decoded: bob's lines, and the input", async (...given) => {
    const [, notice, lines, input] = given;
    const sc = await room("plug()", { manner: { answer: "from before" } });
    const b = await client(sc);
    await b.take(1);
    const decoding = "lambda text, works=sidecar.one_line: pause.here() or works(text)";
    await sc.run(`setattr(sidecar, "one_line", ${decoding})`);
    await sc.run("say_aloud()");
    expect(await b.take(1)).toEqual(["listening"]);
    await reached(sc);
    await calls(sc);
    await sc.run(notice);
    await sc.run("pause.over.set()");
    await settled(sc);
    expect([b.seen, await calls(sc)]).toEqual([lines, input]);
    expect(await sc.run("dirty()")).toBe(0);
  });

  it.concurrent.each(
    [
      ["commands", "it", "_serve", "it._hearing._text", [0]] as const,
      ["program", "it._hearing", "step", "waiting()", []] as const,
    ].flatMap(([at, object, method, when, sent]) => [
      ...LOST.map(([what, notice]) => [what, at, notice, object, method, when, sent] as const),
      ...BACK.map(([what, notice]) => [what, at, notice, object, method, when, [6400]] as const),
    ]),
  )(
    "when %s while the loop is at the %s: what the program gets of the sound from before",
    async (...given) => {
      const [, , notice, object, method, when, sent] = given;
      const sc = await room("plug()");
      const b = await client(sc);
      await b.take(1);
      await waiting(sc, object, method, `(pause.here() if ${when} else None) or works(*args)`);
      await sc.run("say_aloud()");
      await reached(sc);
      await sc.run(notice);
      await sc.run("pause.over.set()");
      await settled(sc);
      await until(() => sc.stt.got.every((u) => u.whole || u.over), "the end");
      expect(sc.stt.got.map((u) => u.sound.length)).toEqual([...sent]);
      if (sent.at(0)) expect(await b.take(2)).toEqual(["listening", TEXT]);
      expect(await sc.run("dirty()")).toBe(0);
    },
  );

  it.concurrent("when the device goes while the ears have a block, the blocks that wait are dropped", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    const first = "len(noted) == 1 and pause.here()";
    await waiting(sc, "it._hearing._ears", "feed", `[noted.append(1), ${first}, works(*args)][-1]`);
    await sc.run("gate.shut() or say_aloud()");
    await sc.run("gate.passes.set()");
    await reached(sc);
    await sc.run("audio.unplug(7)");
    await sc.run("pause.over.set()");
    await settled(sc);
    expect(b.seen.at(-1)).toBe(MISSING);
    expect(await sc.run("[len(noted), dirty()]")).toEqual([1, 0]);
  });

  const MUTED = "audio.set_mute(7, 1)";
  it.concurrent.each([
    ["the device is read", "the mute goes on", "it._hearing", "look", MUTED, [], []],
    ["the device is read", HARMLESS[0], "it._hearing", "look", HARMLESS[1], [SILENT], OPENED],
    ["the input is to open", "the mute goes on", "it._hearing", "open", MUTED, [], NOT_STARTED],
    [
      ...["the input is to open", HARMLESS[0], "it._hearing", "open", HARMLESS[1]],
      ...[[SILENT], [...NOT_STARTED, ...OPENED]],
    ],
    ["the permission is read", "the mute goes on", SYSTEM, "permission", MUTED, [], NOT_STARTED],
    [
      ...["the permission is read", HARMLESS[0], SYSTEM, "permission", HARMLESS[1]],
      ...[[SILENT], [...NOT_STARTED, ...OPENED]],
    ],
  ] as [string, string, string, string, string, string[], string[]][])(
    "after the mute went off: when %s and %s, the next reading decides what opens and what bob hears",
    async (_, __, object, method, notice, lines, opened) => {
      const sc = await room("plug(mute=1)");
      const b = await client(sc);
      expect(await b.take(1)).toEqual([`${SILENT} muted`]);
      // An input opens once first, so that the system's object is there; then the mute is on.
      await sc.run("audio.set_mute(7, 0)");
      expect(await b.take(1)).toEqual([SILENT]);
      await sc.run(MUTED);
      expect(await b.take(1)).toEqual([`${SILENT} muted`]);
      await calls(sc);
      // The change comes in the first of these calls: before `open`, else after the work.
      const once = `noted or noted.append(${notice})`;
      const does = method === "open" ? `[${once}, works(*args)][1]` : `[works(*args), ${once}][0]`;
      await waiting(sc, object, method, does);
      await sc.run("audio.set_mute(7, 0)");
      await settled(sc);
      expect(await sc.run("len(noted)")).toBe(1);
      expect([b.seen, await calls(sc)]).toEqual([lines, opened]);
    },
  );

  it.concurrent.each([
    ["capture goes off", "", (b) => b.configure(2, false)],
    ["the client leaves", "", (b) => b.conn.end()],
    ["a line is to be spoken", "", (b) => b.say("hello")],
    ["the mute goes on", "audio.set_mute(7, 1)", () => {}],
    ["the device goes", "audio.unplug(7)", () => {}],
  ] as [string, string, (b: Awaited<ReturnType<typeof client>>) => unknown][])(
    "when %s and the input can neither be stopped nor disposed of, the sidecar ends: status 1, a line in the log, none for bob",
    async (_, change, ask) => {
      const sc = await room("plug()");
      const b = await client(sc);
      await b.take(1);
      await sc.run("put(fails='AudioQueueStop AudioQueueDispose')");
      // The queue runs on when its stop fails.
      const runs = "system.AudioQueueStop(it._hearing._microphone._queue, 1)";
      await sc.run("globals().update(system=it._hearing._microphone._system)");
      expect(await sc.run(`[${runs}, audio.deliver(bytes(20), 20)]`)).toEqual([-1, 1]);
      const ended = new Promise((done) => sc.proc.once("close", done));
      if (change)
        sc.proc.stdin?.write(`${change}
`);
      await ask(b);
      expect(await ended).toBe(1);
      expect(sc.log().split("reachy-voice: microphone.not_closed\n").length).toBe(2);
      expect(b.seen).toEqual([]);
    },
  );

  it.concurrent("an input that does not start and can neither be stopped nor disposed of ends the sidecar", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    await sc.run("put(permission=2)"); // so that the last input is closed and no other one opens
    await b.configure(2);
    expect(await b.take(1)).toEqual([ASKED]);
    const calls = ["Start", "Stop", "Dispose"].map((call) => `AudioQueue${call}`);
    await sc.run(`put(permission=3, fails='${calls.join(" ")}')`);
    const ended = new Promise((done) => sc.proc.once("close", done));
    await b.configure(3);
    expect(await ended).toBe(1);
    expect(b.seen).toEqual([]);
  });

  it.concurrent("while each reading of the device brings another change, bob has his answers, and he can turn capture off and leave", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    await calls(sc);
    const reading = "[works(*args), noted.append(it.turns), audio.set_mute(7, 0)][0]";
    await waiting(sc, "it._hearing._microphone", "look", reading);
    await sc.run("audio.set_mute(7, 0)");
    await until(() => sc.run("len(noted) > 9"), "ten readings");
    // Without a command: once a round.
    expect(await sc.run("[len(n) == len(set(n)) for n in [list(noted)]]")).toEqual([true]);
    await b.send("state");
    expect(await b.take(1)).toEqual([SILENT]);
    await b.configure(2);
    expect(await b.take(1)).toEqual([SILENT]);
    await b.configure(3, false);
    expect(await b.take(1)).toEqual(["off"]);
    expect(await calls(sc)).toEqual(CLOSED);
    await b.configure(4);
    expect(await b.take(1)).toEqual([SILENT]);
    const before = await sc.run("len(noted)");
    await until(() => sc.run(`len(noted) > ${before} + 9`), "ten more");
    b.conn.end();
    await until(() => sc.log().includes("disconnected"), "the end");
    expect(await sc.run("[audio.listening(1), audio.listening(7)]")).toEqual([0, 0]);
    expect(await calls(sc)).toEqual([]);
  });

  it.concurrent("a state request while a change comes after each reading and before the commands: its answer comes within one more round; one right after a mute, in a round without a reading: its answer has the mute", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    const then = "[works(*args), noted.append(1), audio.set_mute(7, 0)][0]";
    await waiting(sc, "it", "_look_again", then);
    await sc.run("globals().update(asked=[], answered=[])");
    await waiting(sc, "it", "_command", "[asked.append(it.turns), works(*args)][1]");
    await waiting(sc, "it", "_send_health", "[answered.append(it.turns), works(*args)][1]");
    await sc.run("audio.set_mute(7, 0)");
    await until(() => sc.run("len(noted) > 9"), "ten readings");
    await b.send("state");
    expect(await b.take(1)).toEqual([SILENT]);
    const rounds = await sc.run("[len(asked), len(answered), answered[0] - asked[0]]");
    expect([rounds.slice(0, 2), rounds[2] <= 1]).toEqual([[1, 1], true]);
    // No change any more, but for one that comes in the round that gets the request.
    await sc.run("setattr(it, '_look_again', type(it)._look_again.__get__(it))");
    await settled(sc);
    b.seen.splice(0);
    await sc.run("gate.shut()");
    const once = "len(asked) == 1 and audio.set_mute(7, 1)";
    await waiting(sc, "it", "_command", `[${once}, works(*args)][1]`);
    await b.send("state");
    await until(() => sc.run(COMMAND), "the request");
    await settled(sc);
    expect(b.seen).toEqual([`${SILENT} muted`]);
  });

  const BROKEN =
    "put(fails='AudioQueueEnqueueBuffer') or microphone.hear(bytes(1920)) or put(fails='')";
  it.concurrent("when a buffer does not go back to the queue right before the loop reads a configure, that configure opens the input again", async () => {
    const sc = await room("plug()");
    const b = await client(sc);
    await b.take(1);
    await calls(sc);
    await sc.run("gate.shut() or put(permission=0)"); // whose code is the opening's
    const once = `noted or noted.append(${BROKEN})`;
    await waiting(sc, "it", "_serve", `[${once}, works(*args)][1]`);
    await b.configure(2);
    await until(() => sc.run(COMMAND), "the configure");
    await settled(sc);
    expect([b.seen.splice(0), await calls(sc)]).toEqual([[ASKED], [...CLOSED, ...OPENED]]);
    expect(await reasons(sc)).toEqual(["AudioQueueEnqueueBuffer:-1"]);
    await sc.run("say_aloud()");
    expect(await b.take(2)).toEqual(["listening", TEXT]);
  });

  /** The first disposal from now on fails, and those after it do not. */
  const disposalFails = async (sc: Started) => {
    await sc.run("globals().update(closed=[])");
    const fails = "put(fails='' if closed[1:] else 'AudioQueueDispose')";
    const does = `[works(*args), closed.append(1), ${fails}][0]`;
    await waiting(sc, SYSTEM, "AudioQueueStop", does);
  };
  const resetFails = (sc: Started) => sc.run("setattr(it._hearing._ears._wake, 'reset', None)");
  const NO_EARS = "error VOICE_MODEL_UNAVAILABLE";
  it.concurrent.each([
    ["the mute went on and off", "the disposal", again.mute, disposalFails, MISSING],
    ["the mute went on and off", "the ears' reset", again.mute, resetFails, NO_EARS],
    ["a buffer did not go back", "the disposal", BROKEN, disposalFails, MISSING],
    ["a buffer did not go back", "the ears' reset", BROKEN, resetFails, NO_EARS],
  ] as [string, string, string, (sc: Started) => Promise<unknown>, string][])(
    "%s right before the loop reads a configure, and %s fails in the closing for it: the code, no new sound for the program, and the next configure opens the input",
    async (_, __, notice, fails, line) => {
      const sc = await room("plug()");
      const b = await client(sc);
      await b.take(1);
      await sc.run("gate.shut()");
      await fails(sc);
      const once = `noted or noted.append(${notice})`;
      await waiting(sc, "it", "_serve", `[${once}, works(*args)][1]`);
      await b.configure(2);
      await until(() => sc.run(COMMAND), "the configure");
      await settled(sc);
      await sc.run("say_aloud()");
      await settled(sc);
      expect([b.seen.splice(0), sc.stt.got.length]).toEqual([[line], 0]);
      expect(await sc.run("it._hearing.is_open()")).toBe(false);
      await b.configure(3);
      expect(await b.take(1)).toEqual([SILENT]);
      await sc.run("say_aloud()");
      expect(await b.take(2)).toEqual(["listening", TEXT]);
    },
  );

  const SWITCHED = `open(sys.argv[-1], "w").write("another")`;
  it.concurrent.each([
    ["takes its place", "the disposal", "audio.unplug(7) or plug(8)", disposalFails],
    ["takes its place", "the ears' reset", "audio.unplug(7) or plug(8)", resetFails],
    ["is in the record at a configure", "the disposal", SWITCHED, disposalFails],
    ["is in the record at a configure", "the ears' reset", SWITCHED, resetFails],
  ] as [string, string, string, (sc: Started) => Promise<unknown>][])(
    "another device %s, and %s fails for the old input: the other one opens, and the program gets only its sound",
    async (_, __, change, fails) => {
      // For the record both devices are there from the start: no notification, only the configure.
      const sc = await room(change === SWITCHED ? 'plug() or plug(8, "another")' : "plug()");
      const b = await client(sc);
      await b.take(1);
      await sc.run("gate.shut() or say_aloud(1.0, end=False)");
      await fails(sc);
      await sc.run(change);
      if (change === SWITCHED) {
        await b.configure(2);
        await until(() => sc.run(COMMAND), "the configure");
      }
      await settled(sc);
      // For bob nothing changed, but for the configure's own line.
      expect(b.seen.splice(0)).toEqual(change === SWITCHED ? [SILENT] : []);
      const sound = await sc.run("say_aloud()");
      expect(await b.take(2)).toEqual(["listening", TEXT]);
      expect(sc.stt.got.map((u) => sha256(u.sound))).toEqual([sound]);
    },
  );

  const REPLACED = "audio.unplug(7) or plug(8)";
  it.concurrent.each([
    ["before", `${BROKEN} or ${REPLACED}`, "None"],
    ["after", `${REPLACED} or ${BROKEN}`, "None"],
    ["while the loop reads that", REPLACED, BROKEN],
  ])(
    "when a buffer does not go back to the queue %s another device takes the place of this one, the other one opens; a late buffer of the old queue changes nothing",
    async (_, before, meanwhile) => {
      const sc = await room("plug()");
      const b = await client(sc);
      await b.take(1);
      await sc.run("say_aloud()");
      expect(await b.take(2)).toEqual(["listening", TEXT]);
      await calls(sc);
      const once = `noted or noted.append(${meanwhile})`;
      await waiting(sc, "it._hearing._microphone", "look", `[works(*args), ${once}][0]`);
      await sc.run(`gate.shut() or ${before}`);
      await settled(sc);
      expect(await b.take(1)).toEqual([SILENT]);
      expect(await calls(sc)).toEqual([...CLOSED, ...OPENED]);
      expect(await sc.run("audio.deliver_late(b'late', 4)")).toBe(0);
      await settled(sc);
      expect([b.seen, await calls(sc)]).toEqual([[], []]);
      await sc.run("say_aloud()");
      expect(await b.take(2)).toEqual(["listening", TEXT]);
    },
  );

  it.concurrent("the mute goes off while bob's end, a configure without capture or a state request is there: only for the last one is there an input, and its answer knows it", async () => {
    const sc = await room("plug(mute=1)");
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
      await until(() => sc.run(COMMAND), ask);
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

  it.concurrent("a wrong rate or no streams, and then the right ones: the input is closed, and opens again", async () => {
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

  it.concurrent("when a buffer does not go back to the queue the input is closed, another device that comes does not open it, and a configure does; when a stop is why, that is no fault", async () => {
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
      // Plugged in again it stays closed when nobody could be told of it; a configure opens it.
      if (selector === "dev#") {
        await calls(sc);
        await sc.run("put(refuses_listener=0) or audio.unplug(7) or plug()");
        await settled(sc);
        expect(next.seen).toEqual([]);
        expect(await calls(sc)).toEqual([]);
        await next.configure(2);
        expect(await next.take(1)).toEqual([SILENT]);
        expect(await calls(sc)).toEqual(OPENED);
      }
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
    const waits = "it._hearing.changes.waiting";
    await sc.run("it._hearing.changes.tell(True)");
    await settled(sc);
    expect(await sc.run(`${listeners} + [${waits}]`)).toEqual([0, 0, false]);
    b.conn.destroy();
    await until(() => sc.log().includes("disconnected"), "the end");
    await sc.run("it._hearing.changes.tell(True)");
    await settled(sc);
    expect(await sc.run(`${listeners} + [${waits}]`)).toEqual([0, 0, false]);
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

  it("--list with devices that pass its checks and some that do not, and one without an input: its lines, no stream, and both readers with a record of a UID from it", () => {
    const listed = spawnSync(
      "/usr/bin/python3",
      [
        "-I",
        "-c",
        `
import ctypes, importlib.util, json, os, sys
sys.dont_write_bytecode = True
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
microphone, launch = load("microphone", sys.argv[1]), load("launch", sys.argv[3])
microphone.RECORD_OWNER = launch.INSTALL_OWNER = os.getuid()
launch.MICROPHONE_RECORD = sys.argv[4]
audio = ctypes.CDLL(sys.argv[2])
microphone.LIBRARIES.update({name: sys.argv[2] for name in ("CoreAudio", "AudioToolbox", "objc")})
four, rate = microphone.four, ctypes.c_double
audio.plug(3, "Caf\\u00e9 1:2".encode(), 9, "Caf\\u00e9".encode(), four("usb "), rate(48000), 1, 0)
audio.plug(4, b"out", 3, b"Caf", four("usb "), rate(48000), 0, 0)
audio.plug(5, b"a\\0b" * 400, 1200, b"Headset", four("blue"), rate(16000), 2, -1)
audio.plug(6, b"a\\0b", 3, b"", four("usb "), rate(48000), 1, 0)
audio.plug(7, b"twice", 5, b"", four("usb "), rate(48000), 1, 0)
audio.plug(8, b"twice", 5, b"", four("bltn"), rate(48000), 0, 0)
audio.plug(9, b"slow", 4, b"", four("usb "), rate(44100), 1, 0)
audio.plug(10, b"far", 3, b"", four("blue"), rate(48000), 1, 0)
microphone.main(["--list"])
def reads(uid):
    with open(sys.argv[4], "w", encoding="utf-8") as out:
        out.write(uid + "\\n")
    os.chmod(sys.argv[4], 0o644)
    try:
        return [microphone.read_record(sys.argv[4]), launch.check_microphone()]
    except microphone.Refused as refused:
        return refused.reason
print(json.dumps([reads("Caf\\u00e9 1:2"), reads("a\\0b")]))
audio.unplug(8)
audio.unplug(3)
audio.plug(3, None, -1, b"", four("usb "), rate(48000), 1, 0)
microphone.main(["--list"])
half = ctypes.CDLL(microphone.LIBRARIES["CoreFoundation"]).CFStringCreateWithCharacters
half.restype, half.argtypes = ctypes.c_void_p, [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_long]
print(json.dumps(microphone.System().text(half(None, (ctypes.c_uint16 * 1)(0xD800), 1))))
sys.stderr.write((ctypes.c_char * 64).in_dll(audio, "notes").value.decode())
`,
        MICROPHONE,
        standIn,
        join(DIR, "launch.py"),
        join(scratch, "listed.record"),
      ],
      { encoding: "utf8", env: {} },
    );
    expect([listed.status, listed.stderr]).toEqual([0, ""]);
    const text = listed.stdout.trim().split("\n");
    expect(text[0]).toContain('"uid": "Caf\u00e9 1:2"');
    const lines = text.map((line) => JSON.parse(line));
    const taken = (from: number, to: number) =>
      lines.slice(from, to).map(({ uid, usable }) => [uid, usable]);
    expect(taken(2, 6)).toEqual([
      ["a\0b", false],
      ["twice", false],
      ["slow", false],
      ["far", false],
    ]);
    expect(lines[6]).toEqual([["Caf\u00e9 1:2", "Caf\u00e9 1:2"], "record"]);
    // A device whose UID cannot be read may have any: then none is taken.
    expect(new Set(lines.slice(7, -1).map(({ usable }) => usable))).toEqual(new Set([false]));
    expect(taken(7, -1)).toContainEqual(["twice", false]);
    expect([lines[0], lines[1], lines.at(-1)]).toEqual([
      {
        name: "Caf\u00e9",
        uid: "Caf\u00e9 1:2",
        usable: true,
        transport: "usb",
        rate: 48000,
        muteReadable: true,
      },
      {
        name: "Headset",
        uid: "a\0b".repeat(400),
        usable: false,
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
told, changed, microphone.RECORD_OWNER = [], threading.Event(), os.getuid()
input_ = microphone.Microphone(sys.argv[2])
def look():
    try:
        input_.look(lambda lost: told.append(lost) or changed.set())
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
print(json.dumps([look()] + steps + [any(told)]))
`,
      [record],
    );
    expect(JSON.parse(seen)).toEqual(["no-device", 0, true, 1, 0, true, 0, false]);
  });

  it("--list ends with 0 and prints devices only", () => {
    const listed = spawnSync("/usr/bin/python3", ["-I", MICROPHONE, "--list"], {
      encoding: "utf8",
    });
    expect([listed.status, listed.stderr]).toEqual([0, ""]);
    for (const line of listed.stdout.split("\n").filter(Boolean)) {
      expect(Object.keys(JSON.parse(line)).sort().join()).toBe(
        "muteReadable,name,rate,transport,uid,usable",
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
