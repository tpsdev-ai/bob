#!/usr/bin/env python3
"""The voice sidecar's microphone (bob#356): one CoreAudio device, by its UID.

sidecar.py makes a Microphone when its command names a record (--microphone), a
file with one line: the UID of the device. A name is not enough: two devices can
have the same.

The device is accepted when it is the only one with that UID, is alive, is USB or
built in, has an input stream and runs at 48000 Hz. Otherwise there is no
microphone; no other device is taken instead.

  microphone.py --list    one JSON line for each device with an input: name, uid,
                          transport, rate, and whether its mute can be read.
                          It opens no stream.

Python 3.9+, the standard library, on macOS.
"""

import ctypes
import json
import re
import sys

DEVICE_UNAVAILABLE = "VOICE_DEVICE_UNAVAILABLE"
PERMISSION_REQUIRED = "VOICE_MIC_PERMISSION_REQUIRED"
CAPTURE_INCONCLUSIVE = "VOICE_CAPTURE_INCONCLUSIVE"

RECORD = re.compile(r"[^\x00-\x1f\x7f]+\n?")  # launch.py --check has the same
RATE_HZ = 48000
BLOCK_BYTES = 1920  # 20 ms
BLOCKS = 10  # that the queue fills in turn

FRAMEWORK = "/System/Library/Frameworks/{0}.framework/{0}"
LIBRARIES = {
    "CoreAudio": FRAMEWORK.format("CoreAudio"),
    "AudioToolbox": FRAMEWORK.format("AudioToolbox"),
    "CoreFoundation": FRAMEWORK.format("CoreFoundation"),
    "AVFoundation": FRAMEWORK.format("AVFoundation"),
    "objc": "/usr/lib/libobjc.A.dylib",
}
STATUS, NUMBER, POINTER, TEXT = ctypes.c_int32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_char_p
# Each function that is called: what it returns, then what it takes.
FUNCTIONS = {
    "CoreAudio": {
        "AudioObjectGetPropertyDataSize": (STATUS, NUMBER, POINTER, NUMBER, POINTER, POINTER),
        "AudioObjectGetPropertyData": (STATUS, NUMBER, POINTER, NUMBER, POINTER, POINTER, POINTER),
        "AudioObjectAddPropertyListener": (STATUS, NUMBER, POINTER, POINTER, POINTER),
        "AudioObjectRemovePropertyListener": (STATUS, NUMBER, POINTER, POINTER, POINTER),
    },
    "AudioToolbox": {
        "AudioQueueNewInput": (STATUS, POINTER, POINTER, POINTER, POINTER, POINTER, NUMBER, POINTER),
        "AudioQueueSetProperty": (STATUS, POINTER, NUMBER, POINTER, NUMBER),
        "AudioQueueGetProperty": (STATUS, POINTER, NUMBER, POINTER, POINTER),
        "AudioQueueAllocateBuffer": (STATUS, POINTER, NUMBER, POINTER),
        "AudioQueueEnqueueBuffer": (STATUS, POINTER, POINTER, NUMBER, POINTER),
        "AudioQueueStart": (STATUS, POINTER, POINTER),
        "AudioQueueStop": (STATUS, POINTER, ctypes.c_ubyte),
        "AudioQueueDispose": (STATUS, POINTER, ctypes.c_ubyte),
    },
    "CoreFoundation": {
        "CFStringCreateWithCString": (POINTER, POINTER, TEXT, NUMBER),
        "CFStringGetCString": (ctypes.c_ubyte, POINTER, POINTER, ctypes.c_long, NUMBER),
        "CFRelease": (None, POINTER),
    },
    "objc": {
        "objc_getClass": (POINTER, TEXT),
        "sel_registerName": (POINTER, TEXT),
        "objc_msgSend": (ctypes.c_long, POINTER, POINTER, POINTER),
    },
}


def four(text):
    """CoreAudio's number for four characters."""
    return int.from_bytes(text.encode("ascii"), "big")


class Address(ctypes.Structure):
    """AudioObjectPropertyAddress, for the main element."""

    _fields_ = [("selector", NUMBER), ("scope", NUMBER), ("element", NUMBER)]


def address(selector, scope="glob"):
    return Address(four(selector), four(scope), 0)


HARDWARE = 1  # the object that has the list of devices
DEVICES = address("dev#")
UID = address("uid ")
NAME = address("lnam")
TRANSPORT = address("tran")
RATE = address("nsrt")
ALIVE = address("livn")
INPUT_STREAMS = address("stm#", "inpt")
INPUT_MUTE = address("mute", "inpt")
ACCEPTED_TRANSPORTS = (four("usb "), four("bltn"))
CURRENT_DEVICE = four("aqcd")
UTF8 = 0x08000100

# AVCaptureDevice's authorization status.
NOT_DETERMINED, RESTRICTED, DENIED = 0, 1, 2


