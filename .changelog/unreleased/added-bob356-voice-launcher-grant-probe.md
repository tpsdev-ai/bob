- **The voice launcher has a grant probe, `voice-launcher --grant-probe`, that makes one microphone request and reports what it got (#356).**
  Run by the operator at a terminal in the sidecar account's console session
  (RUNBOOK step 7), it opens the default input for 1 s and prints whether a
  frame with a nonzero sample arrived and the signing identifier and cdhash it
  ran as. Before any audio call it refuses root, another account, an
  `XPC_SERVICE_NAME` other than `0` or a parent of pid 1, stdin or stdout that is not a terminal, and a console the sidecar
  account does not own. The sidecar's Seatbelt profile now denies exec of the
  launcher. This build changes the launcher's cdhash and sha256: install it,
  record its sha256, and reset and re-consent (RUNBOOK steps 5 and 7).
