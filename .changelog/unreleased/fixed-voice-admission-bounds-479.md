- **Voice transcript admission is bounded, and the echo guard runs on a monotonic clock.**
  bob admits at most one addressed voice transcript per minute, with at most
  one voice turn running and one waiting; a transcript over those bounds is
  dropped with a fixed code in the log, a voice turn left waiting more than 5
  seconds does not start, and a sidecar reconnect does not reset the bounds.

  The echo guard times its window on bob's own monotonic clock, so neither a
  system clock change nor a sidecar timestamp moves it.

  A refused voice turn, a failed action send (`say`, `ask`, `look`,
  `acknowledge`, `frame`), a failed write through the capability's audit
  helper and a failed line handler no longer write the error's message into
  the log or the refusal record; they record a fixed code or fixed text
  instead. The configure-send and link logs, the body profile's memory-failure
  paths (including a failed `written` audit) and `reachy_state`'s tool text
  still carry error text.

  bob forgets the last transcript once a voice admission settles.
