// scripts/pack-stamp.mjs
//
// verify-pack compares the build stamp inside a packed tarball with the
// package.json in the same tarball. The stamp is written by `bun run build`;
// a tarball packed after a version bump but before a rebuild carries the old
// version in both the stamp and `bob --version`, so the two must agree.

const REMEDY = "rebuild (`bun run build`) before packing";

/**
 * Null when the packed stamp's version equals the packed package.json version.
 * Otherwise a message naming both versions and the remedy.
 */
export function stampVersionProblem(stamp, manifest) {
  if (typeof stamp?.version !== "string" || stamp.version.length === 0) {
    return `the packed build stamp has no version; ${REMEDY}`;
  }
  if (stamp.version !== manifest?.version) {
    return (
      `the packed build stamp says ${stamp.version}, but the packed package.json ` +
      `says ${manifest?.version}; ${REMEDY}`
    );
  }
  return null;
}
