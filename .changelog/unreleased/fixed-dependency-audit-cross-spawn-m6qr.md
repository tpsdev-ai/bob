- **The Dependency Audit passes again: a second Windows-only cross-spawn advisory has a dated exception.**
  `bun audit` began reporting GHSA-m6qr-m48x-3xhh (cross-spawn, argument
  injection on Windows) on 2026-12-04 against the cross-spawn 7.0.6 that main
  locks, failing main's audit. It is fixed in the same cross-spawn 7.1.0 as
  GHSA-ghv9-86vm-4v8m, which passes the 7-day release-age bake on 2026-12-05,
  so the new entry in `.github/audit-exceptions.json` expires with the existing
  one on 2026-12-06.
