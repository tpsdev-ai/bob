- **A guided listening test for the speakerphone (#356).** `node
  scripts/reachy-listening-test.mjs` drives the sidecar's socket as a
  `capture: true` client and leads one person through eight steps: the ears
  listen, the name is heard with the question and after a pause, a minute
  without the name stays quiet, a playback and a long line do not come back as
  transcripts, and the mute button and the cable report as the sidecar says.
  Transcripts are printed to that terminal and nowhere else; the command keeps
  none and writes no file. Enter alone skips a step, and the exit status is 0
  only when every step it ran is fine. bob goes on accepting only
  `voice.capture: false`. `sidecar/reachy-voice/RUNBOOK.md` section 9 has the
  command, and bob's reachy capability must be stopped first: the sidecar
  serves one connection at a time.
