- **Fetched Discord messages can name ordinary channel mentions.** Names come
  from the channel cache or REST, with at most 10 REST lookups per fetch call.
  Unresolved mentions retain `#unknown-channel` (#539).
