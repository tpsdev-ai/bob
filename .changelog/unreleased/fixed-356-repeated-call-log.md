- **When bob ends a private session's turn for a repeated tool call, the log line leaves out the arguments (#356).** They can
  repeat what is private. So can a tool's name that the model made up: in a private session bob does not show a
  name that is none of its tools, in that line, in the error, in the run log's outcome and in the notice about tools already
  started.
