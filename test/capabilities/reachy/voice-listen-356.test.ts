// bob#356 V2b part 3c-1 — the sidecar listens, with a stand-in for the
// microphone and for the three parts of ears.py that need packages
// (voice-listen.ts). bob() below judges the lines that it reads with bob's own
// decoder and checks. voice-listen-real-356.test.ts runs the pinned packages.
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pinnedWakeWord } from "../../../scripts/check-reachy-isolation.mjs";
import {
  type OrgEventStore,
  orgEventRecordId,
  wireReachyCapability,
} from "../../../src/capabilities/reachy/capability.js";
import { UnixSocketReachyClient } from "../../../src/capabilities/reachy/client.js";
import type { OrgEvent, PolicyState } from "../../../src/capabilities/reachy/policy.js";
import {
  checkEarsHealth,
  checkMouthHealth,
  decodeLine,
  earsFailureLabel,
} from "../../../src/capabilities/reachy/wire.js";
import { AFTER_CONNECT_MS, testClock } from "./handshake.js";
import {
  cleanUp,
  connect,
  type Manner,
  type Options,
  SIDECAR,
  type Started,
  settled,
  sha256,
  start,
  type Utterance,
  until,
} from "./voice-listen.js";

const VERSION = /^SIDECAR_VERSION = "([^"]+)"$/m.exec(readFileSync(SIDECAR, "utf8"))?.[1] ?? "";
const WAKE_SHA256 = pinnedWakeWord()?.[1]?.sha256 ?? "";

setDefaultTimeout(30_000);
afterAll(cleanUp);

function readIfThere(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return filesUnder(path);
    return e.isFile() ? [path] : [];
  });
}

/** bob's end of a connection. What bob's own decoder says against a line, and his two
 *  checks against a health line, is in `problems`, except for the ears fields in
 *  `refused`. Each configure with a new generation waits in `unanswered` for the first
 *  health line with it; until that one, health lines have the generation before. */
async function bob(
  sc: Started,
  { capture = true, generation = 1, refused = [] as string[], reads = true } = {},
) {
  const seen: string[] = [];
  const problems: string[] = [];
  const unanswered: number[] = [];
  const reports: [string, string][] = []; // playback id and phase
  const expected = {
    version: VERSION,
    profile: "voice" as const,
    wakeName: "jarvis",
    generation,
    capture,
    wakeModelSha256: WAKE_SHA256,
    sttModelSha256: sha256("a speech-to-text model"),
  };
  const judge = (line: string) => {
    const got = decodeLine(line);
    if (got.kind === "health") {
      if (got.health.generation === unanswered[0]) expected.generation = unanswered.shift() ?? 0;
      const ears = checkEarsHealth(got.health, expected)
        .map(earsFailureLabel)
        .filter((label) => !refused.includes(label));
      problems.push(...checkMouthHealth(got.health, expected), ...ears);
      const { state, code } = got.health.ears as { state: string; code: string | null };
      seen.push([state, code, got.health.muted ? "muted" : null].filter(Boolean).join(" "));
    } else if (got.kind === "playback") {
      const { playbackId, phase } = got.playback;
      reports.push([playbackId, phase]);
      seen.push(phase);
    } else if (got.kind === "transcript") {
      const fields = Object.keys(JSON.parse(line)).sort().join();
      if (fields !== "text,ts,type,wakeHeard" || !got.transcript.wakeHeard) problems.push(fields);
      seen.push(`text: ${got.transcript.text}`);
    } else problems.push(got.kind === "malformed" ? got.reason : got.kind);
  };
  const link = await connect(sc, { capture, generation, reads }, judge);
  const configure = (next = generation, asks = capture) => {
    if (next !== (unanswered.at(-1) ?? expected.generation)) unanswered.push(next);
    expected.capture = asks;
    return link.configure(next, asks);
  };
  /** Waits until so many lines came, and takes them. No configure is in `unanswered` then. */
  const take = async (count: number) => {
    await until(() => seen.length >= count || problems.length > 0, `${count} lines: ${seen}`);
    expect({ problems, unanswered }).toEqual({ problems: [], unanswered: [] });
    return seen.splice(0);
  };
  return { ...link, configure, take, seen, problems, unanswered, reports };
}
type Bob = Awaited<ReturnType<typeof bob>>;

