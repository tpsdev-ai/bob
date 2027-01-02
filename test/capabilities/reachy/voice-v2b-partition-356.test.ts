// bob#356 V2b slice 1a — `reachy-voice/2`, the partitioned health contract,
// the two values of `voice.capture`, and the model pins. The capture-on
// cases run against capability instances constructed in-test (`capture: true`
// passed to the core directly); the loader's reading of `voice.capture` is
// tested at the end, and a whole agent in voice-capture-on-356.test.ts.
import { describe, expect, it } from "bun:test";
import {
  type OrgEventStore,
  orgEventRecordId,
  type PiLike,
  wireReachyCapability,
} from "../../../src/capabilities/reachy/capability.js";
import { loadConfigFromEnv, parseConfig } from "../../../src/capabilities/reachy/config.js";
import type { OrgEvent, PolicyState } from "../../../src/capabilities/reachy/policy.js";
import { VOICE_PROTOCOL } from "../../../src/capabilities/reachy/wire.js";
import {
  capabilityConfigEnv,
  readVoiceCapture,
  resolveCapabilities,
} from "../../../src/shell/capability-loader.js";
import { AFTER_CONNECT_MS, healthLine, TEST_SIDECAR_VERSION, testClock } from "./handshake.js";

const WAKE_PIN = "b".repeat(64);
const STT_PIN = "c".repeat(64);
const OTHER_HASH = "d".repeat(64);
const ADDRESSED = "jarvis, what time is it";
/** The turn's text: the transcript without the wake name. */
const TURN_TEXT = "what time is it";

type Tool = {
  name: string;
  execute: (
    id: string,
    p: Record<string, unknown>,
  ) => Promise<{ content: Array<{ type: "text"; text: string }> }>;
};
class FakePi implements PiLike {
  readonly tools = new Map<string, Tool>();
  registerTool(tool: Tool): void {
    this.tools.set(tool.name, tool);
  }
  async call(name: string, params: Record<string, unknown>): Promise<string> {
    const t = this.tools.get(name);
    if (!t) throw new Error(`no tool ${name}`);
    return (await t.execute("tc", params)).content.map((c) => c.text).join("");
  }
}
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

/** A voice-profile core on a recorder channel. `capture` and the pins are what
 *  bob's config would carry; the loader never builds a capture-on core. */
function core(o: { capture: boolean; pins?: boolean }) {
  const pi = new FakePi();
  const store = new FakeStore();
  const sent: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const submitted: string[] = [];
  const logs: string[] = [];
  const clock = testClock();
  let disconnects = 0;
  const state: PolicyState = {
    profile: "voice",
    wakeName: "jarvis",
    enrolment: {},
    mute: false,
    nowMs: () => 1_000,
    roomSpeechOrigins: ["run"],
  };
  const wired = wireReachyCapability({
    pi,
    commands: {
      async send(command: string, args?: Record<string, unknown>) {
        sent.push({ command, args });
        return null;
      },
      disconnect() {
        disconnects++;
      },
    },
    memory: {
      async writePrivate() {
        throw new Error("no memory write is expected under the voice profile");
      },
    },
    store,
    state,
    sidecarVersion: TEST_SIDECAR_VERSION,
    capture: o.capture,
    ...(o.pins !== false ? { wakeModelSha256: WAKE_PIN, sttModelSha256: STT_PIN } : {}),
    monotonicMs: clock.now,
    readOrigin: () => ({ kind: "run" }),
    admitVoiceTurn: async (_origin, text) => {
      submitted.push(text);
      return [];
    },
    log: (m) => logs.push(m),
  });
  const kinds = (kind: string) => store.all.filter((e) => e.kind === kind);
  return {
    wired,
    state,
    store,
    sent,
    submitted,
    logs,
    disconnects: () => disconnects,
    earsRefused: () => kinds("reachy.ears.refused"),
    linkRefused: () => kinds("reachy.link.refused"),
    /** A health line for this link (capture off unless overridden), without
     *  the `omit` keys. */
    health: (over: Record<string, unknown> = {}, omit: string[] = []) => {
      const line = healthLine(wired, state, over);
      for (const key of omit) delete line[key];
      return line;
    },
    /** Connect and answer `configure` with one health line, then move the
     *  clock past the wait after the new connection. */
    handshake: async (over: Record<string, unknown> = {}, omit: string[] = []) => {
      await wired.connected();
      const line = healthLine(wired, state, over);
      for (const key of omit) delete line[key];
      const result = await wired.handleLine(line);
      clock.advance(AFTER_CONNECT_MS + 1);
      return result;
    },
    transcript: () =>
      wired.handleLine({ type: "transcript", text: ADDRESSED, ts: "t1", wakeHeard: true }),
    say: () => pi.call("reachy_say", { text: "Standup in five minutes." }),
  };
}

