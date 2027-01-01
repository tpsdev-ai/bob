- **bob hears nothing until the sidecar reports the end of a line; a voice turn gets the words after the wake name (#356).**
  The first needs a listening sidecar, and `voice.capture` still accepts only
  `false`. bob then also sends one line at a time, and closes the connection
  when the sidecar does not report a line's start or end in time.
