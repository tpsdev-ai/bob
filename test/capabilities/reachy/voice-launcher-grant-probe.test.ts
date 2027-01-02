// bob#356 V2b slice 1a: the voice-launcher's grant probe (`--grant-probe`).
//
// No case here opens the microphone. Each harness is compiled from the
// launcher's source with SIDECAR_USER and CONSOLE_PATH defined so that the
// checks under test are the ones that fail, in one of three kinds:
//
//   - stub harnesses define PROBE_CAPTURE to a stub, so the source's capture
//     function is not compiled in. The stub writes "stub: capture reached" to
//     stderr: a refusal case passes only when it never ran.
//   - fake-loop capture harnesses keep the source's capture function and its
//     callback and rename every AudioQueue and run-loop call they make (and
//     the run-loop mode constant) to a fake defined here, which hands
//     synthetic buffers to the real callback.
//   - real-loop capture harnesses rename only the AudioQueue calls. They keep
//     the real CFRunLoopRunInMode and CFAbsoluteTimeGetCurrent, and the fake
//     queue hands synthetic buffers to the real callback from a real
//     run-loop timer.
//
// One import-table case checks that the stub and fake-loop harnesses import
// no AudioQueue symbol; another checks that the real-loop harness imports the
// run loop, its timer and the clock, and no AudioQueue symbol. Every pseudo-terminal run gets SIGALRM blocked and ignored from its
// parent. Running the release binary with --grant-probe is a host proof
// (voice-launcher-host.test.ts).

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

/** The profile's rules, comments removed, those inside a `(when <condition> …)` included. */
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
  // A `when`'s first form is its condition.
  return out.flatMap((form) =>
    form.startsWith("(when") ? forms(form.slice("(when".length, -1)).slice(1) : [form],
  );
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
    expect(allows.filter(({ form }) => form.includes("STT_"))).toHaveLength(2);
    for (const { form, i } of allows) {
      expect(form).not.toContain(LAUNCHER);
      if (operations(form).some((op) => /^(default|process\*|process-exec)/.test(op))) {
        expect(i, form).toBeLessThan(at);
      }
    }
  });
});

// ─── macOS: the harness runs ────────────────────────────────────────────────

const SCENARIOS = [
  "nonzero",
  "silent",
  "open-fails",
  "allocate-fails",
  "enqueue-fails",
  "start-fails",
  "no-delivery",
] as const;
type Scenario = (typeof SCENARIOS)[number];
type Variant = {
  user?: string;
  console?: string;
  frames?: number;
  sleep?: number;
  identity?: false;
  /** main takes the uid and euid from argv[1] and argv[2] and calls grant_probe. */
  ids?: true;
  /** A capture harness running this scenario instead of a stub harness. */
  capture?: Scenario;
  /** The capture harness fakes only the AudioQueue calls (REAL_LOOP_FAKES). */
  loop?: "real";
};

