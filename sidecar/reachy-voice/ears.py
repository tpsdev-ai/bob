"""The voice sidecar's ears, without a microphone (bob#356). sidecar.py loads this
at a configure that asks for capture, when it has a microphone, a socket file for the
speech-to-text program and the digest of that program's model; so far only the tests
give it a microphone.

Ears takes the device's sound in blocks and gives back one utterance at a time:
  Downsampler   48 kHz to 16 kHz;
  WakeWord      "Hey Jarvis", with pymicro-wakeword's library and model;
  EndOfSpeech   the silence that ends an utterance, with Silero's model: 600 ms,
                or 3.0 s while less than 420 ms of speech followed the wake word;
  Ring          up to 2.0 s of sound before the wake word was heard.

Sound is 16-bit little-endian PCM with one channel, in bytes or a bytearray;
Ears.feed also takes a buffer of samples. The classes start no Python thread, log
and print nothing and write no file; the TensorFlow Lite library can write a line of
its own to stderr when it refuses a call. They load nothing for sound devices: from
the lib folder only numpy, onnxruntime and WAKE_PACKAGES, and through ctypes only
WAKE_LIBRARY. Buffers of their own hold the sound that they keep between two
calls, and those are overwritten where this file says so. What the packages keep,
and copies made while a call runs, are not overwritten.

Python 3.9+. Importing this file needs the standard library alone. Downsampler,
WakeWord and EndOfSpeech import numpy and the packages when they are made; the
caller has put the install's lib folder first on sys.path, as the sidecar's
load_output does.
"""

import hashlib
import os
import sys

SAMPLE_BYTES = 2
DEVICE_RATE = 48000  # Hz, what Ears.feed takes
RATE = 16000  # Hz, everything behind the downsampler
DOWN = DEVICE_RATE // RATE

# The low-pass filter in front of taking every third sample.
FILTER_REACH = 48  # coefficients on each side of the middle one
FILTER_CUTOFF = 0.92  # of the 8 kHz that sound at 16 kHz can hold

FRAME_BYTES = RATE * 10 // 1000 * SAMPLE_BYTES  # 10 ms, the step in which Ears works
LEAD_IN_BYTES = RATE * 2 * SAMPLE_BYTES  # 2.0 s up to the hit
MAX_AFTER_HIT_BYTES = RATE * 15 * SAMPLE_BYTES  # 15 s behind the hit
MAX_UTTERANCE_BYTES = LEAD_IN_BYTES + MAX_AFTER_HIT_BYTES  # 544,000
# 500 ms: shorter than the shortest silence that ends an utterance, so that one
# block cannot hold the ends of two.
MAX_BLOCK_BYTES = DEVICE_RATE // 2 * SAMPLE_BYTES

WAKE_THRESHOLD = 0.50  # the mean of the last scores has to be above this
WAKE_WINDOW = 5  # scores in that mean
# The two files of pymicro-wakeword's wheel, as wakeword.sha256 records them.
WAKE_LIBRARY = os.path.join("pymicro_wakeword", "lib", "libtensorflowlite_c.dylib")
WAKE_LIBRARY_SHA256 = "e77597b3710e43f58f1c37a9c8979a82901ed9f3a11de71e95f2154a4c9ce6d7"
WAKE_MODEL = os.path.join("pymicro_wakeword", "models", "hey_jarvis.tflite")
WAKE_MODEL_SHA256 = "21a7976add39ee24ec96c63d96b7aaa18e24d1d9824b963e451da8feb4b78b77"
WAKE_PACKAGES = ("pymicro_features", "micro_features_cpp", "pymicro_wakeword")
# The model's tensors: TensorFlow Lite's type number, the dimensions, the scale
# and the zero point. 9 is int8 and 3 is uint8; the input is 3 frames of 40.
WAKE_INPUT = (9, (1, 3, 40), 0.10196078568696976, -128)
WAKE_OUTPUT = (3, (1, 1), 0.00390625, 0)

SPEECH_MODEL_SHA256 = "a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28"
SPEECH_THRESHOLD = 0.5  # a score from here on is speech
SPEECH_FRAME_BYTES = RATE * 30 // 1000 * SAMPLE_BYTES  # 30 ms, what the model takes
SPEECH_END_FRAMES = 20  # 600 ms without speech end an utterance with a request
PAUSE_END_FRAMES = 100  # 3.0 s without speech end one without
# What counts as a request: this many frames of speech behind the hit, 420 ms in
# all. Measured: "Hey Jarvis" alone left at most 12 behind its hit, in takes of
# generated voices, some of them slowed to 1.5 times the length.
REQUEST_FRAMES = 14

