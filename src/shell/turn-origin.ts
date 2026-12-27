// Turn origins are runtime metadata, projected at admission before any await.
// Prompt, model and tool text cannot supply an origin.

import { ORIGIN_FIELD_LIMITS } from "./origin-limits.js";

export type TurnOrigin =
  | { kind: "run" }
  | { kind: "mail"; from: string }
  | { kind: "cron"; job: string }
  // bob#600: `guildId` is the server the message itself names. A direct message
  // has none, so an origin without one never counts as a server channel.
  // bob#609: `owner` is there when bob knows that the agent's owner wrote the message, and
  // only as true.
  // The Discord client compares the ids; no user id goes into the origin.
  | { kind: "discord"; channelId: string; guildId?: string; owner?: true }
  // bob#356: speech heard in the room (both reachy profiles use this one kind).
  // V2's producer will compute every field at admission: `speakerVerified` from
  // bob's own enrolment, the utterance and correlation ids issued by bob. V1
  // has no producer: admission validates and copies the fields, then refuses
  // the turn (turn-admission.ts). The label never carries the utterance's words.
  | { kind: "voice"; speakerVerified: boolean; utteranceId: string; correlationId: string }
  // bob#478: a turn from the configured human's one-to-one Discord DM. Only
  // admitPrivateDm admits one (turn-admission.ts). The label is the kind only.
  | { kind: "discord-dm"; channelId: string; principalId: string }
  // bob#613: a question in `bob talk` (talk.ts), a program without a resident session.
  // approvedOrigin refuses the kind, so no turn of a resident agent has it.
  | { kind: "talk" };

const DEFAULT_MAX_LABEL_CHARS = 120;

// Render a short human-facing label for an origin, capped at maxChars. Used as
// the runtime-authored `currentTask` on a presence beat and as the `origin`-derived
// field in a turn summary. Only the label is ever shown — never a prompt or model
// output (see the secrets-property test in the presence suite).
export function originLabel(
  origin: TurnOrigin,
  maxChars: number = DEFAULT_MAX_LABEL_CHARS,
): string {
  let label: string;
  switch (origin.kind) {
    case "mail":
      label = `mail from ${origin.from}`;
      break;
    case "cron":
      label = `cron ${origin.job}`;
      break;
    case "discord":
      label = `discord ${origin.channelId}`;
      break;
    case "voice":
      // Content-free: the verification state only, never the utterance.
      label = origin.speakerVerified ? "voice (verified speaker)" : "voice (unverified speaker)";
      break;
    case "discord-dm":
    case "talk":
      // The kind only: neither the channel nor the person.
      label = origin.kind;
      break;
    default:
      label = "run";
      break;
  }
  if (label.length <= maxChars) return label;
  // Truncate to maxChars, leaving room for a single ellipsis so the reader
  // knows the label was cut.
  const budget = Math.max(0, maxChars - 1);
  return `${label.slice(0, budget)}\u2026`;
}

// Validate before admission, so a malformed source cannot quietly become a
// run turn. The error names the field and bound, never the caller's value.
export function originValidationError(o: TurnOrigin): string | undefined {
  const check = (
    value: string,
    field: string,
    max: number,
    pattern: RegExp,
  ): string | undefined => {
    if (typeof value !== "string") return `${field} must be a string`;
    if (!Number.isInteger(max) || max <= 0) return `${field} has no length bound`;
    if (value.length === 0) return `${field} must not be empty`;
    if (value.length > max) return `${field} exceeds ${max} characters`;
    if (!pattern.test(value)) return `${field} contains invalid characters`;
    return undefined;
  };
  switch (o.kind) {
    case "run":
      return undefined;
    case "mail":
      return check(o.from, "mail.from", ORIGIN_FIELD_LIMITS.mailFrom, /^[a-z0-9-]+$/);
    case "cron":
      // bob init documents names with underscores (morning_briefing).
      return check(o.job, "cron.job", ORIGIN_FIELD_LIMITS.cronJob, /^[a-z0-9_-]+$/);
    case "discord":
      return (
        check(o.channelId, "discord.channelId", ORIGIN_FIELD_LIMITS.discordChannelId, /^[0-9]+$/) ??
        (o.guildId === undefined
          ? undefined
          : check(o.guildId, "discord.guildId", ORIGIN_FIELD_LIMITS.discordGuildId, /^[0-9]+$/)) ??
        (o.owner === undefined || o.owner === true
          ? undefined
          : "discord.owner must be true or left out")
      );
    case "voice":
      if (typeof o.speakerVerified !== "boolean") return "voice.speakerVerified must be a boolean";
      return (
        check(
          o.utteranceId,
          "voice.utteranceId",
          ORIGIN_FIELD_LIMITS.voiceUtteranceId,
          /^[A-Za-z0-9_-]+$/,
        ) ??
        check(
          o.correlationId,
          "voice.correlationId",
          ORIGIN_FIELD_LIMITS.voiceCorrelationId,
          /^[A-Za-z0-9_-]+$/,
        )
      );
    case "discord-dm":
      return (
        check(
          o.channelId,
          "discord-dm.channelId",
          ORIGIN_FIELD_LIMITS.discordChannelId,
          /^[0-9]+$/,
        ) ??
        check(o.principalId, "discord-dm.principalId", ORIGIN_FIELD_LIMITS.principalId, /^[0-9]+$/)
      );
    default:
      return "kind is unknown";
  }
}

export function isValidOrigin(o: TurnOrigin): boolean {
  return originValidationError(o) === undefined;
}

// Project a caller-supplied origin down to ONLY the approved fields for its kind
// (round-4 item 3). The caller's object may carry extra fields (e.g.
// {kind:"cron", job:"valid", extra:"PROMPT_SECRET"}); this discards them and
// returns a freshly-constructed TurnOrigin (never the caller's object by
// reference), so an extra field can never reach the presence label or the turn
// summary.
export function approvedOrigin(o: TurnOrigin): TurnOrigin {
  let approved: TurnOrigin;
  switch (o.kind) {
    case "mail":
      approved = { kind: "mail", from: o.from };
      break;
    case "cron":
      approved = { kind: "cron", job: o.job };
      break;
    case "discord": {
      const { channelId, guildId, owner } = o;
      approved = {
        kind: "discord",
        channelId,
        ...(guildId !== undefined ? { guildId } : {}),
        ...(owner !== undefined ? { owner } : {}), // anything but true is refused below
      };
      break;
    }
    case "voice":
      approved = {
        kind: "voice",
        speakerVerified: o.speakerVerified,
        utteranceId: o.utteranceId,
        correlationId: o.correlationId,
      };
      break;
    case "discord-dm":
      approved = { kind: "discord-dm", channelId: o.channelId, principalId: o.principalId };
      break;
    case "run":
      approved = { kind: "run" };
      break;
    case "talk":
      throw new Error("bob: turn refused: only bob talk serves a talk turn, in its own process");
    default:
      throw new Error("bob: invalid turn origin: kind is unknown");
  }
  const reason = originValidationError(approved);
  if (reason) throw new Error(`bob: invalid turn origin: ${reason}`);
  return approved;
}
