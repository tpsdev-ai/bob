// bob#356 V2b 1a — RAM playback. The REAL sidecar (sidecar/reachy-voice/sidecar.py)
// with the stand-in Piper and the stand-in sounddevice (voice-output-fakes.ts):
// Piper's PCM is played from memory with the work directory empty throughout
// and none of tempfile's seven creation helpers called; each refusal before
// the output stream is created plays nothing, and a write failure
// (say.play_failed) is logged after whatever the stream accepted; startup
// refuses an unusable sample rate, a sounddevice or PortAudio library whose
// path is outside the Piper install (or not the wheel's PortAudio path), and an output stream that does not open. Then the profile's
// afplay deny: a source pin on every platform, and the real profile under the
// real sandbox-exec on macOS. Nothing here opens an audio device or plays
// sound. Node built-ins and Bun's test module only: the macOS launcher job runs
// it without an install.
import { afterAll, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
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
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_RATE, installVoiceFakes, knownPcm, outputEvents } from "./voice-output-fakes.js";

const DARWIN = process.platform === "darwin";
const DIR = realpathSync(join(import.meta.dirname, "../../../sidecar/reachy-voice"));
const SIDECAR = join(DIR, "sidecar.py");
const PROFILE = join(DIR, "reachy-voice.sb");
const FIXTURES = join(import.meta.dirname, "..", "..", "fixtures", "reachy-voice");
const AFPLAY = "/usr/bin/afplay";
const digest = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);

const scratch: string[] = [];
const procs: ChildProcess[] = [];
afterAll(() => {
  for (const p of procs) p.kill();
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

function python(): string {
  return spawnSync(
    "python3",
    ["-I", "-c", "import os,sys;print(os.path.realpath(sys.executable))"],
    { encoding: "utf8" },
  ).stdout.trim();
}

// Runs the sidecar (argv[1]) with tempfile's seven file and directory creators (mkstemp, mkdtemp, mktemp,
// NamedTemporaryFile, TemporaryFile, SpooledTemporaryFile, TemporaryDirectory)
// each replaced by one
// that writes "tempfile-called" to stderr and raises, after putting
// $RV_TEST_SYS_PATH, when set, first on sys.path and importing the modules
// $RV_TEST_PREIMPORT names. With $RV_TEST_SYNTH_TIMEOUT it loads the sidecar as
// a module, sets its synthesis deadline (seconds) and calls its main. With
// $RV_TEST_SAY_LOG_FAILS, sys.stderr is another one for each log line about a say: one whose
// write or whose flush raises an OSError ("write", "flush"), a closed stream ("closed"), or
// None ("absent").
const GUARD = `
import importlib.util, io, os, runpy, sys, tempfile
def refuse(*args, **kwargs):
    sys.stderr.write("tempfile-called\\n")
    sys.stderr.flush()
    raise AssertionError("tempfile called")
for name in ("mkstemp", "mkdtemp", "mktemp", "NamedTemporaryFile", "TemporaryFile",
             "SpooledTemporaryFile", "TemporaryDirectory"):
    setattr(tempfile, name, refuse)
if os.environ.get("RV_TEST_SYS_PATH"):
    sys.path.insert(0, os.environ["RV_TEST_SYS_PATH"])
for name in filter(None, os.environ.get("RV_TEST_PREIMPORT", "").split(",")):
    __import__(name)
sys.argv = sys.argv[1:]
if os.environ.get("RV_TEST_SYNTH_TIMEOUT") or os.environ.get("RV_TEST_SAY_LOG_FAILS"):
    spec = importlib.util.spec_from_file_location("reachy_sidecar", sys.argv[0])
    sidecar = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sidecar)
    how = os.environ.get("RV_TEST_SAY_LOG_FAILS")
    if how:
        class Refusing:
            def write(self, text):
                if how == "write":
                    raise OSError("refused")
            def flush(self):
                raise OSError("refused")
        closed = io.TextIOWrapper(io.BytesIO())
        closed.close()
        broken = {"closed": closed, "absent": None}.get(how, Refusing())
        real_log = sidecar.log
        def log(event, **fields):
            kept = sys.stderr
            if event.startswith("say."):
                sys.stderr = broken
            try:
                real_log(event, **fields)
            finally:
                sys.stderr = kept
        sidecar.log = log
    if os.environ.get("RV_TEST_SYNTH_TIMEOUT"):
        sidecar.SYNTH_TIMEOUT_S = float(os.environ["RV_TEST_SYNTH_TIMEOUT"])
    raise SystemExit(sidecar.main(sys.argv[1:]))
runpy.run_path(sys.argv[0], run_name="__main__")
`;
// The stand-in's open event for a stream at the voice's rate, int16, one channel, the default device.
const OPENED = { event: "open", samplerate: FAKE_RATE, channels: 1, dtype: "int16", device: null };
const NOT_LOCAL =
  "reachy-voice: sounddevice, its cffi binding or its PortAudio library is missing, failed to load, is outside the Piper install's lib, or is not at the wheel's bundled path";

function install() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rv-ram-")));
  scratch.push(base);
  const tts = join(base, "tts");
  mkdirSync(tts, { mode: 0o755 });
  const { sha } = installVoiceFakes(tts);
  const work = join(base, "work");
  mkdirSync(work, { mode: 0o700 });
  chmodSync(work, 0o700);
  return { base, tts, lib: join(tts, "lib"), work, sock: join(base, "s.sock"), sha };
}
type Install = ReturnType<typeof install>;

function start(
  inst: Install,
  env: Record<string, string> = {},
  mute = "absent",
  [program, ...before]: string[] = [python(), "-I", "-c", GUARD],
  options: string[] = [],
  sidecar = SIDECAR,
) {
  const proc = spawn(
    program,
    [
      ...before,
      sidecar,
      "--socket",
      inst.sock,
      "--work-dir",
      inst.work,
      "--piper",
      join(inst.tts, "piper"),
      "--piper-model",
      join(inst.tts, "model.onnx"),
      "--piper-model-sha256",
      inst.sha,
      "--device-mute",
      mute,
      ...options,
    ],
    { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, ...env } },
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
  return { log: () => log, exit: () => exit };
}

async function waitFor(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function configured(sock: string, capture = false): Promise<Socket> {
  const conn = createConnection(sock);
  await new Promise<void>((resolve, reject) => {
    conn.once("error", reject);
    conn.once("connect", resolve);
  });
  conn.write(
    `${JSON.stringify({ command: "configure", args: { protocol: "reachy-voice/2", wakeName: "jarvis", generation: 1, capture } })}\n`,
  );
  return conn;
}

const say = (conn: Socket, text: string, playbackId: string) =>
  conn.write(`${JSON.stringify({ command: "say", args: { text, playbackId } })}\n`);

/** Every line the sidecar sends on a connection, in order. */
function collect(conn: Socket): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  let buffer = "";
  conn.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const raw = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (raw.trim() !== "") lines.push(JSON.parse(raw) as Record<string, unknown>);
    }
  });
  return lines;
}

