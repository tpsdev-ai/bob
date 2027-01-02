#!/usr/bin/env python3
"""reachy-voice sidecar, V1 "mouth" (bob#356).

The voice-profile sidecar: it speaks, and it does nothing else. It has NO
microphone code at all — no capture, no wake model, no speech-to-text — so its
health reports mode "off". It is UNTRUSTED by design (bob#180 §3.2): it runs as
its own unprivileged OS user under the deny-default sandbox profile beside it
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
     (what --device-mute says; the hardware switch is not read) and ok (the
     mouth's status); then its ears part: capture false whatever bob asked
     (this sidecar has no ears, so bob refuses capture-on ears and the mouth
     continues), its wake mode ("off"), trainedPhrase/modelHash (null) and
     ears {state "off", code null, sttModelHash null}.
  3. after that: `say` {text, playbackId} speaks one line; `state` and `health`
     answer with the current health line; another `configure` re-configures.
     For a `say` whose playbackId is valid, a capture-on connection gets
     `playback` lines as long as it stands: `started` before the first write to the output,
     then one `ended` (the output stopped and closed without an error) or
     `failed`; a line can fail then without having sounded. A `say` that is
     refused, muted or fails before `started` gets its `failed` alone. A
     capture-off connection sends none. Logs keep a digest of the id.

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
  - Nothing captured: this process never opens an input device.
  - Speech files an earlier version left in --work-dir (tts-*) are removed at
    startup; a sidecar that cannot remove them refuses to start.

Logs are content-free, including event names, a DIGEST of the playback id (the id is
sender-chosen, so it is never logged verbatim), and error CLASSES — never the
spoken text, never a path inside an artifact. Core dumps are disabled.

Usage (normally via the operator's launcher; see RUNBOOK.md):
  sidecar.py --socket PATH --work-dir PATH --piper PATH --piper-model PATH
             --piper-model-sha256 HEX [--device-mute unknown|absent]
             [--socket-mode 0660]

Python 3.9+: the standard library, and sounddevice from the Piper install.
"""

import argparse
import hashlib
import importlib.machinery
import importlib.util
import json
import os
import re
import resource
import select
import shutil
import socket
import stat
import subprocess
import sys
import time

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

    def speak(self, text, playback_id, report):
        tag = digest(playback_id)

        def failed(event, **fields):
            log(event, playback=tag, **fields)
            report("failed")

        try:
            pcm, refused = self.synthesize(text)
        except subprocess.TimeoutExpired:
            failed("say.timeout")
            return
        except OSError as err:
            failed("say.error", error=type(err).__name__)
            return
        if refused:
            failed(refused)
            return
        if not pcm:
            failed("say.synth_empty")
            return
        if len(pcm) % SAMPLE_BYTES:
            failed("say.synth_misaligned")
            return
        # Not a with-block: sounddevice's __enter__ starts the stream, and a
        # start that raises skips __exit__, which would leave the native stream
        # open. Once the stream is constructed, close() is called in every case,
        # including after start(), write() or stop() raises. Both stop() and
        # close() hide the output's errors unless told not to.
        try:
            stream = self.output.RawOutputStream(samplerate=self.rate, channels=1, dtype="int16")
            try:
                stream.start()
                report("started")  # before the first write, which can fail
                stream.write(pcm)
                stream.stop(ignore_errors=False)  # plays out what the stream accepted
            finally:
                stream.close(ignore_errors=False)
        except Exception as err:  # sounddevice raises PortAudioError and others
            failed("say.play_failed", error=type(err).__name__)
            return
        # The output stopped and closed without an error.
        log("say.spoken", playback=tag)
        report("ended")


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


