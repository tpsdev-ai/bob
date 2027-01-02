- **The voice sidecar's install has a second launchd job for the speech-to-text program, and `launch.py --check` covers both; no microphone capture yet (#356).**
  The job `dev.tps.reachy-stt` starts the program, under its own profile, for
  each connection to a UNIX socket of mode 0600. The sidecar's fixed command and
  the launcher name that socket and the model, and its profile allows a connect
  to the one and a read of the other. The program now ends each answer with a NUL
  byte, and the sidecar takes no answer without it. RUNBOOK step 3 builds the program and
  fetches the model, and step 5 installs the job. The launcher's source changed:
  a host updating to it builds it again and repeats step 7's reset and consent.
