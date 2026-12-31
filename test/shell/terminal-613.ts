// bob#613: a terminal with a program in it, for the tests that type into the built `bob`.

/** How long a test waits on a process that it started. */
export const WAIT_MS = 20_000;

export async function until(
  reached: () => boolean,
  what: () => string,
  waitMs = WAIT_MS,
): Promise<void> {
  const limit = Date.now() + waitMs;
  while (!reached()) {
    if (Date.now() > limit) throw new Error(`not reached: ${what()}`);
    await Bun.sleep(20);
  }
}

/** A terminal with a program in it. `cleanups` ends the program at the end of the test. */
export function terminal(
  cleanups: Array<() => unknown>,
  command: string[],
  env: Record<string, string>,
  cwd: string,
  waitMs = WAIT_MS,
) {
  let screen = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn(command, {
    ...{ env, cwd },
    terminal: {
      ...{ cols: 60, rows: 20 },
      data: (_, bytes) => {
        screen += decoder.decode(bytes, { stream: true });
      },
    },
  });
  cleanups.push(async () => {
    child.kill("SIGKILL");
    await child.exited;
    child.terminal?.close();
  });
  return {
    child,
    screen: () => screen,
    type: (text: string) => child.terminal?.write(text),
    /** Waits until the terminal has got `text`. */
    shows: (text: string) =>
      until(
        () => screen.includes(text),
        () => `${JSON.stringify(text)} in ${JSON.stringify(screen)}`,
        waitMs,
      ),
    ends: async () => {
      await until(
        () => child.exitCode !== null || child.signalCode !== null,
        () => `the end, after ${JSON.stringify(screen)}`,
        waitMs,
      );
      return child.signalCode ?? child.exitCode;
    },
  };
}
