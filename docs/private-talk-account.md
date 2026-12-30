# An account of its own for a private talk

On a Mac that an agent shares with others, [`bob talk --ssh`](private-answers.md#from-your-own-computer)
belongs in an account that nobody else uses: others cannot read its files, and it can change none of
the programs that it runs. `scripts/private-talk-account.sh` makes that account, checks it and removes
it. Everything else here is a command that you type yourself.

The script is not in the npm package. Take it from this repository, read it, and run it as an
administrator, with Remote Login on (System Settings, General, Sharing). It is tested on macOS 26 and 27.

## What it makes

| | |
|---|---|
| `/Library/bob-talk` | node, bob, `llama-server`, the model, the key and what a login starts. Only root can change them |
| the account `_bobtalk` | hidden, no password, one key |
| `/Users/_bobtalk` | its home, mode 0700: the settings, the grant request, the OAuth client and later the token |
| `/etc/ssh/sshd_config.d/bob-talk.conf` | a login of this account starts bob and nothing else, without forwards. Other accounts log in as before |
| an entry in the list of Remote Login | only when "Only these users" is chosen there |

`/Library/bob-talk/made` lists what the script has made. It takes over nothing that was there before.

## Prepare a folder

Any account can do this. Keep the folder out of Desktop, Documents and Downloads: macOS protects those
from other programs. For a while the disk needs room for the model twice.

- `node`: the program from the macOS archive at [nodejs.org](https://nodejs.org/en/download), compared with
  its `SHASUMS256.txt`. The one from Homebrew does not work here: it loads libraries from a folder that
  another account can change. `check` refuses it.
- `bob.tgz`: bob's package. In this repository, run `bun run build` and then
  `node scripts/stage-package.mjs <folder>`. It prints the path of the package: rename that file to `bob.tgz`.
- `llama-server` and `model.gguf`: see
  [A model program of the talk's own](private-answers.md#a-model-program-of-the-talks-own).
- `bob.yaml`: the agent's settings with `private_answers`, and in it

```yaml
  server:
    program: /Library/bob-talk/llama-server
    model_file: /Library/bob-talk/model.gguf
```

- `grant.json` and `oauth-client.json`: see [What it needs](private-answers.md#what-it-needs). Move the
  client here, so that the agent's account keeps no copy.

Then, in the folder:

```sh
shasum -a 256 node bob.tgz llama-server model.gguf bob.yaml grant.json oauth-client.json >SHA256SUMS
shasum -a 256 SHA256SUMS
```

Give the last line to the person who runs `setup`, by another way than the folder.

## Your own computer

Install the same version of bob. Make a key, for example `ssh-keygen -t ed25519 -f ~/.ssh/bob-talk`, and copy
`bob-talk.pub` into the folder as `key.pub`. In `~/.ssh/config`:

```
Host my-agent
  HostName office.local
  User _bobtalk
  IdentityFile ~/.ssh/bob-talk
  IdentitiesOnly yes
```

`ssh-keygen -lf ~/.ssh/bob-talk.pub` shows the SHA256 that `setup` asks you to compare.

## Make it

```sh
sudo sh private-talk-account.sh setup agent-a /path/to/folder <sha256 of SHA256SUMS>
```

It copies and compares the files, shows the key and waits for `y`. It tries the rule for sshd in a copy of
the configuration, and stops when the rule would not hold there. Then it changes the system, and ends with
the lines of `check` and `Ready: ssh _bobtalk@<name>`.

Then take `oauth-client.json` and the model out of the folder; a later `setup` needs the rest and the client.
`bob talk --ssh my-agent` on your own computer asks for the sign-in at Google and opens the talk.

## Run it again

| | A second run |
|---|---|
| `setup` | Repairs, also after a cut run. `node`, `bob.tgz`, `llama-server` and `model.gguf` are not read again when they are right already. The settings, the grant request, the client and the key are read and written again. The token stays. End the talk first. For another key, change `key.pub`; for another file, the folder and its sums |
| `check` | Changes nothing. Run it after each update of macOS |
| `remove` | Goes on where a cut run stopped. With nothing left it says so |

## Remove it

```sh
sudo sh private-talk-account.sh remove
```

It ends the talk and runs `bob google revoke`. While that does not report `revoked`, the account stays:
run it again. `remove --without-revoke` goes on all the same; then take bob's access away yourself,
signed in as the agent's account, at <https://myaccount.google.com/connections>. At the end it removes
what `/Library/bob-talk/made` lists, and that folder last.

`setup` for another agent needs `remove` first.