/** A capture-on sidecar whose ears pass: trained for this name, listening,
 *  both hashes equal to bob's pins. */
const CAPTURE_ON = {
  capture: true,
  mode: "trained",
  trainedPhrase: "jarvis",
  modelHash: WAKE_PIN,
  ears: { state: "listening", code: null, sttModelHash: STT_PIN },
};
const earsOn = (ears: Record<string, unknown>) => ({
  ...CAPTURE_ON,
  ears: { ...CAPTURE_ON.ears, ...ears },
});

describe("bob#356 V2b — a capture-on core whose ears pass (the control for the partition cases)", () => {
  it("handshakes, keeps bob's ears view at the reported state, submits an addressed transcript, and speaks", async () => {
    const c = core({ capture: true });
    expect(await c.handshake(CAPTURE_ON)).toEqual({ kind: "none" });
    expect(c.wired.link().phase).toBe("ready");
    expect(c.wired.link().ears).toBe("listening");
    expect(c.earsRefused()).toEqual([]);
    expect(await c.transcript()).toEqual({ kind: "admitted", action: "voice" });
    expect(c.submitted).toEqual([TURN_TEXT]);
    expect(await c.say()).toBe("say: Standup in five minutes.");
  });

  it("`configure` carries bob's capture", async () => {
    const on = core({ capture: true });
    await on.wired.connected();
    expect(on.sent[0]).toEqual({
      command: "configure",
      args: {
        protocol: VOICE_PROTOCOL,
        profile: "voice",
        wakeName: "jarvis",
        generation: 1,
        capture: true,
      },
    });
    const off = core({ capture: false });
    await off.wired.connected();
    expect(off.sent[0]?.args?.capture).toBe(false);
  });
});

