#!/usr/bin/env python3
"""reachy-voice sidecar (bob#356): it speaks, and with capture on it can listen.

The voice-profile sidecar. It opens the microphone only for a client that asks
for capture; bob asks for none yet. The device is the one that the record
--microphone names (microphone.py); without it the ears report
VOICE_DEVICE_UNAVAILABLE.
The sidecar is UNTRUSTED by design (bob#180 §3.2): it runs as its own
unprivileged OS user under the deny-default sandbox profile beside it
(reachy-voice.sb), and it listens on one UNIX socket. bob applies its policy
and writes its audit record before each `say` it SENDS (`configure` and state
requests are not audited actions); this process cannot tell bob's commands
from another client's, so the socket's permissions (0660, group jarvis-voice)
are what keep other clients out.

Protocol (reachy-voice/2, one JSON object per line, bob -> sidecar commands
{"command": name, "args": {...}}, sidecar -> bob events {"type": ...}):
  1. bob connects and sends `configure` {protocol, profile, wakeName,
     generation, capture}. Until it does, every other command is ignored.
  2. the sidecar answers with a strict health line: its own version and device
     profile (never bob's), the wake name and generation bob pushed, its mute
     (with capture on and the device there, the device's own; else what
     --device-mute says) and ok (the mouth's status); then its ears part:
     capture as bob asked, the mode
     ("trained" with a loaded wake word model, else "off"), that model's
     trainedPhrase and modelHash (or null), and ears {state, code,
     sttModelHash} (see Sidecar). With capture off: "off" and null.
  3. after that: `say` {text, playbackId} speaks one line; `state` and `health`
     answer with the current health line; another `configure` re-configures.
     For a `say` whose playbackId is valid, a capture-on connection gets
     `playback` lines as long as it stands: `started`, which the loop sends after
     the speaker told it of the first write to come, so the sound can be first;
     then one `ended` (the output stopped and closed without an error) or
     `failed`; a line can fail then without having sounded. A `say` that is
     refused, muted or fails before `started` gets its `failed` alone. A
     capture-off connection sends none, and there the next command waits until
     the line has played. Logs keep a digest of the id.
  4. with capture on, a health line goes out when the ears' state, their code or
     the mute differs from the last one's, and a `transcript` line for an
     utterance whose text came in time and was not dropped (below).

Threads: the main one runs the loop (Sidecar.turn): bob's connection, the ears,
the connection to the speech-to-text program and the timers. Speaker's runs
Piper and the output. CoreAudio's copy a block into a queue, or count it when there
is no room, and wake the loop; while the input starts or stops they take nothing.
They overwrite each buffer, and put it back until the input stops. They also note that
something changed, and wake the loop.

Listening (capture on):
  - at each opening macOS's answer about the microphone counts. Refused: nothing
    opens, and the ears report VOICE_MIC_PERMISSION_REQUIRED. None yet: the input
    opens, with that code until sound comes: a block of the input, once it has
    started, with a sample that is not 0. Else the code until the device's first
    such block is VOICE_CAPTURE_INCONCLUSIVE, anew after the device was another one or
    gone, or capture was off. Class Sidecar says what comes before these codes;
  - the device and its mute are read before each opening, and when CoreAudio tells of
    a change: of the list of devices, or of this device's rate, input streams, life or
    mute. From then until the loop has read them no transcript begins to go out, no
    sound goes to the ears or to the speech-to-text program, and no input starts.
    What was heard is dropped and the input is closed when the device is another one
    or gone, and when its mute changed or it died, also if that is over by the time of
    the reading. Otherwise it goes on as before;
  - an input that can neither be stopped nor disposed of ends the sidecar
    (microphone.py), because the end of the process closes it;
  - ears.py beside this file turns sound into utterances, with its packages and
    the wake word model in the Piper install's lib and with the install's
    models/silero_vad.onnx. They are loaded at a `configure` that asks for
    capture, or later when the device comes. That needs the device, a socket file
    at --stt-socket at that time (whether anybody listens on it is not checked)
    and the digest of --stt-model from the startup;
  - an utterance goes to the socket --stt-socket, and its text comes back
    (stt.c). One at a time: one that ears.py gives while the connection for
    another one is open is dropped and counted. The program ends each answer with
    a NUL byte; an answer without it was cut off and gives no text. --stt-model is
    hashed at startup, for the health line;
  - an accepted `say`, a valid `configure`, the end of the connection and a loss
    (CoreAudio told of a change of the device's mute or life, or did not take a
    buffer back) drop what was heard before, once the loop handles them. Right
    before a transcript's first byte the loop looks whether a command waits to be
    read or a change has not been handled; if so, the transcript waits. A command
    that arrives after that look can cross it. A transcript that has begun can
    finish across a command or a change. Once the loop reads the end of the link,
    also when bob closed only its sending direction, it discards what is still to
    be sent; a transcript that has begun can finish before the loop reads that;
  - a change is handled at the loop's next round. Until then a `say` can still be
    accepted;
  - of the sound and the text, buffers that we own are overwritten; the copies
    that Python and the packages make are not.

Speech (local text-to-speech with Piper, played from memory):
  - the text is validated again here (one line, 1-500 characters, no half of a
    surrogate pair);
  - Piper is the entry script at --piper, run as sys.executable -I <--piper>
    --model M with --work-dir as its HOME and working directory; it reads the
    text on stdin and writes raw s16le mono PCM to stdout;
  - the sidecar reads that PCM into memory, refusing (nothing played) more
    than MAX_SPEECH_SECONDS of it at the voice's sample rate, and plays it
    with sounddevice on the default output device, at the rate the voice's
    config (M.json, audio.sample_rate) names, int16, one channel. No speech
    file is written; the sidecar creates its socket and writes its
    (content-free) log.
  - sounddevice is imported from the Piper install's lib (<--piper's real
    directory>/lib). After the import, the real paths of sounddevice, its cffi
    binding (_sounddevice, _cffi_backend, and cffi or _sounddevice_data when
    loaded) and the PortAudio library it loaded must all be under lib's real
    path, and that library's real path must be where its wheel bundles it
    (lib/_sounddevice_data/portaudio-binaries/libportaudio.dylib). Startup
    checks that path, not the bytes; install and the release check compare
    the bytes with portaudio.sha256. At startup an output stream is opened and closed at the voice's rate. Any of
    these failing refuses startup, as a model-hash mismatch does.
  - sounddevice opens no input: the microphone is microphone.py's.
  - Speech files an earlier version left in --work-dir (tts-*) are removed at
    startup; a sidecar that cannot remove them refuses to start.

Logs are content-free, including event names, a DIGEST of the playback id (the id is
sender-chosen, so it is never logged verbatim), and error CLASSES — never the
spoken text, never a path inside an artifact. Core dumps are disabled.

Usage (normally via the operator's launcher; see RUNBOOK.md):
  sidecar.py --socket PATH --work-dir PATH --piper PATH --piper-model PATH
             --piper-model-sha256 HEX [--device-mute unknown|absent]
             [--socket-mode 0660] [--stt-socket PATH] [--stt-model PATH]
             [--microphone PATH]

Python 3.9+: the standard library, sounddevice from the Piper install, and with
capture on what ears.py and microphone.py need.
"""

