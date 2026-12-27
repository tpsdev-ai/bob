# Private calendar and mail answers

A direct message on Discord from the person the Google grant names is answered from the calendars the
grant holds, and from the agent's own mailbox when the grant allows it, by a model on the agent's own
machine. The persistent `bob run <name>` of an agent with the `discord` capability serves it.
`bob talk <name>` answers the same questions [in a terminal](#ask-in-a-terminal).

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
  loopback address). The name of an Ollama cloud model, such as `name:cloud` or `name:31b-cloud`, is
  refused, because Ollama would pass the text on to ollama.com. Another name can also stand for a
  model on another host. bob asks for `<model>:local`, and Ollama refuses such a name then. This
  needs Ollama 0.18.0 or later.
- `context_window`: the model's context window in tokens, 8192 or more.
- `time_zone`: an IANA name. The model is given the date and the event times in it.
- `calendars`: a short lower-case name for each calendar id. Each calendar the grant shares needs
  one. The agent's own calendar is called `assistant` unless you name it.
- `receipts_identity`: the Flair agent id that signs the receipts of the Google reads. It must
  differ from the agent and from the grant's issuer.

## What it needs

- macOS: the Google credentials are kept in the login keychain, and setup refuses on another system.
- A Google account for the agent. Each calendar is shared with that account with the permission
  "See all event details"; setup refuses a wider one.
  Google does not add a shared calendar to that account's calendar list by itself: signed in as the
  account, open the link in Google's e-mail about each share. Setup looks for the calendars in that list.
- An OAuth client: a Google Cloud project with the Gmail API and the Google Calendar API enabled, and
  in it an OAuth client of the type "Desktop app". Save the JSON file that Google offers as
  `~/.bob/host/google/oauth-client.json`, with mode 0600, in a directory with mode 0700. Without it,
  setup refuses with `GOOGLE_CLIENT_INVALID`. Set the project's app to "In production": while it is in
  "Testing", Google ends a consent after 7 days.
- Three identities in the Flair that the agent uses, all different: the agent, the grant's issuer (the
  operator) and the one that signs the receipts.
- The grant request, a JSON file with all of these keys:

```json
{
  "issuer": "operator-a",
  "agent": "agent-a",
  "account": "agent-a@example.com",
  "principalId": "123456789012345678",
  "dmChannelId": "234567890123456789",
  "operations": ["events.list", "events.get"],
  "calendars": [
    { "id": "owner-a@example.com", "role": "share" },
    { "id": "family-a@group.calendar.google.com", "role": "share" }
  ],
  "labels": [],
  "fields": ["summary", "start", "end", "location", "description"],
  "expiresAt": "2027-06-30T00:00:00Z",
  "limits": {
    "task": {},
    "daily": { "requests": 200, "items": 1000, "decodedBytes": 8388608 }
  },
  "lanModelPins": []
}
```

- `principalId` and `dmChannelId` are the Discord ids of the person and of their DM with the agent's bot. When the `discord` capability is on and `bob.yaml` sets `discord.ownerUserId`, it must be the same id as `principalId`, or bob does not start.
- For calendars, `operations` needs `events.list`, and `events.get` for the details of one event.
  `fields` are what the model sees of an event.
- A calendar of the agent's own account has the role `own`.
- `expiresAt` must be in the future.
- `limits.task` can lower a limit of one message, for example `{ "windowDays": 14 }`.
- `lanModelPins` is not used by these answers.

For mail, add to the grant request:

- `operations`: `messages.list` and `messages.get` let the model search the mailbox and read a message.
  `threads.get` also lets it read a whole thread. There is no other switch: a grant with the first two
  has mail, also without `events.list`.
- `fields`: `from`, `subject`, `date` and `body`. A field that is left out is not shown to the model.
- `labels`: names of Gmail labels whose messages a thread may also show. The inbox and sent mail need none.

## Set it up

1. Make the identity for the receipts: `flair agent add agent-a-receipts`. Its key file must be
   `~/.flair/keys/agent-a-receipts.key` for the user that runs the agent.
2. Add the `private_answers` block.
3. An agent with a Google policy does not start with web or a resident shell. If its role has them:
   take `web` out of `capabilities`, set `tools.allowResidentWeb: false` and
   `tools.allowResidentShell: false`, and take their tools out of `tools.allow`.