class Format(ctypes.Structure):
    """AudioStreamBasicDescription."""

    _fields_ = [("rate", ctypes.c_double)] + [
        (name, NUMBER)
        for name in ("id", "flags", "packet_bytes", "packet_frames", "frame_bytes", "channels", "bits", "reserved")
    ]


PCM = Format(RATE_HZ, four("lpcm"), 4 | 8, 2, 1, 2, 1, 16, 0)  # signed integers, packed


class Buffer(ctypes.Structure):
    """AudioQueueBuffer, as far as it is read."""

    _fields_ = [("capacity", NUMBER), ("data", POINTER), ("size", NUMBER)]


ON_CHANGE = ctypes.CFUNCTYPE(STATUS, NUMBER, NUMBER, POINTER, POINTER)
ON_SOUND = ctypes.CFUNCTYPE(
    None, POINTER, POINTER, ctypes.POINTER(Buffer), POINTER, NUMBER, POINTER
)


class Refused(Exception):
    """No input. code is for bob, reason for the log: fixed words and numbers."""

    def __init__(self, reason, code=DEVICE_UNAVAILABLE):
        super().__init__(reason)
        self.reason = reason
        self.code = code


class System:
    """What macOS says about its audio devices and about the permission."""

    def __init__(self):
        for library, functions in FUNCTIONS.items():
            loaded = ctypes.CDLL(LIBRARIES[library])
            for name, (result, *arguments) in functions.items():
                function = getattr(loaded, name)
                function.restype, function.argtypes = result, arguments
                setattr(self, name, function)

    def string(self, text):
        """A CFString; the caller releases it."""
        return POINTER(self.CFStringCreateWithCString(None, text.encode("utf-8"), UTF8))

    def text(self, string):
        """The text of a CFString that is ours, which it releases."""
        into = ctypes.create_string_buffer(1024)
        fits = self.CFStringGetCString(string, into, len(into), UTF8)
        self.CFRelease(string)
        return into.value.decode("utf-8") if fits else None

    def read(self, device, which, into):
        """A property in the ctypes value into; None when it cannot be read."""
        size = NUMBER(ctypes.sizeof(into))
        status = self.AudioObjectGetPropertyData(
            device, ctypes.byref(which), 0, None, ctypes.byref(size), ctypes.byref(into)
        )
        return None if status or size.value != ctypes.sizeof(into) else into.value

    def read_text(self, device, which):
        string = self.read(device, which, POINTER())
        return self.text(string) if string else None

    def size(self, device, which):
        size = NUMBER()
        status = self.AudioObjectGetPropertyDataSize(
            device, ctypes.byref(which), 0, None, ctypes.byref(size)
        )
        return None if status else size.value

    def devices(self):
        size = NUMBER(self.size(HARDWARE, DEVICES) or 0)
        numbers = (NUMBER * (size.value // ctypes.sizeof(NUMBER)))()
        if self.AudioObjectGetPropertyData(
            HARDWARE, ctypes.byref(DEVICES), 0, None, ctypes.byref(size), numbers
        ):
            raise Refused("no-list-of-devices")
        return numbers[: size.value // ctypes.sizeof(NUMBER)]

    def mute(self, device):
        """True, False, or None when the device has no mute for its input that can be read."""
        mute = self.read(device, INPUT_MUTE, NUMBER())
        return None if mute is None else mute != 0

    def find(self, uid):
        """The number of the accepted device with this UID; raises Refused."""
        found = [device for device in self.devices() if self.read_text(device, UID) == uid]
        if len(found) != 1:
            raise Refused("two-devices" if found else "no-device")
        device = found[0]
        if self.read(device, TRANSPORT, NUMBER()) not in ACCEPTED_TRANSPORTS:
            raise Refused("transport")
        if not self.size(device, INPUT_STREAMS):
            raise Refused("no-input-stream")
        if self.read(device, RATE, ctypes.c_double()) != RATE_HZ:
            raise Refused("rate")
        return device

    def permission(self):
        """AVCaptureDevice's authorization status for sound, or None when it cannot be read."""
        try:
            ctypes.CDLL(LIBRARIES["AVFoundation"])  # it has the class
        except OSError:
            return None
        kind = self.objc_getClass(b"AVCaptureDevice")
        if not kind:
            return None
        sound = self.string("soun")
        status = self.objc_msgSend(
            kind, self.sel_registerName(b"authorizationStatusForMediaType:"), sound
        )
        self.CFRelease(sound)
        return status


def must(call, *arguments):
    status = call(*arguments)
    if status:
        raise Refused(f"{call.__name__}:{status}")


class Microphone:
    """The device of a record, for sidecar.py (its class Hearing says what each call
    does). One thread makes the calls; CoreAudio calls changed() and take() from any
    thread, also from that one."""

    def __init__(self, record):
        self._record = record
        self._system = None
        self._device = None  # its number and its UID
        self._watched = []  # what has a listener: a device, or HARDWARE, and an address
        self._changed = None
        self._take = None
        self._queue = None
        # CoreAudio gets their addresses, so they have to live as long as this.
        self._on_change = ON_CHANGE(self._change)
        self._on_sound = ON_SOUND(self._sound)

    def look(self, changed):
        if self._system is None:
            self._system = System()
        self._changed = changed
        # Each listener comes before the reading: a change in between is not missed.
        if not self._watch(HARDWARE, DEVICES):
            raise Refused("no-listener")
        try:
            with open(self._record, encoding="utf-8") as source:
                uid = source.read()
            if not RECORD.fullmatch(uid):
                raise Refused("record")
            uid = uid.rstrip("\n")
            device = self._system.find(uid), uid
        except Exception:
            self._unwatch(but=HARDWARE)
            self._device = None
            raise
        if device != self._device:
            self._unwatch(but=HARDWARE)
            self._device = device
        number = device[0]
        if not self._watch(number, ALIVE):
            raise Refused("no-listener")
        if self._system.read(number, ALIVE, NUMBER()) != 1:
            raise Refused("not-alive")
        watched = self._watch(number, INPUT_MUTE)
        return device, self._system.mute(number) if watched else None

    def leave(self):
        self._unwatch()
        self._device = None

    def _watch(self, device, which):
        """Whether the property has a listener now."""
        if (device, which) in self._watched:
            return True
        if self._system.AudioObjectAddPropertyListener(
            device, ctypes.byref(which), self._on_change, None
        ):
            return False
        self._watched.append((device, which))
        return True

    def _unwatch(self, but=None):
        for device, which in [entry for entry in self._watched if entry[0] != but]:
            # Its status is not looked at: the device may be gone.
            self._system.AudioObjectRemovePropertyListener(
                device, ctypes.byref(which), self._on_change, None
            )
            self._watched.remove((device, which))

    def _change(self, *_):
        changed = self._changed
        if changed is not None:
            changed()
        return 0

    def open(self, take):
        status = self._system.permission()
        if status in (RESTRICTED, DENIED):
            raise Refused("permission", PERMISSION_REQUIRED)
        self._take = take
        try:
            self._start()
        except Exception:
            self.close()
            raise
        return PERMISSION_REQUIRED if status == NOT_DETERMINED else CAPTURE_INCONCLUSIVE

    def _start(self):
        system, queue, wanted = self._system, POINTER(), self._device[1]
        must(
            system.AudioQueueNewInput,
            *(ctypes.byref(PCM), self._on_sound, None, None, None, 0, ctypes.byref(queue)),
        )
        self._queue = queue
        uid = system.string(wanted)
        try:
            must(system.AudioQueueSetProperty, queue, CURRENT_DEVICE, ctypes.byref(uid), ctypes.sizeof(uid))
        finally:
            system.CFRelease(uid)
        for _ in range(BLOCKS):
            buffer = ctypes.POINTER(Buffer)()
            must(system.AudioQueueAllocateBuffer, queue, BLOCK_BYTES, ctypes.byref(buffer))
            must(system.AudioQueueEnqueueBuffer, queue, buffer, 0, None)
        must(system.AudioQueueStart, queue, None)
        used, size = POINTER(), NUMBER(ctypes.sizeof(POINTER))
        must(system.AudioQueueGetProperty, queue, CURRENT_DEVICE, ctypes.byref(used), ctypes.byref(size))
        if not used or system.text(used) != wanted:
            raise Refused("another-device")

    def _sound(self, _, queue, buffer, *rest):
        take, now = self._take, self._queue
        runs = take is not None and now is not None and queue == now.value
        size, data = buffer.contents.size, buffer.contents.data
        if runs and size:
            take((ctypes.c_ubyte * size).from_address(data))  # which copies it
        ctypes.memset(data, 0, buffer.contents.capacity)
        if runs:
            self._system.AudioQueueEnqueueBuffer(queue, buffer, 0, None)

    def close(self):
        # AudioQueue.h: a stop waits for the callbacks, and after the disposal, which
        # frees the buffers, none comes. Both hold outside of a callback.
        queue, self._queue, self._take = self._queue, None, None
        if queue is not None:
            self._system.AudioQueueStop(queue, 1)  # the device may be gone
            must(self._system.AudioQueueDispose, queue, 1)


def main(argv):
    if argv != ["--list"]:
        raise SystemExit("usage: microphone.py --list")
    system = System()
    for device in system.devices():
        if not system.size(device, INPUT_STREAMS):
            continue
        transport = system.read(device, TRANSPORT, NUMBER())
        line = {
            "name": system.read_text(device, NAME),
            "uid": system.read_text(device, UID),
            "transport": transport and transport.to_bytes(4, "big").decode("latin-1").strip(),
            "rate": system.read(device, RATE, ctypes.c_double()),
            "muteReadable": system.mute(device) is not None,
        }
        print(json.dumps(line, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
