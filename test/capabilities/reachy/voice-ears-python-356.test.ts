// bob#356 V2b part 3b — ears.py, the sidecar's ears without a microphone. The
// Python cases start /usr/bin/python3 -I, load the file and read one JSON value.
// The first part needs nothing installed: Ring, and Ears with parts made here.
// The second part runs the pinned packages and models from the folder that
// $BOB_REACHY_PIPER_LANE names, as voice-real-packages-356.test.ts does; the
// macOS job fails a skip.
import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pinnedWakeWord } from "../../../scripts/check-reachy-isolation.mjs";

const PYTHON = "/usr/bin/python3";
const SIDECAR_DIR = join(import.meta.dirname, "../../../sidecar/reachy-voice");
const FIXTURES = join(import.meta.dirname, "../../fixtures/reachy-voice/ears");
const LANE = process.env.BOB_REACHY_PIPER_LANE;
const UNAVAILABLE = "VOICE_MODEL_UNAVAILABLE";
const MISMATCH = "VOICE_WAKE_MODEL_MISMATCH";

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});
function folder(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "rv-ears-")));
  scratch.push(d);
  return d;
}

const LOAD = `
import importlib.util, json, sys, traceback
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("ears", sys.argv[1])
ears = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ears)
args = sys.argv[3:]
if sys.argv[2]:
    sys.path.insert(0, sys.argv[2])

def refused(make):
    """The fixed code and the whole text of an EarsError, or None."""
    try:
        make()
    except ears.EarsError as err:
        text = "".join(traceback.format_exception(type(err), err, None))
        return [err.code, text.strip().replace("ears.EarsError: ", "")]
    return None

def memory(thing):
    """Views on the memory of each bytearray that thing holds now, by size."""
    views = []
    for value in vars(thing).values():
        if isinstance(value, bytearray):
            views.append(memoryview(value))
        elif type(value).__module__ == "ears":
            views += memory(value)
    return sorted(views, key=len)

def show(value):
    print(json.dumps(value))
`;

/** The JSON value the snippet shows; it may print nothing else, but for what `errors`
 *  names, and leave no file. */
function python(code: string, args: string[] = [], lib = "", errors = /^$/) {
  const cwd = folder();
  const r = spawnSync(
    PYTHON,
    ["-I", "-c", LOAD + code, join(SIDECAR_DIR, "ears.py"), lib, ...args],
    { cwd, env: { PATH: "/usr/bin:/bin", HOME: cwd }, encoding: "utf8", timeout: 120_000 },
  );
  expect(r.stderr).toMatch(errors);
  expect(r.status).toBe(0);
  expect(readdirSync(cwd)).toEqual([]);
  return JSON.parse(r.stdout);
}

// Sound of random samples. HIT makes the stand-in wake word hear itself and END
// ends the speech, each with the 10-ms frame that holds the sample.
const STAND_INS = `
import array, random
HIT, END = 32767, -32768

class Third:
    """Every third sample, however the sound is cut."""
    def __init__(self):
        self.seen = self.resets = 0
    def step(self, block):
        if memoryview(block).format != "B":
            raise TypeError("a view of anything but bytes")
        samples = array.array("h")
        samples.frombytes(block)
        kept = samples[(2 - self.seen) % 3 :: 3]
        self.seen = (self.seen + len(samples)) % 3
        return kept.tobytes()
    def reset(self):
        self.seen = 0
        self.resets += 1

class Hears:
    def __init__(self, mark):
        self.mark, self.heard, self.resets = mark, 0, 0
    def step(self, sound):
        self.heard += len(sound) // 2
        return self.mark in array.array("h", bytes(sound))
    def reset(self):
        self.resets += 1

def made():
    return ears.Ears(Third(), Hears(HIT), Hears(END))

def sound(length, hits=(), ends=()):
    chance = random.Random(356)
    samples = array.array("h", (chance.randrange(1, 30000) for _ in range(length)))
    for at in hits:
        samples[at] = HIT
    for at in ends:
        samples[at] = END
    return samples

def feed(listener, samples, block=960):
    """Feeds the samples at 48 kHz, in blocks of that many; the utterances."""
    data = array.array("h", (s for s in samples for _ in range(3))).tobytes()
    blocks = (data[at : at + 2 * block] for at in range(0, len(data), 2 * block))
    return [got for got in map(listener.feed, blocks) if got is not None]

def places(samples, utterances):
    """Where each utterance begins and ends, in samples of the whole sound."""
    whole = samples.tobytes()
    starts = [whole.index(bytes(u)) // 2 for u in utterances]
    return [[start, start + len(u) // 2] for start, u in zip(starts, utterances)]
`;
const ears = (code: string) => python(STAND_INS + code);

// EndOfSpeech's own counting without its packages: a frame of 30 ms scores 0.5,
// the least that is speech, when it holds the sample TALK, and else just below.
const SCRIPTED = `
TALK = 31000

class Zeros:
    float32 = None
    def zeros(self, shape, kind):
        return None

class Scripted(ears.EndOfSpeech):
    def __init__(self):
        self._np = Zeros()
        self._frames = ears.Frames(ears.SPEECH_FRAME_BYTES)
        self.reset()
    def _score(self, frame):
        return 0.5 if TALK in array.array("h", bytes(frame)) else 0.4999

def talk(*counts):
    """Frames of 30 ms: so many with speech, so many without, and so on."""
    samples = array.array("h")
    for at, count in enumerate(counts):
        samples.extend([1 if at % 2 else TALK] * (480 * count))
    return samples

def ends(*counts):
    """How many frames it takes until the first end, or None."""
    end, samples = Scripted(), talk(*counts).tobytes()
    for at in range(0, len(samples), 960):
        if end.step(samples[at : at + 960]):
            return at // 960 + 1
    return None
`;

// Parts that fail. FAIL is a sample that sound() does not give.
const FAILING = `
FAIL = 30001

def breaks(part, method, error, failing=lambda: None):
    """From now on part's reset() raises the error after its work, or its step()
    does so for sound that holds FAIL."""
    works = getattr(part, method)
    def broken(*sound):
        result = works(*sound)
        if not sound or FAIL in array.array("h", bytes(sound[0])):
            failing()
            raise error
        return result
    setattr(part, method, broken)

def holds(views):
    return any(any(v) for v in views)

def watched(parts, seen):
    """From now on the reset() of each part first notes what seen() gives."""
    notes = []
    def watch(part, works):
        def reset():
            notes.append(seen())
            works()
        part.reset = reset
    for part in parts:
        watch(part, part.reset)
    return notes

def run(broken, length=30080, ends=[30000], fail=None):
    """Feeds a hit and what follows until a part fails, then two blocks, stop() and two
    blocks; then, with the parts as they were, stop() and a whole utterance."""
    listener = made()
    parts = {"down": listener._downsampler, "end": listener._end_of_speech, "wake": listener._wake}
    before, held = memory(listener), []
    filled = watched(parts.values(), lambda: holds(before))
    for name, method, error in broken:
        breaks(parts[name], method, error, lambda: held.append(holds(before)))
    whole = sound(length, hits=[20000], ends=ends)
    if fail:
        whole[fail] = FAIL
    def heard():
        return [parts["end"].heard, parts["wake"].heard]
    errors = [refused(lambda: feed(listener, whole))]
    left, first, filled = holds(before), heard(), filled[:]
    errors += [refused(lambda: listener.feed(bytes(960))) for _ in range(2)]
    nothing = [heard() == first]
    errors.append(refused(listener.stop))
    first = heard()
    errors += [refused(lambda: listener.feed(bytes(960))) for _ in range(2)]
    nothing.append(heard() == first)
    resets = [part.resets for part in parts.values()]
    for name, method, _ in broken:
        vars(parts[name]).pop(method)
    errors.append(refused(listener.stop))
    whole = sound(20000, hits=[8000], ends=[16000])
    return [errors, held[0], filled, left, nothing, resets, places(whole, feed(listener, whole)), listener.too_long]
`;

