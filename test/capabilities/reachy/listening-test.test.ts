// bob#356 — the guided listening test, driven against a stand-in sidecar on a
// REAL local UNIX socket, with short time limits.
import { afterAll, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_LIMITS,
  LONG_LINE,
  listeningTest,
  playbackSentence,
} from "../../../scripts/lib/reachy-listening-test.mjs";
import { estimatedPlaybackMs } from "../../../src/capabilities/reachy/echo.js";
import { VOICE_PROTOCOL } from "../../../src/capabilities/reachy/wire.js";
import { must, TEST_SIDECAR_VERSION, TEST_STT_PIN, TEST_WAKE_PIN } from "./handshake.js";
import { installVoiceFakes } from "./voice-output-fakes.js";

const scratch: string[] = [];
const servers: Server[] = [];
const procs: ChildProcess[] = [];
afterAll(() => {
  for (const s of servers) s.close();
  for (const p of procs) p.kill();
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

export const TEST_LIMITS = {
  connect: 500,
  handshake: 500,
  listen: 400,
  phrase: 120,
  pause: 120,
  talk: 200,
  say: 500,
  echo: 120,
  mute: 300,
  cable: 300,
};

export const TEST_EXPECT = {
  version: TEST_SIDECAR_VERSION,
  profile: "voice" as const,
  wakeName: "jarvis",
  generation: 1,
  capture: true,
  wakeModelSha256: TEST_WAKE_PIN,
  sttModelSha256: TEST_STT_PIN,
};

const EARS = { state: "listening", code: null, sttModelHash: TEST_STT_PIN };

/** A capture-on, trained, listening health line. */
export function healthLine(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "health",
    protocol: VOICE_PROTOCOL,
    version: TEST_SIDECAR_VERSION,
    profile: "voice",
    generation: 1,
    wakeName: "jarvis",
    muted: false,
    ok: true,
    capture: true,
    mode: "trained",
    trainedPhrase: "jarvis",
    modelHash: TEST_WAKE_PIN,
    ears: EARS,
    ...over,
  };
}

export const line = (obj: unknown) => `${JSON.stringify(obj)}\n`;

/** A stand-in for the sidecar: it records the commands it reads and hands each
 *  one, with the connection, to the case's handler. */
export interface Stub {
  path: string;
  commands: Array<Record<string, unknown>>;
  write: (obj: unknown) => void;
  /** Several lines in ONE write, so they arrive on one chunk. */
  writeAll: (objs: unknown[]) => void;
  close: () => void;
  socket: () => Socket | undefined;
  connections: () => number;
}

export async function startStub(
  onCommand: (cmd: Record<string, unknown>, stub: Stub) => void = () => {},
): Promise<Stub> {
  const dir = mkdtempSync(join(tmpdir(), "rlst-"));
  scratch.push(dir);
  const path = join(dir, "s.sock");
  const sockets: Socket[] = [];
  const stub: Stub = {
    path,
    commands: [],
    write: (obj) => {
      const last = sockets[sockets.length - 1];
      if (last && !last.destroyed) last.write(line(obj));
    },
    writeAll: (objs) => {
      const last = sockets[sockets.length - 1];
      if (last && !last.destroyed) last.write(objs.map((obj) => line(obj)).join(""));
    },
    close: () => {
      const last = sockets[sockets.length - 1];
      if (last) last.destroy();
    },
    socket: () => sockets[sockets.length - 1],
    connections: () => sockets.length,
  };
  const server = createServer((socket) => {
    sockets.push(socket);
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let at = buffer.indexOf("\n");
      while (at >= 0) {
        const raw = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        const cmd = JSON.parse(raw) as Record<string, unknown>;
        stub.commands.push(cmd);
        onCommand(cmd, stub);
        at = buffer.indexOf("\n");
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, () => resolve()));
  return stub;
}

/** Lines that never arrive: no Enter, no skip. */
export function noLines(): AsyncIterable<string> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<string>>(() => {}),
    }),
  };
}

export function lineSource(): { lines: AsyncIterable<string>; push: (text: string) => void } {
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  return {
    push: (text) => {
      queue.push(text);
      wake?.();
    },
    lines: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (queue.length > 0) {
            yield queue.shift() as string;
            continue;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        }
      },
    },
  };
}

/** Run the test against `stub`'s socket, collecting the terminal output. */
export async function runListening(
  stub: Stub,
  opts: {
    only?: string[];
    lines?: AsyncIterable<string>;
    limits?: Record<string, number>;
    now?: () => number;
    showText?: boolean;
    onOut?: (text: string) => void;
  } = {},
) {
  const out: string[] = [];
  const result = await listeningTest({
    socket: stub.path,
    expect: TEST_EXPECT,
    only: opts.only,
    lines: opts.lines ?? noLines(),
    out: (text) => {
      out.push(text);
      opts.onOut?.(text);
    },
    limits: { ...TEST_LIMITS, ...(opts.limits ?? {}) },
    now: opts.now,
    // The collector stands in for a terminal, unless a case says otherwise.
    showText: opts.showText ?? true,
  });
  return { ...result, out, text: out.join("\n") };
}

