- **The reachy-voice sidecar plays speech from memory: no speech file and no `afplay` (#356).**
  The Piper entry takes exactly `--model <absolute path>`, reads the text on
  stdin and writes Piper's 16-bit mono PCM to stdout from the work directory;
  any other argument, `--output_file` included, exits 2 before Piper loads. The
  sidecar reads that PCM into memory, bounded by the longest say it accepts,
  and plays it at the voice config's `audio.sample_rate` through sounddevice
  0.5.6. A say whose synthesis fails or is empty, misaligned or too long plays
  nothing and logs its own code. The sidecar refuses to start when the voice
  config has no usable sample rate, when sounddevice, its cffi binding or the
  PortAudio library it loaded resolves, by real path, outside the Piper
  install's `lib`, or when no output stream opens at that rate. sounddevice, cffi and pycparser join the hash-pinned Piper wheels, and
  `portaudio.sha256` pins the PortAudio library the wheel bundles: RUNBOOK
  step 3 stops the install on a mismatch and the release check refuses one.
  `--player` and the profile's `PLAYER` parameter are gone, the profile denies
  exec of `/usr/bin/afplay`, and `launch.py --check` refuses a plist or loaded
  job that still passes either (`LAUNCH_PLAYER_ARGUMENT`). The launcher's argv
  chain changes, so its cdhash and sha256 change: install it, record its
  sha256, render the plist again, and reset and re-consent (RUNBOOK steps 5
  and 7).
