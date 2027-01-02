// bob#356 V2b part 3c-1: the real sidecar.py under /usr/bin/python3 -I, in a child
// that replaces its edges: the microphone object, the audio output, Piper's entry
// (a test that names a lane has the entry there) and, unless a test asks for the
// real ones, the three parts of ears.py that need packages. The speech-to-text
// server on a UNIX socket is here, and so is bob's end of the connection. Nothing
// opens a sound device, plays sound or starts a launchd job. Node built-ins only:
// the macOS job runs voice-listen-real-356.test.ts without an install.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PYTHON = "/usr/bin/python3";
export const SIDECAR = join(import.meta.dirname, "../../../sidecar/reachy-voice/sidecar.py");
const FIXTURES = join(import.meta.dirname, "../../fixtures/reachy-voice/ears");
export const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

const scratch: string[] = [];
const procs: ChildProcess[] = [];
const servers: Server[] = [];
/** Ends and removes what the tests started; for afterAll. */
export function cleanUp(): void {
  for (const p of procs) p.kill("SIGKILL");
  for (const s of servers) s.close();
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
}

// The child: sidecar.py with the parts made here, in its main thread, and a second
// thread that evaluates what the test sends on stdin, one expression a line.
const CHILD = `
import array, ctypes, importlib.util, json, os, random, socket, sys, threading, time, wave
import select as real_select
sys.dont_write_bytecode = True
options = json.loads(sys.argv[2])

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

sidecar = load("reachy_sidecar", sys.argv[1])
EARS = os.path.join(os.path.dirname(sys.argv[1]), "ears.py")
opened = []
sys.addaudithook(lambda event, details: event == "open" and opened.append(str(details[0])))

class Pause:
    """A place where a thread of the sidecar waits for the test."""
    def __init__(self):
        self.reached, self.over = threading.Event(), threading.Event()
        self.waits = False
    def here(self):
        self.waits = True
        self.reached.set()
        self.over.wait(10)
        self.waits = False
pause, noted = Pause(), []

# With the stand-in ears: every bytearray that sidecar.py and ears.py call for (with
# the real ones, none). The thread "slow" pauses when it has made one; \`copies\` has
# those.
buffers, copies = [], []
class Recorded(bytearray):
    def __init__(self, *args):
        super().__init__(*args)
        buffers.append(self)
        if threading.current_thread().name == "slow":
            copies.append(self)
            pause.here()

def dirty():
    """How many of those buffers hold anything but zeros. With the gate open it first
    waits until the loop has finished two rounds."""
    if gate.passes.is_set():
        settle()
    return sum(any(b) for b in buffers)

def dirty_copies():
    """The same for the buffers of the thread "slow", now."""
    return sum(any(b) for b in copies)

class Watch:
    """A lock that notes when somebody is about to take it."""
    def __init__(self, lock):
        self.lock, self.asked = lock, threading.Event()
    def __enter__(self):
        self.asked.set()
        self.lock.acquire()
    def __exit__(self, *_):
        self.lock.release()

class Conn:
    """A connection of which the test replaces some calls."""
    def __init__(self, conn, **calls):
        self.conn = conn
        self.__dict__.update(calls)
    def __getattr__(self, name):
        return getattr(self.conn, name)

class Narrow(Conn):
    """A connection that takes \`room\` more bytes."""
    def send(self, data):
        if not self.room:
            raise BlockingIOError
        sent = self.conn.send(data[: self.room])
        self.room -= sent
        return sent

def raises(*_):
    raise OSError("the test's")

def next_socket(make):
    """sidecar.py gets its next socket from \`make\`, and the ones after it as before."""
    def once(*args):
        sidecar.socket = socket
        return make(*args)
    sidecar.socket = Conn(socket, socket=once)

def close_raises(conn):
    def close():
        conn.close()
        raise OSError("the test's")
    return Conn(conn, close=close)

def in_time(reached, what):
    if not reached:
        raise TimeoutError(what)

class Gate:
    """select for sidecar.py. While it is shut the loop waits behind it, and then
    sees at once whatever came meanwhile."""
    def __init__(self):
        self.passes, self.held = threading.Event(), threading.Event()
        self.passes.set()
    def shut(self):
        """Returns when the loop waits behind it."""
        self.held.clear()
        self.passes.clear()
        it._waker()
        in_time(self.held.wait(10), "the loop behind the gate")
    def select(self, *args):
        got = real_select.select(*args)
        if threading.current_thread() is threading.main_thread() and not self.passes.is_set():
            self.held.set()
            self.passes.wait()
            got = real_select.select(*args[:3], 0)
        return got

class Output:
    """The audio output: it takes the sound and waits for \`plays\`."""
    def __init__(self):
        self.log, self.fails, self.plays = [], set(), threading.Event()
        self.plays.set()
    def RawOutputStream(self, **_):
        return self
    def did(self, what, hide=False):
        self.log.append([what, time.time()])
        if what in self.fails and not hide:
            raise RuntimeError("the test's")
    def start(self):
        self.did("start")
    def write(self, pcm):
        self.did("write")
        self.plays.wait()
    # As in sounddevice, both hide an error unless told not to.
    def stop(self, ignore_errors=True):
        self.did("stop", ignore_errors)
    def close(self, ignore_errors=True):
        self.did("close", ignore_errors)

class Microphone:
    def __init__(self):
        self.log, self.fails, self.takes = [], set(), []
        self.mute, self.changed = None if "unknown" in sys.argv else False, lambda lost: None
    def look(self, changed):
        self.changed = changed
        return "the device", self.mute
    def leave(self):
        self.changed = lambda lost: None
    def did(self, what):
        self.log.append([what, time.time()])
        if what in self.fails:
            raise RuntimeError("the test's")
    def open(self, take, waits):
        self.did("open")
        self.takes.append(take)
    def close(self):
        self.did("close")
    def hear(self, data, take=-1, hurry=False):
        """Hands over 48-kHz sound in blocks of 20 ms; the last one can be shorter."""
        for at in range(0, len(data), 1920):
            while not hurry and waiting() > 50:
                time.sleep(0.001)
            self.takes[take](data[at : at + 1920])

class Wired:
    """For the real microphone.py: the sound goes through the stand-in library."""
    def hear(self, data):
        for at in range(0, len(data), 1920):
            while waiting() > 50:
                time.sleep(0.001)
            part = data[at : at + 1920]
            audio.deliver(part, len(part))

# What the test does to the stand-in library (stand-in.c).
def plug(number=7, uid="the uid", name="Speakerphone", transport="usb ", rate=48000, streams=1, mute=0):
    kind, its = int.from_bytes(transport.encode(), "big"), None if uid is None else uid.encode()
    audio.plug(number, its, -1 if uid is None else len(its), name.encode(), kind, rate, streams, mute)

def put(**values):
    for name, value in values.items():
        kind = ctypes.c_char * 64 if isinstance(value, str) else ctypes.c_int
        kind.in_dll(audio, name).value = value.encode() if isinstance(value, str) else value

def notes():
    """What the library noted since the last time: calls of AudioQueue functions,
    without those for a buffer, and what was wrong."""
    held = (ctypes.c_char * 65536).in_dll(audio, "notes")
    lines = held.value.decode().split("\\n")[:-1]
    held.value = b""
    return lines

def waiting():
    now = it._hearing._input
    return now.waiting() if now is not None else 0

# Sound of random samples. HIT is the wake word and END the end of speech for the
# stand-ins, each with the 10-ms frame that holds the sample.
HIT, END = 32767, -32768

class Third:
    """Every third sample: the blocks here hold whole threes."""
    def step(self, block):
        return array.array("h", bytes(block))[::3].tobytes()
    def reset(self):
        pass

class Hears:
    def __init__(self, mark):
        self.mark = mark
    def step(self, sound):
        return self.mark in array.array("h", bytes(sound))
    def reset(self):
        pass

def speech(seconds=0.2, hit=True, end=True):
    """16-kHz samples; with \`hit\` the wake word after 20 ms, with \`end\` the end of
    speech in the last 10 ms."""
    samples = array.array("h", (random.randrange(1, 30000) for _ in range(int(16000 * seconds))))
    if hit:
        samples[330] = HIT
    if end:
        samples[-1] = END
    return samples

def at_48k(samples):
    return array.array("h", (s for s in samples for _ in range(3))).tobytes()

def say_aloud(seconds=0.2, **marks):
    """Such samples into the microphone; their sha256 at 16 kHz. An utterance can
    include earlier sound from the ears' ring."""
    samples = speech(seconds, **marks)
    microphone.hear(at_48k(samples))
    return sidecar.hashlib.sha256(samples.tobytes()).hexdigest()

def load_ears(install):
    global ears
    ears = load("ears", EARS)
    ears.bytearray = Recorded
    if options.get("ears") == "mismatch":
        raise ears.EarsError(ears.WAKE_MODEL_MISMATCH)
    return ears.Ears(Third(), Hears(HIT), Hears(END)), ears.WAKE_MODEL_SHA256

def load_output(piper):
    sys.path.insert(0, os.path.join(os.path.dirname(piper), "lib"))
    return output

class Watched(sidecar.Sidecar):
    def __init__(self, *args):
        global it
        super().__init__(*args)
        it, self.turns, self.turned = self, 0, threading.Condition()
    def turn(self):
        super().turn()
        with self.turned:
            self.turns += 1
            self.turned.notify_all()
    def set_mute(self, mute):
        """The device's mute is this now, and the loop has seen it unless it is held."""
        microphone.mute = mute
        microphone.changed(True)
        if gate.passes.is_set() and not pause.waits:
            settle()

def settle():
    """Returns when the loop has finished a round that began after the call: the
    second one that ends after it."""
    with it.turned:
        for _ in range(2):
            after = it.turns
            it._waker()
            in_time(it.turned.wait_for(lambda: it.turns > after, 10), "a round of the loop")
    return True

def quiet(seconds, seed):
    """Quiet noise, 48 kHz, as a microphone gives it."""
    chance = random.Random(seed)
    samples = (round(chance.gauss(0, 33)) for _ in range(int(48000 * seconds)))
    return array.array("h", samples).tobytes()

def recording(name):
    with wave.open(os.path.join(options["fixtures"], name + ".wav")) as source:
        return source.readframes(source.getnframes())

def expected(data):
    """The utterances that ears.py by itself gives for the same sound."""
    listener, _ = sidecar.load_ears(options["lane"])
    got = (listener.feed(data[at : at + 1920]) for at in range(0, len(data), 1920))
    return [sidecar.hashlib.sha256(u).hexdigest() for u in got if u is not None]

def dead_socket(path):
    """A socket file that nobody listens on."""
    with socket.socket(socket.AF_UNIX) as made:
        made.bind(path)

def control():
    for line in sys.stdin:
        try:
            value = json.dumps(eval(line, globals()))
        except Exception as err:
            value = json.dumps({"raised": repr(err)})
        sys.stdout.write(value + "\\n")
        sys.stdout.flush()
    os._exit(0)

gate, output = Gate(), Output()
microphone = Microphone() if options.get("microphone", True) else None
if "standIn" in options:
    audio, microphone = ctypes.CDLL(options["standIn"]), Wired()
    number, text = ctypes.c_uint, ctypes.c_char_p
    for name, takes in {
        "plug": (number, text, ctypes.c_int, text, number, ctypes.c_double, number, ctypes.c_int),
        "unplug": (number,), "set_mute": (number, ctypes.c_int), "set_alive": (number, number),
        "set_rate": (number, ctypes.c_double), "set_streams": (number, number),
    }.items():
        getattr(audio, name).argtypes, getattr(audio, name).restype = takes, None
    audio.deliver.argtypes = audio.deliver_late.argtypes = (text, number)
    audio.listening.argtypes = (number,)
if "record" in options:
    def beside(name, load_beside=sidecar.load_beside):
        """microphone.py takes this account for root, and the stand-in for the libraries."""
        global microphone_py
        module = load_beside(name)
        if name == "microphone":
            microphone_py, module.RECORD_OWNER = module, os.getuid()
            for library in ("CoreAudio", "AudioToolbox", "AVFoundation", "objc"):
                module.LIBRARIES[library] = options.get("standIn", module.LIBRARIES[library])
        return module
    sidecar.load_beside = beside
sidecar.select, sidecar.load_output, sidecar.Sidecar = gate, load_output, Watched
if options.get("ears") != "real":
    sidecar.bytearray = Recorded
    sidecar.load_ears = load_ears
loads, loading = [], sidecar.load_ears  # one entry for each call of load_ears(), also one that fails
sidecar.load_ears = lambda install: loads.append(install) or loading(install)
threading.Thread(target=control, daemon=True).start()
threading.Timer(120, os._exit, (1,)).start()  # whatever hangs, this ends
sidecar.main(sys.argv[3:], None if "standIn" in options else microphone)
`;

