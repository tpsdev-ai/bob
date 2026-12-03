- **The Dependency Audit passes again: minimatch resolves 11.0.9 and ws 8.23.0, and one Windows-only cross-spawn advisory has a dated exception.**
  `bun audit` reported GHSA-cf2h-pxjq-68xw, GHSA-c859-jr93-m5j4 and
  GHSA-hqmv-qgp3-jx75 against minimatch 11.0.3, and GHSA-37g9-w4hg-h9qr against
  ws 8.21.0; `overrides` now sets minimatch to 11.0.9 and ws to ^8.23.0. CI's
  audit step runs `scripts/check-audit.mjs`, which passes the entries of
  `.github/audit-exceptions.json` to `bun audit` as `--ignore` through each
  entry's `expires` date, and fails on an expired entry, an unused entry, an
  advisory no entry lists for its package, or a non-zero `bun audit` exit. The
  one entry is GHSA-ghv9-86vm-4v8m (cross-spawn, batch-file spawning on
  Windows), expiring 2026-12-06: no fixed cross-spawn passes the 7-day
  release-age bake before 2026-12-05.
