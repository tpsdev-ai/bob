- **The voice sidecar can open its microphone, the one device that a root-owned record names; bob asks for no capture yet (#356).**
  The device is USB or built in. `microphone.py --list` prints the devices with
  an input, RUNBOOK step 5 writes the record, and `launch.py --check` checks it.
  Without the record or its device the sidecar reports `VOICE_DEVICE_UNAVAILABLE`
  and goes on speaking; when the device comes back it listens again. It opens the
  input only for a client that asks for capture, and reports
  `VOICE_MIC_PERMISSION_REQUIRED` or `VOICE_CAPTURE_INCONCLUSIVE` until the first
  sample that is not 0. With capture on, the device's own mute counts. The profile
  allows no microphone to a process started without its `MICROPHONE` parameter. The launcher's
  source changed: a host updating to it builds it again and repeats step 7's reset
  and consent.
