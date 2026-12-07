- **pi moves from 0.84.3 to 1.7.0, and openai-codex agents can select gpt-6.2-sol and gpt-6.2-astra.**
  Every pi package is pinned at 1.7.0. pi 1.7.0 adds model-runtime verbs and
  changes a few behaviours bob relies on, so:

  - On a session with a private set point, the provenance guard refuses pi's
    virtual-model routing and registration, image generation and
    classification outright. A direct deferred request on a keyless or
    bob-keyed provider row refuses before any credential is resolved.
  - Selecting pi's `azure` or `typesafe` provider refuses (`bob init` and
    `bob run`; `bob doctor` reports a failed check), and so does an operator
    registry row whose id, alias or runtime names either. bob's credential
    table lists every provider in pi 1.7.0's runtime catalog, these two
    included, so their variables are scrubbed like the others.
  - The compaction between model calls follows pi's projected context (the
    last reported usage plus the tool results after it), so a long run can
    compact one model call earlier than before. With no other steer pending,
    bob's checkpoint note reaches the request after the compaction.
  - A branch summary truncated by the output cap now fails, and the session
    stays where it was, instead of storing a truncated summary.
  - An edit to a file with CR-only line endings keeps them.
