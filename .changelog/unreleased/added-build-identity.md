- **Builds stamp version, commit and dirty state into `dist/build-info.json`.**
  `bob --version` prints the build-identity line. The appended prompt for
  `bob run` and runtime sessions carries the line once; web sessions omit it.
  Setup sessions (`onboard`, `align`) use their own meta-prompts without the line.