import argparse
import collections
import hashlib
import importlib.machinery
import importlib.util
import json
import os
import queue
import re
import resource
import select
import shutil
import socket
import stat
import subprocess
import sys
import threading
import time
import unicodedata

SIDECAR_VERSION = "0.2.0"
PROTOCOL = "reachy-voice/2"
PROFILE = "voice"  # the device profile: a speakerphone, no body (V1 drives only the speaker)
MAX_LINE_BYTES = 64 * 1024
WAKE_NAME = re.compile(r"^[a-z]+(?:[ -][a-z]+)*$")
PLAYBACK_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}\Z")
# Half of a surrogate pair: JSON can carry it, UTF-8 (Piper's stdin) cannot.
LONE_SURROGATE = re.compile(r"[\ud800-\udfff]")
SHA256 = re.compile(r"^[0-9a-f]{64}$")
TTS_DIR_PREFIX = "tts-"
SYNTH_TIMEOUT_S = 30
MAX_TEXT_CHARS = 500
# The most speech one say may produce: 0.25 s per character of the longest
# text. It bounds the PCM read from Piper.
MAX_SPEECH_SECONDS = MAX_TEXT_CHARS // 4
SAMPLE_BYTES = 2  # s16le, one channel
SAMPLE_RATES = range(8000, 48001)  # what the voice config may name
# The PortAudio library sounddevice's wheel bundles, under the Piper install's lib.
PORTAUDIO = os.path.join("_sounddevice_data", "portaudio-binaries", "libportaudio.dylib")
# The modules importing sounddevice always loads: it and its cffi binding.
OUTPUT_MODULES = ("sounddevice", "_sounddevice", "_cffi_backend")
# Loaded by some paths; each must come from lib too when it is.
OUTPUT_PACKAGES = ("cffi", "_sounddevice_data")
# Piper environment: inherited LANG, fixed PATH, work-directory HOME.
CHILD_ENV_KEYS = ("LANG",)
MAX_SAYS = 5  # the line that plays and those that wait, with capture on
MAX_UNSENT_BYTES = 256 * 1024  # what may still be to send; over it, we hang up on bob

# How a playback ended.
CERTAIN = "certain"  # close() returned and stop() did not raise, or the output never opened
UNCERTAIN = "uncertain"  # stop() raised, close() returned
STUCK = "stuck"  # close() raised: the sound may go on
TAIL_S = 0.5  # at least, from the end of a playback to the next open input

WAKE_PHRASE = "jarvis"  # bob's name for what ears.py's model hears
# The microphone's blocks, at most 500 ms each (ears.py takes no longer one).
MAX_BLOCK_BYTES = 48000
MAX_BLOCKS = 100  # blocks that wait for the loop; 2.0 s at 20 ms each
STT_DEADLINE_S = 5  # for one utterance: connect, send, read
MAX_ANSWER_BYTES = 4096  # as stt.c, without the NUL; no more characters than bob's schema takes

DEVICE_UNAVAILABLE = "VOICE_DEVICE_UNAVAILABLE"
MODEL_UNAVAILABLE = "VOICE_MODEL_UNAVAILABLE"
WAKE_MODEL_MISMATCH = "VOICE_WAKE_MODEL_MISMATCH"
MUTE_UNREADABLE = "VOICE_MUTE_UNREADABLE"
PLAYBACK_UNCERTAIN = "VOICE_PLAYBACK_UNCERTAIN"
PERMISSION_REQUIRED = "VOICE_MIC_PERMISSION_REQUIRED"
CAPTURE_INCONCLUSIVE = "VOICE_CAPTURE_INCONCLUSIVE"


def log(event, **fields):
    """Tries to write one content-free log line to stderr. No stderr, or an error of
    its write or flush, does not stop the sidecar; the line can be missing or come
    late. A stream that blocks holds up what follows, a report too."""
    parts = [event] + [f"{k}={v}" for k, v in sorted(fields.items())]
    try:
        sys.stderr.write("reachy-voice: " + " ".join(parts) + "\n")
        sys.stderr.flush()
    except Exception:  # refused, closed or absent
        pass


def digest(value):
    """A 16-hex sha256 tag for a sender-chosen value, logged instead of it.
    It hides the value from the log, not from a guess: a short or predictable
    id can be recovered by hashing candidates. bob can compute the same tag
    from the playback id it issued."""
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:16]


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def wipe(buffer):
    """Overwrites a bytearray with zeros, in place."""
    with memoryview(buffer) as view:
        view[:] = bytes(len(view))


def private_dir(path):
    """Create (or check) a 0700 directory owned by this user."""
    os.makedirs(path, mode=0o700, exist_ok=True)
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) != 0o700:
        raise SystemExit(f"reachy-voice: --work-dir must be a 0700 directory owned by uid {os.getuid()}")


