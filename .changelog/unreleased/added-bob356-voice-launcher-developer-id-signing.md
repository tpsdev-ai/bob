- **Developer ID signing for the voice launcher, bound to one certificate (#356).**
  `build-voice-launcher.sh --identity <SHA-1> --keychain <path>` signs the
  launcher with a Developer ID Application identity from a dedicated keychain,
  with the hardened runtime, no timestamp and a designated requirement that
  names the Team ID and that one leaf certificate. The build refuses, with a
  fixed code, a keychain that does not hold exactly that one valid identity, a
  certificate that is not Developer ID Application for the Team ID pinned in
  `launch.py`, and, while that Team ID is empty (as shipped), any Developer ID
  build. While it runs, the build puts that keychain on the user's keychain
  search list and attempts to restore the saved list on exit, warning
  `BUILD_SEARCH_LIST_NOT_RESTORED` if that fails. Without the two flags the build
  stays ad hoc. The launcher's install
  record moves to `voice-launcher.record` and names its signing mode: write it
  again (RUNBOOK step 5). `launch.py --check` checks a Developer ID launcher
  with `codesign -v -R` against the requirement the record's leaf names
  (`LAUNCH_LAUNCHER_REQUIREMENT`) and refuses it at and after the recorded
  NotAfter (`LAUNCH_LAUNCHER_CERT_EXPIRED`), and the grant probe also prints `teamid=`
  and `requirement=`.
