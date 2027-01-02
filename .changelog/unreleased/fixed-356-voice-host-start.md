- **`voice-host.sh start` now loads the two jobs of the listening voice sidecar on macOS 26 and 27 (#356).**
  launchd there does not load their files by their path below `/usr/local/libexec`, so
  `start` stopped with `Bootstrap failed: 5: Input/output error`. It now names the same
  files by their path below `/System/Volumes/Data`. The RUNBOOK says what let the
  sidecar's hidden account log in at the screen of a Mac with macOS 27.2.