4. If the agent has a grant that is active or half revoked, revoke it first (see [Stop](#stop)).
5. Run `bob google setup --agent agent-a --grant <file> --operator-key <file>`, with the grant request
   and the key file of the issuer. It does not read `bob.yaml`: when `flair.url` there is not
   `http://127.0.0.1:19926`, add `--flair-url` with the same address. It prints two links, one for Gmail and one for Calendar. Open each
   within 5 minutes in a browser on this machine that is signed in to the agent's account.
6. Run `bob restart agent-a`: the grant is read at start. This restarts the agent's service. An agent
   that you started with `bob run agent-a` yourself has to be stopped and started again.
7. Run `bob doctor agent-a`. Its `private answers` line reads local files only. The start checks the
   rest of the configuration, for example that `discord.channelIds` does not list the DM.

## Ask in a terminal

On macOS, with the grant and the settings from above. The agent need not run.

```
$ bob talk agent-a
Private talk with agent-a (bob 0.2.0). bob saves no question and no answer. A question does not know the one before. "exit" ends the talk.
> what is on tomorrow?
  Tomorrow at 15:00: dentist.
> exit
```

- Over SSH, first unlock the login keychain: `security login-keychain` shows its path, and
  `security unlock-keychain <path>` unlocks it.
- `(reads unavailable)` after a question means that bob could not finish reading what it needed.
- A pipe, a file or a second terminal for the answers is refused, and so is a question on the command line.
- The talk ends with `exit`, Ctrl-C, Ctrl-D on an empty line or a lost connection, and after ten minutes
  of waiting for a question. An answer on its way is dropped.
- bob checks the grant before each question, before each read and before an answer is shown. Without a
  valid one at a check there is no answer.
- One talk with an agent can be open at a time. While Discord gets a private answer, a question here can
  fail.
- bob removes control and ignorable characters from an answer and starts each line with two spaces. So
  that a terminal makes no link of most addresses, it adds a space after a colon between a letter and a
  character that is not a space, and after a dot before two letters.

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
that Ollama is not running, is older than 0.18.0 or does not have the model itself. `reads
unavailable` can mean that bob has no usable Google token, that Flair did not answer, or that another
bob process is using the grant's journal.

When the file `~/.bob/host/google/agent-a/journal/writer.lock` has something in it, end every bob of
this agent, then remove the file.

## Limits

- One message: 8 model calls, 12 lookups and 90 seconds. A lookup covers at most 31 days.
- When the model answers without a lookup, bob looks up the shorter of 14 days and one day less than
  the grant's `limits.task.windowDays`, but at least one day. Then it asks again.
  So a greeting reads the calendars too, and counts towards the grant's daily limits.
- One UTC day: the `limits.daily` of the grant. Lookups past it are refused until the next day.
- Each message is answered by itself: the model does not see earlier ones.
- New messages with text only. The model gets nothing of a reply, a forward, an edit, a message without
  text or one of another type. With private answers on and the grant current, bob tries to send one
  fixed line that says so, at most one attempt a minute for each client. For each attempt, the
  log says that a message was refused for its form and whether the send succeeded, without text, id or name.
- A long answer is cut after 1,800 characters, and says so.
- When bob could not get an answer and the grant is still current, it sends
  `I couldn't check that. Please try again.`

## Mail

The mailbox is the one of the agent's own Google account, not the person's. People send or forward mail
to it.

- A search covers the inbox. Archived, sent, spam and deleted mail is not found.
- A search takes words, "quoted phrases" and `from:`, `to:`, `subject:`, `after:` and `before:`. It
  returns three messages, or up to five when the model asks for more, with the first 300 characters of
  each text. One message to the agent gets at most three searches.
- Each request to Google counts: a message to the agent has 12 of them, for calendars and mail together.
  A list takes one for each calendar, a search one and at least one more for each message it returns.
- HTML mail is read as text. Attachments are listed by name, type and size, not read.
- The model is told when a text was cut, could not be read, or was left out by a limit.

## What to know

- Questions and answers in the DM go through Discord.
- An answer can be wrong. Check the calendar or the mail when it matters.
- Text that others wrote into an event or a mail can influence the wording of an answer, not where it goes:
  answers go to the DM the grant names, or to the terminal that asked.
- The model runs on the same machine as the agent, and that machine is trusted with the text of
  events and mail.

## Stop

`bob google revoke --agent agent-a` disables the grant first, so the next message gets no answer,
and then revokes the Google credentials. Rerun it until it reports `revoked`. Until you remove the
`private_answers` block, `bob doctor` reports the revoked grant as a failure. To start again, run the
setup command and restart the agent.

To renew an expired grant, revoke it, set a later `expiresAt` in the grant request, run the setup command
and restart the agent.

A policy file that cannot be read stops the start. Restore it. Without a copy, move it aside and run the
revoke command until it reports `revoked`, before you run the setup command: a revoke that is still
unfinished would end the new grant.
