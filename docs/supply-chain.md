# Supply-chain controls for installs

Bob's dependency-install commands in CI and the release pipeline, and the
control that bakes each. Action-managed runtime downloads (`oven-sh/setup-bun`,
`actions/setup-node`) are outside this table; the Actions themselves are pinned
by commit SHA in the last section. The 7-day release-age bake is
`bunfig.toml`'s `install.minimumReleaseAge = 604800`.

## Checkouts

| Install path | Where it runs | Control |
| --- | --- | --- |
| `bun install` (resolving) | local development | `bunfig.toml` `install.minimumReleaseAge` makes bun skip versions published in the last 7 days, except the names in `minimumReleaseAgeExcludes`. |
| `sfw bun install --frozen-lockfile` | `ci.yml` `build`, `test`, `leak-check`, `pack`, `audit`; `release-publish.yml` `stage-publish` | A frozen install resolves nothing, so bun applies no `minimumReleaseAge`. `bun --no-install scripts/check-lockfile-release-age.mjs` refuses each registry version in `bun.lock` that is younger than 7 days or whose registry lookup fails; it applies `bunfig.toml`'s `minimumReleaseAgeExcludes` (currently `@types/node` and `typescript`) before the lookup. It is the first `run:` step of those jobs and of `ci.yml` `action-pins`, `release-publish.yml` `github-release`, and `codeql.yml` `release-age`. `release-publish.yml` `verify-ancestry` instead starts with its ancestry guard, and `codeql.yml` `analyze` has no `run:` step and runs after the `release-age` job. `sfw` (Socket Firewall) additionally blocks known-malicious packages. |

## The packed artifact

| Install path | Where it runs | Control |
| --- | --- | --- |
| `bun install --frozen-lockfile --production --ignore-scripts --linker hoisted --backend copyfile` in the staging directory | `ci.yml` `pack` and `release-publish.yml` `stage-publish` | `scripts/stage-package.mjs` installs production dependencies from the frozen lock with lifecycle scripts disabled. Both jobs first run `scripts/check-lockfile-release-age.mjs`, which applies `minimumReleaseAgeExcludes` from `bunfig.toml`. |
| `npm install --package-lock-only --ignore-scripts <tarball>` then `npm install --ignore-scripts` | `ci.yml` `pack` and the release Preflight | Both commands use a cutoff seven days before the verifier captured its start time. The verifier refuses missing or late publication times for registry versions in the initial lock, without Bun's exclusions. After installation it checks the final lock's bundle markers and requires the dependency versions in that lock and those found by the filesystem walk to have passed the age check. The helper refuses inherited `before`, `min-release-age`, `min-release-age-exclude`, `registry`, `replace-registry-host`, `userconfig`, `globalconfig`, `prefix` and any `@scope:registry` setting; it drops all other inherited `npm_config_*` keys. User and global config point at empty files in the scratch tree, and a `.npmrc` in the scratch install directory or HOME is refused. |

## Release pipeline

| Install path | Where it runs | Control |
| --- | --- | --- |
| `npm install -g npm@11.21.1` | `release-publish.yml` `stage-publish` | `test/release-publish-npm-pin.test.ts` checks that the named upgrade step runs an exact `x.y.z` pin before the first direct `npm stage` / `npm publish` line, and that each such line has an immediately preceding version assertion for the same pin in its run script. `scripts/check-npm-pin-release-age.mjs` reads that exact pin and refuses it when the registry has no valid publish time in `YYYY-MM-DDTHH:mm:ss[.sss]Z` format for `npm@<pin>` or published it less than seven days ago. In this workflow revision, it runs in `ci.yml` `action-pins` and in `release-publish.yml` `stage-publish` before the npm self-update, dependency-install run steps and staging. Its registry lookup is tested offline against a loopback registry in `test/npm-pin-release-age.test.ts`. |
| `npm stage publish` | `release-publish.yml` `stage-publish` | The immediately preceding runtime assertion requires `npm --version` to succeed and report the upgrade pin before staging. |

## Actions

| Install path | Where it runs | Control |
| --- | --- | --- |
| GitHub Actions `uses:` | every workflow | A full commit SHA, never a tag or branch. |
