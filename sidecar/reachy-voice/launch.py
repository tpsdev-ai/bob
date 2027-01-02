"""Fixed derivation of the two launch jobs, and their check; run with
/usr/bin/python3 -I and a fixed env.

With no argument it prints the sidecar's job definition (JSON). The job is
configured for the sidecar account's GUI domain, to start when bootstrapped into
that account's GUI session (scripts/voice-host.sh does that; nothing here
bootstraps it); it is led by the signed voice-launcher, which spawns the
sandbox-exec chain (bob#356 V2b 1a). With --voice FILE it prints the same for an
install whose voice is a copy of FILE: scripts/voice-host-prepare.sh makes the
plist before there is an install. With --stt it prints the speech-to-text job's
definition, for the same domain: launchd holds its socket and starts stt.c's
program for each connection. With --check, run as root, it verifies both deployed jobs, the
launcher, the speech-to-text program, its model and its socket, the microphone's
record when there is one, and the domains launchd loaded the two labels in. It
never bootstraps or installs anything.
"""

import datetime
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
# The grant holder (voice-launcher.c), root-owned, and its install record:
# the signing mode and sha256 build-voice-launcher.sh printed, and for a
# Developer ID launcher its certificate's SHA-1 and NotAfter (RUNBOOK step 5).
LAUNCHER = "/usr/local/libexec/bob/voice-launcher"
LAUNCHER_RECORD = "/usr/local/libexec/bob/reachy-voice/voice-launcher.record"
LAUNCHER_IDENTIFIER = "dev.tps.reachy-voice.launcher"
# The speech-to-text job (bob#356 V2b): its definition; the program stt.c and
# what build-stt.sh printed for it; its model, by the sha256 of the one file
# RUNBOOK step 3 fetches. All root-owned.
STT_LABEL = "dev.tps.reachy-stt"
STT_PLIST = "/usr/local/libexec/bob/reachy-voice/dev.tps.reachy-stt.plist"
STT_PROGRAM = "/usr/local/libexec/bob/stt/reachy-stt"
STT_RECORD = "/usr/local/libexec/bob/stt/reachy-stt.record"
STT_MODEL = "/usr/local/libexec/bob/stt/ggml-small.en.bin"
STT_MODEL_SHA256 = "c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d"
# The microphone's record: one line, the UID of its CoreAudio device
# (microphone.py). The command names it whether or not it is there;
# scripts/voice-host.sh writes it.
MICROPHONE_RECORD = "/usr/local/libexec/bob/reachy-voice/microphone.record"
# The Apple Team ID of the launcher's Developer ID certificate (its subject
# OU), read by build-voice-launcher.sh too. Empty until the certificate is
# imported: Developer ID mode refuses while it is not ten digits or capitals.
TEAM_ID = ""
CODESIGN = "/usr/bin/codesign"
LIPO = "/usr/bin/lipo"
OTOOL = "/usr/bin/otool"
# How the RUNBOOK installs the launcher, the speech-to-text program, its model
# and the microphone's record: root:wheel, for no other account to write, and the
# two programs executable by the sidecar account.
INSTALL_OWNER = 0
PROGRAM_MODE = 0o755
FILE_MODE = 0o644
# launchd loads the plists here for the system domain and for every GUI user.
FORBIDDEN_DIRECTORIES = ("/Library/LaunchDaemons", "/Library/LaunchAgents")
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
TEAM_ID_FORMAT = re.compile(r"[0-9A-Z]{10}")
LEAF_FORMAT = re.compile(r"[0-9a-f]{40}")
ADHOC_RECORD = re.compile(r"mode=adhoc\nsha256=([0-9a-f]{64})\n?")
DEVELOPER_ID_RECORD = re.compile(
    r"mode=developer-id\nsha256=([0-9a-f]{64})\nleaf=([0-9a-f]{40})\n"
    r"notafter=([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z)\n?"
)
STT_BUILD_RECORD = re.compile(r"commit=([0-9a-f]{40})\nsha256=([0-9a-f]{64})\n?")
MICROPHONE_UID = re.compile(r"([^\x00-\x1f\x7f]+)\n?")  # as RECORD in microphone.py
# A library in `otool -L`: one tab, its name as the program holds it, its versions.
LIBRARY_LINE = re.compile(r"\t(.*) \(compatibility version .*\)")


