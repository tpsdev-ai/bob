// bob#579 slice 2 — the episode file, the reader and the notice texts, without
// a session. The clock is passed; nothing here depends on the real date.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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
import { createProviderEpisode, readProviderEpisode } from "../../src/shell/provider-episode.js";
import { formatResetAt, ProviderRefusedError } from "../../src/shell/provider-refusal.js";

const NOW = new Date("2026-12-22T12:00:00.000Z");
const RESETS = new Date("2026-12-23T12:00:00.000Z");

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

function validRecord(): Record<string, unknown> {
  return {
    version: 1,
    provider: "provider-a",
    model: "model-a",
    class: "limit",
    since: NOW.toISOString(),
    resetsAt: RESETS.toISOString(),
  };
}

describe("readProviderEpisode (#579 slice 2)", () => {
  it("accepts exactly the written shape, without resetsAt too", () => {
    expect(readProviderEpisode(JSON.stringify(validRecord()))).toEqual({
      valid: true,
      episode: validRecord(),
    });
    const { resetsAt: _resetsAt, ...without } = validRecord();
    expect(readProviderEpisode(JSON.stringify(without)).valid).toBe(true);
  });

  const refusedRows: Array<[string, (record: Record<string, unknown>) => void]> = [
    ["an extra key", (record) => (record.extra = "x")],
    ["version 2", (record) => (record.version = 2)],
    ["the class other", (record) => (record.class = "other")],
    ["the class not-included", (record) => (record.class = "not-included")],
    ["a missing since", (record) => delete record.since],
    ["a since that is not a time", (record) => (record.since = "yesterday")],
    ["a resetsAt that is not a time", (record) => (record.resetsAt = "soon")],
    // Date.parse takes both of these.
    ["a since with text after it", (record) => (record.since = "2026-12-22 (\u001b[31mtext)")],
    ["a resetsAt in another form", (record) => (record.resetsAt = "Dec 22 2026")],
    ["a control character in model", (record) => (record.model = "model\u0001a")],
    ["a 201-character model", (record) => (record.model = "m".repeat(201))],
    ["an empty provider", (record) => (record.provider = "")],
    ["a provider with a space", (record) => (record.provider = "provider a")],
  ];
  for (const [label, mutate] of refusedRows) {
    it(`calls ${label} unreadable`, () => {
      const record = validRecord();
      mutate(record);
      expect(readProviderEpisode(JSON.stringify(record)).valid).toBe(false);
    });
  }

  it("calls a non-object and broken JSON unreadable", () => {
    expect(readProviderEpisode("[]").valid).toBe(false);
    expect(readProviderEpisode("{").valid).toBe(false);
  });
});

