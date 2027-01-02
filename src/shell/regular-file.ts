import * as fs from "node:fs";

/** Reads a regular file as UTF-8. O_NONBLOCK lets a named pipe open for reading
 *  without waiting for a writer. When fstat finds that the open file is no regular
 *  file, it throws new Error(otherwise).
 *
 *  It opens once and reads through the descriptor that fstat checked. An error of
 *  the open, ENOENT too, is thrown as it comes. */
export function readRegularFile(path: string, otherwise: string): string {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(otherwise);
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}