describe("bob#356 — the guided listening test", () => {
  it("keeps the real limits as defaults", () => {
    expect(DEFAULT_LIMITS.listen).toBe(60_000);
    expect(DEFAULT_LIMITS.phrase).toBe(20_000);
    expect(DEFAULT_LIMITS.echo).toBe(10_000);
    expect(DEFAULT_LIMITS.say).toBe(15_000);
    expect(LONG_LINE.length).toBe(500);
    expect(LONG_LINE.endsWith(".")).toBe(true);
    expect(playbackSentence("jarvis")).toContain("Hey jarvis");
  });

  it("passes the mouth check and the listening step", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, { only: ["listening"] });
    expect(result.exit).toBe(0);
    expect(result.rows.map((r) => `${r.step} ${r.result}`)).toEqual([
      "handshake ok",
      "listening ok",
    ]);
    expect(result.text).toContain("listening  ok");
  });

  it("fails the handshake when the health line fails the mouth check", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine({ version: "other" }));
    });
    const result = await runListening(stub);
    expect(result.exit).toBe(1);
    expect(result.rows[0].result).toBe("failed");
    expect(result.rows[0].reason).toContain("mouth check");
    expect(result.rows[1]).toMatchObject({
      step: "listening",
      result: "skipped",
      reason: "the handshake failed",
    });
  });

  it("fails when the ears never report listening", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") {
        s.write(healthLine({ ears: { state: "error", code: null, sttModelHash: TEST_STT_PIN } }));
      }
    });
    const result = await runListening(stub);
    expect(result.exit).toBe(1);
    expect(result.rows[1].result).toBe("failed");
    expect(result.rows[1].reason).toContain("no acceptable report of listening");
  });

  const notListening = healthLine({
    ears: { state: "error", code: "VOICE_CAPTURE_INCONCLUSIVE", sttModelHash: TEST_STT_PIN },
  });

  it("fails listening when bob's own check refuses the ears, and prints no unknown code", async () => {
    const wrong = healthLine({ ears: { ...EARS, sttModelHash: "0".repeat(64) } });
    const odd = healthLine({ ears: { ...EARS, state: "error", code: "\u001b[2Jodd" } });
    const stub = await startStub((cmd, s) => {
      if (cmd.command !== "configure") return;
      s.write(wrong);
      s.write(odd);
    });
    const result = await runListening(stub, { only: ["listening", "mute"] });
    expect(result.rows.map((row) => `${row.step} ${row.result}`)).toEqual([
      "handshake ok",
      "listening failed",
      "mute skipped",
    ]);
    expect(result.out.filter((line) => line.startsWith("ears: "))).toHaveLength(1);
    expect(result.text).not.toContain("odd");
    expect(result.exit).toBe(1);
  });

  it("ends the run when the connection closes", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") {
        s.write(notListening);
        setTimeout(() => s.close(), 20);
      }
    });
    const result = await runListening(stub);
    expect(result.exit).toBe(1);
    expect(result.rows[1].result).toBe("failed");
    expect(result.rows[1].reason).toContain("closed the connection");
  });

  it("ends the run on a line the decoder refuses, without its text", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") {
        s.write(notListening);
        s.write({ type: "transcript", text: "private words", ts: "1" });
      }
    });
    const result = await runListening(stub);
    expect(result.exit).toBe(1);
    expect(result.rows[1].result).toBe("failed");
    expect(result.rows[1].reason).toContain("refuses");
    expect(result.text).not.toContain("private words");
  });
});

describe("bob#356 — a broken line ends the run", () => {
  const malformed = { type: "transcript", text: "private words", ts: "1" };

  it("ends the run on one write with a healthy line and a malformed one", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.writeAll([healthLine(), malformed]);
    });
    const result = await runListening(stub, { only: ["phrase"] });
    expect(result.rows.map((row) => `${row.step} ${row.result}`)).toEqual([
      "handshake ok",
      "listening failed",
      "phrase skipped",
    ]);
    expect(result.rows[1].reason).toContain("refuses");
    expect(result.text).not.toContain("private words");
    expect(result.exit).toBe(1);
  });

  it("keeps the failure when an ears error, a malformed line and a healthy one share the write", async () => {
    const earsError = healthLine({
      ears: { state: "error", code: "VOICE_CAPTURE_INCONCLUSIVE", sttModelHash: TEST_STT_PIN },
    });
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.writeAll([earsError, malformed, healthLine()]);
    });
    const result = await runListening(stub, { only: ["phrase"] });
    expect(result.rows.map((row) => `${row.step} ${row.result}`)).toEqual([
      "handshake ok",
      "listening failed",
      "phrase skipped",
    ]);
    expect(result.rows[1].reason).toContain("refuses");
    expect(result.exit).toBe(1);
  });

  it("fails the run for a broken line that no step took", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["mute"],
      onOut: (text) => {
        if (text.startsWith("Press the mute")) {
          setTimeout(() => stub.write(healthLine({ muted: true })), 5);
        }
        if (text === "Press it again.") stub.writeAll([healthLine(), malformed]);
      },
    });
    expect(result.rows.map((row) => `${row.step} ${row.result}`)).toEqual([
      "handshake ok",
      "listening ok",
      "mute ok",
      "connection failed",
    ]);
    expect(result.rows[3].reason).toContain("refuses");
    expect(result.exit).toBe(1);
  });
});

describe("bob#356 — every health line is judged when it arrives", () => {
  it.each([
    ["generation", { generation: 2 }],
    ["ok", { ok: false }],
  ])("ends the run on a later health line that names %s", async (field, over) => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.writeAll([healthLine(), healthLine(over)]);
    });
    const result = await runListening(stub, { only: ["phrase"] });
    expect(result.rows[1]).toMatchObject({ step: "listening", result: "failed" });
    expect(result.rows[1].reason).toBe(`the health line fails bob's mouth check (${field})`);
    expect(result.rows[2]).toMatchObject({ step: "phrase", result: "skipped" });
    expect(result.exit).toBe(1);
  });
});