describe("bob#356 V2b 3b — ears.py without packages", () => {
  it("imports without numpy and the packages, and its error is one fixed code", () => {
    const seen = python(`
names = ("numpy", "onnxruntime", "pymicro_wakeword", "pymicro_features")
error = ears.EarsError(ears.MODEL_UNAVAILABLE)
show([[n for n in names if n in sys.modules], error.code, str(error), list(error.args)])`);
    expect(seen).toEqual([[], UNAVAILABLE, UNAVAILABLE, [UNAVAILABLE]]);
  });

  it("names the files and hashes of wakeword.sha256, and Silero's hash of the RUNBOOK", () => {
    const [library, model, silero] = python(`
show([[ears.WAKE_LIBRARY, ears.WAKE_LIBRARY_SHA256], [ears.WAKE_MODEL, ears.WAKE_MODEL_SHA256], ears.SPEECH_MODEL_SHA256])`);
    expect([library, model]).toEqual(pinnedWakeWord()?.map((pin) => [pin.path, pin.sha256]) ?? []);
    const runbook = readFileSync(join(SIDECAR_DIR, "RUNBOOK.md"), "utf8");
    expect(runbook).toContain(`\nSILERO_SHA256=${silero}\n`);
  });

  it("Ring gives the last 2.0 s in order: not full, exactly full, one sample more, several times round, and one write longer than itself", () => {
    const seen = ears(`
def held(writes):
    ring, all_of_it = ears.Ring(), sound(sum(writes)).tobytes()
    at = 0
    for count in writes:
        ring.write(all_of_it[at : at + 2 * count])
        at += 2 * count
    target = bytearray(b"x" * 64010)
    length = ring.copy_into(target)
    return [length, target[:length] == all_of_it[-length:], bytes(target[length:]) == b"x" * (64010 - length)]
show([held(w) for w in ([1000], [32000], [31999, 1], [32000, 1], [7001] * 19, [70001], [500, 40000, 3])])`);
    const full = [64000, true, true];
    expect(seen).toEqual([[2000, true, true], full, full, full, full, full, full]);
  });

  it("Ring's wipe leaves only zeros in the same memory, and an empty ring; wipe() does so for a bytearray", () => {
    const seen = ears(`
ring = ears.Ring()
ring.write(sound(40000).tobytes())
before = memory(ring)
ring.wipe()
mine = bytearray(b"speech")
view = memoryview(mine)
ears.wipe(mine)
show([[len(v) for v in before], any(any(v) for v in before), ring.copy_into(bytearray(64000)), list(view)])`);
    expect(seen).toEqual([[64000], false, 0, [0, 0, 0, 0, 0, 0]]);
  });

  it("with a full ring an utterance is the 2.0 s up to the hit and everything up to the end of speech; what follows in the same block opens the next one", () => {
    const seen = ears(`
whole = sound(80000, hits=[50000, 60400], ends=[60005, 70000])
listener = made()
got = feed(listener, whole, block=4800)
show([places(whole, got), [type(u).__name__ for u in got], listener.too_long])`);
    // The blocks are 1,600 samples at 16 kHz: the first end (60,160) and the second
    // hit (60,400) lie in the one from 59,200 to 60,800.
    expect(seen).toEqual([
      [
        [18080, 60160],
        [60160, 70080],
      ],
      ["bytearray", "bytearray"],
      0,
    ]);
  });

  it("a hit before 2.0 s of sound takes what there is; while it collects, another hit is sound like any other", () => {
    const seen = ears(`
whole = sound(40000, hits=[8000, 12000], ends=[20000])
show(places(whole, feed(made(), whole)))`);
    expect(seen).toEqual([[0, 20160]]);
  });

  it("the wake word hears only while it waits, the end of speech only while it collects, and both are reset after an utterance and after a drop", () => {
    const seen = ears(`
def counts(ends):
    listener = made()
    feed(listener, sound(290000, hits=[32010], ends=ends))
    wake, end = listener._wake, listener._end_of_speech
    return [wake.heard, end.heard, wake.resets, end.resets, listener._downsampler.resets, listener.too_long]
show([counts([40000]), counts([])])`);
    expect(seen).toEqual([
      [32160 + 290000 - 40160 - (290000 % 160), 8000, 1, 1, 0, 0],
      [32160 + 290000 - 272160 - (290000 % 160), 240000, 1, 1, 0, 1],
    ]);
  });

  it("less than 14 frames of speech since the reset end after 100 quiet frames, 14 and more after 20, in one piece or with pauses between", () => {
    const seen = ears(`${SCRIPTED}
show({
    "none": [ends(0, 99), ends(0, 100)],
    "13": [ends(13, 99), ends(13, 100)],
    "14": [ends(14, 19), ends(14, 20)],
    "15": [ends(15, 19), ends(15, 20)],
    "1 after a pause of 99": [ends(13, 99, 1, 19), ends(13, 99, 1, 20)],
    "13 in two pieces": [ends(6, 50, 7, 99), ends(6, 50, 7, 100)],
    "a pause of 19 in the request": [ends(14, 19, 1, 19), ends(14, 19, 1, 20)],
    "single steps of 600 ms and 1,020 ms": [Scripted().step(talk(0, 20).tobytes()), Scripted().step(talk(14, 20).tobytes())],
})`);
    expect(seen).toEqual({
      none: [null, 100],
      "13": [null, 113],
      "14": [null, 34],
      "15": [null, 35],
      "1 after a pause of 99": [null, 133],
      "13 in two pieces": [null, 163],
      "a pause of 19 in the request": [null, 54],
      "single steps of 600 ms and 1,020 ms": [false, true],
    });
  });

  it("the count of speech starts anew with each utterance, after a drop at 15 s and after stop(); 3.0 s without a request still give the utterance", () => {
    const seen = ears(`${SCRIPTED}
def after(*counts):
    """A hit in a frame of 10 ms, and what follows it."""
    return array.array("h", [HIT] + [1] * 159) + talk(*counts)
listener = ears.Ears(Third(), Hears(HIT), Scripted())
def run(*counts):
    """The length behind the hit of each utterance, in frames of 30 ms."""
    return [(len(u) // 2 - 160) / 480 for u in feed(listener, after(*counts), block=480)]
first = [run(14, 20), run(13, 100), run(0, 100)]
dropped = [run(500), listener.too_long, run(13, 100), listener.too_long, run(500), listener.too_long]
stopped = [run(14, 19), listener.stop(), run(13, 100)]
show([first, dropped, stopped])`);
    expect(seen).toEqual([
      [[34], [113], [100]],
      [[], 1, [113], 1, [], 2],
      [[], null, [113]],
    ]);
  });

  it("with a full ring an end of speech at exactly 15 s gives 544,000 bytes; one frame later the whole utterance is dropped and counted, and it waits again", () => {
    const seen = ears(`
def run(end):
    whole = sound(300000, hits=[32010, 280000], ends=[end, 290000])
    listener = made()
    got = feed(listener, whole)
    return [places(whole, got), len(got[0]), listener.too_long]
show([run(272159), run(272160)])`);
    expect(seen).toEqual([
      [
        [
          [160, 272160],
          [272160, 290080],
        ],
        544000,
        0,
      ],
      [[[272160, 290080]], 2 * (290080 - 272160), 1],
    ]);
  });

  it("stop() while it waits, inside a frame, and while it collects: nothing from before it comes back, and every part is reset once", () => {
    const seen = ears(`
def run(stop_at, hits):
    whole = sound(60000, hits=hits, ends=[45000, 55000])
    listener = made()
    early = feed(listener, whole[:stop_at], block=47)
    before = memory(listener)
    held = any(any(v) for v in before)
    listener.stop()
    left = any(any(v) for v in before)
    parts = (listener._downsampler, listener._wake, listener._end_of_speech)
    resets = [p.resets for p in parts]
    return [len(early), held, left, resets, places(whole, feed(listener, whole[stop_at:])), listener.too_long]
show([run(16000, [30000]), run(16050, [30000]), run(40010, [30000, 50000])])`);
    expect(seen).toEqual([
      [0, true, false, [1, 1, 1], [[16000, 45120]], 0],
      [0, true, false, [1, 1, 1], [[16050, 45010]], 0],
      [0, true, false, [1, 1, 1], [[40010, 55050]], 0],
    ]);
  });

  it("the blocks may hold 1, 7, 480, 960 or 4,800 samples: the utterances are the same", () => {
    const seen = ears(`
whole = sound(48000, hits=[20000, 38000], ends=[30000, 44000])
show([places(whole, feed(made(), whole, block)) for block in (1, 7, 480, 960, 4800)])`);
    const same = [
      [0, 30080],
      [30080, 44160],
    ];
    expect(seen).toEqual([same, same, same, same, same]);
  });

  it("after an utterance and after a drop the listener's own bytearrays hold only zeros, and the caller's copy is its own", () => {
    const seen = ears(`
def run(length, ends):
    listener = made()
    before = memory(listener)
    got = feed(listener, sound(length, hits=[32010], ends=ends), block=480)
    return [[len(v) for v in before], any(any(v) for v in before), len(got), [any(u) for u in got]]
show([run(40160, [40000]), run(272160, [])])`);
    const sizes = [320, 64000, 544000];
    expect(seen).toEqual([
      [sizes, false, 1, [true]],
      [sizes, false, 0, []],
    ]);
  });

  it("when a reset fails after an utterance or a drop, the listener's buffers hold only zeros before another part is reset, and feed() refuses each block with the first failure's code, or with VOICE_MODEL_UNAVAILABLE for an error without one, and hears nothing until a stop() in which every reset worked; the resets of both detectors are tried, and in stop() those of all three parts; a drop is counted once, and an end at exactly 15 s is not counted", () => {
    const seen = ears(`${FAILING}
def after(*broken, **more):
    return run([(part, "reset", error) for part, error in broken], **more)
own, other = ears.EarsError("OWN"), ears.EarsError("OTHER")
plain = RuntimeError("a text with /a/path")
show([after(("wake", own)), after(("end", own)), after(("wake", other), ("end", own)), after(("wake", plain)),
      after(("wake", own), length=260160, ends=[]), after(("end", own), length=260160, ends=[]),
      after(("wake", own), length=260160, ends=[260100])])`);
    // `second`: the buffers still hold sound when the wake word's part is reset, after the other.
    const refusals = (code: string, second: boolean, dropped = 0) => [
      [...Array(6).fill([code, code]), null],
      ...[true, [true, second], false, [true, true]],
      ...[[1, 2, 2], [[0, 16160]], dropped],
    ];
    expect(seen).toEqual([
      refusals("OWN", true),
      refusals("OWN", false),
      refusals("OWN", false),
      refusals(UNAVAILABLE, true),
      refusals("OWN", true, 1),
      refusals("OWN", false, 1),
      refusals("OWN", true),
    ]);
  });

  it("when a step() fails, the same holds until the next stop(); the utterance counts as dropped only when the speech check fails in its last frame at 15 s", () => {
    const seen = ears(`${FAILING}
own, plain = ears.EarsError("OWN"), RuntimeError("a text with /a/path")
show([
    run([("end", "step", plain)], length=270000, ends=[], fail=260159),
    run([("end", "step", plain)], length=270000, ends=[], fail=259999),
    run([("end", "step", own)], fail=25000),
    run([("wake", "step", plain)], fail=15000),
    run([("down", "step", plain)], fail=25000),
])`);
    const refusals = (code: string, dropped: number) => [
      [...Array(3).fill([code, code]), ...Array(4).fill(null)],
      ...[true, [], false, [true, false]],
      ...[[1, 1, 1], [[0, 16160]], dropped],
    ];
    const plain = refusals(UNAVAILABLE, 0);
    expect(seen).toEqual([refusals(UNAVAILABLE, 1), plain, refusals("OWN", 0), plain, plain]);
  });

  it.each(["_downsampler", "_end_of_speech", "_wake"])(
    "a stop() in which the reset of %s fails overwrites the buffers before it tries every part, and feed() refuses each block until a stop() that works",
    (part) => {
      const seen = ears(`${FAILING}
listener = made()
parts = [listener._downsampler, listener._end_of_speech, listener._wake]
filled = watched(parts, lambda: holds(before))
breaks(listener.${part}, "reset", ears.EarsError("OWN"))
feed(listener, sound(25000, hits=[20000]))
before, resets = memory(listener), [part.resets for part in parts]
def block():
    return refused(lambda: listener.feed(bytes(960)))
seen = [holds(before), refused(listener.stop), filled[:], block(), block()]
seen.append([part.resets - first for part, first in zip(parts, resets)])
vars(listener.${part}).pop("reset")
show(seen + [refused(listener.stop), block()])`);
      const own = ["OWN", "OWN"];
      const empty = [false, false, false];
      expect(seen).toEqual([true, own, empty, own, own, [1, 1, 1], null, null]);
    },
  );

  it("a block of 500 ms is taken, in bytes or as a view of 16-bit samples, with the same utterance; a longer one, half a sample and a view with gaps are refused before anything hears them", () => {
    const seen = ears(`
def samples(data):
    return memoryview(data).cast("h")
def run(block):
    whole = sound(40000, hits=[20000], ends=[30000])
    data = array.array("h", (s for s in whole for _ in range(3))).tobytes()
    listener = made()
    got = [listener.feed(block(data[at : at + 48000])) for at in range(0, len(data), 48000)]
    return places(whole, [u for u in got if u is not None])
def refusal(block):
    listener = made()
    try:
        listener.feed(block)
    except (TypeError, ValueError) as err:
        return [type(err).__name__, listener._downsampler.seen, listener._wake.heard]
show([run(bytes), run(samples), refusal(bytes(48002)), refusal(samples(bytes(48002))), refusal(bytes(961)), refusal(memoryview(bytes(960))[::2])])`);
    const utterance = [[0, 30080]];
    const value = ["ValueError", 0, 0];
    expect(seen).toEqual([utterance, utterance, value, value, value, ["TypeError", 0, 0]]);
  });
});