describe("bob#356 V2b 3c-1 — the sidecar listens", () => {
  it.concurrent("one utterance: its whole sound goes to the program and one line to bob; a spoken line goes between two of them", async () => {
    const sc = await start();
    const b = await bob(sc);
    expect(await b.take(1)).toEqual(["listening"]);
    expect(await sc.run("it._link.conn.getblocking()")).toBe(false);
    const sound = await sc.run("say_aloud(1.5)");
    expect(await b.take(1)).toEqual(["text: what time is it"]);
    expect(sc.stt.got.map((u) => sha256(u.sound))).toEqual([sound]);
    expect(await sc.run("dirty()")).toBe(0);
    await b.say("ten past nine");
    expect(await b.take(4)).toEqual(["playing", "started", "ended", "listening"]);
    await sc.run("say_aloud()");
    expect(await b.take(1)).toEqual(["text: what time is it"]);
    expect(sc.log()).toMatch(/^reachy-voice: ears\.text ms=\d+$/m);
  });

  it.concurrent("the text is one line: whitespace is one space, control and format characters are gone, and 4,096 bytes fit bob's schema", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    for (const [answer, line] of [
      [" Hey Jarvis,\n\twhat\r\n time\u2028is\u00a0 it? \n", "Hey Jarvis, what time is it?"],
      ["a\u0007b \u0000 c\u001b[2J\u200b\u202ed\u007f", "ab c[2Jd"],
      ['caf\u00e9 "\\" \u{1f600}', 'caf\u00e9 "\\" \u{1f600}'],
      ["x".repeat(4096), "x".repeat(4096)],
      ["\u{1f600}".repeat(1024), "\u{1f600}".repeat(1024)],
    ] as const) {
      sc.stt.manner = { answer };
      await sc.run("say_aloud()");
      expect(await b.take(1)).toEqual([`text: ${line}`]);
    }
  });

  it.concurrent("an answer that is cut off, empty, too long or not UTF-8, a connection that reports an error, and an utterance without an end 15 s after the wake word are counted each under its name; no line goes out, and the next one has its text", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    const counted = (name: string) => `reachy-voice: ears.${name} count=1\n`;
    for (const [manner, name] of [
      [{ cut: "turn the heating on" }, "stt_cut_off"],
      [{ answer: "" }, "stt_empty"],
      [{ answer: "x".repeat(4097) }, "stt_answer_too_long"],
      [{ answer: Buffer.from([0x68, 0xff, 0x69]) }, "stt_not_utf8"],
      ["hang up", "stt_broken"],
    ] as [Manner, string][]) {
      sc.stt.manner = manner;
      await sc.run("say_aloud(1.0)");
      await until(() => sc.log().includes(counted(name)), name);
      expect(await sc.run("dirty()")).toBe(0);
    }
    sc.stt.manner = { answer: " \n\u0007 " };
    await sc.run("say_aloud()");
    await until(() => sc.log().includes("ears.stt_empty count=2"), "the second empty one");
    sc.stt.manner = { cut: "" };
    await sc.run("say_aloud()");
    await until(() => sc.log().includes("ears.stt_cut_off count=2"), "the one without any answer");
    // 15 s behind the wake word: ears.py drops it.
    await sc.run("say_aloud(15.5, end=False)");
    await until(() => sc.log().includes(counted("utterances_too_long")), "the long one");
    expect(sc.stt.got.length).toBe(7);
    sc.stt.manner = { answer: "stop" };
    await sc.run("say_aloud()");
    expect(await b.take(1)).toEqual(["text: stop"]);
  });

  it.concurrent("a second utterance during the first one's text is dropped and counted; the first one's text goes out", async () => {
    const sc = await start({ manner: "wait" });
    const b = await bob(sc);
    await b.take(1);
    await sc.run("say_aloud()");
    await until(() => sc.stt.got[0]?.whole, "the first one's sound");
    await sc.run("say_aloud()");
    await until(() => sc.log().includes("ears.utterances_dropped count=1"), "the counter");
    expect(await sc.run("dirty()")).toBe(0);
    await sc.stt.got[0]?.reply("the first");
    expect(await b.take(1)).toEqual(["text: the first"]);
    expect(sc.stt.got.length).toBe(1);
  });

  it.concurrent("of two utterances that wait before the loop sees them the first one is sent whole and the second one is dropped and counted", async () => {
    const sc = await start({ manner: "wait" });
    const b = await bob(sc);
    await b.take(1);
    const [one, two] = await sc.run("gate.shut() or [say_aloud(), say_aloud()]");
    expect(one).not.toBe(two);
    expect(await sc.run("waiting()")).toBe(20);
    await settled(sc);
    const first = await until(() => sc.stt.got[0], "the connection");
    await until(() => first.whole, "the sound");
    expect(sha256(first.sound)).toBe(one);
    await until(() => sc.log().includes("ears.utterances_dropped count=1\n"), "the counter");
    expect(await sc.run("dirty()")).toBe(0);
    await first.reply("the first");
    expect(await b.take(1)).toEqual(["text: the first"]);
    await settled(sc);
    expect([b.seen, sc.stt.got.length]).toEqual([[], 1]);
  });

  it.concurrent("a text whose end comes after the 5 s is dropped and counted", async () => {
    const sc = await start({ manner: "wait" });
    const b = await bob(sc);
    await b.take(1);
    await sc.run("say_aloud()");
    await until(() => sc.stt.got[0]?.whole, "the sound");
    // The time is over while the loop reads the end.
    await sc.run(
      "[text := it._hearing._text, setattr(text, 'conn', Conn(text.conn, recv_into=lambda view, conn=text.conn: conn.recv_into(view) or setattr(text, 'deadline', 0) or 0))] and None",
    );
    await sc.stt.got[0]?.reply("late");
    await until(() => sc.log().includes("ears.stt_deadline count=1"), "the counter");
    await settled(sc);
    expect(b.seen).toEqual([]);
    expect(await sc.run("dirty()")).toBe(0);
  });

  it.concurrent("when the time is over before the first byte is sent, the program gets no sound, though the connection takes it", async () => {
    const sc = await start({ manner: { answer: "late" } });
    const b = await bob(sc);
    await b.take(1);
    await sc.run("setattr(sidecar, 'STT_DEADLINE_S', 0)");
    await sc.run("say_aloud()");
    const utterance = await until(() => sc.stt.got[0], "the connection");
    await until(() => utterance.whole, "the hang-up");
    expect(utterance.sound.length).toBe(0);
    await until(() => sc.log().includes("ears.stt_deadline count=1\n"), "the counter");
    await settled(sc);
    expect(sc.log().match(/ears\.stt_\w+ count=\d+/g)).toEqual(["ears.stt_deadline count=1"]);
    expect(b.seen).toEqual([]);
    expect(await sc.run("dirty()")).toBe(0);
  });

  it.concurrent("5 s after a connection to the program was begun it is closed, counted and not tried again, whether the program reads or not", async () => {
    await Promise.all(
      (["wait", "deaf"] as const).map(async (manner) => {
        const sc = await start({ manner });
        const b = await bob(sc);
        await b.take(1);
        await sc.run("say_aloud(8.0)");
        const began = Date.now();
        // The one that reads has the whole sound, the other one a part of it.
        await until(() => sc.stt.got[0]?.whole || manner === "deaf", "the sound");
        await until(() => sc.run("it._hearing._text is not None"), "the connection");
        const open =
          "[conn := it._hearing._text.conn] and [it._hearing._text.sending, conn.fileno() >= 0]";
        expect(await sc.run(open)).toEqual([manner === "deaf", true]);
        await until(() => sc.log().includes("ears.stt_deadline count=1"), "the deadline");
        await settled(sc);
        expect(await sc.run("conn.fileno()")).toBe(-1);
        const seconds = (Date.now() - began) / 1000;
        expect(seconds).toBeGreaterThan(4.5);
        expect(seconds).toBeLessThan(6);
        expect(await sc.run("dirty()")).toBe(0);
        sc.stt.got[0]?.conn.resume();
        await until(() => sc.stt.got[0]?.over || sc.stt.got[0]?.whole, "the end");
        sc.stt.manner = { answer: "again" };
        await sc.run("say_aloud()");
        expect(await b.take(1)).toEqual(["text: again"]);
        expect(sc.stt.got.length).toBe(2);
      }),
    );
  });

  it.concurrent("a say while the program does not read: the input is closed before Piper starts, the sound is overwritten, and its text never goes out", async () => {
    const sc = await start({ manner: "deaf" });
    const b = await bob(sc);
    await b.take(1);
    await sc.run("say_aloud(8.0)");
    await until(() => sc.stt.got.length, "the connection");
    expect(await sc.run("dirty()")).toBeGreaterThan(0);
    await b.send("state");
    expect(await b.take(1)).toEqual(["listening"]); // the loop goes on meanwhile
    await b.say("hold on");
    expect(await b.take(1)).toEqual(["playing"]);
    expect(await sc.run("[it._hearing._text, dirty()]")).toEqual([null, 0]);
    const piper = await until(() => readIfThere(sc.at("tts/started")), "Piper");
    const [opened, closed] = await sc.run("microphone.log");
    expect([opened[0], closed[0]]).toEqual(["open", "close"]);
    expect(closed[1]).toBeLessThan(Number(piper));
    writeFileSync(sc.at("tts/go"), "");
    expect(await b.take(3)).toEqual(["started", "ended", "listening"]);
    const utterance = sc.stt.got[0] as Utterance;
    utterance.conn.resume();
    await until(() => utterance.whole, "the hang-up");
    expect(utterance.sound.length).toBeLessThan(8 * 32000);
    await utterance.reply("too late");
    await settled(sc);
    expect(b.seen).toEqual([]);
  });

  describe("nothing from before comes out, and the buffers hold zeros", () => {
    const actions: [string, (b: Bob, sc: Started) => Promise<Bob>][] = [
      [
        "a mute",
        async (b, sc) => {
          await sc.run("it.set_mute(True)");
          return b;
        },
      ],
      [
        "a new configure",
        async (b) => {
          await b.configure(2);
          return b;
        },
      ],
      [
        "a say",
        async (b) => {
          await b.say("hello");
          return b;
        },
      ],
      [
        "a disconnect",
        async (b, sc) => {
          b.conn.end();
          return bob(sc);
        },
      ],
    ];
    const stages: [string, (sc: Started) => Promise<void>][] = [
      [
        "while an utterance is being said",
        async (sc) => {
          await sc.run("say_aloud(1.0, end=False)");
          await until(() => sc.run("waiting() == 0"), "the ears");
          expect(await sc.run("dirty()")).toBeGreaterThan(0);
        },
      ],
      [
        "with blocks that the loop has not seen",
        async (sc) => {
          await sc.run("gate.shut() or say_aloud(0.5)");
          expect(await sc.run("waiting()")).toBe(25);
        },
      ],
      [
        "while the text is being made",
        async (sc) => {
          await sc.run("say_aloud(1.0)");
          await until(() => sc.stt.got.at(-1)?.whole, "the sound");
          expect(await sc.run("it._hearing._text is None")).toBe(false);
        },
      ],
      [
        "with a part of the text there",
        async (sc) => {
          await sc.run("say_aloud(1.0)");
          await until(() => sc.stt.got.at(-1)?.whole, "the sound");
          sc.stt.got.at(-1)?.conn.write("from be");
          await until(() => sc.run("it._hearing._text._length"), "the part");
          expect(await sc.run("dirty()")).toBe(1);
        },
      ],
      [
        "with a text that the loop has not seen",
        async (sc) => {
          await sc.run("say_aloud(1.0)");
          await until(() => sc.stt.got.at(-1)?.whole, "the sound");
          await sc.run("gate.shut()");
          await sc.stt.got.at(-1)?.reply("from before");
          const there = "len(real_select.select([it._hearing._text.conn], [], [], 0)[0])";
          await until(() => sc.run(there), "the text");
        },
      ],
    ];
    const cases = actions.flatMap(([action, act]) =>
      stages.map(([stage, reach]) => [action, stage, act, reach] as const),
    );
    it.concurrent.each(cases)("%s, %s", async (action, _, act, reach) => {
      const sc = await start({ manner: "wait" });
      const first = await bob(sc);
      let b = first;
      await b.take(1);
      await reach(sc);
      const before = sc.stt.got.length;
      await sc.run("output.plays.clear()");
      const acting = act(b, sc);
      // A new connection is only taken once the loop goes on.
      if (action !== "a disconnect") await acting;
      else await new Promise((r) => b.conn.once("finish", r));
      expect(await settled(sc)).toBe(true);
      b = await acting;
      await settled(sc);
      expect(await sc.run("dirty()")).toBe(0);
      expect(await sc.run("it._hearing._text")).toBe(null);
      for (const old of sc.stt.got) if (!old.over) await old.reply("from before");
      await settled(sc);
      if (b !== first) {
        await until(() => first.conn.destroyed, "the end of the first connection");
        expect([first.seen, first.problems]).toEqual([[], []]);
      }
      // Listening again: only what was said since then.
      await sc.run("it.set_mute(False) or output.plays.set()");
      await until(() => sc.run("it._hearing.is_open()"), "the open input");
      const sound = await sc.run("say_aloud(0.4)");
      const next = await until(() => sc.stt.got[before], "the next utterance");
      await until(() => next.whole, "its sound");
      expect(sha256(next.sound)).toBe(sound);
      await next.reply("since then");
      await until(() => b.seen.some((line) => line.startsWith("text")), "its text");
      expect((await b.take(1)).filter((line) => line.startsWith("text"))).toEqual([
        "text: since then",
      ]);
    });

    it.concurrent("a block that comes late from an input that was closed is not heard", async () => {
      const sc = await start({ manner: "wait" });
      const b = await bob(sc);
      await b.take(1);
      await b.configure(2);
      expect(await b.take(1)).toEqual(["listening"]);
      await sc.run("microphone.hear(at_48k(speech()), take=0)");
      await settled(sc);
      expect(await sc.run("[len(microphone.takes), dirty()]")).toEqual([2, 0]);
      const sound = await sc.run("say_aloud()");
      const first = await until(() => sc.stt.got[0], "the first utterance");
      await until(() => first.whole, "its sound");
      expect(sha256(first.sound)).toBe(sound);
    });

    it.concurrent("a block that is being copied while a say closes the input is overwritten before the synthesis starts", async () => {
      const sc = await start();
      const b = await bob(sc);
      await b.take(1);
      await sc.run(
        'setattr(it._speaker._mouth, "synthesize", lambda text, works=it._speaker._mouth.synthesize: noted.append(dirty_copies()) or works(text))',
      );
      // Sound whose first byte is that of a line for bob.
      await sc.run(
        "threading.Thread(target=microphone.takes[-1], args=(b'{' * 1920,), name='slow').start()",
      );
      await until(() => sc.run("pause.reached.is_set()"), "the copy");
      await b.say("hello");
      await new Promise((r) => setTimeout(r, 100)); // for a loop that does not wait for it
      await sc.run("pause.over.set()");
      expect(await b.take(4)).toEqual(["playing", "started", "ended", "listening"]);
      expect(await sc.run("[noted, len(copies), dirty()]")).toEqual([[0], 1, 0]);
    });

    it.concurrent("set_mute() returns while a text is being decoded: that text is not sent", async () => {
      const sc = await start({ manner: { answer: "from before" } });
      const b = await bob(sc);
      await b.take(1);
      await sc.run(
        'setattr(sidecar, "one_line", lambda text, works=sidecar.one_line: pause.here() or works(text))',
      );
      await sc.run("say_aloud()");
      await until(() => sc.run("pause.reached.is_set()"), "the decoding");
      await sc.run("it.set_mute(True)");
      await sc.run("pause.over.set()");
      expect(await b.take(1)).toEqual(["listening muted"]);
      await settled(sc);
      expect(b.seen).toEqual([]);
      expect(await sc.run("dirty()")).toBe(0);
    });

    it.concurrent.each([
      ["a line to speak", (b) => b.say("since then"), ["playing", "started", "ended", "listening"]],
      ["a new configure", (b) => b.configure(2), ["listening"]],
      ["the end of the connection", (b) => b.conn.end(), []],
    ] as [string, (b: Bob) => unknown, string[]][])(
      "%s comes while the loop waits for the lock under which a text goes out: that text is not sent",
      async (_, ask, lines) => {
        const sc = await start({ manner: "wait" });
        const b = await bob(sc);
        await b.take(1);
        const closed = new Promise((done) => b.conn.once("close", done));
        await sc.run("say_aloud()");
        const first = await until(() => sc.stt.got[0], "the utterance");
        await until(() => first.whole, "its sound");
        await sc.run(
          "[lock := it._hearing.changes.lock, lock.acquire(), setattr(it._hearing.changes, 'lock', Watch(lock))] and None",
        );
        await first.reply("from before");
        await until(
          () => sc.run("it._hearing.changes.lock.asked.is_set()"),
          "the loop at the lock",
        );
        expect(await sc.run("[entry[1:] for entry in it._link._out]")).toEqual([[0, true]]);
        await ask(b);
        const there = "len(real_select.select([it._link.conn], [], [], 0)[0])";
        await until(() => sc.run(there), "the command");
        await sc.run("lock.release()");
        if (lines.length) expect(await b.take(lines.length)).toEqual(lines);
        else await closed;
        await settled(sc);
        expect([b.seen, b.problems]).toEqual([[], []]);
        expect(await sc.run("dirty()")).toBe(0);
      },
    );

    it.concurrent("set_mute() waits for a text that is being handed to the connection; one that changes nothing lets the next text go", async () => {
      const sc = await start();
      const b = await bob(sc);
      await b.take(1);
      await sc.run(
        "setattr(it._link, 'conn', Conn(it._link.conn, send=lambda data, conn=it._link.conn: pause.here() or conn.send(data)))",
      );
      await sc.run("say_aloud()");
      await until(() => sc.run("pause.reached.is_set()"), "the sending");
      await sc.run(
        "[muting := threading.Thread(target=it.set_mute, args=(False,)), muting.start()][1]",
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(await sc.run("muting.is_alive()")).toBe(true);
      await sc.run("pause.over.set() or muting.join()");
      expect(await b.take(1)).toEqual(["text: what time is it"]);
      await sc.run("say_aloud()");
      expect(await b.take(1)).toEqual(["text: what time is it"]);
    });

    it.concurrent("a change that comes while a first part of the sound is being handed to the program: it waits for that part, and no more goes", async () => {
      const sc = await start();
      const b = await bob(sc);
      await b.take(1);
      const send = "lambda data, made=made: pause.here() or made.send(data[:100])";
      await sc.run(
        `next_socket(lambda *args: [made := socket.socket(*args), Conn(made, send=${send})][1])`,
      );
      await sc.run("say_aloud()");
      await until(() => sc.run("pause.reached.is_set()"), "the sending");
      await sc.run(
        "[told := threading.Thread(target=it._hearing.changes.tell, args=(True,)), told.start()][1]",
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(await sc.run("told.is_alive()")).toBe(true);
      // The loop's next round begins when the change was told.
      await sc.run("gate.passes.clear() or pause.over.set() or told.join() or gate.passes.set()");
      await until(() => sc.stt.got[0]?.over, "the end of the connection");
      expect(sc.stt.got.map((u) => u.sound.length)).toEqual([100]);
      await settled(sc);
      expect([b.seen, await sc.run("dirty()")]).toEqual([[], 0]);
    });

    it.concurrent("the rest of a text of which a part is out still goes, as one whole line and once; what is out is overwritten", async () => {
      const text = "\u{1f600}".repeat(1000);
      const sc = await start({ manner: { answer: text } });
      const b = await bob(sc);
      await b.take(1);
      await sc.run("setattr(it._link, 'conn', Narrow(it._link.conn, room=1000))");
      await sc.run("say_aloud()");
      await until(() => sc.run("any(entry[1] == 1000 for entry in it._link._out)"), "the part");
      await b.configure(2);
      await settled(sc);
      // The rest of the text, and the health line behind it.
      expect(await sc.run("[dirty(), it._link._out[0][0].count(0)]")).toEqual([2, 1000]);
      await sc.run("setattr(it._link.conn, 'room', 1 << 20)");
      expect(await b.take(2)).toEqual([`text: ${text}`, "listening"]);
      expect(await sc.run("dirty()")).toBe(0);
    });

    it.concurrent("once the loop reads bob's end of the connection the rest of a text does not go, also when the connection takes it", async () => {
      const sc = await start({ manner: { answer: "\u{1f600}".repeat(1000) } });
      const b = await bob(sc);
      await b.take(1);
      const before = b.conn.bytesRead;
      await sc.run("setattr(it._link, 'conn', Narrow(it._link.conn, room=1000))");
      await sc.run("say_aloud()");
      await until(() => sc.run("any(entry[1] == 1000 for entry in it._link._out)"), "the part");
      await sc.run("[link := it._link] and gate.shut()");
      await sc.run("setattr(link.conn, 'room', 1 << 20)");
      b.conn.end();
      const ready =
        "[len(s) for s in real_select.select([link.conn.conn], [link.conn.conn], [], 0)]";
      await until(async () => (await sc.run(ready)).join() === "1,1,0", "bob's end");
      await sc.run("gate.passes.set()");
      await until(() => b.conn.closed, "the close");
      expect(b.conn.bytesRead - before).toBe(1000);
      expect(b.seen).toEqual([]);
      expect(await sc.run("dirty()")).toBe(0);
    });

    it.concurrent("when closing a connection raises, its buffers are overwritten and the loop goes on", async () => {
      const sc = await start({ manner: "wait" });
      const b = await bob(sc);
      await b.take(1);
      await sc.run("say_aloud()");
      await until(() => sc.stt.got[0]?.whole, "the sound");
      sc.stt.got[0]?.conn.write("from be");
      await until(() => sc.run("it._hearing._text._length"), "the part");
      await sc.run(
        "setattr(it._hearing._text, 'conn', close_raises(it._hearing._text.conn)) or it.set_mute(True) or it.set_mute(False)",
      );
      expect(await b.take(2)).toEqual(["listening muted", "listening"]);
      expect(await sc.run("dirty()")).toBe(0);
      sc.stt.manner = { answer: "from before" };
      await sc.run("setattr(it._link, 'conn', close_raises(Narrow(it._link.conn, room=10)))");
      await sc.run("say_aloud()");
      await until(() => sc.run("any(entry[1] == 10 for entry in it._link._out)"), "the part");
      b.conn.destroy();
      expect(await (await bob(sc)).take(1)).toEqual(["listening"]);
      expect(await sc.run("dirty()")).toBe(0);
      expect(sc.log().split("close.failed error=OSError\n").length).toBe(3);
    });

    it.concurrent("a text of which no byte is out before a mute is not sent after it; the lines before and behind it are", async () => {
      const sc = await start({ manner: { answer: "from before" } });
      const b = await bob(sc, { reads: false });
      await until(() => sc.run("it._hearing.is_open()"), "the open input");
      const lines = ["listening"]; // for the configure, and one for each request
      const ask = () => lines.push("listening") && b.send("state");
      while ((await sc.run("it._link.unsent()")) < 50) await ask();
      await sc.run("say_aloud()");
      await until(() => sc.run("any(entry[2] for entry in it._link._out)"), "the waiting text");
      await ask();
      await settled(sc);
      expect(await sc.run("it._link._out[-1][2]")).toBe(false);
      await sc.run("it.set_mute(True)");
      await settled(sc);
      b.conn.resume();
      await until(() => b.seen.at(-1) === "listening muted", "the last line");
      expect(b.seen).toEqual([...lines, "listening muted"]);
      expect(await sc.run("dirty()")).toBe(0);
      expect(b.problems).toEqual([]);
    });

    /** Writes them together; the sidecar can still need more than one read for them. */
    const together = (b: Bob, ...asks: (() => unknown)[]) => {
      b.conn.cork();
      for (const ask of asks) ask();
      b.conn.uncork();
    };
    const states = (b: Bob, count: number) => () =>
      b.conn.write('{"command":"state"}\n'.repeat(count));
    it.concurrent.each([
      ["a line to speak", (b) => b.say("since then")],
      ["a new configure", (b) => b.configure(2)],
      ["the end of the connection", (b) => b.conn.end()],
      [
        "a state request with a line to speak",
        (b) => together(b, states(b, 1), () => b.say("since then")),
      ],
      [
        "a state request with a new configure",
        (b) => together(b, states(b, 1), () => b.configure(2)),
      ],
      [
        "more state requests than one read takes, with a line to speak behind them,",
        (b) => together(b, states(b, 300), () => b.say("since then")),
      ],
      [
        "a state request with the end of the connection",
        (b) => together(b, states(b, 1), () => b.conn.end()),
      ],
    ] as [string, (b: Bob) => unknown][])(
      "a text that waits is not sent when bob can read again and %s is there as well",
      async (_, ask) => {
        const sc = await start({ manner: { answer: "from before" } });
        const b = await bob(sc, { reads: false });
        await until(() => sc.run("it._hearing.is_open()"), "the open input");
        // Few lines, so that the connection could take them and the text after them.
        while ((await sc.run("it._link.unsent()")) < 5) await b.send("state");
        await sc.run("say_aloud()");
        await until(() => sc.run("any(entry[2] for entry in it._link._out)"), "the waiting text");
        await sc.run("gate.shut()");
        const closed = new Promise((done) => b.conn.once("close", done));
        await ask(b);
        b.conn.resume();
        const conn = "[it._link.conn]";
        const ready = `[len(got) for got in real_select.select(${conn}, ${conn}, [], 0)[:2]] == [1, 1]`;
        await until(() => sc.run(ready), "a connection that can be read and written");
        await settled(sc);
        b.conn.end();
        await closed;
        expect(b.seen.length).toBeGreaterThan(0);
        expect(b.seen).not.toContain("text: from before");
        expect([b.problems, b.unanswered]).toEqual([[], []]);
        expect(await sc.run("dirty()")).toBe(0);
      },
    );
  });

  it.concurrent("a bob who does not read is disconnected over 256 KiB still to send, and a text that waited for him is overwritten", async () => {
    const sc = await start();
    const b = await bob(sc, { reads: false });
    await until(() => sc.run("it._hearing.is_open()"), "the open input");
    while ((await sc.run("it._link.unsent()")) < 50) await b.send("state");
    await sc.run("say_aloud()");
    await until(() => sc.run("any(entry[2] for entry in it._link._out)"), "the waiting text");
    expect(await sc.run("dirty()")).toBeGreaterThan(50);
    b.conn.write('{"command":"state"}\n'.repeat(1000));
    await until(() => sc.log().includes("disconnected"), "the end");
    expect(sc.log()).toContain("reachy-voice: send.over_limit\n");
    expect(await sc.run("dirty()")).toBe(0);
    expect(await (await bob(sc)).take(1)).toEqual(["listening"]);
  });

  const LIMIT = 256 * 1024;
  it.concurrent.each([
    ["256 KiB still to send, without the part of the first line that is out: bob stays", LIMIT, 0],
    ["one byte more than that still to send: bob is disconnected", LIMIT + 1, 1],
  ])("%s", async (_, left, ends) => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    await sc.run("setattr(it._link, 'conn', Narrow(it._link.conn, room=16))");
    // A refused say has an answer of a known length: lines of 100 bytes, and the rest.
    const empty = '{"type":"playback","playbackId":"","phase":"failed"}\n'.length;
    const ask = (length: number) =>
      `${JSON.stringify({ command: "say", args: { text: "", playbackId: "x".repeat(length - empty) } })}\n`;
    const whole = Math.floor((left + 16 - 60) / 100);
    b.conn.write(ask(100).repeat(whole) + ask(left + 16 - 100 * whole));
    const handled = () => sc.log().split("say.refused").length - 1;
    await until(() => handled() === whole + 1, "every answer");
    await settled(sc);
    const unsent = "it._link and sum(len(line) - sent for line, sent, _ in it._link._out)";
    expect(await sc.run(unsent)).toBe(ends ? null : left);
    if (ends) await until(() => sc.log().includes("disconnected"), "the end");
    // At the limit there is none of these; one byte over it, only the last answer gives one.
    expect(sc.log().split("send.over_limit").length - 1).toBe(ends);
  });

  it.concurrent("500 ms after the output was closed the input opens, not before; a say in that time keeps it closed", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    await b.say("one");
    await until(() => b.seen.includes("ended"), "the end");
    await b.say("two");
    expect(await b.take(6)).toEqual([
      ...["playing", "started", "ended"],
      ...["started", "ended", "listening"],
    ]);
    const closed = (await sc.run("output.log")).filter(([what]: [string]) => what === "close");
    const opened = (await sc.run("microphone.log")).filter(([what]: [string]) => what === "open");
    expect([closed.length, opened.length]).toEqual([3, 2]); // the first one is the start's check
    const tail = opened[1][1] - closed[2][1];
    expect(tail).toBeGreaterThanOrEqual(0.5);
    expect(tail).toBeLessThan(0.9);
  });

  it.concurrent("commands that are written together have an answer each, in their order", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    b.conn.cork();
    for (const sent of [b.configure(1), b.send("state"), b.say("one"), b.send("state")]) void sent;
    b.conn.uncork();
    expect(await b.take(7)).toEqual([
      ...["listening", "listening", "playing", "playing"],
      ...["started", "ended", "listening"],
    ]);
  });

  it.concurrent("each configure has a health line of its own before the next command is handled; the input opens once, after them", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    b.conn.cork();
    for (const sent of [b.configure(2), b.configure(3)]) void sent;
    b.conn.uncork();
    expect(await b.take(2)).toEqual(["listening", "listening"]);
    const log = await sc.run("[what for what, _ in microphone.log]");
    expect(log).toEqual(["open", "close", "open"]);
    b.conn.cork();
    for (const sent of [b.configure(4), b.say("\n")]) void sent; // a say that is refused
    b.conn.uncork();
    expect(await b.take(2)).toEqual(["listening", "failed"]);
  });

  it.concurrent("the middle one of five answers takes under 100 ms while Piper synthesizes, while sound plays and while the program does not read", async () => {
    const sc = await start({ manner: "deaf" });
    const b = await bob(sc);
    await b.take(1);
    const answered = async (state: string) => {
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const sent = performance.now();
        await b.send("state");
        await until(() => b.seen.length, "the answer");
        times.push(performance.now() - sent);
        expect(await b.take(1)).toEqual([state]);
      }
      // Other cases run at the same time: the middle one of five.
      expect(times.sort((x, y) => x - y)[2]).toBeLessThan(100);
    };
    await sc.run("say_aloud(8.0)");
    await until(() => sc.stt.got.length, "the connection");
    await answered("listening");
    await sc.run("output.plays.clear()");
    await b.say("hold on");
    await b.take(1);
    await until(() => readIfThere(sc.at("tts/started")), "Piper");
    await answered("playing"); // Piper waits for a file
    writeFileSync(sc.at("tts/go"), "");
    await until(() => b.seen.includes("started"), "the sound");
    await b.take(1);
    await answered("playing"); // and the output for the next line
    await sc.run("output.plays.set()");
    expect(await b.take(2)).toEqual(["ended", "listening"]);
  });

  it.concurrent("a block that is dropped while the input is being closed is counted", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    await sc.run("microphone.takes[-1](bytes(48002))");
    await until(() => sc.log().includes("ears.blocks_dropped count=1\n"), "the counter");
    // Another one right before the closing takes effect.
    await sc.run(
      "setattr(it._hearing._input, 'close', lambda close=it._hearing._input.close: microphone.takes[-1](bytes(48002)) or close())",
    );
    await b.configure(2);
    expect(await b.take(1)).toEqual(["listening"]);
    await until(() => sc.log().includes("ears.blocks_dropped count=2\n"), "the second one");
  });

  it.concurrent("blocks that are dropped while the microphone opens are counted, though the opening fails then", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    // One for which there is no room, and one right before the closing takes effect.
    await sc.run(
      "setattr(microphone, 'open', lambda take, _: [take(b'{' * 1920) for _ in range(101)] and setattr(it._hearing._input, 'close', lambda close=it._hearing._input.close: take(bytes(48002)) or close()) or raises())",
    );
    await b.configure(2);
    expect(await b.take(1)).toEqual(["error VOICE_DEVICE_UNAVAILABLE"]);
    await until(() => sc.log().includes("ears.blocks_dropped count=2\n"), "the counter");
    expect(await sc.run("dirty()")).toBe(0);
  });

  it.concurrent("while the input's lock is held the microphone's thread does not wait, and its block is not taken", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    await sc.run("gate.shut()");
    const late = await sc.run(
      "[lock := it._hearing._input._copying, lock.acquire(), made := len(buffers), late := threading.Thread(target=microphone.takes[-1], args=(b'{' * 1920,)), late.start(), late.join(5)] and [late.is_alive(), waiting(), len(buffers) - made]",
    );
    await sc.run("lock.release()");
    expect(late).toEqual([false, 0, 0]);
  });

  it.concurrent("a full queue drops the block that comes, as one over 500 ms is, and both are counted", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    const [took, waiting, made] = await sc.run(
      "[gate.shut(), made := len(buffers), at := time.monotonic(), microphone.hear(at_48k(speech(3.0, hit=False, end=False)), hurry=True)] and [time.monotonic() - at, waiting(), len(buffers) - made]",
    );
    expect(took).toBeLessThan(0.5);
    expect([waiting, made]).toEqual([100, 100]); // of 150
    await sc.run("any(it._waker() for _ in range(70000))"); // more than the pipe holds
    await settled(sc);
    await until(() => sc.log().includes("ears.blocks_dropped count=50\n"), "the counter");
    await sc.run("microphone.takes[-1](bytes(48000)) or microphone.takes[-1](bytes(48002))");
    await until(() => sc.log().includes("ears.blocks_dropped count=51\n"), "the counter");
    expect(await sc.run("sidecar.MAX_BLOCK_BYTES == ears.MAX_BLOCK_BYTES")).toBe(true);
    await sc.run("say_aloud()");
    expect(await b.take(1)).toEqual(["text: what time is it"]);
  });

  it.concurrent("bob is answered while each call that other threads left for the loop leaves the next one", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    await sc.run("globals().update(again=it._later(lambda: again())) or again()");
    await b.send("state");
    expect(await b.take(1)).toEqual(["listening"]);
    await sc.run("globals().update(again=lambda: None)");
  });

  it.concurrent("the mute: on, unreadable and off; the input is open only when it is off, and a say is refused", async () => {
    const sc = await start({ mute: "unknown" });
    const b = await bob(sc);
    expect(await b.take(1)).toEqual(["error VOICE_MUTE_UNREADABLE muted"]);
    expect(await sc.run("microphone.log")).toEqual([]);
    await sc.run("it.set_mute(False)");
    expect(await b.take(1)).toEqual(["listening"]);
    await sc.run("it.set_mute(True)");
    expect(await b.take(1)).toEqual(["listening muted"]);
    await b.say("hello");
    expect(await b.take(1)).toEqual(["failed"]);
    // Of two changes at once the loop reads the last, and the input stays closed.
    await sc.run("gate.shut() or it.set_mute(False) or it.set_mute(True)");
    await settled(sc);
    expect(b.seen).toEqual([]);
    await sc.run("it.set_mute(None)");
    expect(await b.take(1)).toEqual(["error VOICE_MUTE_UNREADABLE muted"]);
    await sc.run("it.set_mute(False)");
    expect(await b.take(1)).toEqual(["listening"]);
    const log = await sc.run("[what for what, _ in microphone.log]");
    expect(log).toEqual(["open", "close", "open"]);
  });

  it.concurrent("a mute, a configure and a disconnect while a line plays: it plays on, its end is reported on its own connection if that stands with capture on, and the input stays closed until 500 ms after it", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    await sc.run("output.plays.clear()");
    await b.say("hello");
    expect(await b.take(2)).toEqual(["playing", "started"]);
    await sc.run("it.set_mute(True)");
    await sc.run("it.set_mute(False)");
    expect(await b.take(2)).toEqual(["playing muted", "playing"]);
    await b.configure(2);
    expect(await b.take(1)).toEqual(["playing"]);
    await sc.run("output.plays.set()");
    expect(await b.take(2)).toEqual(["ended", "listening"]);

    await sc.run("output.plays.clear()");
    await b.say("hello");
    expect(await b.take(2)).toEqual(["playing", "started"]);
    b.conn.destroy();
    const next = await bob(sc, { generation: 3 });
    expect(await next.take(1)).toEqual(["playing"]);
    await sc.run("output.plays.set()");
    expect(await next.take(1)).toEqual(["listening"]);
    const closed = (await sc.run("output.log")).at(-1);
    const opened = (await sc.run("microphone.log")).at(-1);
    expect([closed[0], opened[0]]).toEqual(["close", "open"]);
    expect(opened[1] - closed[1]).toBeGreaterThanOrEqual(0.5);
  });

  it.concurrent("when a configure turns capture off while a line plays, its end is not reported and the input stays closed", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    await sc.run("output.plays.clear()");
    await b.say("hello");
    expect(await b.take(2)).toEqual(["playing", "started"]);
    await b.configure(2, false);
    expect(await b.take(1)).toEqual(["off"]);
    await sc.run("output.plays.set()");
    await until(() => sc.log().includes("say.spoken"), "the end");
    await until(() => sc.run("it._tail_until is None and it._says == 0"), "the tail");
    await b.send("state");
    expect(await b.take(1)).toEqual(["off"]);
    expect(await sc.run("[what for what, _ in microphone.log]")).toEqual(["open", "close"]);
  });

  it.concurrent("a playback whose stop() raises is uncertain until the tail is over, 500 ms or more; after a close() that raises the ears stay closed on every connection, and the mouth speaks", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    await sc.run("output.fails.add('stop')");
    await b.say("one");
    const uncertain = "error VOICE_PLAYBACK_UNCERTAIN";
    expect(await b.take(5)).toEqual(["playing", "started", "failed", uncertain, "listening"]);
    const closed = (await sc.run("output.log")).at(-1);
    const opened = (await sc.run("microphone.log")).at(-1);
    expect([closed[0], opened[0]]).toEqual(["close", "open"]);
    expect(opened[1] - closed[1]).toBeGreaterThanOrEqual(0.5);
    await sc.run("output.fails.clear() or output.fails.add('close')");
    await b.say("two");
    expect(await b.take(4)).toEqual(["playing", "started", "failed", uncertain]);
    await sc.run("output.fails.clear()");
    await b.say("three");
    expect(await b.take(2)).toEqual(["started", "ended"]);
    await until(() => sc.run("it._tail_until is None"), "the tail");
    await b.configure(2);
    expect(await b.take(1)).toEqual([uncertain]);
    b.conn.destroy();
    const next = await bob(sc);
    expect(await next.take(1)).toEqual([uncertain]);
    const opens = await sc.run("sum(what == 'open' for what, _ in microphone.log)");
    expect(opens).toBe(2);
  });

  it.concurrent("a later line, also one without sound, replaces the uncertain end and its 500 ms", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    await sc.run(
      "[clock := [time.monotonic()]] and setattr(sidecar, 'time', Conn(time, monotonic=lambda: clock[0]))",
    );
    const passes = (seconds: number) =>
      sc.run(`clock.append(clock.pop() + ${seconds}) or settle()`);
    const state = async () => {
      await b.send("state");
      return [...(await b.take(1)), await sc.run("it._hearing.is_open()")];
    };
    await sc.run("output.fails.add('stop')");
    await b.say("one");
    const uncertain = "error VOICE_PLAYBACK_UNCERTAIN";
    expect(await b.take(4)).toEqual(["playing", "started", "failed", uncertain]);
    await passes(0.25);
    expect(await state()).toEqual([uncertain, false]);
    await b.say("fail");
    expect(await b.take(2)).toEqual(["playing", "failed"]);
    expect(await state()).toEqual(["playing", false]);
    await passes(0.375);
    expect(await state()).toEqual(["playing", false]);
    await passes(0.25);
    expect(await b.take(1)).toEqual(["listening"]);
    expect(await state()).toEqual(["listening", true]);
  });

  it.concurrent("a health line goes out when only the code is another one", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    await sc.run("output.plays.clear() or output.fails.add('close')");
    await b.say("one");
    expect(await b.take(2)).toEqual(["playing", "started"]);
    await sc.run("it.set_mute(None)");
    expect(await b.take(1)).toEqual(["error VOICE_MUTE_UNREADABLE muted"]);
    await sc.run("output.plays.set()");
    expect(await b.take(2)).toEqual(["failed", "error VOICE_PLAYBACK_UNCERTAIN muted"]);
  });

  it.concurrent("lines wait their turn, each with its reports under its own id: a failed one, one that raises, and the sixth, which is refused", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    await sc.run("output.plays.clear()");
    await sc.run(
      'setattr(it._speaker._mouth, "synthesize", lambda text, works=it._speaker._mouth.synthesize: 1 / 0 if text == "raise" else works(text))',
    );
    const one = await b.say("one");
    const fails = await b.say("fail");
    const raises = await b.say("raise");
    const four = await b.say("four");
    const five = await b.say("five");
    const six = await b.say("six");
    expect(await b.take(3).then((lines) => lines.sort())).toEqual(["failed", "playing", "started"]);
    expect(sc.log()).toMatch(/say\.refused playback=[0-9a-f]{16} reason=waiting/);
    await sc.run("output.plays.set()");
    expect(await b.take(8)).toEqual([
      ...["ended", "failed", "failed"],
      ...["started", "ended", "started", "ended", "listening"],
    ]);
    const spoken = (id: string) => [
      [id, "started"],
      [id, "ended"],
    ];
    expect(b.reports.filter(([id]) => id === six)).toEqual([[six, "failed"]]);
    expect(b.reports.filter(([id]) => id !== six)).toEqual([
      ...spoken(one),
      [fails, "failed"],
      [raises, "failed"],
      ...spoken(four),
      ...spoken(five),
    ]);
    expect(sc.log()).toMatch(/say\.error error=ZeroDivisionError playback=[0-9a-f]{16}/);
  });

  it.concurrent("the text of an utterance is not in the sidecar's log, nor in a file that is in the test's folder afterwards", async () => {
    const known = `marker-${randomUUID()}`;
    const sc = await start({ manner: { answer: `Hey Jarvis, ${known}` } });
    const b = await bob(sc);
    await b.take(1);
    await sc.run("say_aloud()");
    expect(await b.take(1)).toEqual([`text: Hey Jarvis, ${known}`]);
    sc.stt.manner = { answer: Buffer.concat([Buffer.from(known), Buffer.from([0xff])]) };
    await sc.run("say_aloud()");
    await until(() => sc.log().includes("ears.stt_not_utf8 count=1"), "the counter");
    sc.stt.manner = { answer: known.repeat(200) };
    await sc.run("say_aloud()");
    await until(() => sc.log().includes("ears.stt_answer_too_long count=1"), "the counter");
    b.conn.destroy();
    await until(() => sc.log().includes("disconnected"), "the end");
    expect(sc.log()).not.toContain("marker");
    expect(sc.log()).not.toContain(sc.at(""));
    const files = filesUnder(sc.at(""));
    expect(files.length).toBeGreaterThan(3);
    for (const file of files) expect(readFileSync(file).includes("marker"), file).toBe(false);
  });
});