describe("bob#356 — the ears must stay good", () => {
  const captureOff = healthLine({ capture: false, ears: { state: "listening" } });

  it("fails talk when capture goes off", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["talk"],
      onOut: (text) => {
        if (text.startsWith("Talk for")) {
          setTimeout(() => stub.write(healthLine({ capture: false })), 5);
        }
      },
    });
    expect(result.rows[2]).toMatchObject({ step: "talk", result: "failed" });
    expect(result.rows[2].reason).toBe("the ears stopped listening");
    expect(result.exit).toBe(1);
  });

  it("goes on when the ears began to listen after the handshake", async () => {
    const quiet = {
      state: "error",
      code: "VOICE_CAPTURE_INCONCLUSIVE",
      sttModelHash: TEST_STT_PIN,
    };
    const stub = await startStub((cmd, s) => {
      if (cmd.command !== "configure") return;
      s.write(healthLine({ ears: quiet }));
      setTimeout(() => s.write(healthLine()), 20);
    });
    const result = await runListening(stub, { only: ["talk"] });
    expect(result.rows.map((row) => row.result)).toEqual(["ok", "ok", "ok"]);
  });

  it("fails talk when the ears' error came just after the last window of pause", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const answer = answerPhrase(stub, 2);
    let skew = 0;
    const result = await runListening(stub, {
      only: ["pause", "talk"],
      now: () => performance.now() + skew,
      onOut: (text) => {
        answer(text);
        if (!text.includes("(3/3)")) return;
        setTimeout(() => {
          skew = 10_000; // what arrives now is late
          stub.write(healthLine({ ears: { ...EARS, state: "off" } }));
        }, 5);
      },
    });
    expect(result.rows[2]).toMatchObject({ step: "pause", result: "ok" });
    expect(result.rows[3]).toMatchObject({ step: "talk", result: "failed" });
    expect(result.rows[3].reason).toBe("the ears stopped listening");
  });

  it("fails listening, and then talk, while the device reports muted", async () => {
    const muted = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine({ muted: true }));
    });
    const first = await runListening(muted, { only: ["talk"] });
    expect(first.rows.map((row) => row.result)).toEqual(["ok", "failed", "skipped"]);
    expect(first.out).toContain("the device reports muted: press its mute button");
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const second = await runListening(stub, {
      only: ["talk"],
      onOut: (text) => {
        if (text.startsWith("Talk for")) stub.write(healthLine({ muted: true }));
      },
    });
    expect(second.rows[2]).toMatchObject({ result: "failed", reason: "the device reports muted" });
  });

  it("names bob's code when it knows it", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["talk"],
      onOut: (text) => {
        if (!text.startsWith("Talk for")) return;
        setTimeout(
          () =>
            stub.write(
              healthLine({
                ears: {
                  state: "error",
                  code: "VOICE_MIC_PERMISSION_REQUIRED",
                  sttModelHash: TEST_STT_PIN,
                },
              }),
            ),
          5,
        );
      },
    });
    expect(result.rows[2].reason).toBe(
      "the ears stopped listening (VOICE_MIC_PERMISSION_REQUIRED)",
    );
    expect(result.exit).toBe(1);
  });

  it("fails mute when the line it ends with says capture is off", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["mute"],
      onOut: (text) => {
        if (text.startsWith("Press the mute")) {
          setTimeout(() => stub.write(healthLine({ muted: true })), 5);
        }
        if (text === "Press it again.") setTimeout(() => stub.write(captureOff), 5);
      },
    });
    expect(result.rows[2]).toMatchObject({ step: "mute", result: "failed" });
    expect(result.rows[2].reason).toContain("no unmuted, listening line");
    expect(result.exit).toBe(1);
  });

  it("fails cable when the line it ends with says capture is off", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["cable"],
      onOut: (text) => {
        if (text === "Pull out the cable.") {
          setTimeout(
            () =>
              stub.write(
                healthLine({
                  ears: {
                    state: "error",
                    code: "VOICE_DEVICE_UNAVAILABLE",
                    sttModelHash: TEST_STT_PIN,
                  },
                }),
              ),
            5,
          );
        }
        if (text === "Plug it in again.") setTimeout(() => stub.write(captureOff), 5);
      },
    });
    expect(result.rows[2]).toMatchObject({ step: "cable", result: "failed" });
    expect(result.rows[2].reason).toContain("no listening line within");
    expect(result.exit).toBe(1);
  });
});

const transcript = (text: string) => ({
  type: "transcript",
  text,
  ts: "2027-01-01T00:00:00Z",
  wakeHeard: true,
});

/** Answer every "Say:" prompt with the spoken phrase, up to `answers` times. */
function answerPhrase(stub: Stub, answers = 99): (text: string) => void {
  let left = answers;
  return (text) => {
    if (!text.startsWith("Say: ") || left <= 0) return;
    left -= 1;
    setTimeout(() => stub.write(transcript("Hey jarvis, what time is it?")), 1);
  };
}

describe("bob#356 — the phrase, pause and talk steps", () => {
  it("passes phrase and pause when every attempt gives the name", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["phrase", "pause"],
      onOut: answerPhrase(stub),
    });
    expect(result.rows.map((r) => `${r.step} ${r.result}`)).toEqual([
      "handshake ok",
      "listening ok",
      "phrase ok",
      "pause ok",
    ]);
    expect(result.exit).toBe(0);
    expect(result.text).toContain("after: what time is it?");
  });

  it("fails phrase when only three of five give a text after the name", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["phrase"],
      onOut: answerPhrase(stub, 3),
      limits: { phrase: 60 },
    });
    const row = result.rows[2];
    expect(row.result).toBe("failed");
    expect(row.reason).toContain("only 3 of 5");
    expect(result.exit).toBe(1);
  });

  it("does not count the name alone, and prints no control characters", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const said = ["Hey jarvis.", "Hey jarvis, ...", "Hey jarvis, \u001b[31mwhat\u202e time\u0007?"];
    const result = await runListening(stub, {
      only: ["pause"],
      onOut: (text) => {
        if (text.startsWith("Say: ")) stub.write(transcript(said.shift() as string));
      },
    });
    expect(result.rows[2]).toMatchObject({ result: "failed", note: "after-name 1/3" });
    expect(result.out.filter((line) => /^(heard|after): /.test(line))).toEqual([
      "heard: Hey jarvis.",
      "after: (nothing)",
      "heard: Hey jarvis, ...",
      "after: (nothing)",
      "heard: Hey jarvis,  [31mwhat  time ?",
      "after:  [31mwhat  time ?",
    ]);
  });

  it("fails talk when a transcript has the name", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["talk"],
      onOut: (text) => {
        if (!text.startsWith("Talk for")) return;
        setTimeout(() => {
          stub.write(transcript("so the weather is fine today"));
          stub.write(transcript("Hey jarvis, what time is it?"));
        }, 1);
      },
      limits: { talk: 150 },
    });
    const row = result.rows[2];
    expect(row.result).toBe("failed");
    expect(row.reason).toContain("had the name");
    expect(result.text).toContain("without-name 1, with-name 1");
  });

  it("--only runs only what it names", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, { only: ["pause"], onOut: answerPhrase(stub) });
    expect(result.rows.map((r) => r.step)).toEqual(["handshake", "listening", "pause"]);
    expect(result.exit).toBe(0);
  });

  it("refuses a step that does not exist, before it connects", async () => {
    const stub = await startStub(() => {});
    await expect(runListening(stub, { only: ["listening", "playbak"] })).rejects.toThrow(
      'there is no step "playbak"; the steps are listening, phrase, pause, talk, playback, long-line, mute, cable',
    );
    expect(stub.connections()).toBe(0);
  });

  it("Enter alone skips the step that runs, and a line with anything in it does not", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const source = lineSource();
    const result = await runListening(stub, {
      only: ["phrase"],
      lines: source.lines,
      onOut: (text) => {
        if (text.endsWith("(1/5)")) for (const line of [" ", "\t", "go on"]) source.push(line);
        if (text.endsWith("(2/5)")) source.push("");
      },
    });
    expect(result.out.filter((line) => line.startsWith("Say: "))).toHaveLength(2);
    expect(result.rows[2]).toMatchObject({ step: "phrase", result: "skipped" });
    expect(result.exit).toBe(1);
  });
});

