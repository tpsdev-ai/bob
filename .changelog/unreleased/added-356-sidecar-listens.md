- **The voice sidecar can turn speech into `transcript` lines, but none listens yet: it is started without a microphone (#356).**
  With a microphone and `capture: true` in bob's `configure`, one loop serves bob's
  commands, the ears, the connection to the speech-to-text program (one utterance at
  a time) and the timers, while a thread of its own speaks. Before a line is
  synthesized, and when the mute changes, bob configures again or disconnects, it
  closes its input and that connection and drops what it heard: no transcript of it
  begins to go out. 500 ms after a playback, at the earliest, the input opens again.
  Asked for capture today, it reports `VOICE_DEVICE_UNAVAILABLE` and goes on speaking.
