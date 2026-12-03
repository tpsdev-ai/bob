"""Fixed launch-job derivation and check; run with /usr/bin/python3 -I and a fixed env.

With no argument it prints the job definition (JSON; RUNBOOK step 5 converts
it to the plist). The job runs in the sidecar account's GUI domain, led by the
signed voice-launcher, which spawns the sandbox-exec chain (bob#356 V2b 1a).
With --check, run as root, it verifies the deployed job, the launcher and the
domain launchd loaded the label in. It never bootstraps or installs anything.
"""

import hashlib
import json
import os
import plistlib
import pwd
import re
import subprocess
import sys

LABEL = "dev.tps.reachy-voice"
INSTALL = "/usr/local/libexec/bob/reachy-voice"
PIPER_DIR = "/usr/local/libexec/bob/piper"
STATE = "/usr/local/var/bob/reachy-voice"
# The GUI-domain job definition, root-owned in the install tree.
PLIST = "/usr/local/libexec/bob/reachy-voice/dev.tps.reachy-voice.plist"
# The grant holder (voice-launcher.c), root-owned, and its sha256 as recorded
# at install from build-voice-launcher.sh's output.
LAUNCHER = "/usr/local/libexec/bob/voice-launcher"
LAUNCHER_RECORD = "/usr/local/libexec/bob/reachy-voice/voice-launcher.sha256"
# launchd loads these for the system domain and for every GUI user.
FORBIDDEN_PLISTS = (
    "/Library/LaunchDaemons/dev.tps.reachy-voice.plist",
    "/Library/LaunchAgents/dev.tps.reachy-voice.plist",
)
SIDECAR_USER = "jarvis-sidecar"
LAUNCHCTL = "/bin/launchctl"
# `launchctl print` exit statuses that mean "not loaded there": no such
# domain (the account has no session), no such service in it. Any other
# failure is unreadable, and the check fails closed.
NOT_LOADED = (112, 113)
SHA256 = re.compile(r"[0-9a-f]{64}\n?")


class LaunchCheckError(ValueError):
    """A refusal: a fixed code and what the operator must do."""

    def __init__(self, code, detail):
        super().__init__(code + ": " + detail)
        self.code = code


def file_sha256(path):
    with open(path, "rb") as source:
        return hashlib.sha256(source.read()).hexdigest()


def launch_spec():
    real = os.path.realpath
    python = real("/Library/Developer/CommandLineTools/usr/bin/python3")
    if real(sys.executable) != python or sys.flags.isolated != 1:
        raise ValueError("launch derivation requires the isolated Command Line Tools interpreter")
    prefix = os.path.commonpath([python, real(sys.base_prefix)])
    install, piper, state = real(INSTALL), real(PIPER_DIR), real(STATE)
    player = real("/usr/bin/afplay")
    work, socket = real(state + "/work"), real(state + "/run/voice.sock")
    model = real(piper + "/voice.onnx")
    model_sha = file_sha256(model)
    args = [LAUNCHER, "/usr/bin/sandbox-exec", "-f", real(install + "/reachy-voice.sb")]
    for name, value in [
        ("PYTHON_PREFIX", prefix),
        ("SIDECAR_DIR", install),
        ("TTS_DIR", piper),
        ("PLAYER", player),
        ("WORK_DIR", work),
        ("SOCKET", socket),
    ]:
        args.extend(["-D", name + "=" + value])
    args.extend([
        python, "-I", real(install + "/sidecar.py"),
        "--socket", socket, "--work-dir", work,
        "--piper", real(piper + "/piper"), "--piper-model", model,
        "--piper-model-sha256", model_sha, "--player", player,
        "--device-mute", "absent", "--socket-mode", "0660",
    ])
    return {
        "Label": LABEL,
        "ProgramArguments": args,
        "KeepAlive": True,
        "RunAtLoad": True,
        "StandardErrorPath": real(state + "/log/sidecar.log"),
    }