class Mouth:
    """Piper -> PCM in memory -> the default output device."""

    def __init__(self, work_dir, piper, model, rate, output):
        self.work_dir = work_dir
        self.piper = piper
        self.model = model
        self.rate = rate
        self.output = output  # the sounddevice module
        self.max_pcm = MAX_SPEECH_SECONDS * rate * SAMPLE_BYTES
        self.env = {k: os.environ[k] for k in CHILD_ENV_KEYS if k in os.environ}
        self.env["PATH"] = "/usr/bin:/bin"
        self.env["HOME"] = work_dir

    def sweep(self):
        """Remove speech artifacts an earlier version left behind. Raises
        when one cannot be removed — the caller refuses to start."""
        for name in os.listdir(self.work_dir):
            if name.startswith(TTS_DIR_PREFIX):
                path = os.path.join(self.work_dir, name)
                shutil.rmtree(path)
                if os.path.lexists(path):
                    raise OSError("a stale speech artifact survived removal")

    def synthesize(self, text):
        """Piper's PCM for text and None, or None and a fixed refusal code.
        Raises subprocess.TimeoutExpired after SYNTH_TIMEOUT_S."""
        deadline = time.monotonic() + SYNTH_TIMEOUT_S
        proc = subprocess.Popen(
            [sys.executable, "-I", self.piper, "--model", self.model],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=self.env,
            cwd=self.work_dir,
        )
        try:
            try:
                proc.stdin.write(text.encode("utf-8"))
                proc.stdin.close()
            except BrokenPipeError:
                pass  # Piper exited without reading; its status says why
            chunks = []
            size = 0
            fd = proc.stdout.fileno()
            # Ends at end of output, past max_pcm bytes, or at the deadline.
            while True:
                left = deadline - time.monotonic()
                if left <= 0:
                    raise subprocess.TimeoutExpired(self.piper, SYNTH_TIMEOUT_S)
                if not select.select([fd], [], [], left)[0]:
                    continue
                chunk = os.read(fd, 1 << 16)
                if not chunk:
                    break
                size += len(chunk)
                if size > self.max_pcm:
                    return None, "say.synth_too_long"
                chunks.append(chunk)
            rc = proc.wait(timeout=max(0.0, deadline - time.monotonic()))
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            proc.stdout.close()
        if rc != 0:
            return None, "say.synth_failed"
        return b"".join(chunks), None

    def speak(self, text, playback_id, started):
        """Speaks one line and returns its last phase, `ended` or `failed`, with
        CERTAIN, UNCERTAIN or STUCK. Calls started() before the first write."""
        tag = digest(playback_id)

        def failed(event, end=CERTAIN, **fields):
            log(event, playback=tag, **fields)
            return "failed", end

        try:
            pcm, refused = self.synthesize(text)
        except subprocess.TimeoutExpired:
            return failed("say.timeout")
        except OSError as err:
            return failed("say.error", error=type(err).__name__)
        if refused:
            return failed(refused)
        if not pcm:
            return failed("say.synth_empty")
        if len(pcm) % SAMPLE_BYTES:
            return failed("say.synth_misaligned")
        # Not a with-block: sounddevice's __enter__ starts the stream, and a
        # start that raises skips __exit__, which would leave the native stream
        # open. Once the stream is constructed, close() is called in every case,
        # including after start(), write() or stop() raises. Both stop() and
        # close() hide the output's errors unless told not to.
        end = CERTAIN
        try:
            stream = self.output.RawOutputStream(samplerate=self.rate, channels=1, dtype="int16")
            try:
                stream.start()
                started()  # before the first write, which can fail
                stream.write(pcm)
                end = UNCERTAIN
                stream.stop(ignore_errors=False)  # plays out what the stream accepted
                end = CERTAIN
            finally:
                before_close, end = end, STUCK
                stream.close(ignore_errors=False)
                end = before_close
        except Exception as err:  # sounddevice raises PortAudioError and others
            return failed("say.play_failed", end, error=type(err).__name__)
        # The output stopped and closed without an error.
        log("say.spoken", playback=tag)
        return "ended", end


def voice_rate(model):
    """audio.sample_rate from the voice's config (MODEL.json), or None."""
    try:
        with open(model + ".json", encoding="utf-8") as fh:
            rate = json.load(fh)["audio"]["sample_rate"]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if isinstance(rate, int) and not isinstance(rate, bool) and rate in SAMPLE_RATES:
        return rate
    return None


def inside(path, root):
    """True when path is a string whose real path is under the real directory root."""
    return isinstance(path, str) and os.path.realpath(path).startswith(root + os.sep)


def load_output(piper):
    """sounddevice from the Piper install's lib, bound to the PortAudio library
    at the path its wheel bundles it at; None when it is missing, fails to
    import, when it or its cffi binding resolves outside lib's real path, or
    when the PortAudio library it loaded is not at that path. Only lib is searched for sounddevice itself."""
    lib = os.path.realpath(os.path.join(os.path.dirname(os.path.realpath(piper)), "lib"))
    spec = importlib.machinery.PathFinder.find_spec("sounddevice", [lib])
    if spec is None or spec.loader is None:
        return None
    sys.path.insert(0, lib)  # its own imports (its cffi binding) are looked up there first
    module = importlib.util.module_from_spec(spec)
    sys.modules["sounddevice"] = module
    try:
        spec.loader.exec_module(module)
    except Exception:  # an unloadable PortAudio raises OSError; a missing dependency ImportError
        return None
    # Where each module actually came from, by real path: a symlink in lib, or
    # a module found or already loaded elsewhere, is refused.
    for name in OUTPUT_MODULES:
        if not inside(getattr(sys.modules.get(name), "__file__", None), lib):
            return None
    for name, loaded in list(sys.modules.items()):
        if name.split(".")[0] in OUTPUT_PACKAGES and not inside(getattr(loaded, "__file__", None), lib):
            return None
    libname = getattr(module, "_libname", None)
    if not isinstance(libname, str) or os.path.realpath(libname) != os.path.join(lib, PORTAUDIO):
        return None
    return module


def model_sha256(path):
    """The sha256 of a model file; None without a path or a readable file."""
    try:
        return sha256_file(path) if path else None
    except OSError:
        return None


def load_beside(name):
    """The module in the file <name>.py beside this one."""
    path = os.path.join(os.path.dirname(os.path.realpath(__file__)), name + ".py")
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_microphone(record):
    """microphone.py's Microphone for this record; None without one, or when the
    file does not load: the mouth needs neither."""
    try:
        return load_beside("microphone").Microphone(record) if record else None
    except Exception as err:
        log("microphone.not_loaded", error=type(err).__name__)
        return None


def load_ears(install):
    """ears.py beside this file, with the packages and models of the Piper install
    (load_output put its lib first on sys.path). Returns the Ears and the sha256
    of the wake word model; raises an EarsError, or what an import raises."""
    ears = load_beside("ears")
    wake_word = ears.WakeWord(os.path.join(install, "lib"))
    end_of_speech = ears.EndOfSpeech(os.path.join(install, "models", "silero_vad.onnx"))
    return ears.Ears(ears.Downsampler(), wake_word, end_of_speech), wake_word.model_sha256