// Piper's entry: 10 ms of sound. It notes when it started. "hold" waits for a
// file \`go\` beside it first, or the end of the sidecar; "fail" gives no sound.
const PIPER = `
import os, sys, time
here, sidecar = os.path.dirname(os.path.realpath(__file__)), os.getppid()
with open(os.path.join(here, "started"), "a") as out:
    out.write(str(time.time()) + "\\n")
text = sys.stdin.buffer.read().decode("utf-8")
while text.startswith("hold") and not os.path.exists(os.path.join(here, "go")):
    if os.getppid() != sidecar:
        sys.exit(1)
    time.sleep(0.005)
if text.startswith("fail"):
    sys.exit(5)
sys.stdout.buffer.write(b"\\1\\0" * 160)
`;

export async function until<T>(get: () => T | Promise<T>, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await get();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** What the speech-to-text server does with a connection: an answer after the
 *  whole sound, the same without the NUL that ends it (`cut`), `wait` for the
 *  test's reply(), `hang up`, or `deaf` (reads nothing). */
export type Manner =
  | { answer: string | Buffer }
  | { cut: string | Buffer }
  | "wait"
  | "hang up"
  | "deaf";

/** One connection that it got. */
export class Utterance {
  readonly parts: Buffer[] = [];
  whole = false;
  over = false;
  constructor(readonly conn: Socket) {
    conn.on("data", (part: Buffer) => this.parts.push(part));
    conn.on("end", () => {
      this.whole = true;
    });
    conn.on("close", () => {
      this.over = true;
    });
    conn.on("error", () => {});
  }
  get sound(): Buffer {
    return Buffer.concat(this.parts);
  }
  /** Gives the text and then `end`: the NUL that ends an answer, or nothing for one that is
   *  cut off. Resolves when it was handed over, or could not be: the sidecar may have hung up. */
  reply(text: string | Buffer, end = "\0"): Promise<void> {
    const answer = Buffer.concat([Buffer.from(text), Buffer.from(end)]);
    return new Promise((done) => this.conn.end(answer, () => done()));
  }
}

async function program(path: string, first: Manner) {
  const got: Utterance[] = [];
  const state = { manner: first, got };
  const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (conn) => {
    const { manner } = state;
    const utterance = new Utterance(conn);
    got.push(utterance);
    if (manner === "hang up") conn.destroy();
    else if (manner === "deaf") conn.pause();
    else {
      conn.resume();
      if (manner !== "wait") {
        const [text, end] = "cut" in manner ? [manner.cut, ""] : [manner.answer, "\0"];
        conn.on("end", () => void utterance.reply(text, end));
      }
    }
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(path, done));
  return state;
}

// A server that runs the real program for each connection, as launchd will: under
// its profile, with the connection as its stdin and stdout.
const SERVER = `
import socket, subprocess, sys
server = socket.socket(socket.AF_UNIX)
server.bind(sys.argv[1])
server.listen()
print("ready", flush=True)
while True:
    conn, _ = server.accept()
    with conn:
        subprocess.run(sys.argv[2:], stdin=conn, stdout=conn)
`;

async function realProgram(path: string, { program, model }: { program: string; model: string }) {
  const profile = ["-f", join(SIDECAR, "../reachy-stt.sb")];
  const values = ["-D", `STT_PROGRAM=${program}`, "-D", `STT_MODEL=${model}`];
  const command = ["/usr/bin/sandbox-exec", ...profile, ...values, program, model];
  const proc = spawn(PYTHON, ["-I", "-c", SERVER, path, ...command], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  procs.push(proc);
  let said = "";
  proc.stdout?.on("data", (b: Buffer) => {
    said += b.toString();
  });
  await until(() => said, "the speech-to-text server");
}

export interface Options {
  /** The built speech-to-text program and its model, in place of the server here. */
  stt?: { program: string; model: string };
  manner?: Manner;
  capture?: boolean;
  mute?: "absent" | "unknown";
  /** `mismatch`: loading fails with the error for a wake word model whose tensors are
   *  not the recorded ones; `real`: ears.py with its packages. */
  ears?: "mismatch" | "real";
  microphone?: boolean;
  /** The library in place of CoreAudio: the real microphone.py runs against it. */
  standIn?: string;
  /** What --microphone names; without it the command has no such argument. */
  record?: string;
  /** The file in the test's folder that --stt-socket names, if not the server's socket. */
  socket?: string;
  noModel?: boolean;
  lane?: string;
}

/** A started sidecar, its speech-to-text server, and the means to look into it. */
export async function start(options: Options = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rv-listen-")));
  scratch.push(base);
  const at = (name: string) => join(base, name);
  mkdirSync(at("work"), { mode: 0o700 });
  mkdirSync(at("tts"));
  writeFileSync(at("tts/piper"), PIPER);
  writeFileSync(at("tts/voice"), "a voice");
  writeFileSync(at("tts/voice.json"), JSON.stringify({ audio: { sample_rate: 16000 } }));
  writeFileSync(at("stt.bin"), "a speech-to-text model");
  const voice = options.lane === undefined ? at("tts/voice") : join(options.lane, "voice.onnx");
  if (options.stt) await realProgram(at("stt.sock"), options.stt);
  const standIn = options.stt ? "unused.sock" : "stt.sock";
  const stt = await program(at(standIn), options.manner ?? { answer: "what time is it" });
  const args = [
    ...["--socket", at("s.sock"), "--work-dir", at("work")],
    ...["--piper", options.lane === undefined ? at("tts/piper") : join(options.lane, "piper")],
    ...["--piper-model", voice, "--piper-model-sha256", sha256(readFileSync(voice))],
    ...["--device-mute", options.mute ?? "absent"],
    ...["--stt-socket", at(options.socket ?? "stt.sock")],
    ...["--stt-model", options.stt?.model ?? at(options.noModel ? "none.bin" : "stt.bin")],
  ];
  if (options.record !== undefined) {
    writeFileSync(at("microphone.record"), options.record);
    args.push("--microphone", at("microphone.record"));
  }
  const given = JSON.stringify({ ...options, fixtures: FIXTURES });
  const proc = spawn(PYTHON, ["-I", "-c", CHILD, SIDECAR, given, ...args], {
    cwd: base,
    env: { PATH: "/usr/bin:/bin", HOME: base, TMPDIR: base },
    stdio: ["pipe", "pipe", "pipe"],
  });
  procs.push(proc);
  let log = "";
  proc.stderr?.on("data", (b: Buffer) => {
    log += b.toString();
  });
  const answers: string[] = [];
  let rest = "";
  proc.stdout?.on("data", (b: Buffer) => {
    rest += b.toString();
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    answers.push(...lines);
  });
  let asked = 0;
  /** The value of a Python expression in the child. */
  const run = async (expression: string) => {
    const mine = asked++;
    proc.stdin?.write(`${expression}\n`);
    const value = JSON.parse(await until(() => answers[mine], expression));
    if (value?.raised !== undefined) throw new Error(`${expression}: ${value.raised}`);
    return value;
  };
  await until(() => log.includes("reachy-voice: listening"), `the start\n${log}`);
  return { at, stt, run, log: () => log, proc };
}
export type Started = Awaited<ReturnType<typeof start>>;

/** bob's end of a connection: it sends `configure` and hands on every line. */
export async function connect(
  sc: Started,
  { capture, generation, reads }: { capture: boolean; generation: number; reads: boolean },
  onLine: (line: string) => void,
) {
  const conn = createConnection(sc.at("s.sock"));
  await new Promise<void>((done, reject) => {
    conn.once("error", reject);
    conn.once("connect", done);
  });
  conn.on("error", () => {});
  if (!reads) conn.pause();
  let rest = "";
  conn.on("data", (chunk: Buffer) => {
    rest += chunk.toString();
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  });
  const send = (command: string, args: Record<string, unknown> = {}) =>
    new Promise<void>((done) => conn.write(`${JSON.stringify({ command, args })}\n`, () => done()));
  const configure = (next: number, asks = capture) =>
    send("configure", {
      protocol: "reachy-voice/2",
      profile: "voice",
      wakeName: "jarvis",
      generation: next,
      capture: asks,
    });
  /** Gives the line's playback id. */
  const say = async (text: string) => {
    const playbackId = `play_${randomUUID()}`;
    await send("say", { text, playbackId });
    return playbackId;
  };
  await configure(generation);
  return { conn, send, configure, say };
}

/** Opens the gate and waits for a whole round of the loop that begins after that. */
export const settled = (sc: Started) => sc.run("gate.passes.set() or settle()");
