// bob#613 slice 4: one table of rooms.
//
// Each row of the table is written out HERE, as the four places answered before the table
// existed, so a change to `ROOMS` has to argue with this file and not with itself.
import { describe, expect, it } from "bun:test";
import { shareRefusal } from "../../src/capabilities/flair/capability.js";
import { isPrivate } from "../../src/shell/google-broker/core.js";
import { type MemoryPath, memorySource } from "../../src/shell/memory-source.js";
import { roomOf } from "../../src/shell/rooms.js";
import { admitToolCall } from "../../src/shell/tool-admission.js";
import type { TurnOrigin } from "../../src/shell/turn-origin.js";

const CANNOT_TELL = "bob cannot tell where this turn came from";

const PATHS = {
  channel: { kind: "discord", channelId: "100", guildId: "900" },
  dm: { kind: "discord", channelId: "100" },
  mail: { kind: "mail", from: "sender-a" },
  job: { kind: "cron", job: "morning" },
  run: { kind: "run" },
  launch: { kind: "launch" },
  voice: { kind: "voice", speakerVerified: false, utteranceId: "utt_1", correlationId: "corr_1" },
  talk: { kind: "talk" },
} as const;

interface Row {
  readonly room: keyof typeof PATHS | "unknown";
  readonly path: MemoryPath | undefined;
  readonly via: "channel" | "dm" | "mail" | "job" | "run" | "voice" | undefined;
  readonly label: "office" | "private";
  readonly share: string | undefined;
  readonly privateAnswers: boolean;
}

const ROWS: readonly Row[] = [
  {
    room: "channel",
    path: PATHS.channel,
    via: "channel",
    label: "office",
    share: undefined,
    privateAnswers: false,
  },
  {
    room: "dm",
    path: PATHS.dm,
    via: "dm",
    label: "office",
    share: "this turn came from a Discord message outside a server (a direct message)",
    privateAnswers: false,
  },
  {
    room: "mail",
    path: PATHS.mail,
    via: "mail",
    label: "office",
    share: "this turn came from a mail",
    privateAnswers: false,
  },
  {
    room: "job",
    path: PATHS.job,
    via: "job",
    label: "office",
    share: undefined,
    privateAnswers: false,
  },
  {
    room: "run",
    path: PATHS.run,
    via: "run",
    label: "office",
    share: undefined,
    privateAnswers: false,
  },
  {
    room: "launch",
    path: PATHS.launch,
    via: "run",
    label: "office",
    share: CANNOT_TELL,
    privateAnswers: false,
  },
  {
    room: "voice",
    path: PATHS.voice,
    via: "voice",
    label: "private",
    share: "this turn came from the microphone",
    privateAnswers: false,
  },
  {
    room: "talk",
    path: PATHS.talk,
    via: undefined,
    label: "private",
    share: CANNOT_TELL,
    privateAnswers: true,
  },
  {
    room: "unknown",
    path: undefined,
    via: undefined,
    label: "private",
    share: CANNOT_TELL,
    privateAnswers: false,
  },
];

describe("one table of rooms (#613)", () => {
  it("names the room of each path, and unknown for none", () => {
    expect(ROWS.map((row) => [row.room, roomOf(row.path)])).toEqual(
      ROWS.map((row) => [row.room, row.room]),
    );
  });
});

describe("the four places read the table (#613)", () => {
  it("memorySource writes the note of the room, label and via alike", () => {
    for (const row of ROWS) {
      const { via, label } = memorySource(row.path);
      expect([row.room, via, label]).toEqual([row.room, row.via, row.label]);
    }
  });

  it("the author of a memory depends on the message, not on the room", () => {
    expect(memorySource(PATHS.channel).author).toBe("unknown");
    expect(
      memorySource({ kind: "discord", channelId: "100", guildId: "900", owner: true }).author,
    ).toBe("owner");
    expect(memorySource({ kind: "discord", channelId: "100", owner: true }).author).toBe("owner");
    expect(memorySource(PATHS.job).author).toBe("self");
    expect(memorySource(PATHS.run).author).toBe("self");
    expect(memorySource(PATHS.launch).author).toBe("self");
    expect(memorySource(PATHS.mail).author).toBe("unknown");
    expect(memorySource(PATHS.voice).author).toBe("unknown");
  });

  it("flair_write refuses share: true in the rooms it refused before, in the same words", () => {
    for (const row of ROWS) {
      expect([row.room, shareRefusal(row.path)]).toEqual([row.room, row.share]);
    }
  });

  it("the broker answers privately only in talk, as before", () => {
    for (const row of ROWS) {
      expect([row.room, isPrivate(row.path as TurnOrigin | undefined)]).toEqual([
        row.room,
        row.privateAnswers,
      ]);
    }
  });

  it("the tool admission gate lets every room reach every tool but voice", () => {
    for (const row of ROWS) {
      const origin = row.path as TurnOrigin | undefined;
      expect([row.room, admitToolCall("read", origin).allow]).toEqual([
        row.room,
        row.room !== "voice",
      ]);
      expect([row.room, admitToolCall("reachy_say", origin).allow]).toEqual([row.room, true]);
      expect([row.room, admitToolCall("mail_send", origin).allow]).toEqual([
        row.room,
        row.room !== "voice",
      ]);
    }
  });
});

describe("a kind this build does not know (#613)", () => {
  const MADE_UP = { kind: "carrier-pigeon", from: "sender-a" } as unknown as MemoryPath;

  it("gets the room unknown, at every one of the four places", () => {
    expect(roomOf(MADE_UP)).toBe("unknown");
    expect(memorySource(MADE_UP)).toEqual({ v: 1, author: "unknown", label: "private" });
    expect(shareRefusal(MADE_UP)).toBe(CANNOT_TELL);
    expect(isPrivate(MADE_UP as TurnOrigin)).toBe(false);
    expect(admitToolCall("read", MADE_UP as TurnOrigin)).toEqual({ allow: true });
  });

  it("and no path at all is unknown too", () => {
    expect(roomOf(undefined)).toBe("unknown");
    expect(admitToolCall("read", undefined)).toEqual({ allow: true });
  });
});
