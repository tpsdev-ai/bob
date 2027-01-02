- **One administrator's command puts the listening voice sidecar on its Mac, in place of the RUNBOOK's shell blocks (#356).**
  `scripts/voice-host-prepare.sh` makes a folder with everything, without root.
  `scripts/voice-host.sh install` copies it to where only root can change it, checks the
  copy, keeps the version from before and puts the new one in place. `start` loads the two
  jobs after the sidecar account's login at the screen, and `back` puts the version from
  before in place again. Each can be typed again after a cut run.
