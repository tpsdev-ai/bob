// The member list of a packed tarball.
//
// A full bundle's listing is larger than a megabyte, and execFileSync returns
// only the first 1 MiB of a child's output by default — a caller that used it
// directly would check half the package and see nothing wrong. The buffer here
// is the size scripts/check-audit.mjs uses, and a tar that did not exit 0
// throws instead of returning a partial listing.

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
