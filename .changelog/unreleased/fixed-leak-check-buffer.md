- **The suite temp-dir leak check gives its child a buffer that holds the whole-suite output.**
  The run-summary check parses that output from the child's stderr, so the buffer is 256 MiB.
