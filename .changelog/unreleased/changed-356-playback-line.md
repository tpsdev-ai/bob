- **The sidecar reports playback, and a voice turn gets only the words after the wake name (#356).**
  For each `say` the sidecar sends `started`, then one `ended` or `failed`; bob
  keeps its echo guard until that terminal plus a short tail and closes the
  link with `PLAYBACK_UNCONFIRMED` when no terminal arrives. The bundled
  sidecar is version `0.3.0`; `voice.capture` still accepts only `false`.