class LaunchCheckError(ValueError):
    """A refusal: a fixed code and a detail."""

    def __init__(self, code, detail):
        super().__init__(code + ": " + detail)
        self.code = code


def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        for chunk in iter(lambda: source.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_record(path, encoding="ascii"):
    """An install record's text; empty when it cannot be read in this encoding."""
    try:
        with open(path, encoding=encoding) as source:
            return source.read()
    except (OSError, ValueError):
        return ""


def run_command(command):
    done = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, env={}, timeout=30)
    return done.returncode, done.stdout.decode("utf-8", "replace"), done.stderr.decode("utf-8", "replace")


def expected_requirement(leaf, team=None):
    """The designated requirement a Developer ID launcher must satisfy: the
    identifier, an Apple-anchored Developer ID chain, the Team ID and the one
    leaf certificate whose SHA-1 is leaf. build-voice-launcher.sh signs with
    the same text."""
    team = TEAM_ID if team is None else team
    if not TEAM_ID_FORMAT.fullmatch(team):
        raise LaunchCheckError(
            "LAUNCH_TEAM_UNSET", "launch.py pins no Team ID (TEAM_ID); a Developer ID launcher cannot be checked"
        )
    if not LEAF_FORMAT.fullmatch(leaf):
        raise LaunchCheckError("LAUNCH_LAUNCHER_RECORD", "the recorded leaf is not 40 lowercase hex digits")
    return (
        'identifier "' + LAUNCHER_IDENTIFIER + '" and anchor apple generic'
        " and certificate 1[field.1.2.840.113635.100.6.2.6]"
        " and certificate leaf[field.1.2.840.113635.100.6.1.13]"
        ' and certificate leaf[subject.OU] = "' + team + '" and certificate leaf = H"' + leaf + '"'
    )


def utc_now():
    """The current time, UTC (the tests replace it)."""
    return datetime.datetime.now(datetime.timezone.utc)


def read_launcher_record():
    """The install record: {"mode": "adhoc", "sha256"} or {"mode": "developer-id", "sha256", "leaf",
    "notafter"}, notafter the certificate's NotAfter as a UTC YYYY-MM-DDTHH:MM:SSZ that parses."""
    recorded = read_record(LAUNCHER_RECORD)
    adhoc = ADHOC_RECORD.fullmatch(recorded)
    if adhoc:
        return {"mode": "adhoc", "sha256": adhoc.group(1)}
    developer_id = DEVELOPER_ID_RECORD.fullmatch(recorded)
    if developer_id:
        sha256, leaf, notafter = developer_id.groups()
        try:
            notafter_time(notafter)
        except ValueError:
            developer_id = None
    if developer_id:
        return {"mode": "developer-id", "sha256": sha256, "leaf": leaf, "notafter": notafter}
    raise LaunchCheckError(
        "LAUNCH_LAUNCHER_RECORD",
        LAUNCHER_RECORD + " must hold mode= and the sha256 build-voice-launcher.sh printed, and for "
        "mode=developer-id its leaf= and notafter= (RUNBOOK step 5)",
    )


def notafter_time(notafter):
    """A record's notafter (YYYY-MM-DDTHH:MM:SSZ) as an aware UTC datetime; ValueError if it is not a time."""
    parsed = datetime.datetime.strptime(notafter, "%Y-%m-%dT%H:%M:%SZ")
    return parsed.replace(tzinfo=datetime.timezone.utc)


def run_codesign(args):
    return run_command([CODESIGN] + args)


