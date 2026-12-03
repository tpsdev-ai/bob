- **The voice sidecar runs in its account's GUI session, led by a signed `voice-launcher`, instead of as a LaunchDaemon (#356).**
  Rebuild the launch job by RUNBOOK step 5: build the launcher with
  `build-voice-launcher.sh` (ad hoc, hardened runtime; it prints the cdhash and
  sha256), install it at `/usr/local/libexec/bob/voice-launcher` with its sha256
  recorded, render the plist into the install tree, and, after each GUI login of
  the sidecar account, run `launchctl bootstrap gui/<uid>`. Nothing runs before
  that bootstrap. Remove V1's `/Library/LaunchDaemons` plist; the check refuses
  while one exists.

  The launcher spawns only the sandbox-exec chain `launch.py` derives, refuses
  any other argv and any run as root with a fixed code, and holds the future
  microphone grant. `launch.py --check`, run as root, refuses a plist that is
  not led by the launcher, carries `UserName` or `GroupName`, or names a
  launcher that is off its pinned path or differs from the recorded sha256, and
  refuses the label loaded in no domain, two domains or a domain other than the
  sidecar account's GUI domain. Capture stays off: no microphone input opens.
