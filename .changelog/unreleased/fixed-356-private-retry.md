- **A private session's failed request is checked again before it is repeated (#356).** It is not sent
  again once a proxy variable is set or `OPENAI_LOG` is `debug`.