def check_job(path):
    """The deployed job definition and its launcher; returns the interpreter."""
    for forbidden in FORBIDDEN_PLISTS:
        if os.path.lexists(forbidden):
            raise LaunchCheckError(
                "LAUNCH_DAEMON_PLIST",
                "a plist for " + LABEL + " exists at " + forbidden
                + "; boot it out and remove it: the job runs only in the sidecar account's GUI domain",
            )
    with open(path, "rb") as source:
        deployed = plistlib.load(source)
    if not isinstance(deployed, dict):
        raise LaunchCheckError("LAUNCH_PLIST_DIFFERS", "the deployed plist is not a dictionary")
    for key in ("UserName", "GroupName"):
        if key in deployed:
            raise LaunchCheckError(
                "LAUNCH_USER_KEY",
                "the deployed plist carries " + key + "; a GUI-domain job runs as its account and names none",
            )
    args = deployed.get("ProgramArguments")
    if "Program" in deployed or not isinstance(args, list) or not args or args[0] != LAUNCHER:
        raise LaunchCheckError(
            "LAUNCH_NOT_LAUNCHER_LED",
            "the job's executable is not " + LAUNCHER + " (no Program key, ProgramArguments[0] the launcher)",
        )
    if os.path.realpath(LAUNCHER) != LAUNCHER or not os.path.isfile(LAUNCHER):
        raise LaunchCheckError(
            "LAUNCH_LAUNCHER_PATH",
            LAUNCHER + " is missing or resolves elsewhere; install the built launcher there, not a link",
        )
    try:
        with open(LAUNCHER_RECORD, encoding="ascii") as source:
            recorded = source.read()
    except (OSError, ValueError):
        recorded = ""
    if not SHA256.fullmatch(recorded):
        raise LaunchCheckError(
            "LAUNCH_LAUNCHER_RECORD",
            LAUNCHER_RECORD + " must hold the sha256 build-voice-launcher.sh printed",
        )
    if file_sha256(LAUNCHER) != recorded.strip():
        raise LaunchCheckError(
            "LAUNCH_LAUNCHER_HASH",
            LAUNCHER + " is not the launcher whose sha256 was recorded; a rebuilt launcher needs a new record, "
            "a TCC reset and fresh consent (RUNBOOK step 7)",
        )
    expected = launch_spec()
    index = expected["ProgramArguments"].index("-I") - 1
    interpreter = None
    if len(args) > index and isinstance(args[index], str):
        interpreter = args[index]
        args[index] = os.path.realpath(interpreter)
    if deployed != expected:
        raise LaunchCheckError(
            "LAUNCH_PLIST_DIFFERS", "deployed launch job differs from the fixed launch specification"
        )
    return interpreter


def run_launchctl(args):
    done = subprocess.run(
        [LAUNCHCTL] + args, stdin=subprocess.DEVNULL, capture_output=True, env={}, timeout=30
    )
    return done.returncode, done.stdout.decode("utf-8", "replace"), done.stderr.decode("utf-8", "replace")


def sidecar_uid():
    try:
        return pwd.getpwnam(SIDECAR_USER).pw_uid
    except KeyError:
        raise LaunchCheckError("LAUNCH_NO_SIDECAR_USER", "no account named " + SIDECAR_USER + " (RUNBOOK step 1)")


def login_uids():
    return [entry.pw_uid for entry in pwd.getpwall() if 500 <= entry.pw_uid < 0x80000000]


def check_domains(runner=run_launchctl, uid=None, uids=None):
    """The label is loaded in gui/<sidecar uid> and in no other domain read."""
    uid = sidecar_uid() if uid is None else uid
    uids = login_uids() if uids is None else uids
    expected = "gui/%d" % uid
    domains = ["system", expected, "user/%d" % uid]
    domains += ["gui/%d" % other for other in sorted(set(uids) - {uid})]
    loaded = {}
    for domain in domains:
        status, out, _ = runner(["print", domain + "/" + LABEL])
        if status == 0:
            loaded[domain] = out
        elif status not in NOT_LOADED:
            raise LaunchCheckError(
                "LAUNCH_DOMAIN_UNREADABLE",
                "launchctl print " + domain + "/" + LABEL + " exited " + str(status) + "; run --check as root",
            )
    if not loaded:
        raise LaunchCheckError(
            "LAUNCH_NOT_LOADED",
            LABEL + " is loaded in no domain; after the sidecar account's GUI login run: "
            "launchctl bootstrap " + expected + " " + PLIST,
        )
    if len(loaded) > 1:
        raise LaunchCheckError(
            "LAUNCH_LOADED_TWICE",
            LABEL + " is loaded in " + ", ".join(sorted(loaded)) + "; boot it out of all but " + expected,
        )
    domain, output = next(iter(loaded.items()))
    if domain != expected:
        raise LaunchCheckError(
            "LAUNCH_NOT_SIDECAR_GUI_DOMAIN",
            LABEL + " is loaded in " + domain + ", not " + expected + "; boot it out and bootstrap " + expected,
        )
    source = re.search(r"^\tpath = (.*)$", output, re.MULTILINE)
    if source is None or source.group(1) != PLIST:
        raise LaunchCheckError(
            "LAUNCH_LOADED_FROM_OTHER_PLIST",
            expected + "/" + LABEL + " was not loaded from " + PLIST + "; boot it out and bootstrap that plist",
        )
    return domain


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--check"]:
            if os.geteuid() != 0:
                raise LaunchCheckError(
                    "LAUNCH_CHECK_NOT_ROOT", "run --check as root: only root reads every account's launchd domains"
                )
            interpreter = check_job(PLIST)
            json.dump({"interpreter": interpreter, "domain": check_domains()}, sys.stdout)
        elif not sys.argv[1:]:
            json.dump(launch_spec(), sys.stdout)
        else:
            raise SystemExit("usage: launch.py [--check]")
    except LaunchCheckError as error:
        raise SystemExit("launch.py --check: " + str(error))