const playback = (playbackId: string, phase: string) => ({ type: "playback", playbackId, phase });

/** Answer a say with `started` and then `ended`. */
function answerSay(
  stub: Stub,
  opts: { between?: () => void; afterEnd?: number; text?: string } = {},
) {
  return (cmd: Record<string, unknown>) => {
    if (cmd.command !== "say") return;
    const id = (cmd.args as Record<string, unknown>).playbackId as string;
    setTimeout(() => stub.write(playback(id, "started")), 5);
    setTimeout(() => {
      opts.between?.();
      stub.write(playback(id, "ended"));
      if (opts.afterEnd !== undefined) {
        setTimeout(() => stub.write(transcript(opts.text ?? "")), opts.afterEnd);
      }
    }, 30);
  };
}

describe("bob#356 — the playback and long-line steps", () => {
  it("passes both when the device answers started and ended", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
      answerSay(stub)(cmd);
    });
    const result = await runListening(stub, { only: ["playback", "long-line"] });
    expect(result.rows.map((r) => `${r.step} ${r.result}`)).toEqual([
      "handshake ok",
      "listening ok",
      "playback ok",
      "long-line ok",
    ]);
    expect(result.exit).toBe(0);
    const say = stub.commands.find((c) => c.command === "say") as Record<string, unknown>;
    expect((say.args as Record<string, unknown>).text).toBe(playbackSentence("jarvis"));
    expect(result.text).toContain("ended ");
    // The limits for the end are bob's own: the estimate for the line, and five seconds.
    const limits = [playbackSentence("jarvis"), LONG_LINE].map(
      (line) => estimatedPlaybackMs(line) + 5_000,
    );
    expect(result.out.flatMap((line) => line.match(/it has (\d+) ms to end/)?.[1] ?? [])).toEqual(
      limits.map(String),
    );
    expect(limits[1]).toBe(35_600);
  });

  it("fails when the playback starts and does not end", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
      if (cmd.command !== "say") return;
      stub.write(playback((cmd.args as Record<string, unknown>).playbackId as string, "started"));
    });
    const result = await runListening(stub, {
      only: ["playback"],
      limits: { ended: 60, say: 20_000 },
    });
    expect(result.rows[2].reason).toBe("no ended within 60 ms");
    expect(result.exit).toBe(1);
  });

  it("fails playback when a transcript arrives during the sound", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
      answerSay(stub, { between: () => stub.write(transcript("something else")) })(cmd);
    });
    const result = await runListening(stub, { only: ["playback"] });
    expect(result.rows[2].result).toBe("failed");
    expect(result.rows[2].reason).toContain("during the playback");
  });

  it("fails playback when a transcript arrives before the sound", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
      if (cmd.command === "say") s.write(transcript("something else"));
    });
    const result = await runListening(stub, { only: ["playback"] });
    expect(result.rows[2].reason).toBe("a transcript arrived before the sound started");
    expect(result.exit).toBe(1);
  });

  it.each([
    ["playback", "Hey jarvis, this is the listening test."],
    ["playback", "something else"],
    ["long-line", "This line is long on purpose."],
  ])("fails %s when a transcript comes after the end: %s", async (step, text) => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
      answerSay(stub, { afterEnd: 60, text })(cmd);
    });
    const result = await runListening(stub, { only: [step] });
    expect(result.rows[2].reason).toBe("a transcript arrived after the playback");
    expect(result.exit).toBe(1);
  });

  it("fails when the playback never starts", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, { only: ["playback"], limits: { say: 100 } });
    expect(result.rows[2].result).toBe("failed");
    expect(result.rows[2].reason).toContain("no started");
  });
});

describe("bob#356 — the mute and cable steps", () => {
  const withEars = (ears: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    healthLine({ ...over, ears: { ...(healthLine().ears as Record<string, unknown>), ...ears } });

  it("passes both when the button and the cable answer", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["mute", "cable"],
      onOut: (text) => {
        if (text.startsWith("Press the mute"))
          setTimeout(() => stub.write(healthLine({ muted: true })), 5);
        if (text === "Press it again.") setTimeout(() => stub.write(healthLine()), 5);
        if (text === "Pull out the cable.") {
          setTimeout(
            () => stub.write(withEars({ state: "error", code: "VOICE_DEVICE_UNAVAILABLE" })),
            5,
          );
        }
        if (text === "Plug it in again.") setTimeout(() => stub.write(healthLine()), 5);
      },
    });
    expect(result.rows.map((r) => `${r.step} ${r.result}`)).toEqual([
      "handshake ok",
      "listening ok",
      "mute ok",
      "cable ok",
    ]);
    expect(result.exit).toBe(0);
  });

  it("fails mute when the button never reports muted", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, { only: ["mute"], limits: { mute: 80 } });
    expect(result.rows[2].result).toBe("failed");
    expect(result.rows[2].reason).toContain("no muted line");
  });

  it("fails cable when the device code never comes", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, { only: ["cable"], limits: { cable: 80 } });
    expect(result.rows[2].result).toBe("failed");
    expect(result.rows[2].reason).toContain("no VOICE_DEVICE_UNAVAILABLE");
  });
});

const COMMAND = join(import.meta.dirname, "..", "..", "..", "scripts", "reachy-listening-test.mjs");

