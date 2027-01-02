- **A speech-to-text program for the voice sidecar, built from source; no sidecar that the runbook installs uses it yet (#356).**
  `sidecar/reachy-voice/stt.c` reads one utterance of up to 17 s on stdin,
  turns it into text with whisper.cpp on the CPU, writes the text to stdout and
  ends; its own deadline is 5 s. `build-stt.sh` builds it from a fixed
  whisper.cpp commit and prints its sha256, and `reachy-stt.sb` is its
  deny-default profile. No job of an installation starts it, and no step installs it.