describe("createProviderEpisode (#579 slice 2)", () => {
  let dir: string;
  let path: string;
  let logs: string[];
  let notices: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bob-episode-579-"));
    path = join(dir, "provider-refusal.json");
    logs = [];
    notices = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function make(now: () => Date = () => NOW) {
    const episode = createProviderEpisode({
      path,
      provider: "provider-a",
      model: "model-a",
      log: (m) => logs.push(m),
      now,
    });
    episode.setNoticeSender((text) => {
      notices.push(text);
    });
    return episode;
  }

  it("writes the file before the START notice, with mode 0600", async () => {
    const episode = make();
    episode.setNoticeSender((text) => {
      notices.push(text);
      expect(existsSync(path)).toBe(true);
    });
    episode.turnRefused(refused("limit", { resetsAt: RESETS }));
    await settle();
    expect(logs).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("usage limit is reached");
    expect(notices[0]).toContain(formatResetAt(RESETS));
    const text = readFileSync(path, "utf8");
    expect(readProviderEpisode(text)).toEqual({
      valid: true,
      episode: {
        version: 1,
        provider: "provider-a",
        model: "model-a",
        class: "limit",
        since: NOW.toISOString(),
        resetsAt: RESETS.toISOString(),
      },
    });
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(
      ["class", "model", "provider", "resetsAt", "since", "version"].sort(),
    );
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("keeps since and sends no second notice for the same class and reset", async () => {
    let clock = NOW;
    const episode = make(() => clock);
    episode.turnRefused(refused("limit", { resetsAt: RESETS }));
    await settle();
    clock = new Date(NOW.getTime() + 60_000);
    episode.turnRefused(refused("limit", { resetsAt: RESETS }));
    await settle();
    expect(notices).toHaveLength(1);
    expect(JSON.parse(readFileSync(path, "utf8")).since).toBe(NOW.toISOString());
  });

  it("rewrites a changed class or reset time and keeps since", async () => {
    const episode = make();
    episode.turnRefused(refused("limit"));
    episode.turnRefused(refused("payment"));
    await settle();
    const rewritten = JSON.parse(readFileSync(path, "utf8"));
    expect(rewritten.class).toBe("payment");
    expect(rewritten.since).toBe(NOW.toISOString());
    expect("resetsAt" in rewritten).toBe(false);
    episode.turnRefused(refused("payment", { resetsAt: RESETS }));
    expect(JSON.parse(readFileSync(path, "utf8")).resetsAt).toBe(RESETS.toISOString());
    // The reset time belonged to that refusal; an outage after it has none.
    episode.turnRefused(refused("down"));
    const outage = JSON.parse(readFileSync(path, "utf8"));
    expect([outage.class, outage.since]).toEqual(["down", NOW.toISOString()]);
    expect("resetsAt" in outage).toBe(false);
    expect(notices).toHaveLength(1);
  });

  it("deletes the file, logs one line and sends the END notice on an answer", async () => {
    const episode = make();
    episode.turnRefused(refused("down"));
    episode.turnAnswered();
    await settle();
    expect(notices).toHaveLength(2);
    expect(notices[1]).toContain(formatResetAt(NOW));
    expect(notices[1]).toContain("Scheduled jobs that failed are not repeated.");
    expect(logs).toContain(
      `[bob] provider answers again: provider-a/model-a, refused since ${NOW.toISOString()}`,
    );
    expect(() => statSync(path)).toThrow();
  });

  it("ignores other and not-included", async () => {
    const episode = make();
    episode.turnRefused(refused("other"));
    episode.turnRefused(refused("not-included"));
    await settle();
    expect(notices).toHaveLength(0);
    expect(() => statSync(path)).toThrow();
  });

  it("continues a valid file at start without a second START", async () => {
    make().turnRefused(refused("limit", { resetsAt: RESETS }));
    await settle();
    const restarted = make();
    await settle();
    expect(notices).toHaveLength(1);
    restarted.turnAnswered();
    await settle();
    expect(notices).toHaveLength(2);
  });

  it("removes a file for another provider or model with one log line", () => {
    for (const [provider, model] of [
      ["provider-b", "model-a"],
      ["provider-a", "model-b"],
    ] as const) {
      logs = [];
      make().turnRefused(refused("limit"));
      createProviderEpisode({ path, provider, model, log: (m) => logs.push(m), now: () => NOW });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("names another provider/model");
      expect(existsSync(path)).toBe(false);
    }
  });

  it("removes an unreadable file with one log line and starts without an episode", async () => {
    for (const text of ["not JSON, private text", '{"version":1,"since":"private text"}']) {
      logs = [];
      writeFileSync(path, text);
      make().turnAnswered();
      await settle();
      expect(logs).toEqual(["[bob] the provider refusal file is unreadable; removing it"]);
      expect(existsSync(path)).toBe(false);
      expect(notices).toEqual([]);
    }
  });

  it("still sends the START notice when the write fails", async () => {
    path = join(dir, "missing", "provider-refusal.json");
    make().turnRefused(refused("payment"));
    await settle();
    expect(logs.some((m) => m.includes("could not write the provider refusal file"))).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("refuses my requests for payment");
  });

  it("still sends the END notice when the delete fails", async () => {
    const episode = make();
    episode.turnRefused(refused("down"));
    rmSync(path);
    mkdirSync(path);
    episode.turnAnswered();
    await settle();
    expect(logs.some((m) => m.includes("could not remove the provider refusal file"))).toBe(true);
    expect(notices).toHaveLength(2);
    expect(notices[1]).toContain("answers again");
  });

  it("logs one line when the notice fails and carries on", async () => {
    const episode = createProviderEpisode({
      path,
      provider: "provider-a",
      model: "model-a",
      log: (m) => logs.push(m),
      now: () => NOW,
    });
    episode.setNoticeSender(() => {
      throw new Error("rest failed");
    });
    episode.turnRefused(refused("limit"));
    episode.turnAnswered();
    await settle();
    expect(logs.filter((m) => m.includes("could not send the provider notice"))).toHaveLength(2);
    expect(() => statSync(path)).toThrow();
  });

  it("does nothing at all without a sender", async () => {
    const episode = createProviderEpisode({
      path,
      provider: "provider-a",
      model: "model-a",
      log: (m) => logs.push(m),
      now: () => NOW,
    });
    episode.turnRefused(refused("limit", { resetsAt: RESETS }));
    await settle();
    expect(notices).toHaveLength(0);
    expect(existsSyncNow(path)).toBe(true);
    episode.turnAnswered();
    expect(logs.some((m) => m.startsWith("[bob] provider answers again: provider-a/model-a"))).toBe(
      true,
    );
  });
});

function existsSyncNow(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}