describe("bob#356 V2b — Partition: an ears failure refuses capture, never the link", () => {
  it.each([
    ["malformed `ears`", { ...CAPTURE_ON, ears: { state: "listening", code: null } }, [], "ears"],
    ["an unknown key inside `ears`", earsOn({ extra: 1 }), [], "ears"],
    ["a missing `capture`", CAPTURE_ON, ["capture"], "capture"],
    ["mismatched `capture`", { ...CAPTURE_ON, capture: false }, [], "capture"],
    [
      "`gate-only` with capture on",
      { ...CAPTURE_ON, mode: "gate-only", trainedPhrase: null, modelHash: null },
      [],
      "mode",
    ],
    [
      "`off` without a code with capture on",
      { ...CAPTURE_ON, mode: "off", trainedPhrase: null, modelHash: null },
      [],
      "mode",
    ],
    [
      "a null `sttModelHash` with capture on",
      earsOn({ sttModelHash: null }),
      [],
      "ears.sttModelHash",
    ],
    ["a wake-model pin mismatch", { ...CAPTURE_ON, modelHash: OTHER_HASH }, [], "modelHash"],
    [
      "a speech-to-text pin mismatch",
      earsOn({ sttModelHash: OTHER_HASH }),
      [],
      "ears.sttModelHash",
    ],
    ["`error` without a code", earsOn({ state: "error" }), [], "ears.code"],
  ])(
    "%s: transcripts drop with exactly one reachy.ears.refused, the link stays ready and say works",
    async (_name, health, omit, field) => {
      const c = core({ capture: true });
      expect(await c.handshake(health, omit)).toEqual({ kind: "none" });
      // the link is NOT refused: no disconnect, no link alarm, the mouth speaks
      expect(c.wired.link().phase).toBe("ready");
      expect(c.disconnects()).toBe(0);
      expect(c.linkRefused()).toEqual([]);
      expect(await c.say()).toBe("say: Standup in five minutes.");
      expect(c.sent.filter((s) => s.command === "say").length).toBe(1);
      // bob's ears view is `error` and transcripts drop before admission
      expect(c.wired.link().ears).toBe("error");
      expect(await c.transcript()).toEqual({ kind: "drop" });
      expect(c.submitted).toEqual([]);
      // one content-free audit naming the field; the same failure on a later
      // health line of this connection attempts no second one
      await c.wired.handleLine(c.health(health, omit));
      const refused = c.earsRefused();
      expect(refused.length).toBe(1);
      expect(refused[0]?.summary).toStartWith(`refused the sidecar's ears: ${field} (`);
      expect(refused[0]?.summary).toEndWith(
        `failed the ${VOICE_PROTOCOL} ears check; transcripts dropped, the mouth continues`,
      );
      expect(refused[0]?.summary).not.toContain(OTHER_HASH);
      expect(c.wired.link().phase).toBe("ready");
    },
  );

  it("a NEW ears failure on a later health line of a ready link: transcripts drop, say works, one reachy.ears.refused", async () => {
    const c = core({ capture: true });
    await c.handshake(CAPTURE_ON);
    expect(c.wired.link().ears).toBe("listening");
    expect(c.earsRefused()).toEqual([]);
    await c.wired.handleLine(c.health(earsOn({ sttModelHash: OTHER_HASH })));
    expect(c.wired.link().phase).toBe("ready");
    expect(c.wired.link().ears).toBe("error");
    expect(await c.transcript()).toEqual({ kind: "drop" });
    expect(c.submitted).toEqual([]);
    expect(await c.say()).toBe("say: Standup in five minutes.");
    expect(c.earsRefused().length).toBe(1);
  });

  it("the audit is once per field per CONNECTION: a reconnect with the same failure attempts one more", async () => {
    const c = core({ capture: true });
    const bad = earsOn({ sttModelHash: null });
    await c.handshake(bad);
    await c.wired.handleLine(c.health(bad));
    expect(c.earsRefused().length).toBe(1);
    await c.handshake(bad);
    expect(c.earsRefused().length).toBe(2);
  });

  it("a later passing health line restores the ears view and transcripts are submitted again", async () => {
    const c = core({ capture: true });
    await c.handshake({ ...CAPTURE_ON, capture: false });
    expect(c.wired.link().ears).toBe("error");
    expect(await c.transcript()).toEqual({ kind: "drop" });
    await c.wired.handleLine(c.health(CAPTURE_ON));
    expect(c.wired.link().ears).toBe("listening");
    expect(await c.transcript()).toEqual({ kind: "admitted", action: "voice" });
  });

  it("a mismatched `capture` on a capture-OFF link is an ears failure too, and the link stays ready", async () => {
    const c = core({ capture: false });
    await c.handshake({ capture: true });
    expect(c.wired.link().phase).toBe("ready");
    expect(c.wired.link().ears).toBe("error");
    expect(c.earsRefused().map((e) => e.summary)).toEqual([
      `refused the sidecar's ears: capture (differs from bob's voice.capture) failed the ${VOICE_PROTOCOL} ears check; transcripts dropped, the mouth continues`,
    ]);
    expect(await c.transcript()).toEqual({ kind: "drop" });
    expect(await c.say()).toBe("say: Standup in five minutes.");
  });

  it("a `version` mismatch still refuses the link", async () => {
    const c = core({ capture: true });
    expect(await c.handshake({ ...CAPTURE_ON, version: "other-sidecar" })).toMatchObject({
      kind: "refused",
      action: "handshake",
    });
    expect(c.wired.link().phase).toBe("disconnected");
    expect(c.disconnects()).toBe(1);
    expect(c.linkRefused().map((e) => e.summary)).toEqual([
      `refused the sidecar link: version did not match the ${VOICE_PROTOCOL} handshake; disconnected`,
    ]);
    expect(c.earsRefused()).toEqual([]);
  });

  it("`ok` is the mouth's status: ok:false refuses the link even when the ears pass; an ears `error` with a code keeps it", async () => {
    const down = core({ capture: true });
    await down.handshake({ ...CAPTURE_ON, ok: false });
    expect(down.wired.link().phase).toBe("disconnected");
    expect(down.linkRefused().length).toBe(1);

    const deaf = core({ capture: true });
    await deaf.handshake(earsOn({ state: "error", code: "VOICE_DEVICE_UNAVAILABLE" }));
    expect(deaf.wired.link().phase).toBe("ready");
    expect(deaf.wired.link().ears).toBe("error");
    expect(deaf.earsRefused()).toEqual([]); // a reported state, not a refusal
    expect(await deaf.transcript()).toEqual({ kind: "drop" });
    expect(await deaf.say()).toBe("say: Standup in five minutes.");
  });

  it("mouth fields are required on every health line, ears transitions included", async () => {
    const c = core({ capture: true });
    await c.handshake(CAPTURE_ON);
    const { muted: _m, ...transition } = c.health(earsOn({ state: "playing" }));
    expect(await c.wired.handleLine(transition)).toMatchObject({
      kind: "refused",
      action: "handshake",
    });
    expect(c.wired.link().phase).toBe("disconnected");
  });
});