/** A configured connection and a collector for everything it receives. */
async function configuredLines(sock: string, capture: boolean) {
  const conn = createConnection(sock);
  await new Promise<void>((resolve, reject) => {
    conn.once("error", reject);
    conn.once("connect", resolve);
  });
  const lines = collect(conn);
  conn.write(
    `${JSON.stringify({ command: "configure", args: { protocol: "reachy-voice/2", wakeName: "jarvis", generation: 1, capture } })}\n`,
  );
  await waitFor(() => lines.some((line) => line.type === "health"), "the health line");
  return { conn, lines };
}

/** The playback lines a connection received, in order. */
function playback(lines: Record<string, unknown>[]) {
  return lines
    .filter((line) => line.type === "playback")
    .map((line) => ({ playbackId: line.playbackId, phase: line.phase }));
}

describe("bob#356 V2b 1a — speech plays from memory", () => {
  it("the tempfile guard fires on a call (control)", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "rv-ram-guard-")));
    scratch.push(base);
    const script = join(base, "calls-tempfile.py");
    writeFileSync(script, "import tempfile\ntempfile.mkdtemp()\n");
    const r = spawnSync(python(), ["-I", "-c", GUARD, script], { encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("tempfile-called");
  });

  it("plays Piper's exact PCM at the voice's rate, int16, one channel, on the default device; the work directory has no entry during synthesis, playback or after; none of tempfile's seven creation helpers is called", async () => {
    const inst = install();
    const sc = start(inst);
    await waitFor(() => sc.log().includes("listening"), "listening");
    // The startup check: one stream opened and closed, nothing written.
    expect(outputEvents(sc.log())).toEqual([OPENED, { event: "close" }]);
    const conn = await configured(inst.sock);
    const sampled: string[][] = [];
    try {
      say(conn, "hello there", "play_1");
      await waitFor(() => {
        sampled.push(readdirSync(inst.work));
        return sc.log().includes(`say.spoken playback=${digest("play_1")}`);
      }, "the playback");
    } finally {
      conn.destroy();
    }
    const pcm = knownPcm("hello there");
    expect(outputEvents(sc.log()).slice(2)).toEqual([
      OPENED,
      {
        event: "write",
        bytes: pcm.length,
        sha256: createHash("sha256").update(pcm).digest("hex"),
        started: true,
        workEntries: [],
      },
      { event: "stop" },
      { event: "close" },
    ]);
    // What Piper saw while it ran: exactly --model M, HOME the work directory, empty.
    const piper = readFileSync(join(inst.tts, "piper-obs.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(piper.map((seen) => [seen.argv, seen.home, seen.homeEntries])).toEqual([
      [["--model", join(inst.tts, "model.onnx")], inst.work, []],
    ]);
    expect(sampled.filter((entries) => entries.length > 0)).toEqual([]);
    expect(readdirSync(inst.work)).toEqual([]);
    expect(sc.log()).not.toContain("tempfile-called");
    expect(sc.exit()).toBeUndefined();
  }, 30_000);

  it("plays nothing for a failed synthesis, empty or odd-length PCM, or PCM past the longest say; the next say plays", async () => {
    const inst = install();
    const sc = start(inst);
    await waitFor(() => sc.log().includes("listening"), "listening");
    const conn = await configured(inst.sock);
    try {
      say(conn, "piper-fails", "play_fails");
      say(conn, "piper-silent", "play_silent");
      say(conn, "piper-odd", "play_odd");
      say(conn, "piper-floods", "play_floods");
      say(conn, "ok", "play_ok");
      await waitFor(
        () => sc.log().includes(`say.spoken playback=${digest("play_ok")}`),
        "the control",
      );
    } finally {
      conn.destroy();
    }
    for (const [code, id] of [
      ["say.synth_failed", "play_fails"],
      ["say.synth_empty", "play_silent"],
      ["say.synth_misaligned", "play_odd"],
      ["say.synth_too_long", "play_floods"],
    ]) {
      expect(sc.log()).toContain(`${code} playback=${digest(id as string)}`);
    }
    // Only the control reached the output.
    const writes = outputEvents(sc.log()).filter((e) => e.event === "write");
    expect(writes.map((e) => e.bytes)).toEqual([knownPcm("ok").length]);
    expect(readdirSync(inst.work)).toEqual([]);
    expect(sc.log()).not.toContain("tempfile-called");
  }, 30_000);

  it("a stream whose write() raises is closed exactly once and not stopped; it is say.play_failed, and the sidecar has not exited", async () => {
    const inst = install();
    const sc = start(inst);
    await waitFor(() => sc.log().includes("listening"), "listening");
    writeFileSync(join(inst.lib, "write-fails"), "");
    const conn = await configured(inst.sock);
    try {
      say(conn, "hello", "play_1");
      await waitFor(() => sc.log().includes("say.play_failed"), "the failure");
    } finally {
      conn.destroy();
    }
    expect(sc.log()).toContain(`say.play_failed error=PortAudioError playback=${digest("play_1")}`);
    expect(outputEvents(sc.log()).filter((e) => e.event === "write")).toEqual([]);
    // After the startup check's open and close: the say's stream, closed once, not stopped.
    expect(outputEvents(sc.log()).slice(2)).toEqual([OPENED, { event: "close" }]);
    expect(sc.exit()).toBeUndefined();
  }, 30_000);

  it("a stream whose start() raises is closed exactly once, nothing is written, it is say.play_failed, and the sidecar has not exited", async () => {
    const inst = install();
    const sc = start(inst);
    await waitFor(() => sc.log().includes("listening"), "listening");
    writeFileSync(join(inst.lib, "start-fails"), "");
    const conn = await configured(inst.sock);
    try {
      say(conn, "hello", "play_1");
      await waitFor(() => sc.log().includes("say.play_failed"), "the failure");
    } finally {
      conn.destroy();
    }
    expect(sc.log()).toContain(`say.play_failed error=PortAudioError playback=${digest("play_1")}`);
    expect(outputEvents(sc.log()).slice(2)).toEqual([OPENED, { event: "close" }]);
    expect(sc.exit()).toBeUndefined();
  }, 30_000);
});

