- **The voice sidecar can turn speech into `transcript` lines; as the runbook installs it, it has no microphone and does not listen (#356).**
  With a microphone and `capture: true` in bob's `configure`, one loop serves bob's
  commands, the ears, the connection to the speech-to-text program (one utterance at
  a time) and the timers, while a thread of its own speaks. When the loop handles an accepted
  `say`, a valid `configure`, a change of the mute or the end of bob's connection, it
  closes its input and the connection to the program and drops what it heard.
  Right before a transcript's first byte it looks whether a command waits to be read
  or a change of the mute has not been handled; if so, the transcript waits. A
  command that arrives after that look can cross it. After a playback the input opens
  again, at the earliest 500 ms later, when no other line waits, the sidecar is not
  muted and its ears report no error. Asked for capture as installed, it reports
  `VOICE_DEVICE_UNAVAILABLE` and goes on speaking.
