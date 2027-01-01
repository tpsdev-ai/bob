- **The records of the `reachy` capability reach Flair (#497).** bob sent their `metadata` as an object, and Flair
  refuses it when it is neither a string nor null. So every audit record was refused, and with it each spoken line,
  each body action and each memory from a transcript. bob now sends an object as its JSON.
