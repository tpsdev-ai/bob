# A stand-in for sounddevice 0.5.6 (bob#356 tests), installed as
# <the stand-in Piper install>/lib/sounddevice.py, where the sidecar imports it
# from. It opens no device, loads no library and plays nothing. It reports each
# stream it opens, each write, each stop and each close as one line on stderr,
# the sidecar's log:
#   fake-sounddevice: {"event": "open", "samplerate": ..., "channels": ..., "dtype": ..., "device": ...}
#   fake-sounddevice: {"event": "write", "bytes": N, "sha256": ..., "started": ..., "workEntries": [...]}
#   fake-sounddevice: {"event": "stop"} and {"event": "close"}
# A write lists the sidecar's --work-dir as it plays. Like sounddevice, it
# imports its binding, _sounddevice, which imports _cffi_backend (stand-ins
# beside it). A file beside this one picks a failure: import-fails (the import
# raises OSError, as sounddevice's does when PortAudio does not load),
# open-fails (opening a stream raises PortAudioError), start-fails (start() raises it), write-fails
# (a write raises it), stop-fails and close-fails (stop() or close() raises it
# when called with ignore_errors=False; the default is True, as in
# sounddevice), portaudio-elsewhere (the reported _libname is a path
# outside this directory), portaudio-wrong-path-in-lib (the reported _libname
# is that marker file, in this directory but not at the wheel's PortAudio
# path), libname-none and libname-number (_libname is None or 42). _libname is
# only reported: nothing is loaded from it.
import hashlib
import json
import os
import sys

import _sounddevice  # noqa: F401  (sounddevice: from _sounddevice import ffi)

_HERE = os.path.dirname(os.path.realpath(__file__))
if os.path.exists(os.path.join(_HERE, "import-fails")):
    raise OSError("PortAudio library not found")
if os.path.exists(os.path.join(_HERE, "portaudio-elsewhere")):
    _libname = "/usr/local/lib/libportaudio.dylib"
elif os.path.exists(os.path.join(_HERE, "portaudio-wrong-path-in-lib")):
    _libname = os.path.join(_HERE, "portaudio-wrong-path-in-lib")  # the marker file, not the wheel's path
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

    # As in sounddevice 0.5.6: entering starts the stream, and leaving stops
    # and closes it; a start that raises in __enter__ skips __exit__.
    def __enter__(self):
        self.start()
        return self

    def __exit__(self, *exc):
        self.stop()
        self.close()

    def start(self):
        if os.path.exists(os.path.join(_HERE, "start-fails")):
            raise PortAudioError("Error starting stream")
        self.started = True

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

    def stop(self, ignore_errors=True):
        _report("stop")
        if not ignore_errors and os.path.exists(os.path.join(_HERE, "stop-fails")):
            raise PortAudioError("Error stopping stream")

    def close(self, ignore_errors=True):
        _report("close")
        if not ignore_errors and os.path.exists(os.path.join(_HERE, "close-fails")):
            raise PortAudioError("Error closing stream")
