- **A voice turn runs on its own local model, in a private session: `voice.provider` in bob.yaml names it (#356).** It used
  the agent's own provider, which can be a hosted one. The setting has the form of one
  `provider.fallbacks` entry; with a `base_url`, a successful `bob models <agent>` has its model in
  `models.json`. The start
  of a running agent refuses a provider that a private session may not ask: one with a key, or an
  address that is neither this machine's literal loopback address nor listed by the host's Google
  policy. An Ollama cloud model (`name:cloud`) is refused too. Without the setting a voice turn is refused. A voice session that does not carry the
  private tag is closed and not prompted. `voice.capture` still accepts only `false`.
