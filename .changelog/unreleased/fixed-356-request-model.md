- **A request to a keyless provider that names another model than the session's is refused (#356).** `samplingParams` in
  `models.json` could put one in.
- **A private session asks no model while `OPENAI_LOG` is `debug` (#356).** The model client then
  prints the text of a refusal, which can repeat the question.
