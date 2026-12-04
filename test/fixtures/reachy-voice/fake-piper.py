# A stand-in for the Piper entry (bob#356 tests). The sidecar runs it under its
# own interpreter (-I <this file> --model M, the work directory its HOME and
# working directory), with the text on stdin, so tests install it 0644 with no
# shebang. It writes known PCM to stdout: the s16le sample value 1 repeated
# 160 times per character of text. These texts pick another outcome:
#   piper-fails   exit 5, no output
#   piper-silent  exit 0, no output
#   piper-odd     3 bytes
#   piper-floods  64 KiB writes until the pipe closes, at most 1024 of them
#   piper-stalls  4 bytes, then 20 s with stdout open
# When it can (unconfined), it appends what it saw to piper-obs.jsonl beside
# itself: its argv, cwd, HOME, isolated flag, interpreter, pid and the HOME
# directory's entries while it ran.
import json
import os
import sys
import time

text = sys.stdin.buffer.read().decode("utf-8")
home = os.environ.get("HOME", "")
seen = {
    "argv": sys.argv[1:],
    "cwd": os.getcwd(),
    "home": home,
    "isolated": sys.flags.isolated,
    "executable": os.path.realpath(sys.executable),
    "pid": os.getpid(),
    "homeEntries": sorted(os.listdir(home)) if home else None,
}
try:
    obs = os.path.join(os.path.dirname(os.path.realpath(__file__)), "piper-obs.jsonl")
    with open(obs, "a", encoding="utf-8") as out:
        out.write(json.dumps(seen) + "\n")
except OSError:
    pass  # confined: the profile allows no write beside the entry
pcm = sys.stdout.buffer
if text == "piper-fails":
    sys.exit(5)
if text == "piper-silent":
    sys.exit(0)
if text == "piper-odd":
    pcm.write(b"\x01\x00\x01")
    sys.exit(0)
if text == "piper-stalls":
    pcm.write(b"\x01\x00\x01\x00")
    pcm.flush()
    time.sleep(20)
    sys.exit(0)
if text == "piper-floods":
    for _ in range(1024):
        pcm.write(b"\x00" * (1 << 16))
    sys.exit(0)
pcm.write(b"\x01\x00" * (160 * len(text)))
