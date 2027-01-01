- **Under the voice profile bob hears nothing until the sidecar reports the end of a line (#356).** This
  needs a listening sidecar, and `voice.capture` still accepts only `false`. bob
  then also sends one line at a time, and closes the connection when the sidecar
  does not report a line's start or end in time.
