// The member list of a packed tarball.
//
// A full bundle's listing is larger than a megabyte. execFileSync throws
// ENOBUFS above 1 MiB, and a wrapper that catches that and returns err.stdout
// hands back a part of the list instead of the list. The buffer here is the
// size scripts/check-audit.mjs uses, and a tar that did not exit 0 throws
// instead of returning a part of the listing.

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
