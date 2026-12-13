- **The suite temp-dir leak check sets its child's `maxBuffer` to 256 MiB.**
  A buffer overflow in the child process fails the check.