def check_launcher_signing(record, runner=None):
    """The launcher is signed the way its record says: under a Developer ID
    record its certificate's recorded NotAfter is still ahead (codesign does
    not enforce it for this untimestamped signature) and it satisfies
    expected_requirement for the recorded leaf (codesign -v -R); under an
    ad-hoc record codesign reads it as ad-hoc."""
    runner = run_codesign if runner is None else runner
    if record["mode"] == "developer-id":
        requirement = expected_requirement(record["leaf"])
        if utc_now() >= notafter_time(record["notafter"]):
            raise LaunchCheckError(
                "LAUNCH_LAUNCHER_CERT_EXPIRED",
                "the launcher's certificate expired at " + record["notafter"] + " (the record's notafter); "
                "re-sign it with a current certificate, write the record again, then reset and re-consent "
                "(RUNBOOK step 7)",
            )
        status, _, _ = runner(["-v", "-R", "=" + requirement, LAUNCHER])
        if status != 0:
            raise LaunchCheckError(
                "LAUNCH_LAUNCHER_REQUIREMENT",
                LAUNCHER + " does not satisfy " + requirement + " (codesign -v -R exited " + str(status)
                + "); rebuild it with the recorded identity and update the record; reset and re-consent "
                "only if the Team ID, the identifier, the leaf certificate or the requirement changed "
                "(RUNBOOK step 7)",
            )
        return
    status, _, details = runner(["-d", "--verbose=2", LAUNCHER])
    if status != 0 or "Signature=adhoc" not in details.splitlines():
        raise LaunchCheckError(
            "LAUNCH_LAUNCHER_REQUIREMENT",
            LAUNCHER + " is not signed ad hoc, as its record says; record the mode it was built with (RUNBOOK step 5)",
        )


def launcher_audit(runner=None):
    """For --check's output: the record and the launcher's designated
    requirement as codesign renders it, which nothing compares."""
    runner = run_codesign if runner is None else runner
    status, designated, _ = runner(["-d", "-r-", LAUNCHER])
    if status != 0:
        raise LaunchCheckError(
            "LAUNCH_LAUNCHER_REQUIREMENT", "codesign -d -r- " + LAUNCHER + " exited " + str(status)
        )
    return dict(read_launcher_record(), designated=designated.strip())


def stt_socket():
    """The speech-to-text job's socket, never resolved: the launcher accepts only this path."""
    return STATE + "/run/stt.sock"


def launch_spec(voice=None):
    """The sidecar's job. voice: the file to take the voice's sha256 from, in place
    of the installed one."""
    real = os.path.realpath
    python = real("/Library/Developer/CommandLineTools/usr/bin/python3")
    if real(sys.executable) != python or sys.flags.isolated != 1:
        raise ValueError("launch derivation requires the isolated Command Line Tools interpreter")
    prefix = os.path.commonpath([python, real(sys.base_prefix)])
    install, piper, state = real(INSTALL), real(PIPER_DIR), real(STATE)
    work, socket = real(state + "/work"), real(state + "/run/voice.sock")
    model = real(piper + "/voice.onnx")
    model_sha = file_sha256(model if voice is None else voice)
    stt_sock, stt_model = stt_socket(), real(STT_MODEL)
    microphone = real(MICROPHONE_RECORD)
    args = [LAUNCHER, "/usr/bin/sandbox-exec", "-f", real(install + "/reachy-voice.sb")]
    for name, value in [
        ("PYTHON_PREFIX", prefix),
        ("SIDECAR_DIR", install),
        ("TTS_DIR", piper),
        ("WORK_DIR", work),
        ("SOCKET", socket),
        ("STT_SOCKET", stt_sock),
        ("STT_MODEL", stt_model),
        ("MICROPHONE", microphone),
    ]:
        args.extend(["-D", name + "=" + value])
    args.extend([
        python, "-I", real(install + "/sidecar.py"),
        "--socket", socket, "--work-dir", work,
        "--piper", real(piper + "/piper"), "--piper-model", model,
        "--piper-model-sha256", model_sha,
        "--device-mute", "absent", "--socket-mode", "0660",
        "--stt-socket", stt_sock, "--stt-model", stt_model,
        "--microphone", microphone,
    ])
    return {
        "Label": LABEL,
        "ProgramArguments": args,
        "KeepAlive": True,
        "RunAtLoad": True,
        "StandardErrorPath": real(state + "/log/sidecar.log"),
    }


