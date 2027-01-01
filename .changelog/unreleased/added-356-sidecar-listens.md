- **The voice sidecar can turn speech into `transcript` lines, but none listens yet: bob asks for no capture (#356).**
  With a microphone and `capture` in its client's `configure`, one loop serves the
  commands, the ears, a connection to the speech-to-text program for each
  utterance, and the timers, while a thread of its own speaks. Before a line is
  synthesized, and on a mute, a new `configure` or a disconnect, it closes its
  input and that connection, and overwrites its own buffers of sound and text;
  500 ms after a playback the input opens again.