// Renamed before any header is read, so the SDK declares the fakes instead.
const FAKED = [
  "AudioQueueNewInput",
  "AudioQueueAllocateBuffer",
  "AudioQueueEnqueueBuffer",
  "AudioQueueStart",
  "AudioQueueStop",
  "AudioQueueDispose",
  "CFRunLoopGetCurrent",
  "CFRunLoopRunInMode",
  "CFAbsoluteTimeGetCurrent",
  "kCFRunLoopDefaultMode",
];
// The fakes: each scenario fails the one call it names, or (nonzero, silent)
// delivers three 1600-sample buffers per run-loop pass, the second with only
// its last sample nonzero in the nonzero scenario; no-delivery blocks the run
// loop for 5 s. The clock advances by the time the capture asks the run loop
// for, so a capture ends after one pass. The input-queue call writes the format
// it was passed and the armed SIGALRM timer (getitimer, whole seconds rounded
// up) to FAKE_RECORD, and the stop call appends the total run-loop interval the
// capture asked for.
const FAKES = String.raw`
#include <sys/time.h>
const CFRunLoopMode fake_kCFRunLoopDefaultMode = NULL;
enum { FAKE_NONZERO, FAKE_SILENT, FAKE_OPEN_FAILS, FAKE_ALLOCATE_FAILS, FAKE_ENQUEUE_FAILS,
       FAKE_START_FAILS, FAKE_NO_DELIVERY };
static char fake_loop, fake_queue;
static AudioQueueInputCallback fake_callback;
static void *fake_data;
static SInt16 fake_storage[3][1600];
static AudioQueueBuffer fake_buffers[3] = {
    {.mAudioDataBytesCapacity = sizeof fake_storage[0], .mAudioData = fake_storage[0]},
    {.mAudioDataBytesCapacity = sizeof fake_storage[1], .mAudioData = fake_storage[1]},
    {.mAudioDataBytesCapacity = sizeof fake_storage[2], .mAudioData = fake_storage[2]},
};
static int fake_allocated, fake_started, fake_queued_count;
static AudioQueueBufferRef fake_queued[8];
static CFAbsoluteTime fake_now = 1000.0;
static CFTimeInterval fake_run_total;

CFRunLoopRef fake_CFRunLoopGetCurrent(void) { return (CFRunLoopRef)(void *)&fake_loop; }
CFAbsoluteTime fake_CFAbsoluteTimeGetCurrent(void) { return fake_now; }
OSStatus fake_AudioQueueNewInput(const AudioStreamBasicDescription *format,
                                 AudioQueueInputCallback callback, void *data, CFRunLoopRef loop,
                                 CFStringRef mode, UInt32 flags, AudioQueueRef *queue) {
    (void)loop; (void)mode; (void)flags;
    struct itimerval armed;
    getitimer(ITIMER_REAL, &armed);
    FILE *record = fopen(FAKE_RECORD, "w");
    if (record != NULL) {
        UInt32 id = format->mFormatID;
        fprintf(record,
                "rate=%g format=%c%c%c%c flags=%u bits=%u channels=%u frame_bytes=%u "
                "packet_frames=%u packet_bytes=%u alarm=%ld\n",
                format->mSampleRate, (int)(id >> 24 & 0xff), (int)(id >> 16 & 0xff),
                (int)(id >> 8 & 0xff), (int)(id & 0xff), (unsigned)format->mFormatFlags,
                (unsigned)format->mBitsPerChannel, (unsigned)format->mChannelsPerFrame,
                (unsigned)format->mBytesPerFrame, (unsigned)format->mFramesPerPacket,
                (unsigned)format->mBytesPerPacket,
                (long)armed.it_value.tv_sec + (armed.it_value.tv_usec > 0));
        fclose(record);
    }
    if (SCENARIO == FAKE_OPEN_FAILS) return -50;
    fake_callback = callback;
    fake_data = data;
    *queue = (AudioQueueRef)(void *)&fake_queue;
    return noErr;
}
OSStatus fake_AudioQueueAllocateBuffer(AudioQueueRef queue, UInt32 size, AudioQueueBufferRef *buffer) {
    (void)queue; (void)size;
    if (SCENARIO == FAKE_ALLOCATE_FAILS || fake_allocated == 3) {
        *buffer = NULL;
        return -50;
    }
    *buffer = &fake_buffers[fake_allocated++];
    return noErr;
}
OSStatus fake_AudioQueueEnqueueBuffer(AudioQueueRef queue, AudioQueueBufferRef buffer, UInt32 count,
                                      const AudioStreamPacketDescription *descriptions) {
    (void)queue; (void)count; (void)descriptions;
    if (SCENARIO == FAKE_ENQUEUE_FAILS && !fake_started) return -50;
    if (buffer != NULL && fake_queued_count < 8) fake_queued[fake_queued_count++] = buffer;
    return noErr;
}
OSStatus fake_AudioQueueStart(AudioQueueRef queue, const AudioTimeStamp *start) {
    (void)queue; (void)start;
    if (SCENARIO == FAKE_START_FAILS) return -50;
    fake_started = 1;
    return noErr;
}
OSStatus fake_AudioQueueStop(AudioQueueRef queue, Boolean immediate) {
    (void)queue; (void)immediate;
    fake_started = 0;
    FILE *record = fopen(FAKE_RECORD, "a");
    if (record != NULL) {
        fprintf(record, "run=%.6f\n", fake_run_total);
        fclose(record);
    }
    return noErr;
}
OSStatus fake_AudioQueueDispose(AudioQueueRef queue, Boolean immediate) {
    (void)queue; (void)immediate;
    return noErr;
}
static void fake_deliver(int last_nonzero) {
    if (fake_queued_count == 0 || fake_callback == NULL) return;
    AudioQueueBufferRef buffer = fake_queued[0];
    fake_queued_count--;
    memmove(fake_queued, fake_queued + 1, sizeof fake_queued[0] * (size_t)fake_queued_count);
    SInt16 *samples = buffer->mAudioData;
    memset(samples, 0, buffer->mAudioDataBytesCapacity);
    if (last_nonzero) samples[buffer->mAudioDataBytesCapacity / sizeof *samples - 1] = 0x4d47;
    buffer->mAudioDataByteSize = buffer->mAudioDataBytesCapacity;
    static const AudioTimeStamp fake_time;
    fake_callback(fake_data, (AudioQueueRef)(void *)&fake_queue, buffer, &fake_time, 0, NULL);
}
CFRunLoopRunResult fake_CFRunLoopRunInMode(CFRunLoopMode mode, CFTimeInterval seconds,
                                           Boolean handled) {
    (void)mode; (void)handled;
    if (SCENARIO == FAKE_NO_DELIVERY) {
        sleep(5);
    } else if (fake_started) {
        fake_deliver(0);
        fake_deliver(SCENARIO == FAKE_NONZERO);
        fake_deliver(0);
    }
    fake_run_total += seconds;
    fake_now += seconds;
    return kCFRunLoopRunTimedOut;
}
`;
// The real-loop fakes replace only the AudioQueue calls: the capture runs the
// real CFRunLoopRunInMode against the real clock. Starting the queue adds a real
// CFRunLoopTimer, every 0.1 s (one 1600-sample buffer at 16 kHz), to the run
// loop and mode the capture gave the input-queue call; each tick hands one
// queued buffer to the real callback, the second with only its last sample
// nonzero in the nonzero scenario. The stop call writes the buffers delivered
// and the real time since the start to FAKE_RECORD.
const REAL_LOOP_FAKES = String.raw`
enum { FAKE_NONZERO, FAKE_SILENT };
static char fake_queue;
static AudioQueueInputCallback fake_callback;
static void *fake_data;
static CFRunLoopRef fake_loop;
static CFRunLoopMode fake_mode;
static CFRunLoopTimerRef fake_timer;
static CFAbsoluteTime fake_started_at;
static SInt16 fake_storage[3][1600];
static AudioQueueBuffer fake_buffers[3] = {
    {.mAudioDataBytesCapacity = sizeof fake_storage[0], .mAudioData = fake_storage[0]},
    {.mAudioDataBytesCapacity = sizeof fake_storage[1], .mAudioData = fake_storage[1]},
    {.mAudioDataBytesCapacity = sizeof fake_storage[2], .mAudioData = fake_storage[2]},
};
static int fake_allocated, fake_queued_count, fake_delivered;
static AudioQueueBufferRef fake_queued[8];

OSStatus fake_AudioQueueNewInput(const AudioStreamBasicDescription *format,
                                 AudioQueueInputCallback callback, void *data, CFRunLoopRef loop,
                                 CFStringRef mode, UInt32 flags, AudioQueueRef *queue) {
    (void)format; (void)flags;
    fake_callback = callback;
    fake_data = data;
    fake_loop = loop;
    fake_mode = mode != NULL ? mode : kCFRunLoopCommonModes;
    *queue = (AudioQueueRef)(void *)&fake_queue;
    return noErr;
}
OSStatus fake_AudioQueueAllocateBuffer(AudioQueueRef queue, UInt32 size, AudioQueueBufferRef *buffer) {
    (void)queue; (void)size;
    if (fake_allocated == 3) {
        *buffer = NULL;
        return -50;
    }
    *buffer = &fake_buffers[fake_allocated++];
    return noErr;
}
OSStatus fake_AudioQueueEnqueueBuffer(AudioQueueRef queue, AudioQueueBufferRef buffer, UInt32 count,
                                      const AudioStreamPacketDescription *descriptions) {
    (void)queue; (void)count; (void)descriptions;
    if (buffer != NULL && fake_queued_count < 8) fake_queued[fake_queued_count++] = buffer;
    return noErr;
}
static void fake_tick(CFRunLoopTimerRef timer, void *info) {
    (void)timer; (void)info;
    if (fake_queued_count == 0) return;
    AudioQueueBufferRef buffer = fake_queued[0];
    fake_queued_count--;
    memmove(fake_queued, fake_queued + 1, sizeof fake_queued[0] * (size_t)fake_queued_count);
    SInt16 *samples = buffer->mAudioData;
    memset(samples, 0, buffer->mAudioDataBytesCapacity);
    if (SCENARIO == FAKE_NONZERO && fake_delivered == 1)
        samples[buffer->mAudioDataBytesCapacity / sizeof *samples - 1] = 0x4d47;
    buffer->mAudioDataByteSize = buffer->mAudioDataBytesCapacity;
    fake_delivered++;
    static const AudioTimeStamp fake_time;
    fake_callback(fake_data, (AudioQueueRef)(void *)&fake_queue, buffer, &fake_time, 0, NULL);
}
OSStatus fake_AudioQueueStart(AudioQueueRef queue, const AudioTimeStamp *start) {
    (void)queue; (void)start;
    fake_started_at = CFAbsoluteTimeGetCurrent();
    fake_timer = CFRunLoopTimerCreate(NULL, fake_started_at + 0.1, 0.1, 0, 0, fake_tick, NULL);
    CFRunLoopAddTimer(fake_loop, fake_timer, fake_mode);
    return noErr;
}
OSStatus fake_AudioQueueStop(AudioQueueRef queue, Boolean immediate) {
    (void)queue; (void)immediate;
    CFTimeInterval elapsed = CFAbsoluteTimeGetCurrent() - fake_started_at;
    CFRunLoopTimerInvalidate(fake_timer);
    FILE *record = fopen(FAKE_RECORD, "w");
    if (record != NULL) {
        fprintf(record, "delivered=%d elapsed=%.3f\n", fake_delivered, elapsed);
        fclose(record);
    }
    return noErr;
}
OSStatus fake_AudioQueueDispose(AudioQueueRef queue, Boolean immediate) {
    (void)queue; (void)immediate;
    if (fake_timer != NULL) CFRelease(fake_timer);
    return noErr;
}
`;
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
  ];
  if (variant.capture) {
    lines.push(`#define SCENARIO ${SCENARIOS.indexOf(variant.capture)}`);
    lines.push(`#define FAKE_RECORD ${JSON.stringify(join(dir, "record"))}`);
    for (const name of FAKED) {
      if (variant.loop !== "real" || name.startsWith("AudioQueue")) {
        lines.push(`#define ${name} fake_${name}`);
      }
    }
  } else {
    lines.push(
      "#define PROBE_CAPTURE stub_capture",
      "static long stub_capture(void) {",
      `    fputs(${JSON.stringify(STUB)}, stderr);`,
      variant.sleep ? `    sleep(${variant.sleep});` : "",
      `    return ${variant.frames ?? 480};`,
      "}",
    );
  }
  if (variant.identity === false) {
    lines.push(
      "#define PROBE_IDENTITY no_identity",
      "struct signing_identity;",
      "static int no_identity(struct signing_identity *identity) {",
      "    (void)identity;",
      "    return 0;",
      "}",
    );
  }
  if (variant.ids) lines.push("#define main voice_launcher_main");
  lines.push(`#include ${JSON.stringify(SOURCE)}`);
  if (variant.capture) lines.push(variant.loop === "real" ? REAL_LOOP_FAKES : FAKES);
  if (variant.ids) {
    lines.push(
      "#undef main",
      "#include <stdlib.h>",
      "int main(int argc, char **argv) {",
      "    if (argc != 3) return 99;",
      "    return grant_probe((uid_t)strtoul(argv[1], NULL, 10), (uid_t)strtoul(argv[2], NULL, 10));",
      "}",
    );
  }
  lines.push("");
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