def one_line(text):
    """The text with each run of whitespace as one space, without the other
    control and format characters, and without spaces at its ends."""
    kept = (c for c in text if c.isspace() or unicodedata.category(c) not in ("Cc", "Cf"))
    return " ".join("".join(kept).split())


class Waker:
    """A pipe that ends the loop's select. Any thread may call this; it never waits."""

    def __init__(self):
        self.fd, self._write = os.pipe()
        os.set_blocking(self.fd, False)
        os.set_blocking(self._write, False)

    def __call__(self):
        try:
            os.write(self._write, b"\0")
        except BlockingIOError:
            pass  # full: the loop wakes up anyway

    def clear(self):
        try:
            while os.read(self.fd, 4096):
                pass
        except BlockingIOError:
            pass


class Speaker:
    """The mouth's thread. It speaks one line at a time, in arrival order. It calls
    started(link, id) before it tries to write a line's sound to the output, which
    can fail without a sound, and spoken(link, id, phase, end, time) once for every
    line, whatever became of it."""

    def __init__(self, mouth, started, spoken):
        self._mouth = mouth
        self._started = started
        self._spoken = spoken
        self._lines = queue.SimpleQueue()
        threading.Thread(target=self._run, daemon=True).start()

    def say(self, link, text, playback_id):
        self._lines.put((link, text, playback_id))

    def _run(self):
        while True:
            link, text, playback_id = self._lines.get()
            try:
                phase, end = self._mouth.speak(
                    text, playback_id, lambda: self._started(link, playback_id)
                )
            except Exception as err:  # whatever it is, the next line gets its turn
                log("say.error", playback=digest(playback_id), error=type(err).__name__)
                phase, end = "failed", CERTAIN
            self._spoken(link, playback_id, phase, end, time.monotonic())


class Input:
    """One opening of the microphone: a bounded queue of sound. The audio
    library's thread calls take(); everything else is the loop's."""

    def __init__(self, waker):
        self._waker = waker
        self._blocks = collections.deque()
        self._copying = threading.Lock()
        self._closed = False
        self.dropped = 0  # blocks for which there was no room, or too long ones

    def take(self, block):
        """Copies one block, 48 kHz and 16 bits, and wakes the loop. Never waits. The
        block is a bytes-like object whose len() is its bytes."""
        if not self._copying.acquire(blocking=False):
            return  # the loop closes it now
        try:
            if self._closed:
                return
            if len(self._blocks) < MAX_BLOCKS and len(block) <= MAX_BLOCK_BYTES:
                self._blocks.append(bytearray(block))
            else:
                self.dropped += 1
        finally:
            self._copying.release()
        self._waker()

    def waiting(self):
        return len(self._blocks)

    def pop(self):
        """The oldest block, or None. The caller overwrites it."""
        try:
            return self._blocks.popleft()
        except IndexError:
            return None

    def close(self):
        """Takes nothing any more, and overwrites what waits; a copy that take() is
        making is finished first."""
        with self._copying:
            self._closed = True
        while True:
            block = self.pop()
            if block is None:
                return
            wipe(block)


def hang_up(conn):
    """Closes a connection. Python has let go of it even when close() raises."""
    try:
        conn.close()
    except OSError as err:
        log("close.failed", error=type(err).__name__)


class NoText(Exception):
    """An utterance that gave no text; the name of its counter."""


class Transcription:
    """One utterance and its connection to the speech-to-text program: the sound
    goes out, then the text comes back. No call waits."""

    def __init__(self, path, sound):
        self.began = time.monotonic()
        self.deadline = self.began + STT_DEADLINE_S
        self.sending = True
        self._sound = sound
        self._sent = 0
        self._answer = bytearray(MAX_ANSWER_BYTES + 2)  # the NUL, and one more to notice it
        self._length = 0
        self.conn = None
        try:
            self.conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.conn.setblocking(False)
            self.conn.connect(path)
        except OSError:
            self.close()
            raise NoText("stt_unreachable") from None

    def step(self, changes):
        """Sends or reads what the connection takes or has; while one of the changes
        waits it sends nothing. None while it goes on, then the text; raises NoText."""
        try:
            if self.sending:
                with changes.lock, memoryview(self._sound) as sound:
                    if changes.waiting:
                        return None
                    self._sent += self.conn.send(sound[self._sent :])
                if self._sent == len(self._sound):
                    wipe(self._sound)
                    self.sending = False
                    self.conn.shutdown(socket.SHUT_WR)
                return None
            with memoryview(self._answer) as answer:
                got = self.conn.recv_into(answer[self._length :])
        except BlockingIOError:
            return None
        except OSError:
            raise NoText("stt_broken") from None
        self._length += got
        if self._length > MAX_ANSWER_BYTES + 1:
            raise NoText("stt_answer_too_long")
        if got:
            return None
        if self._length == 0 or self._answer[self._length - 1] != 0:
            raise NoText("stt_cut_off")
        try:
            with memoryview(self._answer) as answer:
                text = one_line(str(answer[: self._length - 1], "utf-8"))
        except UnicodeDecodeError:
            raise NoText("stt_not_utf8") from None
        if not text:
            raise NoText("stt_empty")
        return text

    def close(self):
        """Overwrites both buffers and hangs up."""
        wipe(self._sound)
        wipe(self._answer)
        if self.conn is not None:
            hang_up(self.conn)


