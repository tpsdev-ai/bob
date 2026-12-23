- **Fetched Discord history looks up the channels it mentions at the same time.** Up to ten
  lookups ran one after the other before; a lookup that fails still leaves `#unknown-channel`
  and the others keep their names (#539).
