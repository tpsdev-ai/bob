- **Once its folder is prepared, one administrator's command installs the listening voice sidecar on its Mac, in place of the RUNBOOK's shell blocks (#356).**
  `scripts/voice-host-prepare.sh` makes the folder, without root.
  `scripts/voice-host.sh install` copies it to where only root can change it, checks the
  copy and puts the new version in place. It keeps the version that the first install
  finds; a later install does not keep the one that it replaces. `start` loads the two
  jobs after the sidecar account's login at the screen, and `back` puts the kept version
  in place again. Each can be typed again after a cut run.
