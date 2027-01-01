- **The voice sidecar can turn speech into `transcript` lines, but none listens yet: it is started without a microphone (#356).**
  With a microphone and `capture` in bob's `configure`, one loop serves bob's
  commands, the ears, a connection to the speech-to-text program for each
  utterance, and the timers, while a thread of its own speaks. Before a line is
  synthesized, and on a mute, a new `configure` or a disconnect, it closes its
  input and that connection, and overwrites its own buffers of sound and text;
  500 ms after a playback the input opens again. Asked for capture today, it
  reports `VOICE_DEVICE_UNAVAILABLE` and goes on speaking.
