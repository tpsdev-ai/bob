// bob#356 V2b — both sides of the playback line together: the REAL sidecar
// (sidecar/reachy-voice/sidecar.py, with its capture switched on, a stand-in
// Piper and a stand-in sounddevice) and bob's REAL capability over the real
// UNIX-socket client. Nothing here opens an audio device or plays sound.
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  orgEventRecordId,
  type WiredReachy,
  wireReachyCapability,
} from "../../../src/capabilities/reachy/capability.js";
import { UnixSocketReachyClient } from "../../../src/capabilities/reachy/client.js";
import type { OrgEvent } from "../../../src/capabilities/reachy/policy.js";
import { must, TEST_CAPTURE_ON } from "./handshake.js";
import { installVoiceFakes } from "./voice-output-fakes.js";

const SIDECAR = join(import.meta.dirname, "../../../sidecar/reachy-voice/sidecar.py");
const VERSION = must(
  /^SIDECAR_VERSION = "([^"]+)"$/m.exec(readFileSync(SIDECAR, "utf8"))?.[1],
  "the sidecar version",
);
// Runs the sidecar (argv[1]) as a module with its capture switched on.
const CAPTURE_ON = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("reachy_sidecar", sys.argv[1])
sidecar = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sidecar)
sidecar.Session.capture = True
raise SystemExit(sidecar.main(sys.argv[2:]))
`;

const scratch: string[] = [];
const procs: ChildProcess[] = [];
const clients: UnixSocketReachyClient[] = [];
afterAll(() => {
  for (const c of clients) c.disconnect();
  for (const p of procs) p.kill();
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The sidecar and bob, connected and past the handshake. */
async function pair() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rv-both-")));
  scratch.push(base);
  const [tts, work, socket] = ["tts", "work", "s.sock"].map((name) => join(base, name)) as [
    string,
    string,
    string,
  ];
  const { sha } = installVoiceFakes(tts);
  mkdirSync(work);
  chmodSync(work, 0o700);
  const args = {
    ...{ "--socket": socket, "--work-dir": work, "--piper": join(tts, "piper") },
    ...{ "--piper-model": join(tts, "model.onnx"), "--piper-model-sha256": sha },
    "--device-mute": "absent",
  };
  const proc = spawn("python3", ["-I", "-c", CAPTURE_ON, SIDECAR, ...Object.entries(args).flat()], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  procs.push(proc);
  let sidecarLog = "";
  proc.stderr?.on("data", (data: Buffer) => {
    sidecarLog += data.toString();
  });
  await until(() => sidecarLog.includes("listening"), "the sidecar");

  const events: OrgEvent[] = [];
  const logs: string[] = [];
  /** Each playback line with what bob made of it. */
  const reports: Array<{ playbackId: string; phase: string; decision: unknown }> = [];
  const client = new UnixSocketReachyClient({ socket });
  clients.push(client);
  let wired!: WiredReachy;
  let chain: Promise<unknown> = Promise.resolve();
  client.onLine((raw) => {
    chain = chain.then(async () => {
      const decision = await wired.handleLine(raw);
      const line = raw as { type: string; playbackId: string; phase: string };
      const { type, playbackId, phase } = line;
      if (type === "playback") reports.push({ playbackId, phase, decision });
    });
  });
  wired = wireReachyCapability({
    pi: { registerTool() {} },
    commands: client,
    memory: {
      async writePrivate() {
        throw new Error("no memory write is expected under the voice profile");
      },
    },
    store: {
      async write(event) {
        events.push(event);
        return { id: orgEventRecordId(event) };
      },
      async getById(id) {
        return events.find((event) => orgEventRecordId(event) === id) ?? null;
      },
    },
    state: {
      ...{ profile: "voice", wakeName: "jarvis", enrolment: {}, mute: false },
      ...{ nowMs: () => Date.now(), roomSpeechOrigins: ["run"] },
    },
    sidecarVersion: VERSION,
    ...TEST_CAPTURE_ON,
    readOrigin: () => ({ kind: "run" }),
    log: (message) => logs.push(message),
  });
  await client.connect();
  await wired.connected();
  await until(() => wired.link().phase === "ready", "the handshake");
  /** The playback id of bob's last say. */
  const said = () =>
    events
      .filter(({ kind }) => kind === "reachy.say")
      .at(-1)
      ?.targetIds?.find((id) => id.startsWith("play_"));
  return { tts, wired, events, logs, reports, said, sidecarLog: () => sidecarLog };
}

describe("bob#356 V2b — the real sidecar's reports at bob's real capability", () => {
  it("bob takes started and ended for its own line, and then speaks the next", async () => {
    const p = await pair();
    for (const [i, text] of ["the first line", "the second line"].entries()) {
      expect(await p.wired.speak(text)).toMatchObject({ kind: "admitted" });
      const playbackId = must(p.said(), "the playback id");
      await until(() => p.reports.length === 2 * (i + 1), "both reports");
      expect(p.reports.slice(2 * i)).toEqual([
        { playbackId, phase: "started", decision: { kind: "none" } },
        { playbackId, phase: "ended", decision: { kind: "none" } },
      ]);
    }
    expect(p.wired.link().phase).toBe("ready");
  }, 30_000);

  it("a line whose first write fails is started and failed, and the next line is spoken", async () => {
    const p = await pair();
    const marker = join(p.tts, "lib", "write-fails");
    writeFileSync(marker, "");
    expect(await p.wired.speak("the first line")).toMatchObject({ kind: "admitted" });
    await until(() => p.reports.length === 2, "both reports");
    expect(p.reports.map(({ phase, decision }) => [phase, decision])).toEqual([
      ["started", { kind: "none" }],
      ["failed", { kind: "none" }],
    ]);
    expect(p.wired.link().phase).toBe("ready");
    rmSync(marker);
    expect(await p.wired.speak("the second line")).toMatchObject({ kind: "admitted" });
    await until(() => p.reports.length === 4, "the next line's reports");
    expect(p.reports.slice(2).map(({ phase }) => phase)).toEqual(["started", "ended"]);
  }, 30_000);

  it("a line that Piper cannot make is failed alone, and bob closes the link", async () => {
    const p = await pair();
    expect(await p.wired.speak("piper-fails")).toMatchObject({ kind: "admitted" });
    await until(() => p.reports.length === 1, "the report");
    expect(p.reports).toEqual([
      {
        playbackId: must(p.said(), "the playback id"),
        phase: "failed",
        decision: {
          ...{ kind: "refused", action: "playback" },
          reason: "playback not confirmed: PLAYBACK_UNCONFIRMED",
        },
      },
    ]);
    expect(p.wired.link().phase).toBe("disconnected");
    await until(() => p.sidecarLog().includes("disconnected"), "the sidecar to see the close");
  }, 30_000);
});