# A file or package is missing, cannot be read or loaded, lies outside the lib
# folder, or the file has another SHA-256; or a part of Ears failed without a code.
MODEL_UNAVAILABLE = "VOICE_MODEL_UNAVAILABLE"
# The wake word model's tensors are not the recorded ones.
WAKE_MODEL_MISMATCH = "VOICE_WAKE_MODEL_MISMATCH"


class EarsError(Exception):
    """One fixed code, and no other text."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def code_of(err):
    """The code of an EarsError, and MODEL_UNAVAILABLE for any other error."""
    return err.code if isinstance(err, EarsError) else MODEL_UNAVAILABLE


def wipe(buffer):
    """Overwrites a bytearray with zeros, in place."""
    with memoryview(buffer) as view:
        view[:] = bytes(len(view))


def checked_bytes(path, sha256):
    """The file's bytes; refused when it cannot be read or has another SHA-256."""
    try:
        with open(path, "rb") as fh:
            data = fh.read()
    except OSError:
        raise EarsError(MODEL_UNAVAILABLE) from None
    if hashlib.sha256(data).hexdigest() != sha256:
        raise EarsError(MODEL_UNAVAILABLE)
    return data


def inside(path, root):
    """True when path is a string whose real path is under the real directory root."""
    return isinstance(path, str) and os.path.realpath(path).startswith(root + os.sep)


class Frames:
    """Cuts a stream of sound into frames of one size."""

    def __init__(self, size):
        self._frame = bytearray(size)
        self._held = 0

    def cut(self, sound):
        """Yields the one frame buffer each time it is full. The rest waits in it
        for the next call."""
        at = 0
        with memoryview(sound) as view:
            while at < len(view):
                take = min(len(self._frame) - self._held, len(view) - at)
                self._frame[self._held : self._held + take] = view[at : at + take]
                self._held += take
                at += take
                if self._held == len(self._frame):
                    self._held = 0
                    yield self._frame

    def wipe(self):
        wipe(self._frame)
        self._held = 0


class Downsampler:
    """48 kHz to 16 kHz: a low-pass filter of 97 coefficients, then every third
    sample. How the sound is cut into blocks does not change the output."""

    def __init__(self):
        import numpy as np

        self._np = np
        k = np.arange(-FILTER_REACH, FILTER_REACH + 1)
        self._filter = np.sinc(k / DOWN * FILTER_CUTOFF) * np.hamming(len(k))
        self._filter /= self._filter.sum()
        self._history = np.zeros(2 * FILTER_REACH)  # the samples before the next block
        self._seen = 0  # samples since the last one that was kept

    def step(self, block_48k):
        """The 16-kHz sound that is complete with this block, as bytes."""
        np = self._np
        block = np.frombuffer(block_48k, "<i2")
        if not len(block):
            return b""
        sound = np.concatenate((self._history, block))
        kept = np.convolve(sound, self._filter, "valid")[DOWN - 1 - self._seen :: DOWN]
        self._history[:] = sound[-len(self._history) :]
        self._seen = (self._seen + len(block)) % DOWN
        return np.clip(np.rint(kept), -32768, 32767).astype("<i2").tobytes()

    def reset(self):
        """Starts a new stream and overwrites the samples it holds."""
        self._history[:] = 0
        self._seen = 0


def status_ok(result, call, arguments):
    """Refuses a status of the TensorFlow Lite library that is not its 0 for success."""
    if result != 0:
        raise EarsError(MODEL_UNAVAILABLE)
    return result


def pointer_ok(result, call, arguments):
    """Refuses a null pointer of the TensorFlow Lite library."""
    if not result:
        raise EarsError(MODEL_UNAVAILABLE)
    return result


# The package does not look at what these calls of the library return. Each has its
# check here; a model that could not be read makes no interpreter.
WAKE_CALLS = {
    "TfLiteInterpreterCreate": pointer_ok,
    "TfLiteInterpreterAllocateTensors": status_ok,
    "TfLiteTensorCopyFromBuffer": status_ok,
    "TfLiteInterpreterInvoke": status_ok,
    "TfLiteTensorCopyToBuffer": status_ok,
}


