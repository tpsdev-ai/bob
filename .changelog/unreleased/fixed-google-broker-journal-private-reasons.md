- **Google read broker: journal, reconciliation, daily-limit, lock-release and held-content ordering fixes, and private sessions checked against every private reason (#485, #488).**
  A journal clear that fails during a refusal replay stops the replay. A
  failure before the rename leaves the original state file, and the entry
  queued in it; a failure after it leaves the disk state uncertain, so the
  journal refuses writes until reopened. The receipt write that started the
  replay still succeeds. Reconciliation holds
  the journal lock until its last journal update, and one reconciliation runs
  per grant at a time. Daily request, item and byte counts are kept per UTC
  date, for at most 31 dates, and a reservation for a date whose counts were
  dropped is refused; this is journal state version 2, and a version 1 journal
  loads as its one date's counts. A journal state with a date that is not on
  the calendar, or with version 1 counts that have no date, is refused and the
  error names why. A failed release of the journal lock is retried by closing
  the grant again. A filtered result removes held content only when an older
  read published it. A provenance tag records every private reason it
  receives, and a private session's tool check requires each tool on the
  allow-list of every recorded reason.
