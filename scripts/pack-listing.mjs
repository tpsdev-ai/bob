// A bundled tarball's listing can exceed Node's default 1 MiB buffer. Refuse a
// failed listing.

import { execFileSync } from "node:child_process";

const MAX_BUFFER = 64 * 1024 * 1024;

export function tarballListing(tarball) {
  try {
    const stdout = execFileSync("tar", ["-tzf", tarball], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: MAX_BUFFER,
    });
    return stdout.split("\n");
  } catch (err) {
    throw new Error(`could not list ${tarball}: ${err.stderr?.trim() || err.message}`);
  }
}
