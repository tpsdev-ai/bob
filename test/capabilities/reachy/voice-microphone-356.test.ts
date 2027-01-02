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

const OPENED = [
  "NewInput 48000 signed16 1 2 2 1",
  "SetProperty the uid",
  "Start 10 of 1920",
  "GetProperty",
];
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
    let generation = 1;
    const tried = async (before: string) => {
      const from = sc.log().length;
      await sc.run(before);
      await settled(sc);
      await b.configure(++generation);
      await until(() => sc.log().includes(`configured generation=${generation}\n`), "configure");
      await settled(sc);
      return { last: b.seen.splice(0).at(-1), reason: (await reasons(sc, from)).at(-1) };
    };
    const refused = (reason: string) => ({ last: MISSING, reason });
    const gone = "audio.unplug(7) or audio.unplug(8)";
    expect(await tried("plug(8, 'the uid, but longer')")).toEqual(refused("no-device"));
    expect(await tried(`${gone} or plug(7) or plug(8)`)).toEqual(refused("two-devices"));
    expect(await tried(`${gone} or plug(7) or audio.die(7)`)).toEqual(refused("not-alive"));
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
    expect(await tried("put(fails='', uses_another=1)")).toEqual(refused("another-device"));
    expect((await calls(sc)).slice(-2)).toEqual(CLOSED);
    await b.say("hello");
    expect(await b.take(2)).toEqual(["started", "ended"]);
    await until(() => sc.run("it._tail_until is None"), "the tail");
    const accepted = { last: SILENT, reason: undefined };
    expect(await tried("put(uses_another=0)")).toEqual(accepted);
    // A stream that does not stop is disposed of; one that is not is in the log.
    await calls(sc);
    expect(await tried("put(fails='AudioQueueStop')")).toEqual(accepted);
    expect((await calls(sc)).slice(0, 2)).toEqual(CLOSED);
    const left = await tried("put(fails='AudioQueueDispose')");
    expect(left).toEqual({ last: MISSING, reason: "AudioQueueDispose:-1" });
    await sc.run("put(fails='')");
    expect(await tried(`${gone} or plug(7, transport='bltn')`)).toEqual(accepted);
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
      expect(await sc.run("[audio.listening(7), audio.listening(8)]")).toEqual([0, 2]);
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
      ["audio.die(7)", "audio.unplug(7)"],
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
    expect(await sc.run(listeners)).toEqual([1, 2]);
    await b.configure(2, false);
    expect(await b.take(1)).toEqual(["off"]);
    expect(await sc.run(listeners)).toEqual([0, 0]);
    await b.configure(3);
    expect(await b.take(1)).toEqual([`${SILENT} muted`]);
    expect(await sc.run(listeners)).toEqual([1, 2]);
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
    for (const [at, selector] of ["dev#", "livn"].entries()) {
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
    const sc = await room("put(while_read=int.from_bytes(b'dev#', 'big'))");
    const b = await client(sc);
    await until(() => b.seen.at(-1) === SILENT, "the device");
    await sc.run("audio.unplug(7)");
    await until(() => b.seen.at(-1) === MISSING, "the loss");
    await sc.run("put(while_read=int.from_bytes(b'mute', 'big')) or plug()");
    await until(() => b.seen.at(-1) === `${SILENT} muted`, "the mute");
    await sc.run("audio.unplug(7)");
    await until(() => b.seen.at(-1) === MISSING, "the loss");
    b.seen.splice(0);
    await sc.run("put(while_read=int.from_bytes(b'livn', 'big')) or plug()");
    expect(await b.take(2)).toEqual([SILENT, MISSING]);
    expect((await reasons(sc)).at(-1)).toBe("not-alive");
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
    expect(await sc.run(listeners)).toEqual([1, 2]);
    await b.configure(2, false);
    expect(await b.take(1)).toEqual(["off"]);
    await sc.run("it._device_changed()");
    await settled(sc);
    expect(await sc.run(listeners)).toEqual([0, 0]);
    b.conn.destroy();
    await until(() => sc.log().includes("disconnected"), "the end");
    await sc.run("it._device_changed()");
    await settled(sc);
    expect(await sc.run(listeners)).toEqual([0, 0]);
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
import ctypes, importlib.util, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("microphone", sys.argv[1])
microphone = importlib.util.module_from_spec(spec)
spec.loader.exec_module(microphone)
audio = ctypes.CDLL(sys.argv[2])
microphone.LIBRARIES.update({name: sys.argv[2] for name in ("CoreAudio", "AudioToolbox", "objc")})
four, rate = microphone.four, ctypes.c_double
audio.plug(3, "Caf\\u00e9 1:2".encode(), "Caf\\u00e9".encode(), four("usb "), rate(48000), 1, 0)
audio.plug(4, b"out", b"Caf", four("usb "), rate(48000), 0, 0)
audio.plug(5, b"b", b"Headset", four("blue"), rate(16000), 2, -1)
microphone.main(["--list"])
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
      { name: "Headset", uid: "b", transport: "blue", rate: 16000, muteReadable: false },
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
changed = threading.Event()
input_ = microphone.Microphone(sys.argv[2])
def look():
    try:
        input_.look(changed.set)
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
    // sandbox_check is 0 for what the calling process may do.
    const look = `
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
def may(operation):
    return libc.sandbox_check(os.getpid(), operation.encode(), 0) == 0
print(json.dumps([may("device-microphone"), may("device-camera"), microphone.System().permission()]))
`;
    const DENIED = 2; // what the status reads as when nobody can be asked for it
    const [microphone, camera, status] = JSON.parse(script(look));
    expect([microphone, camera]).toEqual([true, true]);
    if (status === DENIED) {
      throw new Error(
        "cannot tell: this account refused the microphone, with or without a profile",
      );
    }
    const given = { MICROPHONE: "any value" };
    expect(JSON.parse(script(look, [], given))).toEqual([true, false, status]);
    expect(JSON.parse(script(look, [], {}))).toEqual([false, false, DENIED]);
  });
});