def stt_spec():
    """The speech-to-text job: launchd holds the socket and starts the program,
    under its own profile, for each connection, which is its stdin and stdout."""
    real = os.path.realpath
    program, model = real(STT_PROGRAM), real(STT_MODEL)
    return {
        "Label": STT_LABEL,
        "ProgramArguments": [
            "/usr/bin/sandbox-exec", "-f", real(INSTALL + "/reachy-stt.sb"),
            "-D", "STT_PROGRAM=" + program, "-D", "STT_MODEL=" + model,
            program, model,
        ],
        "inetdCompatibility": {"Wait": False},
        "Sockets": {"Listeners": {"SockPathName": stt_socket(), "SockPathMode": 0o600}},
        # Without it an error of sandbox-exec goes to the connection.
        "StandardErrorPath": "/dev/null",
    }


# The removed audio player (bob#356 V2b): its sidecar argument and profile parameter.
PLAYER_ARGUMENT = re.compile(r"--player(=.*)?|(-D)?PLAYER=.*", re.DOTALL)


def check_no_player(args, where):
    """Refuse a command that still passes the removed player."""
    if any(isinstance(arg, str) and PLAYER_ARGUMENT.fullmatch(arg) for arg in args):
        raise LaunchCheckError(
            "LAUNCH_PLAYER_ARGUMENT",
            where + " passes --player or a PLAYER= parameter, which this sidecar no longer takes; "
            "install this version again and start it (RUNBOOK steps 3 and 5)",
        )


def look(path, code):
    """os.lstat of path, or None when nothing is there. Any other error of looking
    is a refusal with this code."""
    try:
        return os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError as error:
        raise LaunchCheckError(code, path + " cannot be inspected: " + str(error.strerror))


def read_job(path, label):
    """The deployed definition of the job with this label. Refused: a file named
    <label>.plist in FORBIDDEN_DIRECTORIES, a definition that is no dictionary,
    and one that names an account."""
    for directory in FORBIDDEN_DIRECTORIES:
        forbidden = directory + "/" + label + ".plist"
        if look(forbidden, "LAUNCH_DAEMON_PLIST") is not None:
            raise LaunchCheckError(
                "LAUNCH_DAEMON_PLIST",
                forbidden + " exists; boot it out and remove it: the job is configured only for the sidecar "
                "account's GUI domain",
            )
    with open(path, "rb") as source:
        deployed = plistlib.load(source)
    if not isinstance(deployed, dict):
        raise LaunchCheckError("LAUNCH_PLIST_DIFFERS", path + " is not a dictionary")
    for key in ("UserName", "GroupName"):
        if key in deployed:
            raise LaunchCheckError(
                "LAUNCH_USER_KEY",
                path + " carries " + key + "; a GUI-domain job runs as its account and names none",
            )
    return deployed


def same(found, expected):
    """Whether two plist values have the same types and values, at every depth.
    Python's == takes the integer 0 for false and the real 384.0 for 384."""
    if type(found) is not type(expected):
        return False
    if isinstance(expected, dict):
        return found.keys() == expected.keys() and all(same(found[key], expected[key]) for key in expected)
    if isinstance(expected, list):
        return len(found) == len(expected) and all(map(same, found, expected))
    return found == expected


def check_derived(path, deployed, expected):
    if not same(deployed, expected):
        raise LaunchCheckError("LAUNCH_PLIST_DIFFERS", path + " differs from the fixed launch specification")


def check_place(path, kind, owner, mode, codes, remedy):
    """At path itself, with no link on the way, is a file of this kind (a
    stat.S_IS... function) with this owner and exactly this mode. codes: the one
    for the place, the one for owner and mode."""
    try:
        found = os.lstat(path)
    except OSError:
        found = None
    if found is None or not kind(found.st_mode) or os.path.realpath(path) != path:
        raise LaunchCheckError(codes[0], path + " is missing, of another kind or behind a link; " + remedy)
    if found.st_uid != owner or stat.S_IMODE(found.st_mode) != mode:
        raise LaunchCheckError(
            codes[1],
            path
            + " is owned by uid "
            + str(found.st_uid)
            + " with mode "
            + format(stat.S_IMODE(found.st_mode), "04o")
            + "; "
            + remedy,
        )


