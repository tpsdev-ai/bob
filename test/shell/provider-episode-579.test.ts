// bob#579 slice 4 (the state half) — the episode file, the reader, the next
// try, which provider takes the next turn, and the notice texts, without a
// session. The clock is passed; nothing here depends on the real date.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createProviderEpisode, readProviderEpisode } from "../../src/shell/provider-episode.js";
import { formatResetAt, ProviderRefusedError } from "../../src/shell/provider-refusal.js";

const NOW = new Date("2026-12-22T12:00:00.000Z");
const MIN = 60_000;
const RESETS = new Date("2026-12-23T12:00:00.000Z");
const NEXT = new Date(RESETS.getTime() + MIN);

const ONE = { provider: "provider-a", model: "model-a" };

const PROVIDERS = [
  { provider: "provider-a", model: "model-a" },
  { provider: "provider-b", model: "model-b" },
  { provider: "provider-c", model: "model-c" },
];

function refused(
  cls: "limit" | "payment" | "down" | "other" | "not-included",
  options: { provider?: string; model?: string; resetsAt?: Date } = {},
): ProviderRefusedError {
  return new ProviderRefusedError({
    class: cls,
    provider: options.provider ?? "provider-a",
    model: options.model ?? "model-a",
    ...(options.resetsAt ? { resetsAt: options.resetsAt.getTime() } : {}),
  });
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function refusalRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: "provider-a",
    model: "model-a",
    class: "limit",
    since: NOW.toISOString(),
    resetsAt: RESETS.toISOString(),
    nextTry: NEXT.toISOString(),
    tries: 1,
    ...over,
  };
}

function record(
  refusals: unknown[] = [refusalRow()],
  everyRefused?: string,
): Record<string, unknown> {
  return { version: 2, refusals, ...(everyRefused ? { everyRefused } : {}) };
}

describe("readProviderEpisode (#579 slice 4)", () => {
  it("accepts a refusal of each of five providers", () => {
    const rows = [1, 2, 3, 4, 5].map((n) => refusalRow({ provider: `provider-${n}` }));
    expect(readProviderEpisode(JSON.stringify(record(rows))).valid).toBe(true);
  });

  it("accepts a name with any printable ASCII character except a space", () => {
    const names = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
    const rows = [refusalRow({ provider: names, model: names })];
    expect(readProviderEpisode(JSON.stringify(record(rows))).valid).toBe(true);
    for (const bad of ["a b", "a\n", "a\u001b[31m", "\u00e9", "", "a".repeat(201)]) {
      for (const row of [refusalRow({ provider: bad }), refusalRow({ model: bad })]) {
        expect(readProviderEpisode(JSON.stringify(record([row]))).valid).toBe(false);
      }
    }
  });

  it("accepts exactly the written shape, without resetsAt or everyRefused too", () => {
    expect(readProviderEpisode(JSON.stringify(record()))).toEqual({
      valid: true,
      record: record(),
    });
    const { resetsAt: _resetsAt, ...withoutReset } = refusalRow();
    const told = NOW.toISOString();
    expect(readProviderEpisode(JSON.stringify(record([withoutReset], told)))).toEqual({
      valid: true,
      record: record([withoutReset], told),
    });
  });

  const refusedRows: Array<[string, (value: Record<string, unknown>) => void]> = [
    ["an extra top-level key", (value) => (value.extra = "x")],
    ["version 1", (value) => (value.version = 1)],
    ["a refusals value that is not a list", (value) => (value.refusals = {})],
    ["no refusals", (value) => (value.refusals = [])],
    ["an everyRefused that is not a time", (value) => (value.everyRefused = true)],
    [
      "six refusals",
      (value) =>
        (value.refusals = ["a", "b", "c", "d", "e", "f"].map((name) =>
          refusalRow({ provider: `provider-${name}` }),
        )),
    ],
    ["an extra refusal key", (value) => (first(value).extra = "x")],
    ["the class other", (value) => (first(value).class = "other")],
    ["a missing since", (value) => delete first(value).since],
    ["a since that is not a time", (value) => (first(value).since = "yesterday")],
    ["a nextTry that is not a time", (value) => (first(value).nextTry = "soon")],
    ["a resetsAt in another form", (value) => (first(value).resetsAt = "Dec 22 2026")],
    ["a missing nextTry", (value) => delete first(value).nextTry],
    ["tries 0", (value) => (first(value).tries = 0)],
    ["tries 1.5", (value) => (first(value).tries = 1.5)],
    ["tries as text", (value) => (first(value).tries = "1")],
    [
      "a provider listed twice",
      (value) => (value.refusals = [refusalRow(), refusalRow({ model: "model-z" })]),
    ],
    ["a control character in model", (value) => (first(value).model = "model\u0001a")],
    ["an empty provider", (value) => (first(value).provider = "")],
    ["a provider that is a number", (value) => (first(value).provider = 5)],
    ["a model that is a number", (value) => (first(value).model = 5)],
    ["a refusal that is null", (value) => (value.refusals = [null])],
  ];
  for (const [label, mutate] of refusedRows) {
    it(`calls ${label} unreadable`, () => {
      const value = record();
      mutate(value);
      expect(readProviderEpisode(JSON.stringify(value)).valid).toBe(false);
    });
  }

  it("calls a non-object, broken JSON and a bare version 1 file unreadable", () => {
    expect(readProviderEpisode("[]").valid).toBe(false);
    expect(readProviderEpisode("{").valid).toBe(false);
    expect(
      readProviderEpisode(
        JSON.stringify({ version: 1, provider: "provider-a", model: "model-a", class: "limit" }),
      ).valid,
    ).toBe(false);
  });
});