describe("bob#356 — the command", () => {
  it("runs the command file as a process", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") {
        s.write(healthLine({ generation: (cmd.args as Record<string, unknown>).generation }));
      }
    });
    const proc = Bun.spawn(
      [
        "node",
        COMMAND,
        "--socket",
        stub.path,
        "--wake-name",
        "jarvis",
        "--version",
        TEST_SIDECAR_VERSION,
        "--wake-model-sha256",
        TEST_WAKE_PIN,
        "--stt-model-sha256",
        TEST_STT_PIN,
        "--only",
        "listening",
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const code = await proc.exited;
    const text = await new Response(proc.stdout).text();
    expect(code).toBe(0);
    expect(text).toContain("listening  ok");
  });
});

describe("bob#356 — the whole run", () => {
  /** A stand-in that answers every step. */
  async function fullStub() {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
      answerSay(stub)(cmd);
    });
    return stub;
  }

  const driver = (stub: Stub) => (text: string) => {
    if (text.startsWith("Say: ")) {
      setTimeout(() => stub.write(transcript("Hey jarvis, what time is it?")), 1);
    }
    if (text.startsWith("Talk for")) {
      setTimeout(() => stub.write(transcript("weather report forty two")), 1);
    }
    if (text.startsWith("Press the mute"))
      setTimeout(() => stub.write(healthLine({ muted: true })), 1);
    if (text === "Press it again.") setTimeout(() => stub.write(healthLine()), 1);
    if (text === "Pull out the cable.") {
      setTimeout(
        () =>
          stub.write(
            healthLine({
              ears: {
                state: "error",
                code: "VOICE_DEVICE_UNAVAILABLE",
                sttModelHash: TEST_STT_PIN,
              },
            }),
          ),
        1,
      );
    }
    if (text === "Plug it in again.") setTimeout(() => stub.write(healthLine()), 1);
  };

  it("passes every step and keeps the transcripts out of the table", async () => {
    const stub = await fullStub();
    const result = await runListening(stub, { onOut: driver(stub) });
    expect(result.exit).toBe(0);
    expect(result.rows.map((r) => r.step)).toEqual([
      "handshake",
      "listening",
      "phrase",
      "pause",
      "talk",
      "playback",
      "long-line",
      "mute",
      "cable",
    ]);
    expect(result.rows.every((r) => r.result === "ok")).toBe(true);
    const table = result.text.slice(result.text.indexOf("--- steps ---"));
    expect(table).not.toContain("what time is it");
    expect(table).not.toContain("weather report");
    expect(result.text).toContain("heard: Hey jarvis, what time is it?");
  });

  it("skips every later step when listening fails", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") {
        s.write(healthLine({ ears: { state: "error", code: null, sttModelHash: TEST_STT_PIN } }));
      }
    });
    const result = await runListening(stub, { onOut: driver(stub), limits: { listen: 60 } });
    expect(result.exit).toBe(1);
    expect(result.rows.map((r) => `${r.step} ${r.result}`)).toEqual([
      "handshake ok",
      "listening failed",
      "phrase skipped",
      "pause skipped",
      "talk skipped",
      "playback skipped",
      "long-line skipped",
      "mute skipped",
      "cable skipped",
    ]);
  });

  it("asks for capture on one connection only", async () => {
    const stub = await fullStub();
    const result = await runListening(stub, { onOut: driver(stub) });
    expect(result.exit).toBe(0);
    expect(stub.commands[0]).toMatchObject({
      command: "configure",
      args: { capture: true, profile: "voice", wakeName: "jarvis" },
    });
    expect(stub.connections()).toBe(1);
  });
});

describe("bob#356 — a sidecar that cannot listen", () => {
  const SIDECAR = join(import.meta.dirname, "../../../sidecar/reachy-voice/sidecar.py");
  const VERSION = must(
    /^SIDECAR_VERSION = "([^"]+)"$/m.exec(readFileSync(SIDECAR, "utf8"))?.[1],
    "the sidecar version",
  );

  it("fails listening, and sends no say, when the real sidecar has capture off", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "rlst-real-")));
    scratch.push(base);
    const tts = join(base, "tts");
    const work = join(base, "work");
    const socketPath = join(base, "s.sock");
    const { sha } = installVoiceFakes(tts);
    mkdirSync(work);
    chmodSync(work, 0o700);
    const args = {
      "--socket": socketPath,
      "--work-dir": work,
      "--piper": join(tts, "piper"),
      "--piper-model": join(tts, "model.onnx"),
      "--piper-model-sha256": sha,
      "--device-mute": "absent",
    };
    const proc = spawn("python3", ["-I", SIDECAR, ...Object.entries(args).flat()], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    procs.push(proc);
    let log = "";
    proc.stderr?.on("data", (data: Buffer) => {
      log += data.toString();
    });
    const end = Date.now() + 15_000;
    while (!log.includes("listening")) {
      if (Date.now() > end) throw new Error("timed out waiting for the sidecar");
      await new Promise((r) => setTimeout(r, 10));
    }
    for (const step of ["talk", "playback"]) {
      const result = await listeningTest({
        socket: socketPath,
        expect: { ...TEST_EXPECT, version: VERSION },
        only: [step],
        lines: noLines(),
        limits: TEST_LIMITS,
      });
      expect(result.rows[1]).toMatchObject({ step: "listening", result: "failed" });
      expect(result.rows[2]).toMatchObject({ step, result: "skipped" });
      expect(result.exit).toBe(1);
    }
    expect(log).not.toContain("say.");
  }, 30_000);
});

/** Keep the process busy for `ms`, so a line that waits is read late. */
function busy(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* the loop is the point */
  }
}