describe("bob#356 V2b 3c-1 — the sidecar and bob's own capability", () => {
  it.concurrent("an utterance becomes a turn without the name, a say is confirmed, and the link stays", async () => {
    const sc = await start({ manner: { answer: "the end. Hey Jarvis, what time is it?" } });
    const clock = testClock();
    const events: OrgEvent[] = [];
    const store: OrgEventStore = {
      write: async (event) => {
        events.push(event);
        return { id: orgEventRecordId(event) };
      },
      getById: async () => null,
    };
    const state: PolicyState = {
      profile: "voice",
      wakeName: "jarvis",
      enrolment: {},
      mute: false,
      nowMs: () => 1_000,
      roomSpeechOrigins: ["run"],
    };
    const client = new UnixSocketReachyClient({ socket: sc.at("s.sock") });
    const turns: string[] = [];
    const wired = wireReachyCapability({
      pi: { registerTool() {} },
      commands: client,
      memory: {
        async writePrivate() {
          throw new Error("no memory write is expected");
        },
      },
      store,
      state,
      sidecarVersion: VERSION,
      capture: true,
      wakeModelSha256: WAKE_SHA256,
      sttModelSha256: sha256("a speech-to-text model"),
      monotonicMs: clock.now,
      playbackMs: () => 100,
      playbackMarginMs: 5_000,
      readOrigin: () => ({ kind: "run" }),
      admitVoiceTurn: async (_origin, text) => {
        turns.push(text);
        return [];
      },
      log: () => {},
    });
    let chain: Promise<unknown> = Promise.resolve();
    client.onLine((line) => {
      chain = chain.then(() => wired.handleLine(line));
    });
    await client.connect();
    await wired.connected();
    await until(() => wired.link().ears === "listening", "the listening ears");
    clock.advance(AFTER_CONNECT_MS + 1);
    await sc.run("say_aloud()");
    await until(() => turns.length === 1, "the turn");
    expect(turns).toEqual(["what time is it?"]);
    expect(await wired.speak("ten past nine")).toMatchObject({ kind: "admitted" });
    await until(() => wired.link().ears === "playing", "the playing ears");
    await until(() => wired.link().ears === "listening", "the listening ears");
    await chain;
    // A second line is admitted: bob got the first one's end.
    expect(await wired.speak("anything else")).toMatchObject({ kind: "admitted" });
    await until(() => sc.log().split("say.spoken").length === 3, "the second line");
    await until(() => wired.link().ears === "listening", "the listening ears");
    expect(wired.link().phase).toBe("ready");
    const refused = events.filter((event) => /refused|malformed/.test(event.kind));
    expect(refused).toEqual([]);
    client.close();
  });
});

