- **On macOS 27, `voice-host.sh start` now loads the two jobs of the listening voice sidecar (#356).**
  macOS 27 loads no job file whose path begins with `/usr/local/lib`, so `start` stopped
  with `Bootstrap failed: 5: Input/output error`. It now names the same file by its path
  below `/System/Volumes/Data`. The RUNBOOK has the commands that let the sidecar's hidden
  account log in at the screen, and that keep it out of Remote Login.
