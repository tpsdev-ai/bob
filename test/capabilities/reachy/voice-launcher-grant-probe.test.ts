// bob#356 V2b slice 1a: the voice-launcher's grant probe (`--grant-probe`).
//
// No case here opens the microphone. Each harness is compiled from the
// launcher's source with PROBE_CAPTURE defined to a stub, so the source's
// capture function is not compiled into it (the import-table case checks
// that), and with SIDECAR_USER and CONSOLE_PATH defined so that the one check
// under test is the one that fails. The stub writes "stub: capture reached" to
// stderr: a refusal case passes only when it never ran. Every pseudo-terminal
// run gets SIGALRM blocked and ignored from its parent. Running the release binary
// with --grant-probe is a host proof (voice-launcher-host.test.ts).

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const DARWIN = process.platform === "darwin";
const DIR = realpathSync(join(import.meta.dirname, "../../../sidecar/reachy-voice"));
const SOURCE = join(DIR, "voice-launcher.c");
const BUILD = join(DIR, "build-voice-launcher.sh");
const LAUNCH = join(DIR, "launch.py");
const PROFILE = join(DIR, "reachy-voice.sb");
const LAUNCHER = "/usr/local/libexec/bob/voice-launcher";
const STUB = "stub: capture reached\n";
const refused = (code: string) => `voice-launcher: VOICE_LAUNCHER_PROBE_${code}\n`;
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rv-grant-probe-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// ─── Source pins (every platform) ───────────────────────────────────────────

/** The profile's top-level forms, comments removed. */
function forms(profile: string): string[] {
  const text = profile.replace(/;[^\n]*/g, "");
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") {
      if (depth === 0) start = i;
      depth++;
    } else if (text[i] === ")") {
      depth--;
      if (depth === 0) out.push(text.slice(start, i + 1));
    }
  }
  expect(depth).toBe(0);
  return out;
}
/** An allow rule's operations: the symbols before its first filter. */
function operations(form: string): string[] {
  const head = form.slice(1).split("(")[0];
  return head.trim().split(/\s+/).slice(1);
}

