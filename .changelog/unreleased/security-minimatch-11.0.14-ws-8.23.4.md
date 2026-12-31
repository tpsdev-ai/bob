- **ws 8.23.4 and minimatch 11.0.14.** The root overrides move both past
  advisories published on 2026-12-30 and 2026-12-31: four for ws, three for
  minimatch. GHSA-69rp-mmxg-f33g still covers minimatch 11.0.14 and the
  @isaacs/nonrecursive-glob-match 1.1.10 that it uses, so it has two dated
  entries in `.github/audit-exceptions.json`; they expire after 2027-01-02,
  like the one for GHSA-p9q2-3w37-w9wr.