describe("bob#356 V2b 3c-1 — the sidecar that cannot listen", () => {
  const spoken = ["started", "ended"];
  const noHash = ["ears.sttModelHash (null with capture on)"];

  it.concurrent("the program's model is hashed at the start: another file there, or the first one, changes nothing later", async () => {
    const sc = await start();
    writeFileSync(sc.at("stt.bin"), "another model");
    const b = await bob(sc); // which takes the first model's sha256 alone
    expect(await b.take(1)).toEqual(["listening"]);
    await b.configure(2);
    expect(await b.take(1)).toEqual(["listening"]);

    const without = await start({ noModel: true });
    writeFileSync(without.at("none.bin"), "a speech-to-text model");
    const c = await bob(without, { refused: noHash });
    expect(await c.take(1)).toEqual(["error VOICE_MODEL_UNAVAILABLE"]);
    await c.configure(2);
    expect(await c.take(1)).toEqual(["error VOICE_MODEL_UNAVAILABLE"]);
  });

  it.concurrent("a configure keeps the ears that are loaded; the one after a failure of theirs loads them again", async () => {
    const sc = await start();
    const b = await bob(sc);
    await b.take(1);
    await sc.run("[first := it._hearing._ears] and None");
    await b.configure(2);
    expect(await b.take(1)).toEqual(["listening"]);
    expect(await sc.run("[it._hearing._ears is first, len(loads)]")).toEqual([true, 1]);
    await sc.run("setattr(first._wake, 'step', None)");
    await sc.run("say_aloud(0.02, hit=False)");
    expect(await b.take(1)).toEqual(["error VOICE_MODEL_UNAVAILABLE"]);
    await b.configure(3);
    expect(await b.take(1)).toEqual(["listening"]);
    expect(await sc.run("[it._hearing._ears in (None, first), len(loads)]")).toEqual([false, 2]);
  });

  it.concurrent("with capture off it does not load ears.py, open the microphone or connect, and the next command waits for the line, as before", async () => {
    const sc = await start({ ears: "real" });
    const b = await bob(sc, { capture: false });
    expect(await b.take(1)).toEqual(["off"]);
    await sc.run("output.plays.clear()");
    await b.say("one");
    await until(() => sc.run("output.log[-1][0] == 'write'"), "the sound");
    await b.send("state");
    await b.say("two");
    await new Promise((r) => setTimeout(r, 50));
    expect(b.seen).toEqual([]);
    await sc.run("output.plays.set()");
    expect(await b.take(1)).toEqual(["off"]);
    await until(() => sc.log().split("say.spoken").length === 3, "both lines");
    expect(b.seen).toEqual([]);
    expect(await sc.run("[path for path in opened if path.endswith('ears.py')]")).toEqual([]);
    expect(
      await sc.run("[n for n in ('numpy', 'onnxruntime', 'pymicro_wakeword') if n in sys.modules]"),
    ).toEqual([]);
    expect(await sc.run("microphone.log")).toEqual([]);
    expect(sc.stt.got).toEqual([]);
  });

  const unavailable = "VOICE_MODEL_UNAVAILABLE";
  it.concurrent.each([
    ["no microphone", { microphone: false }, "VOICE_DEVICE_UNAVAILABLE", 0, []],
    ["a missing package or model of ears.py", { ears: "real" }, unavailable, 1, []],
    [
      "wake word model tensors that are not the recorded ones",
      { ears: "mismatch" },
      "VOICE_WAKE_MODEL_MISMATCH",
      1,
      [],
    ],
    ["no socket of the program", { socket: "none.sock" }, unavailable, 0, []],
    ["a file in the place of the program's socket", { socket: "stt.bin" }, unavailable, 0, []],
    ["no model of the program", { noModel: true }, unavailable, 0, noHash],
  ] as [string, Options, string, number, string[]][])(
    "%s: the code and a closed input, the ears are loaded only when the rest is there, and the mouth speaks",
    async (_, options, code, loads, refused) => {
      const sc = await start(options);
      const b = await bob(sc, { refused });
      expect(await b.take(1)).toEqual([`error ${code}`]);
      await b.say("hello");
      expect(await b.take(2)).toEqual(spoken);
      await until(() => sc.run("it._tail_until is None"), "the tail");
      await b.send("health");
      expect(await b.take(1)).toEqual([`error ${code}`]);
      expect(await sc.run("microphone.log if microphone else []")).toEqual([]);
      expect(await sc.run("len(loads)")).toBe(loads);
      expect(sc.stt.got).toEqual([]);
    },
  );

  it.concurrent("when the rest is there, each configure with capture on looks for the program's socket file again; a state request leaves the result", async () => {
    const sc = await start();
    const gone = "os.unlink(it._hearing._stt_socket)";
    await sc.run(gone);
    const b = await bob(sc);
    const now = async () => [
      ...(await b.take(1)),
      ...(await sc.run("[it._hearing.is_open(), len(loads)]")),
    ];
    expect(await now()).toEqual([`error ${unavailable}`, false, 0]);
    await sc.run("dead_socket(it._hearing._stt_socket)");
    await b.send("state");
    expect(await now()).toEqual([`error ${unavailable}`, false, 0]);
    await b.configure(2);
    expect(await now()).toEqual(["listening", true, 1]);
    await sc.run(gone);
    await b.send("state");
    expect(await now()).toEqual(["listening", true, 1]);
    await b.configure(3);
    expect(await now()).toEqual([`error ${unavailable}`, false, 1]);
  });

  it.concurrent.each([
    [
      "the microphone does not open",
      "microphone.fails.add('open')",
      "configure",
      "VOICE_DEVICE_UNAVAILABLE",
    ],
    [
      "the microphone does not close for a configure",
      "microphone.fails.add('close')",
      "configure",
      "VOICE_DEVICE_UNAVAILABLE",
    ],
    [
      "ears.py fails when a configure resets it",
      "setattr(it._hearing._ears._wake, 'reset', None)",
      "configure",
      "VOICE_MODEL_UNAVAILABLE",
    ],
    [
      "the microphone does not close",
      "microphone.fails.add('close')",
      "it.set_mute(True) or it.set_mute(False)",
      "VOICE_DEVICE_UNAVAILABLE",
    ],
    [
      "ears.py fails on a block",
      "setattr(it._hearing._ears._wake, 'step', None)",
      "say_aloud(0.02, hit=False)",
      "VOICE_MODEL_UNAVAILABLE",
    ],
    [
      "ears.py fails when it is reset",
      "setattr(it._hearing._ears._wake, 'reset', None)",
      "say_aloud(0.1, end=False) and it.set_mute(True) or it.set_mute(False)",
      "VOICE_MODEL_UNAVAILABLE",
    ],
    [
      "nobody listens on the program's socket",
      "os.unlink(it._hearing._stt_socket) or dead_socket(it._hearing._stt_socket)",
      "say_aloud(1.0)",
      "VOICE_MODEL_UNAVAILABLE",
    ],
    [
      "no socket can be made for the program",
      "next_socket(raises)",
      "say_aloud(1.0)",
      "VOICE_MODEL_UNAVAILABLE",
    ],
    [
      "the program's socket cannot be set up",
      "next_socket(lambda *made: Conn(socket.socket(*made), setblocking=raises))",
      "say_aloud(1.0)",
      "VOICE_MODEL_UNAVAILABLE",
    ],
  ])(
    "%s: the code, closed and overwritten, until bob's next configure; the mouth speaks",
    async (name, breaks, then, code) => {
      const sc = await start();
      const b = await bob(sc);
      await b.take(1);
      await sc.run(breaks);
      if (then === "configure") await b.configure(2);
      else await sc.run(then);
      await until(() => b.seen.includes(`error ${code}`), "the code");
      await b.take(1);
      expect(await sc.run("[it._hearing.is_open(), dirty()]")).toEqual([false, 0]);
      if (then === "say_aloud(1.0)")
        await until(() => sc.log().includes("ears.stt_unreachable count=1\n"), "the counter");
      await b.say("hello");
      expect(await b.take(2)).toEqual(spoken);
      await sc.run("microphone.fails.clear()");
      await until(() => sc.run("it._tail_until is None"), "the tail");
      await b.configure(3);
      expect(await b.take(1)).toEqual(["listening"]);
      if (name.startsWith("nobody")) return; // and nobody does now
      await sc.run("say_aloud()");
      expect(await b.take(1)).toEqual(["text: what time is it"]);
    },
  );
});
