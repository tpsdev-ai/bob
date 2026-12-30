- **The package check enforces a seven-day release age for registry dependencies.**
  Before installation it checks publication times for the first npm lock.
  After installation, each dependency version in the final lock or found by
  the filesystem walk must have passed that check. Inherited npm config that
  could relax the cutoff is refused by name. The release pipeline's npm
  self-update pins the exact version 11.21.1 instead of resolving a range at
  run time.
