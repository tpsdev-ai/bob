# Private calendar and mail answers

`bob talk <name>` answers questions [in a terminal](#ask-in-a-terminal) from the calendars that a
Google grant holds, and from the agent's own mailbox when the grant allows it, with a model on the
agent's own machine.

Mail and calendars do not go through Discord, direct messages included. The running agent has no tool
for them, in a direct message, a server channel, a job or a mail turn. With the `discord` capability, its
standing contract tells it to say so when somebody asks.

## Settings

These four are required, in `bob.yaml`:

```yaml
private_answers:
  model: local-model:8b
  context_window: 32768
  time_zone: America/Chicago
  calendars:
    personal: owner-a@example.com
    family: family-a@group.calendar.google.com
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

Ollama 0.40.22 and later keep conversations with MLX models on disk, for a day unless you set another
time. `OLLAMA_KV_CACHE_DISK_SIZE=0` in the environment of Ollama turns that off.

### A model program of the talk's own

Whoever runs that Ollama can read the questions, the mails and the answers, and other programs on the
machine can use it, too. For an agent in [an account of its own](#from-your-own-computer), let the talk
start its own program. This goes under `private_answers`, below the other four:

```yaml
private_answers:
  # model, context_window, time_zone and calendars as above
  server:
    program: /opt/private-talk/llama-server
    model_file: /opt/private-talk/model.gguf
```

- `program` is the `llama-server` of [llama.cpp](https://github.com/ggml-org/llama.cpp). Ollama's package
  has it, too. `model_file` is a GGUF file that has the model's chat template in it. The account of the
  talk should be able to run the program and to read the model file. Only the administrator should be able to
  change them or a folder above them. bob does not install or update them.
- The talk starts the program. When the talk ends, also by a killed bob, the program is asked to stop; a
  closed terminal may end it at once. If it is still running after five seconds, it is killed. It listens
  on 127.0.0.1 and takes a question only with a key that this talk has made. The prompt does not wait for
  it: the model is loaded while you type. A question that is faster waits for it, within its 90 seconds.
- The program loads `model_file`, whatever `model` says. `model` is still required and cannot be an Ollama
  cloud model. It is also the name in the audit trail: bob appends `:local` unless the name already ends
  in it, ignoring case. When the resulting name is longer than 64 characters or has others than
  `A-Za-z0-9._:/-`, the trail has `other`. Plan the memory for this model in addition to what other
  programs have loaded.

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
- The grant request, a JSON file with all of these keys:

```json
{
  "agent": "agent-a",
  "account": "agent-a@example.com",
  "operations": ["events.list", "events.get"],
  "calendars": [
    { "id": "owner-a@example.com", "role": "share" },
    { "id": "family-a@group.calendar.google.com", "role": "share" }
  ],
  "labels": [],
  "fields": ["summary", "start", "end", "location", "description"],
  "limits": {
    "task": {},
    "daily": { "requests": 200, "items": 1000, "decodedBytes": 8388608 }
  },
  "lanModelPins": []
}
```

- For calendars, `operations` needs `events.list`, and `events.get` for the details of one event.
  `fields` are what the model sees of an event.
- A calendar of the agent's own account has the role `own`.
- `limits.task` can lower a limit of one question, for example `{ "windowDays": 14 }`.
- `lanModelPins` is not used by these answers.

For mail, add to the grant request:

- `operations`: `messages.list` and `messages.get` let the model search the mailbox and read a message.
  `threads.get` also lets it read a whole thread. There is no other switch: a grant with the first two
  has mail, also without `events.list`.
- `fields`: `from`, `subject`, `date` and `body`. A field that is left out is not shown to the model.
- `labels`: names of Gmail labels whose messages a thread may also show. The inbox and sent mail need none.

## Set it up

1. Add the `private_answers` block.
2. An agent with a Google policy does not start with web or a resident shell. If its role has them:
   take `web` out of `capabilities`, set `tools.allowResidentWeb: false` and
   `tools.allowResidentShell: false`, and take their tools out of `tools.allow`. Then run
   `bob restart agent-a`. An agent that you started with `bob run agent-a` yourself has to be stopped
   and started again.
3. If the agent has a grant that is active or half revoked, revoke it first (see [Stop](#stop)).
4. Run `bob google setup --agent agent-a --grant <file>` with the grant request. It prints a link for Gmail and, when
   the checks of Gmail have passed, one for Calendar. Open each within 5 minutes in a browser on this machine that is signed in to the agent's account.
5. Run `bob doctor agent-a`. Its `private answers` line reads local files only.

## Ask in a terminal

On macOS, with the grant and the settings from above. The agent need not run.

```
$ bob talk agent-a
Private talk with agent-a (bob 0.2.0). bob saves no question and no answer. It remembers the last three until the talk ends. "exit" ends the talk.
> what is on tomorrow?
  Tomorrow at 15:00: dentist.
> and on thursday?
  Thursday at 12:30: lunch with Kim.
> exit
```

- Over SSH, first unlock the login keychain: `security login-keychain` shows its path, and
  `security unlock-keychain <path>` unlocks it.
- A pipe, a file or a second terminal for the answers is refused, and so is a question on the command line.
- The talk ends with `exit`, Ctrl-C, Ctrl-D on an empty line or a lost connection, and after ten minutes
  of waiting for a question. An answer on its way is dropped.
- bob checks the grant before each question, before each read and before an answer is shown. Without a
  valid one at a check there is no answer, and the talk ends.
- One talk with an agent can be open at a time.
- bob removes control and ignorable characters from an answer and starts each line with two spaces. So
  that a terminal makes no link of most addresses, it adds a space after a colon between a letter and a
  character that is not a space, and after a dot before two letters.

## From your own computer

For an agent in an account of its own that you reach with ssh. bob is installed on both machines, in
the same version. On a Mac, [a script makes that account](private-talk-account.md).

```
$ bob talk --ssh my-agent
...
bob tries to open your browser for a sign-in at Google. Sign in as agent-a@example.com, not with your own account, and tick both boxes. Ctrl-C ends the wait here.
Signed in as agent-a@example.com. Calendars: 2.
Private talk with agent-a (bob 0.2.0). ...
>
```

- A sign-in is tried when the first talk ends with exit code 77. For an agent that can have a grant, a talk
  ends so when it starts without one or with a revoked one, and when it finds that the refresh token is
  missing or that Google refuses it, while the grant is still the one from the start. On any other day the
  command is only the talk.
- No sign-in goes over an unfinished revoke or a grant from `bob google setup`: [revoke](#stop) first, until
  bob reports `revoked`.
- When the program that opens the browser does not start, or ends with an error while bob waits for
  Google's answer, bob shows the address, and you open it on the same computer. Ctrl-C ends the wait
  there; a code that was already sent can still become a sign-in.
- Your own computer can be a Mac or run Linux; `bob talk` on the agent's machine needs macOS. `my-agent`
  is a name from your `~/.ssh/config`, a host name or `user@host`: 1 to 128 characters of `A-Za-z0-9_.@-`, the
  first one of `A-Za-z0-9_`.
- The login of that account has to start bob, whatever the client asks for: the talk with a terminal, the
  sign-in without one. For example, a `ForceCommand` in the configuration of sshd can name this script:

```sh
#!/bin/sh
PATH=/usr/local/bin:$PATH # where node and bob are: sshd gives a short one
if [ -t 0 ]; then exec bob talk agent-a; fi
exec bob google sign-in --agent agent-a --grant "$HOME/grant.json"
```

- When you leave a box empty or sign in with another account, bob stores no new token and writes no
  policy. The audit trail keeps its lines, and Google can still list the permission.
- The token stays in the agent's account, in `~/.bob/host/google/agent-a/policy.json` (bob asks for mode 0600); on
  macOS bob takes that folder out of Time Machine. On your computer bob keeps only the id of the app at
  Google, in `~/.bob/host/sign-ins/my-agent`, and from then on opens no page for another app.
- While a sign-in for the agent runs, its machine refuses a second one, and no page opens for that.
- A new sign-in revokes nothing at Google; [`bob google revoke`](#stop) does.

## When there is no answer

While the grant holds, bob shows `I couldn't check that. Please try again.` and a reason, for example:

- `(model error)`: for example, Ollama is not running, is older than 0.18.0 or does not have the model
  itself.
- `(reads unavailable)`: for example, bob could not write the line of a read to its audit trail, or
  another bob process is using the grant's journal.
- `(no audit trail)`: bob could not write the line of a lookup to its audit trail.
- `(empty answer)`: the answer that the model wrote holds nothing to show.
- `(output limit)`: the model stopped at its output limit. bob asks for at most 900 tokens.
- `(time limit)`, `(model call limit)` or `(lookup limit)`: see [Limits](#limits).

When the talk finds that the refresh token is missing or that Google refuses it, it says that bob needs a
sign-in and ends with exit code 77. `bob talk --ssh` then tries one. When the grant has changed since the
talk began, as during a revoke, the talk ends with 1 instead.

`The talk's model program has ended.` comes before the end of the talk, with exit code 1. When the program
ended before the model was loaded, its last line stands there, too. After the settings and grant checks
pass, `bob doctor agent-a` checks that the program is an executable regular file and the model file is a
readable regular file, stopping at the first failure. To see what the program says when it starts, run
`<program> --model <model_file> --host 127.0.0.1`.

On macOS: when the file `~/.bob/host/google/agent-a/journal/writer.lock` has something in it, end every bob of
this agent, then remove the file.

## What is recorded

Before its first request, each read at Google, for a question or for `bob google setup`, gets a line in
the agent's audit trail on this machine. When that line cannot be written, the read is not made. Lines
after it say how the read ended, as far as bob came to write them. None of these lines holds a question,
a search word, an address or anything from an event or a mail. `bob audit agent-a` counts the reads of
each question that the trail has; the README has the details.

## Limits

- One question: 8 model calls, 12 lookups and 90 seconds. A lookup that is still running then can hold
  up the next question a little longer. A calendar lookup covers at most 31 days.
- When the lookups gave a result and reported no gap, bob offers no tools in the eighth model call and
  asks the model to answer. After a gap, or without a result, that call is like the others. A gap is,
  for example, a message that could not be read, or a first search that a limit prevented. When the
  model asks for a lookup in the eighth call, offered or not, bob does not make it, and the question ends
  without an answer.
- When the model answers without a lookup, bob looks up the shorter of 14 days and one day less than
  the grant's `limits.task.windowDays`, but at least one day. Then it asks again.
  So a greeting reads the calendars too, and counts towards the grant's daily limits.
- One UTC day: the `limits.daily` of the grant. Lookups past it are refused until the next day.
- With a question the model gets up to three before it in the same talk, each with its answer as
  cleaned for the terminal, before the lines are wrapped, and without a reason in brackets. They are
  there for a question like "and on thursday?". Each is cut, a question after 500 and an answer after
  1,000 characters, with "…" for the rest, and the oldest are left out until what is left takes no
  more characters than a quarter of `context_window`; that can leave none. A character is a UTF-16
  code unit here; where the cut would leave half of a pair, it comes one earlier. bob holds them in
  memory only, until the talk ends. They do not replace a lookup: when any are handed over, bob does
  not show the model's text until a lookup for the question itself was made and not refused. Without
  one, bob looks up the coming days as above, once, when the grant allows `events.list` and a model
  call and a lookup are left, and asks again. When there is still no such lookup, the question ends
  without an answer.

## Mail

The mailbox is the one of the agent's own Google account, not the person's. People send or forward mail
to it.

- A search covers the inbox. Archived, sent, spam and deleted mail is not found.
- A search takes words, "quoted phrases" and `from:`, `to:`, `subject:`, `after:` and `before:`. It
  returns three messages, or up to five when the model asks for more, with the first 300 characters of
  each text. One question gets at most three searches.
- Each request for calendars or mail counts, a repeated one too: a question has at most 12 of them, or
  fewer when the grant's `limits.task.requests` says so. Requests for a token do not count.
  A list takes one for each calendar, a search one and at least one more for each message it returns.
- HTML mail is read as text. Attachments are listed by name, type and size, not read.
- The model is told when a text was cut, could not be read, or was left out by a limit.

## What to know

- An answer can be wrong. Check the calendar or the mail when it matters. In tests with made-up
  calendars and mail, a model with 12 and one with 27 billion parameters were wrong in about one answer
  in five, most often in sums about free time. Compare such an answer with the times that stand in it.
- Text that others wrote into an event or a mail can influence the wording of an answer, not where it goes:
  an answer goes to the terminal that asked.
- The model runs on the same machine as the agent, and that machine is trusted with the text of
  events and mail. [A model program of its own](#a-model-program-of-the-talks-own) takes a question only
  with the talk's key. That keeps other accounts out as long as the talk has an account of its own and
  the key stays there; the administrator can read everything.

## Stop

`bob google revoke --agent agent-a` disables the grant first, so the next question gets no answer,
and then revokes the Google credentials. Rerun it until it reports `revoked`. Until you remove the
`private_answers` block, `bob doctor` reports the revoked grant as a failure. To start again, run the
setup command.

bob sets no end date for a grant. When Google refuses the refresh token, the reads that need it fail and
the grant stays active: `bob talk --ssh` tries a new sign-in. A grant from `bob google setup` has to be
revoked first, and then made again.

A policy file that bob cannot use stops the start of the agent and of a talk. Restore the file, or run
`bob google revoke` and remove the file only when that says so: it can hold the one copy of the token.
