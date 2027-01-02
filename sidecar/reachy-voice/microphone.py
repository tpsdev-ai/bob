#!/usr/bin/env python3
"""The voice sidecar's microphone (bob#356): one CoreAudio device, by its UID.

sidecar.py makes a Microphone when its command names a record (--microphone), a
file with one line: the UID of the device. A name is not enough: two devices can
have the same.

The device is accepted when it is the only one with that UID, is alive, is USB or
built in, has an input stream and runs at 48000 Hz. Otherwise there is no
microphone; no other device is taken instead.

  microphone.py --list    one JSON line for each device that it can read and that has
                          an input: name, uid, transport, rate, muteReadable, and
                          `usable`: whether it passes the checks above now, with a
                          uid that fits the record. It opens no stream.

Python 3.9+, the standard library, on macOS.
"""

import ctypes
import json
import os
import re
import stat
import sys

DEVICE_UNAVAILABLE = "VOICE_DEVICE_UNAVAILABLE"
PERMISSION_REQUIRED = "VOICE_MIC_PERMISSION_REQUIRED"
CAPTURE_INCONCLUSIVE = "VOICE_CAPTURE_INCONCLUSIVE"

RECORD = re.compile(r"([^\x00-\x1f\x7f]+)\n?")
RECORD_OWNER = 0  # root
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
LONG, BOOLEAN = ctypes.c_long, ctypes.c_ubyte