describe("bob#356 V2b 1a — a Piper that stalls", () => {
  it("times out at the synthesis deadline: say.timeout, the child killed and reaped, nothing played, and the sidecar keeps serving", async () => {
    const inst = install();
    // A 1 s deadline; the stand-in Piper writes 4 bytes, then stalls 20 s.
    const sc = start(inst, { RV_TEST_SYNTH_TIMEOUT: "1" });
    await waitFor(() => sc.log().includes("listening"), "listening", 5_000);
    const conn = await configured(inst.sock, true);
    try {
      say(conn, "piper-stalls", "play_stall");
      say(conn, "ok", "play_ok");
      await waitFor(
        () => sc.log().includes(`say.spoken playback=${digest("play_ok")}`),
        "the control",
        8_000,
      );
    } finally {
      conn.destroy();
    }
    expect(sc.log()).toContain(`say.timeout playback=${digest("play_stall")}`);
    const pids = readFileSync(join(inst.tts, "piper-obs.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).pid as number);
    expect(pids.length).toBe(2);
    // Gone, not a zombie: kill(pid, 0) on an unreaped child still succeeds.
    expect(() => process.kill(pids[0] as number, 0)).toThrow(/ESRCH/);
    const writes = outputEvents(sc.log()).filter((e) => e.event === "write");
    expect(writes.map((e) => e.bytes)).toEqual([knownPcm("ok").length]);
    expect(readdirSync(inst.work)).toEqual([]);
  }, 12_000);
});

describe("bob#356 V2b 1a — startup refuses what it cannot play", () => {
  async function refused(inst: Install, env: Record<string, string> = {}) {
    const sc = start(inst, env);
    await waitFor(() => sc.exit() !== undefined, "the refusal");
    expect(sc.exit()).not.toBe(0);
    expect(sc.log()).not.toContain("listening");
    return sc.log();
  }

  it.each([
    ["a rate of 0", { audio: { sample_rate: 0 } }],
    ["a rate past 48000", { audio: { sample_rate: 48001 } }],
    ["a string rate", { audio: { sample_rate: "16000" } }],
    ["a boolean rate", { audio: { sample_rate: true } }],
    ["no audio block", { sample_rate: 16000 }],
    ["a config that is not JSON", "{"],
  ])(
    "a voice config with %s",
    async (_, config) => {
      const inst = install();
      writeFileSync(
        join(inst.tts, "model.onnx.json"),
        typeof config === "string" ? config : JSON.stringify(config),
      );
      expect(await refused(inst)).toContain(
        "reachy-voice: the voice config has no audio.sample_rate the sidecar can play",
      );
    },
    30_000,
  );

  it("no sounddevice in the Piper install's lib, even with one earlier on sys.path", async () => {
    const inst = install();
    rmSync(join(inst.lib, "sounddevice.py"));
    // A decoy that would pass every later check: lib's PortAudio placeholder.
    const decoy = join(inst.base, "decoy");
    mkdirSync(decoy);
    writeFileSync(
      join(decoy, "sounddevice.py"),
      `${readFileSync(join(FIXTURES, "fake-sounddevice.py"), "utf8")}
sys.stderr.write("decoy-sounddevice imported\\n")
_libname = ${JSON.stringify(join(inst.lib, "_sounddevice_data", "portaudio-binaries", "libportaudio.dylib"))}
`,
    );
    const log = await refused(inst, { RV_TEST_SYS_PATH: decoy });
    expect(log).toContain(NOT_LOCAL);
    expect(log).not.toContain("decoy-sounddevice imported");
  }, 30_000);

  it("a sounddevice whose reported _libname is a path outside the Piper install", async () => {
    const inst = install();
    writeFileSync(join(inst.lib, "portaudio-elsewhere"), "");
    expect(await refused(inst)).toContain(NOT_LOCAL);
  }, 30_000);

  it("a sounddevice whose reported _libname is a marker file inside lib, not the wheel's PortAudio path", async () => {
    const inst = install();
    // The stand-in reports the marker file itself as _libname: a regular file
    // at lib's top level. Nothing is loaded from it.
    writeFileSync(
      join(inst.lib, "portaudio-wrong-path-in-lib"),
      "a marker file in lib, not the wheel's PortAudio path\n",
    );
    expect(await refused(inst)).toContain(NOT_LOCAL);
  }, 30_000);

  it("the wheel's PortAudio path in lib as a symlink to the placeholder moved outside lib (its real path decides)", async () => {
    const inst = install();
    const bundled = join(inst.lib, "_sounddevice_data", "portaudio-binaries", "libportaudio.dylib");
    const outside = join(inst.base, "outside-libportaudio.dylib");
    renameSync(bundled, outside);
    symlinkSync(outside, bundled);
    expect(await refused(inst)).toContain(NOT_LOCAL);
  }, 30_000);

  it.each(["sounddevice.py", "_sounddevice.py", "_cffi_backend.py"])(
    "a %s in lib that is a symlink to a file outside lib (its real path decides)",
    async (name) => {
      const inst = install();
      const outside = join(inst.base, "outside");
      mkdirSync(outside);
      renameSync(join(inst.lib, name), join(outside, name));
      symlinkSync(join(outside, name), join(inst.lib, name));
      if (name === "sounddevice.py") {
        // The stand-in derives _libname from its real directory; report lib's
        // placeholder path instead, so only the module's real path can refuse it.
        appendFileSync(
          join(outside, name),
          `\n_libname = ${JSON.stringify(join(inst.lib, "_sounddevice_data", "portaudio-binaries", "libportaudio.dylib"))}\n`,
        );
      }
      expect(await refused(inst)).toContain(NOT_LOCAL);
    },
    30_000,
  );

  it("a cffi backend found on sys.path outside lib, when lib has none", async () => {
    const inst = install();
    rmSync(join(inst.lib, "_cffi_backend.py"));
    const decoy = join(inst.base, "decoy");
    mkdirSync(decoy);
    writeFileSync(join(decoy, "_cffi_backend.py"), "# a cffi backend outside lib\n");
    expect(await refused(inst, { RV_TEST_SYS_PATH: decoy })).toContain(NOT_LOCAL);
  }, 30_000);

  it.each(["cffi", "_sounddevice_data"])(
    "a %s already loaded from outside lib",
    async (pkg) => {
      const inst = install();
      const decoy = join(inst.base, "decoy");
      mkdirSync(join(decoy, pkg), { recursive: true });
      writeFileSync(join(decoy, pkg, "__init__.py"), `# ${pkg} outside lib\n`);
      expect(await refused(inst, { RV_TEST_SYS_PATH: decoy, RV_TEST_PREIMPORT: pkg })).toContain(
        NOT_LOCAL,
      );
    },
    30_000,
  );

  it.each(["libname-none", "libname-number"])(
    "a sounddevice whose _libname is not a string (%s), without a TypeError",
    async (marker) => {
      const inst = install();
      writeFileSync(join(inst.lib, marker), "");
      const log = await refused(inst);
      expect(log).toContain(NOT_LOCAL);
      expect(log).not.toContain("Traceback");
    },
    30_000,
  );

  it("a sounddevice whose import raises OSError (as an unloadable PortAudio does), without a traceback", async () => {
    const inst = install();
    writeFileSync(join(inst.lib, "import-fails"), "");
    const log = await refused(inst);
    expect(log).toContain(NOT_LOCAL);
    expect(log).not.toContain("Traceback");
    expect(log).not.toContain("PortAudio library not found");
  }, 30_000);

  it("an output stream that does not open at the voice's rate", async () => {
    const inst = install();
    writeFileSync(join(inst.lib, "open-fails"), "");
    expect(await refused(inst)).toContain(
      "reachy-voice: no output stream opens at the voice's sample rate; refusing to start",
    );
  }, 30_000);
});

// ─── The profile's afplay deny ──────────────────────────────────────────────

/** The profile's rules, comments removed, those inside a `(when <condition> …)` included. */
function forms(profile: string): string[] {
  const text = profile.replace(/;[^\n]*/g, "");
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") {
      if (depth === 0) start = i;
      depth++;
    } else if (text[i] === ")") {
      depth--;
      if (depth === 0) out.push(text.slice(start, i + 1));
    }
  }
  expect(depth).toBe(0);
  // A `when`'s first form is its condition.
  return out.flatMap((form) =>
    form.startsWith("(when") ? forms(form.slice("(when".length, -1)).slice(1) : [form],
  );
}
/** A rule's operations: the symbols before its first filter. */
function operations(form: string): string[] {
  const head = form.slice(1).split("(")[0] ?? "";
  return head.trim().split(/\s+/).slice(1);
}
const DENY = `(deny process-exec (literal "${AFPLAY}"))`;