type Row = Record<string, unknown>;

function first(value: Record<string, unknown>): Row {
  return (value.refusals as Row[])[0] as Row;
}

describe("createProviderEpisode (#579 slice 4)", () => {
  let dir: string;
  let path: string;
  let logs: string[];
  let notices: string[];
  let clock: Date;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bob-episode-579-"));
    path = join(dir, "provider-refusal.json");
    logs = [];
    notices = [];
    clock = NOW;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function make(providers = PROVIDERS, options: { sender?: boolean } = {}) {
    const episode = createProviderEpisode({
      path,
      providers,
      log: (m) => logs.push(m),
      now: () => clock,
    });
    if (options.sender !== false) {
      episode.setNoticeSender((text) => {
        notices.push(text);
      });
    }
    return episode;
  }

  const stored = () => JSON.parse(readFileSync(path, "utf8"));

  describe("next try", () => {
    const soon = new Date(NOW.getTime() + 10 * MIN);
    const far = new Date(NOW.getTime() + 3 * 24 * 60 * MIN);
    const rows: Array<[string, Date | undefined, number, Date]> = [
      ["a reset in 10 minutes", soon, 1, new Date(soon.getTime() + MIN)],
      ["a reset in 3 days is capped at 24 hours", far, 1, new Date(NOW.getTime() + 24 * 60 * MIN)],
      ["no reset on the first try", undefined, 1, new Date(NOW.getTime() + MIN)],
      ["no reset on the second try", undefined, 2, new Date(NOW.getTime() + 15 * MIN)],
      ["no reset on the third try", undefined, 3, new Date(NOW.getTime() + 60 * MIN)],
      ["no reset on the fourth try", undefined, 4, new Date(NOW.getTime() + 60 * MIN)],
    ];
    for (const [label, resetsAt, tries, nextTry] of rows) {
      it(`takes ${label}`, () => {
        const episode = make();
        for (let attempt = 0; attempt < tries; attempt += 1) {
          episode.turnRefused(0, refused("limit", resetsAt ? { resetsAt } : {}));
        }
        expect(stored().refusals[0]).toMatchObject({
          nextTry: nextTry.toISOString(),
          tries,
        });
      });
    }

    it("keeps a reset that is still ahead when a probe ends without an answer, and only then", async () => {
      const episode = make();
      const resetsAt = new Date(NOW.getTime() + 4 * 24 * 60 * MIN);
      episode.turnRefused(0, refused("limit", { resetsAt }));
      for (const [days, tries, minutes, kept] of [
        [1, 2, 15, resetsAt.toISOString()],
        [4, 3, 60, undefined],
      ] as const) {
        clock = new Date(NOW.getTime() + days * 24 * 60 * MIN);
        episode.probeEnded(0);
        const nextTry = new Date(clock.getTime() + minutes * MIN).toISOString();
        const { since, ...row } = stored().refusals[0] as Record<string, unknown>;
        expect(since).toBe(NOW.toISOString());
        const { provider, model } = ONE;
        expect(row).toEqual({
          provider,
          model,
          class: "limit",
          ...(kept ? { resetsAt: kept } : {}),
          nextTry,
          tries,
        });
      }
      // Another provider can take the turns: the owner heard of the hand-over only.
      await settle();
      expect(notices).toHaveLength(1);
      expect(stored()).not.toHaveProperty("everyRefused");
    });

    it("follows a reset after two tries without one", () => {
      const episode = make();
      episode.turnRefused(0, refused("down"));
      episode.turnRefused(0, refused("down"));
      episode.turnRefused(0, refused("limit", { resetsAt: soon }));
      expect(stored().refusals[0]).toMatchObject({
        class: "limit",
        since: NOW.toISOString(),
        resetsAt: soon.toISOString(),
        nextTry: new Date(soon.getTime() + MIN).toISOString(),
        tries: 3,
      });
    });

    it("counts a try after an answer from one again", () => {
      const episode = make();
      episode.turnRefused(0, refused("down"));
      episode.turnRefused(0, refused("down"));
      episode.turnAnswered(0);
      episode.turnRefused(0, refused("down"));
      expect(stored().refusals[0]).toMatchObject({
        nextTry: new Date(NOW.getTime() + MIN).toISOString(),
        tries: 1,
      });
    });
  });

  describe("choose", () => {
    it("picks the primary when none refused", () => {
      expect(make().choose()).toEqual({ index: 0, probe: false });
    });

    it("skips the primary once it refused", () => {
      const episode = make();
      episode.turnRefused(0, refused("limit"));
      expect(episode.choose()).toEqual({ index: 1, probe: false });
    });

    it("gives the primary back as a probe from its next try on", () => {
      const episode = make();
      episode.turnRefused(0, refused("limit"));
      clock = new Date(NOW.getTime() + MIN - 1);
      expect(episode.choose()).toEqual({ index: 1, probe: false });
      clock = new Date(NOW.getTime() + MIN);
      expect(episode.choose()).toEqual({ index: 0, probe: true });
    });

    it("skips the first two refused", () => {
      const episode = make();
      episode.turnRefused(0, refused("limit"));
      episode.turnRefused(1, refused("down"));
      expect(episode.choose()).toEqual({ index: 2, probe: false });
    });

    it("answers undefined when every provider refused", () => {
      const episode = make();
      for (const index of [0, 1, 2]) episode.turnRefused(index, refused("down"));
      expect(episode.choose()).toBeUndefined();
    });

    it("gives the second back as a probe when only it is due", () => {
      const episode = make();
      episode.turnRefused(0, refused("limit", { resetsAt: new Date(NOW.getTime() + 60 * MIN) }));
      episode.turnRefused(1, refused("down"));
      episode.turnRefused(2, refused("down"));
      clock = new Date(NOW.getTime() + 2 * MIN);
      expect(episode.choose()).toEqual({ index: 1, probe: true });
    });
  });

  it("keeps trying the one provider on every turn", () => {
    const episode = make([ONE]);
    episode.turnRefused(0, refused("limit"));
    expect(episode.choose()).toEqual({ index: 0, probe: false });
    expect(episode.earliestTry()).toEqual(new Date(NOW.getTime() + MIN));
  });

  describe("notices", () => {
    it("sends today's start and end texts for one provider", async () => {
      const episode = make([ONE]);
      episode.turnRefused(0, refused("limit", { resetsAt: RESETS }));
      await settle();
      expect(notices).toEqual([
        `My model provider's usage limit is reached. It resets on ${formatResetAt(RESETS)}. Until then I can't answer in channels, and scheduled jobs fail.`,
      ]);
      episode.turnAnswered(0);
      await settle();
      expect(notices[1]).toBe(
        `My model provider answers again. The first failed turn was on ${formatResetAt(NOW)}. Scheduled jobs that failed are not repeated.`,
      );
      expect(logs).toEqual([
        `[bob] provider answers again: provider-a/model-a, refused since ${NOW.toISOString()}`,
      ]);
    });

    it("hands the turn to the next provider on the primary's first refusal", async () => {
      const episode = make();
      episode.turnRefused(0, refused("limit", { resetsAt: RESETS }));
      await settle();
      expect(notices).toEqual([
        `My model provider's usage limit is reached. It resets on ${formatResetAt(RESETS)}. Until then I answer with my other providers, first provider-b/model-b. They do not know the conversation so far.`,
      ]);
    });

    it("names the fallback bob tries first, also when one before it in the list waits", async () => {
      const episode = make();
      episode.turnRefused(1, refused("limit", { resetsAt: RESETS }));
      episode.turnRefused(0, refused("down"));
      await settle();
      expect(notices).toEqual([
        "My model provider is not answering. Until it answers again I answer with my other providers, first provider-c/model-c. They do not know the conversation so far.",
      ]);
    });

    it("names an only fallback as the one that answers", async () => {
      make(PROVIDERS.slice(0, 2)).turnRefused(0, refused("limit", { resetsAt: RESETS }));
      await settle();
      expect(notices).toEqual([
        `My model provider's usage limit is reached. It resets on ${formatResetAt(RESETS)}. Until then I answer with provider-b/model-b, which does not know the conversation so far.`,
      ]);
    });

    it("names no time when the primary gave none, with and without a fallback", async () => {
      const alone = "I can't answer in channels, and scheduled jobs fail.";
      const helped =
        "Until it answers again I answer with my other providers, first provider-b/model-b. They do not know the conversation so far.";
      for (const [cls, reason, until] of [
        ["down", "My model provider is not answering.", "Until it does"],
        ["limit", "My model provider's usage limit is reached.", "Until it is lifted"],
        ["payment", "My model provider refuses my requests for payment.", "Until that is settled"],
      ] as const) {
        notices = [];
        for (const providers of [[ONE], PROVIDERS]) {
          rmSync(path, { force: true });
          make(providers).turnRefused(0, refused(cls));
          await settle();
        }
        expect(notices).toEqual([`${reason} ${until} ${alone}`, `${reason} ${helped}`]);
      }
    });

    it("says no provider answers, at most once an hour until the primary answers", async () => {
      const episode = make();
      for (const index of [0, 1, 2]) episode.turnRefused(index, refused("down"));
      await settle();
      expect(notices).toHaveLength(2);
      expect(notices[1]).toBe(
        `None of my model providers answers now. Until one does I can't answer in channels, and scheduled jobs fail. I try again on ${formatResetAt(new Date(NOW.getTime() + MIN))}.`,
      );
      expect(stored().everyRefused).toBe(NOW.toISOString());
      // A restart does not repeat it.
      const restarted = make();
      restarted.turnRefused(1, refused("down"));
      await settle();
      expect(notices).toHaveLength(2);
      // A fallback that answers now and then does not repeat it within the hour.
      const answersThenRefuses = async (minutes: number) => {
        clock = new Date(NOW.getTime() + minutes * MIN);
        restarted.turnAnswered(2);
        // Then every one refuses, whether a turn would have asked it by now or not.
        for (const index of [0, 1, 2]) restarted.turnRefused(index, refused("down"));
        await settle();
      };
      await answersThenRefuses(59);
      expect(notices).toHaveLength(2);
      await answersThenRefuses(60);
      expect(notices).toHaveLength(3);
      // The primary's answer has its own text; its next refusal, which leaves no
      // provider again, repeats the last one without waiting for the hour.
      restarted.turnAnswered(0);
      restarted.turnRefused(0, refused("down"));
      await settle();
      expect(notices).toHaveLength(5);
      expect(notices[4]).toStartWith("None of my model providers answers now.");
    });

    it("says it again when a fallback answered within the hour and refuses again, an hour or more later", async () => {
      // The minutes of the fallback's next refusals, and the number of notices after each.
      const cases: Array<Array<[number, number]>> = [
        [[59, 2]],
        [[60, 3]],
        [[3 * 24 * 60, 3]],
        // It refused again within the hour: the owner hears it at the first refusal after it.
        [
          [40, 2],
          [59, 2],
          [116, 3],
          [200, 3],
        ],
      ];
      for (const steps of cases) {
        for (const lastEnd of ["turnRefused", "probeEnded"] as const) {
          clock = NOW;
          notices = [];
          let episode = make(PROVIDERS.slice(0, 2));
          for (const index of [0, 1]) episode.turnRefused(index, refused("down"));
          clock = new Date(NOW.getTime() + 30 * MIN);
          episode.turnAnswered(1);
          for (const [minutes, count] of steps) {
            clock = new Date(NOW.getTime() + minutes * MIN);
            // The primary's ending comes last, whether a turn would have asked it or not.
            episode.turnRefused(1, refused("down"));
            episode[lastEnd](0, refused("down"));
            await settle();
            expect(episode.choose()).toBeUndefined();
            expect(notices).toHaveLength(count);
            expect(notices.at(-1)).toStartWith("None of my model providers answers now.");
            // A restart keeps this.
            episode = make(PROVIDERS.slice(0, 2));
          }
          rmSync(path);
        }
      }
    });

    it("does not repeat it while every provider keeps refusing", async () => {
      const episode = make(PROVIDERS.slice(0, 2));
      for (const minutes of [0, 1, 61, 3 * 24 * 60]) {
        clock = new Date(NOW.getTime() + minutes * MIN);
        for (const index of [0, 1]) episode.turnRefused(index, refused("down"));
      }
      await settle();
      expect(notices).toHaveLength(2);
    });

    it("says it when a probe without an answer leaves no provider for a turn", async () => {
      const episode = make(PROVIDERS.slice(0, 2));
      episode.turnRefused(0, refused("down"));
      // The primary's next try comes while the second provider refuses its turn.
      clock = new Date(NOW.getTime() + 2 * MIN);
      episode.turnRefused(1, refused("limit", { resetsAt: RESETS }));
      await settle();
      expect(notices).toHaveLength(1);
      episode.probeEnded(0);
      await settle();
      expect(notices).toHaveLength(2);
      expect(notices[1]).toStartWith("None of my model providers answers now.");
      expect(notices[1]).toEndWith(`${formatResetAt(new Date(NOW.getTime() + 17 * MIN))}.`);
      expect(stored().everyRefused).toBe(clock.toISOString());
      // Not again within the episode, and not while another provider can take a turn.
      clock = new Date(NOW.getTime() + 20 * MIN);
      episode.probeEnded(0);
      episode.turnAnswered(1);
      clock = new Date(NOW.getTime() + 200 * MIN);
      episode.probeEnded(0);
      await settle();
      expect(notices).toHaveLength(2);
    });

    it("says it again after a restart with another provider in the list", async () => {
      const [a, b] = PROVIDERS as [(typeof PROVIDERS)[0], (typeof PROVIDERS)[0]];
      const episode = make([a, b]);
      for (const index of [0, 1]) episode.turnRefused(index, refused("down"));
      await settle();
      expect(notices).toHaveLength(2);
      make().turnRefused(2, refused("down"));
      await settle();
      expect(notices).toHaveLength(3);
    });

    it("logs a fallback's refusal and answer without a notice", async () => {
      const episode = make();
      episode.turnRefused(0, refused("down"));
      episode.turnRefused(1, refused("down"));
      episode.turnAnswered(1);
      await settle();
      expect(notices).toHaveLength(1);
      // The primary's refusal has the failed turn's own log line.
      expect(logs).toEqual([
        `[bob] provider refused: provider-b/model-b, down until ${new Date(NOW.getTime() + MIN).toISOString()}`,
        `[bob] provider answers again: provider-b/model-b, refused since ${NOW.toISOString()}`,
      ]);
    });

    it("has the file on disk when the sender runs", async () => {
      const episode = make();
      episode.setNoticeSender((text) => {
        notices.push(text);
        expect(existsSync(path)).toBe(true);
      });
      episode.turnRefused(0, refused("payment"));
      await settle();
      expect(notices).toHaveLength(1);
      expect(stored().refusals[0]).toMatchObject({ class: "payment", tries: 1 });
    });

    it("keeps since and sends no second starting notice", async () => {
      const episode = make();
      episode.turnRefused(0, refused("limit", { resetsAt: RESETS }));
      clock = new Date(NOW.getTime() + MIN);
      episode.turnRefused(0, refused("limit", { resetsAt: RESETS }));
      await settle();
      expect(notices).toHaveLength(1);
      expect(stored().refusals[0].since).toBe(NOW.toISOString());
      expect(stored().refusals[0].tries).toBe(2);
    });

    it("ignores other and not-included", async () => {
      const episode = make();
      episode.turnRefused(0, refused("other"));
      episode.turnRefused(0, refused("not-included"));
      await settle();
      expect(notices).toHaveLength(0);
      expect(() => statSync(path)).toThrow();
    });
  });

  describe("the file", () => {
    it("writes version 2 with mode 0600 and the exact keys", async () => {
      const episode = make();
      episode.turnRefused(0, refused("limit", { resetsAt: RESETS }));
      expect(Object.keys(stored()).sort()).toEqual(["refusals", "version"].sort());
      expect(Object.keys(stored().refusals[0]).sort()).toEqual(
        ["class", "model", "nextTry", "provider", "resetsAt", "since", "tries"].sort(),
      );
      expect(statSync(path).mode & 0o777).toBe(0o600);
    });

    it("survives a restart with everyRefused and no second notice", async () => {
      const episode = make();
      for (const index of [0, 1, 2]) episode.turnRefused(index, refused("down"));
      await settle();
      expect(stored().everyRefused).toBe(NOW.toISOString());
      const restarted = make();
      await settle();
      expect(notices).toHaveLength(2);
      expect(restarted.choose()).toBeUndefined();
      expect(restarted.earliestTry()?.toISOString()).toBe(
        new Date(NOW.getTime() + MIN).toISOString(),
      );
      restarted.turnAnswered(0);
      await settle();
      expect(notices).toHaveLength(3);
      expect(stored().refusals).toHaveLength(2);
    });

    it("drops the records of removed providers with one log line", () => {
      writeFileSync(
        path,
        JSON.stringify(
          record([
            refusalRow(),
            // Another model of a listed provider, and a listed model of another provider.
            refusalRow({ provider: "provider-b", model: "model-z" }),
            refusalRow({
              provider: "provider-z",
              model: "model-c",
              nextTry: NOW.toISOString(),
            }),
          ]),
        ),
      );
      const episode = make();
      expect(logs.filter((m) => m.includes("no longer listed"))).toHaveLength(1);
      expect(logs.join(" ")).toContain("2 provider(s)");
      expect(stored().refusals).toHaveLength(1);
      expect(episode.choose()).toEqual({ index: 1, probe: false });
      // The kept record's, not the earlier one of the dropped provider.
      expect(episode.earliestTry()).toEqual(new Date(NOW.getTime() + 24 * 60 * MIN));
    });

    it("continues the recorded refusals, with their reset times and without a log line", async () => {
      const rows = PROVIDERS.map(({ provider, model }) =>
        refusalRow({ provider, model, resetsAt: RESETS.toISOString() }),
      );
      writeFileSync(path, JSON.stringify(record(rows)));
      const episode = make();
      expect(episode.earliestRefusal()?.resetsAt).toEqual(RESETS);
      expect(logs).toEqual([]);
      // The file does not say that the owner knows that none answers.
      episode.turnRefused(0, refused("down"));
      await settle();
      expect(notices).toHaveLength(1);
      expect(notices[0]).toStartWith("None of my model providers answers now.");
      expect(stored().everyRefused).toBe(NOW.toISOString());
    });

    it("takes no next try from the file that is more than a day ahead", () => {
      writeFileSync(
        path,
        JSON.stringify(record([refusalRow({ nextTry: "2099-01-01T00:00:00.000Z" })])),
      );
      expect(make().earliestTry()).toEqual(new Date(NOW.getTime() + 24 * 60 * MIN));
    });

    it("removes an unreadable file with one log line and starts without a refusal", async () => {
      for (const text of [
        "not JSON, private text",
        '{"version":1}',
        '{"version":2,"refusals":["private text"]}',
      ]) {
        logs = [];
        writeFileSync(path, text);
        const episode = make();
        expect(logs).toEqual(["[bob] the provider refusal file is unreadable; removing it"]);
        expect(existsSync(path)).toBe(false);
        expect(episode.choose()).toEqual({ index: 0, probe: false });
        episode.turnAnswered(0);
        await settle();
        expect(notices).toEqual([]);
      }
    });

    // In a child process with a limit: a read of the pipe would wait for ever.
    it("starts without a refusal when the file is a named pipe", () => {
      expect(spawnSync("mkfifo", [path], { timeout: 10_000 }).status).toBe(0);
      const probe = join(dir, "episode-probe.ts");
      const module = fileURLToPath(new URL("../../src/shell/provider-episode.ts", import.meta.url));
      writeFileSync(
        probe,
        `const [module, path, providers, now] = process.argv.slice(2);
const { createProviderEpisode } = await import(module);
const logs = [];
const episode = createProviderEpisode({
  path,
  providers: JSON.parse(providers),
  log: (m) => logs.push(m),
  now: () => new Date(now),
});
console.log(JSON.stringify({ logs, choose: episode.choose() }));
`,
      );
      const given = [module, path, JSON.stringify(PROVIDERS), NOW.toISOString()];
      const run = spawnSync(process.execPath, [probe, ...given], {
        encoding: "utf8",
        timeout: 10_000,
        killSignal: "SIGKILL",
      });
      expect([run.status, run.signal, run.stderr]).toEqual([0, null, ""]);
      expect(JSON.parse(run.stdout)).toEqual({
        logs: ["[bob] the provider refusal file is unreadable; removing it"],
        choose: { index: 0, probe: false },
      });
      expect(existsSync(path)).toBe(false);
    }, 20_000);

    it("tries to remove a file that cannot be read, and starts without a refusal", () => {
      mkdirSync(path);
      expect(make().choose()).toEqual({ index: 0, probe: false });
      expect(logs[0]).toBe("[bob] the provider refusal file is unreadable; removing it");
      expect(logs[1]).toStartWith("[bob] could not remove the provider refusal file:");
    });

    it("still sends the notice when the write fails", async () => {
      path = join(dir, "missing", "provider-refusal.json");
      make().turnRefused(0, refused("payment"));
      await settle();
      expect(logs.some((m) => m.includes("could not write the provider refusal file"))).toBe(true);
      expect(notices).toHaveLength(1);
    });

    it("logs one line when the delete fails", async () => {
      const episode = make();
      episode.turnRefused(0, refused("down"));
      rmSync(path);
      mkdirSync(path);
      episode.turnAnswered(0);
      await settle();
      expect(logs.some((m) => m.includes("could not remove the provider refusal file"))).toBe(true);
      expect(notices.some((m) => m.includes("answers again"))).toBe(true);
    });

    it("logs one line when the notice fails and carries on", async () => {
      const episode = make();
      episode.setNoticeSender(() => {
        throw new Error("rest failed");
      });
      episode.turnRefused(0, refused("down"));
      episode.turnAnswered(0);
      await settle();
      expect(logs.filter((m) => m.includes("could not send the provider notice"))).toHaveLength(2);
      expect(existsSync(path)).toBe(false);
    });

    it("sends nothing without a sender, and still writes the file", async () => {
      const episode = make(PROVIDERS, { sender: false });
      episode.turnRefused(0, refused("limit", { resetsAt: RESETS }));
      await settle();
      expect(notices).toHaveLength(0);
      expect(existsSync(path)).toBe(true);
    });
  });
});
