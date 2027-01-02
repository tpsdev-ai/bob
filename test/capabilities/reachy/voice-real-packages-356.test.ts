// bob#356 V2b 1a — the real-package lane. The macOS job installs the pinned
// wheel set (piper-requirements.txt, hashes required, RUNBOOK step 3's pip
// flags) and a real Piper voice into a Piper-directory layout and names it in
// $BOB_REACHY_PIPER_LANE: `piper` (the entry), `lib`, `voice.onnx` and
// `voice.onnx.json`. These tests run the REAL piper-entry.py on that voice, the
// REAL sounddevice with the PortAudio library its wheel bundles, and the REAL
// sidecar's startup; its speak runs on that sounddevice with the native stream
// calls replaced. Without the lane they skip; the macOS job fails a skip.
// A child first opens and closes a real output stream at the voice's rate,
// writing nothing: when that opens, the sidecar's startup must listen; when it
// does not, the sidecar must refuse to start. Only in that job; physical output
// stays a host check (RUNBOOK step 7).
// Node built-ins, Bun's test module and the repository's own release-check
// module only.
import { afterAll, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinnedPortAudio, piperInstallProblems } from "../../../scripts/check-reachy-isolation.mjs";

const LANE = process.env.BOB_REACHY_PIPER_LANE;
const PYTHON = "/usr/bin/python3";
const SIDECAR = join(import.meta.dirname, "../../../sidecar/reachy-voice/sidecar.py");
const ME = process.getuid?.() ?? -1;