class Hearing:
    """Sound in, text out: the microphone, ears.py and the speech-to-text program.
    Only the loop calls this.

    The microphone is an object with four calls; each but leave() may raise:
      look(changed)  its device, as a value that no other device has, and the
                     device's mute: True, False, or None when it cannot be read.
                     Raises when there is no device. From then on any thread may
                     call changed(lost): look again, and with lost what was heard
                     until now does not count.
      leave()        the end of that.
      open(take, waits)  opens the input of that device; then any thread may call
                     take(block). Returns the code that holds until the first
                     sound, or None. When waits() says, right before the input
                     starts, that a changed() waits, it raises with the code None,
                     which is no fault. After an open that raises no input runs, and
                     close() is not called.
      close()        the end of that; it also raises what broke the input.
    open() and close() end the process when they can neither stop nor dispose of an input.

    `fault` stays until a configure, or until look() gives another device than
    before: there was no device, or no socket file of the program when it was looked
    for; the microphone did not open or close, or its input broke; ears.py did
    not load, or failed; no connection to the program could be made for an
    utterance. A --stt-model that could not be hashed at startup gives it again at
    each configure with capture on: that needs a restart.
    What goes wrong on a connection that was made ends with its utterance: an error
    of the connection, an answer that is cut off, empty, too long or not UTF-8, and
    the time limit."""

    def __init__(self, microphone, install, stt_socket, stt_sha256, waker):
        self.changes = Changes(waker)
        self._microphone = microphone
        self._install = install
        self._stt_socket = stt_socket
        self._waker = waker
        self._ears = None
        self._input = None
        self._text = None  # the Transcription that runs
        self._counts = collections.Counter()
        self._too_long = 0  # of the Ears' counter, what was counted here
        self._dropped = 0  # of the Input's counter, what was counted here
        self.stt_sha256 = stt_sha256
        self.wake_sha256 = None  # the loaded model's; None when none is loaded
        self.device = None  # what the microphone's look() gave
        self.mute = None  # that device's
        self.fault = None  # the code for which it does not listen
        self.silent = None  # the code until the device gives its first sound

    def _count(self, name, by=1):
        self._counts[name] += by
        log("ears." + name, count=self._counts[name])

    def _ears_failed(self, err):
        """A package or model of ears.py did not load, or ears.py failed. They are
        loaded again at a configure, or with another device, when prepare() gets that
        far."""
        code = getattr(err, "code", None)
        self.fault = WAKE_MODEL_MISMATCH if code == WAKE_MODEL_MISMATCH else MODEL_UNAVAILABLE
        self._ears = self.wake_sha256 = None
        log("ears.failed", error=type(err).__name__, code=self.fault)

    def _no_input(self, event, err):
        """The microphone raised: its code, or that there is no device."""
        reason = getattr(err, "reason", type(err).__name__)
        self.fault = getattr(err, "code", DEVICE_UNAVAILABLE)
        log(event, code=self.fault, reason=reason)

    def look(self):
        """Reads the microphone's device and its mute. True when it is another one
        than before, or gone: then the input is closed, and only sound shows again
        that the device works."""
        before, self.device, self.mute = self.device, None, None
        if self._microphone is not None:
            try:
                self.device, self.mute = self._microphone.look(self.changes.tell)
            except Exception as err:
                self._no_input("input.no_device", err)
        if self.device == before:
            return False
        self.drop()  # first: a fault that the closing finds is the old input's
        self.fault = None  # another try; prepare() says when there is no device
        self.silent = CAPTURE_INCONCLUSIVE
        return True

    def leave(self):
        """No client asks for capture any more: the device is forgotten, not watched."""
        self.device = self.mute = None
        if self._microphone is not None:
            self._microphone.leave()

    def prepare(self):
        """Loads ears.py with its packages and models, unless they are loaded, or sets
        the fault. One that is set stays. For a configure with capture on, and for
        another device after it."""
        if self.fault is not None:
            return
        if self.device is None:
            self.fault = DEVICE_UNAVAILABLE
        elif self.stt_sha256 is None or not self._stt_listens():
            self.fault = MODEL_UNAVAILABLE
        elif self._ears is None:
            try:
                self._ears, self.wake_sha256 = load_ears(self._install)
                self._too_long = 0
            except Exception as err:  # an EarsError, or an import's
                self._ears_failed(err)

    def _stt_listens(self):
        """Whether the path is a socket file. Nobody need listen on it: only connecting
        would tell, and that could start the program."""
        try:
            return stat.S_ISSOCK(os.lstat(self._stt_socket or "").st_mode)
        except OSError:
            return False

    def is_open(self):
        return self._input is not None

    def open(self):
        """Opens the input, with nothing in any buffer; not when a change comes before
        its start."""
        self._input = Input(self._waker)
        self._dropped = 0
        try:
            silent = self._microphone.open(self._input.take, lambda: self.changes.waiting)
        except Exception as err:
            self._input.close()
            self._count_dropped()  # as in drop()
            self._input = None
            self._no_input("input.open_failed", err)
            return
        if self.silent is not None or silent == PERMISSION_REQUIRED:
            self.silent = silent

    def drop(self):
        """Closes the input, overwrites our buffers and hangs up on the program:
        step() gives no text of anything heard before this."""
        if self._input is not None:
            self._input.close()
            self._count_dropped()  # the input counts no more now
            self._input = None
            try:
                self._microphone.close()
            except Exception as err:
                self._no_input("input.failed", err)
            try:
                self._ears.stop()
            except Exception as err:  # the buffers are overwritten all the same
                self._ears_failed(err)
        self._hang_up()

    def _hang_up(self):
        if self._text is not None:
            self._text.close()
            self._text = None

    def feed(self):
        """Gives ears.py the blocks that wait now, and an utterance to the program.
        While a change waits, so do the blocks."""
        for _ in range(self._input.waiting() if self._input else 0):
            if self.changes.waiting:
                break
            block = self._input.pop()
            if self.silent is not None:
                if block.count(0) == len(block):
                    continue  # nothing but zeros, and not for the ears
                self.silent = None
                log("input.sound")
            try:
                utterance = self._ears.feed(block)
            except Exception as err:
                self.drop()
                self._ears_failed(err)
                return
            finally:
                wipe(block)
            if self._ears.too_long != self._too_long:
                self._too_long = self._ears.too_long
                self._count("utterances_too_long")
            if utterance is not None and not self._transcribe(utterance):
                return
        self._count_dropped()

    def _count_dropped(self):
        if self._input is not None and self._input.dropped != self._dropped:
            dropped = self._input.dropped
            self._count("blocks_dropped", dropped - self._dropped)
            self._dropped = dropped

    def _transcribe(self, utterance):
        """Starts one connection for the utterance. False when there is no program."""
        if self._text is not None:  # one at a time
            wipe(utterance)
            self._count("utterances_dropped")
            return True
        try:
            self._text = Transcription(self._stt_socket, utterance)
        except NoText as none:
            self._count(str(none))
            self.drop()
            self.fault = MODEL_UNAVAILABLE
            return False
        return True

    def waits_for(self):
        """The running connection's socket, whether it is to be written, and its
        deadline; three times None without one."""
        if self._text is None:
            return None, None, None
        return self._text.conn, self._text.sending, self._text.deadline

    def step(self, ready):
        """Moves the connection on when it is ready; gives the text once it is there."""
        if self._text is None:
            return None
        text = None
        try:
            # The time is looked at before the connection is used, and after it.
            if time.monotonic() < self._text.deadline and self._text.conn in ready:
                text = self._text.step(self.changes)
            if time.monotonic() >= self._text.deadline:
                raise NoText("stt_deadline")
            if text is None:
                return None
            log("ears.text", ms=round((time.monotonic() - self._text.began) * 1000))
        except NoText as none:
            self._count(str(none))
            text = None  # it can have come too late
        self._hang_up()
        return text


