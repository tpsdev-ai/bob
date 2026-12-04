- **The voice sidecar's launch job is configured for its account's GUI domain, led by a signed `voice-launcher`, instead of a LaunchDaemon (#356).**
  It is configured to start (`RunAtLoad` and `KeepAlive` true) when
  bootstrapped into that account's GUI session. This installation has no
  automatic bootstrap: the documented procedure has an operator bootstrap it.
  launchd starting it is a host step this change does not prove, and there is
  no system-domain fallback. Rebuild the launch job by RUNBOOK step 5: build the
  launcher with `build-voice-launcher.sh` (ad hoc, hardened runtime; it reads
  the signed binary back and prints the cdhash and sha256), install it at
  `/usr/local/libexec/bob/voice-launcher`, root-owned with mode 0755, with
  its sha256 recorded, render the
  plist into the install tree, and, after each GUI login of the sidecar
  account, run `launchctl bootstrap gui/<uid>`. Remove V1's
  `/Library/LaunchDaemons` plist; the check refuses while one exists.

  The launcher spawns only the shape of the sandbox-exec chain `launch.py`
  derives: every token is fixed except the Python version and the model
  sha256, which it checks for form only and does not derive. It refuses any
  other argv and any run as root with a fixed code, and is the intended holder
  of the future microphone grant (attribution to it is unverified until the
  grant probe measures it). `launch.py --check`, run as root, refuses a plist
  that is not led by the launcher, carries `UserName` or `GroupName`, or names
  a launcher that is off its pinned path, not root-owned with mode exactly
  0755, or different from the recorded sha256.
  It reads `system` and both the `gui/<uid>` and the `user/<uid>` domain of
  every account in the local directory, service accounts included, and
  refuses the label loaded in none of them, in two, or in one other than the
  sidecar account's GUI domain. It also refuses a loaded job whose program or
  arguments differ from the derivation (a plist replaced after the bootstrap):
  boot it out and bootstrap again. Capture stays off: no microphone input opens.