describe("bob#356 V2b 1a — the grant probe's production values and the sidecar's profile", () => {
  it("the probe's account is launch.py's SIDECAR_USER and its console /dev/console; the build defines neither", () => {
    const c = readFileSync(SOURCE, "utf8");
    const py = readFileSync(LAUNCH, "utf8");
    expect(/^#define SIDECAR_USER "([^"]+)"$/m.exec(c)?.[1]).toBe("jarvis-sidecar");
    expect(/^SIDECAR_USER = "([^"]+)"$/m.exec(py)?.[1]).toBe("jarvis-sidecar");
    expect(/^#define CONSOLE_PATH "([^"]+)"$/m.exec(c)?.[1]).toBe("/dev/console");
    const build = readFileSync(BUILD, "utf8");
    const compile = /\/usr\/bin\/xcrun clang [^\n]*(?:\\\n[^\n]*)*/.exec(build)?.[0];
    expect(compile).toBeDefined();
    expect(compile).not.toMatch(/(^|\s)-D/);
    for (const name of ["SIDECAR_USER", "CONSOLE_PATH", "PROBE_CAPTURE", "PROBE_IDENTITY"]) {
      expect(build, name).not.toContain(name);
    }
  });

  it("no allow rule names the launcher, and its exec deny follows every allow that can cover exec", () => {
    const all = forms(readFileSync(PROFILE, "utf8"));
    const deny = `(deny process-exec (literal "${LAUNCHER}"))`;
    const at = all.indexOf(deny);
    expect(at).toBeGreaterThan(-1);
    const allows = all
      .map((form, i) => ({ form, i }))
      .filter(({ form }) => form.startsWith("(allow"));
    expect(allows.length).toBeGreaterThan(0);
    for (const { form, i } of allows) {
      expect(form).not.toContain(LAUNCHER);
      if (operations(form).some((op) => /^(default|process\*|process-exec)/.test(op))) {
        expect(i, form).toBeLessThan(at);
      }
    }
  });
});

// ─── macOS: the harness runs ────────────────────────────────────────────────

type Variant = {
  user?: string;
  console?: string;
  frames?: number;
  sleep?: number;
  identity?: false;
};
const harnesses = new Map<string, string>();
const HARNESS_IDENTIFIER = "test.voice-launcher.grant-probe";
/** A harness compiled from the launcher's source, ad-hoc signed. */
function harness(name: string, variant: Variant = {}): string {
  const cached = harnesses.get(name);
  if (cached) return cached;
  const dir = join(scratch, `harness-${name}`);
  mkdirSync(dir);
  const consolePath = variant.console ?? join(dir, "console");
  if (variant.console === undefined) writeFileSync(consolePath, "");
  const lines = [
    "#include <stddef.h>",
    "#include <stdio.h>",
    "#include <unistd.h>",
    `#define SIDECAR_USER ${JSON.stringify(variant.user ?? userInfo().username)}`,
    `#define CONSOLE_PATH ${JSON.stringify(consolePath)}`,
    "#define PROBE_CAPTURE stub_capture",
    "static long stub_capture(void) {",
    `    fputs(${JSON.stringify(STUB)}, stderr);`,
    variant.sleep ? `    sleep(${variant.sleep});` : "",
    `    return ${variant.frames ?? 480};`,
    "}",
  ];
  if (variant.identity === false) {
    lines.push(
      "#define PROBE_IDENTITY no_identity",
      "static int no_identity(char *identifier, size_t identifier_size, char *cdhash, size_t cdhash_size) {",
      "    (void)identifier; (void)identifier_size; (void)cdhash; (void)cdhash_size;",
      "    return 0;",
      "}",
    );
  }
  lines.push(`#include ${JSON.stringify(SOURCE)}`, "");
  writeFileSync(join(dir, "harness.c"), lines.join("\n"));
  const path = join(dir, "harness");
  const cc = spawnSync(
    "/usr/bin/xcrun",
    [
      "clang",
      "-std=c11",
      "-Wall",
      "-Wextra",
      "-Wpedantic",
      "-Werror",
      "-o",
      path,
      join(dir, "harness.c"),
      "-framework",
      "CoreFoundation",
      "-framework",
      "Security",
    ],
    { encoding: "utf8" },
  );
  expect(cc.status, cc.stderr).toBe(0);
  const sign = spawnSync(
    "/usr/bin/codesign",
    ["--sign", "-", "--identifier", HARNESS_IDENTIFIER, "--force", path],
    { encoding: "utf8" },
  );
  expect(sign.status, sign.stderr).toBe(0);
  harnesses.set(name, path);
  return path;
}

// Runs the harness with --grant-probe: stdin and stdout on a pseudo-terminal
// (both, one or neither), stderr on a pipe, env PATH only (plus
// XPC_SERVICE_NAME when given), SIGALRM blocked and ignored. Bounded at 10 s.
const PTY = `
import json, os, select, signal, subprocess, sys, time, tty
terminals, xpc, *argv = sys.argv[1:]
signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})
signal.signal(signal.SIGALRM, signal.SIG_IGN)
env = {"PATH": "/usr/bin:/bin"}
if xpc != "-":
    env["XPC_SERVICE_NAME"] = xpc
master, slave = os.openpty()
tty.setraw(slave)
stdin = slave if terminals in ("both", "stdin") else subprocess.DEVNULL
stdout = slave if terminals in ("both", "stdout") else subprocess.PIPE
started = time.monotonic()
child = subprocess.Popen(argv, stdin=stdin, stdout=stdout, stderr=subprocess.PIPE, env=env)
os.close(slave)
streams = {master: b"", child.stderr.fileno(): b""}
if child.stdout is not None:
    streams[child.stdout.fileno()] = b""
pending = set(streams)
deadline = started + 10
while pending and time.monotonic() < deadline:
    ready, _, _ = select.select(list(pending), [], [], 0.1)
    for fd in ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            chunk = b""
        if chunk:
            streams[fd] += chunk
        else:
            pending.discard(fd)
try:
    status = child.wait(timeout=max(0.1, deadline - time.monotonic()))
except subprocess.TimeoutExpired:
    child.kill()
    status = child.wait()
out = streams[master] + (streams[child.stdout.fileno()] if child.stdout is not None else b"")
print(json.dumps({"status": status, "stdout": out.decode(), "stderr": streams[child.stderr.fileno()].decode(), "seconds": time.monotonic() - started}))
`;
type Run = { status: number; stdout: string; stderr: string; seconds: number };
function probe(path: string, terminals = "both", xpc = "-"): Run {
  const result = spawnSync(
    "/usr/bin/python3",
    ["-I", "-c", PTY, terminals, xpc, path, "--grant-probe"],
    { encoding: "utf8", timeout: 15_000 },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Run;
}

// Runs the harness with --grant-probe as an orphan: its parent exits first and
// it starts once launchd (pid 1) is its parent. Its exit status is launchd's
// to collect, so only its output is returned.
const ORPHAN = String.raw`
import json, os, select, sys, time
argv = sys.argv[1:]
out_r, out_w = os.pipe()
err_r, err_w = os.pipe()
pid = os.fork()
if pid == 0:
    try:
        if os.fork() != 0:
            os._exit(0)
        for _ in range(500):
            if os.getppid() == 1:
                break
            time.sleep(0.01)
        else:
            os.write(err_w, b"NOT_ORPHANED\n")
            os._exit(1)
        null = os.open("/dev/null", os.O_RDONLY)
        os.dup2(null, 0)
        os.dup2(out_w, 1)
        os.dup2(err_w, 2)
        os.closerange(3, 256)
        os.execve(argv[0], argv, {"PATH": "/usr/bin:/bin"})
    finally:
        os._exit(127)
os.close(out_w)
os.close(err_w)
os.waitpid(pid, 0)
streams = {out_r: b"", err_r: b""}
pending = set(streams)
deadline = time.monotonic() + 10
while pending and time.monotonic() < deadline:
    ready, _, _ = select.select(list(pending), [], [], 0.1)
    for fd in ready:
        chunk = os.read(fd, 4096)
        if chunk:
            streams[fd] += chunk
        else:
            pending.discard(fd)
print(json.dumps({"stdout": streams[out_r].decode(), "stderr": streams[err_r].decode(), "ended": not pending}))
`;

function expectRefused(run: Run, code: string, status: number) {
  expect(run.stderr).toBe(refused(code));
  expect(run.stdout).toBe("");
  expect(run.status).toBe(status);
}

describe.skipIf(!DARWIN)(
  "bob#356 V2b 1a — the grant probe's refusals and its one pass (harness)",
  () => {
    it("passes every check as the console's own account on a terminal: prints the bit and its own identifier and cdhash", () => {
      const path = harness("pass");
      const run = probe(path);
      const details = spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", path], {
        encoding: "utf8",
      });
      expect(details.status, details.stderr).toBe(0);
      const cdhash = /^CDHash=([0-9a-f]+)$/m.exec(details.stderr)?.[1];
      expect(cdhash).toMatch(/^[0-9a-f]{40}$/);
      expect(/^Identifier=(\S+)$/m.exec(details.stderr)?.[1]).toBe(HARNESS_IDENTIFIER);
      expect(run.stderr).toBe(STUB);
      expect(run.stdout).toBe(
        `nonzero_frames=1\nidentifier=${HARNESS_IDENTIFIER}\ncdhash=${cdhash}\n`,
      );
      expect(run.status).toBe(0);
    });

    it("prints nonzero_frames=0 when no frame with a nonzero sample arrived", () => {
      const run = probe(harness("silent", { frames: 0 }));
      expect(run.stderr).toBe(STUB);
      expect(run.stdout).toMatch(/^nonzero_frames=0\nidentifier=\S+\ncdhash=[0-9a-f]{40}\n$/);
      expect(run.status).toBe(0);
    });

    it("refuses a uid that is not the sidecar account's, and a missing account (65)", () => {
      expectRefused(probe(harness("other-account", { user: "nobody" })), "NOT_SIDECAR", 65);
      expectRefused(
        probe(harness("no-account", { user: "voice-probe-absent-account" })),
        "NOT_SIDECAR",
        65,
      );
    });

    it("refuses a launchd context: XPC_SERVICE_NAME set, whatever its value (66)", () => {
      const path = harness("pass");
      for (const value of ["0", "dev.example.job", ""]) {
        expectRefused(probe(path, "both", value), "LAUNCHD", 66);
      }
    });

    it("refuses a launchd context: parent pid 1", () => {
      const result = spawnSync(
        "/usr/bin/python3",
        ["-I", "-c", ORPHAN, harness("pass"), "--grant-probe"],
        { encoding: "utf8", timeout: 15_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      const run = JSON.parse(result.stdout) as { stdout: string; stderr: string; ended: boolean };
      expect(run.ended).toBe(true);
      expect(run.stderr).toBe(refused("LAUNCHD"));
      expect(run.stdout).toBe("");
    });

    it("refuses unless stdin and stdout are both terminals (67)", () => {
      const path = harness("pass");
      for (const terminals of ["stdin", "stdout", "none"]) {
        expectRefused(probe(path, terminals), "NO_TTY", 67);
      }
    });

    it("refuses a console that the sidecar account does not own, or that cannot be read (68)", () => {
      expectRefused(probe(harness("root-console", { console: "/dev/null" })), "CONSOLE", 68);
      expectRefused(
        probe(harness("no-console", { console: join(scratch, "absent", "console") })),
        "CONSOLE",
        68,
      );
    });

    it("refuses when its signing identity cannot be read (69)", () => {
      expectRefused(probe(harness("no-identity", { identity: false })), "NO_IDENTITY", 69);
    });

    it("reports a capture that could not open the input, and prints nothing on stdout (70)", () => {
      const run = probe(harness("capture-failed", { frames: -1 }));
      expect(run.stderr).toBe(STUB + refused("CAPTURE_FAILED"));
      expect(run.stdout).toBe("");
      expect(run.status).toBe(70);
    });

    it("ends a capture that overruns with the watchdog's code, though its parent blocked and ignored SIGALRM (72)", () => {
      const run = probe(harness("overrun", { sleep: 5 }));
      expect(run.stderr).toBe(STUB + refused("WATCHDOG"));
      expect(run.stdout).toBe("");
      expect(run.status).toBe(72);
      expect(run.seconds).toBeLessThan(4);
    }, 20_000);

    it("the harness imports no audio queue function; the release build imports AudioQueueNewInput", () => {
      const imports = (path: string) => {
        const nm = spawnSync("/usr/bin/xcrun", ["nm", "-u", path], { encoding: "utf8" });
        expect(nm.status, nm.stderr).toBe(0);
        return nm.stdout.split("\n");
      };
      const harnessImports = imports(harness("pass"));
      expect(harnessImports).toContain("_SecCodeCopySelf");
      expect(harnessImports.filter((symbol) => symbol.startsWith("_AudioQueue"))).toEqual([]);
      const release = join(scratch, "release", "voice-launcher");
      mkdirSync(join(scratch, "release"));
      const built = spawnSync(BUILD, [release], { encoding: "utf8" });
      expect(built.status, built.stderr).toBe(0);
      expect(imports(release)).toContain("_AudioQueueNewInput");
    });
  },
);

// ─── macOS: the deny through the real sandbox-exec ──────────────────────────

describe.skipIf(!DARWIN)("bob#356 V2b 1a — the profile's launcher deny under sandbox-exec", () => {
  it("denies exec of the launcher path even where an allow covers it, and still allows its neighbour; the same deny placed first does not", () => {
    // The real profile with only the launcher literal moved into a scratch
    // prefix, passed as PYTHON_PREFIX: the allow covers both programs there.
    const root = join(scratch, "seatbelt");
    const prefix = join(root, "prefix");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    writeFileSync(
      join(root, "ok.c"),
      '#include <stdio.h>\nint main(void){puts("ran");return 0;}\n',
    );
    const cc = spawnSync(
      "/usr/bin/xcrun",
      ["clang", "-o", join(prefix, "bin", "voice-launcher"), join(root, "ok.c")],
      { encoding: "utf8" },
    );
    expect(cc.status, cc.stderr).toBe(0);
    const copy = spawnSync(
      "/bin/cp",
      [join(prefix, "bin", "voice-launcher"), join(prefix, "bin", "neighbour")],
      { encoding: "utf8" },
    );
    expect(copy.status, copy.stderr).toBe(0);
    const profile = readFileSync(PROFILE, "utf8");
    expect(profile.split(`"${LAUNCHER}"`).length - 1).toBe(1);
    const moved = profile.replace(
      `"${LAUNCHER}"`,
      JSON.stringify(join(prefix, "bin", "voice-launcher")),
    );
    writeFileSync(join(root, "profile.sb"), moved);
    // The same rule moved before the allows: the order the source-pin case
    // checks is what makes the deny hold.
    const rule = /^\(deny process-exec \(literal "[^"\n]+"\)\)\n/m.exec(moved)?.[0] ?? "";
    expect(rule).not.toBe("");
    const rest = moved.replace(rule, "");
    const allowAt = rest.indexOf("(allow process-exec");
    expect(allowAt).toBeGreaterThan(-1);
    writeFileSync(join(root, "early.sb"), rest.slice(0, allowAt) + rule + rest.slice(allowAt));
    const run = (program: string, file = "profile.sb") =>
      spawnSync(
        "/usr/bin/sandbox-exec",
        [
          "-f",
          join(root, file),
          "-D",
          `PYTHON_PREFIX=${prefix}`,
          "-D",
          `SIDECAR_DIR=${root}`,
          "-D",
          `TTS_DIR=${root}`,
          "-D",
          "PLAYER=/usr/bin/afplay",
          "-D",
          `WORK_DIR=${root}`,
          "-D",
          `SOCKET=${join(root, "voice.sock")}`,
          join(prefix, "bin", program),
        ],
        { encoding: "utf8", timeout: 15_000 },
      );
    const neighbour = run("neighbour");
    expect(neighbour.status, neighbour.stderr).toBe(0);
    expect(neighbour.stdout).toBe("ran\n");
    const launcher = run("voice-launcher");
    expect(launcher.status).not.toBe(0);
    expect(launcher.stdout).toBe("");
    expect(launcher.stderr).toContain("Operation not permitted");
    const early = run("voice-launcher", "early.sb");
    expect(early.status, early.stderr).toBe(0);
    expect(early.stdout).toBe("ran\n");
  });
});