// A lib folder with stand-ins for the two packages. Their library object reads
// tensors that are plain tuples, and a feature frame is its own score.
const STAND_IN_PACKAGE = `
import os, sys, types
seen = []
class MicroWakeWordFeatures:
    def process_streaming(self, sound):
        return [value / 100 for value in sound]
    def reset(self):
        seen.append("features reset")
class Library:
    def TfLiteTensorType(self, tensor):
        return tensor[0]
    def TfLiteTensorNumDims(self, tensor):
        return len(tensor[1])
    def TfLiteTensorDim(self, tensor, at):
        return tensor[1][at]
    def TfLiteTensorQuantizationParams(self, tensor):
        return types.SimpleNamespace(scale=tensor[2], zero_point=tensor[3])
class MicroWakeWord:
    def __init__(self, id, **arguments):
        seen.append(["library", "micro_features_cpp" in sys.modules])
        if FAILS:
            raise FAILS[0]("a text with /a/path")
        seen.append(arguments)
        self.lib = Library()
        self.model_path = os.path.realpath(arguments["tflite_model"]).encode()
        self.probability_cutoff = arguments["probability_cutoff"]
        self.input_tensor = (9, (1, 3, 40), 0.10196078568696976, -128)
        self.output_tensor = (3, (1, 1), 0.00390625, 0)
    def process_streaming_prob(self, frame):
        return frame
    def reset(self):
        seen.append("model reset")
FAILS = []
`;

