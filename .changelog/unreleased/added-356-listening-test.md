- **A guided listening test for the speakerphone (#356).** `node
  scripts/reachy-listening-test.mjs` opens the sidecar's socket with capture on
  and leads one person through eight steps: the ears listen; the name is heard
  with the question, also after a pause; a minute of talk without the name gives
  no transcript that holds it; a short and a long playback give none at all; the
  mute button and the cable are reported. Transcripts are printed to that
  terminal and nowhere else; the command writes no file. Enter alone skips a
  step, and the exit status is 0 only when every step that was asked for is ok.
  bob still accepts only `voice.capture: false`. The command is in
  `sidecar/reachy-voice/RUNBOOK.md`, section 9.
