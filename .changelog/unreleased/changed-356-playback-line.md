- **bob confirms a `say`'s playback only on a capture-on link, and none does yet; a voice turn gets the words after the wake name (#356).**
  A capture-on link sends one `say` at a time and keeps its echo guard until the
  sidecar's `started` and terminal phases confirm the line. `voice.capture`
  still accepts only `false`, so no shipped link sends those lines; the bundled
  sidecar is version `0.2.0`.