class Changes:
    """Whether CoreAudio told of a change for which the loop has not read the device
    again. Until then no transcript begins to go out and no sound goes to the
    speech-to-text program (both look at it under `lock`), the ears get none, and no
    input starts."""

    def __init__(self, waker):
        self.lock = threading.Lock()
        self.waiting = False
        self._lost = False  # what was heard before one of them does not count
        self._waker = waker

    def tell(self, lost):
        """The microphone's changed(), for any thread."""
        with self.lock:
            self.waiting = True
            self._lost = self._lost or lost
        self._waker()

    def take(self):
        """For the loop, right before it reads the device. Gives whether what was heard
        is lost."""
        with self.lock:
            lost, self.waiting, self._lost = self._lost, False, False
        return lost


class Link:
    """One bob connection: lines in, lines out. No call waits for bob."""

    def __init__(self, conn, changes):
        conn.setblocking(False)
        self.conn = conn
        self._changes = changes
        self.over = False  # bob is gone, or too much is still to send
        self.configured = None  # {wakeName, generation} once bob configured us
        self.capture = False  # as bob's last configure asked
        self.announced = None  # what the last health line said of ears and mute; None: one is due
        self._in = b""
        self._discarding = False
        self._out = collections.deque()  # [line, bytes sent, whether it is a transcript]

    def receive(self):
        """Reads once. At bob's end of the connection, it is over."""
        try:
            chunk = self.conn.recv(4096)
        except BlockingIOError:
            return
        except OSError:
            chunk = b""
        self._in += chunk
        if not chunk:
            self.over = True

    def next_line(self):
        """The next complete line, or None. A line over MAX_LINE_BYTES is skipped."""
        while True:
            line, newline, rest = self._in.partition(b"\n")
            if not newline:
                if len(line) > MAX_LINE_BYTES:
                    self._in = b""
                    self._discarding = True
                return None
            self._in = rest
            if self._discarding:
                self._discarding = False
            elif len(line) <= MAX_LINE_BYTES and line.strip():
                return line

    def send(self, obj, transcript=False):
        line = bytearray((json.dumps(obj, separators=(",", ":")) + "\n").encode("utf-8"))
        self._out.append([line, 0, transcript])
        self.flush()
        if sum(len(line) - sent for line, sent, _ in self._out) > MAX_UNSENT_BYTES:
            log("send.over_limit")
            self.over = True

    def unsent(self):
        return len(self._out)

    def _unread(self):
        """Whether a command, or bob's end, is there that the loop has not read."""
        if b"\n" in self._in:
            return True
        try:
            self.conn.recv(1, socket.MSG_PEEK)
        except BlockingIOError:
            return False
        except OSError:
            pass  # receive() finds it too
        return True

    def flush(self):
        """Sends what the connection takes now, and overwrites what is out. Right
        before a transcript's first byte it looks: while a change waits or a command
        waits to be read, the transcript and what is behind it wait, because
        either can drop it. A command that comes after that look can cross the
        transcript."""
        while self._out and not self.over:
            line, sent, transcript = self._out[0]
            if not transcript or sent:
                more = self._send_from(line, sent)
            else:
                with self._changes.lock:
                    if self._changes.waiting or self._unread():
                        return
                    more = self._send_from(line, 0)
            if not more:
                return
            sent += more
            self._out[0][1] = sent
            if sent == len(line):
                self._out.popleft()

    def _send_from(self, line, start):
        """Sends from there on, overwrites what went, and gives its length."""
        with memoryview(line) as view:
            try:
                sent = self.conn.send(view[start:])
            except BlockingIOError:
                return 0
            except OSError as err:
                log("send.failed", error=type(err).__name__)
                self.over = True
                return 0
            view[start : start + sent] = bytes(sent)
            return sent

    def forget(self):
        """Overwrites each transcript of which no byte is out, and never sends it."""
        for entry in list(self._out):
            line, sent, transcript = entry
            if transcript and not sent:
                wipe(line)
                self._out.remove(entry)

    def close(self):
        for line, _, _ in self._out:
            wipe(line)
        self._out.clear()
        hang_up(self.conn)


