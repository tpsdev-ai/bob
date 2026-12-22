- **domutils override 4.1.1 in bob's lockfile.** A root `overrides.domutils` pin moves the
  copy that htmlparser2 12.0.0 brings in from 4.0.2 to 4.1.1 in bob's own install, which
  clears GHSA-42h4-gpjh-8xhf, GHSA-qx47-vpjg-465w, GHSA-f3vc-4w2g-4762, GHSA-5pwf-qwq7-cwxj
  and GHSA-pvqx-4ghw-x6gp there. A root override does not reach an npm install of the
  published package.
