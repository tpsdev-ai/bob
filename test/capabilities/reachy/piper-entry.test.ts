// bob#356 Piper packaging — the entry script installed as $PIPER_DIR/piper and
// the sidecar's synthesis call. Linux-runnable: a stub `piper` package stands in
// for piper-tts on the entry's own sys.path, and the stand-in entry
// (voice-output-fakes.ts) stands in for Piper in the sidecar test.
import { afterAll, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installVoiceFakes } from "./voice-output-fakes.js";

const REPO = join(import.meta.dirname, "..", "..", "..");
const ENTRY = join(REPO, "sidecar", "reachy-voice", "piper-entry.py");
const SIDECAR = join(REPO, "sidecar", "reachy-voice", "sidecar.py");
const USAGE = "usage: piper --model MODEL (MODEL an absolute path)\n";

const scratch: string[] = [];
const procs: ChildProcess[] = [];
afterAll(() => {
  for (const p of procs) p.kill();
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

function python(): string {
  return spawnSync(
    "python3",
    ["-I", "-c", "import os,sys;print(os.path.realpath(sys.executable))"],
    { encoding: "utf8" },
  ).stdout.trim();
}

/** The stub piper-tts package. Importing it records the cwd and whether fd 1
 *  is fd 2's file in $PIPER_IMPORTED; synthesize() records what the entry
 *  called (load and synthesize arguments, cwd, isolated flag, interpreter,
 *  `sys.path[0]`) in $PIPER_OBS, prints a line of its own, and yields two
 *  chunks ($PIPER_STUB_WIDTH sets their sample width, default 2). */
const STUB = `
import json, os, sys

with open(os.environ["PIPER_IMPORTED"], "w", encoding="utf-8") as mark:
    json.dump({"cwd": os.getcwd(), "stdoutIsStderr": os.path.sameopenfile(1, 2)}, mark)

class _Chunk:
    def __init__(self, data):
        self.audio_int16_bytes = data
        self.sample_width = int(os.environ.get("PIPER_STUB_WIDTH", "2"))
        self.sample_channels = 1
        self.sample_rate = 16000

class PiperVoice:
    @staticmethod
    def load(model_path, config_path=None, **kwargs):
        voice = PiperVoice()
        voice.loaded = [model_path, config_path, sorted(kwargs)]
        return voice

    def synthesize(self, text, syn_config=None, **kwargs):
        with open(os.environ["PIPER_OBS"], "w", encoding="utf-8") as obs:
            json.dump({
                "load": self.loaded,
                "synthesize": [text, syn_config, sorted(kwargs)],
                "cwd": os.getcwd(),
                "isolated": sys.flags.isolated,
                "executable": os.path.realpath(sys.executable),
                "path0": sys.path[0],
            }, obs)
        print("a library's own output")
        yield _Chunk(b"\\x01\\x00\\x02\\x00")
        yield _Chunk(b"\\x03\\x00")
`;

function layout() {
  const base = mkdtempSync(join(tmpdir(), "rv-piper-"));
  scratch.push(base);
  // The entry runs from its install directory, beside the lib it puts on
  // sys.path: a copy here, as RUNBOOK step 3 installs it at $PIPER_DIR/piper.
  copyFileSync(ENTRY, join(base, "piper"));
  mkdirSync(join(base, "lib", "piper"), { recursive: true });
  writeFileSync(join(base, "lib", "piper", "__init__.py"), STUB);
  const work = join(base, "work");
  mkdirSync(work, { mode: 0o700 });
  chmodSync(work, 0o700);
  return {
    base,
    entry: join(base, "piper"),
    model: join(base, "voice.onnx"),
    work,
    obs: join(base, "obs.json"),
    imported: join(base, "imported.json"),
  };
}

type Layout = ReturnType<typeof layout>;

function entryEnv(l: Layout, env: Record<string, string | undefined>) {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries({
    ...process.env,
    HOME: l.work,
    PIPER_OBS: l.obs,
    PIPER_IMPORTED: l.imported,
    ...env,
  })) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function runEntry(l: Layout, args: string[], env: Record<string, string | undefined> = {}) {
  const r = spawnSync(python(), ["-I", l.entry, ...args], {
    input: "hello",
    env: entryEnv(l, env),
    timeout: 30_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr.toString("utf8") };
}

/** Runs the entry in this process, under an isolated interpreter, and prints
 *  its cwd before and after main, then exits with the entry's status. */
const IN_PROCESS = `
import os, sys
path = sys.argv[1]
ns = {"__name__": "entry", "__file__": path}
with open(path, "rb") as fh:
    exec(compile(fh.read(), path, "exec"), ns)
before = os.getcwd()
status = ns["main"](sys.argv[2:])
sys.stdout.write(before + "\\n" + os.getcwd() + "\\n")
raise SystemExit(status)
`;

function runEntryInProcess(
  l: Layout,
  args: string[],
  env: Record<string, string | undefined> = {},
) {
  return spawnSync(python(), ["-I", "-c", IN_PROCESS, l.entry, ...args], {
    cwd: l.base,
    input: "hello",
    encoding: "utf8",
    env: entryEnv(l, env),
    timeout: 30_000,
  });
}

describe("bob#356 — the installed Piper entry script", () => {
  it("accepts exactly --model M: PiperVoice.load(M) and synthesize(text) from HOME, lib first on sys.path; stdout is only the chunks' audio_int16_bytes; no file", () => {
    const l = layout();
    const r = runEntry(l, ["--model", l.model]);
    expect(r.status, r.stderr).toBe(0);
    expect([...r.stdout]).toEqual([1, 0, 2, 0, 3, 0]);
    // The library's own print went to stderr, not into the PCM.
    expect(r.stderr).toContain("a library's own output");
    const seen = JSON.parse(readFileSync(l.obs, "utf8"));
    expect(seen.load).toEqual([l.model, null, []]);
    expect(seen.synthesize).toEqual(["hello", null, []]);
    expect(seen.cwd).toBe(realpathSync(l.work));
    // Recorded at import: the chdir and the stdout move precede it.
    expect(JSON.parse(readFileSync(l.imported, "utf8"))).toEqual({
      cwd: realpathSync(l.work),
      stdoutIsStderr: true,
    });
    // The entry puts its own realpath's lib on sys.path, so this is resolved too.
    expect(seen.path0).toBe(join(realpathSync(l.base), "lib"));
    expect(seen.isolated).toBe(1);
    expect(seen.executable).toBe(python());
    expect(readdirSync(l.work)).toEqual([]);
  }, 30_000);

  it("refuses a chunk that is not 16-bit mono: exit 3, nothing on stdout", () => {
    const l = layout();
    const r = runEntry(l, ["--model", l.model], { PIPER_STUB_WIDTH: "4" });
    expect(r.status).toBe(3);
    expect(r.stdout.length).toBe(0);
    expect(r.stderr).toContain("piper: a chunk is not 16-bit mono");
  }, 30_000);

  it("refuses --output_file, the earlier shape, before importing piper and without creating that file", () => {
    const l = layout();
    const out = join(l.work, "speech.wav");
    const r = runEntry(l, ["--model", l.model, "--output_file", out]);
    expect(r.status).toBe(2);
    expect(r.stderr).toBe(USAGE);
    expect(r.stdout.length).toBe(0);
    expect(existsSync(l.imported)).toBe(false);
    expect(readdirSync(l.work)).toEqual([]);
  }, 30_000);

  it.each([
    ["no argument", () => []],
    ["a missing value", () => ["--model"]],
    ["a relative model", () => ["--model", "voice.onnx"]],
    ["only --output_file", (m: string) => ["--output_file", `${m}.wav`]],
    ["an extra trailing argument", (m: string) => ["--model", m, "extra"]],
    ["the = form", (m: string) => [`--model=${m}`]],
    ["an abbreviated flag", (m: string) => ["--mod", m]],
    ["another case", (m: string) => ["--Model", m]],
    ["a duplicated flag", (m: string) => ["--model", m, "--model", m]],
  ])(
    "refuses %s: exit 2 with the usage line, piper never imported, cwd unchanged",
    (_, argv: (m: string) => string[]) => {
      const l = layout();
      const r = runEntryInProcess(l, argv(l.model));
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toBe(USAGE);
      expect(existsSync(l.imported)).toBe(false);
      const [before, after] = r.stdout.trim().split("\n");
      expect(before).toBe(realpathSync(l.base));
      expect(after).toBe(before);
    },
    30_000,
  );

  it.each([
    ["a relative HOME", "work"],
    ["no HOME", undefined],
  ])(
    "refuses %s: exit 2, piper never imported, cwd unchanged",
    (_, home) => {
      const l = layout();
      const r = runEntryInProcess(l, ["--model", l.model], { HOME: home });
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toBe("piper: HOME must be an absolute path\n");
      expect(existsSync(l.imported)).toBe(false);
      const [before, after] = r.stdout.trim().split("\n");
      expect(before).toBe(realpathSync(l.base));
      expect(after).toBe(before);
    },
    30_000,
  );
});

describe("bob#356 — the sidecar's synthesis call", () => {
  it("runs the entry under its own interpreter with exactly --model M, from the work directory as cwd and HOME", async () => {
    const py = python();
    const base = mkdtempSync(join(tmpdir(), "rv-piper-sidecar-"));
    scratch.push(base);
    const tts = join(base, "tts");
    mkdirSync(tts, { mode: 0o755 });
    const { sha } = installVoiceFakes(tts);
    const work = join(base, "work");
    mkdirSync(work, { mode: 0o700 });
    chmodSync(work, 0o700);
    const sock = join(base, "s.sock");
    const proc = spawn(
      py,
      [
        "-I",
        SIDECAR,
        "--socket",
        sock,
        "--work-dir",
        work,
        "--piper",
        join(tts, "piper"),
        "--piper-model",
        join(tts, "model.onnx"),
        "--piper-model-sha256",
        sha,
        "--device-mute",
        "absent",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    procs.push(proc);
    let log = "";
    proc.stderr?.on("data", (b: Buffer) => {
      log += b.toString();
    });
    const until = Date.now() + 10_000;
    while (!log.includes("listening")) {
      if (Date.now() > until) throw new Error(`the sidecar never listened: ${log}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    const conn = createConnection(sock);
    await new Promise<void>((resolve, reject) => {
      conn.once("error", reject);
      conn.once("connect", resolve);
    });
    conn.write(
      `${JSON.stringify({ command: "configure", args: { protocol: "reachy-voice/2", wakeName: "jarvis", generation: 1, capture: false } })}\n`,
    );
    conn.write(
      `${JSON.stringify({ command: "say", args: { text: "hello", playbackId: "play_1" } })}\n`,
    );
    const spoken = Date.now() + 10_000;
    while (!log.includes("say.spoken")) {
      if (Date.now() > spoken) throw new Error(`no playback: ${log}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    conn.destroy();
    const seen = readFileSync(join(tts, "piper-obs.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(seen).toEqual([
      {
        argv: ["--model", join(tts, "model.onnx")],
        cwd: realpathSync(work),
        home: work,
        isolated: 1,
        executable: py,
        homeEntries: [],
      },
    ]);
  }, 30_000);
});