class Session:
    """One bob connection: the handshake, then commands."""

    # This sidecar has no ears, so a connection never takes capture; part 3
    # sets this on the connection whose qualification turns capture on.
    capture = False

    def __init__(self, conn, mouth, device_muted):
        self.conn = conn
        self.mouth = mouth
        self.device_muted = device_muted
        self.configured = None  # {wakeName, generation} once bob configured us

    def send(self, obj):
        self.conn.sendall((json.dumps(obj, separators=(",", ":")) + "\n").encode("utf-8"))

    def playback_reporter(self, playback_id):
        """A reporter for this say, bound to THIS connection."""

        def report(phase):
            if not self.capture:
                return
            self.send({"type": "playback", "playbackId": playback_id, "phase": phase})

        return report

    def health(self):
        return {
            "type": "health",
            "protocol": PROTOCOL,
            "version": SIDECAR_VERSION,
            "profile": PROFILE,
            "generation": self.configured["generation"],
            "wakeName": self.configured["wakeName"],
            "muted": self.device_muted,
            # The mouth's status: no speech file exists to leave behind.
            "ok": True,
            # The ears part: none here, so capture is reported off.
            "capture": self.capture,
            "mode": "off",
            "trainedPhrase": None,
            "modelHash": None,
            "ears": {"state": "off", "code": None, "sttModelHash": None},
        }

    def handle(self, cmd):
        if not isinstance(cmd, dict):
            return
        name = cmd.get("command")
        args = cmd.get("args")
        if not isinstance(args, dict):
            args = {}
        if name == "configure":
            gen = args.get("generation")
            wake = args.get("wakeName")
            if (
                args.get("protocol") == PROTOCOL
                and isinstance(args.get("capture"), bool)
                and isinstance(gen, int)
                and not isinstance(gen, bool)
                and gen >= 1
                and isinstance(wake, str)
                and 2 <= len(wake) <= 32
                and WAKE_NAME.match(wake)
            ):
                # The profile bob asked for is NOT adopted: the health line
                # reports this sidecar's own hardware, and bob compares.
                self.configured = {"wakeName": wake, "generation": gen}
                log("configured", generation=gen)
                self.send(self.health())
            else:
                log("configure.refused")
            return
        if self.configured is None:
            log("command.before_configure")
            return
        if name in ("state", "health"):
            self.send(self.health())
            return
        if name == "say":
            text = args.get("text")
            playback_id = args.get("playbackId")
            # The id first: a say without a valid one sends no report.
            if not isinstance(playback_id, str) or not PLAYBACK_ID.match(playback_id):
                log("say.refused", reason="playbackId")
                return
            tag = digest(playback_id)
            report = self.playback_reporter(playback_id)
            if set(args.keys()) != {"text", "playbackId"}:
                log("say.refused", playback=tag, reason="fields")
                report("failed")
                return
            if (
                not isinstance(text, str)
                or not (1 <= len(text) <= MAX_TEXT_CHARS)
                or "\r" in text
                or "\n" in text
                or LONE_SURROGATE.search(text)
            ):
                log("say.refused", playback=tag, reason="text")
                report("failed")
                return
            if self.device_muted:
                log("say.muted", playback=tag)
                report("failed")
                return
            self.mouth.speak(text, playback_id, report)
            return
        log("command.unsupported")

    def serve(self):
        buf = b""
        discarding = False
        while True:
            try:
                chunk = self.conn.recv(4096)
            except OSError:
                return
            if not chunk:
                return
            buf += chunk
            while True:
                nl = buf.find(b"\n")
                if nl == -1:
                    if len(buf) > MAX_LINE_BYTES:
                        buf = b""
                        discarding = True
                    break
                line, buf = buf[:nl], buf[nl + 1 :]
                if discarding:
                    discarding = False
                    continue
                if len(line) > MAX_LINE_BYTES or not line.strip():
                    continue
                try:
                    cmd = json.loads(line)
                except ValueError:
                    log("command.malformed")
                    continue
                try:
                    self.handle(cmd)
                except OSError as err:
                    log("send.failed", error=type(err).__name__)
                    return


def main(argv=None):
    ap = argparse.ArgumentParser(description="reachy-voice V1 mouth sidecar")
    ap.add_argument("--socket", required=True)
    ap.add_argument("--work-dir", required=True)
    ap.add_argument("--piper", required=True)
    ap.add_argument("--piper-model", required=True)
    ap.add_argument("--piper-model-sha256", required=True)
    ap.add_argument(
        "--device-mute",
        choices=("unknown", "absent"),
        default="unknown",
        help="unknown: the hardware mute cannot be read, so report muted (fail closed); "
        "absent: report unmuted — V1 does not read the speakerphone's microphone or its "
        "mute switch at all (mouth only)",
    )
    ap.add_argument("--socket-mode", default="0660")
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
    device_muted = opts.device_mute != "absent"

    if os.path.lexists(opts.socket):
        os.unlink(opts.socket)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(opts.socket)
    os.chmod(opts.socket, int(opts.socket_mode, 8))
    server.listen(1)
    log("listening", version=SIDECAR_VERSION, profile=PROFILE, muted=device_muted)
    try:
        while True:
            conn, _ = server.accept()
            log("connected")
            try:
                Session(conn, mouth, device_muted).serve()
            finally:
                conn.close()
                log("disconnected")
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
