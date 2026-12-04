"""Fixed launch-job derivation and check; run with /usr/bin/python3 -I and a fixed env.

With no argument it prints the job definition (JSON; RUNBOOK step 5 converts
it to the plist). The job is configured for the sidecar account's GUI domain,
to start when bootstrapped into that account's GUI session (the RUNBOOK has an
operator do that; nothing here bootstraps it); it is led by the signed voice-launcher, which spawns the sandbox-exec chain
(bob#356 V2b 1a). With --check, run as root, it verifies the deployed job, the
launcher and the domains launchd loaded the label in. It never bootstraps or
installs anything.
"""

import hashlib
import json
import os
import plistlib
import pwd
import re
import stat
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
# How RUNBOOK step 5 installs the launcher: root:wheel, mode 0755, so the
# sidecar account can execute it and no account but root can rewrite it.
LAUNCHER_OWNER = 0
LAUNCHER_MODE = 0o755
# launchd loads these for the system domain and for every GUI user.
FORBIDDEN_PLISTS = (
    "/Library/LaunchDaemons/dev.tps.reachy-voice.plist",
    "/Library/LaunchAgents/dev.tps.reachy-voice.plist",
)
SIDECAR_USER = "jarvis-sidecar"
LAUNCHCTL = "/bin/launchctl"
DSCL = "/usr/bin/dscl"
# `launchctl print` exit statuses that mean "not loaded there", from any
# domain: 112 (no such domain: the account has no session) and 113 (no such
# service in it). The only other exception is NO_GUI_SESSION below, from gui/
# domains alone. Any other nonzero status is unreadable, and the check fails
# closed (LAUNCH_DOMAIN_UNREADABLE).
NOT_LOADED = (112, 113)
# For a gui/<uid> domain only: "Domain does not support specified action".
# Measured as root on a hosted macOS runner, root's and service accounts' gui/
# domains answer it (their user/ domains answer 112 or 113), and launchd
# refuses a bootstrap into such a gui/ domain with the same status, so it holds
# no job. Never accepted from system or any user/ domain.
NO_GUI_SESSION = 125
SHA256 = re.compile(r"[0-9a-f]{64}\n?")


class LaunchCheckError(ValueError):
    """A refusal: a fixed code and a detail."""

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
    work, socket = real(state + "/work"), real(state + "/run/voice.sock")
    model = real(piper + "/voice.onnx")
    model_sha = file_sha256(model)
    args = [LAUNCHER, "/usr/bin/sandbox-exec", "-f", real(install + "/reachy-voice.sb")]
    for name, value in [
        ("PYTHON_PREFIX", prefix),
        ("SIDECAR_DIR", install),
        ("TTS_DIR", piper),
        ("WORK_DIR", work),
        ("SOCKET", socket),
    ]:
        args.extend(["-D", name + "=" + value])
    args.extend([
        python, "-I", real(install + "/sidecar.py"),
        "--socket", socket, "--work-dir", work,
        "--piper", real(piper + "/piper"), "--piper-model", model,
        "--piper-model-sha256", model_sha,
        "--device-mute", "absent", "--socket-mode", "0660",
    ])
    return {
        "Label": LABEL,
        "ProgramArguments": args,
        "KeepAlive": True,
        "RunAtLoad": True,
        "StandardErrorPath": real(state + "/log/sidecar.log"),
    }


# The removed audio player (bob#356 V2b): its sidecar argument and profile parameter.
PLAYER_ARGUMENT = re.compile(r"--player(=.*)?|(-D)?PLAYER=.*", re.DOTALL)


def check_no_player(args, where):
    """Refuse a command that still passes the removed player."""
    if any(isinstance(arg, str) and PLAYER_ARGUMENT.fullmatch(arg) for arg in args):
        raise LaunchCheckError(
            "LAUNCH_PLAYER_ARGUMENT",
            where + " passes --player or a PLAYER= parameter, which this sidecar no longer takes; "
            "render the plist from this launch.py, boot the job out and bootstrap it again (RUNBOOK step 5)",
        )