describe("bob#356 V2b — the envelope: the union of the mouth and ears keys", () => {
  it("an unknown top-level key fails the mouth check and refuses the link", async () => {
    const c = core({ capture: false });
    expect(await c.handshake({ extra: 1 })).toMatchObject({ kind: "refused", action: "handshake" });
    expect(c.wired.link().phase).toBe("disconnected");
    expect(c.linkRefused().map((e) => e.summary)).toEqual([
      `refused the sidecar link: health did not match the ${VOICE_PROTOCOL} handshake; disconnected`,
    ]);
  });

  it("the ears keys and the stub's `replayEnd` marker are in the union; absent ears keys fail the ears check, not the link", async () => {
    const marker = core({ capture: false });
    await marker.handshake({ replayEnd: true });
    expect(marker.wired.link().phase).toBe("ready");
    expect(marker.wired.link().ears).toBe("off");

    const mouthOnly = core({ capture: false });
    await mouthOnly.wired.connected();
    const {
      capture: _c,
      mode: _mo,
      trainedPhrase: _t,
      modelHash: _h,
      ears: _e,
      ...mouth
    } = mouthOnly.health();
    await mouthOnly.wired.handleLine(mouth);
    expect(mouthOnly.wired.link().phase).toBe("ready");
    expect(mouthOnly.wired.link().ears).toBe("error");
    expect(mouthOnly.earsRefused().length).toBe(5);
  });

  it("a reachy-voice/1 peer is refused at the handshake", async () => {
    const c = core({ capture: false });
    expect(await c.handshake({ protocol: "reachy-voice/1" })).toMatchObject({
      kind: "refused",
      action: "handshake",
    });
    expect(c.wired.link().phase).toBe("disconnected");
  });
});

describe("bob#356 V2b — the model pins are compared only when capture is on", () => {
  it("a capture-off sidecar with a null sttModelHash handshakes, pins configured, with no ears refusal", async () => {
    const c = core({ capture: false, pins: true });
    expect(await c.handshake()).toEqual({ kind: "none" });
    expect(c.wired.link().phase).toBe("ready");
    expect(c.wired.link().ears).toBe("off");
    expect(c.earsRefused()).toEqual([]);
    // Under the `voice` profile bob accepts no transcript while its own capture is off.
    expect(await c.transcript()).toEqual({ kind: "drop" });
  });

  it("with capture on and no pin configured, a reported hash fails closed as an ears refusal", async () => {
    const c = core({ capture: true, pins: false });
    await c.handshake(CAPTURE_ON);
    expect(c.wired.link().phase).toBe("ready");
    expect(c.wired.link().ears).toBe("error");
    expect(c.earsRefused().map((e) => e.summary.split(" failed the ")[0])).toEqual([
      "refused the sidecar's ears: ears.sttModelHash (differs from the sttModelSha256 pin)",
      "refused the sidecar's ears: modelHash (differs from the wakeModelSha256 pin)",
    ]);
  });
});