describe("bob#356 V2b 3b — WakeWord with stand-in packages", () => {
  function standIns() {
    const lib = folder();
    for (const d of ["pymicro_features", "pymicro_wakeword/lib", "pymicro_wakeword/models"]) {
      mkdirSync(join(lib, d), { recursive: true });
    }
    writeFileSync(join(lib, "micro_features_cpp.py"), "");
    writeFileSync(join(lib, "pymicro_features/__init__.py"), "import micro_features_cpp\n");
    writeFileSync(join(lib, "pymicro_wakeword/__init__.py"), STAND_IN_PACKAGE);
    writeFileSync(join(lib, "pymicro_wakeword/lib/libtensorflowlite_c.dylib"), "library");
    writeFileSync(join(lib, "pymicro_wakeword/models/hey_jarvis.tflite"), "model");
    return lib;
  }
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const PINS = `
ears.WAKE_LIBRARY_SHA256 = "${sha("library")}"
ears.WAKE_MODEL_SHA256 = "${sha("model")}"
`;

  it("loads the features extension before the library, and gives the package the two checked files, threshold 0.50 and window 5", () => {
    const lib = standIns();
    const seen = python(
      `${PINS}
wake = ears.WakeWord(args[0])
import pymicro_wakeword
show([pymicro_wakeword.seen, wake.model_sha256])`,
      [lib],
      lib,
    );
    expect(seen).toEqual([
      [
        ["library", true],
        {
          wake_word: "Hey Jarvis",
          tflite_model: join(lib, "pymicro_wakeword/models/hey_jarvis.tflite"),
          probability_cutoff: 0.5,
          sliding_window_size: 5,
          trained_languages: ["en"],
          libtensorflowlite_c_path: join(lib, "pymicro_wakeword/lib/libtensorflowlite_c.dylib"),
        },
      ],
      sha("model"),
    ]);
  });

  it("a score of 0.50 is no hit, one above it is, wherever it lies in the sound", () => {
    const lib = standIns();
    const seen = python(
      `${PINS}
wake = ears.WakeWord(args[0])
show([wake.step(bytearray(b)) for b in ([], [49, 50], [51], [3, 51, 3])])`,
      [lib],
      lib,
    );
    expect(seen).toEqual([false, false, true, true]);
  });

  it("reset() resets the features and the model, and refuses a model file that changed since", () => {
    const lib = standIns();
    const seen = python(
      `${PINS}
wake = ears.WakeWord(args[0])
import pymicro_wakeword
del pymicro_wakeword.seen[:]
wake.reset()
good = list(pymicro_wakeword.seen)
open(args[0] + "/pymicro_wakeword/models/hey_jarvis.tflite", "w").write("another")
show([good, refused(wake.reset), pymicro_wakeword.seen[2:]])`,
      [lib],
      lib,
    );
    expect(seen).toEqual([
      ["features reset", "model reset"],
      [UNAVAILABLE, UNAVAILABLE],
      ["features reset"],
    ]);
  });

  it.each([
    ["pymicro_features", "pymicro_features/__init__.py"],
    ["micro_features_cpp", "micro_features_cpp.py"],
    ["pymicro_wakeword", "pymicro_wakeword/__init__.py"],
    ["pymicro_wakeword.part", "pymicro_wakeword/part.py"],
  ])(
    "%s from another folder is refused, with everything else from the lib folder",
    (name, file) => {
      const lib = standIns();
      const other = standIns();
      for (const d of [lib, other]) writeFileSync(join(d, "pymicro_wakeword/part.py"), "");
      const from = (d: string) =>
        python(
          `${PINS}
found = importlib.util.spec_from_file_location(args[1], args[2])
sys.modules[args[1]] = importlib.util.module_from_spec(found)
found.loader.exec_module(sys.modules[args[1]])
show(refused(lambda: ears.WakeWord(args[0])))`,
          [lib, name, join(d, file)],
          lib,
        );
      expect(from(lib)).toBeNull();
      expect(from(other)).toEqual([UNAVAILABLE, UNAVAILABLE]);
    },
  );

  it("a package that comes from another folder, is missing, or fails to load is refused with a fixed code alone", () => {
    const lib = standIns();
    const files = folder(); // the two checked files, and no package
    cpSync(join(lib, "pymicro_wakeword/lib"), join(files, "pymicro_wakeword/lib"), {
      recursive: true,
    });
    cpSync(join(lib, "pymicro_wakeword/models"), join(files, "pymicro_wakeword/models"), {
      recursive: true,
    });
    const refusal = (from: string) =>
      python(`${PINS}show(refused(lambda: ears.WakeWord(args[0])))`, [files], from);
    expect(refusal(lib)).toEqual([UNAVAILABLE, UNAVAILABLE]);
    expect(refusal("")).toEqual([UNAVAILABLE, UNAVAILABLE]);
    const failing = (error: string) =>
      python(
        `${PINS}
import pymicro_wakeword
pymicro_wakeword.FAILS.append(${error})
show(refused(lambda: ears.WakeWord(args[0])))`,
        [lib],
        lib,
      );
    expect(failing("OSError")).toEqual([UNAVAILABLE, UNAVAILABLE]);
    expect(failing("RuntimeError")).toEqual([MISMATCH, MISMATCH]);
    expect(failing("ValueError")).toEqual([MISMATCH, MISMATCH]);
    writeFileSync(join(lib, "pymicro_wakeword/__init__.py"), "a text with /a/path\n");
    expect(python(`${PINS}show(refused(lambda: ears.WakeWord(args[0])))`, [lib], lib)).toEqual([
      UNAVAILABLE,
      UNAVAILABLE,
    ]);
  });
});

