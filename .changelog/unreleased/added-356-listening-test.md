- **A guided listening test for the speakerphone (#356).** `node
  scripts/reachy-listening-test.mjs` asks the sidecar for capture and leads one
  person through eight steps: the ears listen; the name is heard with the
  question, also after a pause; a minute of talk without the name gives no
  transcript that holds it; a short and a long playback give none at all; the
  mute button and the cable are reported. The question steps count the words after the
  name; the command does not know whether they were the question, or how long
  the pause was: the person does that. The listening step always runs, also with `--only`. The
  transcripts are shown only on a terminal, and the command makes no file with
  them. Enter alone skips a step, and the exit status is 0 only when every step
  that was asked for is ok. The sidecar as it is shipped today fails `listening`;
  bob still accepts only `voice.capture: false`. The command is in
  `sidecar/reachy-voice/RUNBOOK.md`, section 9.