def check_job(path):
    """The deployed sidecar job and its launcher; returns the interpreter."""
    deployed = read_job(path, LABEL)
    args = deployed.get("ProgramArguments")
    if isinstance(args, list):
        check_no_player(args, "the deployed plist")
    if "Program" in deployed or not isinstance(args, list) or not args or args[0] != LAUNCHER:
        raise LaunchCheckError(
            "LAUNCH_NOT_LAUNCHER_LED",
            "the job's executable is not " + LAUNCHER + " (no Program key, ProgramArguments[0] the launcher)",
        )
    check_place(
        LAUNCHER, stat.S_ISREG, INSTALL_OWNER, PROGRAM_MODE,
        ("LAUNCH_LAUNCHER_PATH", "LAUNCH_LAUNCHER_MODE"),
        "install it root:wheel mode 0755 (RUNBOOK step 3, with a Developer ID step 5)",
    )
    record = read_launcher_record()
    if file_sha256(LAUNCHER) != record["sha256"]:
        if record["mode"] == "developer-id":
            remedy = (
                "update the record with the new build's sha256 (RUNBOOK step 5), and reset and re-consent only if "
                "the Team ID, the identifier, the leaf certificate or the requirement changed (RUNBOOK step 7)"
            )
        else:
            remedy = "a rebuilt launcher needs a new record, a TCC reset and fresh consent (RUNBOOK step 7)"
        raise LaunchCheckError(
            "LAUNCH_LAUNCHER_HASH", LAUNCHER + " is not the launcher whose sha256 was recorded; " + remedy
        )
    check_launcher_signing(record)
    expected = launch_spec()
    index = expected["ProgramArguments"].index("-I") - 1
    interpreter = None
    if len(args) > index and isinstance(args[index], str):
        interpreter = args[index]
        args[index] = os.path.realpath(interpreter)
    check_derived(path, deployed, expected)
    return interpreter


def check_stt_build():
    """The program is for arm64 alone, and each library that it names lies under
    /System/Library or /usr/lib."""
    status, out, _ = run_command([LIPO, "-archs", STT_PROGRAM])
    if status != 0 or out.strip() != "arm64":
        raise LaunchCheckError(
            "LAUNCH_STT_PROGRAM_NOT_ARM64", STT_PROGRAM + " is not for arm64 alone; build it again (RUNBOOK step 3)"
        )
    status, out, _ = run_command([OTOOL, "-L", STT_PROGRAM])
    lines = [LIBRARY_LINE.fullmatch(line) for line in out.splitlines()[1:]]
    if (
        status != 0
        or not lines
        or not all(
            line and os.path.normpath(line.group(1)).startswith(("/System/Library/", "/usr/lib/")) for line in lines
        )
    ):
        raise LaunchCheckError(
            "LAUNCH_STT_PROGRAM_LIBRARY",
            STT_PROGRAM + " names a library outside /System/Library and /usr/lib, or otool lists none; "
            "build it again (RUNBOOK step 3)",
        )


def check_no_socket_link():
    """No link at the speech-to-text job's socket or on the way to it, whether or
    not the job is loaded. An absent socket is no refusal here."""
    part = stt_socket()
    while part != "/":
        found = look(part, "LAUNCH_STT_SOCKET_PATH")
        if found is not None and stat.S_ISLNK(found.st_mode):
            raise LaunchCheckError(
                "LAUNCH_STT_SOCKET_PATH",
                part + " is a link; boot " + STT_LABEL + " out, remove the link, install again and start (RUNBOOK steps 3 and 5)",
            )
        part = os.path.dirname(part)


