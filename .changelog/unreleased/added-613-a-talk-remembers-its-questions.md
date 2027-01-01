- **`bob talk` understands a question that refers to the one before it (#613)**, such as "and on Thursday?". With each
  question the model gets the last three of the same talk and their answers. bob holds them in memory only,
  until the talk ends, and each question is still looked up anew.
