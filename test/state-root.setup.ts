import { afterAll, afterEach, beforeEach, expect } from "bun:test";
import { channel } from "node:diagnostics_channel";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { observe } from "../src/shell/trail/observe.js";
import type { TrailRecorder } from "../src/shell/trail/record.js";
import { trackedTempRoots } from "./tracked-temp-roots.js";

function snapshot(path: string): unknown {
  try {
    const st = lstatSync(path, { bigint: true });
    return [
      String(st.dev),
      String(st.ino),
      String(st.mode),
      String(st.size),
      String(st.mtimeNs),
      String(st.ctimeNs),
      st.isDirectory()
        ? readdirSync(path)
            .sort()
            .map((name) => [name, snapshot(join(path, name))])
        : null,
    ];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

const homeRoots = [
  join(homedir(), ".local", "state", "bob"),
  join(homedir(), "Library", "Application Support", "bob"),
  join(homedir(), ".bob", "trail"),
];
const homeBefore = homeRoots.map(snapshot);
const createRoot = trackedTempRoots();
let isolated: string;
let saved: string | undefined;
let savedParent: string | undefined;

/** Takes what comes when no test has a trail open. */
const nowhere = { record: () => undefined, ms: () => 0 } as unknown as TrailRecorder;

beforeEach(() => {
  saved = process.env.BOB_STATE_DIR;
  savedParent = process.env.BOB_TRAIL_PARENT;
  isolated = createRoot("bob-test-state-");
  process.env.BOB_STATE_DIR = isolated;
});

afterEach(() => {
  // All test files share one process: a line of a later test would make the folder of the last
  // trail again after its test has removed it.
  if (channel("bob:trail").hasSubscribers) observe(nowhere);
  rmSync(isolated, { recursive: true, force: true });
  if (saved === undefined) delete process.env.BOB_STATE_DIR;
  else process.env.BOB_STATE_DIR = saved;
  if (savedParent === undefined) delete process.env.BOB_TRAIL_PARENT;
  else process.env.BOB_TRAIL_PARENT = savedParent;
});

afterAll(() => {
  expect(homeRoots.map(snapshot), "tests must leave the real home state roots unchanged").toEqual(
    homeBefore,
  );
});
