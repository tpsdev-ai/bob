- **The voice sidecar can turn speech into `transcript` lines for a client that asks for capture; bob asks for none yet (#356).**
  With a microphone and `capture: true` in the client's `configure`, one loop serves
  the commands, the ears, the connection to the speech-to-text program (one utterance
  at a time) and the timers, while a thread of its own speaks. Before a line is
  synthesized, and when the mute changes, the client configures again or disconnects,
  it closes its input and that connection and drops what it heard: no transcript of it
  begins to go out. After a playback the input opens again 500 ms later at the earliest.
