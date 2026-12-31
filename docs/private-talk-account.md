# An account of its own for a private talk

On a Mac that an agent shares with others, [`bob talk --ssh`](private-answers.md#from-your-own-computer)
belongs in an account that nobody else uses: other ordinary accounts cannot read the files in its home,
and it can change none of the programs and settings that a login of it starts. `scripts/private-talk-account.sh`
makes that account, checks it and removes it. Everything else here is a command that you type yourself.

The script is not in the npm package. Take it from this repository, read it, and run it as an administrator,
with Remote Login on (System Settings, General, Sharing). It is tested on macOS 26. On macOS 27 an earlier
version passed all tests but one.

## What it makes

| | |
|---|---|
| `/Library/bob-talk` | node, bob, `llama-server`, the model, the settings, the key and what a login starts. Only root can change them; every account on the Mac can read them, also the calendar ids in the settings |
| the account `_bobtalk` | hidden, no password, one key |
| `/Users/_bobtalk` | its home, mode 0700: the grant request, the OAuth client and later the token |
| `/etc/ssh/sshd_config.d/000-bob-talk.conf` | a login of this account starts bob, without forwards. Other accounts log in as before |
| an entry in the list of Remote Login | only when "Only these users" is chosen there |

`/Library/bob-talk/made` lists what the script has made. When the folder, the account, its home or the rule is
there already and the script has not made it, `setup` stops.

## Prepare a folder

Any account can do this. Keep the folder out of Desktop, Documents and Downloads: macOS protects those
from other programs. For a while the disk needs room for the model twice.

- `node`: the program from the macOS archive at [nodejs.org](https://nodejs.org/en/download), compared with
  its `SHASUMS256.txt`. One that loads libraries from `/opt` or `/usr/local`, as Homebrew's does, does not
  pass `check`: another account can change those folders.
- `bob.tgz`: bob's package. In this repository, run `bun run build` and then
  `node scripts/stage-package.mjs <folder>`. It prints the path of the package: rename that file to `bob.tgz`.
- `llama-server` and `model.gguf`: see
  [A model program of the talk's own](private-answers.md#a-model-program-of-the-talks-own).
- `bob.yaml`: the agent's settings with `private_answers`, and in that block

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

It copies the files into `/Library/bob-talk`, compares them, and lets bob read `bob.yaml`: `server` has to name
the program and the model from above. Then it shows the key and waits for `y`. It tries the rule for sshd
in a copy of the configuration. sshd takes the first value that it reads, so the script's file has to be the
first one in `/etc/ssh/sshd_config.d`, and the `Include` of that folder the first line of `/etc/ssh/sshd_config`,
as macOS has it. Otherwise `setup` stops. Up to here it has changed nothing outside `/Library/bob-talk`. Now it
makes the account, its home and the rule, and ends with the lines of `check` and `Ready: ssh _bobtalk@<name>`.

Then take `oauth-client.json` and the model out of the folder; a later `setup` needs the client again, but not the model.
`bob talk --ssh my-agent` on your own computer asks for the sign-in at Google and opens the talk.

## Run it again

| | A second run |
|---|---|
| `setup` | Repairs the folder, the account, its home and the rule, also after a cut run. A folder above them and other files of sshd it leaves alone; `check` then says WRONG; it does not name the folder or file. `node`, `bob.tgz`, `llama-server` and `model.gguf` are not read from the folder again when the installed one has the right sum; bob is unpacked again. The settings, the grant request, the client and the key are written anew. The token stays. End the talk first. For another key, change `key.pub`; for another file, the folder and its sums |
| `check` | Changes nothing. Run it after each update of macOS. It starts node, `llama-server` and bob with `--version`, and node once more to let bob read the settings. It asks sshd for the rule but does not log in |
| `remove` | Goes on where a cut run stopped. With nothing left it says so |

A run that is cut can leave a folder `bob-talk.*` in `/var/tmp`, with nothing but the script's record in it.

## Remove it

```sh
sudo sh private-talk-account.sh remove
```

It ends the talk; after that the key does not log in until the next `setup`. For each grant that is in the
home, also one that a killed sign-in has left, it runs `bob google revoke`. While one of them fails, or its
file cannot be read, the account stays: run it again. The `.tmp` file of a killed sign-in is gone, though,
when another talk has started since: bob removes it then. `remove --without-revoke` goes on all the same;
then take bob's access away yourself, signed in as the agent's account, at
<https://myaccount.google.com/connections>. Without a grant there is nothing to revoke. Then it removes the
account, the rule, the home and at last `/Library/bob-talk`, and says which of them it has removed. When
macOS does not say whether the account or its Remote Login entry is there, `remove` stops. If macOS does not
name the account's temporary folder, that folder stays.

`setup` for another agent needs `remove` first.
