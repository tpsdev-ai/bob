- **A compaction that fails no longer keeps a run or a turn going without an end.** When the
  summary call failed and the next model call failed too, bob repeated both until the
  provider answered again. Now a run stops after one more try and exits 1, with the
  provider's error on stderr and in the run log. A Discord turn ends with the reply that a
  refused turn gets, and a listed fallback takes a turn that has started no tool.

  When only the summary call fails, the turn goes on with the whole conversation. That
  is also so for a summary without text, which bob stored until now: the
  conversation it stood for was lost.

  A Discord turn that ends without an answer (an empty response, reasoning only, or a
  conversation too long for the model) is answered with "I can't answer right now: the
  request to my model provider failed."
