- **bob accepts `voice.capture: true`: the voice sidecar listens, and a transcript with the wake name becomes a voice turn (#356).**
  A start with it on is refused, with what to set, without `voice.provider`;
  without the `reachy` capability in the `voice` profile and its two model pins;
  with a wake name other than `jarvis`;
  with a Flair address that is neither this machine's literal loopback address nor
  listed by the host's Google policy; while another agent under the same agents
  root has it on; and while bob cannot read the `bob.yaml` of one of them. A channel
  turn still runs on the agent's own provider, in a session that has the provenance
  guard. The line that
  the model gets in a voice turn asks for an answer through `reachy_say`, its only tool.