class Sidecar:
    """bob's connection, the mouth and the ears in one loop; turn() is one round of
    it. Only the thread that calls turn() touches the ears, the connections and the
    state, except for what it shares: `_calls`, where the mouth's thread leaves the loop
    a call; and Hearing's Changes and Input, with the microphone's threads.

    Each `configure` that is accepted and each `state` has a health line of its own,
    before the next command is handled. It can go out before the input opens: that can
    wait for the commands that are there. While a change waits (class Changes), bob gets
    no other health line, and such an answer waits for his next command or until the
    device was read once more.

    The ears' state is the first of these that applies; the loop tells bob of a
    change with a health line, when it gets to it:
      off        with capture off;
      error      with a code: a fault of Hearing, until a configure or another device
                 clears it; an output that did not close, for as long as the sidecar
                 runs; a mute that cannot be read, until a later reading gives one;
      playing    from the accepted `say` to 500 ms after the line's end. While no
                 line plays or waits, those 500 ms reflect the line that ended
                 last: an error when stopping its output raised. A later `say`
                 replaces that, also one whose synthesis fails;
      error      with the code that holds until the device gave sound
                 (Hearing.silent);
      listening.
    In the last two the input is open or about to open, unless the sidecar reports
    muted."""

    def __init__(self, server, mouth, mute, hearing, waker):
        self._server = server
        self._hearing = hearing
        self._waker = waker
        self._calls = collections.deque()  # what the mouth's thread left for the loop
        self._speaker = Speaker(mouth, self._later(self._started), self._later(self._spoken))
        self._mute = mute  # True or False; None: it cannot be read, so muted
        self._mute_without = mute  # without a device that is watched
        self._link = None
        self._looked = False  # whether this round has read the device
        self._says = 0  # accepted lines of which the loop has not handled the end
        self._tail_until = None
        self._end = CERTAIN  # the last playback's; STUCK stays

    @property
    def muted(self):
        return self._mute is not False

    def _later(self, method):
        """A function for other threads: the loop makes the call."""

        def call(*args):
            self._calls.append((method, args))
            self._waker()

        return call

    def turn(self):
        """Waits until there is something to do, and does it. The device is read again
        once for the changes that wait; one that comes later is for the next round, and
        this round still serves bob."""
        readable, writable = self._wait()
        self._waker.clear()
        self._looked = False
        for _ in range(len(self._calls)):  # what one of them leaves is for the next round
            method, args = self._calls.popleft()
            method(*args)
        if self._hearing.changes.waiting:
            self._look_again()
        self._serve(readable, writable)
        if self._tail_until is not None and time.monotonic() >= self._tail_until:
            self._tail_until = None
        text = self._hearing.step(readable + writable)
        if text is not None:
            now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            line = {"type": "transcript", "text": text, "ts": now, "wakeHeard": True}
            self._link.send(line, transcript=True)
        self._hearing.feed()
        self._settle()
        self._end_link_if_over()

    def _wait(self):
        reads, writes = [self._waker.fd], []
        if self._link is None:
            reads.append(self._server)
        else:
            if not self._held():
                reads.append(self._link.conn)
            if self._link.unsent():
                writes.append(self._link.conn)
        conn, sending, deadline = self._hearing.waits_for()
        if conn is not None:
            (writes if sending else reads).append(conn)
        times = [at for at in (deadline, self._tail_until) if at is not None]
        left = max(0, min(times) - time.monotonic()) if times else None
        readable, writable, _ = select.select(reads, writes, [], left)
        return readable, writable

    def _held(self):
        """With capture off, bob's next command waits until the line has played."""
        link = self._link
        return link.configured is not None and not link.capture and self._says > 0

    def _serve(self, readable, writable):
        """Takes a new connection, or bob's commands."""
        if self._server in readable:
            try:
                conn, _ = self._server.accept()
            except (BlockingIOError, ConnectionAbortedError):
                return  # it was gone again
            log("connected")
            self._link = Link(conn, self._hearing.changes)
        if self._link is None:
            return
        if self._link.conn in readable:
            self._link.receive()
        while not self._held():
            line = self._link.next_line()
            if line is None:
                break
            try:
                cmd = json.loads(line)
            except ValueError:
                log("command.malformed")
                continue
            self._command(cmd)
        if self._link.conn in writable:
            self._link.flush()
        self._end_link_if_over()

    def _end_link_if_over(self):
        if self._link is not None and self._link.over:
            self._drop_heard()
            self._leave()
            self._link.close()
            self._link = None
            log("disconnected")

    def _drop_heard(self):
        """No transcript of anything heard until now begins to go out after this."""
        self._hearing.drop()
        self._link.forget()

    def _settle(self):
        """Opens the input when it may be open, and tells bob what changed or what he
        asked for; while a change waits, the next round does both."""
        if self._link is None or self._link.configured is None:
            return
        if self._may_open() and not self._looked:
            self._look()  # the device can have become another since the last time
        if self._may_open():
            self._hearing.open()
        if self._hearing.changes.waiting:
            return
        if self._link.announced != (self._ears_state(), self.muted):
            self._send_health()

    def _answer(self):
        """The health line that is due, without waiting for the input to open."""
        if self._link is not None and self._link.configured and self._link.announced is None:
            self._send_health()

    def _may_open(self):
        return (
            self._closed_for() is None
            and not self.muted
            and not self._hearing.is_open()
            and not self._hearing.changes.waiting
        )

    def _ears_state(self):
        """The ears' state and code."""
        closed = self._closed_for()
        if closed is not None:
            return closed
        silent = self._hearing.silent
        return ("listening", None) if silent is None else ("error", silent)

    def _closed_for(self):
        """The state and code for which the input is closed. None: it is open or may be
        opened, but for a mute."""
        if not self._link.capture:
            return "off", None
        if self._hearing.fault is not None:
            return "error", self._hearing.fault
        if self._end == STUCK:
            return "error", PLAYBACK_UNCERTAIN
        if self._mute is None:
            return "error", MUTE_UNREADABLE
        if self._says:
            return "playing", None
        if self._tail_until is not None:
            return ("error", PLAYBACK_UNCERTAIN) if self._end == UNCERTAIN else ("playing", None)
        return None

    def _send_health(self):
        link = self._link
        state, code = self._ears_state()
        wake_sha256 = self._hearing.wake_sha256 if link.capture else None
        trained = wake_sha256 is not None
        link.announced = ((state, code), self.muted)
        link.send(
            {
                "type": "health",
                "protocol": PROTOCOL,
                "version": SIDECAR_VERSION,
                "profile": PROFILE,
                "generation": link.configured["generation"],
                "wakeName": link.configured["wakeName"],
                "muted": self.muted,
                # The mouth's status: no speech file exists to leave behind.
                "ok": True,
                "capture": link.capture,
                "mode": "trained" if trained else "off",
                "trainedPhrase": WAKE_PHRASE if trained else None,
                "modelHash": wake_sha256,
                "ears": {
                    "state": state,
                    "code": code,
                    "sttModelHash": self._hearing.stt_sha256 if link.capture else None,
                },
            }
        )

    def _report(self, link, playback_id, phase):
        """A playback line, on the connection that the say came on."""
        if link is self._link and link.capture:
            link.send({"type": "playback", "playbackId": playback_id, "phase": phase})

    def _started(self, link, playback_id):
        self._report(link, playback_id, "started")

    def _spoken(self, link, playback_id, phase, end, at):
        self._report(link, playback_id, phase)
        self._says -= 1
        self._tail_until = at + TAIL_S
        if self._end != STUCK:
            self._end = end

    def _look(self, configured=False):
        """Reads the microphone's device and its mute. When neither is different, the
        input stays as it is: opening it can change the list of devices."""
        if self._link is None or not self._link.capture:
            return  # what CoreAudio said came late
        self._looked = True
        another = self._hearing.look()
        mute = self._hearing.mute if self._hearing.device is not None else self._mute_without
        if another or mute is not self._mute:
            self._drop_heard()
        self._mute = mute
        if another or configured:
            self._hearing.prepare()

    def _look_again(self):
        """For the changes that wait. When another one has come meanwhile, bob's answer
        does not wait for that one too."""
        if self._hearing.changes.take() and self._link is not None:
            self._drop_heard()
        self._look()
        if self._hearing.changes.waiting:
            self._answer()

    def _leave(self):
        """Without capture the device is not read, nor its mute."""
        self._hearing.leave()
        self._mute = self._mute_without

    def _command(self, cmd):
        self._answer()  # to the command before this one
        if not isinstance(cmd, dict):
            return
        name = cmd.get("command")
        args = cmd.get("args")
        if not isinstance(args, dict):
            args = {}
        if name == "configure":
            self._configure(args)
        elif self._link.configured is None:
            log("command.before_configure")
        elif name in ("state", "health"):
            self._settle()
            self._link.announced = None
            self._settle()  # which answers now, or after the change that waits
        elif name == "say":
            self._say(args)
        else:
            log("command.unsupported")

    def _configure(self, args):
        gen = args.get("generation")
        wake = args.get("wakeName")
        if not (
            args.get("protocol") == PROTOCOL
            and isinstance(args.get("capture"), bool)
            and isinstance(gen, int)
            and not isinstance(gen, bool)
            and gen >= 1
            and isinstance(wake, str)
            and 2 <= len(wake) <= 32
            and WAKE_NAME.match(wake)
        ):
            log("configure.refused")
            return
        # The profile bob asked for is NOT adopted: the health line
        # reports this sidecar's own hardware, and bob compares.
        self._hearing.fault = None  # another try; a fault of the closing stays
        self._drop_heard()
        self._link.configured = {"wakeName": wake, "generation": gen}
        self._link.capture = args["capture"]
        self._link.announced = None
        log("configured", generation=gen)
        if self._link.capture:
            self._look(configured=True)
        else:
            self._leave()

    def _say(self, args):
        text = args.get("text")
        playback_id = args.get("playbackId")
        # The id first: a say without a valid one sends no report.
        if not isinstance(playback_id, str) or not PLAYBACK_ID.match(playback_id):
            log("say.refused", reason="playbackId")
            return
        refused = None
        if set(args.keys()) != {"text", "playbackId"}:
            refused = "say.refused", {"reason": "fields"}
        elif (
            not isinstance(text, str)
            or not (1 <= len(text) <= MAX_TEXT_CHARS)
            or "\r" in text
            or "\n" in text
            or LONE_SURROGATE.search(text)
        ):
            refused = "say.refused", {"reason": "text"}
        elif self.muted:
            refused = "say.muted", {}
        elif self._says >= MAX_SAYS:
            refused = "say.refused", {"reason": "waiting"}
        if refused is not None:
            event, fields = refused
            log(event, playback=digest(playback_id), **fields)
            self._report(self._link, playback_id, "failed")
            return
        # The input is closed before the synthesis starts.
        self._drop_heard()
        self._says += 1
        self._speaker.say(self._link, text, playback_id)


