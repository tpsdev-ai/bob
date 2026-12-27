// bob#478 stage 1: the `discord-dm` turn origin.
//
// Five cases carry it: approvedOrigin, originValidationError, originLabel, the
// discord capability's requireTurnChannel (its own refusing case) and
// ORIGIN_FIELD_LIMITS.principalId. Each test below pins one of them, so a
// missing case fails closed by name and the origin is never labelled `run`.
// Admission validates a discord-dm origin and then refuses the turn: routing it
// to a fresh planner is a later stage.

import { describe, expect, it } from "bun:test";
import { type PiLike, wireDiscordCapability } from "../../src/capabilities/discord/capability.js";
import type { DiscordClient } from "../../src/shell/discord-types.js";
import { ORIGIN_FIELD_LIMITS } from "../../src/shell/origin-limits.js";
import {
  approvedOrigin,
  originLabel,
  originValidationError,
  type TurnOrigin,
} from "../../src/shell/turn-origin.js";
import { createBoundAdmission as createTurnAdmission } from "./bound-admission.js";

const CHANNEL = "222222222222222222";
const PRINCIPAL = "111111111111111111";
const dm = (over: Record<string, unknown> = {}) =>
  ({ kind: "discord-dm", channelId: CHANNEL, principalId: PRINCIPAL, ...over }) as TurnOrigin;

describe("bob#478 — the discord-dm origin's five cases", () => {
  it("approvedOrigin: projects exactly kind, channelId and principalId", () => {
    const approved = approvedOrigin(dm({ extra: "PROMPT_SECRET", speakerVerified: true }));
    expect(approved).toEqual({ kind: "discord-dm", channelId: CHANNEL, principalId: PRINCIPAL });
    expect(Object.keys(approved).sort()).toEqual(["channelId", "kind", "principalId"]);
  });

  it("originValidationError: both ids are required digit strings", () => {
    expect(originValidationError(dm())).toBeUndefined();
    expect(originValidationError(dm({ channelId: "" }))).toBe(
      "discord-dm.channelId must not be empty",
    );
    expect(originValidationError(dm({ channelId: "12ab" }))).toBe(
      "discord-dm.channelId contains invalid characters",
    );
    expect(originValidationError(dm({ principalId: "" }))).toBe(
      "discord-dm.principalId must not be empty",
    );
    expect(originValidationError(dm({ principalId: "<@1>" }))).toBe(
      "discord-dm.principalId contains invalid characters",
    );
    expect(originValidationError(dm({ principalId: undefined }))).toBe(
      "discord-dm.principalId must be a string",
    );
    expect(() => approvedOrigin(dm({ principalId: "x" }))).toThrow(
      /invalid turn origin: discord-dm.principalId/,
    );
  });

  it("ORIGIN_FIELD_LIMITS.principalId: 20 digits, and one more refuses", () => {
    expect(ORIGIN_FIELD_LIMITS.principalId).toBe(20);
    expect(originValidationError(dm({ principalId: "1".repeat(20) }))).toBeUndefined();
    expect(originValidationError(dm({ principalId: "1".repeat(21) }))).toBe(
      "discord-dm.principalId exceeds 20 characters",
    );
  });

  it("originLabel: the kind only, never run, never an id", () => {
    const label = originLabel(dm());
    expect(label).toBe("discord-dm");
    expect(label).not.toBe("run");
    expect(label).not.toContain(CHANNEL);
    expect(label).not.toContain(PRINCIPAL);
  });

  it("requireTurnChannel: a discord-dm turn is refused by its own case, for every outbound tool", async () => {
    const tools = new Map<
      string,
      { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }
    >();
    const pi = {
      registerTool: (tool: { name: string; execute: never }) => tools.set(tool.name, tool),
      on: () => {},
    } as unknown as PiLike;
    const calls: string[] = [];
    const client = {
      on: () => {},
      connect: async () => {},
      disconnect: async () => {},
      reply: async () => calls.push("reply"),
      react: async () => calls.push("react"),
      fetchRecent: async () => {
        calls.push("fetch");
        return [];
      },
      fetchMessage: async () => null,
      sendTyping: async () => {},
    } as unknown as DiscordClient;
    wireDiscordCapability({
      pi,
      readOrigin: () => dm(),
      client,
      config: { tokenFile: "/secrets/bot.token", channelIds: [CHANNEL], dispatchAll: false },
      log: () => {},
    });
    const refusal = new RegExp(
      `refusing to use channel ${CHANNEL} from a discord-dm turn: the protected DM is not served by these tools`,
    );
    for (const [name, params] of [
      ["discord_reply", { channelId: CHANNEL, text: "x" }],
      ["discord_react", { channelId: CHANNEL, messageId: "m1", emoji: "👍" }],
      ["discord_fetch", { channelId: CHANNEL }],
    ] as const) {
      const tool = tools.get(name);
      expect(tool, name).toBeDefined();
      await expect(tool?.execute(`call-${name}`, params)).rejects.toThrow(refusal);
    }
    expect(calls).toEqual([]);
  });
});

describe("bob#478 — admitTurn refuses a discord-dm origin", () => {
  it("validates first, then refuses; nothing is prompted", async () => {
    const admission = createTurnAdmission({ log: () => {} });
    let prompts = 0;
    admission.bind({
      prompt: async () => {
        prompts += 1;
      },
      subscribe: () => () => {},
      dispose() {},
      waitForIdle: async () => {},
    } as never);
    await expect(admission.admitTurn(dm(), "read my mail")).rejects.toThrow(
      "bob: private DM admission unavailable. Use the verified Discord connection.",
    );
    await expect(admission.admitTurn(dm({ principalId: "nope" }), "x")).rejects.toThrow(
      /invalid turn origin: discord-dm.principalId contains invalid characters/,
    );
    expect(prompts).toBe(0);
    admission.close();
  });
});