describe("bob#356 — a step begins with what comes after it", () => {
  it("fails phrase and pause when the sentences arrived before them", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command !== "configure") return;
      s.writeAll([
        healthLine(),
        ...Array.from({ length: 8 }, () => transcript("Hey jarvis, what time is it?")),
      ]);
    });
    const result = await runListening(stub, { only: ["phrase", "pause"] });
    expect(result.rows.map((row) => `${row.step} ${row.result}`)).toEqual([
      "handshake ok",
      "listening ok",
      "phrase failed",
      "pause failed",
    ]);
    expect(result.rows[2].reason).toBe("only 0 of 5 gave a text after the name");
    expect(result.exit).toBe(1);
  });

  it("fails mute and cable when the reports arrived before them", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command !== "configure") return;
      s.writeAll([
        healthLine(),
        healthLine({ muted: true }),
        healthLine(),
        healthLine({
          ears: { state: "error", code: "VOICE_DEVICE_UNAVAILABLE", sttModelHash: TEST_STT_PIN },
        }),
        healthLine(),
      ]);
    });
    const result = await runListening(stub, { only: ["mute", "cable"] });
    expect(result.rows.map((row) => `${row.step} ${row.result}`)).toEqual([
      "handshake ok",
      "listening ok",
      "mute failed",
      "cable failed",
    ]);
    expect(result.rows[2].reason).toContain("no muted line");
    expect(result.rows[3].reason).toContain("no VOICE_DEVICE_UNAVAILABLE");
    expect(result.exit).toBe(1);
  });
});

describe("bob#356 — a line that came in time is not lost", () => {
  it("counts a transcript that waits while the process is busy over the end of the window", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["talk"],
      limits: { talk: 150 },
      onOut: (text) => {
        if (text.startsWith("Talk for")) {
          setTimeout(
            () =>
              stub.writeAll([
                transcript("so the weather is fine today"),
                transcript("Hey jarvis, what time is it?"),
              ]),
            1,
          );
        }
        if (text.startsWith("heard: ")) busy(200);
      },
    });
    expect(result.rows[2]).toMatchObject({ step: "talk", result: "failed" });
    expect(result.rows[2].reason).toContain("had the name");
    expect(result.exit).toBe(1);
  });
});

describe("bob#356 — bob's limits for a playback", () => {
  const START = 1_000;
  const END_LIMIT = 200;

  it.each([
    ["started", 0, "ok"],
    ["started", 1, "failed"],
    ["ended", 0, "ok"],
    ["ended", 1, "failed"],
  ] as const)("%s at the limit plus %d ms", async (phase, after, expected) => {
    const clock = { t: START };
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
      if (cmd.command !== "say") return;
      const id = (cmd.args as Record<string, unknown>).playbackId as string;
      setTimeout(() => {
        clock.t = START + TEST_LIMITS.say + (phase === "started" ? after : 0);
        s.write(playback(id, "started"));
        if (phase === "started" && after === 1) return;
        setTimeout(() => {
          clock.t = START + TEST_LIMITS.say + END_LIMIT + (phase === "ended" ? after : 0);
          s.write(playback(id, "ended"));
        }, 2);
      }, 1);
    });
    const result = await runListening(stub, {
      only: ["playback"],
      limits: { ended: END_LIMIT },
      now: () => clock.t,
    });
    expect(result.rows[2].result).toBe(expected);
    if (expected === "failed") {
      expect(result.rows[2].reason).toBe(
        phase === "started" ? "no started within 500 ms" : "no ended within 200 ms",
      );
    }
    expect(result.exit).toBe(expected === "ok" ? 0 : 1);
  });
});

const baseArgs = (socket: string) => [
  "--socket",
  socket,
  "--wake-name",
  "jarvis",
  "--version",
  TEST_SIDECAR_VERSION,
  "--wake-model-sha256",
  TEST_WAKE_PIN,
  "--stt-model-sha256",
  TEST_STT_PIN,
];

/** A stand-in that answers the handshake and then sends one transcript every
 *  20 ms for a second and a half, so every prompt of `phrase` is answered. */
async function talkingStub(text: string): Promise<Stub> {
  return startStub((cmd, s) => {
    if (cmd.command !== "configure") return;
    const args = cmd.args as Record<string, unknown>;
    s.write(healthLine({ generation: args.generation, wakeName: args.wakeName }));
    for (let i = 0; i < 25; i++) {
      setTimeout(() => s.write(transcript(text)), 20 * (i + 1));
    }
  });
}