class WakeWord:
    """Hears "Hey Jarvis", with the library and the model in the install's lib folder.
    Both files are checked before the library is loaded."""

    def __init__(self, lib_dir):
        self._lib_dir = os.path.realpath(lib_dir)
        library = self._checked(os.path.join(self._lib_dir, WAKE_LIBRARY), WAKE_LIBRARY_SHA256)
        model = self._checked(os.path.join(self._lib_dir, WAKE_MODEL), WAKE_MODEL_SHA256)
        try:
            # The package makes its library's symbols visible to everything that
            # is loaded later, so the features extension is loaded first.
            import pymicro_features  # noqa: F401
            from pymicro_wakeword import MicroWakeWord, MicroWakeWordFeatures
        except Exception:  # a package can fail to load in any way
            raise EarsError(MODEL_UNAVAILABLE) from None
        try:
            modules = [m for n, m in sys.modules.items() if n.partition(".")[0] in WAKE_PACKAGES]
            if not all(inside(getattr(m, "__file__", None), self._lib_dir) for m in modules):
                raise EarsError(MODEL_UNAVAILABLE)

            class Model(MicroWakeWord):
                # The package's __del__ reads both, also when its constructor
                # failed before it set them.
                model = interpreter = None

                def _load_model(self):
                    for name, check in WAKE_CALLS.items():
                        getattr(self.lib, name).errcheck = check
                    super()._load_model()

            self._features = MicroWakeWordFeatures()
            self._model = Model(
                "hey_jarvis",
                wake_word="Hey Jarvis",
                tflite_model=model,
                probability_cutoff=WAKE_THRESHOLD,
                sliding_window_size=WAKE_WINDOW,
                trained_languages=["en"],
                libtensorflowlite_c_path=library,
            )
        except OSError:
            raise EarsError(MODEL_UNAVAILABLE) from None
        except (RuntimeError, ValueError):  # no tensor, or one of an unknown type
            raise EarsError(WAKE_MODEL_MISMATCH) from None
        if (
            self._tensor(self._model.input_tensor) != WAKE_INPUT
            or self._tensor(self._model.output_tensor) != WAKE_OUTPUT
        ):
            raise EarsError(WAKE_MODEL_MISMATCH)
        self.model_sha256 = WAKE_MODEL_SHA256

    def _checked(self, path, sha256):
        """The path, when it leads to a file in the lib folder with this SHA-256."""
        if not inside(path, self._lib_dir):
            raise EarsError(MODEL_UNAVAILABLE)
        checked_bytes(path, sha256)
        return path

    def _tensor(self, tensor):
        lib = self._model.lib
        quantization = lib.TfLiteTensorQuantizationParams(tensor)
        return (
            lib.TfLiteTensorType(tensor),
            tuple(lib.TfLiteTensorDim(tensor, i) for i in range(lib.TfLiteTensorNumDims(tensor))),
            quantization.scale,
            quantization.zero_point,
        )

    def scores(self, samples_16k):
        """The package's scores: the first after 30 ms of sound, then one for each
        10 ms. Every third is the mean of the model's last five scores, the others
        and the first ones are 0.0."""
        frames = self._features.process_streaming(bytes(samples_16k))
        return [self._model.process_streaming_prob(features) for features in frames]

    def step(self, samples_16k):
        """True when a score goes over the threshold."""
        return any(score > self._model.probability_cutoff for score in self.scores(samples_16k))

    def reset(self):
        """Forgets the sound so far. The package reads the model's file again for
        this, from the real path that it found at the start, so the file at that
        path is checked again."""
        self._features.reset()
        self._checked(os.fsdecode(self._model.model_path), WAKE_MODEL_SHA256)
        self._model.reset()


class EndOfSpeech:
    """Silero's model through onnxruntime, on the CPU with one thread."""

    def __init__(self, model_path):
        model = checked_bytes(model_path, SPEECH_MODEL_SHA256)
        try:
            import numpy as np
            import onnxruntime

            options = onnxruntime.SessionOptions()
            options.intra_op_num_threads = 1
            options.inter_op_num_threads = 1
            self._session = onnxruntime.InferenceSession(
                model, options, providers=["CPUExecutionProvider"]
            )
        except Exception:  # onnxruntime raises classes of its own
            raise EarsError(MODEL_UNAVAILABLE) from None
        self._np = np
        self._rate = np.array(RATE, np.int64)
        self._frames = Frames(SPEECH_FRAME_BYTES)
        self.reset()

    def step(self, samples_16k):
        """True when the silence since the last speech or the reset is long enough:
        600 ms after REQUEST_FRAMES of speech since the reset, 3.0 s after fewer."""
        ended = False
        for frame in self._frames.cut(samples_16k):
            if self._score(frame) >= SPEECH_THRESHOLD:
                self._speech += 1
                self._quiet = 0
            else:
                self._quiet += 1
            request = self._speech >= REQUEST_FRAMES
            ended = ended or self._quiet >= (SPEECH_END_FRAMES if request else PAUSE_END_FRAMES)
        return ended

    def _score(self, frame):
        np = self._np
        sound = np.frombuffer(frame, "<i2").astype(np.float32)[None] / 32767
        inputs = {"input": sound, "sr": self._rate, "h": self._h, "c": self._c}
        score, self._h, self._c = self._session.run(None, inputs)
        return float(score[0][0])

    def reset(self):
        """Forgets the sound so far and overwrites the part of a frame it holds."""
        self._frames.wipe()
        self._speech = 0  # frames since the reset
        self._quiet = 0  # frames since the last speech or the reset
        self._h = self._np.zeros((2, 1, 64), self._np.float32)
        self._c = self._np.zeros((2, 1, 64), self._np.float32)


