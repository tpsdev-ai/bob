# Private calendar answers

A direct message on Discord from the person the Google grant names is answered from the
calendars the grant holds, by a model on the agent's own machine. The persistent
`bob run <name>` of an agent with the `discord` capability serves it.

## Settings

All five are required, in `bob.yaml`:

```yaml
private_answers:
  model: local-model:8b
  context_window: 32768
  time_zone: America/Chicago
  calendars:
    personal: owner-a@example.com
    family: family-a@group.calendar.google.com
  receipts_identity: agent-a-receipts
```

- `model`: a model id on the local Ollama (the `ollama` provider row, whose endpoint must be a
  loopback address).
- `context_window`: the model's context window in tokens, 8192 or more.
- `time_zone`: an IANA name. The model is given the date and the event times in it.
- `calendars`: a short lower-case name for each calendar id. Each calendar the grant shares needs
  one. The agent's own calendar is called `assistant` unless you name it.
- `receipts_identity`: the Flair agent id that signs the receipts of the Google reads. It must
  differ from the agent and from the grant's issuer.

## Set it up

1. Make a separate identity for the receipts in the Flair that the agent uses:
   `flair agent add agent-a-receipts`. Its key file must be `~/.flair/keys/agent-a-receipts.key`
   for the user that runs the agent.
2. Add the `private_answers` block.
3. If the agent's role has web, set `tools.allowResidentWeb: false` in `bob.yaml`; if it has a
   resident shell, `tools.allowResidentShell: false`. An agent with a Google policy does not start
   with either of them on. Take the tools this turns off out of `tools.allow`, or `bob doctor`
   reports them.
4. Run `bob google setup --agent agent-a --grant <file> --operator-key <file>`. The grant's
   `principalId` and `dmChannelId` name the person and the DM. Its `operations` need `events.list`,
   and `events.get` for the details of one event. Its `fields` are what the model sees of an event.
5. Run `bob restart agent-a`: the grant is read at start.
6. Run `bob doctor agent-a`. Its `private answers` line reads local files only. The start checks the
   rest of the configuration, for example that `discord.channelIds` does not list the DM.

## What the log says

When one half is missing or the grant is not active, the start logs why:

```text
[bob] private answers are off: the agent has no Google policy
[bob] private answers are off: bob.yaml has no private_answers block
[bob] private answers are off: the Google grant is not active
```

A setting with a wrong form, or one that does not fit the grant, stops the start with an error that
names it. `discord: private DM unavailable. Check the configured DM and reconnect.` means that the
DM did not match the grant or could not be checked.

A message that is served ends with a line such as
`[bob] private turn ended: no answer (model error); 0.4 s, model calls 1`. `model error` can mean
that Ollama is not running or does not have the model. `reads unavailable` can mean that the
keychain or Flair did not answer, or that a bob process was killed during an answer and left its
lock on the journal behind.

A lock that stays behind stops every answer until it is gone. It is the file
`~/.bob/host/google/agent-a/journal/writer.lock`. Remove it only when no bob process for this agent is
running, then start the agent again. A revoke that says `epoch bump pending` waits for the same file:
run it once more to finish.

## Limits

- One message: 8 model calls, 12 lookups and 90 seconds. A lookup covers at most 31 days.
- When the model answers without a lookup, bob looks up the shorter of 14 days and one day less than
  the grant's `limits.task.windowDays`, but at least one day. Then it asks again.
  So a greeting reads the calendars too, and counts towards the grant's daily limits.
- One UTC day: the `limits.daily` of the grant. Lookups past it are refused until the next day.
- Each message is answered by itself: the model does not see earlier ones.
- Text only. A reply, a forward and a message without text get no answer.
- A long answer is cut after 1,800 characters, and says so.
- When bob could not get an answer and the grant is still current, it sends
  `I couldn't check that. Please try again.`

## What to know

- Questions and answers go through Discord.
- An answer can be wrong. Check the calendar when it matters.
- Text that others wrote into an event can influence the wording of an answer, not where it goes:
  answers go to the DM the grant names.
- The model runs on the same machine as the agent, and that machine is trusted with the event text.

## Stop

`bob google revoke --agent agent-a` disables the grant first, so the next message gets no answer,
and then revokes the Google credentials. Rerun it until it reports `revoked`. Until you remove the
`private_answers` block, `bob doctor` reports the revoked grant as a failure. To start again, run the
setup command and restart the agent. An expired grant is renewed the same way: revoke, setup, restart.
