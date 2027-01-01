// bob#356 V2b slice 1b, part 2 — bob waits for the sidecar's playback report,
// and a voice turn gets only the words after the wake name.
//
// The wire shape is checked through the real decoder. The playback rules are
// exercised through the real capability on a REAL local UNIX socket, with a
// sidecar stand-in that answers the handshake and writes `playback` lines;
// `afterName` is checked on its own table and once through the capability.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type OrgEventStore,
  orgEventRecordId,
  type PiLike,
  type WiredReachy,
  wireReachyCapability,
} from "../../../src/capabilities/reachy/capability.js";
import { UnixSocketReachyClient } from "../../../src/capabilities/reachy/client.js";
import type { OrgEvent, PolicyState } from "../../../src/capabilities/reachy/policy.js";
import { afterName } from "../../../src/capabilities/reachy/policy.js";
import { decodeLine, VOICE_PROTOCOL } from "../../../src/capabilities/reachy/wire.js";
import {
  AFTER_CONNECT_MS,
  TEST_CAPTURE_ON,
  TEST_SIDECAR_VERSION,
  TEST_STT_PIN,
  TEST_WAKE_PIN,
  testClock,
} from "./handshake.js";

const scratch: string[] = [];
const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

const UUID = /^play_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("bob#356 V2b — the playback line is strict", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  it("accepts only type, a bob-form playbackId and one of the three phases", () => {
    expect(UUID.test(`play_${id}`)).toBe(true);
    const line = { type: "playback", playbackId: `play_${id}`, phase: "started" };
    expect(decodeLine(line)).toEqual({
      kind: "playback",
      playback: { playbackId: `play_${id}`, phase: "started" },
    });
    for (const bad of [
      { ...line, extra: true },
      { ...line, playbackId: "play_1" },
      { ...line, phase: "cancelled" },
    ]) {
      expect(decodeLine(bad).kind).toBe("malformed");
    }
  });
});

describe("bob#356 V2b — afterName keeps the original text after the best match", () => {
  const jarvis = "jarvis";
  it.each([
    [
      "the end of the week. Hey Jarvis, what time is my next meeting?",
      jarvis,
      "what time is my next meeting?",
    ],
    ["service. Hey Jarvis, who is Jarvis?", jarvis, "who is Jarvis?"],
    ["Travis, hey Javis, don't forget", jarvis, "don't forget"],
    ["jarvis, turn it up", jarvis, "turn it up"],
    ["Sherlockian", "sherlock", null],
    ["Hey Jarvis.", jarvis, ""],
    ["no name in this text", jarvis, null],
    ["the end. Hey Jarvis, open the door", "hey jarvis", "open the door"],
    ["we spoke with Jarvis. Hey Jarvis, stop", jarvis, "Hey Jarvis, stop"],
    ["Dervis, and Jarvis, open the door", jarvis, "open the door"],
  ])("%s (name %s)", (text, name, expected) => {
    expect(afterName(text, name)).toBe(expected as string | null);
  });
});

class FakeStore implements OrgEventStore {
  readonly all: OrgEvent[] = [];
  private readonly byId = new Map<string, OrgEvent>();
  async write(event: OrgEvent): Promise<{ id: string }> {
    const id = orgEventRecordId(event);
    this.byId.set(id, event);
    this.all.push(event);
    return { id };
  }
  async getById(id: string): Promise<OrgEvent | null> {
    return this.byId.get(id) ?? null;
  }
}
const noPi: PiLike = { registerTool() {} };

async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A sidecar stand-in on a real UNIX socket: it answers `configure` with a
 *  capture-on, trained, listening health line, records every `say`, and lets a
 *  test write a `playback` line to the current connection. */