class Range(ctypes.Structure):
    """CFRange."""

    _fields_ = [("start", LONG), ("length", LONG)]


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
        "AudioQueueStop": (STATUS, POINTER, BOOLEAN),
        "AudioQueueDispose": (STATUS, POINTER, BOOLEAN),
    },
    "CoreFoundation": {
        "CFStringCreateWithBytes": (POINTER, POINTER, TEXT, LONG, NUMBER, BOOLEAN),
        "CFStringGetLength": (LONG, POINTER),
        "CFStringGetCharacters": (None, POINTER, Range, POINTER),
        "CFEqual": (BOOLEAN, POINTER, POINTER),
        "CFRelease": (None, POINTER),
    },
    "objc": {
        "objc_getClass": (POINTER, TEXT),
        "sel_registerName": (POINTER, TEXT),
        "objc_msgSend": (LONG, POINTER, POINTER, POINTER),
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
LOSSES = (ALIVE.selector, INPUT_MUTE.selector)  # a change of these: what was heard goes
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


ON_CHANGE = ctypes.CFUNCTYPE(STATUS, NUMBER, NUMBER, ctypes.POINTER(Address), POINTER)
ON_SOUND = ctypes.CFUNCTYPE(
    None, POINTER, POINTER, ctypes.POINTER(Buffer), POINTER, NUMBER, POINTER
)


class Refused(Exception):
    """No input. code is for bob, reason for the log: fixed words and numbers."""

    def __init__(self, reason, code=DEVICE_UNAVAILABLE):
        super().__init__(reason)
        self.reason = reason
        self.code = code


def read_record(path):
    """The UID in the record. The file is root's, its mode lets no other account write
    it, and it has one name and is no link. ACLs are not read here (the release check's
    [P7] does). launch.py --check has its own reading and does not import this file."""
    handle = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        found = os.fstat(handle)
        if (
            not stat.S_ISREG(found.st_mode)
            or found.st_uid != RECORD_OWNER
            or found.st_mode & 0o022
            or found.st_nlink != 1
        ):
            raise Refused("record-file")
        with open(handle, encoding="utf-8", closefd=False) as source:
            line = RECORD.fullmatch(source.read())
    finally:
        os.close(handle)
    if line is None:
        raise Refused("record")
    return line.group(1)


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
        data = text.encode("utf-8")
        return POINTER(self.CFStringCreateWithBytes(None, data, len(data), UTF8, 0))

    def text(self, string):
        """The text of a CFString that is ours, which it releases."""
        units = (ctypes.c_uint16 * self.CFStringGetLength(string))()
        self.CFStringGetCharacters(string, Range(0, len(units)), units)
        self.CFRelease(string)
        return bytes(units).decode("utf-16-le", "replace")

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
        # Room for one more: CoreAudio gives what fits, so a full list may not be all.
        numbers = (NUMBER * ((self.size(HARDWARE, DEVICES) or 0) // ctypes.sizeof(NUMBER) + 1))()
        size = NUMBER(ctypes.sizeof(numbers))
        status = self.AudioObjectGetPropertyData(
            HARDWARE, ctypes.byref(DEVICES), 0, None, ctypes.byref(size), numbers
        )
        if status or size.value == ctypes.sizeof(numbers):
            raise Refused("no-list-of-devices")
        return numbers[: size.value // ctypes.sizeof(NUMBER)]

    def mute(self, device):
        """True, False, or None when the device has no mute for its input that can be read."""
        mute = self.read(device, INPUT_MUTE, NUMBER())
        return None if mute is None else mute != 0

    def find(self, uid):
        """The number of the only device with this UID; raises Refused."""
        wanted, found = self.string(uid), []
        try:
            for device in self.devices():
                its = self.read(device, UID, POINTER())
                if its is None:
                    raise Refused("unreadable-uid")  # it may be the same one
                if self.CFEqual(its, wanted):
                    found.append(device)
                self.CFRelease(its)
        finally:
            self.CFRelease(wanted)
        if len(found) != 1:
            raise Refused("two-devices" if found else "no-device")
        return found[0]

    def check(self, device):
        """Raises Refused unless the device is one to open."""
        if self.read(device, ALIVE, NUMBER()) != 1:
            raise Refused("not-alive")
        if self.read(device, TRANSPORT, NUMBER()) not in ACCEPTED_TRANSPORTS:
            raise Refused("transport")
        if not self.size(device, INPUT_STREAMS):
            raise Refused("no-input-stream")
        if self.read(device, RATE, ctypes.c_double()) != RATE_HZ:
            raise Refused("rate")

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


def end_process():
    """Status 1, after one try at a line in the log. This closes an input that neither
    a stop nor a disposal closed."""
    try:
        os.set_blocking(2, False)
        os.write(2, b"reachy-voice: microphone.not_closed\n")
    finally:
        os._exit(1)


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
        self._queue = None  # until its disposal succeeded; no other one is made before that
        self._runs = None  # its address, while its buffers go back to it
        self._broken = None  # the status with which one did not
        # CoreAudio gets their addresses, so they have to live as long as this.
        self._on_change = ON_CHANGE(self._change)
        self._on_sound = ON_SOUND(self._sound)

    def look(self, changed):
        if self._system is None:
            self._system = System()
        self._changed = changed
        # Each listener comes before the reading: CoreAudio tells of a change in between.
        if not self._watch(HARDWARE, DEVICES):
            raise Refused("no-listener")
        try:
            uid = read_record(self._record)
            device = self._system.find(uid), uid
        except Exception:
            self._unwatch(but=HARDWARE)
            self._device = None
            raise
        if device != self._device:
            self._unwatch(but=HARDWARE)
            self._device = device
        number = device[0]
        if not all([self._watch(number, which) for which in (ALIVE, RATE, INPUT_STREAMS)]):
            raise Refused("no-listener")
        self._system.check(number)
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

    def _change(self, _, count, addresses, *rest):
        # The others count by what the reading finds: a device that tells of its rate or
        # streams when its input starts would else be opened again and again.
        self._changed(any(addresses[at].selector in LOSSES for at in range(count)))
        return 0

    def open(self, take, waits):
        self._dispose()  # of a queue that is still there
        status = self._system.permission()
        if status in (RESTRICTED, DENIED):
            raise Refused("permission", PERMISSION_REQUIRED)
        self._broken = None
        try:
            self._start(waits)
        except Exception:
            self._dispose()
            raise
        self._take = take
        return PERMISSION_REQUIRED if status == NOT_DETERMINED else CAPTURE_INCONCLUSIVE

    def _start(self, waits):
        system, queue = self._system, POINTER()
        must(
            system.AudioQueueNewInput,
            *(ctypes.byref(PCM), self._on_sound, None, None, None, 0, ctypes.byref(queue)),
        )
        self._queue = queue
        wanted = system.string(self._device[1])
        try:
            must(system.AudioQueueSetProperty, queue, CURRENT_DEVICE, ctypes.byref(wanted), ctypes.sizeof(wanted))
            self._must_use(wanted)
            for _ in range(BLOCKS):
                buffer = ctypes.POINTER(Buffer)()
                must(system.AudioQueueAllocateBuffer, queue, BLOCK_BYTES, ctypes.byref(buffer))
                must(system.AudioQueueEnqueueBuffer, queue, buffer, 0, None)
            self._runs = queue.value
            if waits():
                raise Refused("changed", None)
            must(system.AudioQueueStart, queue, None)
            self._must_use(wanted)
        finally:
            system.CFRelease(wanted)

    def _must_use(self, wanted):
        """Raises Refused unless the queue's device is the one with this UID."""
        system, used, size = self._system, POINTER(), NUMBER(ctypes.sizeof(POINTER))
        must(system.AudioQueueGetProperty, self._queue, CURRENT_DEVICE, ctypes.byref(used), ctypes.byref(size))
        if size.value != ctypes.sizeof(used) or not used:
            raise Refused("unreadable-device")
        same = system.CFEqual(used, wanted)
        system.CFRelease(used)
        if not same:
            raise Refused("another-device")

    def _sound(self, _, queue, buffer, *rest):
        # A buffer of a queue from before this one is only overwritten.
        take = self._take if self._runs == queue else None
        size, data = buffer.contents.size, buffer.contents.data
        try:
            if take is not None and size:
                take((ctypes.c_ubyte * size).from_address(data))  # which copies it
        finally:
            ctypes.memset(data, 0, buffer.contents.capacity)
            status = self._runs == queue and self._system.AudioQueueEnqueueBuffer(queue, buffer, 0, None)
            if status and self._runs == queue:  # not because of a stop meanwhile
                self._broken = status
                self._changed(True)

    def close(self):
        self._dispose()
        broken, self._broken = self._broken, None
        return None if broken is None else f"AudioQueueEnqueueBuffer:{broken}"

    def _dispose(self):
        # AudioQueue.h, of calls that succeed and that no callback makes: a stop waits
        # for the callbacks, and after the disposal, which frees the buffers, none comes.
        self._runs = self._take = None
        if self._queue is not None:
            stopped = self._system.AudioQueueStop(self._queue, 1) == 0  # the device may be gone
            try:
                must(self._system.AudioQueueDispose, self._queue, 1)
            except Refused:
                if stopped:
                    raise
                end_process()
            self._queue = None


def main(argv):
    if argv != ["--list"]:
        raise SystemExit("usage: microphone.py --list")
    system = System()

    def usable(device, uid):
        """Whether a record can hold this UID, and the device passes the checks."""
        line = uid and RECORD.fullmatch(uid)
        if not line or line.group(1) != uid:
            return False
        try:
            system.check(device)
            return system.find(uid) == device
        except Refused:
            return False

    for device in system.devices():
        if not system.size(device, INPUT_STREAMS):
            continue
        uid = system.read_text(device, UID)
        transport = system.read(device, TRANSPORT, NUMBER())
        line = {
            "name": system.read_text(device, NAME),
            "uid": uid,
            "usable": usable(device, uid),
            "transport": transport and transport.to_bytes(4, "big").decode("latin-1").strip(),
            "rate": system.read(device, RATE, ctypes.c_double()),
            "muteReadable": system.mute(device) is not None,
        }
        print(json.dumps(line, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