describe("bob#356 — the words of a transcript only on a terminal", () => {
  const SENTINEL = "the-words-of-the-person";

  it("shows the words in the library only when it is asked to", async () => {
    const hidden: string[] = [];
    const shown: string[] = [];
    // A stand-in for each run: the lines still to come are for its own connection.
    const run = async (out: string[], extra: Record<string, unknown>) =>
      listeningTest({
        socket: (await talkingStub(`Hey jarvis, ${SENTINEL}`)).path,
        expect: TEST_EXPECT,
        only: ["phrase"],
        lines: noLines(),
        out: (text: string) => out.push(text),
        limits: TEST_LIMITS,
        ...extra,
      });
    await run(hidden, {});
    expect(hidden.some((line) => line.includes(SENTINEL))).toBe(false);
    expect(hidden.some((line) => line.includes("characters, shown only on a terminal"))).toBe(true);
    await run(shown, { showText: true });
    expect(shown.some((line) => line.includes(SENTINEL))).toBe(true);
  });

  it("keeps a transcript out of a pipe", async () => {
    const stub = await talkingStub(`Hey jarvis, ${SENTINEL}`);
    const proc = Bun.spawn(["node", COMMAND, ...baseArgs(stub.path), "--only", "phrase"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await proc.exited;
    const text =
      (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
    expect(code).toBe(0);
    expect(text).not.toContain(SENTINEL);
    expect(text).toContain("characters, shown only on a terminal");
  }, 20_000);

  it("shows a transcript on a real terminal", async () => {
    const stub = await talkingStub(`Hey jarvis, ${SENTINEL}`);
    const proc = Bun.spawn(
      [
        "python3",
        "-c",
        "import pty, sys\nsys.exit(pty.spawn(sys.argv[1:]))",
        "node",
        COMMAND,
        ...baseArgs(stub.path),
        "--only",
        "phrase",
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const code = await proc.exited;
    const text =
      (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
    expect(code).toBe(0);
    expect(text).toContain(SENTINEL);
  }, 20_000);

  it("prints no escape character that was typed as an argument", async () => {
    const stub = await startStub(() => {});
    const unknown = Bun.spawn(["node", COMMAND, ...baseArgs(stub.path), "\u001b[31m--bogus"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const unknownCode = await unknown.exited;
    const unknownText =
      (await new Response(unknown.stdout).text()) + (await new Response(unknown.stderr).text());
    expect(unknownCode).toBe(2);
    expect(unknownText).toContain("--bogus");
    expect(unknownText).not.toContain("\u001b");

    const bannerArgs = baseArgs("/tmp/\u001b[31mno-such-socket.sock");
    const banner = Bun.spawn(["node", COMMAND, ...bannerArgs, "--only", "listening"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const bannerCode = await banner.exited;
    const bannerText = await new Response(banner.stdout).text();
    expect(bannerCode).toBe(1);
    expect(bannerText).toContain("for the wake name jarvis");
    expect(bannerText).not.toContain("\u001b");
  });
});

/** Run the command as a process, with each line of its output handed to
 *  `onLine` as it arrives. */
async function drive(
  stub: Stub,
  args: string[],
  onLine: (text: string) => void = () => {},
  stdin: "ignore" | { text: string; afterMs: number } = "ignore",
): Promise<{ code: number; sentinel: number; text: string; lines: string[] }> {
  const proc = Bun.spawn(["node", COMMAND, ...baseArgs(stub.path), ...args], {
    stdin: stdin === "ignore" ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (stdin !== "ignore") {
    const { text, afterMs } = stdin;
    setTimeout(() => {
      proc.stdin.write(text);
      proc.stdin.flush();
    }, afterMs);
  }
  const lines: string[] = [];
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = proc.stdout.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value);
    let at = buffer.indexOf("\n");
    while (at >= 0) {
      const text = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      lines.push(text);
      onLine(text);
      at = buffer.indexOf("\n");
    }
  }
  const code = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  return { code, sentinel: 0, text: `${lines.join("\n")}\n${stderr}`, lines };
}

/** The steps of the table the command printed. */
const tableSteps = (lines: string[]) => {
  const at = lines.indexOf("--- steps ---");
  return lines
    .slice(at + 1)
    .filter((line) => !line.startsWith("exit:"))
    .map((line) => line.split(/\s+/)[0]);
};

describe("bob#356 — the command as a process", () => {
  it("asks for capture on, with its own generation", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command !== "configure") return;
      const args = cmd.args as Record<string, unknown>;
      s.write(healthLine({ generation: args.generation }));
    });
    const result = await drive(stub, ["--only", "listening"]);
    expect(result.code).toBe(0);
    expect(stub.commands[0]).toMatchObject({
      command: "configure",
      args: { capture: true, profile: "voice", wakeName: "jarvis" },
    });
    expect(typeof (stub.commands[0].args as Record<string, unknown>).generation).toBe("number");
  }, 20_000);

  it("exits 1 when a step fails", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine({ version: "other" }));
    });
    const result = await drive(stub, ["--only", "listening"]);
    expect(result.code).toBe(1);
    expect(result.lines[result.lines.indexOf("--- steps ---") + 1]).toContain("handshake");
    expect(result.text).toContain("exit: a step did not pass");
  }, 20_000);

  it("skips the step that runs when the person presses Enter", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command !== "configure") return;
      s.write(
        healthLine({
          ears: { state: "error", code: "VOICE_CAPTURE_INCONCLUSIVE", sttModelHash: TEST_STT_PIN },
        }),
      );
    });
    const result = await drive(stub, ["--only", "listening"], () => {}, {
      text: "\n",
      afterMs: 300,
    });
    expect(result.code).toBe(1);
    expect(result.text).toContain("listening  skipped");
  }, 20_000);

  it("runs the listening step before mute and cable, and nothing else", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command !== "configure") return;
      const args = cmd.args as Record<string, unknown>;
      s.write(healthLine({ generation: args.generation }));
    });
    // The generation is the one the command sent, read when the line is made.
    const line = (over: Record<string, unknown> = {}) =>
      healthLine({
        generation: (stub.commands[0]?.args as Record<string, unknown>)?.generation,
        ...over,
      });
    const result = await drive(stub, ["--only", "mute,cable"], (text) => {
      if (text.startsWith("Press the mute")) {
        setTimeout(() => stub.write(line({ muted: true })), 5);
      }
      if (text === "Press it again.") setTimeout(() => stub.write(line()), 5);
      if (text === "Pull out the cable.") {
        setTimeout(
          () =>
            stub.write(
              line({
                ears: {
                  state: "error",
                  code: "VOICE_DEVICE_UNAVAILABLE",
                  sttModelHash: TEST_STT_PIN,
                },
              }),
            ),
          5,
        );
      }
      if (text === "Plug it in again.") setTimeout(() => stub.write(line()), 5);
    });
    expect(result.code).toBe(0);
    expect(tableSteps(result.lines)).toEqual(["handshake", "listening", "mute", "cable"]);
  }, 20_000);

  it.each([
    [["--only", ""], "names no step"],
    [["--socket", "again.sock"], "is given twice"],
    [["--socket"], "needs a value"],
  ])(
    "refuses %j with exit 2",
    async (args, words) => {
      const stub = await startStub(() => {});
      const result = await drive(stub, args);
      expect(result.code).toBe(2);
      expect(result.text).toContain(words);
      expect(stub.connections()).toBe(0);
    },
    20_000,
  );

  it("says interrupted on Ctrl-C", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command !== "configure") return;
      const args = cmd.args as Record<string, unknown>;
      s.write(
        healthLine({
          generation: args.generation,
          ears: { state: "error", code: "VOICE_CAPTURE_INCONCLUSIVE", sttModelHash: TEST_STT_PIN },
        }),
      );
    });
    const proc = Bun.spawn(["node", COMMAND, ...baseArgs(stub.path), "--only", "listening"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    setTimeout(() => proc.kill("SIGINT"), 400);
    const code = await proc.exited;
    const text = await new Response(proc.stdout).text();
    expect(code).toBe(130);
    expect(text.trim().split("\n").pop()).toBe("interrupted");
  }, 20_000);
});

