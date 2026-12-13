- **Work-root edit evidence credits changes in clones with more than 10,000 commits.**
  The launch-history window holds the distinct tree IDs from the first 10,000
  commits returned by `git rev-list --all`. Eligible work-root repositories retain
  a bounded launch-history window. A tracked-content change can verify when the
  repository identity and ancestry checks pass and the resulting full tree is
  absent from that window. This can include recreating a tree found only beyond
  the window.
