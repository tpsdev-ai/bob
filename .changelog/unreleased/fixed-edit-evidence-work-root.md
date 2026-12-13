- **Declared work root for the completion gate (#425).** `bob.yaml` takes an
  optional top-level `work_root`, one absolute existing directory (`~/` is
  expanded); other values are refused at load. Bob checks the immediate child
  directories of `work_root` (excluding symlinks), not a repository at `work_root`
  itself, so point `work_root` at the directory that holds the task repositories.
  Existing work trees need changed
  tracked content whose tree is absent from the retained launch-history window,
  the same repository and a launch HEAD ancestor. New or initially empty non-repository children need
  a reflog commit entry at or after the launch second with a changed commit tree or
  a nonempty root tree (a heuristic). A child that existed at launch, under any later name, retains its
  launch state: unborn repositories, non-empty non-repository children and unknown
  captures never count. The number of child repositories each capture visits is bounded.
  Qualifying trees may be unrelated to the task. Reflog labels and local times can be
  forged.
  `bob doctor` shows the configured work root.