describe("bob#356 V2b 1a — the profile denies afplay", () => {
  it("no allow rule names afplay or a PLAYER parameter, and the afplay exec deny follows every allow that can cover exec", () => {
    const all = forms(readFileSync(PROFILE, "utf8"));
    const at = all.indexOf(DENY);
    expect(at).toBeGreaterThan(-1);
    const allows = all
      .map((form, i) => ({ form, i }))
      .filter(({ form }) => form.startsWith("(allow"));
    expect(allows.length).toBeGreaterThan(0);
    expect(allows.filter(({ form }) => form.includes("STT_"))).toHaveLength(2);
    for (const { form, i } of allows) {
      expect(form).not.toContain("afplay");
      expect(form).not.toContain('(param "PLAYER")');
      if (operations(form).some((op) => /^(default|process\*|process-exec)/.test(op))) {
        expect(i, form).toBeLessThan(at);
      }
    }
  });
});

describe.skipIf(!DARWIN)("bob#356 V2b 1a — the afplay deny under the real sandbox-exec", () => {
  const root = (() => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "rv-ram-seatbelt-")));
    scratch.push(base);
    return base;
  })();
  const prefix = join(root, "prefix");
  function program(name: string) {
    mkdirSync(join(prefix, "bin"), { recursive: true });
    const source = join(root, "ran.c");
    writeFileSync(source, '#include <stdio.h>\nint main(void){puts("ran");return 0;}\n');
    const cc = spawnSync("/usr/bin/xcrun", ["clang", "-o", join(prefix, "bin", name), source], {
      encoding: "utf8",
    });
    expect(cc.status, cc.stderr).toBe(0);
    return join(prefix, "bin", name);
  }
  const run = (profile: string, argv: string[]) =>
    spawnSync(
      "/usr/bin/sandbox-exec",
      [
        "-f",
        profile,
        "-D",
        `PYTHON_PREFIX=${prefix}`,
        "-D",
        `SIDECAR_DIR=${root}`,
        "-D",
        `TTS_DIR=${root}`,
        "-D",
        `WORK_DIR=${root}`,
        "-D",
        `SOCKET=${join(root, "voice.sock")}`,
        ...argv,
      ],
      { encoding: "utf8", timeout: 15_000 },
    );

  it("the shipped profile denies exec of /usr/bin/afplay and runs a program under its exec allow", () => {
    const neighbour = program("neighbour");
    const allowed = run(PROFILE, [neighbour]);
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(allowed.stdout).toBe("ran\n");
    // -h: were the exec ever allowed, afplay would print its help, not play.
    const denied = run(PROFILE, [AFPLAY, "-h"]);
    expect(denied.status).not.toBe(0);
    expect(denied.stdout).toBe("");
    expect(denied.stderr).toContain("Operation not permitted");
  });

  it("the afplay deny holds where an exec allow covers its path; the same rule placed before the allows does not", () => {
    // The shipped profile with only the afplay literal moved to a scratch
    // program under PYTHON_PREFIX, which the exec allow covers.
    const target = program("afplay-stand-in");
    const shipped = readFileSync(PROFILE, "utf8");
    expect(shipped.split(`"${AFPLAY}"`).length - 1).toBe(1);
    const moved = shipped.replace(`"${AFPLAY}"`, JSON.stringify(target));
    writeFileSync(join(root, "moved.sb"), moved);
    const rule = `(deny process-exec (literal ${JSON.stringify(target)}))\n`;
    expect(moved).toContain(rule);
    const rest = moved.replace(rule, "");
    const allowAt = rest.indexOf("(allow process-exec");
    expect(allowAt).toBeGreaterThan(-1);
    writeFileSync(join(root, "early.sb"), rest.slice(0, allowAt) + rule + rest.slice(allowAt));
    const denied = run(join(root, "moved.sb"), [target]);
    expect(denied.status).not.toBe(0);
    expect(denied.stdout).toBe("");
    expect(denied.stderr).toContain("Operation not permitted");
    const early = run(join(root, "early.sb"), [target]);
    expect(early.status, early.stderr).toBe(0);
    expect(early.stdout).toBe("ran\n");
  });
});

