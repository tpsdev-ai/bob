- **semver override 7.8.6 in bob's lockfile.** A root `overrides.semver` pin moves the
  semver copy that pi-coding-agent 1.7.0 pins at 7.8.5 to 7.8.6 in bob's own install, which
  clears the moderate range-parsing advisory GHSA-rfgr-cjwv-66j6 there. A root override does
  not reach an npm install of the published package, which still resolves pi-coding-agent's
  7.8.5 until pi moves.
