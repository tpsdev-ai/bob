# A stand-in for sounddevice 0.5.6 (bob#356 tests), installed as
# <the stand-in Piper install>/lib/sounddevice.py, where the sidecar imports it
# from. It opens no device and plays nothing. It reports each stream it opens,
# each write and each close as one line on stderr, the sidecar's log:
#   fake-sounddevice: {"event": "open", "samplerate": ..., "channels": ..., "dtype": ..., "device": ...}
#   fake-sounddevice: {"event": "write", "bytes": N, "sha256": ..., "started": ..., "workEntries": [...]}
# A write lists the sidecar's --work-dir as it plays. Like sounddevice, it
# imports its binding, _sounddevice, which imports _cffi_backend (stand-ins
# beside it). A file beside this one picks a failure: open-fails (opening a
# stream raises PortAudioError), write-fails (a write raises it),
# portaudio-elsewhere (_libname names a library outside this directory),
# portaudio-wrong-path-in-lib (_libname names that file itself, in this
# directory but not at the wheel's path), libname-none and libname-number
# (_libname is None or 42).
import hashlib
import json
import os
import sys

import _sounddevice  # noqa: F401  (sounddevice: from _sounddevice import ffi)

_HERE = os.path.dirname(os.path.realpath(__file__))
if os.path.exists(os.path.join(_HERE, "portaudio-elsewhere")):
    _libname = "/usr/local/lib/libportaudio.dylib"
elif os.path.exists(os.path.join(_HERE, "portaudio-wrong-path-in-lib")):
    _libname = os.path.join(_HERE, "portaudio-wrong-path-in-lib")  # a regular file in lib, not the wheel's path
elif os.path.exists(os.path.join(_HERE, "libname-none")):
    _libname = None
elif os.path.exists(os.path.join(_HERE, "libname-number")):
    _libname = 42
else:
    _libname = os.path.join(_HERE, "_sounddevice_data", "portaudio-binaries", "libportaudio.dylib")


class PortAudioError(Exception):
    pass


def _report(event, **fields):
    sys.stderr.write("fake-sounddevice: " + json.dumps(dict(event=event, **fields)) + "\n")
    sys.stderr.flush()


def _work_entries():
    argv = sys.argv
    if "--work-dir" not in argv:
        return None
    return sorted(os.listdir(argv[argv.index("--work-dir") + 1]))


class RawOutputStream:
    def __init__(self, samplerate=None, blocksize=None, device=None, channels=None, dtype=None, **kwargs):
        if os.path.exists(os.path.join(_HERE, "open-fails")):
            raise PortAudioError("Error opening RawOutputStream")
        self.started = False
        _report("open", samplerate=samplerate, channels=channels, dtype=dtype, device=device)

    def __enter__(self):
        self.started = True
        return self

    def __exit__(self, *exc):
        self.close()

    def write(self, data):
        if os.path.exists(os.path.join(_HERE, "write-fails")):
            raise PortAudioError("Error writing to RawOutputStream")
        _report(
            "write",
            bytes=len(data),
            sha256=hashlib.sha256(bytes(data)).hexdigest(),
            started=self.started,
            workEntries=_work_entries(),
        )
        return False

    def close(self):
        _report("close")
