- **The voice sidecar link moves to `reachy-voice/2`, which judges the mouth and the ears apart (#356).**
  bob now refuses a `reachy-voice/1` sidecar, and the bundled sidecar reports
  version `0.2.0`: set `reachy.sidecarVersion` to `0.2.0` when you upgrade it.
  `configure` carries `capture`, and the health line adds `capture` and an
  `ears` object. A mismatch in the version, profile, wake name, generation or
  `ok`, or a health line key outside the protocol, still refuses the link. A
  failure in the ears fields refuses neither the link nor speech: bob drops the
  sidecar's transcripts while it lasts and attempts one `reachy.ears.refused`
  audit per field per connection.

  The agent-level `voice.capture` setting accepts only `false` in this release;
  any other value refuses to load with `VOICE_CAPTURE_UNSUPPORTED`. An unknown
  `voice:` key, or a `voice.capture` other than `false`, refuses load for every
  agent. The new
  `reachy.wakeModelSha256` and `reachy.sttModelSha256` pins are compared with
  the sidecar's reported model hashes only when capture is on.
