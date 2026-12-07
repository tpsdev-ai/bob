- **The reachy stub's socket appears only once it listens, so a check cannot connect too early (#520).**
  The fixture binds under a temporary name in the same directory and renames it
  into place after `listen`, so the socket path exists once the stub accepts
  connections. The temporary name is as long as the requested one, so it fits
  wherever the requested path fits. A test-only `REACHY_STUB_BIND_LISTEN_DELAY_MS` pause between
  `bind` and `listen` makes the new check fail with `ECONNREFUSED` when the
  fixture binds directly to the requested path with the pause retained and the
  rename removed. (`test/fixtures/reachy-stub/sidecar.py`,
  `test/capabilities/reachy/sidecar-stub.test.ts`)