def main(argv=None, microphone=None):
    """Runs the sidecar. microphone: see Hearing; else the one of --microphone."""
    ap = argparse.ArgumentParser(description="reachy-voice sidecar")
    ap.add_argument("--socket", required=True)
    ap.add_argument("--work-dir", required=True)
    ap.add_argument("--piper", required=True)
    ap.add_argument("--piper-model", required=True)
    ap.add_argument("--piper-model-sha256", required=True)
    ap.add_argument(
        "--device-mute",
        choices=("unknown", "absent"),
        default="unknown",
        help="what holds while no device of --microphone is read: unknown: report muted "
        "(fail closed); absent: report unmuted",
    )
    ap.add_argument("--socket-mode", default="0660")
    ap.add_argument("--stt-socket", help="the socket of the speech-to-text program, for capture")
    ap.add_argument("--stt-model", help="that program's model file; its sha256 is reported to bob")
    ap.add_argument("--microphone", help="the record that names the microphone, for capture")
    opts = ap.parse_args(argv)

    # No core dumps: a crash must not write process memory (speech text) to disk.
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    # A bounded descriptor table: the sidecar needs a handful, and an inherited
    # "unlimited" soft limit makes every child spawn walk it.
    _soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    limit = 256 if hard == resource.RLIM_INFINITY else min(256, hard)
    resource.setrlimit(resource.RLIMIT_NOFILE, (limit, hard))
    os.umask(0o077)

    if not SHA256.match(opts.piper_model_sha256):
        raise SystemExit("reachy-voice: --piper-model-sha256 must be 64 lowercase hex characters")
    if not os.path.isabs(opts.work_dir):
        raise SystemExit("reachy-voice: --work-dir must be an absolute path")
    if not (os.path.isfile(opts.piper) and os.access(opts.piper, os.R_OK)):
        raise SystemExit("reachy-voice: --piper must be a readable file")
    if sha256_file(opts.piper_model) != opts.piper_model_sha256:
        raise SystemExit("reachy-voice: the Piper model does not match its pinned sha256")
    rate = voice_rate(opts.piper_model)
    if rate is None:
        raise SystemExit("reachy-voice: the voice config has no audio.sample_rate the sidecar can play")
    output = load_output(opts.piper)
    if output is None:
        raise SystemExit(
            "reachy-voice: sounddevice, its cffi binding or its PortAudio library is missing, failed to load, is outside the Piper install's lib, or is not at the wheel's bundled path"
        )
    try:
        output.RawOutputStream(samplerate=rate, channels=1, dtype="int16").close()
    except Exception:  # sounddevice raises PortAudioError and others
        raise SystemExit("reachy-voice: no output stream opens at the voice's sample rate; refusing to start") from None
    private_dir(opts.work_dir)

    mouth = Mouth(opts.work_dir, opts.piper, opts.piper_model, rate, output)
    try:
        mouth.sweep()
    except OSError:
        raise SystemExit("reachy-voice: a stale speech artifact cannot be removed; refusing to start")
    mute = False if opts.device_mute == "absent" else None
    waker = Waker()
    install = os.path.dirname(os.path.realpath(opts.piper))
    microphone = microphone or load_microphone(opts.microphone)
    hearing = Hearing(microphone, install, opts.stt_socket, model_sha256(opts.stt_model), waker)

    if os.path.lexists(opts.socket):
        os.unlink(opts.socket)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(opts.socket)
    os.chmod(opts.socket, int(opts.socket_mode, 8))
    server.listen(1)
    server.setblocking(False)
    sidecar = Sidecar(server, mouth, mute, hearing, waker)
    log("listening", version=SIDECAR_VERSION, profile=PROFILE, muted=sidecar.muted)
    try:
        while True:
            sidecar.turn()
    except KeyboardInterrupt:
        return 0
    finally:
        server.close()
        try:
            os.unlink(opts.socket)
        except OSError:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
