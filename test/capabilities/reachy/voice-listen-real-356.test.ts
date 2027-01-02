// bob#356 V2b part 3c-1 — from 48-kHz sound to the transcript line, with the
// pinned packages and models, which are in the folder that $BOB_REACHY_PIPER_LANE
// names, as in voice-real-packages-356.test.ts, and the repository's recordings. The
// last case also needs the built speech-to-text program and its model, which
// $BOB_STT_PROGRAM and $BOB_STT_MODEL name. The macOS job has them all and fails a skip. No case
// opens a sound device.
import { afterAll, describe, expect, it } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { cleanUp, connect, settled, sha256, start, until } from "./voice-listen.js";

const LANE = process.env.BOB_REACHY_PIPER_LANE;
const PROGRAM = process.env.BOB_STT_PROGRAM;
const MODEL = process.env.BOB_STT_MODEL;
afterAll(cleanUp);

describe.skipIf(!LANE)("bob#356 V2b 3c-1 — the sidecar listens with the real packages", () => {
  it("the recording of the wake word and a question gives the program ears.py's utterance and bob one line; the other recording gives nothing", async () => {
    const sc = await start({ ears: "real", lane: LANE ?? "" });
    const seen: string[] = [];
    const b = await connect(sc, { capture: true, generation: 1, reads: true }, (line) => {
      const got = JSON.parse(line);
      const { generation, ears, mode, text } = got;
      seen.push(got.type === "health" ? `${generation} ${ears.state} ${mode}` : `text: ${text}`);
    });
    const take = async () => {
      await until(() => seen.length > 0, "a line");
      return seen.splice(0);
    };
    expect(await take()).toEqual(["1 listening trained"]);
    await sc.run("[first := it._hearing._ears] and None");
    const utterances = await sc.run(
      "[sound := quiet(1, 1) + recording('hey-jarvis') + quiet(1.5, 2), microphone.hear(sound)] and expected(sound)",
    );
    expect(utterances).toHaveLength(1);
    expect(await take()).toEqual(["text: what time is it"]);
    await sc.run("microphone.hear(quiet(1, 3) + recording('hey-travis') + quiet(4, 4))");
    await until(() => sc.run("waiting() == 0"), "the ears");
    await settled(sc);
    expect(sc.stt.got.map((u) => sha256(u.sound))).toEqual(utterances);
    await b.configure(2);
    expect(await take()).toEqual(["2 listening trained"]);
    expect(await sc.run("it._hearing._ears is first")).toBe(true);
    await sc.run("microphone.hear(sound)");
    expect(await take()).toEqual(["text: what time is it"]);
    expect(sc.stt.got.map((u) => sha256(u.sound))).toEqual([utterances[0], utterances[0]]);
  }, 60_000);

  it.skipIf(!PROGRAM || !MODEL)(
    "the built program makes the text of the recording, and bob gets it as one line with the model's sha256 before it",
    async () => {
      const stt = { program: realpathSync(PROGRAM ?? ""), model: realpathSync(MODEL ?? "") };
      const sc = await start({ ears: "real", lane: LANE ?? "", stt });
      const seen: string[] = [];
      await connect(sc, { capture: true, generation: 1, reads: true }, (line) => seen.push(line));
      await until(() => seen.length > 0, "the health line");
      const health = JSON.parse(seen[0] ?? "");
      expect(health.ears).toMatchObject({
        state: "listening",
        sttModelHash: sha256(readFileSync(stt.model)),
      });
      await sc.run("microphone.hear(quiet(1, 1) + recording('hey-jarvis') + quiet(1.5, 2))");
      await until(() => seen.length > 1, "the text");
      const { text, ...rest } = JSON.parse(seen[1] ?? "");
      expect(text).toMatch(/jarvis.*time/i);
      expect(rest).toEqual({ type: "transcript", ts: expect.any(String), wakeHeard: true });
      await settled(sc);
      expect(seen).toHaveLength(2);
      expect(sc.stt.got).toEqual([]);
    },
    60_000,
  );
});
