- **The voice sidecar's ears, without a microphone; no sidecar that the runbook installs uses them yet (#356).**
  `sidecar/reachy-voice/ears.py` turns 48-kHz sound into one utterance, from up to
  2 s before the wake word "Hey Jarvis" to the silence that ends it: 600 ms, or
  3.0 s while less than 420 ms of speech followed the wake word, to leave time for
  a pause after the name. One that has not ended 15 s after the wake word is
  dropped. RUNBOOK step 3 installs the pinned packages and models it needs, on a
  Mac with Apple's chip and macOS 15 or later.
