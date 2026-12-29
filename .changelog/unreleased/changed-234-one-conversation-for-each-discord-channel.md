- **Each Discord channel, thread and direct message that bob answers has a conversation of its own (#234).**
  Until now they shared one. Now what somebody tells the agent in one of them is not in the
  prompt of a turn from another one, on the primary or on a fallback provider.

  A running agent keeps at most sixteen conversations. When a turn needs one more, an idle
  one without a session goes first, then the one idle longest that no waiting turn is for;
  if there is none, the one idle longest. A conversation that went starts without its chat
  history when somebody writes there again; the posts of scheduled jobs that bob still keeps
  for its channel are offered to it again. A server channel's session on the primary
  provider has a file under `.pi-agent/sessions` once a message is recorded in it; for a
  direct message bob writes none. A channel turn whose session on the primary cannot be
  built while the agent is not stopping is answered with "I can't answer right now.
  Something went wrong on my side."

  bob's note about what remains, sent after a compaction, starts no further request when it
  is queued after the prompt of a channel turn has ended. While that prompt runs, pi can
  still use the note. With `presence`, the agent is reported idle once none of the primary's
  sessions for channels, direct messages and jobs is at work; before, a turn that
  ended while a stopped job was still running reported it idle too early. pi's prompt-cache
  refresh repeats no request after the end of a turn.

  **Upgrade note:** as before, a conversation starts without its chat history after a
  restart, and bob does not delete the older session files. This separates conversations, not
  what the agent can look up: where its tools allow it, a channel turn can still find a memory
  that was saved in a direct message.
