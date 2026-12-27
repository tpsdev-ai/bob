- **Each run of a scheduled job has a conversation of its own (#234).** Until now a `cron:`
  job ran in the conversation that server channels and ordinary direct messages shared. Now
  each run gets a new session for each provider that it asks. A job keeps the agent's
  instructions, its configured tools, the start-up context, the model limits and the order
  of the providers.

  After a job's `discord_reply` succeeds, bob keeps the text as sent, the job's name, the
  channel and the time. Before a turn's first prompt to a session of that channel's
  conversation, bob offers it the posts to this channel that it was not offered yet, as
  quoted notes: each time the latest ten at most, and a count of the older ones. A note that
  cannot be added is skipped, and a restart drops what is waiting.

  **Upgrade note:** a job's prompt that counts on an earlier run has to find what it needs in
  memory or with a tool. Each provider that a run asks leaves a session file under
  `.pi-agent/sessions`, and bob does not delete these files. When a session for a run cannot
  be built, the run fails.

  This separates conversations, not what the agent can read: where its tools allow it, a job
  can still read a channel with `discord_fetch`, and a channel turn can still find a memory
  that was saved in a direct message.