describe.skipIf(!DARWIN)("bob#356 V2b — the sidecar under its profile", () => {
  it.each([
    ["with the speech-to-text job's socket and model in its command and its profile", true, false],
    ["with a microphone's record there too", true, true],
    ["without them", false, false],
  ])(
    "%s, it speaks; with capture on it reports the sha256 of a model it was given, and that no device is there",
    async (_name, named, recorded) => {
      const inst = install();
      const socket = join(inst.base, "stt.sock");
      const model = join(inst.base, "stt-model");
      writeFileSync(model, "fixture model");
      // As the RUNBOOK installs it: the record lies beside sidecar.py.
      const folder = join(inst.base, "sidecar");
      mkdirSync(folder);
      copyFileSync(join(DIR, "sidecar.py"), join(folder, "sidecar.py"));
      // The record is this account's here, not root's.
      const shipped = readFileSync(join(DIR, "microphone.py"), "utf8");
      const owner = "\nRECORD_OWNER = 0 ";
      expect(shipped.split(owner).length).toBe(2);
      const own = shipped.replace(owner, `\nRECORD_OWNER = ${process.getuid?.()} `);
      writeFileSync(join(folder, "microphone.py"), own);
      const record = join(folder, "microphone.record");
      writeFileSync(record, "no such device\n");
      const [prefix, real] = JSON.parse(
        spawnSync(
          "/usr/bin/python3",
          [
            "-I",
            "-c",
            "import json,os,sys;print(json.dumps([os.path.realpath(p) for p in (sys.base_prefix, sys.executable)]))",
          ],
          { encoding: "utf8" },
        ).stdout,
      );
      const parameters = {
        PYTHON_PREFIX: prefix,
        SIDECAR_DIR: folder,
        TTS_DIR: inst.tts,
        WORK_DIR: inst.work,
        SOCKET: inst.sock,
        ...(named ? { STT_SOCKET: socket, STT_MODEL: model } : {}),
        ...(recorded ? { MICROPHONE: record } : {}),
      };
      const confined = [
        "/usr/bin/sandbox-exec",
        "-f",
        PROFILE,
        ...Object.entries(parameters).flatMap(([key, value]) => ["-D", `${key}=${value}`]),
        real,
        "-I",
      ];
      const options = [
        ...(named ? ["--stt-socket", socket, "--stt-model", model] : []),
        ...(recorded ? ["--microphone", record] : []),
      ];
      const sc = start(inst, {}, "absent", confined, options, join(folder, "sidecar.py"));
      await waitFor(() => sc.log().includes("listening") || sc.exit() !== undefined, "listening");
      expect(sc.exit(), sc.log()).toBeUndefined();
      const { conn, lines } = await configuredLines(inst.sock, true);
      try {
        say(conn, "hello there", "play_1");
        await waitFor(
          () => playback(lines).some((line) => line.phase === "ended"),
          "the ended line",
        );
      } finally {
        conn.destroy();
      }
      const sttModelHash = named
        ? createHash("sha256").update("fixture model").digest("hex")
        : null;
      const code = "VOICE_DEVICE_UNAVAILABLE";
      expect(lines[0]).toMatchObject({ type: "health", ears: { code, sttModelHash } });
      // Under the profile it read the record, and asked CoreAudio for that device.
      const asked = `input.no_device code=${code} reason=no-device`;
      if (recorded) await waitFor(() => sc.log().includes(asked), asked);
      const off = await configuredLines(inst.sock, false);
      off.conn.destroy();
      expect(off.lines[0]).toMatchObject({
        type: "health",
        ears: { code: null, sttModelHash: null },
      });
    },
    30_000,
  );
});

