- **A tool name with blanks around it in a role's `role.json` is taken as the name itself when an agent is made (#674).** A session
  already read it that way at its start. Fields named `role` or `soul` in
  `role.json` no longer replace the role's name and its `soul.md`.
