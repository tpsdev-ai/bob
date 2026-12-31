# An account of its own for a private talk

On a Mac that an agent shares with others, [`bob talk --ssh`](private-answers.md#from-your-own-computer)
belongs in an account that nobody else uses: other ordinary accounts cannot read the files in its home,
and it can change none of the programs and settings that a login of it starts. `scripts/private-talk-account.sh`
makes that account, checks it and removes it. Everything else here is a command that you type yourself.

The script is not in the npm package. Take it from this repository, read it, and run it as an administrator,
with Remote Login on (System Settings, General, Sharing). It is tested on macOS 26 and 27.

## What it makes

| | |
|---|---|
| `/Library/bob-talk` | node, bob, `llama-server`, the model, the settings, the key and what a login starts. Only root can change them; every account on the Mac can read them, also the calendar ids in the settings |
| the account `_bobtalk` | hidden, no password, one key |
| `/Users/_bobtalk` | its home, mode 0700: the grant request, the OAuth client and later the token |
| `/etc/ssh/sshd_config.d/000-bob-talk.conf` | a login of this account starts bob, without forwards. Other accounts log in as before |
| an entry in the list of Remote Login | only when "Only these users" is chosen there |

`/Library/bob-talk/made` is the script's record. It says how the script knows the account, its home and the
rule again. When the folder or one of these is there and the script does not know it as its own, `setup`
stops and names it, and `remove` does not touch it. A home that you move away can still hold a grant.

## Prepare a folder

Any account can do this. Keep the folder out of Desktop, Documents and Downloads: macOS protects those
from other programs. For a while the disk needs room for the model twice.

- `node`: the program from the macOS archive at [nodejs.org](https://nodejs.org/en/download), compared with
  its `SHASUMS256.txt`. One that needs libraries from `/opt` or `/usr/local` to start with `--version`, as
  Homebrew's does, fails `check`: another account can change those folders.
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
  client here, so that the account that runs the agent keeps no copy.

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

It makes `/Library/bob-talk`, first under `/private/var/tmp` and then in its place. It copies the files into
it, compares them, and lets bob read `bob.yaml`: `server` has to name the program and the model from above.
Then it shows the key and waits for `y`. It tries the rule for sshd in a copy of the configuration.
Among matching `Match` blocks, sshd uses the first value for each of these settings. So the script's file has
to be the first one in `/etc/ssh/sshd_config.d`, and the `Include` of that folder the first line of
`/etc/ssh/sshd_config` that is not empty and no comment, as macOS has it. Otherwise `setup` stops. Up to
here the account, its home and the rule for sshd are as before. Now it makes them, and ends with the lines
of `check` and `Ready: ssh _bobtalk@<name>`.

Then take `oauth-client.json` and the model out of the folder; a later `setup` needs the client again, but
not the model while the installed one has the right sum. `bob talk --ssh my-agent` on your own computer asks
for the sign-in at Google and opens the talk.

## Run it again

| | A second run |
|---|---|
| `setup` | Repairs the folder, the account, its home and the rule, also after a cut run, when it knows them again from its record and has all it needs in the folder that you give it. Without a record that it knows it stops. It also stops when another account has the same number, before it changes anything. A rule file that somebody has changed it does not know again: move that away first. The folders above and other files of sshd it leaves alone. `node`, `bob.tgz`, `llama-server` and `model.gguf` are not read from the folder again when the installed one has the right sum; bob is unpacked again. The settings, the grant request, the client and the key are written anew. The token stays. End the talk first. For another key, change `key.pub`; for another file, the folder and its sums |
| `check` | Changes nothing. Run it after each update of macOS. It looks at the script's own files, the folders above, `sshd_config`, the order of sshd's files, and the values that a login from this Mac gets. When the script's rule comes first, it also asks sshd to read its configuration, and one that sshd refuses gives WRONG. It does not check who may change those other files. A WRONG line names the check that failed, not always the file. It starts node, `llama-server` and bob with `--version`, and node once more to let bob read the settings. It does not log in |
| `remove` | Goes on where a cut run stopped. With nothing left it says so |

A run that is cut can leave a folder `bob-talk.*` in `/var/tmp`, with at most the script's record in it.

## Remove it

```sh
sudo sh private-talk-account.sh remove
```

It first makes sure that the account is its own, and also the home and the rule if they are there, and that
no other account has the account's number. Only then does it empty the key file, so that the key does not
get in until the next `setup`, and end the talk. If it stops before that, the key can still work. Then it
runs `bob google revoke` for one grant after the other that is in the home, also for one that a killed
sign-in has left, up to the first that fails. In that case, and when such a file cannot be read or moved,
the account stays: read bob's lines and run it again. The `.tmp` file of a killed sign-in is gone, though,
when another talk has got as far as the lock of the policy since: bob removes it then.
`remove --without-revoke` goes on all the same; then take bob's access away yourself, signed in as the agent's
account, at <https://myaccount.google.com/connections>. Without a grant there is nothing to revoke.

Then it removes the account, the rule, the home and at last `/Library/bob-talk`, and says which of them it
has removed. When macOS does not say whether the account, its home, the rule, the Remote Login entry or
`/Library/bob-talk` is there, whose the home or `/Library/bob-talk` is, or which numbers are taken, when the
record or the rule cannot be read, or when another account has the same number, `remove` stops. Without
`--without-revoke` it also stops when the home cannot be searched for a grant, or when a file that could
hold one is not where bob writes the one of this agent. It knows such a file by bob's name for it,
`policy.json`, in any letters and with any ending. A link in the place of a folder on the way there stops
it, too. It does not find a grant that somebody has given another name by hand.

A temporary folder of the account that the script has never recorded, because macOS did not name it, stays; so
does one that macOS does not let go.

`setup` for another agent needs `remove` first.