class Ring:
    """The last 2.0 s of 16-kHz sound, in one buffer that is allocated once."""

    def __init__(self):
        self._buffer = bytearray(LEAD_IN_BYTES)
        self._at = 0  # where the next byte goes
        self._length = 0

    def write(self, sound):
        size = len(self._buffer)
        with memoryview(sound) as view:
            last = view[-size:]
            first = min(len(last), size - self._at)
            self._buffer[self._at : self._at + first] = last[:first]
            self._buffer[: len(last) - first] = last[first:]
            self._at = (self._at + len(last)) % size
            self._length = min(size, self._length + len(last))

    def copy_into(self, target):
        """Copies the sound to the start of target, oldest first; returns its length
        in bytes."""
        size = len(self._buffer)
        start = (self._at - self._length) % size
        first = min(self._length, size - start)
        with memoryview(self._buffer) as ring, memoryview(target) as out:
            out[:first] = ring[start : start + first]
            out[first : self._length] = ring[: self._length - first]
        return self._length

    def wipe(self):
        """Overwrites the buffer with zeros; the ring is empty."""
        wipe(self._buffer)
        self._at = 0
        self._length = 0


class Ears:
    """Waits for the wake word, collects what follows until end_of_speech says that
    it ended or 15 s are full, and waits again. The three parts are handed in; each
    has step() and reset()."""

    def __init__(self, downsampler, wake, end_of_speech):
        self.too_long = 0  # utterances dropped at 15 s
        self._downsampler = downsampler
        self._wake = wake
        self._end_of_speech = end_of_speech
        self._frames = Frames(FRAME_BYTES)
        self._ring = Ring()
        self._utterance = bytearray(MAX_UTTERANCE_BYTES)
        self._length = 0  # bytes of it in use while collecting
        self._limit = None  # the length at which it is dropped; None while waiting
        self._failed = None  # the code of the part that failed first

    def feed(self, block_48k):
        """One contiguous block from the device, at most 500 ms. Returns None, or a
        finished utterance: a new bytearray that the caller owns and has to wipe.
        When step() or reset() of a part fails, this overwrites the buffers of this
        class and raises an EarsError with code_of() that failure; so does every
        later call, until a stop() raises none."""
        if self._failed:
            raise EarsError(self._failed)
        block = memoryview(block_48k).cast("B")
        if len(block) > MAX_BLOCK_BYTES or len(block) % SAMPLE_BYTES:
            raise ValueError("a block holds whole samples, at most 500 ms")
        finished = None
        try:
            for frame in self._frames.cut(self._downsampler.step(block)):
                if self._limit is None:
                    self._listen(frame)
                else:
                    finished = self._collect(frame) or finished
        except Exception as err:  # the packages raise classes of their own
            self._forget()
            self._failed = code_of(err)
            raise EarsError(self._failed) from None
        return finished

    def _listen(self, frame):
        self._ring.write(frame)
        if self._wake.step(frame):
            self._length = self._ring.copy_into(self._utterance)
            self._limit = self._length + MAX_AFTER_HIT_BYTES

    def _collect(self, frame):
        end = self._length + len(frame)
        self._utterance[self._length : end] = frame
        self._length = end
        finished = False
        try:
            finished = self._end_of_speech.step(frame)
        finally:  # an utterance at its limit counts also when step() failed
            dropped = end >= self._limit and not finished
            self.too_long += dropped
        if not finished and not dropped:
            return None
        self._reset(self._end_of_speech, self._wake)
        with memoryview(self._utterance) as view:
            utterance = bytearray(view[:end]) if finished else None
        self._forget()
        return utterance

    def _reset(self, *parts):
        """Attempts every reset and reports the first failure as an EarsError, using
        MODEL_UNAVAILABLE when it has no code. A failure overwrites the buffers."""
        self._failed = None
        for part in parts:
            try:
                part.reset()
            except Exception as err:
                self._failed = self._failed or code_of(err)
                self._forget()  # before another part is tried
        if self._failed:
            raise EarsError(self._failed)

    def _forget(self):
        """Overwrites every buffer of this class and waits with an empty ring."""
        self._frames.wipe()
        self._ring.wipe()
        wipe(self._utterance)
        self._limit = None

    def stop(self):
        """For mute, playback and disconnect: drops what was collected, overwrites
        the buffers, then resets the parts. The next block starts a new stream."""
        self._forget()
        self._reset(self._downsampler, self._end_of_speech, self._wake)