describe("bob#356 — what the steps already decide", () => {
  it("keeps bob's talk limit", () => {
    expect(DEFAULT_LIMITS.talk).toBe(60_000);
  });

  it("passes phrase with four of five and pause with two of three", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["phrase", "pause"],
      limits: { phrase: 40, pause: 40 },
      onOut: (text) => {
        if (text.startsWith("Say: ")) {
          const attempt = /\((\d+)\/(\d+)\)/.exec(text);
          const [i, of] = [Number(attempt?.[1]), Number(attempt?.[2])];
          // phrase: the first four; pause: the first two.
          if ((of === 5 && i <= 4) || (of === 3 && i <= 2)) {
            setTimeout(() => stub.write(transcript("Hey jarvis, what time is it?")), 1);
          }
        }
      },
    });
    expect(result.rows[2]).toMatchObject({ step: "phrase", result: "ok", note: "after-name 4/5" });
    expect(result.rows[3]).toMatchObject({ step: "pause", result: "ok", note: "after-name 2/3" });
    expect(result.exit).toBe(0);
  });

  it("fails talk when the name comes alone", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["talk"],
      limits: { talk: 120 },
      onOut: (text) => {
        if (text.startsWith("Talk for")) {
          setTimeout(() => stub.write(transcript("Hey jarvis.")), 1);
        }
      },
    });
    expect(result.rows[2]).toMatchObject({ step: "talk", result: "failed" });
    expect(result.rows[2].reason).toBe("1 of the transcripts had the name");
    expect(result.exit).toBe(1);
  });

  it("fails mute while the button is still muted", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["mute"],
      limits: { mute: 80 },
      onOut: (text) => {
        if (text.startsWith("Press the mute")) {
          setTimeout(() => stub.write(healthLine({ muted: true })), 1);
        }
        if (text === "Press it again.") {
          setTimeout(() => stub.write(healthLine({ muted: true })), 1);
        }
      },
    });
    expect(result.rows[2]).toMatchObject({ step: "mute", result: "failed" });
    expect(result.rows[2].reason).toBe("no unmuted, listening line within 80 ms");
    expect(result.exit).toBe(1);
  });

  it("fails cable when the device does not come back", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub, {
      only: ["cable"],
      limits: { cable: 80 },
      onOut: (text) => {
        if (text === "Pull out the cable.") {
          setTimeout(
            () =>
              stub.write(
                healthLine({
                  ears: {
                    state: "error",
                    code: "VOICE_DEVICE_UNAVAILABLE",
                    sttModelHash: TEST_STT_PIN,
                  },
                }),
              ),
            1,
          );
        }
      },
    });
    expect(result.rows[2]).toMatchObject({ step: "cable", result: "failed" });
    expect(result.rows[2].reason).toBe("no listening line within 80 ms after the cable went back");
    expect(result.exit).toBe(1);
  });
});

describe("bob#356 — the playback reports", () => {
  it("sends both texts, and takes only its own id", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
      if (cmd.command !== "say") return;
      const id = (cmd.args as Record<string, unknown>).playbackId as string;
      // A report for another playback does nothing.
      setTimeout(
        () => stub.write(playback("play_00000000-0000-4000-8000-000000000000", "failed")),
        1,
      );
      setTimeout(() => stub.write(playback(id, "started")), 5);
      setTimeout(() => stub.write(playback(id, "ended")), 30);
    });
    const result = await runListening(stub, { only: ["playback", "long-line"] });
    expect(result.exit).toBe(0);
    const says = stub.commands.filter((cmd) => cmd.command === "say");
    expect(says.map((cmd) => (cmd.args as Record<string, unknown>).text)).toEqual([
      playbackSentence("jarvis"),
      LONG_LINE,
    ]);
    const ids = says.map((cmd) => (cmd.args as Record<string, unknown>).playbackId);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids.every((id) => typeof id === "string" && id.startsWith("play_"))).toBe(true);
  });

  it.each([
    ["ended", "the playback ended before it started"],
    ["failed", "the playback failed before it started"],
    ["cancelled", "the playback cancelled before it started"],
  ])("fails when the playback reports %s first", async (phase, reason) => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
      if (cmd.command !== "say") return;
      const id = (cmd.args as Record<string, unknown>).playbackId as string;
      setTimeout(() => stub.write(playback(id, phase)), 5);
    });
    const result = await runListening(stub, { only: ["playback"], limits: { say: 200 } });
    expect(result.rows[2]).toMatchObject({ step: "playback", result: "failed" });
    expect(result.rows[2].reason).toBe(reason);
    expect(result.exit).toBe(1);
  });

  it.each([
    ["failed", "the playback failed"],
    ["cancelled", "the playback cancelled"],
  ])("fails when the playback reports %s after started", async (phase, reason) => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
      if (cmd.command !== "say") return;
      const id = (cmd.args as Record<string, unknown>).playbackId as string;
      setTimeout(() => stub.write(playback(id, "started")), 5);
      setTimeout(() => stub.write(playback(id, phase)), 20);
    });
    const result = await runListening(stub, { only: ["playback"], limits: { ended: 300 } });
    expect(result.rows[2]).toMatchObject({ step: "playback", result: "failed" });
    expect(result.rows[2].reason).toBe(reason);
    expect(result.exit).toBe(1);
  });

  it.each([
    [0, 0],
    [1, 1],
  ])("uses the calculated limit for ended, %d ms past it", async (after, expected) => {
    const clock = { t: 1_000 };
    let printedLimit = 0;
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
      if (cmd.command !== "say") return;
      const id = (cmd.args as Record<string, unknown>).playbackId as string;
      setTimeout(() => stub.write(playback(id, "started")), 5);
      setTimeout(() => {
        const say = stub.commands.find((cmd) => cmd.command === "say") as Record<string, unknown>;
        expect((say.args as Record<string, unknown>).text).toBe(playbackSentence("jarvis"));
      }, 10);
    });
    const result = await runListening(stub, {
      only: ["playback"],
      now: () => clock.t,
      onOut: (text) => {
        const printed = /it has (\d+) ms to end/.exec(text);
        if (!printed) return;
        const limit = Number(printed[1]);
        printedLimit = limit;
        const say = must(stub.commands.find((cmd) => cmd.command === "say"));
        const id = (say.args as Record<string, unknown>).playbackId as string;
        clock.t = 1_000 + limit + after;
        stub.write(playback(id, "ended"));
      },
    });
    expect(result.rows[2].result).toBe(expected === 0 ? "ok" : "failed");
    if (expected !== 0) expect(result.rows[2].reason).toBe(`no ended within ${printedLimit} ms`);
    expect(result.exit).toBe(expected === 0 ? 0 : 1);
  });
});