// Runs the harness (with --grant-probe unless other arguments are given):
// stdin and stdout on a pseudo-terminal (both, one or neither), stderr on a
// pipe (or, given "full", a pipe filled to capacity that nothing reads; the
// child gets it back in blocking mode), env PATH only (plus XPC_SERVICE_NAME when given, and TMPDIR when a run
// directory, also its working directory, is given), SIGALRM blocked and
// ignored. Bounded at 10 s.
const PTY = `
import json, os, select, signal, subprocess, sys, time, tty
terminals, xpc, rundir, errmode, *argv = sys.argv[1:]
signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})
signal.signal(signal.SIGALRM, signal.SIG_IGN)
env = {"PATH": "/usr/bin:/bin"}
if xpc != "-":
    env["XPC_SERVICE_NAME"] = xpc
cwd = None
if rundir != "-":
    cwd = rundir
    env["TMPDIR"] = rundir + "/"
master, slave = os.openpty()
tty.setraw(slave)
stdin = slave if terminals in ("both", "stdin") else subprocess.DEVNULL
stdout = slave if terminals in ("both", "stdout") else subprocess.PIPE
stderr = subprocess.PIPE
filled = 0
if errmode == "full":
    err_r, stderr = os.pipe()
    os.set_blocking(stderr, False)
    for size in (65536, 4096, 512, 1):
        while True:
            try:
                filled += os.write(stderr, b"x" * size)
            except BlockingIOError:
                break
    os.set_blocking(stderr, True)
started = time.monotonic()
child = subprocess.Popen(argv, stdin=stdin, stdout=stdout, stderr=stderr, env=env, cwd=cwd)
os.close(slave)
if errmode == "full":
    os.close(stderr)
streams = {master: b""}
if child.stderr is not None:
    streams[child.stderr.fileno()] = b""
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
err = streams[child.stderr.fileno()] if child.stderr is not None else b""
print(json.dumps({"status": status, "stdout": out.decode(), "stderr": err.decode(), "seconds": time.monotonic() - started, "filled": filled}))
`;
type Run = { status: number; stdout: string; stderr: string; seconds: number; filled: number };
type Options = {
  terminals?: string;
  xpc?: string;
  dir?: string;
  stderr?: "pipe" | "full";
  args?: string[];
};
function probe(path: string, options: Options = {}): Run {
  const {
    terminals = "both",
    xpc = "-",
    dir = "-",
    stderr = "pipe",
    args = ["--grant-probe"],
  } = options;
  const result = spawnSync(
    "/usr/bin/python3",
    ["-I", "-c", PTY, terminals, xpc, dir, stderr, path, ...args],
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

/** The undefined symbols a binary imports (nm -u). */
function imports(path: string): string[] {
  const nm = spawnSync("/usr/bin/xcrun", ["nm", "-u", path], { encoding: "utf8" });
  expect(nm.status, nm.stderr).toBe(0);
  return nm.stdout.split("\n");
}

function expectRefused(run: Run, code: string, status: number) {
  expect(run.stderr).toBe(refused(code));
  expect(run.stdout).toBe("");
  expect(run.status).toBe(status);
}

describe.skipIf(!DARWIN)(
  "bob#356 V2b 1a — the grant probe's refusals and passing runs (harness)",
  () => {
    it("passes every check as the console's own account on a terminal: prints the bit, its own identifier and cdhash, teamid=none and its designated requirement", () => {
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
        `nonzero_frames=1\nidentifier=${HARNESS_IDENTIFIER}\ncdhash=${cdhash}\nteamid=none\nrequirement=cdhash H"${cdhash}"\n`,
      );
      expect(run.status).toBe(0);
    });

    it("prints nonzero_frames=0 when no frame with a nonzero sample arrived", () => {
      const run = probe(harness("silent", { frames: 0 }));
      expect(run.stderr).toBe(STUB);
      expect(run.stdout).toMatch(
        /^nonzero_frames=0\nidentifier=\S+\ncdhash=([0-9a-f]{40})\nteamid=none\nrequirement=cdhash H"\1"\n$/,
      );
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

    it("refuses when only the uid or only the euid is the sidecar account's (65)", () => {
      const path = harness("ids", { ids: true });
      const sidecar = `${userInfo().uid}`;
      const other = `${userInfo().uid + 1}`;
      for (const args of [
        [sidecar, other],
        [other, sidecar],
      ]) {
        expectRefused(probe(path, { args }), "NOT_SIDECAR", 65);
      }
      const both = probe(path, { args: [sidecar, sidecar] });
      expect(both.stderr).toBe(STUB);
      expect(both.status).toBe(0);
    });

    it('lets XPC_SERVICE_NAME="0" through the launchd check', () => {
      const run = probe(harness("pass"), { xpc: "0" });
      expect(run.stderr).toBe(STUB);
      expect(run.stdout).toMatch(
        /^nonzero_frames=1\nidentifier=\S+\ncdhash=([0-9a-f]{40})\nteamid=none\nrequirement=cdhash H"\1"\n$/,
      );
      expect(run.status).toBe(0);
    });

    it("refuses a launchd context: XPC_SERVICE_NAME set to any other value, empty included (66)", () => {
      const path = harness("pass");
      for (const value of ["dev.example.job", "", "00"]) {
        expectRefused(probe(path, { xpc: value }), "LAUNCHD", 66);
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
        expectRefused(probe(path, { terminals }), "NO_TTY", 67);
      }
    });

    it("refuses a console that the sidecar account does not own, or whose stat fails (68)", () => {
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
      expect(run.stderr).toBe(STUB);
      expect(run.stdout).toBe("");
      expect(run.status).toBe(72);
      expect(run.seconds).toBeGreaterThanOrEqual(1.9);
      expect(run.seconds).toBeLessThan(2.9);
    }, 20_000);

    it("checks in the documented order: each adjacent pair failing together gives the earlier code", () => {
      const other = `${userInfo().uid + 1}`;
      // another account, with a terminal and a launchd label: 65 before 66
      expectRefused(
        probe(harness("ids", { ids: true }), { args: [other, other], xpc: "dev.example.job" }),
        "NOT_SIDECAR",
        65,
      );
      // a launchd label and no terminal: 66 before 67
      expectRefused(
        probe(harness("pass"), { xpc: "dev.example.job", terminals: "none" }),
        "LAUNCHD",
        66,
      );
      // no terminal and a console another account owns: 67 before 68
      expectRefused(
        probe(harness("root-console", { console: "/dev/null" }), { terminals: "none" }),
        "NO_TTY",
        67,
      );
      // a console another account owns and no signing identity: 68 before 69
      expectRefused(
        probe(harness("root-console-no-identity", { console: "/dev/null", identity: false })),
        "CONSOLE",
        68,
      );
    });

    it("the harnesses import no audio queue function; the release build imports AudioQueueNewInput", () => {
      const harnessImports = imports(harness("pass"));
      expect(harnessImports).toContain("_SecCodeCopySelf");
      expect(harnessImports.filter((symbol) => symbol.startsWith("_AudioQueue"))).toEqual([]);
      const captureImports = imports(harness("capture-nonzero", { capture: "nonzero" }));
      expect(captureImports).toContain("_SecCodeCopySelf");
      expect(
        captureImports.filter((symbol) =>
          /^_(AudioQueue|CFRunLoop|CFAbsoluteTime|kCFRunLoop)/.test(symbol),
        ),
      ).toEqual([]);
      const release = join(scratch, "release", "voice-launcher");
      mkdirSync(join(scratch, "release"));
      const built = spawnSync(BUILD, [release], { encoding: "utf8" });
      expect(built.status, built.stderr).toBe(0);
      expect(imports(release)).toContain("_AudioQueueNewInput");
    });
  },
);

// ─── macOS: the real capture function against fakes ─────────────────────────

describe.skipIf(!DARWIN)(
  "bob#356 V2b 1a — the grant probe's capture function (capture harness)",
  () => {
    /** A capture run in its own empty directory (cwd and TMPDIR), which must stay empty. */
    function capture(
      scenario: Scenario,
      how: { name?: string; loop?: "real"; stderr?: "full" } = {},
    ): Run {
      const kind = how.loop === "real" ? "real-loop" : "capture";
      const dir = join(scratch, `run-${how.name ?? `${kind}-${scenario}`}`);
      mkdirSync(dir);
      const run = probe(harness(`${kind}-${scenario}`, { capture: scenario, loop: how.loop }), {
        dir,
        stderr: how.stderr,
      });
      expect(readdirSync(dir)).toEqual([]);
      return run;
    }
    const fields = (bit: 0 | 1) =>
      new RegExp(
        `^nonzero_frames=${bit}\\nidentifier=${HARNESS_IDENTIFIER.replaceAll(".", "\\.")}\\ncdhash=([0-9a-f]{40})\\nteamid=none\\nrequirement=cdhash H"\\1"\\n$`,
      );

    it("prints nonzero_frames=1 when a delivered buffer holds a nonzero sample, and no sample bytes on stdout, stderr or in its working directory", () => {
      const run = capture("nonzero");
      expect(run.stdout).toMatch(fields(1));
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
    });

    it("asks the input queue for 16 kHz mono 16-bit signed integer PCM with the 2 s watchdog armed, and the run loop for 1 s in total", () => {
      const run = capture("nonzero", { name: "nonzero-record" });
      expect(run.status).toBe(0);
      // flags 12: kLinearPCMFormatFlagIsSignedInteger (4) | kLinearPCMFormatFlagIsPacked (8)
      expect(readFileSync(join(scratch, "harness-capture-nonzero", "record"), "utf8")).toBe(
        "rate=16000 format=lpcm flags=12 bits=16 channels=1 frame_bytes=2 packet_frames=1 packet_bytes=2 alarm=2\n" +
          "run=1.000000\n",
      );
    });

    it("prints nonzero_frames=0 when every delivered buffer is silent", () => {
      const run = capture("silent");
      expect(run.stdout).toMatch(fields(0));
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
    });

    it.each(["open-fails", "allocate-fails", "enqueue-fails", "start-fails"] as const)(
      "reports the capture failed (70) when the %s",
      (scenario) => {
        expectRefused(capture(scenario), "CAPTURE_FAILED", 70);
      },
    );

    it("ends a run loop that never delivers with the watchdog's code (72)", () => {
      const run = capture("no-delivery");
      expect(run.stderr).toBe("");
      expect(run.stdout).toBe("");
      expect(run.status).toBe(72);
      expect(run.seconds).toBeGreaterThanOrEqual(1.9);
      expect(run.seconds).toBeLessThan(2.9);
    }, 20_000);

    it("ends a run loop that never delivers with 72 within the same bound when stderr is a full pipe nobody reads", () => {
      const run = capture("no-delivery", { name: "no-delivery-full-stderr", stderr: "full" });
      expect(run.filled).toBeGreaterThanOrEqual(16_384);
      expect(run.stdout).toBe("");
      expect(run.status).toBe(72);
      expect(run.seconds).toBeGreaterThanOrEqual(1.9);
      expect(run.seconds).toBeLessThan(2.9);
    }, 20_000);

    /** The real-loop harness's record: buffers delivered and real seconds from start to stop. */
    function realLoopRecord(scenario: Scenario): { delivered: number; elapsed: number } {
      const text = readFileSync(join(scratch, `harness-real-loop-${scenario}`, "record"), "utf8");
      const match = /^delivered=(\d+) elapsed=(\d+\.\d{3})\n$/.exec(text);
      expect(match, text).not.toBeNull();
      return { delivered: Number(match?.[1]), elapsed: Number(match?.[2]) };
    }

    it.each([
      ["nonzero", 1],
      ["silent", 0],
    ] as const)(
      "on the real run loop and clock, captures for about 1 s from buffers a run-loop timer delivers in the capture's mode (%s: nonzero_frames=%d)",
      (scenario, bit) => {
        const run = capture(scenario, { loop: "real" });
        expect(run.stdout).toMatch(fields(bit));
        expect(run.stderr).toBe("");
        expect(run.status).toBe(0);
        const { delivered, elapsed } = realLoopRecord(scenario);
        // The timer asks for 0.1 s; macOS may coalesce it (5 or 6 a second, measured).
        expect(delivered).toBeGreaterThanOrEqual(2);
        expect(delivered).toBeLessThanOrEqual(11);
        expect(elapsed).toBeGreaterThanOrEqual(0.9);
        expect(elapsed).toBeLessThan(1.5);
      },
      20_000,
    );

    it("the real-loop harness imports the run loop, its timer and the clock, and no audio queue function", () => {
      const realImports = imports(
        harness("real-loop-nonzero", { capture: "nonzero", loop: "real" }),
      );
      expect(realImports).toEqual(
        expect.arrayContaining([
          "_CFRunLoopRunInMode",
          "_CFAbsoluteTimeGetCurrent",
          "_CFRunLoopTimerCreate",
          "_SecCodeCopySelf",
        ]),
      );
      expect(realImports.filter((symbol) => symbol.startsWith("_AudioQueue"))).toEqual([]);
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