const scratch: string[] = [];
const procs: ChildProcess[] = [];
afterAll(() => {
  for (const p of procs) p.kill();
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

function workDir(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rv-lane-")));
  scratch.push(base);
  const work = join(base, "work");
  mkdirSync(work, { mode: 0o700 });
  chmodSync(work, 0o700);
  return work;
}

/** A Python snippet run as the sidecar runs Piper: isolated, a fixed PATH, HOME the work dir. */
function py(code: string, args: string[], work: string, input?: string) {
  return spawnSync(PYTHON, ["-I", "-c", code, ...args], {
    env: { PATH: "/usr/bin:/bin", HOME: work },
    cwd: work,
    input,
    timeout: 120_000,
  });
}

describe.skipIf(!LANE)("bob#356 V2b 1a — the real packages (macOS job lane)", () => {
  const lane = LANE ?? ""; // the describe body runs even when skipped
  const lib = join(lane, "lib");
  const model = join(lane, "voice.onnx");
  const rate = (): number => JSON.parse(readFileSync(`${model}.json`, "utf8")).audio.sample_rate;

  it("the release check passes on the lane: the entry, the pinned wheel set as installed, and the pins of the PortAudio library and the wake word's files", () => {
    // Owners: the lane is the runner's, not root's.
    expect(piperInstallProblems({ piperDir: lane, owners: [ME] })).toEqual([]);
  });

  it("the real piper-entry.py synthesizes with piper-tts 1.8.0 and a real voice: nonzero s16le mono PCM in whole frames, at the voice config's rate; the work directory stays empty", () => {
    const work = workDir();
    const r = spawnSync(PYTHON, ["-I", join(lane, "piper"), "--model", model], {
      env: { PATH: "/usr/bin:/bin", HOME: work },
      input: "Hallo Welt.",
      timeout: 120_000,
    });
    expect(r.status, r.stderr.toString()).toBe(0);
    const pcm = r.stdout;
    expect(pcm.length).toBeGreaterThan(0);
    expect(pcm.length % 2).toBe(0); // one 16-bit sample per mono frame
    const seconds = pcm.length / 2 / rate();
    expect(seconds).toBeGreaterThan(0.3);
    expect(seconds).toBeLessThan(10);
    // The chunks piper-tts yields for that voice: the config's rate, 16-bit, mono.
    const chunks = py(
      `import json, os, sys
sys.path.insert(0, sys.argv[1])
from piper import PiperVoice
voice = PiperVoice.load(sys.argv[2])
print(json.dumps(sorted({(c.sample_rate, c.sample_width, c.sample_channels) for c in voice.synthesize("Hallo Welt.")})))`,
      [lib, model],
      work,
    );
    expect(chunks.status, chunks.stderr.toString()).toBe(0);
    expect(JSON.parse(chunks.stdout.toString())).toEqual([[rate(), 2, 1]]);
    expect(readdirSync(work)).toEqual([]);
  }, 180_000);

  it("the real sounddevice and its cffi binding load from lib, bound to the PortAudio library its wheel bundles, whose bytes match the committed pin", () => {
    const work = workDir();
    const r = py(
      `import json, os, sys
sys.path.insert(0, sys.argv[1])
import sounddevice
print(json.dumps({
    "libname": os.path.realpath(sounddevice._libname),
    "modules": {n: os.path.realpath(sys.modules[n].__file__) for n in ("sounddevice", "_sounddevice", "_cffi_backend")},
}))`,
      [lib],
      work,
    );
    expect(r.status, r.stderr.toString()).toBe(0);
    const seen = JSON.parse(r.stdout.toString());
    const root = realpathSync(lib);
    for (const file of Object.values(seen.modules) as string[]) {
      expect(file.startsWith(`${root}/`), file).toBe(true);
    }
    const pin = pinnedPortAudio();
    expect(pin).toBeDefined();
    expect(seen.libname).toBe(join(root, pin?.path as string));
    // Computed from the installed wheel's file, not taken from the pin.
    const bytes = readFileSync(seen.libname);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(pin?.sha256 as string);
  }, 60_000);

  it.each([
    ["no native call fails", "", ["ended", "certain"], "say.spoken"],
    ["the native stop fails", "Pa_StopStream", ["failed", "uncertain"], "say.play_failed"],
    ["the native close fails", "Pa_CloseStream", ["failed", "stuck"], "say.play_failed"],
  ])(
    "the real sounddevice's stream in the sidecar's speak, its native stream calls replaced: %s",
    (_name, fails, last, event) => {
      const work = workDir();
      const r = py(
        `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("reachy_sidecar", sys.argv[1])
sidecar = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sidecar)
output = sidecar.load_output(sys.argv[2])
real, calls, phases = output._lib, [], []
class Native:
    def __getattr__(self, name):
        if name not in ("Pa_StartStream", "Pa_WriteStream", "Pa_StopStream", "Pa_CloseStream"):
            return getattr(real, name)
        calls.append(name)
        return lambda *args: real.paInternalError if name == sys.argv[3] else real.paNoError
class Stream(output.RawOutputStream):
    def __init__(self, **kwargs):  # opens no device
        self._channels, self._samplesize = 1, 2
output._lib, output.RawOutputStream = Native(), Stream
mouth = sidecar.Mouth(sys.argv[4], "", "", 16000, output)
mouth.synthesize = lambda text: (bytes(320), None)
phases += mouth.speak("hello", "play_1", lambda: phases.append("started"))
print(json.dumps({"calls": calls, "phases": phases}))`,
        [SIDECAR, join(lane, "piper"), fails, work],
        work,
      );
      expect(r.status, r.stderr.toString()).toBe(0);
      expect(JSON.parse(r.stdout.toString())).toEqual({
        calls: ["Pa_StartStream", "Pa_WriteStream", "Pa_StopStream", "Pa_CloseStream"],
        phases: ["started", ...last],
      });
      expect(r.stderr.toString()).toStartWith(`reachy-voice: ${event} `);
    },
    60_000,
  );

  it("the real sidecar's startup through the real module: when a probe child opens and closes a real output stream at the voice's rate, the sidecar listens; when it cannot, the sidecar refuses with its fixed message", async () => {
    const work = workDir();
    // The sidecar's own startup check, in a child: open and close, write nothing.
    const probe = py(
      `import json, sys
sys.path.insert(0, sys.argv[1])
import sounddevice
try:
    device = sounddevice.query_devices(kind="output")["name"]
except Exception as err:
    device = "none (" + type(err).__name__ + ")"
try:
    sounddevice.RawOutputStream(samplerate=int(sys.argv[2]), channels=1, dtype="int16").close()
    opened = True
except Exception as err:
    opened = False
print(json.dumps({"device": device, "opened": opened}))`,
      [lib, String(rate())],
      work,
    );
    expect(probe.status, probe.stderr.toString()).toBe(0);
    const { device, opened } = JSON.parse(probe.stdout.toString()) as {
      device: string;
      opened: boolean;
    };
    console.log(
      `startup branch: ${opened ? "a stream opens" : "no stream opens"} at ${rate()} Hz on this runner (output device: ${device})`,
    );
    const sock = join(work, "..", "s.sock");
    const sha = createHash("sha256").update(readFileSync(model)).digest("hex");
    const proc = spawn(
      PYTHON,
      [
        "-I",
        SIDECAR,
        "--socket",
        sock,
        "--work-dir",
        work,
        "--piper",
        join(lane, "piper"),
        "--piper-model",
        model,
        "--piper-model-sha256",
        sha,
        "--device-mute",
        "absent",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    procs.push(proc);
    let log = "";
    let exit: number | null | undefined;
    proc.stderr?.on("data", (b: Buffer) => {
      log += b.toString();
    });
    proc.on("exit", (code) => {
      exit = code;
    });
    const until = Date.now() + 60_000;
    while (!log.includes("listening") && exit === undefined) {
      if (Date.now() > until) throw new Error(`no startup outcome: ${log}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!opened) {
      while (exit === undefined) await new Promise((r) => setTimeout(r, 50));
      expect(exit).not.toBe(0);
      expect(log).toContain(
        "reachy-voice: no output stream opens at the voice's sample rate; refusing to start",
      );
    } else {
      expect(log, log).toContain("listening");
      expect(exit).toBeUndefined();
    }
    expect(readdirSync(work)).toEqual([]);
  }, 120_000);
});
