"""Makes the recordings and scores.json beside this file, which
voice-ears-python-356.test.ts compares ears.py with. Run by hand:

  /usr/bin/python3 -I make-reference.py record LIB VOICE.onnx NAME "TEXT"
  /usr/bin/python3 -I make-reference.py scores LIB

LIB is the lib folder of a Piper install (RUNBOOK step 3). `record` speaks TEXT
with Piper, brings it to 48 kHz, puts quiet noise under it and writes NAME.wav.
Piper varies, so the same text gives another recording each time. The two here
are "Hey Jarvis, what time is it?" and "Hey Travis, what time is it?", spoken by
en_US-ljspeech-high of rhasspy/piper-voices, which is trained on LJ Speech (public
domain). The second was picked from 15 takes, for a score that is well above zero
and below the threshold.

`scores` does not use ears.py: it filters each whole recording in one call and
gives it to pymicro-wakeword by itself, as its own README does.
"""

import hashlib
import importlib.metadata
import json
import os
import sys
import textwrap
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
NAMES = ("hey-jarvis", "hey-travis")
PACKAGES = ("pymicro-wakeword", "pymicro-features", "numpy")
NOISE_RMS = 33  # of 32768: -60 dBFS


def record(voice_path, name, text):
    import numpy as np
    from piper import PiperVoice

    voice = PiperVoice.load(voice_path)
    chunks = list(voice.synthesize(text))
    speech = np.frombuffer(b"".join(c.audio_int16_bytes for c in chunks), "<i2").astype(float)
    # Each sample at 48 kHz from the 64 around it, through a windowed sinc.
    at = np.arange(int(len(speech) * 48000 / chunks[0].sample_rate)) * chunks[0].sample_rate / 48000
    near = np.floor(at).astype(int)[:, None] + np.arange(-31, 33)
    weight = np.sinc(at[:, None] - near) * (0.5 + 0.5 * np.cos(np.pi * (at[:, None] - near) / 33))
    sound = (np.pad(speech, 64)[near + 64] * weight).sum(axis=1)
    sound += np.random.default_rng(356).normal(0, NOISE_RMS, len(sound))
    with wave.open(os.path.join(HERE, name + ".wav"), "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(48000)
        out.writeframes(np.clip(np.rint(sound), -32768, 32767).astype("<i2").tobytes())


def scores(lib):
    import numpy as np
    from pymicro_wakeword import MicroWakeWord, MicroWakeWordFeatures

    k = np.arange(-48, 49)
    fir = np.sinc(k / 3 * 0.92) * np.hamming(97)
    fir /= fir.sum()
    recordings = {}
    for name in NAMES:
        path = os.path.join(HERE, name + ".wav")
        with wave.open(path) as fh:
            sound = np.frombuffer(fh.readframes(fh.getnframes()), "<i2")
        # The first sample kept is the third, as ears.py keeps it.
        kept = np.convolve(sound, fir)[2 : len(sound) : 3]
        sound_16k = np.clip(np.rint(kept), -32768, 32767).astype("<i2").tobytes()
        model = MicroWakeWord.from_config(
            os.path.join(lib, "pymicro_wakeword", "models", "hey_jarvis.json")
        )
        frames = MicroWakeWordFeatures().process_streaming(sound_16k)
        with open(path, "rb") as fh:
            sha256 = hashlib.sha256(fh.read()).hexdigest()
        recordings[name] = {
            "sha256": sha256,
            "scores": [model.process_streaming_prob(features) for features in frames],
        }
    versions = {name: importlib.metadata.version(name) for name in PACKAGES}
    text = json.dumps({"packages": versions, "recordings": recordings}, indent=2)
    # The scores as lines of up to 100 characters, the way biome formats them.
    for name in NAMES:
        numbers = [repr(score) for score in recordings[name]["scores"]]
        long = "[\n" + ",\n".join(" " * 8 + n for n in numbers) + "\n      ]"
        lines = textwrap.wrap(", ".join(numbers), 92)
        text = text.replace(long, "[\n" + "\n".join(" " * 8 + line for line in lines) + "\n      ]")
    with open(os.path.join(HERE, "scores.json"), "w", encoding="utf-8") as out:
        out.write(text + "\n")


if __name__ == "__main__":
    sys.path.insert(0, sys.argv[2])
    if sys.argv[1] == "record":
        record(*sys.argv[3:])
    else:
        scores(sys.argv[2])