async function standIn() {
  const dir = mkdtempSync(join(tmpdir(), "rvpb-"));
  scratch.push(dir);
  const path = join(dir, "s.sock");
  const says: Record<string, unknown>[] = [];
  let current: Socket | undefined;
  const server = createServer((conn) => {
    current = conn;
    let buffer = "";
    conn.on("data", (chunk) => {
      buffer += chunk.toString();
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const raw = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (raw.trim() === "") continue;
        const cmd = JSON.parse(raw) as { command?: string; args?: Record<string, unknown> };
        if (cmd.command === "configure") {
          const args = cmd.args ?? {};
          const health: Record<string, unknown> = {
            type: "health",
            protocol: VOICE_PROTOCOL,
            version: TEST_SIDECAR_VERSION,
            profile: "voice",
            generation: args.generation,
            wakeName: args.wakeName,
            muted: false,
            ok: true,
            capture: true,
            mode: "trained",
            trainedPhrase: args.wakeName,
            modelHash: TEST_WAKE_PIN,
            ears: { state: "listening", code: null, sttModelHash: TEST_STT_PIN },
          };
          conn.write(`${JSON.stringify(health)}\n`);
        } else if (cmd.command === "say") {
          says.push(cmd.args ?? {});
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, () => resolve()));
  const write = (line: unknown): void => {
    if (current === undefined) throw new Error("no sidecar connection");
    current.write(`${JSON.stringify(line)}\n`);
  };
  return { path, says, write };
}

/** A voice-profile capability whose sidecar is the stand-in on a real socket,
 *  on a clock the case moves. Inbound lines are handled in arrival order. */
function world(
  path: string,
  writeLine: (line: unknown) => void,
  playbackMs?: (text: string) => number,
) {
  const store = new FakeStore();
  const logs: string[] = [];
  const submitted: string[] = [];
  const clock = testClock();
  const state: PolicyState = {
    profile: "voice",
    wakeName: "jarvis",
    enrolment: {},
    mute: false,
    nowMs: () => 1_000,
    roomSpeechOrigins: ["run"],
  };
  const client = new UnixSocketReachyClient({ socket: path });
  const seen: unknown[] = [];
  let chain: Promise<unknown> = Promise.resolve();
  let wired!: WiredReachy;
  client.onLine((line) => {
    seen.push(line);
    chain = chain.then(() => wired.handleLine(line));
  });
  wired = wireReachyCapability({
    pi: noPi,
    commands: client,
    memory: {
      async writePrivate() {
        throw new Error("no memory write is expected under the voice profile");
      },
    },
    store,
    state,
    sidecarVersion: TEST_SIDECAR_VERSION,
    ...TEST_CAPTURE_ON,
    monotonicMs: clock.now,
    ...(playbackMs === undefined ? {} : { playbackMs }),
    readOrigin: () => ({ kind: "run" }),
    admitVoiceTurn: async (_origin, text) => {
      submitted.push(text);
      return [];
    },
    log: (m) => logs.push(m),
  });
  const connect = async (): Promise<void> => {
    await client.connect();
    await wired.connected();
    await until(() => wired.link().phase === "ready", "the handshake");
    clock.advance(AFTER_CONNECT_MS + 1);
  };
  const deliver = async (line: unknown): Promise<void> => {
    const before = seen.length;
    writeLine(line);
    await until(() => seen.length > before, "the playback line");
    await chain;
  };
  const say = async (text: string): Promise<string> => {
    expect(await wired.speak(text)).toMatchObject({ kind: "admitted" });
    const event = [...store.all].reverse().find((e) => e.kind === "reachy.say");
    const id = event?.targetIds?.find((t) => UUID.test(t));
    if (id === undefined) throw new Error("the say carries no playback id");
    return id;
  };
  const transcript = (text: string) =>
    wired.handleLine({ type: "transcript", text, ts: "t", wakeHeard: true });
  return {
    wired,
    store,
    logs,
    submitted,
    clock,
    client,
    connect,
    deliver,
    say,
    transcript,
    disconnect: () => {
      client.disconnect();
      wired.disconnected();
    },
  };
}

async function setup(playbackMs?: (text: string) => number) {
  const sidecar = await standIn();
  const w = world(sidecar.path, sidecar.write, playbackMs);
  await w.connect();
  return { sidecar, w };
}

const droppedByPlayback = "reachy: dropped a transcript (echo guard: playback); not admitted";

describe("bob#356 V2b — a playback line moves the guard's end", () => {
  it("an ended later than the estimate keeps the guard until the terminal plus 500 ms", async () => {
    const { w } = await setup(() => 100);
    const id = await w.say("the meeting is at noon");
    w.clock.advance(400);
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    w.clock.advance(300); // 700: past the estimate, before the terminal plus the tail
    expect(await w.transcript("jarvis, what is on the calendar")).toEqual({ kind: "none" });
    expect(w.logs).toContain(droppedByPlayback);
    w.clock.advance(200); // 900: the terminal plus the tail has passed
    expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
      kind: "admitted",
    });
  });

  it("an ended earlier than the estimate does not shorten the guard", async () => {
    const { w } = await setup(() => 1_000);
    const id = await w.say("the meeting is at noon");
    w.clock.advance(10);
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    w.clock.advance(989); // 999: the estimate still holds
    expect(await w.transcript("jarvis, what is on the calendar")).toEqual({ kind: "none" });
    expect(w.logs).toContain(droppedByPlayback);
    w.clock.advance(1); // 1,000
    expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
      kind: "admitted",
    });
  });

  it("a failed counts like an ended", async () => {
    const { w } = await setup(() => 100);
    const id = await w.say("the meeting is at noon");
    w.clock.advance(400);
    await w.deliver({ type: "playback", playbackId: id, phase: "failed" });
    w.clock.advance(300);
    expect(await w.transcript("jarvis, what is on the calendar")).toEqual({ kind: "none" });
    expect(w.logs).toContain(droppedByPlayback);
  });

  it("no terminal closes the link at the estimate plus 5 s and audits without text", async () => {
    const { w } = await setup(() => 10);
    await w.say("the meeting is at noon");
    await new Promise((r) => setTimeout(r, 4_900));
    expect(w.wired.link().phase).toBe("ready");
    await until(() => w.wired.link().phase === "disconnected", "PLAYBACK_UNCONFIRMED", 2_000);
    expect(w.logs).toContain("reachy: playback not confirmed (PLAYBACK_UNCONFIRMED); disconnected");
    const event = w.store.all.find((e) => e.kind === "reachy.playback.unconfirmed");
    expect(event?.targetIds).toEqual([]);
    expect(event?.summary).not.toContain("meeting");
  }, 10_000);

  it("an unknown playback id changes nothing", async () => {
    const { w } = await setup(() => 100);
    await w.deliver({
      type: "playback",
      playbackId: "play_44444444-4444-4444-8444-444444444444",
      phase: "started",
    });
    expect(w.wired.link().phase).toBe("ready");
    expect(w.logs).toContain("reachy: dropped a playback line (unknown playback id); no change");
  });

  it("an id from the connection before changes nothing", async () => {
    const { w } = await setup(() => 60_000);
    const id = await w.say("the meeting is at noon");
    w.disconnect();
    await w.connect();
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    expect(w.wired.link().phase).toBe("ready");
    expect(w.logs).toContain("reachy: dropped a playback line (unknown playback id); no change");
  });

  it("a second ended changes nothing", async () => {
    const { w } = await setup(() => 100);
    const id = await w.say("the meeting is at noon");
    w.clock.advance(400);
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    w.clock.advance(300);
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    expect(w.logs).toContain("reachy: dropped a playback line (phase already seen); no change");
    w.clock.advance(300); // 1,000: only the first ended's 900 applies
    expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
      kind: "admitted",
    });
  });

  it("a started after ended changes nothing", async () => {
    const { w } = await setup(() => 100);
    const id = await w.say("the meeting is at noon");
    w.clock.advance(400);
    await w.deliver({ type: "playback", playbackId: id, phase: "ended" });
    await w.deliver({ type: "playback", playbackId: id, phase: "started" });
    expect(w.logs).toContain("reachy: dropped a playback line (phase already seen); no change");
    w.clock.advance(600);
    expect(await w.transcript("jarvis, what is on the calendar")).toMatchObject({
      kind: "admitted",
    });
  });
});