def check_stt_job(path):
    """The deployed speech-to-text job, its program, its model and the way to its
    socket; returns the program's record."""
    check_derived(path, read_job(path, STT_LABEL), stt_spec())
    check_place(
        STT_PROGRAM, stat.S_ISREG, INSTALL_OWNER, PROGRAM_MODE,
        ("LAUNCH_STT_PROGRAM_PATH", "LAUNCH_STT_PROGRAM_MODE"),
        "install it root:wheel mode 0755 (RUNBOOK step 3)",
    )
    record = STT_BUILD_RECORD.fullmatch(read_record(STT_RECORD))
    if record is None:
        raise LaunchCheckError(
            "LAUNCH_STT_PROGRAM_RECORD",
            STT_RECORD + " must hold the commit= and sha256= that build-stt.sh printed (RUNBOOK step 3)",
        )
    commit, sha256 = record.groups()
    if file_sha256(STT_PROGRAM) != sha256:
        raise LaunchCheckError(
            "LAUNCH_STT_PROGRAM_HASH",
            STT_PROGRAM + " is not the program whose sha256 was recorded; build and install it again (RUNBOOK step 3)",
        )
    check_stt_build()
    check_place(
        STT_MODEL, stat.S_ISREG, INSTALL_OWNER, FILE_MODE,
        ("LAUNCH_STT_MODEL_PATH", "LAUNCH_STT_MODEL_MODE"),
        "install it root:wheel mode 0644 (RUNBOOK step 3)",
    )
    if file_sha256(STT_MODEL) != STT_MODEL_SHA256:
        raise LaunchCheckError(
            "LAUNCH_STT_MODEL_HASH", STT_MODEL + " is not the model launch.py pins; install it again (RUNBOOK step 3)"
        )
    check_no_socket_link()
    return {"commit": commit, "sha256": sha256}


def check_stt_socket(uid):
    """Once the job is loaded: its socket is there, of the sidecar account and with
    the mode that the definition sets."""
    check_place(
        stt_socket(), stat.S_ISSOCK, uid, stt_spec()["Sockets"]["Listeners"]["SockPathMode"],
        ("LAUNCH_STT_SOCKET_PATH", "LAUNCH_STT_SOCKET_MODE"),
        "boot " + STT_LABEL + " out and bootstrap it again (RUNBOOK step 5)",
    )


def check_microphone():
    """The UID in the microphone's record, or None when there is no record."""
    try:
        links = os.lstat(MICROPHONE_RECORD).st_nlink
    except FileNotFoundError:
        return None
    except OSError:
        links = 0  # check_place refuses it
    check_place(
        MICROPHONE_RECORD, stat.S_ISREG, INSTALL_OWNER, FILE_MODE,
        ("LAUNCH_MICROPHONE_PATH", "LAUNCH_MICROPHONE_MODE"),
        "write it root:wheel mode 0644 (RUNBOOK step 3's install does)",
    )
    if links != 1:
        raise LaunchCheckError(
            "LAUNCH_MICROPHONE_PATH", MICROPHONE_RECORD + " has a second hard link; write it again (RUNBOOK step 3's install does)"
        )
    uid = MICROPHONE_UID.fullmatch(read_record(MICROPHONE_RECORD, "utf-8"))
    if uid is None:
        raise LaunchCheckError(
            "LAUNCH_MICROPHONE_RECORD",
            MICROPHONE_RECORD + " must hold one line, the uid that microphone.py --list prints (RUNBOOK step 5)",
        )
    return uid.group(1)


def run_launchctl(args):
    return run_command([LAUNCHCTL] + args)


def sidecar_uid(lookup=pwd.getpwnam):
    try:
        return lookup(SIDECAR_USER).pw_uid
    except KeyError:
        raise LaunchCheckError("LAUNCH_NO_SIDECAR_USER", "no account named " + SIDECAR_USER + " (RUNBOOK step 1)")


def list_directory():
    """`dscl . -list /Users UniqueID`: every account in the local directory."""
    status, out, _ = run_command([DSCL, ".", "-list", "/Users", "UniqueID"])
    if status != 0:
        raise LaunchCheckError("LAUNCH_DIRECTORY_UNREADABLE", "dscl . -list /Users UniqueID exited " + str(status))
    return out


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


def check_live_job(domain, output, expected, plist):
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
            "bootstrap " + plist + " again (RUNBOOK step 5)",
        )


