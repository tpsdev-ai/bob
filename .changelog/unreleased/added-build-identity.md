- **Builds stamp version, commit and dirty state into `dist/build-info.json`, shown by `bob --version` and each session.**
  `bun run build` writes the stamp after `tsc`; the runtime reads it beside the
  installed package, and every session's appended prompt ends with the same
  build-identity line.