describe("bob#356 V2b 3b — EndOfSpeech with stand-in packages", () => {
  const PIN = `
import hashlib
ears.SPEECH_MODEL_SHA256 = hashlib.sha256(b"model").hexdigest()
`;
  /** The model file, and a lib folder whose onnxruntime makes its session with this line. */
  function standIns(session: string) {
    const lib = folder();
    const model = join(folder(), "silero_vad.onnx");
    writeFileSync(model, "model");
    writeFileSync(
      join(lib, "numpy.py"),
      "int64 = float32 = None\ndef array(value, kind): return value\ndef zeros(shape, kind): return 0\n",
    );
    writeFileSync(
      join(lib, "onnxruntime.py"),
      `class Fail(Exception): pass
class SessionOptions: pass
def InferenceSession(model, options, providers):
    ${session}
`,
    );
    return { lib, model };
  }
  const refusal = (model: string, lib: string) =>
    python(`${PIN}show(refused(lambda: ears.EndOfSpeech(args[0])))`, [model], lib);

  it("a package that is missing or fails to load the model is refused with a fixed code alone", () => {
    const works = standIns("return None");
    expect(refusal(works.model, works.lib)).toBeNull();
    expect(refusal(works.model, "")).toEqual([UNAVAILABLE, UNAVAILABLE]);
    const fails = standIns('raise Fail("Load model from /a/path/silero_vad.onnx failed")');
    expect(refusal(fails.model, fails.lib)).toEqual([UNAVAILABLE, UNAVAILABLE]);
  });
});

// Notes what Python itself does from here on, and loads ears.py once more. ctypes
// is imported before, because its import opens the running program as a library.
const WATCH = `
import _thread, ctypes, os, threading
threads, writes, loaded = [], [], []
def noted(start):
    def starts(*details, **more):
        threads.append(str(details))
        return start(*details, **more)
    return starts
threading.Thread.start = noted(threading.Thread.start)
_thread.start_new_thread = noted(_thread.start_new_thread)
def watch(event, details):
    if event == "open" and (details[2] or 0) & (os.O_WRONLY | os.O_RDWR | os.O_CREAT):
        writes.append(str(details[0]))
    elif event == "ctypes.dlopen":
        loaded.append(details[0])
sys.addaudithook(watch)
spec.loader.exec_module(ears)
`;

