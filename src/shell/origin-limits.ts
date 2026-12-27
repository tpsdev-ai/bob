// Maximum characters in each runtime-authored non-run origin field. Shared by
// the admission validator and the source that supplies each field. There is no
// prompt tag or nonce: origin metadata does not enter the prompt, except the
// cron fire-time line (cron.ts), which names the job.
export const ORIGIN_FIELD_LIMITS = {
  mailFrom: 64,
  cronJob: 64,
  discordChannelId: 20,
  discordGuildId: 20,
  // bob issues both voice identifiers at admission (bob#356 V2a).
  voiceUtteranceId: 64,
  voiceCorrelationId: 64,
  // bob#478: a Discord user id (a snowflake, digits only), the same bound as a channel id.
  principalId: 20,
} as const;
