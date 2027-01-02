// bob#356 — the listening test shows what the sidecar reports; the person
// judges it. The command is driven with a stand-in on a real UNIX socket that
// answers with the generation it was sent.
import { afterAll, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runListeningTest } from "../../../scripts/reachy-listening-test.mjs";
import { installVoiceFakes } from "./voice-output-fakes.js";

const SCRIPT = join(import.meta.dirname, "../../../scripts/reachy-listening-test.mjs");
const SIDECAR = join(import.meta.dirname, "../../../sidecar/reachy-voice/sidecar.py");
const VERSION = /^SIDECAR_VERSION = "([^"]+)"$/m.exec(readFileSync(SIDECAR, "utf8"))?.[1] as string;
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

/** The end of the first prompt when the first exercise sends a line to be spoken. */
const FIRST_ENTER = "not as this test needs it, then press Enter.";

const roots: string[] = [];
const children: ChildProcess[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];
afterAll(() => {
  for (const c of children) c.kill();
  for (const s of sockets) s.destroy();
  for (const s of servers) s.close();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "listen-")));
  roots.push(dir);
  return dir;
}

type Args = Record<string, unknown>;

function health(generation: number, over: Args = {}): Args {
  return {
    type: "health",
    protocol: "reachy-voice/2",
    version: VERSION,
    profile: "voice",
    generation,
    wakeName: "jarvis",
    muted: false,
    ok: true,
    capture: true,
    mode: "trained",
    trainedPhrase: "jarvis",
    modelHash: SHA_A,
    ears: { state: "listening", code: null, sttModelHash: SHA_B },
    ...over,
  };
}

const transcript = (text: string): Args => ({ type: "transcript", text, ts: "t", wakeHeard: true });
const play = (playbackId: string, phase: string): Args => ({ type: "playback", playbackId, phase });
const OTHER = "play_11111111-1111-1111-1111-111111111111";

