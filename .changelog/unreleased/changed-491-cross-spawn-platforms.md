- **This repository's Bun lockfile now resolves cross-spawn 7.1.1 (through a root override).**
  npm does not apply a published package's overrides, so this does not change
  what an npm install of bob resolves. The Windows-only advisories
  GHSA-ghv9-86vm-4v8m and GHSA-m6qr-m48x-3xhh are fixed in the locked version,
  so their dated audit exceptions are gone. The new `os` field in package.json
  declares macOS and Linux as bob's supported platforms.
