// scripts/pack-stamp.mjs

const REMEDY = "rebuild (`bun run build`) before packing";

/**
 * If `dist` still contains the previous build, the stamp and `bob --version`
 * can agree on the previous version after a manifest bump.
 * Returns null for equal nonempty version strings in the packed stamp and
 * packed package.json, otherwise a diagnostic with the remedy.
 */
export function stampVersionProblem(stamp, manifest) {
  const validStamp = typeof stamp?.version === "string" && stamp.version.length > 0;
  if (validStamp && stamp.version === manifest?.version) return null;
  if (typeof manifest?.version !== "string") {
    const value = manifest?.version;
    const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    return `the packed package.json has a non-string version (${type}); ${REMEDY}`;
  }
  if (!validStamp) {
    return `the packed build stamp has a missing or invalid version; the packed package.json says "${manifest.version}"; ${REMEDY}`;
  }
  return (
    `the packed build stamp says ${stamp.version}, but the packed package.json ` +
    `says ${manifest.version}; ${REMEDY}`
  );
}
