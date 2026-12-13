- **Discord mentions render only outside code, and fetched history keeps its
  whitespace.** `cleanContent` leaves mention syntax literal inside inline,
  double-backtick and fenced code spans, and `discord_fetch` renders fetched
  messages without trimming leading or trailing whitespace (#539).
