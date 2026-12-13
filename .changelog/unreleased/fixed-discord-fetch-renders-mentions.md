- **discord_fetch renders fetched message mentions by name.** Outside code, fetched
  history shows resolved users by name instead of raw `<@id>`, including the bot's own
  mention as its name, and unresolved users, roles and channels render as
  `@unknown-user`, `@unknown-role` and `#unknown-channel` (#539).
