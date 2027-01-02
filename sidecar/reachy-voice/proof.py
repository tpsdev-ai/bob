#!/usr/bin/env python3
"""reachy-voice isolation proof entry point (bob#356 V1).

The ONE command the agent user may run as another user for the isolation
proofs, through a sudoers rule that names exactly this file and interpreter
(RUNBOOK step 2). The release-host check verifies
the installed copy's sha256 against the checkout. Nothing here runs a program
the caller chose outside the sandbox (bob#356 round 2):

  open <path>...            try to OPEN each path for reading and report the
                            errno (or OPENED); nothing is ever read. Any path.
  connect <socket>          try to connect to a UNIX socket, then close at once
                            without sending; report the errno. Any path.
  probe <tts_dir> <work_dir> <socket> <spec-json>
                            run THIS directory's egress probe UNDER this
                            directory's profile. Every spec field is checked
                            against a fixed whitelist (validate_spec): the one
                            executable is /usr/bin/true, the mach names and the
                            DNS socket are fixed, ports are integers aimed at
                            loopback by the probe itself.
                            There is NO unconfined probe: the controls run as the caller's
                            own user, without sudo.
  sidecar <tts_dir> <work_dir> <socket> <model_sha256> <socket_mode>
                            run THIS directory's sidecar under THIS directory's
                            profile, with a test's stand-in Piper and output
                            module in <tts_dir> (run confined, as the sidecar
                            runs Piper).
                            Both name stt.sock and stt-model beside <socket> as
                            the speech-to-text job's socket and model. Neither
                            names a microphone: the profile then refuses one.
  interp                    report the interpreter THIS process runs under:
                            sys.executable and its resolved path, the resolved
                            base prefix, the isolated flag, and every sys.path
                            entry (for [P7] to verify, as run through sudo).

The probe/sidecar paths are checked for a /private/tmp/rv- resolved prefix
before launch; this does not pin their ancestors. `open` and `connect` take
any path. The interpreter prefix and the sidecar directory are derived here.
Output: one JSON object on stdout.

Python 3.9+, standard library only.
"""

import json
import os
import socket
import sys

HERE = os.path.dirname(os.path.realpath(__file__))
SANDBOX_EXEC = "/usr/bin/sandbox-exec"
SCRATCH = "/private/tmp/rv-"


def scratch_path(value):
    real = os.path.realpath(value)
    if not real.startswith(SCRATCH):
        raise SystemExit(f"proof: {value!r} is not under {SCRATCH}")
    return real


def python_prefix():
    exe = os.path.realpath(sys.executable)
    return os.path.commonpath([exe, os.path.realpath(sys.base_prefix)])


def stt_paths(sock):
    """The speech-to-text job's socket and model file, beside the sidecar's socket."""
    here = os.path.dirname(sock)
    return os.path.join(here, "stt.sock"), os.path.join(here, "stt-model")


def profile_args(tts_dir, work_dir, sock):
    stt_sock, stt_model = stt_paths(sock)
    return [
        SANDBOX_EXEC,
        "-f",
        os.path.join(HERE, "reachy-voice.sb"),
        "-D",
        f"PYTHON_PREFIX={python_prefix()}",
        "-D",
        f"SIDECAR_DIR={HERE}",
        "-D",
        f"TTS_DIR={tts_dir}",
        "-D",
        f"WORK_DIR={work_dir}",
        "-D",
        f"SOCKET={sock}",
        "-D",
        f"STT_SOCKET={stt_sock}",
        "-D",
        f"STT_MODEL={stt_model}",
    ]


