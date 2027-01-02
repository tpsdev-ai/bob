- **The voice sidecar can open its microphone, the one device that a root-owned record names; bob asks for no capture yet (#356).**
  The device is USB or built in. `microphone.py --list` prints the devices with an
  input, RUNBOOK step 5 writes the record, and `launch.py --check` checks it. The
  launch job's command now names the record, so the sidecar that the runbook installs
  can listen; it opens the input only for a client that asks for capture. Without the
  record or its device that client gets `VOICE_DEVICE_UNAVAILABLE`, and until the first
  sample that is not 0 `VOICE_MIC_PERMISSION_REQUIRED` or `VOICE_CAPTURE_INCONCLUSIVE`.
  With capture on, the device's own mute counts; when that changes or the device goes,
  the sidecar closes the input and drops what it heard. The profile allows no
  microphone to a process started without its `MICROPHONE` parameter. The launcher's
  source changed: a host updating to it builds it again, renders the plists again and
  repeats step 7's reset and consent.
