- **cross-spawn is now 7.1.1 and bob declares macOS and Linux as its platforms**
  The Windows-only advisories GHSA-ghv9-86vm-4v8m and GHSA-m6qr-m48x-3xhh are
  fixed in the locked version, so their dated audit exceptions are gone. The
  new `os` field in package.json declares macOS and Linux as bob's supported
  platforms.
