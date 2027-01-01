// bob#356 — the guided listening test, driven against a stand-in sidecar on a
// REAL local UNIX socket, with short time limits.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_LIMITS,
  holdsSentence,
  LONG_LINE,
  listeningTest,
  playbackSentence,
} from "../../../scripts/lib/reachy-listening-test.mjs";
import { VOICE_PROTOCOL } from "../../../src/capabilities/reachy/wire.js";
import { TEST_SIDECAR_VERSION, TEST_STT_PIN, TEST_WAKE_PIN } from "./handshake.js";

const scratch: string[] = [];
const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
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
  quiet: 40,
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
    ears: { state: "listening", code: null, sttModelHash: TEST_STT_PIN },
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
  close: () => void;
  socket: () => Socket | undefined;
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
      if (last) last.write(line(obj));
    },
    close: () => {
      const last = sockets[sockets.length - 1];
      if (last) last.destroy();
    },
    socket: () => sockets[sockets.length - 1],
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
  opts: { only?: string[]; lines?: AsyncIterable<string>; limits?: Record<string, number> } = {},
) {
  const out: string[] = [];
  const result = await listeningTest({
    socket: stub.path,
    expect: TEST_EXPECT,
    only: opts.only,
    lines: opts.lines ?? noLines(),
    out: (text) => out.push(text),
    limits: { ...TEST_LIMITS, ...(opts.limits ?? {}) },
  });
  return { ...result, out, text: out.join("\n") };
}

describe("bob#356 — the guided listening test", () => {
  it("keeps the real limits as defaults", () => {
    expect(DEFAULT_LIMITS.listen).toBe(60_000);
    expect(DEFAULT_LIMITS.phrase).toBe(20_000);
    expect(DEFAULT_LIMITS.quiet).toBe(500);
    expect(DEFAULT_LIMITS.echo).toBe(10_000);
    expect(LONG_LINE.length).toBe(500);
    expect(LONG_LINE.endsWith(".")).toBe(true);
    expect(holdsSentence(playbackSentence("jarvis"))).toBe(true);
  });

  it("passes the mouth check and the listening step", async () => {
    const stub = await startStub((cmd, s) => {
      if (cmd.command === "configure") s.write(healthLine());
    });
    const result = await runListening(stub);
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
    expect(result.rows[1]).toMatchObject({ step: "listening", result: "skipped" });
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
    expect(result.rows[1].reason).toContain("did not report listening");
  });

  const notListening = healthLine({
    ears: { state: "error", code: "VOICE_CAPTURE_INCONCLUSIVE", sttModelHash: TEST_STT_PIN },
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
