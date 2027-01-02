import * as fs from "node:fs";

/** The text of `path`, which must be a regular file; otherwise `otherwise` is thrown.
 *
 *  O_NONBLOCK: opening a named pipe waits for a writer that never comes, so a
 *  pipe in the file's place would stop the command. With O_NONBLOCK the open
 *  returns at once and the look at the open file refuses it.
 *
 *  The file is opened once and read through the same descriptor: what is read is
 *  what was looked at, also when the path leads elsewhere by then. An error of `open` (ENOENT too) is
 *  thrown as it comes. */
export function readRegularFile(path: string, otherwise: string): string {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(otherwise);
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}
