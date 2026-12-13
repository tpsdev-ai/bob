- **Edit-evidence docs for work-root and cwd evidence.** The README and edit-evidence
  docstrings state that known work-root repositories retain the distinct tree IDs from
  the first 10,000 commits `git rev-list --all` returns (the default limit).
  An over-limit cwd history disables cwd repository evidence. An initially untracked file that is present
  in the ending index and on disk can count as changed even when its bytes have not
  changed.
