# SPDX-FileCopyrightText: tpsdev-ai
# SPDX-License-Identifier: GPL-3.0-or-later
"""The Piper entry script installed as $PIPER_DIR/piper (reachy-voice).

The sidecar runs it under its own pinned interpreter, with the text to speak
on stdin and its work directory as HOME, as

    python3 -I <this file> --model MODEL

It accepts exactly that argv shape, with MODEL an absolute path, and an
absolute HOME; anything else exits 2 with a fixed line on stderr before piper
is imported. It puts the piper-tts install in <this file's real directory>/lib
first on sys.path, changes to HOME (piper-tts 1.8.0 reads Path.cwd() when
piper.voice is imported), loads the voice with PiperVoice.load(MODEL) (its
config is MODEL.json), and writes each AudioChunk that
PiperVoice.synthesize(text) yields as its audio_int16_bytes: raw 16-bit mono
PCM at the voice's sample rate, on stdout. A chunk that is not 16-bit mono
exits 3. The entry itself writes the speech to no file, only to stdout.

This file is GPL-3.0-or-later because it imports piper-tts. bob's npm package
does not include sidecar/, so it does not ship in the package.
"""

import os
import sys

USAGE = "usage: piper --model MODEL (MODEL an absolute path)\n"


def main(argv):
    if len(argv) != 2 or argv[0] != "--model" or not os.path.isabs(argv[1]):
        sys.stderr.write(USAGE)
        return 2
    home = os.environ.get("HOME", "")
    if not os.path.isabs(home):
        sys.stderr.write("piper: HOME must be an absolute path\n")
        return 2
    model = argv[1]
    # PCM goes to a private copy of stdout; anything a library prints goes to
    # stderr instead, so it cannot reach the speaker as samples.
    pcm = os.fdopen(os.dup(1), "wb")
    os.dup2(2, 1)
    directory = os.path.dirname(os.path.realpath(__file__))
    sys.path.insert(0, os.path.join(directory, "lib"))
    os.chdir(home)
    from piper import PiperVoice

    text = sys.stdin.buffer.read().decode("utf-8")
    voice = PiperVoice.load(model)
    for chunk in voice.synthesize(text):
        if chunk.sample_width != 2 or chunk.sample_channels != 1:
            sys.stderr.write("piper: a chunk is not 16-bit mono\n")
            return 3
        pcm.write(chunk.audio_int16_bytes)
    pcm.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
