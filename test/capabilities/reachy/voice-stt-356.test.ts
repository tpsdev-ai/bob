// bob#356 V2b slice 1b: proofs for the speech-to-text program (stt.c), its
// build script's refusals and its profile (reachy-stt.sb), run by the macOS CI
// job (.github/workflows/voice-launcher.yml, "macos-launcher"), opt-in elsewhere.
//
//   BOB_STT_PROOFS=1      runs this file. It needs BOB_STT_PROGRAM, the
//                         program that build-stt.sh built, BOB_STT_MODEL, a
//                         whisper.cpp model file for English, and
//                         BOB_STT_SOURCE, a clean checkout of whisper.cpp at
//                         the commit that build-stt.sh names.
//   BOB_LAUNCHD_PROOFS=1  in addition, bootstraps the job that launch.py derives,
//                         for copies of the files and under temporary labels,
//                         into this account's GUI domain and boots each out
//                         afterwards. Without a GUI session it FAILS with
//                         NO_GUI_SESSION.
//
// The speech comes from /usr/bin/say, which writes it to a file here. Nothing
// plays sound and nothing opens a microphone.

import { afterAll, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const DARWIN = process.platform === "darwin";
const PROOFS = DARWIN && process.env.BOB_STT_PROOFS === "1";
const LAUNCHD_PROOFS = PROOFS && process.env.BOB_LAUNCHD_PROOFS === "1";
const ROOT = realpathSync(join(import.meta.dirname, "../../.."));
const DIR = join(ROOT, "sidecar/reachy-voice");
const BUILD = join(DIR, "build-stt.sh");
const PROFILE = join(DIR, "reachy-stt.sb");
const MAX_SOUND = 544_000;
const PROOF_TIMEOUT = 60_000;
// stt.c's exit codes, written out: a changed number fails here.
const CODE = {
  ok: 0,
  usage: 10,
  setup: 11,
  read: 12,
  empty: 13,
  tooLong: 14,
  odd: 15,
  model: 16,
  whisper: 17,
  textLong: 18,
  write: 19,
  deadline: 20,
};

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rv-stt-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The real path of what the environment variable names. */
function required(name: "BOB_STT_PROGRAM" | "BOB_STT_MODEL" | "BOB_STT_SOURCE"): string {
  const path = process.env[name];
  if (!path) throw new Error(`BOB_STT_PROOFS=1 needs ${name}`);
  return realpathSync(path);
}
const program = () => required("BOB_STT_PROGRAM");
const model = () => required("BOB_STT_MODEL");

let speech: Buffer | undefined;
/** "Hey Jarvis, what is the weather in Berlin tomorrow?" as 16 kHz s16le mono. */
function sentence(): Buffer {
  if (!speech) {
    const file = join(scratch, "sentence.wav");
    const said = spawnSync(
      "/usr/bin/say",
      [
        "-o",
        file,
        "--data-format=LEI16@16000",
        "Hey Jarvis, what is the weather in Berlin tomorrow?",
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(said.status, said.stderr).toBe(0);
    const wav = readFileSync(file);
    // The chunks of a WAV file: a name, a length, that many bytes, even-padded.
    for (let at = 12; at + 8 <= wav.length; ) {
      const size = wav.readUInt32LE(at + 4);
      if (wav.toString("latin1", at, at + 4) === "data") {
        speech = wav.subarray(at + 8, at + 8 + size);
      }
      at += 8 + size + (size % 2);
    }
  }
  if (!speech?.length) throw new Error("say wrote no sound");
  return speech;
}

/** The sentence again and again, `size` bytes of it. */
function longSpeech(size: number): Buffer {
  return Buffer.alloc(size, sentence());
}

function run(sound: Buffer, args = [model()], command = [program()]) {
  const result = spawnSync(command[0], [...command.slice(1), ...args], {
    input: sound,
    timeout: 30_000,
  });
  return {
    status: result.status,
    text: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function compile(source: string, output: string, flags: string[] = []) {
  const cc = spawnSync(
    "/usr/bin/xcrun",
    ["clang", "-std=c11", "-Wall", "-Wextra", "-Werror", ...flags, "-o", output, source],
    { encoding: "utf8" },
  );
  expect(cc.status, cc.stderr).toBe(0);
  return output;
}

describe.skipIf(!PROOFS)("bob#356 V2b 1b — the speech-to-text program (BOB_STT_PROOFS)", () => {
  it(
    "turns a sentence into text with its key words, and writes nothing on stderr",
    () => {
      const result = run(sentence());
      expect(result.status).toBe(CODE.ok);
      expect(result.text).toMatch(/weather/i);
      expect(result.text).toMatch(/berlin/i);
      expect(result.text.indexOf("\0")).toBe(result.text.length - 1);
      expect(result.stderr).toBe("");
    },
    PROOF_TIMEOUT,
  );

  it(
    "takes exactly 544,000 bytes of sound",
    () => {
      const result = run(longSpeech(MAX_SOUND));
      expect(result.status).toBe(CODE.ok);
      expect(result.text).toMatch(/weather/i);
      expect(result.stderr).toBe("");
    },
    PROOF_TIMEOUT,
  );

  it.each([
    ["one byte too many", MAX_SOUND + 1, CODE.tooLong],
    ["one sample too many", MAX_SOUND + 2, CODE.tooLong],
    ["an odd number of bytes", 32_001, CODE.odd],
    ["no sound", 0, CODE.empty],
  ])(
    "refuses %s with its own code and no text",
    (_name, size, code) => {
      expect(run(longSpeech(size))).toEqual({ status: code, text: "", stderr: "" });
    },
    PROOF_TIMEOUT,
  );

  it("refuses any number of arguments but one", () => {
    for (const args of [[], [model(), model()]]) {
      expect(run(sentence(), args)).toEqual({ status: CODE.usage, text: "", stderr: "" });
    }
  });

  it("refuses a missing model and a file that is no model, and survives a damaged one", () => {
    const noModel = join(scratch, "no-model.bin");
    writeFileSync(noModel, "this is no model\n".repeat(4096));
    for (const path of [join(scratch, "missing.bin"), noModel]) {
      expect(run(sentence(), [path]), path).toEqual({ status: CODE.model, text: "", stderr: "" });
    }
    // whisper.cpp aborts on this one; the program still ends with a code.
    const cut = join(scratch, "cut-model.bin");
    writeFileSync(cut, readFileSync(model()).subarray(0, 1000));
    expect(run(sentence(), [cut])).toEqual({ status: CODE.whisper, text: "", stderr: "" });
  });

  it("ends with its own code when stdin cannot be read", () => {
    const folder = openSync(scratch, "r");
    try {
      const result = spawnSync(program(), [model()], { stdio: [folder, "pipe", "pipe"] });
      expect(result.status).toBe(CODE.read);
      expect(result.stdout.toString()).toBe("");
    } finally {
      closeSync(folder);
    }
  });

  // stdout is a datagram socket, where each write() arrives as one message; then
  // a pipe whose reader has gone.
  it(
    "writes the text and its NUL with one write, and ends with its own code when nobody reads it",
    () => {
      const sound = join(scratch, "sentence.pcm");
      writeFileSync(sound, sentence());
      const code = `
import json, os, socket, subprocess, sys
program, model, sound = sys.argv[1:]
ours, theirs = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)
first = subprocess.run([program, model], stdin=open(sound, "rb"), stdout=theirs, timeout=30)
ours.setblocking(False)
messages = []
while True:
    try:
        messages.append(ours.recv(65536).decode())
    except BlockingIOError:
        break
reader, writer = os.pipe()
os.close(reader)
second = subprocess.run([program, model], stdin=open(sound, "rb"), stdout=writer, timeout=30)
print(json.dumps({"first": first.returncode, "messages": messages, "second": second.returncode}))
`;
      const result = spawnSync("/usr/bin/python3", ["-I", "-c", code, program(), model(), sound], {
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      const seen = JSON.parse(result.stdout);
      expect(seen.first).toBe(CODE.ok);
      expect(seen.messages).toHaveLength(1);
      expect(seen.messages[0]).toMatch(/weather.*berlin/i);
      expect(seen.messages[0].endsWith("\0")).toBe(true);
      expect(seen.second).toBe(CODE.write);
    },
    PROOF_TIMEOUT,
  );
});

// Starts argv[1:] with SIGALRM ignored and blocked, as a parent could leave it.
const DEAF = `
import os, signal, sys
signal.signal(signal.SIGALRM, signal.SIG_IGN)
signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})
os.execv(sys.argv[1], sys.argv[1:])
`;

describe.skipIf(!PROOFS)("bob#356 V2b 1b — the program's five seconds", () => {
  it("ends about 5 s after its start while stdin stays open, also when its parent ignored and blocked the alarm", async () => {
    const started = Date.now();
    const open = [
      [program(), model()],
      ["/usr/bin/python3", "-I", "-c", DEAF, program(), model()],
    ].map(([command, ...args]) => spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] }));
    try {
      const ends = await Promise.all(
        open.map(async (child) => {
          let output = "";
          for (const stream of [child.stdout, child.stderr]) {
            stream.on("data", (chunk) => {
              output += chunk;
            });
          }
          child.stdin.write(sentence());
          const code = await new Promise((resolve) => child.on("exit", resolve));
          return { code, output, seconds: (Date.now() - started) / 1000 };
        }),
      );
      for (const { code, output, seconds } of ends) {
        expect(code).toBe(CODE.deadline);
        expect(output).toBe("");
        expect(seconds).toBeGreaterThan(4);
        expect(seconds).toBeLessThan(7);
      }
    } finally {
      for (const child of open) child.kill("SIGKILL");
    }
  }, 20_000);
});

// ─── stt.c over a stand-in for whisper.cpp ─────────────────────────────────
//
// For a text of a chosen length, a call that hangs and the state of the process
// at its end. The harness includes stt.c and replaces _exit, to report on fd 3:
// one write of numbers, because a signal handler can be what ends the process.
// It also counts the calls of write, notes the seconds asked of alarm and where stderr went before
// setrlimit, and can let a setup step fail or write stop early.

const STAND_IN_HEADER = `#include <stdbool.h>
#include <stddef.h>
enum ggml_log_level { GGML_LOG_LEVEL_INFO = 2 };
typedef void (*ggml_log_callback)(enum ggml_log_level, const char *, void *);
enum whisper_sampling_strategy { WHISPER_SAMPLING_GREEDY, WHISPER_SAMPLING_BEAM_SEARCH };
struct whisper_context;
struct whisper_context_params { bool use_gpu; };
struct whisper_full_params {
    enum whisper_sampling_strategy strategy;
    int n_threads;
    const char *language;
    bool no_context, no_timestamps, single_segment;
    bool print_progress, print_realtime, print_timestamps, print_special;
};
void whisper_log_set(ggml_log_callback, void *);
struct whisper_context_params whisper_context_default_params(void);
struct whisper_context *whisper_init_from_file_with_params(const char *, struct whisper_context_params);
struct whisper_full_params whisper_full_default_params(enum whisper_sampling_strategy);
int whisper_full(struct whisper_context *, struct whisper_full_params, const float *, int);
int whisper_full_n_segments(struct whisper_context *);
const char *whisper_full_get_segment_text(struct whisper_context *, int);
`;
// STAND_IN is the number of text bytes to give, in two parts, or "hang", "abort" or "fail".
// "hang-worker" and "abort-worker" do it with the signal in another thread. "no-limit",
// "no-alarm", "no-abort", "no-pipe", "no-mask" and "no-cores": that setup step fails. "short": a text of 20 bytes, of which stdout takes all, but not the NUL.
const HARNESS = `#define _DARWIN_C_SOURCE
#include <pthread.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>
_Noreturn void harness_exit(int);
static int writes = 0, silent_first = 0;
static unsigned int asked = 0;
static int mode(const char *name) { return strcmp(getenv("STAND_IN"), name) == 0; }
static int silent(void) {
    struct stat err, null;
    return fstat(STDERR_FILENO, &err) == 0 && stat("/dev/null", &null) == 0 && S_ISCHR(err.st_mode) &&
           err.st_rdev == null.st_rdev;
}
static int harness_setrlimit(int which, const struct rlimit *limit) {
    silent_first = silent();
    return mode("no-limit") ? -1 : setrlimit(which, limit);
}
static int harness_sigaction(int sig, const struct sigaction *to, struct sigaction *from) {
    return mode(sig == SIGALRM ? "no-alarm" : "no-abort") ? -1 : sigaction(sig, to, from);
}
static void (*harness_signal(int sig, void (*to)(int)))(int) {
    return mode("no-pipe") ? SIG_ERR : signal(sig, to);
}
static int harness_sigprocmask(int how, const sigset_t *to, sigset_t *from) {
    return mode("no-mask") ? -1 : sigprocmask(how, to, from);
}
static long harness_sysconf(int name) { return mode("no-cores") ? -1 : sysconf(name); }
static unsigned int harness_alarm(unsigned int seconds) {
    asked = seconds;
    return alarm(seconds);
}
static ssize_t harness_write(int to, const void *from, size_t size) {
    writes++;
    return write(to, from, mode("short") ? size - 1 : size);
}
#define main stt_main
#define _exit harness_exit
#define setrlimit harness_setrlimit
#define write harness_write
/* With their arguments, so that struct sigaction keeps its name. */
#define sigaction(sig, to, from) harness_sigaction(sig, to, from)
#define signal(sig, to) harness_signal(sig, to)
#define sigprocmask(how, to, from) harness_sigprocmask(how, to, from)
#define sysconf(name) harness_sysconf(name)
#define alarm(seconds) harness_alarm(seconds)
#include ${JSON.stringify(join(DIR, "stt.c"))}
#undef main
#undef _exit
#undef setrlimit
#undef write
#undef sigaction
#undef signal
#undef sigprocmask
#undef sysconf
#undef alarm
static ggml_log_callback logger;
static struct whisper_full_params used;
static int gpu = -1, given = -1, held = 0, english = 0;
static float first[3];
static pthread_t main_thread;
static char part[2][8192];
static int zero(const void *from, size_t size) {
    for (size_t i = 0; i < size; i++)
        if (((const unsigned char *)from)[i] != 0) return 0;
    return 1;
}
void harness_exit(int code) {
    struct rlimit core;
    getrlimit(RLIMIT_CORE, &core);
    int wiped = zero(sound, sizeof sound) && zero(samples, sizeof samples) && zero(text, sizeof text);
    const float report[] = {
        (float)silent(), (float)(core.rlim_cur + core.rlim_max),
        (float)alarm(0), logger != NULL, (float)held, (float)wiped, !pthread_equal(pthread_self(), main_thread),
        (float)gpu, (float)given, used.strategy == WHISPER_SAMPLING_GREEDY, (float)used.n_threads, (float)english,
        first[0], first[1], first[2], used.no_context, used.no_timestamps, used.single_segment,
        used.print_progress, used.print_realtime, used.print_timestamps, used.print_special,
        (float)writes, (float)silent_first, (float)asked,
    };
    if (write(3, report, sizeof report) != (ssize_t)sizeof report) _Exit(99);
    _Exit(code);
}
void whisper_log_set(ggml_log_callback callback, void *data) { (void)data; logger = callback; }
struct whisper_context_params whisper_context_default_params(void) {
    return (struct whisper_context_params){true};
}
struct whisper_context *whisper_init_from_file_with_params(const char *path, struct whisper_context_params p) {
    gpu = p.use_gpu;
    return (struct whisper_context *)(strcmp(path, "none") == 0 ? NULL : part);
}
struct whisper_full_params whisper_full_default_params(enum whisper_sampling_strategy strategy) {
    return (struct whisper_full_params){strategy, 0, "auto", false, false, false, true, true, true, true};
}
static sigset_t deadline;
static void *worker(void *failed) {
    if (pthread_sigmask(SIG_UNBLOCK, &deadline, NULL) != 0) return failed;
    if (mode("abort-worker")) abort();
    for (;;) pause();
}
int whisper_full(struct whisper_context *w, struct whisper_full_params p, const float *pcm, int count) {
    (void)w;
    used = p;
    english = strcmp(p.language, "en") == 0;
    given = count;
    for (int i = 0; i < 3 && i < count; i++) first[i] = pcm[i];
    /* The three buffers hold something now, so that finding them empty later counts. */
    memset(text, 1, 1);
    held = !zero(sound, sizeof sound) && !zero(samples, sizeof samples) && !zero(text, sizeof text);
    const char *wanted = getenv("STAND_IN");
    if (strstr(wanted, "-worker") != NULL) {
        /* Blocked here before the worker starts, and open in the worker: only it takes the alarm. */
        pthread_t other;
        sigemptyset(&deadline);
        sigaddset(&deadline, SIGALRM);
        if (pthread_sigmask(SIG_BLOCK, &deadline, NULL) != 0) return 1;
        if (pthread_create(&other, NULL, worker, NULL) != 0) return 1;
        pthread_join(other, NULL);
        return 1;
    }
    if (mode("hang")) for (;;) pause();
    if (mode("abort")) abort();
    if (mode("fail")) return 1;
    int size = mode("short") ? 20 : atoi(wanted);
    if (size > 0) { memset(part[0], 'a', (size_t)size - 1); part[1][0] = 'b'; }
    return 0;
}
int whisper_full_n_segments(struct whisper_context *w) { (void)w; return 2; }
const char *whisper_full_get_segment_text(struct whisper_context *w, int i) { (void)w; return part[i]; }
int main(int argc, char **argv) {
    main_thread = pthread_self();
    return stt_main(argc, argv);
}
`;

let harness: string | undefined;
function harnessed(): string {
  if (!harness) {
    const dir = join(scratch, "stand-in");
    mkdirSync(dir);
    writeFileSync(join(dir, "whisper.h"), STAND_IN_HEADER);
    writeFileSync(join(dir, "harness.c"), HARNESS);
    harness = compile(join(dir, "harness.c"), join(dir, "harness"), ["-I", dir]);
  }
  return harness;
}
// Three samples: the lowest, the highest and one in between.
const THREE = Buffer.from([0x00, 0x80, 0xff, 0x7f, 0x00, 0x40]);
function standIn(mode: string, args = ["model"], sound = THREE) {
  const command = harnessed();
  const report = openSync(join(scratch, "stand-in/report"), "w+");
  const result = spawnSync(command, args, {
    input: sound,
    env: { STAND_IN: mode },
    stdio: ["pipe", "pipe", "pipe", report],
    timeout: 30_000,
  });
  const bytes = Buffer.alloc(200); // twice what the harness writes
  const length = readSync(report, bytes, 0, bytes.length, 0);
  closeSync(report);
  return {
    status: result.status,
    text: result.stdout.toString(),
    report: decoded(bytes.subarray(0, length)),
  };
}

/** The harness's numbers by name. */
function decoded(report: Buffer) {
  expect(report).toHaveLength(25 * 4);
  const at = (index: number) => report.readFloatLE(index * 4);
  const [nullDevice, core, alarm, log, held, wiped, elsewhere, gpu, given, greedy, threads, en] =
    Array.from({ length: 12 }, (_, index) => at(index));
  return {
    ...{ null: nullDevice, core, alarm, log, held, wiped, elsewhere },
    ...{ gpu, given, greedy, threads, english: en },
    first: [12, 13, 14].map(at),
    on: [15, 16, 17].map(at),
    print: [18, 19, 20, 21].map(at),
    writes: at(22),
    nullAtLimit: at(23),
    asked: at(24),
  };
}

describe.skipIf(!PROOFS)("bob#356 V2b 1b — stt.c over a stand-in for whisper.cpp", () => {
  it("sends stderr to /dev/null first; allows no core dump, sets the alarm and drops the log before it looks at its arguments", () => {
    // The core limit is the step after stderr; here it fails.
    const early = standIn("no-limit");
    expect(early).toMatchObject({ status: CODE.setup, text: "" });
    expect(early.report).toMatchObject({ null: 1, nullAtLimit: 1, asked: 0, log: 0 });
    // Without an argument it ends after these four steps.
    const { status, report } = standIn("1", []);
    expect(status).toBe(CODE.usage);
    expect(report).toMatchObject({ null: 1, core: 0, asked: 5, log: 1, gpu: -1, given: -1 });
    expect(report.alarm).toBeGreaterThan(3);
    expect(report.alarm).toBeLessThanOrEqual(5);
  });

  it.each(["no-alarm", "no-abort", "no-pipe", "no-mask", "no-cores"])(
    "ends with the code for a failed setup step, wiped and without a text: %s",
    (step) => {
      const { report, ...end } = standIn(step);
      expect(end).toEqual({ status: CODE.setup, text: "" });
      expect(report).toMatchObject({ null: 1, core: 0, wiped: 1, given: -1 });
    },
  );

  it("gives whisper.cpp the samples and the agreed settings", () => {
    const { status, report } = standIn("1");
    expect(status).toBe(CODE.ok);
    const cores = Number(
      spawnSync("/usr/sbin/sysctl", ["-n", "hw.activecpu"], { encoding: "utf8" }).stdout,
    );
    expect(report).toMatchObject({
      given: 3,
      first: [-1, 32_767 / 32_768, 0.5],
      gpu: 0,
      greedy: 1,
      english: 1,
      on: [1, 1, 1], // no context, no timestamps, one segment
      print: [0, 0, 0, 0],
      threads: Math.min(8, cores),
    });
  });

  it("writes a text of 4,096 bytes and a NUL, and refuses a text of 4,097 without writing any of it", () => {
    const most = standIn("4096");
    expect(most.status).toBe(CODE.ok);
    expect(most.text).toBe(`${"a".repeat(4095)}b\0`);
    const more = standIn("4097");
    expect(more.status).toBe(CODE.textLong);
    expect(more.text).toBe("");
  });

  it("ends with the code for a failed write when stdout takes all but the last byte, and does not write again", () => {
    const short = standIn("short");
    expect(short).toMatchObject({ status: CODE.write, text: `${"a".repeat(19)}b` });
    expect(short.report.writes).toBe(1);
  });

  it("writes only the NUL and ends well when whisper.cpp finds no text", () => {
    expect(standIn("0")).toMatchObject({ status: CODE.ok, text: "\0" });
  });

  it("ends with the code of the step that failed", () => {
    expect(standIn("1", ["none"])).toMatchObject({ status: CODE.model, text: "" });
    expect(standIn("fail")).toMatchObject({ status: CODE.whisper, text: "" });
  });

  it(
    "overwrites its sound, samples and text with zeros before it ends, also at the deadline and when whisper.cpp aborts",
    () => {
      // The last number: whether another thread than the first one ended the process.
      for (const [mode, code, elsewhere] of [
        ["20", CODE.ok, 0],
        ["short", CODE.write, 0],
        ["4097", CODE.textLong, 0],
        ["fail", CODE.whisper, 0],
        ["abort", CODE.whisper, 0],
        ["abort-worker", CODE.whisper, 1],
        ["hang", CODE.deadline, 0],
        ["hang-worker", CODE.deadline, 1],
      ] as const) {
        const { status, report } = standIn(mode);
        expect(status, mode).toBe(code);
        expect(report, mode).toMatchObject({ held: 1, wiped: 1, elsewhere });
      }
    },
    PROOF_TIMEOUT,
  );
});

// ─── The profile ───────────────────────────────────────────────────────────

/** The arguments that run `command` under a profile, as the job will. */
function confined(command: string, readable: string, profile = PROFILE): string[] {
  return [
    "/usr/bin/sandbox-exec",
    "-f",
    profile,
    "-D",
    `STT_PROGRAM=${command}`,
    "-D",
    `STT_MODEL=${readable}`,
    command,
  ];
}

// One operation for each run: prints "ok", or "refused" and the errno.
const PROBE = `#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>
static int say(int failed) {
    if (failed) printf("refused %d\\n", errno);
    else puts("ok");
    return 0;
}
int main(int argc, char **argv) {
    if (argc != 3) return 2;
    const char *what = argv[1], *to = argv[2];
    char byte;
    if (strcmp(what, "read") == 0) {
        int fd = open(to, O_RDONLY);
        return say(fd < 0 || read(fd, &byte, 1) != 1);
    }
    if (strcmp(what, "write") == 0) return say(open(to, O_CREAT | O_EXCL | O_WRONLY, 0600) < 0);
    if (strcmp(what, "bind") == 0) {
        struct sockaddr_un at = {.sun_family = AF_UNIX};
        strlcpy(at.sun_path, to, sizeof at.sun_path);
        return say(bind(socket(AF_UNIX, SOCK_STREAM, 0), (void *)&at, sizeof at) != 0);
    }
    if (strcmp(what, "connect") == 0 || strcmp(what, "bind-port") == 0) {
        struct sockaddr_in at = {.sin_family = AF_INET, .sin_port = htons((unsigned short)atoi(to))};
        at.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        int fd = socket(AF_INET, SOCK_STREAM, 0);
        return say((what[0] == 'c' ? connect : bind)(fd, (void *)&at, sizeof at) != 0);
    }
    if (strcmp(what, "start") == 0) {
        char *const args[] = {"echo", "ok", NULL};
        pid_t child;
        errno = posix_spawn(&child, to, NULL, NULL, args, NULL);
        if (errno != 0) return say(1);
        return waitpid(child, NULL, 0) == child ? 0 : 3;
    }
    if (strcmp(what, "become") == 0) {
        execl(to, "echo", "ok", (char *)NULL);
        return say(1);
    }
    return 2;
}
`;
const EPERM = "refused 1\n";

describe.skipIf(!PROOFS)("bob#356 V2b 1b — the program's profile (reachy-stt.sb)", () => {
  it(
    "turns a sentence into text under the profile",
    () => {
      const result = run(sentence(), [model()], confined(program(), model()));
      expect(result.status).toBe(CODE.ok);
      expect(result.text).toMatch(/weather.*berlin/i);
      expect(result.stderr).toBe("");
    },
    PROOF_TIMEOUT,
  );

  it(
    "holds no rule that the sentence does without",
    () => {
      const lines = readFileSync(PROFILE, "utf8").split("\n");
      const rules = lines.filter((line) => /^\((allow|import) /.test(line));
      expect(rules.length).toBeGreaterThan(0);
      for (const rule of rules) {
        const less = join(scratch, "less.sb");
        writeFileSync(less, lines.toSpliced(lines.indexOf(rule), 1).join("\n"));
        const result = run(sentence(), [model()], confined(program(), model(), less));
        expect(result.status, rule).not.toBe(CODE.ok);
        expect(result.text, rule).toBe("");
      }
    },
    PROOF_TIMEOUT,
  );

  it("ends with the setup code when it cannot send its stderr to /dev/null", () => {
    const lines = readFileSync(PROFILE, "utf8").split("\n");
    const without = join(scratch, "no-dev-null.sb");
    writeFileSync(
      without,
      lines.filter((line) => !/^\(allow .*"\/dev\/null"/.test(line)).join("\n"),
    );
    expect(run(sentence(), [model()], confined(program(), model(), without))).toEqual({
      status: CODE.setup,
      text: "",
      stderr: "",
    });
  });

  it(
    "refuses a probe the files, the network and other programs, each of which works without the profile",
    async () => {
      const source = join(scratch, "probe.c");
      writeFileSync(source, PROBE);
      const probe = compile(source, join(scratch, "probe"));
      const readable = join(scratch, "readable");
      writeFileSync(readable, "x");
      const home = mkdtempSync(join(userInfo().homedir, ".bob-stt-proof-"));
      const server = createServer((socket) => socket.destroy());
      try {
        const atHome = join(home, "file");
        writeFileSync(atHome, "x");
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;
        const attempts: [string, (run: string) => string][] = [
          ["write", (run) => join(scratch, `written-${run}`)],
          ["bind", (run) => join(scratch, `${run}.sock`)],
          ["bind-port", () => "0"],
          ["connect", () => String(port)],
          ["start", () => "/bin/echo"],
          ["become", () => "/bin/echo"],
          ["read", () => atHome],
        ];
        for (const [what, target] of attempts) {
          const free = spawnSync(probe, [what, target("free")], { encoding: "utf8" });
          expect(free.stdout, what).toBe("ok\n");
          const [command, ...args] = confined(probe, readable);
          const held = spawnSync(command, [...args, what, target("held")], { encoding: "utf8" });
          expect(held.stdout, what).toBe(EPERM);
        }
        expect(existsSync(join(scratch, "written-held"))).toBe(false);
        // The probe itself works there: it reads the file given as STT_MODEL.
        const [command, ...args] = confined(probe, readable);
        const allowed = spawnSync(command, [...args, "read", readable], { encoding: "utf8" });
        expect(allowed.stdout).toBe("ok\n");
      } finally {
        server.close();
        rmSync(home, { recursive: true, force: true });
      }
    },
    PROOF_TIMEOUT,
  );
});

// ─── The build script's refusals ───────────────────────────────────────────

describe.skipIf(!PROOFS)("bob#356 V2b 1b — build-stt.sh refuses before it builds", () => {
  // A cmake that fails, so that no case here can go on to a build. It notes its
  // environment and its arguments. The script finds no other command on PATH.
  const seen = join(scratch, "cmake-environment");
  const asked = join(scratch, "cmake-arguments");
  function tools(): string {
    const bin = join(scratch, "bin");
    mkdirSync(bin, { recursive: true });
    const notes = `/usr/bin/env >'${seen}'\nprintf '%s\\n' "$@" >'${asked}'`;
    writeFileSync(join(bin, "cmake"), `#!/bin/sh\n${notes}\nexit 1\n`);
    chmodSync(join(bin, "cmake"), 0o755);
    return bin;
  }
  const output = join(scratch, "built");

  it.each([
    ["an output path that is not absolute", ["built"], "BUILD_OUTPUT_NOT_ABSOLUTE"],
    ["an output path that exists", [scratch], "BUILD_OUTPUT_EXISTS"],
    [
      "a source folder whose HEAD is another commit",
      ["--source", ROOT, output],
      "BUILD_SOURCE_OTHER_COMMIT",
    ],
    [
      "a source folder that is not there",
      ["--source", join(scratch, "absent"), output],
      "BUILD_SOURCE_UNREADABLE",
    ],
  ])("refuses %s", (_name, args, code) => {
    const result = spawnSync(BUILD, args, { encoding: "utf8", env: { PATH: tools() } });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`build-stt: ${code}\n`);
    expect(result.stdout).toBe("");
    expect(existsSync(output)).toBe(false);
  });

  it("takes a clean checkout as far as cmake although the caller's settings for git and the compiler say otherwise, and refuses one with a changed, an untracked or an ignored file", () => {
    const folder = join(scratch, "whisper-source");
    cpSync(required("BOB_STT_SOURCE"), folder, { recursive: true });
    const git = (...args: string[]) => {
      const { status, stdout, stderr } = spawnSync("/usr/bin/git", ["-C", folder, ...args], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", GIT_OPTIONAL_LOCKS: "0" },
      });
      expect(status, stderr).toBe(0);
      return stdout;
    };
    const state = () => git("status", "--porcelain", "--ignored", "--untracked-files=all");
    // Settings of the caller that would change what git and the compiler do.
    const settings = join(scratch, "caller.gitconfig");
    writeFileSync(settings, '[url "https://example.invalid/"]\n\tinsteadOf = /\n');
    const caller = {
      ...{ GIT_DIR: join(scratch, "absent"), GIT_INDEX_FILE: join(scratch, "absent-index") },
      ...{ GIT_CONFIG_GLOBAL: settings, GIT_ALLOW_PROTOCOL: "https" },
      ...{ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.bare", GIT_CONFIG_VALUE_0: "true" },
      ...{ CFLAGS: "-DFROM_THE_CALLER", MACOSX_DEPLOYMENT_TARGET: "10.0", SDKROOT: scratch },
    };
    const build = () =>
      spawnSync(BUILD, ["--source", folder, output], {
        encoding: "utf8",
        env: { PATH: tools(), TMPDIR: scratch, ...caller },
      });
    const failed = (code: string) => ({
      status: 1,
      stdout: "",
      stderr: `build-stt: ${code}\n`,
    });
    // The folder's own setting hides untracked files from a plain `git status`.
    git("config", "status.showUntrackedFiles", "no");
    expect(state()).toBe("");
    // A file with the same content and another time: git would note it in the index.
    const readme = join(folder, "README.md");
    utimesSync(readme, 1, 1);
    const index = readFileSync(join(folder, ".git/index"));
    // The stand-in for cmake fails: the clean checkout got past the check.
    expect(build()).toMatchObject(failed("BUILD_CMAKE_FAILED"));
    expect(readFileSync(join(folder, ".git/index")).equals(index)).toBe(true);
    const environment = readFileSync(seen, "utf8")
      .trimEnd()
      .split("\n")
      .filter((line) => !/^(_|PWD|SHLVL|OLDPWD|HOME|TMPDIR)=/.test(line)); // the shell's own, and paths
    expect(environment.sort()).toEqual([
      "GIT_ALLOW_PROTOCOL=file",
      "GIT_CONFIG_GLOBAL=/dev/null",
      "GIT_CONFIG_NOSYSTEM=1",
      "GIT_OPTIONAL_LOCKS=0",
      "LC_ALL=C",
      "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
    ]);

    const before = readFileSync(readme);
    const cases: [string, string][] = [
      [" M README.md\n", readme],
      ["?? added.txt\n", join(folder, "added.txt")],
      ["!! added.o\n", join(folder, "added.o")],
    ];
    for (const [listed, path] of cases) {
      writeFileSync(path, "x");
      expect(state()).toBe(listed);
      expect(build(), listed).toMatchObject(failed("BUILD_SOURCE_NOT_CLEAN"));
      if (path === readme) writeFileSync(path, before);
      else rmSync(path);
    }
    expect(existsSync(output)).toBe(false);
  }, 60_000);

  it("with --source gives git no transport but the local one, from the first command on, and cmake these settings", () => {
    const args = ["-x", BUILD, "--source", required("BOB_STT_SOURCE"), output];
    const env = { PATH: tools(), TMPDIR: scratch };
    const { stderr } = spawnSync("/bin/sh", args, { encoding: "utf8", env });
    // What the shell's trace says of the protocol and of git, in order.
    const order = stderr.split("\n").flatMap((line) => {
      const [, protocol, git] =
        /^\++ (?:(PROTOCOL=.*)|clean \/usr\/bin\/git (?:-C \S+ )?(\S+).*)$/.exec(line) ?? [];
      return protocol ?? git ?? [];
    });
    const git = ["rev-parse", "status", "init", "fetch", "checkout", "rev-parse"];
    expect(order).toEqual(["PROTOCOL=file", ...git, "PROTOCOL=file"]);
    // What clean gives git. The script drops the first command's errors, and with them this line.
    const traced = stderr.split("\n").filter((line) => /\/env -i .* \/usr\/bin\/git /.test(line));
    const given = traced.map((line) => [
      /GIT_ALLOW_PROTOCOL=(\S*)/.exec(line)?.[1],
      / \/usr\/bin\/git (?:-C \S+ )?(\S+)/.exec(line)?.[1],
    ]);
    expect(given).toEqual(git.slice(1).map((command) => ["file", command]));
    const [, tree = "", , build = "", ...settings] = readFileSync(asked, "utf8").split("\n");
    expect(build).toBe(join(tree, "../build"));
    const names = `-ffile-prefix-map='${tree}'=whisper.cpp`;
    expect(settings).toEqual([
      `-DCMAKE_C_FLAGS=${names}`,
      `-DCMAKE_CXX_FLAGS=${names}`,
      "-DCMAKE_BUILD_TYPE=Release",
      "-DBUILD_SHARED_LIBS=OFF",
      "-DGGML_ACCELERATE=ON",
      "-DGGML_BLAS=ON",
      "-DGGML_CCACHE=OFF",
      "-DGGML_METAL=OFF",
      "-DGGML_NATIVE=OFF",
      "-DGGML_OPENMP=OFF",
      "-DWHISPER_BUILD_EXAMPLES=OFF",
      "-DWHISPER_BUILD_SERVER=OFF",
      "-DWHISPER_BUILD_TESTS=OFF",
      "",
    ]);
    expect(existsSync(output)).toBe(false);
  }, 60_000);

  it("prints the usage and exits 2 for a missing argument, one too many and an unknown option", () => {
    for (const args of [[], ["--verify"], ["--source", ROOT], ["--other"], [output, output]]) {
      const result = spawnSync(BUILD, args, { encoding: "utf8", env: { PATH: tools() } });
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.stderr).toBe(
        "usage: build-stt.sh [--source <folder>] <absolute output path>\n       build-stt.sh --verify <program>\n",
      );
    }
    expect(existsSync(output)).toBe(false);
  });

  it("says that cmake is missing", () => {
    const result = spawnSync(BUILD, [output], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("build-stt: BUILD_CMAKE_MISSING\n");
    expect(existsSync(output)).toBe(false);
  });
});

describe.skipIf(!PROOFS)("bob#356 V2b 1b — build-stt.sh --verify reads a program back", () => {
  const verify = (path: string) => {
    const { status, stdout, stderr } = spawnSync(BUILD, ["--verify", path], { encoding: "utf8" });
    return { status, stdout, stderr };
  };
  const refused = (code: string) => ({ status: 1, stdout: "", stderr: `build-stt: ${code}\n` });

  it("prints the sha256 of the built program", () => {
    const sha256 = createHash("sha256").update(readFileSync(program())).digest("hex");
    expect(verify(program())).toEqual({ status: 0, stdout: `sha256=${sha256}\n`, stderr: "" });
  });

  it("refuses a program for another processor, for two, with a library from elsewhere, an object file, a source file, an unreadable and a missing one", () => {
    const source = join(scratch, "small.c");
    writeFileSync(source, "int other(void);\nint main(void) { return 0; }\n");
    const arm = ["-arch", "arm64"];
    const intel = ["-arch", "x86_64"];
    // The same source for arm64 alone passes, so each refusal below is about the difference.
    expect(verify(compile(source, join(scratch, "small"), arm)).status).toBe(0);
    for (const [name, flags] of [
      ["intel", intel],
      ["both", [...arm, ...intel]],
    ] as const) {
      expect(verify(compile(source, join(scratch, name), [...flags])), name).toEqual(
        refused("BUILD_NOT_ARM64"),
      );
    }
    const code = join(scratch, "other.c");
    writeFileSync(code, "int other(void) { return 0; }\n");
    const library = join(scratch, "libother.dylib");
    compile(code, library, [...arm, "-dynamiclib", "-install_name", library]);
    expect(verify(compile(source, join(scratch, "linked"), [...arm, library]))).toEqual(
      refused("BUILD_FOREIGN_LIBRARY"),
    );
    // An object file is for arm64 too, but names no library.
    expect(verify(compile(source, join(scratch, "small.o"), [...arm, "-c"]))).toEqual(
      refused("BUILD_LIBRARIES_UNREADABLE"),
    );
    expect(verify(source)).toEqual(refused("BUILD_NOT_ARM64"));
    expect(verify(join(scratch, "absent"))).toEqual(refused("BUILD_PROGRAM_UNREADABLE"));
    const closed = compile(source, join(scratch, "closed"), arm);
    chmodSync(closed, 0o000);
    expect(verify(closed)).toEqual(refused("BUILD_PROGRAM_UNREADABLE"));
  });
});

// ─── The socket job ────────────────────────────────────────────────────────

// argv: the socket, the program, the sound. Holds two connections open until
// each has its process, then asks on both; then leaves one connection early.
const TALK = `
import json, os, socket, stat, subprocess, sys, time
path, program, sound = sys.argv[1], sys.argv[2], open(sys.argv[3], "rb").read()

def running():
    listing = subprocess.run(["/bin/ps", "-axww", "-o", "pid=,command="], capture_output=True, text=True, check=True).stdout
    rows = [line.split(None, 1) for line in listing.splitlines()]
    return sorted(int(row[0]) for row in rows if len(row) == 2 and row[1].startswith(program + " "))

def wait_for(count):
    until = time.monotonic() + 4
    while len(running()) != count and time.monotonic() < until:
        time.sleep(0.05)
    return running()

def parents(pids):
    return [int(subprocess.run(["/bin/ps", "-o", "ppid=", "-p", str(pid)], capture_output=True, text=True).stdout or 0) for pid in pids]

def connect():
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(15)
    client.connect(path)
    return client

def answer(client):
    client.sendall(sound)
    client.shutdown(socket.SHUT_WR)
    text = b""
    while True:
        part = client.recv(65536)
        if not part:
            return text.decode()
        text += part

info = os.lstat(path)
seen = {"socket": stat.S_ISSOCK(info.st_mode), "mode": stat.S_IMODE(info.st_mode), "before": running()}
pair = [connect(), connect()]
seen["two"] = wait_for(2)
seen["parents"] = parents(seen["two"])
seen["texts"] = [answer(client) for client in pair]
seen["after"] = wait_for(0)
early = connect()
seen["early"] = wait_for(1)
early.sendall(sound)
early.close()
seen["left"] = wait_for(0)
print(json.dumps(seen))
`;

function launchctl(args: string[]) {
  return spawnSync("/bin/launchctl", args, { encoding: "utf8" });
}
// What `launchctl print` exits with for a job that a gui/ domain does not have, as
// launch.py's NOT_LOADED and NO_GUI_SESSION. 0 is a job that is there; any other status,
// or none, does not tell.
const ABSENT: (number | null)[] = [112, 113, 125];

// The job's files, where a copy of launch.py's constants points. launchd may
// not read every volume this repository can lie on, so they are copies.
const AT = {
  INSTALL: join(scratch, "install"),
  STATE: join(scratch, "state"),
  STT_PROGRAM: join(scratch, "stt/reachy-stt"),
  STT_MODEL: join(scratch, "stt/model.bin"),
};
const SOCKET = join(AT.STATE, "run/stt.sock");
let copied = false;
function copies() {
  if (copied) return;
  for (const dir of ["install", "state/run", "stt"]) {
    mkdirSync(join(scratch, dir), { recursive: true });
  }
  copyFileSync(PROFILE, join(AT.INSTALL, "reachy-stt.sb"));
  copyFileSync(program(), AT.STT_PROGRAM);
  chmodSync(AT.STT_PROGRAM, 0o755);
  copyFileSync(model(), AT.STT_MODEL);
  copied = true;
}

/** Runs python code with launch.py loaded as `launch`, its constants set to `at`. */
function withLaunch(at: Record<string, string>, code: string): string {
  const loaded = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
vars(launch).update(json.loads(sys.argv[2]))
${code}`;
  const result = spawnSync(
    "/usr/bin/python3",
    ["-I", "-c", loaded, join(DIR, "launch.py"), JSON.stringify(at)],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

/**
 * Bootstraps the job that launch.py derives for the copies, under a label of its
 * own and from a plist made as the RUNBOOK makes it, and calls `use` with the
 * constants. Then, also after a failure in `use`, it boots the job out and waits
 * until launchd no longer has it. `change` can alter the definition first.
 */
function withJob(
  name: string,
  use: (at: Record<string, string>) => void,
  change: (job: Record<string, unknown>) => void = () => {},
) {
  const uid = process.getuid?.() as number;
  const session = launchctl(["print", `gui/${uid}`]);
  if (session.status !== 0) {
    throw new Error(
      `NO_GUI_SESSION: launchctl print gui/${uid} exited ${session.status}: the socket job proof cannot run (it is not skipped)`,
    );
  }
  copies();
  const label = `dev.tps.test-stt-${name}-${process.pid}`;
  const at = { ...AT, STT_LABEL: label, STT_PLIST: join(scratch, `${label}.plist`) };
  const job = JSON.parse(withLaunch(at, 'launch.main(["--stt"])'));
  change(job);
  const written = spawnSync("/usr/bin/plutil", ["-convert", "xml1", "-o", at.STT_PLIST, "-"], {
    input: JSON.stringify(job),
    encoding: "utf8",
  });
  expect(written.status, written.stderr).toBe(0);
  const service = `gui/${uid}/${label}`;
  const failures: unknown[] = [];
  const attempt = (step: () => void) => {
    try {
      step();
    } catch (error) {
      failures.push(error);
    }
  };
  const loaded = launchctl(["bootstrap", `gui/${uid}`, at.STT_PLIST]);
  attempt(() => {
    expect(loaded.status, loaded.stderr).toBe(0);
    use(at);
  });
  const out = launchctl(["bootout", service]);
  attempt(() => {
    // 36 is EINPROGRESS: the job is still ending, and the wait below sees it go.
    if (loaded.status === 0) expect([0, 36], `bootout: ${out.stderr}`).toContain(out.status);
  });
  // launchd may still be taking the job down when bootout returns.
  let left = launchctl(["print", service]).status;
  for (let i = 0; i < 100 && !ABSENT.includes(left); i++) {
    Bun.sleepSync(50);
    left = launchctl(["print", service]).status;
  }
  attempt(() => expect(ABSENT, `print ${service} after the bootout`).toContain(left));
  if (failures.length > 1) throw new AggregateError(failures, failures.join("\n"));
  if (failures.length === 1) throw failures[0];
}

// Some of what --check does for a loaded job, without its need for root: the
// plist, the program's processor and libraries, this account's domains, the
// socket. It leaves out the place, owner and mode of the program and the model,
// both sha256, the build record, the look at each folder on the way to the socket before
// a bootstrap, and the domains of other accounts. Prints "ok" or a code.
const CHECK_LOADED = `
uid, derived = os.getuid(), launch.stt_spec()
try:
    launch.check_derived(launch.STT_PLIST, launch.read_job(launch.STT_PLIST, launch.STT_LABEL), derived)
    launch.check_stt_build()
    launch.check_domains(launch.STT_LABEL, launch.STT_PLIST, derived["ProgramArguments"], uid, [uid])
    launch.check_stt_socket(uid)
    print("ok")
except launch.LaunchCheckError as error:
    print(error.code)
`;

// The sidecar's own code (argv[1]): sends the sound on stdin to the socket
// argv[2] and prints the text, or the name of the counter, and the sha256 that
// its model_sha256() gives for the model argv[3].
const SIDECAR_ASKS = `
import importlib.util, json, select, sys
spec = importlib.util.spec_from_file_location("sidecar", sys.argv[1])
sidecar = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sidecar)
try:
    asked = sidecar.Transcription(sys.argv[2], bytearray(sys.stdin.buffer.read()))
    text = None
    while text is None:
        select.select([] if asked.sending else [asked.conn], [asked.conn] if asked.sending else [], [], 15)
        text = asked.step(sidecar.Changes(None))  # none of which waits
except sidecar.NoText as error:
    text = "no text: " + str(error)
print(json.dumps([text, sidecar.model_sha256(sys.argv[3])]))
`;

/** Runs SIDECAR_ASKS under reachy-voice.sb, with these parameters beside the first five. */
function sidecarAsks(parameters: Record<string, string>) {
  const python = JSON.parse(
    withLaunch(
      {},
      "print(json.dumps([os.path.realpath(sys.executable), os.path.realpath(sys.base_prefix)]))",
    ),
  );
  const work = join(scratch, "work");
  mkdirSync(work, { recursive: true });
  const all = {
    PYTHON_PREFIX: python[1],
    SIDECAR_DIR: DIR,
    TTS_DIR: work,
    WORK_DIR: work,
    SOCKET: join(work, "voice.sock"),
    ...parameters,
  };
  const result = spawnSync(
    "/usr/bin/sandbox-exec",
    [
      "-f",
      join(DIR, "reachy-voice.sb"),
      ...Object.entries(all).flatMap(([name, value]) => ["-D", `${name}=${value}`]),
      python[0],
      "-I",
      "-c",
      SIDECAR_ASKS,
      join(DIR, "sidecar.py"),
      SOCKET,
      AT.STT_MODEL,
    ],
    { input: sentence(), encoding: "utf8", timeout: 30_000 },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

describe.skipIf(!LAUNCHD_PROOFS)(
  "bob#356 V2b — the speech-to-text job that launch.py derives (BOB_LAUNCHD_PROOFS)",
  () => {
    it(
      "answers two connections with two processes, keeps none for a connection that left early, and passes the check; with the socket's mode changed to 0666 it is refused, and a job loaded after that passes",
      () => {
        withJob("talk", (at) => {
          const sound = join(scratch, "job.pcm");
          writeFileSync(sound, sentence());
          const talk = spawnSync(
            "/usr/bin/python3",
            ["-I", "-c", TALK, SOCKET, AT.STT_PROGRAM, sound],
            { encoding: "utf8", timeout: 60_000 },
          );
          expect(talk.status, talk.stderr).toBe(0);
          const seen = JSON.parse(talk.stdout);
          expect(seen).toMatchObject({
            socket: true,
            mode: 0o600,
            before: [],
            after: [],
            left: [],
          });
          expect(seen.two).toHaveLength(2);
          expect(seen.parents).toEqual([1, 1]); // launchd
          expect(seen.texts).toHaveLength(2);
          for (const text of seen.texts) expect(text).toMatch(/weather.*berlin/i);
          expect(seen.early).toHaveLength(1);
          expect(withLaunch(at, CHECK_LOADED)).toBe("ok\n");
          chmodSync(SOCKET, 0o666);
          expect(withLaunch(at, CHECK_LOADED)).toBe("LAUNCH_STT_SOCKET_MODE\n");
        });
        expect(existsSync(SOCKET)).toBe(true); // launchd left it
        withJob("again", (at) => expect(withLaunch(at, CHECK_LOADED)).toBe("ok\n"));
      },
      PROOF_TIMEOUT,
    );

    it(
      "gives the sidecar's own code its text under the sidecar's profile, which the profile without the two parameters refuses",
      () => {
        withJob("sidecar", () => {
          const sha256 = createHash("sha256").update(readFileSync(AT.STT_MODEL)).digest("hex");
          const [text, hashed] = sidecarAsks({ STT_SOCKET: SOCKET, STT_MODEL: AT.STT_MODEL });
          expect(text).toMatch(/weather.*berlin/i);
          expect(hashed).toBe(sha256);
          // Without the two parameters the profile loads, and allows neither.
          expect(sidecarAsks({})).toEqual(["no text: stt_unreachable", null]);
        });
      },
      PROOF_TIMEOUT,
    );

    it(
      "keeps what sandbox-exec writes to stderr off the connection, where it is without StandardErrorPath",
      () => {
        const ask = `
import socket, sys
client = socket.socket(socket.AF_UNIX)
client.settimeout(15)
client.connect(sys.argv[1])
text = b""
while True:
    part = client.recv(4096)
    if not part:
        break
    text += part
print(text.decode(), end="")
`;
        const failing = (job: Record<string, unknown>) => {
          const args = job.ProgramArguments as string[];
          args[args.indexOf("-f") + 1] = join(AT.INSTALL, "absent.sb");
        };
        const answer = () =>
          spawnSync("/usr/bin/python3", ["-I", "-c", ask, SOCKET], { encoding: "utf8" });
        withJob("quiet", () => expect(answer()).toMatchObject({ status: 0, stdout: "" }), failing);
        withJob(
          "loud",
          () => expect(answer().stdout).toMatch(/^sandbox-exec: .*absent\.sb: /),
          (job) => {
            failing(job);
            delete job.StandardErrorPath;
          },
        );
      },
      PROOF_TIMEOUT,
    );
  },
);
