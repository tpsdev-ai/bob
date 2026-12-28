import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

// Close the pi session folder to other accounts of the machine.
export function sessionFolder(piAgentDir: string, log: (line: string) => void): string {
  const folder = join(piAgentDir, "sessions");
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const fd = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const mode = fstatSync(fd).mode & 0o777;
      if (mode & 0o077) {
        fchmodSync(fd, mode & 0o700);
      }
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    log(
      `[bob] could not close ${folder} to other accounts: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return folder;
}
