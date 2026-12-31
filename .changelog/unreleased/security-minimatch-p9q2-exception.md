- **A minimatch advisory has a dated audit exception.** `bun audit` reports
  GHSA-p9q2-3w37-w9wr against the minimatch 11.0.14 that bob locks. The fixed
  11.0.25 passes the 7-day release-age bake on 2027-01-01, so the entry in
  `.github/audit-exceptions.json` expires after 2027-01-02.