describe("bob#356 V2b — voice.capture accepts true and false at config load", () => {
  const yaml = (voice: string[] = [], reachy: string[] = []) =>
    [
      "capabilities:",
      "  - reachy",
      "",
      "reachy:",
      "  socket: /tmp/reachy.sock",
      "  sidecarVersion: 0.2.0",
      ...reachy,
      "",
      ...(voice.length > 0 ? ["voice:", ...voice] : []),
      "",
    ].join("\n");
  const resolve = (text: string) =>
    resolveCapabilities({ yamlText: text, resolveSource: () => "/x" });

  it("true, false, and false when absent: projected into the reachy config the extension reads", () => {
    for (const [text, capture] of [
      [yaml(), false],
      [yaml(["  capture: false"]), false],
      [yaml(["  capture: true"]), true],
    ] as const) {
      const res = resolve(text);
      expect(res.capabilities[0]?.config.capture).toBe(capture);
      const env = capabilityConfigEnv(res).BOB_CAP_REACHY ?? "{}";
      expect(JSON.parse(env).capture).toBe(capture);
      expect(loadConfigFromEnv({ BOB_CAP_REACHY: env }).capture).toBe(capture);
    }
  });

  it.each([['"true"'], ['"false"'], ["yes"], ["1"], ["null"], [""], ["0"]])(
    "voice.capture: '%s' is refused at load, with the line and the two values",
    (value) => {
      const line = `  capture: ${value}`.trimEnd();
      // `capture:` of another block stands above it.
      const text = `other:\n  capture: 1\nvoice:\n  wakeName: jarvis\n${line}\n`;
      expect(() => readVoiceCapture(text)).toThrow(
        'bob.yaml "voice:" block, line 5: capture must be true or false.',
      );
      expect(() => resolve(yaml([line]))).toThrow("capture must be true or false.");
    },
  );

  it("an unknown voice: key is refused at load whether or not reachy is declared, naming the key", () => {
    expect(() =>
      resolveCapabilities({
        yamlText: "capabilities: []\n\nvoice:\n  bogus: 1\n",
        resolveSource: () => "/x",
      }),
    ).toThrow(/unknown key "bogus"/);
  });

  it("another value is refused at load whether or not reachy is declared", () => {
    expect(() =>
      resolveCapabilities({
        yamlText: "capabilities: []\n\nvoice:\n  capture: 1\n",
        resolveSource: () => "/x",
      }),
    ).toThrow("capture must be true or false.");
  });

  it("the extension's own config read takes true, false and, when absent, false, and refuses another value by its key", () => {
    const config = (capture: unknown) => ({ socket: "/s", sidecarVersion: "1", capture });
    for (const capture of ["true", null, "", 0]) {
      expect(() => parseConfig(config(capture))).toThrow("config is invalid (at /capture)");
      expect(() => loadConfigFromEnv({ BOB_CAP_REACHY: JSON.stringify(config(capture)) })).toThrow(
        "config is invalid (at /capture)",
      );
    }
    for (const capture of [true, false]) expect(parseConfig(config(capture)).capture).toBe(capture);
    expect(parseConfig({ socket: "/s", sidecarVersion: "1" }).capture).toBe(false);
  });

  it("a reachy block that sets capture itself is refused (one source of truth)", () => {
    expect(() => resolve(yaml([], ["  capture: false"]))).toThrow(
      /capture is bob-owned at the agent level/,
    );
  });

  it("the model pins are sha256 values", () => {
    const cfg = parseConfig({
      socket: "/s",
      sidecarVersion: "1",
      wakeModelSha256: WAKE_PIN,
      sttModelSha256: STT_PIN,
    });
    expect(cfg.wakeModelSha256).toBe(WAKE_PIN);
    expect(cfg.sttModelSha256).toBe(STT_PIN);
    expect(() => parseConfig({ socket: "/s", sidecarVersion: "1", sttModelSha256: "XYZ" })).toThrow(
      /config is invalid \(at \/sttModelSha256\)/,
    );
    expect(() =>
      parseConfig({ socket: "/s", sidecarVersion: "1", wakeModelSha256: "XYZ" }),
    ).toThrow(/config is invalid \(at \/wakeModelSha256\)/);
  });
});