def check_domains(label, plist, derived, uid, uids, runner=run_launchctl):
    """The label is loaded exactly once among the domains read, in gui/<uid>,
    from plist, and the job launchd holds runs the command derived.

    uid: the sidecar account's. It reads system and the gui/ and user/ domains
    of uid and of every account in uids."""
    expected = "gui/%d" % uid
    loaded = {}
    for domain in query_domains(uid, uids):
        status, out, _ = runner(["print", domain + "/" + label])
        if status == 0:
            loaded[domain] = out
        elif status in NOT_LOADED or (domain.startswith("gui/") and status == NO_GUI_SESSION):
            continue
        else:
            raise LaunchCheckError(
                "LAUNCH_DOMAIN_UNREADABLE",
                "launchctl print " + domain + "/" + label + " exited " + str(status) + "; run --check as root",
            )
    if not loaded:
        raise LaunchCheckError("LAUNCH_NOT_LOADED", label + " is loaded in no domain")
    if len(loaded) > 1:
        raise LaunchCheckError(
            "LAUNCH_LOADED_TWICE",
            label + " is loaded in " + ", ".join(sorted(loaded)) + "; boot it out of all but " + expected,
        )
    domain, output = next(iter(loaded.items()))
    if domain != expected:
        raise LaunchCheckError(
            "LAUNCH_NOT_SIDECAR_GUI_DOMAIN",
            label + " is loaded in " + domain + ", not " + expected + "; boot it out and bootstrap " + expected,
        )
    source = re.search(r"^\tpath = (.*)$", output, re.MULTILINE)
    if source is None or source.group(1) != plist:
        raise LaunchCheckError(
            "LAUNCH_LOADED_FROM_OTHER_PLIST",
            expected + "/" + label + " was not loaded from " + plist + "; boot it out and bootstrap that plist",
        )
    check_live_job(domain, output, derived, plist)
    return domain


def check_both_loaded(uid, uids):
    """Both jobs are loaded as check_domains wants it, and the speech-to-text job's
    socket is as it has to be when that job is loaded. Returns the labels that are
    loaded in no domain; every other refusal of either job is raised."""
    absent = []
    for label, plist, spec in ((LABEL, PLIST, launch_spec()), (STT_LABEL, STT_PLIST, stt_spec())):
        try:
            check_domains(label, plist, spec["ProgramArguments"], uid, uids)
        except LaunchCheckError as error:
            if error.code != "LAUNCH_NOT_LOADED":
                raise
            absent.append(label)
    if STT_LABEL not in absent:
        check_stt_socket(uid)
    return absent


def main(argv):
    """The command line: no argument prints the sidecar's derived job, --voice FILE
    the same with FILE's sha256 for the voice, --stt the speech-to-text job, --check
    checks the two deployed ones. A refusal exits 1 with its code on stderr."""
    try:
        if argv == ["--check"]:
            if os.geteuid() != 0:
                raise LaunchCheckError(
                    "LAUNCH_CHECK_NOT_ROOT", "run --check as root: only root reads every account's launchd domains"
                )
            interpreter = check_job(PLIST)
            stt = check_stt_job(STT_PLIST)
            microphone = check_microphone()
            uid = sidecar_uid()
            absent, launcher = check_both_loaded(uid, directory_uids()), launcher_audit()
            if absent:  # the last refusal: the RUNBOOK's step 5 bootstraps what it names
                raise LaunchCheckError(
                    "LAUNCH_NOT_LOADED",
                    " and ".join(absent) + " loaded in no domain; after the sidecar account's GUI login do "
                    "RUNBOOK step 5",
                )
            json.dump(
                {
                    "interpreter": interpreter,
                    "domain": "gui/%d" % uid,
                    "launcher": launcher,
                    "stt": stt,
                    "microphone": microphone,
                },
                sys.stdout,
            )
        elif not argv:
            json.dump(launch_spec(), sys.stdout)
        elif len(argv) == 2 and argv[0] == "--voice":
            json.dump(launch_spec(argv[1]), sys.stdout)
        elif argv == ["--stt"]:
            json.dump(stt_spec(), sys.stdout)
        else:
            raise SystemExit("usage: launch.py [--voice FILE | --stt | --check]")
    except LaunchCheckError as error:
        raise SystemExit("launch.py --check: " + str(error))


if __name__ == "__main__":
    main(sys.argv[1:])