describe("bob#356 V2b — the voice turn gets the text after the name", () => {
  it("cuts the lead-in and submits only what follows, from the original text", async () => {
    const { w } = await setup();
    const summary = await w.transcript(
      "the end of the week. Hey Jarvis, what time is my next meeting?",
    );
    expect(summary).toMatchObject({ kind: "admitted", action: "voice" });
    expect(w.submitted).toEqual(["what time is my next meeting?"]);
  });

  it("the echo guard still sees the whole text before the cut", async () => {
    const { w } = await setup(() => 1_000);
    await w.say("the end of the week");
    w.clock.advance(1_001); // past the estimate, inside the say-match window
    expect(
      await w.transcript("the end of the week. Hey Jarvis, what time is my next meeting?"),
    ).toEqual({ kind: "none" });
    expect(w.logs).toContain("reachy: dropped a transcript (echo guard: say-match); not admitted");
    expect(w.submitted).toEqual([]);
  });

  it("drops an utterance with nothing after the name", async () => {
    const { w } = await setup();
    expect(await w.transcript("Hey Jarvis.")).toEqual({ kind: "none" });
    expect(w.logs).toContain(
      "reachy: dropped a transcript (nothing after the wake name); not admitted",
    );
    expect(w.submitted).toEqual([]);
  });
});
