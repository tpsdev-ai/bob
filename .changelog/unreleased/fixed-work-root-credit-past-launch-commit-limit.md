- **Work-root edit evidence credits changes in clones with more than 10,000 commits.**
  When the launch history exceeds the commit limit, the launch snapshot keeps the
  newest 10,000 commit trees, so a content edit after launch verifies. A work tree
  restored to a tree that appears only in commits beyond that window counts as a
  content change.