describe("bob#356 V2b 1b — a capture-on sidecar reports the playback of a say with a valid id", () => {
  it("a spoken line sends started then ended, for this say's id", async () => {
    const inst = install();
    const sc = start(inst);
    await waitFor(() => sc.log().includes("listening"), "listening");
    const { conn, lines } = await configuredLines(inst.sock, true);
    try {
      say(conn, "hello there", "play_1");
      await waitFor(() => playback(lines).some((line) => line.phase === "ended"), "the ended line");
    } finally {
      conn.destroy();
    }
    expect(playback(lines)).toEqual([
      { playbackId: "play_1", phase: "started" },
      { playbackId: "play_1", phase: "ended" },
    ]);
    expect(lines[0]).toMatchObject({ type: "health", capture: true });
    expect(sc.log()).toContain(`say.spoken playback=${digest("play_1")}`);
  }, 30_000);

  it.each([
    ["a failed synthesis", "piper-fails", "say.synth_failed"],
    ["silent output", "piper-silent", "say.synth_empty"],
    ["odd-length output", "piper-odd", "say.synth_misaligned"],
    ["output past the longest say", "piper-floods", "say.synth_too_long"],
  ])(
    "%s sends one failed and no started",
    async (_name, text, event) => {
      const inst = install();
      const sc = start(inst);
      await waitFor(() => sc.log().includes("listening"), "listening");
      const { conn, lines } = await configuredLines(inst.sock, true);
      try {
        say(conn, text as string, "play_refused");
        await waitFor(
          () => playback(lines).some((line) => line.phase === "failed"),
          "the failed line",
        );
      } finally {
        conn.destroy();
      }
      expect(playback(lines)).toEqual([{ playbackId: "play_refused", phase: "failed" }]);
      expect(sc.log()).toContain(`${event} playback=${digest("play_refused")}`);
    },
    30_000,
  );

  it("a synthesis timeout sends one failed", async () => {
    const inst = install();
    const sc = start(inst, { RV_TEST_SYNTH_TIMEOUT: "1" });
    await waitFor(() => sc.log().includes("listening"), "listening", 5_000);
    const { conn, lines } = await configuredLines(inst.sock, true);
    try {
      say(conn, "piper-stalls", "play_stall");
      await waitFor(
        () => playback(lines).some((line) => line.phase === "failed"),
        "the failed line",
        8_000,
      );
    } finally {
      conn.destroy();
    }
    expect(playback(lines)).toEqual([{ playbackId: "play_stall", phase: "failed" }]);
    expect(sc.log()).toContain(`say.timeout playback=${digest("play_stall")}`);
  }, 15_000);

  it("an OSError sends one failed", async () => {
    const inst = install();
    const sc = start(inst);
    await waitFor(() => sc.log().includes("listening"), "listening");
    // The synthesis child's working directory is gone: Popen raises OSError.
    rmSync(inst.work, { recursive: true, force: true });
    const { conn, lines } = await configuredLines(inst.sock, true);
    try {
      say(conn, "hello", "play_error");
      await waitFor(
        () => playback(lines).some((line) => line.phase === "failed"),
        "the failed line",
      );
    } finally {
      conn.destroy();
    }
    expect(playback(lines)).toEqual([{ playbackId: "play_error", phase: "failed" }]);
    expect(sc.log()).toContain(
      `say.error error=FileNotFoundError playback=${digest("play_error")}`,
    );
  }, 30_000);

  it("a write that fails sends started then failed", async () => {
    const inst = install();
    const sc = start(inst);
    await waitFor(() => sc.log().includes("listening"), "listening");
    writeFileSync(join(inst.lib, "write-fails"), "");
    const { conn, lines } = await configuredLines(inst.sock, true);
    try {
      say(conn, "hello", "play_write");
      await waitFor(
        () => playback(lines).some((line) => line.phase === "failed"),
        "the failed line",
      );
    } finally {
      conn.destroy();
    }
    expect(playback(lines)).toEqual([
      { playbackId: "play_write", phase: "started" },
      { playbackId: "play_write", phase: "failed" },
    ]);
    expect(sc.log()).toContain(
      `say.play_failed error=PortAudioError playback=${digest("play_write")}`,
    );
  }, 30_000);

  it.each(["stop", "close"])(
    "a %s() that reports an error after the write sends started then failed; close() is called, and no say.spoken names the line",
    async (call) => {
      const inst = install();
      const sc = start(inst);
      await waitFor(() => sc.log().includes("listening"), "listening");
      const marker = join(inst.lib, `${call}-fails`);
      writeFileSync(marker, "");
      const { conn, lines } = await configuredLines(inst.sock, true);
      try {
        say(conn, "hello", "play_end");
        await waitFor(() => playback(lines).length > 1, "the two lines");
        rmSync(marker);
        // The next line comes after everything that the failed one sent.
        say(conn, "ok", "play_ok");
        await waitFor(() => playback(lines).some(({ phase }) => phase === "ended"), "the control");
      } finally {
        conn.destroy();
      }
      expect(playback(lines)).toEqual([
        { playbackId: "play_end", phase: "started" },
        { playbackId: "play_end", phase: "failed" },
        { playbackId: "play_ok", phase: "started" },
        { playbackId: "play_ok", phase: "ended" },
      ]);
      const tag = digest("play_end");
      expect(sc.log()).toContain(`say.play_failed error=PortAudioError playback=${tag}`);
      expect(sc.log()).not.toContain(`say.spoken playback=${tag}`);
      // After the startup check's open and close: this say's stream.
      const events = outputEvents(sc.log()).slice(2, 6);
      expect(events.map(({ event }) => event)).toEqual(["open", "write", "stop", "close"]);
    },
    30_000,
  );

  it.each(
    ["write", "flush", "closed", "absent"].flatMap((how) => [
      { say: "spoken", how, text: "hello", fails: null, phases: ["started", "ended"] },
      { say: "failed", how, text: "hello", fails: "write-fails", phases: ["started", "failed"] },
      { say: "refused", how, text: "\ud800", fails: null, phases: ["failed"] },
    ]),
  )(
    "a say that is $say sends its lines also when stderr fails at its log line ($how), and the next one plays",
    async ({ how, text, fails, phases }) => {
      const inst = install();
      const sc = start(inst, { RV_TEST_SAY_LOG_FAILS: how });
      await waitFor(() => sc.log().includes("listening"), "listening");
      const marker = join(inst.lib, fails ?? "nothing-fails");
      writeFileSync(marker, "");
      const { conn, lines } = await configuredLines(inst.sock, true);
      try {
        say(conn, text, "play_unlogged");
        await waitFor(() => playback(lines).length === phases.length, "its lines");
        rmSync(marker);
        say(conn, "ok", "play_ok");
        await waitFor(() => playback(lines).at(-1)?.playbackId === "play_ok", "the next say");
        await waitFor(() => playback(lines).at(-1)?.phase === "ended", "its end");
      } finally {
        conn.destroy();
      }
      expect(playback(lines)).toEqual([
        ...phases.map((phase) => ({ playbackId: "play_unlogged", phase })),
        { playbackId: "play_ok", phase: "started" },
        { playbackId: "play_ok", phase: "ended" },
      ]);
      expect(sc.log()).not.toContain("reachy-voice: say.");
    },
    30_000,
  );

  it("a muted say sends one failed", async () => {
    const inst = install();
    const sc = start(inst, {}, "unknown");
    await waitFor(() => sc.log().includes("listening"), "listening");
    const { conn, lines } = await configuredLines(inst.sock, true);
    try {
      say(conn, "hello", "play_muted");
      await waitFor(
        () => playback(lines).some((line) => line.phase === "failed"),
        "the failed line",
      );
    } finally {
      conn.destroy();
    }
    expect(playback(lines)).toEqual([{ playbackId: "play_muted", phase: "failed" }]);
    expect(sc.log()).toContain(`say.muted playback=${digest("play_muted")}`);
  }, 30_000);

  it.each([
    ["a text of two lines", { text: "two\nlines" }, "text"],
    ["a field too many", { text: "hello", voice: "another" }, "fields"],
  ])(
    "a say refused after its id was read, for %s, sends one failed",
    async (_name, args, reason) => {
      const inst = install();
      const sc = start(inst);
      await waitFor(() => sc.log().includes("listening"), "listening");
      const { conn, lines } = await configuredLines(inst.sock, true);
      try {
        const line = { command: "say", args: { ...args, playbackId: "play_bad" } };
        conn.write(`${JSON.stringify(line)}\n`);
        await waitFor(() => playback(lines).length > 0, "the failed line");
        // The next line comes after everything that the refused one sent.
        say(conn, "ok", "play_ok");
        await waitFor(() => playback(lines).some(({ phase }) => phase === "ended"), "the control");
      } finally {
        conn.destroy();
      }
      expect(playback(lines)).toEqual([
        { playbackId: "play_bad", phase: "failed" },
        { playbackId: "play_ok", phase: "started" },
        { playbackId: "play_ok", phase: "ended" },
      ]);
      expect(sc.log()).toContain(`say.refused playback=${digest("play_bad")} reason=${reason}`);
    },
    30_000,
  );

  it("a text with half of a surrogate pair is refused with one failed; the next say, with a whole pair, plays", async () => {
    const inst = install();
    const sc = start(inst);
    await waitFor(() => sc.log().includes("listening"), "listening");
    const { conn, lines } = await configuredLines(inst.sock, true);
    // The first and the last of the high halves, and of the low ones.
    const halves = ["\ud800", "\udbff after", "before \udc00", "\udfff"];
    try {
      for (const [i, text] of halves.entries()) say(conn, text, `play_half${i}`);
      // Beside the pair: the characters just before and just after the halves.
      say(conn, "\ud7ff \ud83d\ude00 \ue000", "play_whole");
      await waitFor(() => playback(lines).some(({ phase }) => phase === "ended"), "the whole pair");
    } finally {
      conn.destroy();
    }
    expect(playback(lines)).toEqual([
      ...halves.map((_, i) => ({ playbackId: `play_half${i}`, phase: "failed" })),
      { playbackId: "play_whole", phase: "started" },
      { playbackId: "play_whole", phase: "ended" },
    ]);
    for (const i of halves.keys()) {
      expect(sc.log()).toContain(`say.refused playback=${digest(`play_half${i}`)} reason=text`);
    }
  }, 30_000);

  it("a say without a valid id is refused and sends no playback line", async () => {
    const inst = install();
    const sc = start(inst);
    await waitFor(() => sc.log().includes("listening"), "listening");
    const { conn, lines } = await configuredLines(inst.sock, true);
    const ids = [undefined, null, 7, "", "two words", "play_line\n", "x".repeat(65)];
    try {
      for (const playbackId of ids) {
        const line = { command: "say", args: { text: "hello", playbackId } };
        conn.write(`${JSON.stringify(line)}\n`);
      }
      // The next line comes after everything that the refused ones sent.
      say(conn, "ok", "play_ok");
      await waitFor(() => playback(lines).some(({ phase }) => phase === "ended"), "the control");
    } finally {
      conn.destroy();
    }
    expect(playback(lines)).toEqual([
      { playbackId: "play_ok", phase: "started" },
      { playbackId: "play_ok", phase: "ended" },
    ]);
    expect(sc.log().split("say.refused reason=playbackId")).toHaveLength(ids.length + 1);
  }, 30_000);

  it.each([
    ["open", "open-fails"],
    ["start", "start-fails"],
  ])(
    "an output that does not %s sends one failed and no started, and the next say plays",
    async (_, fails) => {
      const inst = install();
      const sc = start(inst);
      await waitFor(() => sc.log().includes("listening"), "listening");
      const marker = join(inst.lib, fails);
      writeFileSync(marker, "");
      const { conn, lines } = await configuredLines(inst.sock, true);
      try {
        say(conn, "hello", "play_start");
        await waitFor(() => playback(lines).length > 0, "the failed line");
        rmSync(marker);
        say(conn, "ok", "play_ok");
        await waitFor(() => playback(lines).at(-1)?.phase === "ended", "the next say");
      } finally {
        conn.destroy();
      }
      expect(playback(lines)).toEqual([
        { playbackId: "play_start", phase: "failed" },
        { playbackId: "play_ok", phase: "started" },
        { playbackId: "play_ok", phase: "ended" },
      ]);
      expect(sc.log()).toContain(
        `say.play_failed error=PortAudioError playback=${digest("play_start")}`,
      );
    },
    30_000,
  );

  it("without capture a say sends no playback line: spoken, failed in synthesis, silent, refused, or failed at the write", async () => {
    const inst = install();
    const sc = start(inst);
    await waitFor(() => sc.log().includes("listening"), "listening");
    const { conn, lines } = await configuredLines(inst.sock, false);
    try {
      say(conn, "hello there", "play_spoken");
      await waitFor(
        () => sc.log().includes(`say.spoken playback=${digest("play_spoken")}`),
        "say.spoken",
      );
      say(conn, "piper-fails", "play_synth");
      await waitFor(
        () => sc.log().includes(`say.synth_failed playback=${digest("play_synth")}`),
        "say.synth_failed",
      );
      say(conn, "piper-silent", "play_empty");
      await waitFor(
        () => sc.log().includes(`say.synth_empty playback=${digest("play_empty")}`),
        "say.synth_empty",
      );
      say(conn, "two\nlines", "play_bad");
      await waitFor(
        () => sc.log().includes(`say.refused playback=${digest("play_bad")} reason=text`),
        "say.refused",
      );
      writeFileSync(join(inst.lib, "write-fails"), "");
      say(conn, "hello", "play_write");
      await waitFor(
        () =>
          sc
            .log()
            .includes(`say.play_failed error=PortAudioError playback=${digest("play_write")}`),
        "say.play_failed",
      );
    } finally {
      conn.destroy();
    }
    expect(lines[0]).toMatchObject({ type: "health", capture: false });
    expect(playback(lines)).toEqual([]);
  }, 30_000);

  it("without capture a muted say sends no playback line", async () => {
    const inst = install();
    const sc = start(inst, {}, "unknown");
    await waitFor(() => sc.log().includes("listening"), "listening");
    const { conn, lines } = await configuredLines(inst.sock, false);
    try {
      say(conn, "hello", "play_muted");
      await waitFor(
        () => sc.log().includes(`say.muted playback=${digest("play_muted")}`),
        "say.muted",
      );
    } finally {
      conn.destroy();
    }
    expect(playback(lines)).toEqual([]);
  }, 30_000);
});
