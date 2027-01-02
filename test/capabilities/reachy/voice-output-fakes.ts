// bob#356 V2b: the stand-in Piper install the REAL reachy-voice sidecar runs
// with in tests. Into `tts` it writes the stand-in Piper entry (`piper`, 0644,
// no shebang: the sidecar runs it under its own interpreter), a random voice
// model with its config at FAKE_RATE, and in `lib` the stand-in sounddevice
// module, stand-ins for its cffi binding (_sounddevice, _cffi_backend) and a
// placeholder for the PortAudio library it names. Nothing here opens an audio
// device or plays sound. Node built-ins only.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FIXTURES = join(import.meta.dirname, "..", "..", "fixtures", "reachy-voice");

/** The voice config's audio.sample_rate in the stand-in install. */
export const FAKE_RATE = 16000;

/** Installs the stand-ins into `tts` (created if absent); returns the model's sha256. */
export function installVoiceFakes(tts: string): { sha: string } {
  mkdirSync(join(tts, "lib", "_sounddevice_data", "portaudio-binaries"), {
    recursive: true,
    mode: 0o755,
  });
  writeFileSync(join(tts, "piper"), readFileSync(join(FIXTURES, "fake-piper.py")));
  chmodSync(join(tts, "piper"), 0o644);
  writeFileSync(
    join(tts, "lib", "sounddevice.py"),
    readFileSync(join(FIXTURES, "fake-sounddevice.py")),
  );
  writeFileSync(
    join(tts, "lib", "_sounddevice.py"),
    "import _cffi_backend  # noqa: F401\nffi = None\n",
  );
  writeFileSync(join(tts, "lib", "_cffi_backend.py"), "# a stand-in for cffi's backend\n");
  writeFileSync(
    join(tts, "lib", "_sounddevice_data", "portaudio-binaries", "libportaudio.dylib"),
    "a placeholder: the stand-in sounddevice loads no library\n",
  );
  const model = randomBytes(64);
  writeFileSync(join(tts, "model.onnx"), model);
  writeFileSync(
    join(tts, "model.onnx.json"),
    JSON.stringify({ audio: { sample_rate: FAKE_RATE } }),
  );
  for (const f of [
    "model.onnx",
    "model.onnx.json",
    "lib/sounddevice.py",
    "lib/_sounddevice.py",
    "lib/_cffi_backend.py",
  ]) {
    chmodSync(join(tts, f), 0o644);
  }
  return { sha: createHash("sha256").update(model).digest("hex") };
}

/** What the stand-in sounddevice reported in a sidecar log, in order. */
export type OutputEvent = {
  event: "open" | "write" | "stop" | "close" | "microphone"; // the last: isolation.test.ts's
  denied?: number;
  samplerate?: number;
  channels?: number;
  dtype?: string;
  device?: unknown;
  bytes?: number;
  sha256?: string;
  started?: boolean;
  workEntries?: string[] | null;
};

export function outputEvents(log: string): OutputEvent[] {
  const out: OutputEvent[] = [];
  for (const line of log.split("\n")) {
    if (line.startsWith("fake-sounddevice: ")) {
      out.push(JSON.parse(line.slice("fake-sounddevice: ".length)) as OutputEvent);
    }
  }
  return out;
}

/** The PCM the stand-in Piper writes for `text`. */
export function knownPcm(text: string): Buffer {
  return Buffer.from("\x01\x00".repeat(160 * text.length), "latin1");
}