def check_job(path):
    """The deployed job definition and its launcher; returns the interpreter."""
    for forbidden in FORBIDDEN_PLISTS:
        if os.path.lexists(forbidden):
            raise LaunchCheckError(
                "LAUNCH_DAEMON_PLIST",
                "a plist for " + LABEL + " exists at " + forbidden
                + "; boot it out and remove it: the job is configured only for the sidecar account's GUI domain",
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
    if isinstance(args, list):
        check_no_player(args, "the deployed plist")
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
        installed = os.lstat(LAUNCHER)
    except OSError:
        raise LaunchCheckError(
            "LAUNCH_LAUNCHER_PATH",
            LAUNCHER + " is missing or resolves elsewhere; install the built launcher there, not a link",
        ) from None
    mode = stat.S_IMODE(installed.st_mode)
    if installed.st_uid != LAUNCHER_OWNER or mode != LAUNCHER_MODE:
        raise LaunchCheckError(
            "LAUNCH_LAUNCHER_MODE",
            LAUNCHER
            + " is owned by uid "
            + str(installed.st_uid)
            + " with mode "
            + format(mode, "04o")
            + "; install it root:wheel mode 0755 (RUNBOOK step 5)",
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


def sidecar_uid(lookup=pwd.getpwnam):
    try:
        return lookup(SIDECAR_USER).pw_uid
    except KeyError:
        raise LaunchCheckError("LAUNCH_NO_SIDECAR_USER", "no account named " + SIDECAR_USER + " (RUNBOOK step 1)")


def list_directory():
    """`dscl . -list /Users UniqueID`: every account in the local directory."""
    done = subprocess.run(
        [DSCL, ".", "-list", "/Users", "UniqueID"],
        stdin=subprocess.DEVNULL, capture_output=True, env={}, timeout=30,
    )
    if done.returncode != 0:
        raise LaunchCheckError(
            "LAUNCH_DIRECTORY_UNREADABLE", "dscl . -list /Users UniqueID exited " + str(done.returncode)
        )
    return done.stdout.decode("utf-8", "replace")


ACCOUNT_LINE = re.compile(r"(\S+)\s+(-?[0-9]+)")


def directory_uids(lister=list_directory):
    """Every uid the local directory lists, service accounts included, as the
    kernel's unsigned uid (dscl lists nobody as -2)."""
    uids = set()
    for line in lister().splitlines():
        if not line.strip():
            continue
        account = ACCOUNT_LINE.fullmatch(line.strip())
        if account is None:
            raise LaunchCheckError("LAUNCH_DIRECTORY_UNREADABLE", "an account line dscl printed is not <name> <uid>")
        uids.add(int(account.group(2)) & 0xFFFFFFFF)
    if not uids:
        raise LaunchCheckError("LAUNCH_DIRECTORY_UNREADABLE", "dscl listed no accounts")
    return sorted(uids)


def query_domains(uid, uids):
    """system, then gui/ and user/ of the sidecar account, then of every other account."""
    domains = ["system", "gui/%d" % uid, "user/%d" % uid]
    for other in sorted(set(uids) - {uid}):
        domains += ["gui/%d" % other, "user/%d" % other]
    return domains


LIVE_PROGRAM = re.compile(r"^\tprogram = (.*)$", re.MULTILINE)
LIVE_ARGUMENTS = re.compile(r"^\targuments = \{\n((?:\t\t.*\n)*)\t\}$", re.MULTILINE)


def live_job(output):
    r"""The program and arguments launchd holds for a loaded job, read from its
    `launchctl print`: a `\tprogram = <path>` line, and `\targuments = {`
    with one `\t\t<argument>` line per argument (argv[0] included), closed
    by `\t}`. None for either that is absent."""
    program = LIVE_PROGRAM.search(output)
    arguments = LIVE_ARGUMENTS.search(output)
    return (
        program.group(1) if program else None,
        [line[2:] for line in arguments.group(1).splitlines()] if arguments else None,
    )


def check_live_job(domain, output, expected):
    """The job launchd holds is the derived command. check_job reads the plist
    on disk; a plist replaced after the bootstrap does not change the job
    launchd loaded from it. The live program and arguments must equal the
    derivation exactly: no path in them is resolved, since the launcher accepts
    only the exact interpreter string and refuses an alias of it."""
    program, args = live_job(output)
    check_no_player([program] + (args or []), "the job launchd holds in " + domain)
    if program != expected[0] or args != expected:
        raise LaunchCheckError(
            "LAUNCH_LIVE_JOB_DIFFERS",
            "the job launchd holds in " + domain + " does not run the derived command; boot it out and "
            "bootstrap " + PLIST + " again (RUNBOOK step 5)",
        )


def check_domains(runner=run_launchctl, uid=None, uids=None, lister=list_directory, derived=None):
    """The label is loaded exactly once among the domains read, in gui/<sidecar uid>,
    from the pinned plist, and the job launchd holds runs the derived command.

    It reads system and the gui/ and user/ domains of every account in the
    local directory (uids, when given, replaces that listing). derived, when
    given, replaces launch_spec()'s ProgramArguments."""
    uid = sidecar_uid() if uid is None else uid
    uids = directory_uids(lister) if uids is None else uids
    expected = "gui/%d" % uid
    domains = query_domains(uid, uids)
    loaded = {}
    for domain in domains:
        status, out, _ = runner(["print", domain + "/" + LABEL])
        if status == 0:
            loaded[domain] = out
        elif status in NOT_LOADED or (domain.startswith("gui/") and status == NO_GUI_SESSION):
            continue
        else:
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
    check_live_job(domain, output, launch_spec()["ProgramArguments"] if derived is None else derived)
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
