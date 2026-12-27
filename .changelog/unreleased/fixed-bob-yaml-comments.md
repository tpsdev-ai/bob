- **A comment behind a `bob.yaml` setting is no longer part of its value.** Every line-based
  reader drops a `#` that starts the line or follows a space or tab, outside quotes. A quoted
  value in an inline list stays text, and a comma inside quotes no longer splits the list.

  **Heads-up:** an unquoted value ends at a space followed by `#`, as in YAML. Put a text
  such as `Post it in #team` in quotes.
