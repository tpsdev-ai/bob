- **`bob talk <agent>` answers questions about mail and calendars in a terminal, without Discord and without the running agent (#613).** It is for an agent with a Google grant and a `private_answers` block, on macOS: docs/private-answers.md has the details.

  Private answers now ask Ollama for `<model>:local`. Ollama then refuses a name that stands for a model on another host. This needs Ollama 0.18.0 or later.