function send(sock: Socket, lines: Args[] | string): void {
  try {
    sock.write(
      typeof lines === "string" ? lines : `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    );
  } catch {
    // A stand-in writing after the command exited is not a test failure.
  }
}

/** A stand-in on a real UNIX socket. `onCommand` sees every parsed command. */
async function standIn(
  onCommand: (command: Args, sock: Socket, received: Args[]) => void,
): Promise<{ socket: string; received: Args[] }> {
  const dir = scratch();
  const socket = join(dir, "s.sock");
  const received: Args[] = [];
  const server = createServer((sock) => {
    sockets.push(sock);
    let buffer = "";
    sock.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        const command = JSON.parse(line) as Args;
        received.push(command);
        onCommand(command, sock, received);
      }
    });
    sock.on("error", () => {});
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return { socket, received };
}

function baseArgs(socket: string): string[] {
  return [
    "--socket",
    socket,
    "--wake-name",
    "jarvis",
    "--version",
    VERSION,
    "--wake-model-sha256",
    SHA_A,
    "--stt-model-sha256",
    SHA_B,
  ];
}

type Running = {
  child: ChildProcess;
  output: () => string;
  send: (text: string) => void;
  closeInput: () => void;
  done: Promise<number>;
};

function launch(args: string[], input?: string): Running {
  const child = spawn(process.execPath, [SCRIPT, ...args], { stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let output = "";
  child.stdout?.on("data", (d: Buffer) => {
    output += d.toString("utf8");
  });
  child.stderr?.on("data", (d: Buffer) => {
    output += d.toString("utf8");
  });
  const done = new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`the command did not exit; output:\n${output}`));
    }, 10_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code ?? -1);
    });
  });
  if (input !== undefined) {
    child.stdin?.write(input);
    child.stdin?.end();
  }
  return {
    child,
    output: () => output,
    send: (text) => child.stdin?.write(text),
    closeInput: () => child.stdin?.end(),
    done,
  };
}

async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("arguments and the wake name", () => {
  it("refuses bad arguments with exit 2", async () => {
    const dir = scratch();
    const socket = join(dir, "s.sock");
    const cases = [
      ["--nonsense", "x"],
      ["--socket"],
      [...baseArgs(socket), "--socket", socket],
      ["--wake-name", "jarvis"],
      [...baseArgs(socket), "--only", "listening"],
    ];
    for (const args of cases) {
      const run = launch(args);
      expect(await run.done).toBe(2);
    }
  }, 20_000);

  it("refuses a wake name that bob's schema refuses, with exit 2", async () => {
    const dir = scratch();
    const socket = join(dir, "s.sock");
    for (const name of ["Jarvis", "x", "two  spaces"]) {
      const args = baseArgs(socket);
      args[args.indexOf("--wake-name") + 1] = name;
      const run = launch(args);
      expect(await run.done).toBe(2);
    }
  }, 20_000);
});

describe("the handshake", () => {
  it("sends configure with capture on and its own generation", async () => {
    const side = await standIn((command, sock) => {
      if (command.command === "configure") send(sock, [health(command.args.generation as number)]);
    });
    const run = launch([...baseArgs(side.socket), "--only", "phrase"], "\n");
    expect(await run.done).toBe(0);
    expect(side.received).toHaveLength(1);
    const configure = side.received[0];
    expect(configure.command).toBe("configure");
    expect(configure.args).toMatchObject({
      protocol: "reachy-voice/2",
      capture: true,
      wakeName: "jarvis",
    });
    expect(Number.isInteger(configure.args.generation)).toBe(true);
    expect(configure.args.generation as number).toBeGreaterThanOrEqual(1);
  }, 20_000);

  it("exits 1 when the client's first line is not a health line", async () => {
    const side = await standIn((command, sock) => {
      if (command.command === "configure") send(sock, [transcript("hello there")]);
    });
    const run = launch(baseArgs(side.socket));
    expect(await run.done).toBe(1);
    expect(run.output()).toContain("the client's first line is not a health line");
  }, 20_000);

  it("names the fields the first health line failed, never their values", async () => {
    const side = await standIn((command, sock) => {
      if (command.command === "configure") {
        send(sock, [
          health(command.args.generation as number, { version: "9.9.9", wakeName: "other" }),
        ]);
      }
    });
    const run = launch(baseArgs(side.socket));
    expect(await run.done).toBe(1);
    const output = run.output();
    expect(output).toContain("failed the mouth check");
    expect(output).toContain("version");
    expect(output).toContain("wakeName");
    expect(output).not.toContain("9.9.9");
  }, 20_000);
});

describe("what each line shows", () => {
  it("prints every kind once, in arrival order, from one write", async () => {
    const said = "hey jarvis what time is it";
    let conn!: Socket;
    let generation = 1;
    const side = await standIn((command, sock) => {
      conn = sock;
      if (command.command === "configure") {
        generation = command.args.generation as number;
        send(sock, [health(generation)]);
      }
    });
    const run = launch([...baseArgs(side.socket), "--only", "phrase"]);
    await until(
      () => run.output().includes("Press Enter after five questions"),
      "the phrase prompt",
    );
    // The batch: four transcripts, and three health lines of which only the last
    // says something new.
    send(conn, [
      health(generation),
      transcript(said),
      transcript("hello there"),
      transcript("hey jarvis"),
      transcript("hey jarvis \u{1F9E1}"),
      play(OTHER, "started"),
      health(generation),
      health(generation, { muted: true }),
    ]);
    await until(() => run.output().includes("ears: listening, muted"), "the last line");
    run.send("\n");
    expect(await run.done).toBe(0);
    const output = run.output();
    expect(output).not.toContain(said);
    const shown = output
      .split("\n")
      .filter((line) => /^\d+\.\d+s /.test(line))
      .map((line) => line.replace(/^\d+\.\d+s /, ""));
    expect(shown).toEqual([
      "ears: listening",
      "heard: (26 UTF-16 units, shown only on a terminal), after the name: (15 UTF-16 units, shown only on a terminal)",
      "heard: (11 UTF-16 units, shown only on a terminal), no name in it",
      "heard: (10 UTF-16 units, shown only on a terminal), after the name: no letter or number",
      "heard: (13 UTF-16 units, shown only on a terminal), after the name: no letter or number",
      "another playback: started",
      "ears: listening, muted",
    ]);
    expect(output).toContain(
      "phrase: 4 transcripts, 1 with a letter or number after the name, 1 changes of the ears",
    );
  }, 20_000);

  it("gives each report its own seconds", async () => {
    let conn!: Socket;
    const side = await standIn((command, sock) => {
      conn = sock;
      if (command.command === "configure") send(sock, [health(command.args.generation as number)]);
    });
    const run = launch([...baseArgs(side.socket), "--only", "phrase"]);
    await until(
      () => run.output().includes("Press Enter after five questions"),
      "the phrase prompt",
    );
    send(conn, [transcript("hey jarvis one")]);
    await until(() => (run.output().match(/heard: /g) ?? []).length === 1, "the first report");
    await wait(300);
    send(conn, [transcript("hey jarvis two")]);
    await until(() => (run.output().match(/heard: /g) ?? []).length === 2, "the second report");
    run.send("\n");
    expect(await run.done).toBe(0);
    const times = run
      .output()
      .split("\n")
      .filter((line) => line.includes("heard: "))
      .map((line) => /^(\d+\.\d+)s /.exec(line)?.[1]);
    expect(times).toHaveLength(2);
    expect(times[0]).toBeDefined();
    expect(times[1]).toBeDefined();
    expect(times[0]).not.toBe(times[1]);
  }, 20_000);

  it("prints no ears state bob does not know, never a mute or a stack trace", async () => {
    for (const state of ["listening, muted", { toString: null }]) {
      const side = await standIn((command, sock) => {
        if (command.command === "configure") {
          send(sock, [
            health(command.args.generation as number, {
              ears: { state, code: null, sttModelHash: SHA_B },
            }),
          ]);
        }
      });
      const run = launch([...baseArgs(side.socket), "--only", "phrase"], "\n");
      expect(await run.done).toBe(0);
      expect(run.output()).toContain("ears: unknown state");
      expect(run.output()).not.toContain("ears: listening, muted");
      expect(run.output()).not.toContain("toString");
    }
  }, 20_000);

  it("prints no ears code bob does not know", async () => {
    for (const code of ["bogus, muted", { toString: null }]) {
      const side = await standIn((command, sock) => {
        if (command.command === "configure") {
          send(sock, [
            health(command.args.generation as number, {
              ears: { state: "error", code, sttModelHash: SHA_B },
            }),
          ]);
        }
      });
      const run = launch([...baseArgs(side.socket), "--only", "phrase"], "\n");
      expect(await run.done).toBe(0);
      expect(run.output()).toContain("ears: error unknown code");
      expect(run.output()).not.toContain("bogus");
      expect(run.output()).not.toContain("toString");
    }
  }, 20_000);

  it.each([
    ["false", false, "capture (the sidecar reports it off)"],
    ["no value", undefined, "capture (missing or malformed)"],
    ["a wrong value", "yes", "capture (missing or malformed)"],
  ])(
    "says of a sidecar that reports %s for capture what it reports",
    async (_what, capture, shown) => {
      const side = await standIn((command, sock) => {
        if (command.command === "configure")
          send(sock, [health(command.args.generation as number, { capture })]);
      });
      const run = launch([...baseArgs(side.socket), "--only", "phrase"], "\n");
      expect(await run.done).toBe(0);
      expect(run.output().match(/capture \([^)]*\)/g)).toEqual([shown]);
    },
    20_000,
  );

  it("shows a transcript's words only on a terminal", async () => {
    const side = await standIn((command, sock) => {
      if (command.command === "configure") {
        send(sock, [health(command.args.generation as number), transcript("secret words here")]);
      }
    });
    const run = launch([...baseArgs(side.socket), "--only", "phrase"], "\n");
    expect(await run.done).toBe(0);
    expect(run.output()).toContain("(17 UTF-16 units, shown only on a terminal)");
    expect(run.output()).not.toContain("secret words here");
  }, 20_000);

  it("shows the words on a real terminal", async () => {
    const side = await standIn((command, sock) => {
      if (command.command === "configure") {
        send(sock, [
          health(command.args.generation as number),
          transcript("hey jarvis what time is it\u202e\u001b[31m"),
        ]);
        setTimeout(() => sock.destroy(), 50);
      }
    });
    const dir = scratch();
    const py = join(dir, "ptyrun.py");
    writeFileSync(
      py,
      [
        "import os, pty, sys",
        "def read(fd):",
        "    return os.read(fd, 4096)",
        "status = pty.spawn(sys.argv[1:], read)",
        "sys.exit(os.waitstatus_to_exitcode(status))",
        "",
      ].join("\n"),
    );
    const child = spawn(
      "python3",
      [py, process.execPath, SCRIPT, ...baseArgs(side.socket), "--only", "phrase"],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.push(child);
    let output = "";
    child.stdout?.on("data", (d: Buffer) => {
      output += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      output += d.toString("utf8");
    });
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(code).toBe(1);
    expect(output).toContain("heard: hey jarvis what time is it");
    expect(output).toContain("after the name: what time is it");
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\u202e");
    expect(output).not.toContain("UTF-16 units");
  }, 20_000);
});

describe("exercises", () => {
  it("ends an exercise at Enter and not before, and counts only what came since it began", async () => {
    let conn!: Socket;
    const side = await standIn((command, sock) => {
      conn = sock;
      if (command.command === "configure") send(sock, [health(command.args.generation as number)]);
    });
    const run = launch([...baseArgs(side.socket), "--only", "phrase,pause"]);
    await until(
      () => run.output().includes("Press Enter after five questions"),
      "the phrase prompt",
    );
    send(conn, [transcript("hey jarvis what time is it")]);
    await until(() => run.output().includes("heard:"), "the transcript");
    await wait(150);
    expect(run.output()).not.toContain("phrase: 1 transcripts");
    expect(run.output()).not.toContain("pause: say the name");

    run.send("\n");
    await until(() => run.output().includes("pause: say the name"), "the next prompt");
    expect(run.output()).toContain(
      "phrase: 1 transcripts, 1 with a letter or number after the name, 0 changes of the ears",
    );

    send(conn, [transcript("hello there")]);
    await until(() => run.output().includes("no name in it"), "the second transcript");
    await wait(100);
    expect(run.output()).not.toContain("pause: 1 transcripts");
    run.send("\n");
    expect(await run.done).toBe(0);
    expect(run.output()).toContain(
      "pause: 1 transcripts, 0 with a letter or number after the name, 0 changes of the ears",
    );
    expect(run.output()).toContain("the exercises were run; compare with the table in the RUNBOOK");
  }, 20_000);

  it("prints the ears lines it was sent and counts the changes", async () => {
    let conn!: Socket;
    let generation = 1;
    const side = await standIn((command, sock) => {
      conn = sock;
      if (command.command === "configure") {
        generation = command.args.generation as number;
        send(sock, [health(generation)]);
      }
    });
    const run = launch([...baseArgs(side.socket), "--only", "phrase"]);
    await until(
      () => run.output().includes("Press Enter after five questions"),
      "the phrase prompt",
    );
    const error = (code: string) => ({ ears: { state: "error", code, sttModelHash: SHA_B } });
    send(conn, [
      health(generation, { modelHash: SHA_B }),
      health(generation, { modelHash: SHA_B }),
      health(generation),
      health(generation, { muted: true }),
      health(generation),
      health(generation, error("VOICE_DEVICE_UNAVAILABLE")),
      health(generation),
    ]);
    const earsLines = () =>
      run
        .output()
        .split("\n")
        .filter((line) => /^\d+\.\d+s ears: /.test(line))
        .map((line) => line.replace(/^\d+\.\d+s /, ""));
    await until(() => earsLines().length === 7, "the last ears line");
    run.send("\n");
    expect(await run.done).toBe(0);
    expect(earsLines()).toEqual([
      "ears: listening",
      "ears: listening, not as this test needs it: modelHash (differs from the wakeModelSha256 pin)",
      "ears: listening",
      "ears: listening, muted",
      "ears: listening",
      "ears: error VOICE_DEVICE_UNAVAILABLE",
      "ears: listening",
    ]);
    expect(run.output()).toContain(
      "phrase: 0 transcripts, 0 with a letter or number after the name, 6 changes of the ears",
    );
  }, 20_000);

  it("runs all seven exercises in order, with one Enter each", async () => {
    const side = await standIn((command, sock) => {
      if (command.command === "configure") send(sock, [health(command.args.generation as number)]);
      if (command.command === "say") {
        const id = command.args.playbackId as string;
        send(sock, [play(id, "started"), play(id, "ended")]);
      }
    });
    const run = launch(baseArgs(side.socket));
    await until(() => run.output().includes("Say something."), "the first prompt");
    expect(run.output()).not.toContain(FIRST_ENTER);
    for (let press = 1; press <= 7; press++) {
      await until(
        () => (run.output().match(/Press Enter/g) ?? []).length >= press,
        `prompt ${press}`,
      );
      await wait(60);
      run.send("\n");
    }
    expect(await run.done).toBe(0);
    const lines = run
      .output()
      .split("\n")
      .filter((line) => /^(phrase|pause|talk|playback|long-line|mute|cable): /.test(line))
      .map((line) => line.replace(/^\d+\.\d+s /, ""));
    expect(lines).toEqual([
      'phrase: ask five questions, each "Hey jarvis, ...".',
      "phrase: 0 transcripts, 0 with a letter or number after the name, 0 changes of the ears",
      "pause: say the name, wait two seconds, then ask. Do that three times.",
      "pause: 0 transcripts, 0 with a letter or number after the name, 0 changes of the ears",
      "talk: talk for a minute without saying the name.",
      "talk: 0 transcripts, 0 with a letter or number after the name, 0 changes of the ears",
      "playback: the command asks the sidecar to speak one line.",
      "playback: 0 transcripts, 0 with a letter or number after the name, 0 changes of the ears",
      "long-line: the command asks the sidecar to speak one line.",
      "long-line: 0 transcripts, 0 with a letter or number after the name, 0 changes of the ears",
      "mute: press the device's mute button, then press it again.",
      "mute: 0 transcripts, 0 with a letter or number after the name, 0 changes of the ears",
      "cable: pull the cable out, put it back, then say something.",
      "cable: 0 transcripts, 0 with a letter or number after the name, 0 changes of the ears",
    ]);
    expect(side.received.filter((c) => c.command === "say")).toHaveLength(2);
    expect(run.output()).toContain("the exercises were run; compare with the table in the RUNBOOK");
  }, 30_000);

  it.each(["playback", "long-line"])(
    "sends no say before the first Enter when %s is first",
    async (name) => {
      const side = await standIn((command, sock) => {
        if (command.command === "configure")
          send(sock, [health(command.args.generation as number)]);
      });
      const run = launch([...baseArgs(side.socket), "--only", name]);
      await until(() => run.output().includes(FIRST_ENTER), "the first prompt");
      await wait(150);
      expect(side.received.map((c) => c.command)).toEqual(["configure"]);
      run.send("\n");
      await until(() => side.received.length === 2, "the say");
      run.send("\n");
      expect(await run.done).toBe(0);
      expect(side.received.map((c) => c.command)).toEqual(["configure", "say"]);
    },
    20_000,
  );

  it("waits for Enter before a first exercise that speaks, then sends one say for each, with the real handler's fields", async () => {
    const side = await standIn((command, sock) => {
      if (command.command === "configure") send(sock, [health(command.args.generation as number)]);
      if (command.command === "say") {
        send(sock, [
          play(command.args.playbackId as string, "started"),
          play(command.args.playbackId as string, "ended"),
        ]);
      }
    });
    const run = launch([...baseArgs(side.socket), "--only", "playback,long-line"]);
    await until(() => run.output().includes(FIRST_ENTER), "the first prompt");
    await wait(150);
    expect(run.output()).not.toContain("playback: the command asks");
    expect(side.received.filter((c) => c.command === "say")).toHaveLength(0);
    run.send("\n");
    await until(() => run.output().includes("playback started"), "playback started");
    run.send("\n");
    await until(
      () => run.output().includes("long-line: the command asks the sidecar to speak"),
      "the long-line prompt",
    );
    run.send("\n");
    expect(await run.done).toBe(0);
    const says = side.received.filter((c) => c.command === "say");
    expect(says).toHaveLength(2);
    for (const say of says) {
      expect(Object.keys(say.args as Args).sort()).toEqual(["playbackId", "text"]);
      expect(say.args.playbackId as string).toMatch(/^play_[0-9a-f-]{36}$/);
    }
    expect(says[0].args.text as string).toContain("jarvis");
    expect((says[1].args.text as string).length).toBe(500);
    expect((says[1].args.text as string).endsWith(".")).toBe(true);
  }, 20_000);
});

describe("the repository's sidecar, which has no microphone here", () => {
  /** sidecar.py as it stands, with a stand-in for Piper and the output. */
  async function startSidecar(): Promise<{ socket: string; log: () => string }> {
    const base = scratch();
    const [tts, work, socket] = ["tts", "work", "s.sock"].map((name) => join(base, name)) as [
      string,
      string,
      string,
    ];
    const { sha } = installVoiceFakes(tts);
    mkdirSync(work);
    chmodSync(work, 0o700);
    const args = ["--socket", socket, "--work-dir", work, "--piper", join(tts, "piper")];
    args.push("--piper-model", join(tts, "model.onnx"), "--piper-model-sha256", sha);
    const proc = spawn("python3", ["-I", SIDECAR, ...args, "--device-mute", "absent"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    children.push(proc);
    let log = "";
    proc.stderr?.on("data", (d: Buffer) => {
      log += d.toString("utf8");
    });
    await until(() => log.includes("listening"), "the sidecar", 15_000);
    return { socket, log: () => log };
  }

  it("accepts both lines that the command sends to be spoken", async () => {
    const { socket, log } = await startSidecar();
    const run = launch([...baseArgs(socket), "--only", "playback,long-line"]);
    run.send("\n");
    const ended = (times: number) => () =>
      (run.output().match(/^\d+\.\d+s playback ended$/gm) ?? []).length === times;
    await until(ended(1), "the short line's end", 15_000);
    run.send("\n");
    await until(ended(2), "the long line's end", 15_000);
    run.send("\n");
    expect(await run.done).toBe(0);
    expect(run.output().match(/^\d+\.\d+s playback started$/gm)).toHaveLength(2);
    expect(log()).not.toContain("say.refused");
  }, 30_000);

  it("is shown with the code for a missing microphone", async () => {
    const { socket } = await startSidecar();
    const run = launch([...baseArgs(socket), "--only", "phrase"], "\n");
    expect(await run.done).toBe(0);
    expect(run.output()).toContain(
      "ears: error VOICE_DEVICE_UNAVAILABLE, not as this test needs it: ears.sttModelHash (null with capture on)",
    );
  }, 30_000);
});

describe("what ends the run early", () => {
  it("ends on a line the decoder refuses, with no further prompt or say", async () => {
    let conn!: Socket;
    const side = await standIn((command, sock) => {
      conn = sock;
      if (command.command === "configure") send(sock, [health(command.args.generation as number)]);
      if (command.command === "say")
        send(sock, [play(command.args.playbackId as string, "started")]);
    });
    const run = launch([...baseArgs(side.socket), "--only", "playback,long-line"]);
    run.send("\n");
    await until(
      () => run.output().includes("playback: the command asks the sidecar to speak"),
      "the playback prompt",
    );
    send(conn, [{ type: "playback", playbackId: "not-an-id", phase: "started" }]);
    expect(await run.done).toBe(1);
    expect(run.output()).toContain("the decoder refused a line");
    expect(run.output()).not.toContain("long-line: the command asks the sidecar to speak");
    expect(side.received.filter((c) => c.command === "say")).toHaveLength(1);
  }, 20_000);

  it("ends on a later health line that fails the mouth check", async () => {
    let conn!: Socket;
    let generation = 1;
    const side = await standIn((command, sock) => {
      conn = sock;
      if (command.command === "configure") {
        generation = command.args.generation as number;
        send(sock, [health(generation)]);
      }
    });
    const run = launch([...baseArgs(side.socket), "--only", "phrase"]);
    await until(
      () => run.output().includes("Press Enter after five questions"),
      "the phrase prompt",
    );
    send(conn, [health(generation, { ok: false })]);
    expect(await run.done).toBe(1);
    expect(run.output()).toContain("a health line failed the mouth check: ok");
    expect(run.output()).not.toContain("phrase: 0 transcripts");
  }, 20_000);

  it("ends when the sidecar closes the connection", async () => {
    let conn!: Socket;
    const side = await standIn((command, sock) => {
      conn = sock;
      if (command.command === "configure") send(sock, [health(command.args.generation as number)]);
    });
    const run = launch([...baseArgs(side.socket), "--only", "phrase"]);
    await until(
      () => run.output().includes("Press Enter after five questions"),
      "the phrase prompt",
    );
    conn.end();
    expect(await run.done).toBe(1);
    expect(run.output()).toContain("the sidecar closed the connection");
    expect(run.output()).not.toContain("phrase: 0 transcripts");
  }, 20_000);

  it("ends at the end of stdin after text without Enter", async () => {
    const side = await standIn((command, sock) => {
      if (command.command === "configure") send(sock, [health(command.args.generation as number)]);
    });
    const run = launch([...baseArgs(side.socket), "--only", "phrase,playback"]);
    await until(
      () => run.output().includes("Press Enter after five questions"),
      "the phrase prompt",
    );
    run.send("abc");
    run.closeInput();
    expect(await run.done).toBe(1);
    expect(run.output()).toContain("the end of stdin");
    expect(run.output()).not.toContain("phrase: 0 transcripts");
    expect(run.output()).not.toContain("playback: the command asks");
    expect(side.received.filter((c) => c.command === "say")).toHaveLength(0);
  }, 20_000);

  it("sends no say when stdin was closed before the run", async () => {
    const side = await standIn((command, sock) => {
      if (command.command === "configure") send(sock, [health(command.args.generation as number)]);
    });
    const run = launch([...baseArgs(side.socket), "--only", "playback"], "");
    expect(await run.done).toBe(1);
    expect(run.output()).toContain("the end of stdin");
    expect(run.output()).not.toContain("playback: the command asks");
    expect(side.received.filter((c) => c.command === "say")).toHaveLength(0);
  }, 20_000);

  it("exits 130 on Ctrl-C after the first prompt", async () => {
    const side = await standIn((command, sock) => {
      if (command.command === "configure") send(sock, [health(command.args.generation as number)]);
    });
    const run = launch([...baseArgs(side.socket), "--only", "phrase,pause"]);
    await until(
      () => run.output().includes("Press Enter after five questions"),
      "the phrase prompt",
    );
    run.child.kill("SIGINT");
    expect(await run.done).toBe(130);
    expect(run.output()).toContain("interrupted");
    expect(run.output()).not.toContain("the exercises were run");
  }, 20_000);

  it("ends when a say's write fails, with no further prompt or say", async () => {
    const out: string[] = [];
    let says = 0;
    let onLine: (raw: unknown) => void = () => {};
    const fake = {
      onLine: (fn: (raw: unknown) => void) => {
        onLine = fn;
      },
      onClose: () => {},
      disconnect: () => {},
      connect: async () => {},
      send: async (command: string, args?: Args) => {
        if (command === "configure") {
          setTimeout(() => onLine(health(args?.generation as number)), 0);
          return null;
        }
        says += 1;
        throw new Error("write failed");
      },
    };
    let asked = 0;
    const oneEnter = {
      next: () => {
        asked += 1;
        return asked === 1 ? Promise.resolve({ done: false }) : new Promise<never>(() => {});
      },
    };
    const expectArgs = {
      version: VERSION,
      profile: "voice",
      wakeName: "jarvis",
      generation: 1,
      capture: true,
      wakeModelSha256: SHA_A,
      sttModelSha256: SHA_B,
    };
    const code = await runListeningTest({
      socket: "unused",
      expect: expectArgs,
      only: ["playback", "long-line"],
      lines: oneEnter,
      out: (line: string) => out.push(line),
      showText: false,
      makeClient: () => fake,
    });
    expect(code).toBe(1);
    expect(says).toBe(1);
    expect(out).toContain("the say could not be written");
    expect(out.join("\n")).not.toContain("long-line: the command asks the sidecar to speak");
  }, 20_000);
});

describe("escapes from outside", () => {
  it("never prints an escape character from an argument", async () => {
    const dir = scratch();
    const socket = join(dir, "s\u001b[31m.sock");
    const args = baseArgs(socket);
    args[args.indexOf("--wake-name") + 1] = "bad\u001b[31m";
    const badName = launch(args);
    expect(await badName.done).toBe(2);
    expect(badName.output()).not.toContain("\u001b");

    const badSocket = launch(baseArgs(socket));
    expect(await badSocket.done).toBe(1);
    expect(badSocket.output()).not.toContain("\u001b");
    expect(badSocket.output()).toContain("listening test on");
  }, 20_000);
});