def cmd_open(paths):
    out = {}
    for p in paths:
        try:
            fd = os.open(p, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        except OSError as err:
            import errno as errno_mod

            out[p] = errno_mod.errorcode.get(err.errno, str(err.errno))
            continue
        os.close(fd)  # opened, never read
        out[p] = "OPENED"
    print(json.dumps(out))


def cmd_connect(path):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(3)
    try:
        s.connect(path)
        result = "CONNECTED"
    except OSError as err:
        import errno as errno_mod

        result = errno_mod.errorcode.get(err.errno, str(err.errno))
    finally:
        s.close()
    print(json.dumps({"connect": result}))


# The probe spec's whitelist (bob#356 round 2): every field the egress probe
# reads, and the only values it may carry.
PROBE_EXEC = "/usr/bin/true"
PROBE_DNS_SOCKET = "/var/run/mDNSResponder"
PROBE_MACH = (
    "com.apple.nsurlsessiond",
    "com.apple.dnssd.service",
    "com.apple.cfnetwork.cfnetworkagent",
    "com.apple.analyticsd",
)
PORT_FIELDS = ("tcp4", "tcp6", "udp4", "childTcp4")
PATH_FIELDS = ("unixOther", "readOutside", "writeOutside", "unixStt", "moveStt", "removeStt", "readModel")


def validate_spec(spec_json):
    """Refuse any probe spec outside the whitelist; return it re-serialized."""
    spec = json.loads(spec_json)
    if not isinstance(spec, dict):
        raise SystemExit("proof: the probe spec is a JSON object")
    for key, value in spec.items():
        if key in PORT_FIELDS:
            if not (isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 65535):
                raise SystemExit(f"proof: spec field {key} must be a port")
        elif key in PATH_FIELDS:
            if not isinstance(value, str):
                raise SystemExit(f"proof: spec field {key} must be a path")
            scratch_path(value)
        elif key == "listAudio":
            if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
                raise SystemExit("proof: spec field listAudio must be a list of paths")
            for v in value:
                scratch_path(v)
        elif key == "exec":
            if value != PROBE_EXEC:
                raise SystemExit(f"proof: spec field exec may only be {PROBE_EXEC}")
        elif key == "mdns":
            if value != PROBE_DNS_SOCKET:
                raise SystemExit(f"proof: spec field mdns may only be {PROBE_DNS_SOCKET}")
        elif key == "microphone":
            if value is not True:
                raise SystemExit("proof: spec field microphone may only be true")
        elif key == "mach":
            if not isinstance(value, list) or not all(v in PROBE_MACH for v in value):
                raise SystemExit("proof: spec field mach may only name the fixed services")
        else:
            raise SystemExit(f"proof: spec field {key} is not allowed")
    return json.dumps(spec)


def cmd_probe(tts_dir, work_dir, sock, spec):
    spec = validate_spec(spec)
    tts_dir, work_dir, sock = scratch_path(tts_dir), scratch_path(work_dir), scratch_path(sock)
    with open(os.path.join(HERE, "egress-probe.py"), encoding="utf-8") as fh:
        source = fh.read()
    argv = profile_args(tts_dir, work_dir, sock) + [
        os.path.realpath(sys.executable),
        "-I",
        "-c",
        source,
        spec,
    ]
    os.execv(argv[0], argv)


def cmd_sidecar(tts_dir, work_dir, sock, model_sha, socket_mode):
    tts_dir, work_dir, sock = scratch_path(tts_dir), scratch_path(work_dir), scratch_path(sock)
    if socket_mode not in ("0600", "0660"):
        raise SystemExit("proof: socket mode is 0600 or 0660")
    stt_sock, stt_model = stt_paths(sock)
    argv = profile_args(tts_dir, work_dir, sock) + [
        os.path.realpath(sys.executable),
        "-I",
        os.path.join(HERE, "sidecar.py"),
        "--socket",
        sock,
        "--work-dir",
        work_dir,
        "--piper",
        os.path.join(tts_dir, "piper"),
        "--piper-model",
        os.path.join(tts_dir, "model.onnx"),
        "--piper-model-sha256",
        model_sha,
        "--device-mute",
        "absent",
        "--socket-mode",
        socket_mode,
        "--stt-socket",
        stt_sock,
        "--stt-model",
        stt_model,
    ]
    os.execv(argv[0], argv)


def cmd_interp():
    print(
        json.dumps(
            {
                "executable": sys.executable,
                "real": os.path.realpath(sys.executable),
                "base": os.path.realpath(sys.base_prefix),
                "prefix": python_prefix(),
                "isolated": sys.flags.isolated,
                "path": [os.path.abspath(p) for p in sys.path if p],
            }
        )
    )


def main(argv):
    if not argv:
        raise SystemExit(__doc__)
    cmd, rest = argv[0], argv[1:]
    if cmd == "open" and rest:
        cmd_open(rest)
    elif cmd == "connect" and len(rest) == 1:
        cmd_connect(rest[0])
    elif cmd == "probe" and len(rest) == 4:
        cmd_probe(*rest)
    elif cmd == "sidecar" and len(rest) == 5:
        cmd_sidecar(*rest)
    elif cmd == "interp" and not rest:
        cmd_interp()
    else:
        raise SystemExit("proof: unknown subcommand or arguments")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