describe.skipIf(!LANE)("bob#356 V2b 3b — ears.py with the real packages (macOS job lane)", () => {
  const lane = LANE ?? ""; // the describe body runs even when skipped
  const lib = join(lane, "lib");
  const silero = join(lane, "models/silero_vad.onnx");

  const REAL = `
import wave
import numpy as np

def recording(name):
    with wave.open(args[0] + "/" + name + ".wav") as fh:
        assert (fh.getframerate(), fh.getsampwidth(), fh.getnchannels()) == (48000, 2, 1)
        return fh.readframes(fh.getnframes())

def quiet(seconds, seed=1):
    """Quiet noise at 48 kHz, -60 dBFS, as a room gives it; never digital silence."""
    noise = np.random.default_rng(seed).normal(0, 33, int(48000 * seconds))
    return np.rint(noise).astype("<i2").tobytes()

def blocks(data, samples=960):
    return [data[at : at + 2 * samples] for at in range(0, len(data), 2 * samples)]

def speech_frames(sound_16k):
    """Silero's model by itself: for each 30 ms, is it speech?"""
    import onnxruntime
    session = onnxruntime.InferenceSession(args[1], providers=["CPUExecutionProvider"])
    h = c = np.zeros((2, 1, 64), np.float32)
    found = []
    for at in range(0, len(sound_16k) - 959, 960):
        x = np.frombuffer(sound_16k[at : at + 960], "<i2").astype(np.float32)[None] / 32767
        score, h, c = session.run(None, {"input": x, "sr": np.array(16000), "h": h, "c": c})
        found.append(bool(score[0][0] >= 0.5))
    return found
`;
  const real = (code: string, args: string[] = [], errors?: RegExp) =>
    python(REAL + code, [FIXTURES, silero, lib, ...args], lib, errors);

  it("Downsampler passes 1 and 6 kHz, loses little at 7 kHz, and holds back what 16-kHz sound cannot carry", () => {
    const gains = real(`
def gain(hz):
    tone = 30000 * np.sin(2 * np.pi * hz * np.arange(48000) / 48000)
    out = np.frombuffer(ears.Downsampler().step(np.rint(tone).astype("<i2").tobytes()), "<i2")
    # The size of the tone that comes out, at the frequency it is folded to.
    folded = np.exp(-2j * np.pi * hz * np.arange(len(out)) / 16000)[200:-200]
    return 20 * np.log10(max(2 * abs((out[200:-200] * folded).mean()) / 30000, 1e-9))
show({hz: gain(hz) for hz in (1000, 6000, 7000, 9000, 12000, 20000)})`);
    for (const hz of [1000, 6000]) expect(Math.abs(gains[hz]), `${hz} Hz`).toBeLessThan(0.1);
    expect(gains[7000]).toBeLessThan(0);
    expect(gains[7000]).toBeGreaterThan(-2);
    for (const hz of [9000, 12000, 20000]) expect(gains[hz], `${hz} Hz`).toBeLessThan(-70);
  });

  it("Downsampler gives what the filter's formula gives for the whole sound, full scale included, however it is cut; reset() overwrites the samples it holds", () => {
    const seen = real(`
chance = np.random.default_rng(356)
sound = chance.integers(-32768, 32768, 48000)
sound[10000:12000] = np.where(np.arange(2000) // 24 % 2, 32767, -32768)  # overshoots
data = sound.astype("<i2").tobytes()
k = np.arange(-48, 49)
fir = np.sinc(k / 3 * 0.92) * np.hamming(97)
whole = np.convolve(sound, fir / fir.sum())[2:48000:3]
expected = np.clip(np.rint(whole), -32768, 32767).astype("<i2").tobytes()
down = ears.Downsampler()
cut = [0, 1, 1, 2, 2, *np.sort(2 + chance.integers(0, 47999, 200)).tolist(), 48000]
pieces = b"".join(down.step(data[2 * a : 2 * b]) for a, b in zip(cut, cut[1:]))
held = memoryview(down._history)
before = np.any(held)
down.reset()
after = np.any(held)
show([bool(abs(whole).max() > 32767), pieces == expected, len(pieces), bool(before), bool(after), down.step(data[:3001 * 2]) == expected[:2000]])`);
    expect(seen).toEqual([true, true, 32000, true, false, true]);
  });

  // The recorded scores were made without ears.py (make-reference.py). Between
  // two machines one step of the model's output, 1/256, is allowed.
  const STEP = 1 / 256;
  const SCORES = `
def compare(change=lambda wake: None, reset=True):
    """Both recordings in blocks of 20 ms through one WakeWord: for each the number
    of frames and the largest difference to the recorded scores."""
    down, wake = ears.Downsampler(), ears.WakeWord(args[2])
    with open(args[0] + "/scores.json") as fh:
        recorded = json.load(fh)["recordings"]
    seen = {}
    for name in ("hey-jarvis", "hey-travis"):
        change(wake)
        scores = [s for b in blocks(recording(name)) for s in wake.scores(down.step(b))]
        expected = recorded[name]["scores"]
        worst = max(abs(a - b) for a, b in zip(scores, expected))
        seen[name] = {"frames": [len(scores), len(expected)], "worst": worst, "highest": max(scores)}
        down.reset()
        if reset:
            wake.reset()
    return seen
`;

  it("the recordings are the ones that scores.json was made from, with the pinned packages", () => {
    const { packages, recordings } = JSON.parse(
      readFileSync(join(FIXTURES, "scores.json"), "utf8"),
    );
    const pins = readFileSync(join(SIDECAR_DIR, "piper-requirements.txt"), "utf8");
    for (const name of ["pymicro-wakeword", "pymicro-features", "numpy"]) {
      expect(pins).toContain(`\n${name}==${packages[name]} `);
    }
    for (const name of ["hey-jarvis", "hey-travis"]) {
      const bytes = readFileSync(join(FIXTURES, `${name}.wav`));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(recordings[name].sha256);
      expect(bytes.length).toBeLessThan(3 * 96000);
    }
  });

  it("Downsampler and WakeWord give the scores that the package by itself gave for the two recordings, each to within 1/256", () => {
    const seen = real(`${SCORES}show(compare())`);
    for (const name of ["hey-jarvis", "hey-travis"]) {
      const { frames, worst } = seen[name];
      expect(frames[0], name).toBe(frames[1]);
      expect(worst, name).toBeLessThanOrEqual(STEP);
    }
    console.log(
      `scores: largest difference ${Math.max(seen["hey-jarvis"].worst, seen["hey-travis"].worst)}; ` +
        `highest ${seen["hey-jarvis"].highest} and ${seen["hey-travis"].highest}`,
    );
    expect(seen["hey-jarvis"].highest).toBeGreaterThan(0.5);
    expect(seen["hey-travis"].highest).toBeLessThan(0.5);
  });

  it("the comparison fails for an input scale 10% off, no reset between the recordings, and features every 20 ms, and the library refuses a stride of 1", () => {
    const seen = real(`${SCORES}
def scale(wake):
    wake._model.input_scale *= 1.1
def stride(wake):
    wake._model.stride = 1
def slower(wake):
    every = wake._features.process_streaming
    wake._features.process_streaming = lambda sound: list(every(sound))[::2]
show({"scale": compare(scale), "stride": refused(lambda: compare(stride)), "no reset": compare(reset=False), "20 ms": compare(slower)})`);
    expect(seen.stride).toEqual([UNAVAILABLE, UNAVAILABLE]);
    for (const change of ["scale", "no reset", "20 ms"]) {
      const worst = Math.max(...["hey-jarvis", "hey-travis"].map((n) => seen[change][n].worst));
      expect(worst, change).toBeGreaterThan(5 * STEP);
    }
  });

  it("step() is true for the first recording and never for the second; reset() in the middle of the phrase leaves nothing of it", () => {
    const seen = real(`
wake = ears.WakeWord(args[2])
def heard(name):
    sound = blocks(ears.Downsampler().step(recording(name)), 160)
    return [at for at, b in enumerate(sound) if wake.step(b)]
jarvis, _ = heard("hey-jarvis"), wake.reset()
travis, _ = heard("hey-travis"), wake.reset()
data = ears.Downsampler().step(recording("hey-jarvis"))
once = wake.scores(data)
wake.reset()
wake.scores(data[: 32 * 950])
wake.reset()
again = wake.scores(data) == once
wake.reset()
counts = [len(wake.scores(b)) for b in blocks(data, 160)[:6]]
show([jarvis[0], travis, again, counts])`);
    const { recordings } = JSON.parse(readFileSync(join(FIXTURES, "scores.json"), "utf8"));
    const first = recordings["hey-jarvis"].scores.findIndex((score: number) => score > 0.5);
    // The first score comes with the third 10 ms.
    expect(seen).toEqual([first + 2, [], true, [0, 0, 1, 1, 1, 1]]);
  });

  /** A lib folder of its own with the wake word's packages; numpy comes from the lane. */
  function ownLib(): string {
    const own = folder();
    for (const name of readdirSync(lib)) {
      if (/^(pymicro_(wakeword|features)|micro_features_cpp\..*)$/.test(name)) {
        cpSync(join(lib, name), join(own, name), { recursive: true });
      }
    }
    return own;
  }
  const LIBRARY = "pymicro_wakeword/lib/libtensorflowlite_c.dylib";
  const MODEL = "pymicro_wakeword/models/hey_jarvis.tflite";
  const moveOut = (path: string) => {
    const outside = join(folder(), "moved");
    renameSync(path, outside);
    symlinkSync(outside, path);
  };
  const TRY = `
import ctypes
loaded, load = [], ctypes.CDLL
def recorded(name, *more, **options):
    loaded.append(name)
    return load(name, *more, **options)
ctypes.CDLL = recorded
sys.path.insert(0, args[3])
show([refused(lambda: ears.WakeWord(args[3])), loaded])`;

  it("WakeWord takes the packages from the folder it is given, and loads that folder's library once", () => {
    const own = ownLib();
    expect(real(TRY, [own])).toEqual([null, [join(own, LIBRARY)]]);
  }, 30_000);

  it.each([
    ["one more byte in the model", MODEL, (p: string) => appendFileSync(p, "x")],
    ["one more byte in the library", LIBRARY, (p: string) => appendFileSync(p, "x")],
    ["a model that is a link out of the folder", MODEL, moveOut],
    ["a library that is a link out of the folder", LIBRARY, moveOut],
    ["a missing model", MODEL, (p: string) => rmSync(p)],
    ["a missing library", LIBRARY, (p: string) => rmSync(p)],
  ])(
    "WakeWord refuses %s, and never loads the library",
    (_, file, change) => {
      const own = ownLib();
      change(join(own, file));
      expect(real(TRY, [own])).toEqual([[UNAVAILABLE, UNAVAILABLE], []]);
    },
    30_000,
  );

  it("WakeWord refuses a library that does not load, and the half-made object of the package prints nothing when it goes", () => {
    const seen = real(`
import ctypes, gc
def fails(*names, **options):
    raise OSError("a text with /a/path")
ctypes.CDLL = fails
got = refused(lambda: ears.WakeWord(args[2]))
gc.collect()
show(got)`);
    expect(seen).toEqual([UNAVAILABLE, UNAVAILABLE]);
  });

  // Each of these makes the real library itself report the failure.
  it.each([
    ["the sound's copy to the model", "model.lib = Short('TfLiteTensorCopyFromBuffer')", undefined],
    ["the score's copy from it", "model.lib = Short('TfLiteTensorCopyToBuffer')", undefined],
    [
      "the run of a model without memory",
      "model.interpreter = model.lib.TfLiteInterpreterCreate(model.model, None)",
      /^ERROR: Invoke called on model that is not ready\.\n$/,
    ],
  ])(
    "when the TensorFlow Lite library refuses %s, a phrase gives no utterance, the buffers hold only zeros and feed() refuses; after stop() the next phrase is heard",
    (_, breaks, errors) => {
      const seen = real(
        `
listener = ears.Ears(ears.Downsampler(), ears.WakeWord(args[2]), ears.EndOfSpeech(args[1]))
model, own = listener._wake._model, [listener._frames._frame, listener._ring._buffer, listener._utterance]
class Short:
    """The library, with one copy that gives it a byte too few."""
    def __init__(self, name, lib=model.lib):
        self._name, self._lib = name, lib
    def __getattr__(self, name):
        call = getattr(self._lib, name)
        return call if name != self._name else lambda tensor, data, size: call(tensor, data, size - 1)
heard = []
def talk(after):
    for at, block in enumerate(blocks(recording("hey-jarvis") + quiet(1))):
        if at == after:
            held.append(any(listener._ring._buffer))
            exec(args[3])
        heard.append(listener.feed(block))
held, lib = [], model.lib
errors = [refused(lambda: talk(20)), refused(lambda: listener.feed(bytes(960)))]
zeros = [any(b) for b in own]
model.lib = lib
first = [u for u in heard if u]
del heard[:]
errors.append(refused(listener.stop))
talk(-1)
show([held, errors, zeros, len(first), len([u for u in heard if u])])`,
        [breaks],
        errors,
      );
      const error = [UNAVAILABLE, UNAVAILABLE];
      expect(seen).toEqual([[true], [error, error, null], [false, false, false], 0, 1]);
    },
    30_000,
  );

  it("a model that the TensorFlow Lite library cannot read is refused", () => {
    const own = ownLib();
    const seen = real(
      `
import hashlib
sys.path.insert(0, args[3])
first = refused(lambda: ears.WakeWord(args[3]))
with open(args[4], "wb") as file:
    file.write(b"no model")
ears.WAKE_MODEL_SHA256 = hashlib.sha256(b"no model").hexdigest()
show([first, refused(lambda: ears.WakeWord(args[3]))])`,
      [own, join(own, MODEL)],
      /^ERROR: The model is not a valid Flatbuffer buffer\n$/,
    );
    expect(seen).toEqual([null, [UNAVAILABLE, UNAVAILABLE]]);
  }, 30_000);

  it("an interpreter without a model and tensors that get no memory are refused", () => {
    const seen = real(
      `
import ctypes
wake = ears.WakeWord(args[2])
lib, interpreter = wake._model.lib, wake._model.interpreter
wrong = (ctypes.c_int * 3)(1, 3, 41)
assert lib.TfLiteInterpreterResizeInputTensor(interpreter, 0, wrong, 3) == 0
show([
    refused(lambda: lib.TfLiteInterpreterCreate(None, None)),
    refused(lambda: lib.TfLiteInterpreterAllocateTensors(interpreter)),
])`,
      [],
      /^ERROR: .*reshape\.cc.*\nERROR: Node number \d+ \(RESHAPE\) failed to prepare\.\n/,
    );
    expect(seen).toEqual(Array(2).fill([UNAVAILABLE, UNAVAILABLE]));
  }, 30_000);

  it("reset() checks the file that the package loads, not the one that the model's name leads to since: it refuses a link out of the folder and another content", () => {
    const own = ownLib();
    const model = join(own, MODEL);
    const first = join(dirname(model), "first.tflite");
    const second = join(dirname(model), "second.tflite");
    renameSync(model, first);
    cpSync(first, second);
    symlinkSync(first, model);
    const seen = real(
      `
import os
sys.path.insert(0, args[3])
wake = ears.WakeWord(args[3])
name, first, second, outside = args[4:]
seen = [refused(wake.reset)]
os.remove(name)
os.symlink(second, name)
seen.append(refused(wake.reset))
os.rename(first, outside)
os.symlink(outside, first)
seen.append(refused(wake.reset))
os.remove(first)
with open(outside, "rb") as good, open(first, "wb") as changed:
    changed.write(good.read() + b"x")
show(seen + [refused(wake.reset)])`,
      [own, model, first, second, join(folder(), "outside.tflite")],
    );
    const error = [UNAVAILABLE, UNAVAILABLE];
    expect(seen).toEqual([null, null, error, error]);
  }, 30_000);

  it("WakeWord refuses a model whose tensors differ from the recorded ones in any value", () => {
    const seen = real(`
def other(name, at, value):
    good = getattr(ears, name)
    setattr(ears, name, good[:at] + (value,) + good[at + 1 :])
    got = refused(lambda: ears.WakeWord(args[2]))
    setattr(ears, name, good)
    return got
show([
    other("WAKE_INPUT", 0, 3),
    other("WAKE_INPUT", 1, (1, 2, 40)),
    other("WAKE_INPUT", 1, (1, 3, 40, 1)),
    other("WAKE_INPUT", 2, 0.1),
    other("WAKE_INPUT", 3, 0),
    other("WAKE_OUTPUT", 0, 9),
    other("WAKE_OUTPUT", 1, (1, 2)),
    other("WAKE_OUTPUT", 2, 1 / 255),
    other("WAKE_OUTPUT", 3, -128),
    refused(lambda: ears.WakeWord(args[2])),
])`);
    expect(seen).toEqual([...Array(9).fill([MISMATCH, MISMATCH]), null]);
  });

  it("EndOfSpeech ends 600 ms after the last speech, a pause of 0.4 s inside does not end it, and reset() forgets and overwrites", () => {
    const seen = real(`
end = ears.EndOfSpeech(args[1])
def run(sound_48k):
    """The frames of speech by the model itself, and the frame at which it ends."""
    sound = ears.Downsampler().step(sound_48k)
    speech = speech_frames(sound)
    spoken = [at for at, yes in enumerate(speech) if yes]
    pause = max(b - a - 1 for a, b in zip(spoken, spoken[1:]))
    ends = [at for at, b in enumerate(blocks(sound, 480)) if end.step(b)]
    end.reset()
    return [spoken[-1], pause, ends[0]]
phrase = recording("hey-jarvis")
plain = run(phrase + quiet(1))
paused = run(phrase[:96000] + quiet(0.13) + phrase[96000:] + quiet(1))
# The same frames, cut at other places, end in the same frame of 30 ms.
sound = ears.Downsampler().step(phrase + quiet(1))
uneven = next(at for at, b in enumerate(blocks(sound, 7)) if end.step(b))
end.reset()
# An end in the middle of a step counts; after reset() it scores as a new one does.
middle = [end.step(sound + sound[:32000]), end.reset(), end.step(sound[:32000])][::2]
end.reset()
new = ears.EndOfSpeech(args[1])
same = [end._score(b) for b in blocks(sound[:9600], 480)] == [new._score(b) for b in blocks(sound[:9600], 480)]
end.reset()
end.step(quiet(0.01))
before = memory(end)
held = any(before[0])
end.reset()
options = end._session.get_session_options()
show([plain, paused, uneven * 7 // 480, middle, same, [len(v) for v in before], held, any(before[0]),
      end._session.get_providers(), options.intra_op_num_threads, options.inter_op_num_threads])`);
    const [plain, paused, uneven, ...rest] = seen;
    expect(plain[2] - plain[0]).toBe(20);
    expect(paused[2] - paused[0]).toBe(20);
    expect(paused[1]).toBeGreaterThanOrEqual(13);
    expect(paused[1]).toBeLessThan(20);
    expect(uneven).toBe(plain[2]);
    expect(rest).toEqual([[true, false], true, [960], true, false, ["CPUExecutionProvider"], 1, 1]);
  });

  it("EndOfSpeech refuses a model that is missing, and the real one when another sha256 is expected, before it makes a session; with the recorded sha256 it takes it", () => {
    const seen = real(`
import onnxruntime
sessions, make = [], onnxruntime.InferenceSession
def noted(*model, **options):
    sessions.append(len(model[0]))
    return make(*model, **options)
onnxruntime.InferenceSession = noted
def refusal(path, sha256):
    good, ears.SPEECH_MODEL_SHA256 = ears.SPEECH_MODEL_SHA256, sha256
    got = refused(lambda: ears.EndOfSpeech(path))
    ears.SPEECH_MODEL_SHA256 = good
    return [got, len(sessions)]
pin = ears.SPEECH_MODEL_SHA256
show([refusal(args[1] + ".missing", pin), refusal(args[1], "0" * 64), refusal(args[1], pin)])`);
    const error = [UNAVAILABLE, UNAVAILABLE];
    expect(seen).toEqual([
      [error, 0],
      [error, 0],
      [null, 1],
    ]);
  });

  it("the first recording in quiet noise gives one utterance from before the phrase to after the question, the second gives none; from ears.py's load on Python starts no thread, opens no file for writing, and loads the named packages and the one library", () => {
    const seen = python(
      `${WATCH}${REAL}
listener = ears.Ears(ears.Downsampler(), ears.WakeWord(args[2]), ears.EndOfSpeech(args[1]))
def run(name, before):
    sound_48k = quiet(before, 2) + recording(name) + quiet(1, 3)
    got = [u for u in map(listener.feed, blocks(sound_48k)) if u is not None]
    listener.stop()
    sound = ears.Downsampler().step(sound_48k)
    speech = [at for at, yes in enumerate(speech_frames(sound)) if yes]
    starts = [sound.index(bytes(u)) for u in got]
    return {"speech": [speech[0] * 0.03, speech[-1] * 0.03 + 0.03],
            "utterances": [[at / 32000, (at + len(u)) / 32000] for at, u in zip(starts, got)]}
got = [run("hey-jarvis", 1), run("hey-jarvis", 2.5), run("hey-travis", 1), listener.too_long]
origins = ((name, getattr(module, "__file__", None)) for name, module in sys.modules.items())
packages = {name.partition(".")[0] for name, file in origins if ears.inside(file, args[2])}
show(got + [threads, writes, loaded, sorted(packages)])`,
      [FIXTURES, silero, realpathSync(lib)],
      lib,
    );
    const [short, long, second, ...rest] = seen;
    for (const { speech, utterances } of [short, long]) {
      expect(utterances).toHaveLength(1);
      const [from, to] = utterances[0];
      expect(from).toBeLessThan(speech[0]);
      expect(to).toBeGreaterThan(speech[1] + 0.5);
      expect(to).toBeLessThan(speech[1] + 0.7);
    }
    expect(short.utterances[0][0]).toBe(0);
    expect(long.utterances[0][0]).toBeGreaterThan(0);
    expect(second.utterances).toEqual([]);
    expect(rest).toEqual([
      ...[0, [], []],
      [join(realpathSync(lib), LIBRARY)],
      ["micro_features_cpp", "numpy", "onnxruntime", "pymicro_features", "pymicro_wakeword"],
    ]);
  });

  it("when the model's file is refused behind a hit, nothing of the phrase opens an utterance after the next stop()", () => {
    const seen = real(`
listener = ears.Ears(ears.Downsampler(), ears.WakeWord(args[2]), ears.EndOfSpeech(args[1]))
def feed(sound):
    return [len(u) for u in map(listener.feed, blocks(sound)) if u is not None]
good, ears.WAKE_MODEL_SHA256 = ears.WAKE_MODEL_SHA256, "0" * 64
errors = [refused(lambda: feed(recording("hey-jarvis") + quiet(4))), refused(listener.stop)]
ears.WAKE_MODEL_SHA256 = good
errors += [refused(lambda: feed(quiet(4))), refused(listener.stop)]
show([errors, feed(quiet(4)), len(feed(recording("hey-jarvis") + quiet(4)))])`);
    const error = [UNAVAILABLE, UNAVAILABLE];
    expect(seen).toEqual([[error, error, error, null], [], 1]);
  });

  it("when onnxruntime refuses the last frame at 15 s, the utterance is counted once as dropped and the listener's buffers hold only zeros; after stop() the next utterance comes", () => {
    const seen = real(`
phrase = recording("hey-jarvis")
listener = ears.Ears(ears.Downsampler(), ears.WakeWord(args[2]), ears.EndOfSpeech(args[1]))
own = [listener._frames._frame, listener._ring._buffer, listener._utterance]
def talk():
    for block in blocks(phrase + phrase[96000:] * 15, 480):
        if listener._limit and listener._length + ears.FRAME_BYTES == listener._limit:
            held.append([any(b) for b in own])
            listener._end_of_speech._h = np.zeros((1, 1, 1), np.float32)
        listener.feed(block)
held = []
errors = [refused(talk), refused(lambda: listener.feed(bytes(960)))]
left = [any(b) for b in own]
dropped = [listener.too_long, refused(listener.stop), listener.too_long]
after = [u for u in map(listener.feed, blocks(phrase + quiet(1))) if u is not None]
show([held, errors, left, dropped, len(after)])`);
    const error = [UNAVAILABLE, UNAVAILABLE];
    expect(seen).toEqual([
      [[true, true, true]],
      [error, error],
      [false, false, false],
      [1, null, 1],
      1,
    ]);
  });

  it("a pause of 1.0 s or 2.5 s after the name does not end the utterance before the question, and the name alone gives one that ends about 3.0 s after it", () => {
    const seen = real(`
phrase = recording("hey-jarvis")
name, question = phrase[:96000], phrase[96000:]
listener = ears.Ears(ears.Downsampler(), ears.WakeWord(args[2]), ears.EndOfSpeech(args[1]))
def run(*parts):
    """All in seconds: the speech, its longest pause, and the utterances."""
    sound_48k = b"".join((quiet(1, 2),) + parts + (quiet(4, 3),))
    got = [u for u in map(listener.feed, blocks(sound_48k)) if u is not None]
    listener.stop()
    sound = ears.Downsampler().step(sound_48k)
    spoken = [at * 0.03 for at, yes in enumerate(speech_frames(sound)) if yes]
    pause = max(b - a - 0.03 for a, b in zip(spoken, spoken[1:]))
    starts = [sound.index(bytes(u)) / 32000 for u in got]
    return {"speech": [spoken[0], spoken[-1] + 0.03], "pause": pause,
            "utterances": [[at, at + len(u) / 32000] for at, u in zip(starts, got)]}
# The recording itself has 0.27 s between the name and the question.
show([run(phrase), run(name, quiet(0.73), question), run(name, quiet(2.23), question), run(name)])`);
    const pauses = [0.27, 1, 2.5];
    for (const [at, { speech, pause, utterances }] of seen.entries()) {
      expect(utterances).toHaveLength(1);
      const [from, to] = utterances[0];
      const silence = to - speech[1];
      console.log(
        `pause ${pause.toFixed(2)} s: ends ${silence.toFixed(2)} s after the last speech`,
      );
      expect(from).toBe(0);
      if (at < pauses.length) {
        expect(Math.abs(pause - pauses[at])).toBeLessThan(0.07);
        expect(Math.abs(silence - 0.6)).toBeLessThan(0.04);
      } else {
        expect(speech[1]).toBeLessThan(2);
        expect(silence).toBeGreaterThan(2.8);
        expect(silence).toBeLessThan(3.05);
      }
    }
    expect(seen).toHaveLength(4);
  });

  it("a minute of quiet noise goes through Ears in under 3 s while it waits", () => {
    const [seconds, utterances] = real(`
import time
listener = ears.Ears(ears.Downsampler(), ears.WakeWord(args[2]), ears.EndOfSpeech(args[1]))
minute = blocks(quiet(60))
start = time.monotonic()
got = [u for u in map(listener.feed, minute) if u is not None]
show([time.monotonic() - start, len(got)])`);
    console.log(`a minute of waiting: ${seconds.toFixed(2)} s`);
    expect(seconds).toBeLessThan(3);
    expect(utterances).toBe(0);
  });
});
