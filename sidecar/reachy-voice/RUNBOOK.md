# reachy-voice sidecar — operator runbook (bob#356 V1, "mouth")

The voice sidecar speaks for a jarvis-class agent; its intended output is a USB
speakerphone, which is unverified until the step 7 playback check passes. For
bob it only **speaks**: bob asks for no capture yet, and for a client that asks
for none the sidecar opens no microphone, loads no wake model, uses no
speech-to-text, and reports wake mode `off`. It is untrusted (bob#180 §3.2):
it runs as its own unprivileged macOS user, under the deny-default seatbelt
profile `reachy-voice.sb`, and listens on one UNIX socket. For every `say` bob
SENDS, bob applies its policy and writes its audit record first; a process that
reaches the socket directly bypasses both (see "What bob's audit covers").

Steps 1–7 need an administrator **once** for the initial installation, at the
host. A launcher rebuild and a TCC reset repeat the admin steps that steps 5
and 7 describe, and an operator repeats step 5's bootstrap after each GUI
login of the sidecar account; step 8 runs as bob.

Files in this directory:

| File | What it is |
| --- | --- |
| `sidecar.py` | The sidecar (Python 3.9+; it plays speech with sounddevice from `$PIPER_DIR/lib`). Reports version `0.2.0`. For a client that asks for capture it can open the microphone that step 5's record names. |
| `microphone.py` | The microphone: the one CoreAudio device with the record's UID. It also lists devices (step 5). |
| `ears.py` | The ears without a microphone: the filter to 16 kHz, the wake word, up to 2.0 s before it, and the silence that ends an utterance: 600 ms, or 3.0 s while less than 420 ms of speech followed the wake word. `sidecar.py` loads it only when it has a microphone and a client asks for capture. |
| `reachy-voice.sb` | The deny-default seatbelt profile it runs under. |
| `launch.py` | Fixed derivation of the two GUI-domain jobs, the sidecar's and with `--stt` the speech-to-text one, and their check (`--check`, run as root; step 5). |
| `voice-launcher.c` | The intended microphone grant holder: leads the job and spawns only the profile-chain shape (step 5); with `--grant-probe` alone it spawns nothing and makes one microphone request (step 7). |
| `voice-launcher-Info.plist` | Embedded in the launcher (`__TEXT,__info_plist`): its identifier and `NSMicrophoneUsageDescription`. |
| `voice-launcher.entitlements` | The launcher's one entitlement, audio input (the hardened runtime withholds it otherwise). |
| `build-voice-launcher.sh` | Builds, ad-hoc signs and verifies the launcher; prints its identifier, cdhash and sha256. |
| `stt.c` | [The speech-to-text program](#the-speech-to-text-program). Its job starts it for each connection (steps 3 and 5). |
| `reachy-stt.sb` | Its deny-default seatbelt profile. |
| `build-stt.sh` | Builds it with whisper.cpp from source; prints the whisper.cpp commit and the program's sha256. |
| `piper-entry.py` | Installed as `$PIPER_DIR/piper`: synthesizes with piper-tts under the sidecar's interpreter, raw PCM on stdout (step 3). |
| `piper-requirements.txt` | The pinned wheel set piper-tts, sounddevice and pymicro-wakeword are installed from, with a sha256 per wheel (step 3). |
| `portaudio.sha256` | The sha256 of the PortAudio library the sounddevice wheel bundles, by its path under `$PIPER_DIR/lib` (steps 3 and 8). |
| `wakeword.sha256` | The same for the TensorFlow Lite library and the wake word model the pymicro-wakeword wheel bundles. |
| `proof.py` | The installed command for release-host separate-user proofs (steps 2–3). |
| `egress-probe.py` | Confined via `proof.py`; the test runs its source directly as bob with `PY -I -c <source> <spec-json>` for the unconfined control. |
| `RUNBOOK.md` | This file. |

**What bob's audit covers.** bob audits every `say` it sends. The socket below
is 0660, owner `jarvis-sidecar`, group `jarvis-voice`: any process with access
to it — bob's own OS user, or another member of that group — can make the
sidecar speak, and with `capture: true` in its `configure` listen and get the text,
without bob's policy or audit. Keep that group to bob's user.

## 0. Set the names once

Run steps 1–7 in one admin shell (`zsh`) after setting these. Step 8 (the
release-host check) is the exception: it runs in bob's own account session,
never as root. The agent user is the macOS account the jarvis-class bob runs as.

```sh
AGENT_USER=<the macOS user bob runs as>   # e.g. rocky
SIDECAR_USER=jarvis-sidecar
VOICE_GROUP=jarvis-voice
REPO=<a checkout of the reviewed bob commit>
INSTALL=/usr/local/libexec/bob/reachy-voice
PIPER_DIR=/usr/local/libexec/bob/piper
STT_DIR=/usr/local/libexec/bob/stt
STATE=/usr/local/var/bob/reachy-voice
PYTHON=/usr/bin/python3   # PINNED: Apple's system python3, always run -I
```

The interpreter is pinned to `/usr/bin/python3`, run with `-I` (ignores `PYTHON*`
variables; no user site or script directory on `sys.path`); no Homebrew or
user-installed Python. On macOS it is the Command Line Tools shim: install them
(`xcode-select --install`) and select them (`xcode-select -p` must print
`/Library/Developer/CommandLineTools`; an Xcode.app under `/Applications` fails
[P7], since `/Applications` is admin-group-writable). The fixed derivation in
`launch.py` resolves the interpreter with a fixed environment. [P7] checks the
installed plist against that derivation, and verifies the interpreter, import
trees and deployed plist's full path chains.

## 1. Create the sidecar user and the socket group

A hidden service account with no login shell or password, a non-writable home
at `/var/empty`, and a group whose members may connect to the sidecar's socket.

```sh
SIDECAR_UID=$(dscl . -list /Users UniqueID | awk '$2>=400 && $2<500 {print $2}' | sort -n | tail -1)
SIDECAR_UID=$(( ${SIDECAR_UID:-400} + 1 ))
sudo dscl . -create /Users/$SIDECAR_USER
sudo dscl . -create /Users/$SIDECAR_USER UniqueID $SIDECAR_UID
sudo dscl . -create /Users/$SIDECAR_USER PrimaryGroupID 20
sudo dscl . -create /Users/$SIDECAR_USER UserShell /usr/bin/false
sudo dscl . -create /Users/$SIDECAR_USER NFSHomeDirectory /var/empty
sudo dscl . -create /Users/$SIDECAR_USER RealName "jarvis sidecar"
sudo dscl . -create /Users/$SIDECAR_USER Password '*'
sudo dscl . -create /Users/$SIDECAR_USER IsHidden 1
sudo dseditgroup -o create -r "jarvis voice socket" $VOICE_GROUP
sudo dseditgroup -o edit -a $SIDECAR_USER -t user $VOICE_GROUP
sudo dseditgroup -o edit -a $AGENT_USER -t user $VOICE_GROUP
id $SIDECAR_USER            # check: the uid, and the jarvis-voice group
```

## 2. The constrained `sudo -n` proof path

Required release-host isolation proofs run the installed `proof.py` as another user
under the pinned interpreter (step 3 installs it root-owned). Nothing it runs
as that user is unconfined and caller-chosen: `open` reports whether a path
OPENS (it never reads), `connect` reports whether a socket accepts (and sends
nothing), `probe` runs the installed egress probe ONLY under the installed
profile with every spec field checked against a fixed whitelist (the one
executable is `/usr/bin/true`); `probe`/`sidecar` paths are checked for a
`/private/tmp/rv-` resolved prefix before launch, without pinning ancestors.
The unconfined controls run as bob's
own user, without sudo. No other command, and never root:

```sh
sudo tee /etc/sudoers.d/bob-reachy-voice-proofs >/dev/null <<EOF
# bob#356 V1 isolation proofs: $AGENT_USER may run ONLY the installed proof command.
$AGENT_USER ALL=($SIDECAR_USER) NOPASSWD: $PYTHON -I $INSTALL/proof.py *
$AGENT_USER ALL=(nobody) NOPASSWD: $PYTHON -I $INSTALL/proof.py connect *
EOF
sudo chmod 0440 /etc/sudoers.d/bob-reachy-voice-proofs
sudo visudo -cf /etc/sudoers.d/bob-reachy-voice-proofs
```

Add no `env_keep` for this rule: sudo's default `env_reset` is what keeps a
caller's `DEVELOPER_DIR` from steering the shim ([P7] checks that it does not).

The `nobody` line is the OUTSIDER: the proof shows a user outside
`jarvis-voice` cannot connect to the socket ([P4] on a scratch socket with the
deployed mode and group, [P8] on the deployed one).

**This rule and the microphone.** The `probe` and `sidecar` subcommands run under
the profile without its `MICROPHONE` parameter, and then the profile refuses the
microphone ([P1] to [P4]). The command with the parameter is the launch job's (step
5), which bob's user cannot start through this rule.

## 3. Install the sidecar and Piper (root-owned, hash-recorded)

Once P7 establishes trusted ancestors and ACLs, the sidecar user cannot modify these files.

**To update a host**, keep this order:

1. Boot out each of the two jobs that is loaded:
   `sudo launchctl bootout gui/$(id -u $SIDECAR_USER)/dev.tps.reachy-voice`, and the
   same for `dev.tps.reachy-stt`.
2. Replace the files: this step's, and step 5's launcher and its record.
3. Render and install both plists (step 5). `--check` refuses a plist of the sidecar
   from before the speech-to-text job or the microphone's record.
4. Run step 5's block that bootstraps the jobs.

```sh
# The sidecar's own files. Without all of them the block installs no Piper.
SIDECAR_FILES=failed
sudo install -d -o root -g wheel -m 0755 $INSTALL $PIPER_DIR &&
  sudo install -o root -g wheel -m 0644 $REPO/sidecar/reachy-voice/sidecar.py \
    $REPO/sidecar/reachy-voice/ears.py $REPO/sidecar/reachy-voice/microphone.py \
    $REPO/sidecar/reachy-voice/reachy-voice.sb $REPO/sidecar/reachy-voice/reachy-stt.sb \
    $REPO/sidecar/reachy-voice/proof.py \
    $REPO/sidecar/reachy-voice/egress-probe.py $REPO/sidecar/reachy-voice/launch.py $INSTALL/ &&
  SIDECAR_FILES=ok
# Piper: piper-tts and its dependencies from the pinned wheel set, installed
# into a fresh $PIPER_DIR/lib.new (wheels only, no dependency resolution, no
# bytecode compiled), with the wake word packages, which only ears.py uses, plus
# the entry script the sidecar runs under its own interpreter. PIPER_INSTALL
# records the outcome; the install commands after this block run only when it
# is "ok". A failed swap attempts to move the old lib back and reports a failed
# restore; it does not delete the only copy.
sudo rm -rf "${PIPER_DIR:?}/lib.new"
PIPER_INSTALL=failed
# pip picks wheels for the platform it is told and does not look at the Mac, so
# the Mac is checked here: Apple's chip, macOS 15 or later.
if ! { [ "$(uname -m)" = arm64 ] && [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 15 ]; }; then
  PIPER_INSTALL=wrong-mac
elif [ "$SIDECAR_FILES" != ok ]; then
  PIPER_INSTALL=sidecar-failed
elif sudo test -e "$PIPER_DIR/lib.new" || sudo test -L "$PIPER_DIR/lib.new" ||
  sudo test -e "$PIPER_DIR/lib.old" || sudo test -L "$PIPER_DIR/lib.old"; then
  PIPER_INSTALL=swap-dir-present
elif sudo /usr/bin/python3 -I -m pip install --no-deps --only-binary=:all: --require-hashes \
  --platform macosx_15_0_arm64 --no-compile --target "$PIPER_DIR/lib.new" \
  -r $REPO/sidecar/reachy-voice/piper-requirements.txt; then
  PIPER_INSTALL=ok
  # The PortAudio library, the TensorFlow Lite library and the wake word model
  # that the wheels bundle, against their pins, before the new lib replaces the
  # old one. pinned takes a record and the paths that it has to name, and succeeds
  # only when the record is, byte for byte, what shasum prints for these files.
  pinned() {
    (record=$1 && shift && cd "$PIPER_DIR/lib.new" &&
      sums=$(/usr/bin/shasum -a 256 "$@") && printf '%s\n' "$sums" | /usr/bin/cmp -s - "$record")
  }
  pinned "$REPO/sidecar/reachy-voice/portaudio.sha256" \
    _sounddevice_data/portaudio-binaries/libportaudio.dylib || PIPER_INSTALL=portaudio-mismatch
  pinned "$REPO/sidecar/reachy-voice/wakeword.sha256" pymicro_wakeword/lib/libtensorflowlite_c.dylib \
    pymicro_wakeword/models/hey_jarvis.tflite || PIPER_INSTALL=wakeword-unverified
fi
if [ "$PIPER_INSTALL" = ok ]; then
  # Absent is fine; any other inspection failure is a distinct state and stops.
  PIPER_LIB_STATE=$(sudo /usr/bin/python3 -I -c '
import os, sys
try:
    os.lstat(sys.argv[1])
except FileNotFoundError:
    print("absent")
except OSError:
    print("cannot-inspect")
else:
    print("directory" if os.path.isdir(sys.argv[1]) else "cannot-inspect")
' "$PIPER_DIR/lib") || PIPER_LIB_STATE=cannot-inspect
  if [ "$PIPER_LIB_STATE" = directory ]; then
    if ! sudo /usr/bin/python3 -I -c 'import os,sys; os.rename(sys.argv[1], sys.argv[2])' \
      "$PIPER_DIR/lib" "$PIPER_DIR/lib.old"; then
      PIPER_INSTALL=move-failed
    fi
  elif [ "$PIPER_LIB_STATE" != absent ]; then
    PIPER_INSTALL=inspect-failed
  fi
  # os.rename(2) refuses a non-empty destination directory (an empty one can be
  # replaced) and never nests the source inside the destination.
  if [ "$PIPER_INSTALL" = ok ] && ! sudo /usr/bin/python3 -I -c 'import os,sys; os.rename(sys.argv[1], sys.argv[2])' \
    "$PIPER_DIR/lib.new" "$PIPER_DIR/lib"; then
    PIPER_INSTALL=swap-failed
    if [ "$PIPER_LIB_STATE" = directory ] && sudo test -d "$PIPER_DIR/lib.old"; then
      if ! sudo /usr/bin/python3 -I -c 'import os,sys; os.rename(sys.argv[1], sys.argv[2])' \
        "$PIPER_DIR/lib.old" "$PIPER_DIR/lib"; then
        PIPER_INSTALL=restore-failed
      fi
    fi
  fi
  if [ "$PIPER_INSTALL" = ok ]; then
    sudo rm -rf "${PIPER_DIR:?}/lib.old"
  fi
fi
if [ "$PIPER_INSTALL" = ok ]; then
  sudo install -o root -g wheel -m 0644 \
    $REPO/sidecar/reachy-voice/piper-entry.py $PIPER_DIR/piper ||
    PIPER_INSTALL=install-failed
  if [ "$PIPER_INSTALL" = ok ]; then
    sudo chown -R root:wheel $PIPER_DIR && sudo chmod -R go-w $PIPER_DIR ||
      PIPER_INSTALL=install-failed
  fi
  if [ "$PIPER_INSTALL" = ok ]; then
    sudo cp <voice>.onnx $PIPER_DIR/voice.onnx || PIPER_INSTALL=voice-failed
  fi
  if [ "$PIPER_INSTALL" = ok ]; then
    sudo cp <voice>.onnx.json $PIPER_DIR/voice.onnx.json || PIPER_INSTALL=voice-failed
  fi
  if [ "$PIPER_INSTALL" = ok ]; then
    sudo chown root:wheel $PIPER_DIR/voice.onnx* && sudo chmod 0644 $PIPER_DIR/voice.onnx* ||
      PIPER_INSTALL=voice-failed
  fi
fi
if [ "$PIPER_INSTALL" = swap-dir-present ]; then
  echo "reachy-voice: $PIPER_DIR/lib.new or $PIPER_DIR/lib.old exists after the cleanup step; refusing to start the swap. Remove or inspect it and rerun this step." >&2
elif [ "$PIPER_INSTALL" = sidecar-failed ]; then
  echo "reachy-voice: the sidecar's own files could not be installed (PIPER_INSTALL=sidecar-failed); $PIPER_DIR/lib was not replaced. Stop here and rerun this step." >&2
elif [ "$PIPER_INSTALL" = wrong-mac ]; then
  echo "reachy-voice: the pinned wheels are for a Mac with Apple's chip and macOS 15 or later (PIPER_INSTALL=wrong-mac); pip did not run and $PIPER_DIR/lib was not replaced. Stop here." >&2
elif [ "$PIPER_INSTALL" = wakeword-unverified ]; then
  echo "reachy-voice: the TensorFlow Lite library and the wake word model in $PIPER_DIR/lib.new could not be verified against wakeword.sha256 (PIPER_INSTALL=wakeword-unverified); $PIPER_DIR/lib was not replaced. Stop here." >&2
elif [ "$PIPER_INSTALL" = portaudio-mismatch ]; then
  echo "reachy-voice: the PortAudio library in $PIPER_DIR/lib.new could not be verified against portaudio.sha256 (PIPER_INSTALL=portaudio-mismatch); $PIPER_DIR/lib was not replaced. Stop here." >&2
elif [ "$PIPER_INSTALL" = restore-failed ]; then
  echo "reachy-voice: the swap failed and the previous $PIPER_DIR/lib could not be moved back from $PIPER_DIR/lib.old (PIPER_INSTALL=restore-failed). $PIPER_DIR/lib may be missing. Stop here: inspect both directories and move the good one to $PIPER_DIR/lib by hand before rerunning this step; the entry install did not run." >&2
elif [ "$PIPER_INSTALL" = install-failed ]; then
  echo "reachy-voice: installing the entry script or setting its ownership and permissions did not complete (PIPER_INSTALL=install-failed). Stop here and rerun this step." >&2
elif [ "$PIPER_INSTALL" = voice-failed ]; then
  echo "reachy-voice: installing the voice model did not complete (PIPER_INSTALL=voice-failed). Stop here and rerun this step." >&2
elif [ "$PIPER_INSTALL" != ok ]; then
  echo "reachy-voice: the Piper install did not complete ($PIPER_INSTALL). Stop here and rerun this step; the entry install did not run." >&2
fi
if [ "$PIPER_INSTALL" = ok ]; then
  shasum -a 256 $INSTALL/* $PIPER_DIR/piper $PIPER_DIR/voice.onnx \
    $PIPER_DIR/lib/_sounddevice_data/portaudio-binaries/libportaudio.dylib \
    $PIPER_DIR/lib/pymicro_wakeword/lib/libtensorflowlite_c.dylib \
    $PIPER_DIR/lib/pymicro_wakeword/models/hey_jarvis.tflite
fi
[ "$PIPER_INSTALL" = ok ]
```

Then Silero's model, which tells speech from silence; `ears.py` loads it. The
address names the commit that the tag `v4.0` points to, and the file is installed
only when its sha256 is the one below:

```sh
SILERO_COMMIT=915dd3d639b8333a52e001af095f87c5b7f1e0ac
SILERO_SHA256=a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28
SILERO=$(mktemp -d)/silero_vad.onnx
if curl -fsSL --retry 3 -o "$SILERO" \
  "https://raw.githubusercontent.com/snakers4/silero-vad/$SILERO_COMMIT/files/silero_vad.onnx" &&
  printf '%s  %s\n' "$SILERO_SHA256" "$SILERO" | /usr/bin/shasum -a 256 -s -c; then
  sudo install -d -o root -g wheel -m 0755 $PIPER_DIR/models &&
    sudo install -o root -g wheel -m 0644 "$SILERO" $PIPER_DIR/models/silero_vad.onnx &&
    shasum -a 256 $PIPER_DIR/models/silero_vad.onnx   # the same sha256, read from the installed file
else
  echo "reachy-voice: Silero's model could not be fetched or does not match its sha256; it was not installed." >&2
  false
fi
```

The speech-to-text program is built here from source (the section before the
last says what the build needs). What the build prints is its record, and
`--check` compares the program with it:

```sh
STT_BUILD=$(mktemp -d)
if $REPO/sidecar/reachy-voice/build-stt.sh "$STT_BUILD/reachy-stt" > "$STT_BUILD/record"; then
  sudo install -d -o root -g wheel -m 0755 $STT_DIR &&
    sudo install -o root -g wheel -m 0755 "$STT_BUILD/reachy-stt" $STT_DIR/reachy-stt &&
    sudo install -o root -g wheel -m 0644 "$STT_BUILD/record" $STT_DIR/reachy-stt.record &&
    cat $STT_DIR/reachy-stt.record   # commit=..., sha256=...
else
  echo "reachy-voice: the speech-to-text program could not be built; it was not installed." >&2
  false
fi
```

Its model, `small.en` (488 MB). The address names a commit, and the file is
installed only when its sha256 is the one below, which `launch.py` pins too:

```sh
STT_MODEL_COMMIT=5359861c739e955e79d9a303bcbc70fb988958b1
STT_MODEL_SHA256=c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d
STT_MODEL=$(mktemp -d)/ggml-small.en.bin
if curl -fsSL --retry 3 -o "$STT_MODEL" \
  "https://huggingface.co/ggerganov/whisper.cpp/resolve/$STT_MODEL_COMMIT/ggml-small.en.bin" &&
  printf '%s  %s\n' "$STT_MODEL_SHA256" "$STT_MODEL" | /usr/bin/shasum -a 256 -s -c; then
  sudo install -d -o root -g wheel -m 0755 $STT_DIR &&
    sudo install -o root -g wheel -m 0644 "$STT_MODEL" $STT_DIR/ggml-small.en.bin &&
    shasum -a 256 $STT_DIR/ggml-small.en.bin   # the same sha256, read from the installed file
else
  echo "reachy-voice: the speech-to-text model could not be fetched or does not match its sha256; it was not installed." >&2
  false
fi
```

Step 2's rule admits the installed proof command; check that once:

```sh
sudo -u $AGENT_USER sudo -n -u $SIDECAR_USER $PYTHON -I $INSTALL/proof.py open /dev/null
```

Record those hashes in the host's install log. The release check (step 8)
verifies the installed `sidecar.py`, `ears.py`, `microphone.py`, `reachy-voice.sb`,
`reachy-stt.sb`, `proof.py`, `egress-probe.py` and `launch.py` are byte-identical to the reviewed checkout
and root-owned, and that `$PIPER_DIR/piper` is byte-identical to
`sidecar/reachy-voice/piper-entry.py` and root-owned. Under `$PIPER_DIR/lib` it
parses every `<name>-<version>.dist-info`, requires its METADATA `Name` and
`Version` to match the directory name and the pin in `piper-requirements.txt`,
requires the pinned set and no other distribution, and compares each hashed
`RECORD` entry inside `lib` whose real path resolves inside it with its file;
an entry inside `lib` whose real path resolves outside it is refused, and so is
a `RECORD` that resolves outside `lib` or has no line for its own path. A hashless `RECORD`
line is accepted only for the distribution's own `RECORD` and for a `.pyc` under
`__pycache__` that pip recompiled at install (its bytes can differ from the
wheel's copy, so the hashed line for that same path is not compared). A file `RECORD` does
not list is not enumerated. The files that `portaudio.sha256` and
`wakeword.sha256` name under `lib` must each resolve inside `lib` and match their
sha256; step 3 checks the same pins before the swap. Both refuse a `wakeword.sha256`
that does not hold one line for each of its two files and nothing else, and step 3
a `portaudio.sha256` that holds anything but the line for its one file. The release
check does not read `$PIPER_DIR/models/silero_vad.onnx`. `--piper-model-sha256`
is the voice model's: the sidecar refuses to start when the model differs, and
when `--work-dir` is not an absolute path.

## 4. State directories

The work directory is Piper's working directory and HOME; the sidecar writes
no speech file. Speech files an earlier version left there (named `tts-*`) are
removed at startup, or the sidecar refuses to start. The sidecar enforces
nothing about other files there; keep the directory to the sidecar user. The socket directory
lets the `jarvis-voice` group reach the socket.

```sh
sudo install -d -o root -g wheel -m 0755 $STATE
sudo install -d -o $SIDECAR_USER -g staff -m 0700 $STATE/work
sudo install -d -o $SIDECAR_USER -g $VOICE_GROUP -m 0750 $STATE/run
sudo install -d -o $SIDECAR_USER -g staff -m 0700 $STATE/log
# The deployment record: bob's account, root-owned. The release check (step 8)
# binds to the account this names, never to one its caller names.
printf '%s\n' "$AGENT_USER" | sudo tee $STATE/agent-user >/dev/null
sudo chown root:wheel $STATE/agent-user && sudo chmod 0644 $STATE/agent-user
```

The record is trusted only while it and every directory above it
(`$STATE`, `/usr/local/var/bob`, `/usr/local/var`, `/usr/local`, `/usr`, `/`) are
root-owned, not group- or other-writable, and without write-granting ACLs; on a host where any is not (for
example an Intel Homebrew `/usr/local/var`), step 8 fails until it is.

## 5. The launcher and the two launch jobs (the sidecar account's GUI domain)

This step installs the sidecar's job and the speech-to-text job. The sidecar's
launch job is configured for `$SIDECAR_USER`'s **GUI domain**
(`gui/<uid>`), configured to start (`RunAtLoad` and `KeepAlive` true) when
bootstrapped into that account's GUI session; it is never a LaunchDaemon and has no system-domain
fallback: the microphone grant (step 7) is made in a GUI session. The job is
led by `voice-launcher`, a small signed Mach-O that is the intended grant
holder and spawns the profile chain as its child. Apart from `--grant-probe`
alone (step 7), the launcher accepts only the shape of the command `launch.py`
derives: every token is fixed except the
Command Line Tools Python version and the model sha256, which it checks for
form only (any version of one to three digits, a dot and one to three digits;
any 64 lowercase hex digits) and
does not derive; `--check` compares the deployed plist with the derivation. The plist is root-owned in the install tree and carries no
`UserName` or `GroupName` (the GUI domain runs the job as its account). It is
not placed in `/Library/LaunchAgents`, which loads for every GUI user, or in
the account's `~/Library/LaunchAgents`, which the account can write.

**Fail-closed default.** This installation has no automatic bootstrap: the
procedure below has an operator bootstrap the job into `$SIDECAR_USER`'s GUI
login session. `--check` verifies the loaded domain, plist path and command,
not who loaded it. Step 1
creates the account hidden, without a password, login shell or writable home,
so as created it has no session; how it gets one, and whether anything may
replace the operator's bootstrap across reboots, is the OQ1 host measurement
(step 7). Until then this procedure does not bootstrap it.

Build the launcher on this host with the Command Line Tools (step 0), install it
root-owned, and write its install record: the signing mode and the sha256 the
build printed. Keep the build's output in the host's install log: an ad-hoc
grant is pinned to the cdhash; a Developer ID signature carries the designated
requirement, and whether TCC keys the grant to it is a host measurement
(step 7). The launcher whose fixed command names the speech-to-text job's socket
and model and the microphone's record comes from a changed source, so its cdhash
and sha256 differ from the earlier build's, and it refuses the earlier command. A
host updating to it keeps the order at the start of step 3, and then does step 7's
reset and consent.

```sh
LAUNCHER=/usr/local/libexec/bob/voice-launcher
PLIST=$INSTALL/dev.tps.reachy-voice.plist
STT_PLIST=$INSTALL/dev.tps.reachy-stt.plist
SIDECAR_UID=$(id -u $SIDECAR_USER)
BUILT=$(mktemp -d)/voice-launcher
BUILD_OUT=$($REPO/sidecar/reachy-voice/build-voice-launcher.sh "$BUILT") && printf '%s\n' "$BUILD_OUT"
SHA256=$(printf '%s\n' "$BUILD_OUT" | sed -n 's/^sha256=//p')
codesign -dv "$BUILT"   # Identifier=dev.tps.reachy-voice.launcher, flags=0x10002(adhoc,runtime)
sudo install -o root -g wheel -m 0755 "$BUILT" $LAUNCHER
printf 'mode=adhoc\nsha256=%s\n' "$SHA256" | sudo tee $INSTALL/voice-launcher.record >/dev/null
sudo chown root:wheel $INSTALL/voice-launcher.record
sudo chmod 0644 $INSTALL/voice-launcher.record
```

**Developer ID signing.** With `--identity <SHA-1> --keychain <path>` the build
signs with a Developer ID Application identity instead of ad hoc, with the
hardened runtime, no timestamp and an explicit designated requirement:

```
identifier "dev.tps.reachy-voice.launcher" and anchor apple generic
and certificate 1[field.1.2.840.113635.100.6.2.6]
and certificate leaf[field.1.2.840.113635.100.6.1.13]
and certificate leaf[subject.OU] = "<TEAM_ID>" and certificate leaf = H"<the certificate's SHA-1>"
```

`TEAM_ID` is pinned once, in `launch.py`; the build script reads it from
there. It is empty until the certificate is imported, and while it is, the
build, `--verify --identity` and `--check` under a Developer ID record refuse
(`BUILD_TEAM_UNSET`, `LAUNCH_TEAM_UNSET`). Set it in its own change after the
import below. Signing with the real Developer ID is a host step: CI exercises
the gates with self-signed and locally issued certificates only.

The import, once, by the operator on the signing host:

1. Create a dedicated keychain file, owned by the operator, mode 0600, and
   exclude it from backups. `security create-keychain` prompts for its
   password at the terminal; never put the password in an argument, the
   environment, a file or the repo.

   ```sh
   KEYCHAIN=$HOME/Library/Keychains/voice-launcher-signing.keychain-db
   security create-keychain "$KEYCHAIN"
   test -f "$KEYCHAIN" && chmod 0600 "$KEYCHAIN" && tmutil addexclusion "$KEYCHAIN"
   ```

2. Check that the certificate's public key is the CSR key's: compare the
   digests, and print nothing else from the key.

   ```sh
   openssl x509 -inform DER -in <the .cer> -noout -pubkey | openssl pkey -pubin -outform DER | shasum -a 256
   openssl pkey -in <the key file> -pubout -outform DER | shasum -a 256   # the same digest
   ```

3. Import the key, non-extractable and with `/usr/bin/codesign` in its access
   list, then the certificate, and let codesign use the key without a dialog
   (this prompts for the keychain password at the terminal). `find-identity`
   must list exactly one valid identity. A chain macOS cannot complete lists
   none: then install Apple's Developer ID G2 intermediate certificate in a
   keychain on the user's search list (`security list-keychains`): codesign
   builds the chain it embeds from that list, and searches the `--keychain`
   file for it only when that file is on the list too (`man codesign`).

   ```sh
   test -f "$KEYCHAIN" && security import <the key file> -k "$KEYCHAIN" -x -T /usr/bin/codesign
   test -f "$KEYCHAIN" && security import <the .cer> -k "$KEYCHAIN"
   test -f "$KEYCHAIN" && security set-key-partition-list -S apple-tool:,apple: -s "$KEYCHAIN"
   test -f "$KEYCHAIN" && security find-identity -v -p codesigning "$KEYCHAIN"
   ```

4. Delete the plaintext key file with `rm` (not to the Trash), then verify
   that no copy of the key remains on disk, the Trash included, so that the
   key exists only as the non-exportable item in that keychain.

Each build, in place of the ad-hoc one above: unlock the keychain at the
terminal (it prompts), then build. Once
the script uses the keychain, it sets it to lock after 300 s idle and on sleep,
and, when it exits, attempts to lock it (if that lock attempt fails, it prints
`BUILD_KEYCHAIN_NOT_LOCKED`: lock it by hand; if the keychain file is gone by
then, it attempts no lock and prints nothing). While it runs it also puts the keychain first on the user's
keychain search list, unless it is on it already, and attempts to restore the
saved list when it exits: codesign found no identity in a keychain off that list, `--keychain`
or not (if that restore fails, it prints
`BUILD_SEARCH_LIST_NOT_RESTORED`: if `security list-keychains -d user` still
lists the dedicated keychain, set the list again without it,
`security list-keychains -d user -s <the other paths it prints>`). Record the mode, sha256, leaf and NotAfter it printed, and
put the certificate's NotAfter in the calendar (step 7):

```sh
test -f "$KEYCHAIN" && security unlock-keychain "$KEYCHAIN"
BUILT=$(mktemp -d)/voice-launcher
BUILD_OUT=$($REPO/sidecar/reachy-voice/build-voice-launcher.sh \
  --identity <the certificate's SHA-1> --keychain "$KEYCHAIN" "$BUILT") && printf '%s\n' "$BUILD_OUT"
sudo install -o root -g wheel -m 0755 "$BUILT" $LAUNCHER
{ printf 'mode=developer-id\n'; printf '%s\n' "$BUILD_OUT" | sed -n -E '/^(sha256|leaf|notafter)=/p'; } |
  sudo tee $INSTALL/voice-launcher.record >/dev/null
sudo chown root:wheel $INSTALL/voice-launcher.record
sudo chmod 0644 $INSTALL/voice-launcher.record
```

Each refusal exits 1 with its fixed code and writes no launcher:

| Code | Refused |
| --- | --- |
| `BUILD_IDENTITY_FORMAT` | an `--identity` that is not 40 hex digits |
| `BUILD_IDENTITY_KEYCHAIN_PAIR` | `--identity` without `--keychain`, or the reverse |
| `BUILD_KEYCHAIN_NOT_ABSOLUTE`, `BUILD_KEYCHAIN_MISSING` | a relative keychain path; no keychain file at the path (checked before every `security` or `codesign` call that names it) |
| `BUILD_TEAM_UNSET` | no Team ID pinned in `launch.py` |
| `BUILD_KEYCHAIN_SETTINGS` | a keychain whose lock settings cannot be set |
| `BUILD_SEARCH_LIST` | a user keychain search list that cannot be read, holds a line that is not a quoted path, or cannot be set |
| `BUILD_IDENTITY_NOT_UNIQUE` | a keychain whose code-signing identities are not exactly the one named |
| `BUILD_NOT_DEVELOPER_ID` | an identity whose certificate the keychain does not hold, is not named Developer ID Application, names an issuer other than Developer ID Certification Authority (G2), or lacks the codeSigning extended key usage; with `--verify --identity`, a launcher whose flags are not exactly `runtime` (an ad-hoc one included) or whose first authority is not a Developer ID Application certificate |
| `BUILD_TEAM_MISMATCH` | a certificate whose subject OU, or a launcher whose authority or `TeamIdentifier`, names another Team ID |
| `BUILD_CERTIFICATE_NOT_CURRENT` | a certificate outside its validity period |
| `BUILD_IDENTITY_INVALID` | an identity `find-identity -v` does not list as valid (for example an incomplete chain: install the G2 intermediate, import step 3) |
| `BUILD_REQUIREMENT_MISMATCH` | a signed launcher that does not satisfy the requirement above (`codesign -v -R`) |

A host that ran V1's LaunchDaemon: boot it out and remove its plist first
(`--check` refuses while there is a file `dev.tps.reachy-voice.plist` or
`dev.tps.reachy-stt.plist` in `/Library/LaunchDaemons` or `/Library/LaunchAgents`):

```sh
sudo launchctl bootout system/dev.tps.reachy-voice
sudo rm /Library/LaunchDaemons/dev.tps.reachy-voice.plist
```

**The microphone's record.** It is one line, the UID of the sidecar's microphone.
This prints the devices that it can read and that have an input:

```sh
$PYTHON -I $INSTALL/microphone.py --list   # {"name": ..., "uid": ..., "usable": true, "transport": "usb", "rate": 48000.0, "muteReadable": true}
```

With the speakerphone plugged in, take its line if it says `"usable": true`, and write
that line's `uid` into the record:

```sh
MICROPHONE_UID='<the uid>'
MICROPHONE_NEW=$(mktemp)
printf '%s\n' "$MICROPHONE_UID" >"$MICROPHONE_NEW" &&
  [ ! -d $INSTALL/microphone.record.new ] &&
  sudo install -o root -g wheel -m 0644 "$MICROPHONE_NEW" $INSTALL/microphone.record.new &&
  sudo /usr/bin/python3 -I -c 'import os,sys; os.replace(sys.argv[1], sys.argv[2])' \
    $INSTALL/microphone.record.new $INSTALL/microphone.record || {
  echo "reachy-voice: the record was not written. Remove a folder at $INSTALL/microphone.record or $INSTALL/microphone.record.new and rerun this block." >&2
  false
}
```

`usable` says that the device passes these checks at that moment: a UID that fits the
record and that no other device has, `usb` or `bltn` (built in) as its `transport`,
alive, a `rate` of 48000 and an input stream. The sidecar can still refuse it
(`VOICE_DEVICE_UNAVAILABLE`), for example when it cannot watch the device.

`--check` prints the UID, or `null` without a record, and refuses a record of a wrong
form; it does not look for the device. The record's ACLs are for step 8's [P7]. A changed
record needs no new bootstrap: a new `configure` with capture on reads it again, once
the microphone module is loaded, CoreAudio is available and the listener on the list of
devices is there.

Render the two plists from the installed `launch.py`. When a render fails, the
block installs neither: do not go on.

```sh
JOBS=$(mktemp -d)
if /usr/bin/env -i DEVELOPER_DIR=/Library/Developer/CommandLineTools \
  /usr/bin/python3 -I $INSTALL/launch.py >"$JOBS/voice.plist" &&
  /usr/bin/env -i DEVELOPER_DIR=/Library/Developer/CommandLineTools \
    /usr/bin/python3 -I $INSTALL/launch.py --stt >"$JOBS/stt.plist" &&
  /usr/bin/plutil -convert xml1 "$JOBS/voice.plist" "$JOBS/stt.plist"; then
  sudo install -o root -g wheel -m 0644 "$JOBS/voice.plist" $PLIST &&
    sudo install -o root -g wheel -m 0644 "$JOBS/stt.plist" $STT_PLIST
else
  echo "reachy-voice: the plists could not be rendered; neither was installed." >&2
  false
fi
```

**After each GUI login of `$SIDECAR_USER`**, an operator bootstraps both jobs into
that session's domain. The block bootstraps only the jobs that `--check` names with
`LAUNCH_NOT_LOADED`. `--check` says that last, when it has nothing else to refuse
in either job or in the microphone's record; whatever else it says, the block prints
it and loads nothing. The block stops at a bootstrap that fails. At its end `--check`
must be green and print
`{"interpreter": ..., "domain": "gui/<uid>", "launcher": ..., "stt": ..., "microphone": ...}`:

```sh
check_jobs() {
  sudo /usr/bin/env -i DEVELOPER_DIR=/Library/Developer/CommandLineTools \
    /usr/bin/python3 -I $INSTALL/launch.py --check
}
if CHECK=$(check_jobs 2>&1); then
  printf '%s\n' "$CHECK" # green already: nothing to load
else
  case $CHECK in
  "launch.py --check: LAUNCH_NOT_LOADED: "*)
    { [[ $CHECK != *dev.tps.reachy-voice* ]] || sudo launchctl bootstrap gui/$SIDECAR_UID $PLIST; } &&
      { [[ $CHECK != *dev.tps.reachy-stt* ]] || sudo launchctl bootstrap gui/$SIDECAR_UID $STT_PLIST; } &&
      check_jobs
    ;;
  *)
    printf '%s\n' "$CHECK" >&2
    false
    ;;
  esac
fi
```

**The speech-to-text job.** launchd holds the socket `$STATE/run/stt.sock` and
starts the program, under `reachy-stt.sb`, for each connection, which is the
program's stdin and stdout. The program is no child of the sidecar or of the
launcher. The job sends stderr to `/dev/null`: without that key an error of
`sandbox-exec` goes to the connection. The socket is `$SIDECAR_USER`'s, mode 0600,
in step 4's folder `$STATE/run`, mode 0750. It is no boundary against that account,
which can connect to it at any time.

To take the job out again, boot it out and remove its plist, and the socket,
which launchd leaves behind. When the bootout fails, both stay. The sidecar speaks
without the job; `--check` fails, because it requires both jobs:

```sh
sudo launchctl bootout gui/$SIDECAR_UID/dev.tps.reachy-stt &&
  sudo rm $STT_PLIST $STATE/run/stt.sock
```

A root helper may automate the bootstrap only after the host measures that the
bootstrap accepts this plist and the helper sees the session. The account can
`launchctl bootout` its own job to unload it; that is fail-safe (a host step,
which the proofs do not exercise). To stop it as the admin:
`sudo launchctl bootout gui/$SIDECAR_UID/dev.tps.reachy-voice`.

`--check` runs as root (only root reads every account's launchd domains; any
other user gets `LAUNCH_CHECK_NOT_ROOT`) and never bootstraps or installs
anything. Each validation refusal below exits 1 with its fixed code and a
detail. Other failures also exit nonzero but carry none of these codes: a
missing or malformed plist file, and a `launchctl` or `dscl` that cannot be
executed or times out.

| Code | Refused |
| --- | --- |
| `LAUNCH_DAEMON_PLIST` | a file `dev.tps.reachy-voice.plist` or `dev.tps.reachy-stt.plist` in `/Library/LaunchDaemons` or `/Library/LaunchAgents`, or such a path that cannot be inspected |
| `LAUNCH_USER_KEY` | a plist carrying `UserName` or `GroupName` |
| `LAUNCH_NOT_LAUNCHER_LED` | a job whose executable is not the launcher's pinned path (a `Program` key, or another `ProgramArguments[0]`) |
| `LAUNCH_LAUNCHER_PATH` | no regular file at the pinned path, or a path that resolves elsewhere (a link) |
| `LAUNCH_LAUNCHER_MODE` | a launcher not owned by root or not mode exactly 0755 (a 0644 file the sidecar account cannot execute, a group- or other-writable one) |
| `LAUNCH_LAUNCHER_RECORD`, `LAUNCH_LAUNCHER_HASH` | a record that is not `mode=adhoc` and a sha256, or `mode=developer-id`, a sha256, a leaf SHA-1 and a NotAfter that is a UTC time; a launcher whose sha256 differs from it |
| `LAUNCH_TEAM_UNSET` | a Developer ID record while `launch.py` pins no Team ID |
| `LAUNCH_LAUNCHER_CERT_EXPIRED` | a Developer ID record whose `notafter` is now or past |
| `LAUNCH_LAUNCHER_REQUIREMENT` | under a Developer ID record, a launcher that does not satisfy the requirement built from the identifier, `TEAM_ID` and the recorded leaf (`codesign -v -R`), an ad-hoc one included; under an ad-hoc record, a launcher `codesign` does not read as ad hoc |
| `LAUNCH_PLAYER_ARGUMENT` | a plist, or a loaded job, whose arguments pass `--player` or a `PLAYER=` profile parameter (an earlier release's job: render the plist again, boot the job out and bootstrap it) |
| `LAUNCH_PLIST_DIFFERS` | a plist of either job that differs from `launch.py`'s derivation in a value or its type (the sidecar's after resolving the interpreter path) |
| `LAUNCH_STT_PROGRAM_PATH`, `LAUNCH_STT_MODEL_PATH` | no regular file at the pinned path of the speech-to-text program or of its model, or a path that resolves elsewhere (a link) |
| `LAUNCH_STT_PROGRAM_MODE`, `LAUNCH_STT_MODEL_MODE` | that program not owned by root or not mode exactly 0755; that model not owned by root or not mode exactly 0644 |
| `LAUNCH_STT_PROGRAM_RECORD`, `LAUNCH_STT_PROGRAM_HASH` | a record not in the form of `build-stt.sh`'s `commit=` and `sha256=` lines; a program whose sha256 is not the recorded one (the commit is printed, not compared) |
| `LAUNCH_STT_PROGRAM_NOT_ARM64`, `LAUNCH_STT_PROGRAM_LIBRARY` | a program for which `lipo -archs` fails or prints anything but `arm64`; a program that names a library outside `/System/Library` and `/usr/lib`, or for which `otool` lists none |
| `LAUNCH_STT_MODEL_HASH` | a model whose sha256 is not the one pinned in `launch.py` |
| `LAUNCH_MICROPHONE_PATH`, `LAUNCH_MICROPHONE_MODE`, `LAUNCH_MICROPHONE_RECORD` | a microphone's record that is no regular file at its pinned path, is behind a link or has a second hard link; one not owned by root or not mode exactly 0644; one that is not one line of text, or has an ASCII control character before its line end. No record is no refusal |
| `LAUNCH_STT_SOCKET_PATH`, `LAUNCH_STT_SOCKET_MODE` | a link at `$STATE/run/stt.sock` or on the way to it, or a part of that path that cannot be inspected, loaded or not; with the speech-to-text job loaded, no socket there; a socket not owned by `$SIDECAR_USER` or not mode exactly 0600 |
| `LAUNCH_NOT_LOADED`, `LAUNCH_LOADED_TWICE`, `LAUNCH_NOT_SIDECAR_GUI_DOMAIN` | either label loaded in zero domains (said after every other refusal, with each such label), in more than one, or in one that is not `gui/<sidecar uid>` (`system`, `user/<uid>`, another account's GUI domain) |
| `LAUNCH_LOADED_FROM_OTHER_PLIST`, `LAUNCH_DOMAIN_UNREADABLE` | a GUI job loaded from another plist; a domain whose `launchctl print` exits nonzero with any status but 112 or 113 (from any domain) or 125 (from a `gui/` domain only; `system` and `user/` domains never accept it) |
| `LAUNCH_LIVE_JOB_DIFFERS` | a loaded job whose program or arguments, as `launchctl print` shows them, differ from the derivation: a stale job whose plist was replaced after its bootstrap. Boot it out and bootstrap the plist again |
| `LAUNCH_NO_SIDECAR_USER`, `LAUNCH_DIRECTORY_UNREADABLE` | no `$SIDECAR_USER` account; a local directory listing that `dscl` cannot produce or that does not parse |

It reads `system` and both the `gui/<uid>` and the `user/<uid>` domain of every
account in the local directory (`dscl . -list /Users UniqueID`), service
accounts included, and requires each of the two labels loaded exactly once, in
`gui/<sidecar uid>`. Exit 112 (no such domain) and 113 (no such service) mean
"not loaded there", and so does 125 from a `gui/` domain only: an account
without a GUI session (root and service accounts answer it as root, and launchd
refuses a bootstrap there with the same status). Any other status refuses with
`LAUNCH_DOMAIN_UNREADABLE`. The plist checks read the file on disk, and
launchd keeps the job it loaded. When a plist or the launcher was replaced while
its job was loaded, boot that job out (`sudo launchctl bootout
gui/$SIDECAR_UID/dev.tps.reachy-voice`, or `dev.tps.reachy-stt`) and run the
bootstrap block above again. `--check` compares only the loaded job's program and
arguments with the derivation, so it refuses when the command drifted
(`LAUNCH_PLAYER_ARGUMENT` for the removed player argument, otherwise
`LAUNCH_LIVE_JOB_DIFFERS`), not when only another setting (`KeepAlive`,
`RunAtLoad`, a log path) did. A launcher rebuild at its fixed path changes neither; the bootout and
bootstrap load the job again, configured as before, with the new binary at the
same path.

The mute bob sees is the **sidecar-reported mute**. While a client with capture on
is connected and the microphone is there, it is the mute that CoreAudio has for
that device's input. Once the sidecar has read that it is on, or cannot read or watch
it, the input is closed and a new `say` is refused. Without the microphone, and with
capture off, the mute is what `--device-mute` says: with `absent`, as in the job's
command, `muted: false`; without it `muted: true` (unknown is muted). While bob sees
`muted: true` it refuses every `say`. Whether the button on the speakerphone moves
CoreAudio's mute is a host measurement.

When the sidecar can neither stop an input nor dispose of it, it ends with status 1,
because the end of the process closes the input. It tries to write
`microphone.not_closed` to the log. The job is configured to start again (`KeepAlive`).

With capture on the health line can have one of these codes (`ears.code`):

| Code | What to do |
| --- | --- |
| `VOICE_DEVICE_UNAVAILABLE` | No input. With `microphone.not_loaded` in the log repeat step 3 and start the sidecar's job again. Else look for an `input.` line with the reason, correct it and send a new `configure` with capture on. A microphone that was gone and is back can also open again by itself; after the reason `no-listener`, send a new `configure` even then. |
| `VOICE_MIC_PERMISSION_REQUIRED` | A refusal, or no decision yet when the input was opened: the code can stay after the consent, until sound comes or the input is opened again. Look whether macOS asks at the sidecar account's screen, or allow `voice-launcher` in its settings (step 7). Then send a new `configure`: it opens the input again when the device's mute is off. Where the account may not use microphones at all, lift that restriction first. |
| `VOICE_CAPTURE_INCONCLUSIVE` | No sound yet: speak. If the code stays, look at the microphone's button and at the consent (step 7). |
| `VOICE_MUTE_UNREADABLE` | The device's mute cannot be read or watched. Use another microphone. |
| `VOICE_MODEL_UNAVAILABLE` | No speech-to-text, or no ears. With `ears.failed` in the log repeat step 3. Else run `--check`, and when it is green start the sidecar's job again. |
| `VOICE_WAKE_MODEL_MISMATCH` | The wake word model does not fit this sidecar. Repeat step 3. |
| `VOICE_PLAYBACK_UNCERTAIN` | The output did not stop or close cleanly. Look at the output device; if the code stays, start the sidecar's job again. |

The sidecar plays speech from memory: it reads Piper's PCM into memory and plays
it with sounddevice on the session's default output device; it writes no speech
file and runs no player (the profile denies `/usr/bin/afplay`). It refuses to
start when `voice.onnx.json` names no `audio.sample_rate` it can play, when
sounddevice, its cffi binding (`_sounddevice`, `_cffi_backend`, and `cffi` or
`_sounddevice_data` when loaded) or the PortAudio library it loaded resolves,
by real path, outside `$PIPER_DIR/lib`, when that library's real path is not
where its wheel bundles it (startup compares the path; install and the release
check compare its bytes with `portaudio.sha256`), when no output stream opens at that rate, or while a speech
file an earlier version left cannot be removed. Its log names a digest of each
playback id, never the id itself. It queues `playback` lines only
while a connection has capture on, and bob asks for none yet.

The log is content-free (including event names, playback-id digests, error classes — never the
spoken text). Core dumps are disabled in the process.

## 6. The agent's bob.yaml

```yaml
capabilities:
  - reachy

voice:
  wakeName: jarvis          # bob-owned; pushed to the sidecar (no capture yet)

reachy:
  socket: /usr/local/var/bob/reachy-voice/run/voice.sock
  sidecarVersion: 0.2.0     # must equal the sidecar's reported version
  profile: voice            # the default; `reachy` adds the body tools
  roomSpeechOrigins: [discord:<channel id>, cron:<job name>]
```

`roomSpeechOrigins` names the authenticated turns whose `reachy_say` may speak
in the room: `run` (an operator's one-shot `bob run`), `cron:<job>`,
`discord:<channelId>`. Mail speech is V2; V1 mail has no bound origin.
Empty means bob speaks for nothing. A call bound to no admitted turn (a persistent prompt outside admission, a mail
turn) never speaks. Of the shipped roles only
`jarvis` allows `reachy_say`, and its agent's `bob.yaml` has to list it under `tools.allow` too — and the socket's group (above) can still make
the sidecar speak directly, without bob.

## 7. TCC: the microphone grant and its launcher

V1 only plays audio, which needs no privacy (TCC) grant; V2's ears need one.
macOS refuses to prompt for a platform binary (`/usr/bin/sandbox-exec` is one),
and a grant to an interpreter covers every script it runs. Never grant sshd, a
shell, `sandbox-exec` or an interpreter. The intended grant holder is
`/usr/local/libexec/bob/voice-launcher` (step 5): identifier
`dev.tps.reachy-voice.launcher`, `NSMicrophoneUsageDescription` in its embedded
`__TEXT,__info_plist`, the hardened runtime and the audio-input entitlement. It
spawns the sidecar as its child and stays alive so that macOS can hold it
responsible for the sidecar's request and name it in the request. **That
attribution is unverified**, and nothing here relies on it.

**Ad-hoc signing.** Without `--identity`, the launcher is signed ad hoc
(`codesign -s - -o runtime`). **An ad-hoc grant is pinned to the code hash**
(the `cdhash` the build prints), so a rebuild that changes it needs a new
record (`--check` refuses `LAUNCH_LAUNCHER_HASH` until the record matches), a
per-user TCC reset in the sidecar account and fresh consent at that account's
screen. As operator policy for an ad-hoc launcher, do all three after every
rebuild, whether or not the hash changed. The build that adds `--grant-probe`
(below) changes the launcher's source, so its cdhash and sha256 differ from
the earlier build's.

**Developer ID signing (step 5).** The launcher is signed with a designated
requirement naming the identifier, the Team ID and the one leaf certificate;
another Developer ID certificate under the same team does not satisfy it.
That TCC keys the grant to this requirement, so that it survives a rebuild
signed with the same certificate, is a host measurement not yet observed.
After such a rebuild, record the new build's sha256 and update the record when
it differs; until the measurement is made, a probe that reads 0 after a
rebuild means reset and re-consent. Reset and re-consent once at the switch from ad hoc to
Developer ID, and again whenever the Team ID, the identifier, the leaf
certificate (a renewal included) or the requirement changes. A probe whose
output reads `nonzero_frames=1` (below) shows that the probed binary captured
nonzero audio (the probe exits 0 for `nonzero_frames=0` too); which identity
TCC granted is read from the dialog and from System Settings, a host
measurement. `--check` refuses a Developer ID launcher at and after the
record's `notafter` (`LAUNCH_LAUNCHER_CERT_EXPIRED`); codesign does not enforce
the certificate's expiry for this signature. Calendar the certificate's
NotAfter (the record's `notafter`), and before it re-sign, update the record
and re-consent.
Notarizing or shipping the launcher would make a secure timestamp mandatory.

**Consent** happens only after `--check` passes both pins,
`LAUNCH_LAUNCHER_HASH` and `LAUNCH_LAUNCHER_REQUIREMENT`, on the build being
granted.

**One grant, in the sidecar account.** Before the first request, and whenever
the policy above calls for a reset, reset that account's Microphone decisions
(this clears every Microphone decision of that account, not only the
launcher's):

```sh
sudo launchctl asuser $SIDECAR_UID sudo -u $SIDECAR_USER /usr/bin/tccutil reset Microphone
```

Installing does not revoke a grant in any other account. If a voice launcher
was ever granted in another account (a preparation build, for example), reset
and verify that account separately, one account at a time: run `tccutil reset
Microphone` in that account's own session, then check that **System Settings >
Privacy & Security > Microphone** in that account lists no voice launcher.

**The one human step: allow Microphone for `voice-launcher` at the sidecar
account's screen.** Host check, not a guaranteed outcome: with the profile
active and no grant, the first capture request is expected to raise a consent
dialog on that account's screen naming `voice-launcher`. Confirm that a dialog
appears and that it names the launcher (not `sandbox-exec` or Python) before
anyone clicks **Allow**; if it names anything else, deny it and stop. A missed or denied dialog is
fixed there in **System Settings > Privacy & Security > Microphone** (switch
`voice-launcher` on); that list has no "+" button, and an MDM profile cannot
grant Microphone. In this release bob asks for no capture: while no other client
does, the one request is the grant probe's.

With capture on the sidecar reads the account's decision before each opening of the
input. Refused, it opens nothing. Not decided, it tries to open, and macOS can ask. When
the decision cannot be read it also tries to open; when that succeeds, the code before
any sound is `VOICE_CAPTURE_INCONCLUSIVE`.

**The grant probe.** `voice-launcher --grant-probe` makes one microphone
request from the installed launcher itself. Run it as `$SIDECAR_USER`, at a
terminal in that account's console session, after installing the build (step 5)
and the reset above:

```sh
/usr/local/libexec/bob/voice-launcher --grant-probe
```

The probe reads `XPC_SERVICE_NAME` set to anything other than `0` (the value
macOS gives a process not started as a service, which interactive shells carry)
as a launchd context. Run it as it is: never unset or change the variable to
get past the check. Before
any audio call it refuses, with a fixed code on stderr and the exit status shown:
root (`VOICE_LAUNCHER_ROOT_REFUSED`, 64); a uid that is not `$SIDECAR_USER`'s,
or no such account (`VOICE_LAUNCHER_PROBE_NOT_SIDECAR`, 65); `XPC_SERVICE_NAME`
set to anything other than `0`, or parent pid 1 (`VOICE_LAUNCHER_PROBE_LAUNCHD`, 66); stdin or stdout not
a terminal (`VOICE_LAUNCHER_PROBE_NO_TTY`, 67); `/dev/console` not owned by
`$SIDECAR_USER` (`VOICE_LAUNCHER_PROBE_CONSOLE`, 68); no signing identifier,
cdhash or designated requirement (`VOICE_LAUNCHER_PROBE_NO_IDENTITY`, 69). It then opens the default
input for 1 s (`VOICE_LAUNCHER_PROBE_CAPTURE_FAILED`, 70, when it cannot; a
watchdog ends it with exit status 72 and no message if the capture has
not returned 2 s after it began) and prints:

```
nonzero_frames=1
identifier=dev.tps.reachy-voice.launcher
cdhash=<the cdhash it ran as>
teamid=<its Team ID, or none for an ad-hoc launcher>
requirement=<its designated requirement>
```

`nonzero_frames=1`: a frame with a nonzero sample arrived; `0`: none did (for
example, no grant honoured, or a silent or muted input). `identifier`,
`cdhash`, `teamid` and `requirement` are the code identity the probe ran as;
compare the cdhash with the build's (step 5), and for a Developer ID launcher
`teamid` with the `TEAM_ID` pinned in `launch.py`, and the leaf hash in the
requirement with the record's `leaf`.
The probe does not print which identity TCC attributed the request to: read
that from the dialog and from **System Settings > Privacy & Security >
Microphone** in that account, and record it with the probe's output.

**Still to measure on the host (OQ1 and attribution):** whether a LaunchDaemon
instance of the same signed launcher, running as the sidecar account without a
GUI session, is honoured by a grant made in that account's GUI session; and that
the request made through the `sandbox-exec` child is attributed to the launcher.
The grant probe refuses when `XPC_SERVICE_NAME` is set to anything other than
`0` or its parent is pid 1, and makes its request from the launcher itself, so
it is not the LaunchDaemon test (a separate host acceptance step) and measures
neither. Those two signals are depth, not a boundary: a descendant of a launchd
job that clears the variable and supplies a pseudo-terminal is not detected.
The sidecar's Seatbelt exec deny is what keeps the sidecar from running it. **Decision rule, fixed before the
measurement:** if a system-domain instance is not honoured by the GUI-session
grant, the job stays in the GUI domain and whether the sidecar account keeps a
persistent session is the host owner's call; no other architecture is adopted
after the result. Until OQ1 is measured and reviewed, the job stays in the GUI
domain with the operator's bootstrap above.

**Playback, on the host.** CI's macOS job installs the pinned wheels and runs
the real piper call on a small test voice and the sidecar's startup with the
real sounddevice, unconfined, writing no audio. Only the host proves the
installed voice, the speakerphone as the output device and the profile's audio
output services with a real stream. First the piper
call as the sidecar makes it (piper-tts 1.8.0's `PiperVoice.synthesize`, each
chunk's `audio_int16_bytes`): it prints a nonzero, even byte count, and adds no
entry to the work directory:

```sh
sudo ls -A $STATE/work > /tmp/voice-work-before
printf 'Hello from the voice sidecar.' | sudo -u $SIDECAR_USER /usr/bin/env -i HOME=$STATE/work \
  $PYTHON -I $PIPER_DIR/piper --model $PIPER_DIR/voice.onnx | wc -c
sudo ls -A $STATE/work | diff /tmp/voice-work-before -   # prints nothing
```

Then one `say` from the running job, with bob's reachy capability stopped (the
sidecar serves one connection at a time). Run this as bob's account; it prints
the health line:

```sh
sudo -u $AGENT_USER $PYTHON -I -c '
import json, socket, sys
s = socket.socket(socket.AF_UNIX)
s.connect(sys.argv[1])
for command, args in (
    ("configure", {"protocol": "reachy-voice/2", "profile": "voice", "wakeName": "jarvis", "generation": 1, "capture": False}),
    ("say", {"text": "Hello from the voice sidecar.", "playbackId": "host-check"}),
):
    s.sendall((json.dumps({"command": command, "args": args}) + "\n").encode())
s.shutdown(socket.SHUT_WR)
print(s.recv(65536).decode().strip())
' $STATE/run/voice.sock
```

It must be heard on the speakerphone (the session's default output device),
not another output. While it plays, `sudo ls -A $STATE/work | diff
/tmp/voice-work-before -` prints nothing (no new entry); afterwards `sudo grep -c say.spoken $STATE/log/sidecar.log` counts it.

**Decommission.** When the launcher is retired, remove its grant in the sidecar
account (a grant keyed to the requirement or the identifier, not to a
cdhash, would outlive the binary it was made for):

```sh
sudo launchctl asuser $SIDECAR_UID sudo -u $SIDECAR_USER /usr/bin/tccutil reset Microphone dev.tps.reachy-voice.launcher
```

## 8. The release-host check (manual prerequisite)

Scratch cleanup runs as bob (`rmSync(base, { recursive: true, force: true })`),
without sudo. P4 grants bob inherited cleanup ACLs on its scratch directory;
bob's OS permissions still apply outside scratch.

No CI workflow runs this (the hosted macOS job runs the launcher's tests, not
this check, which needs bob's account session on this host). Run
it on this host, from the reviewed checkout, before the sidecar ships, in bob's
account session ($AGENT_USER logged in, with its own HOME; never as root and
never from the admin shell). **Stop bob's reachy capability first**: [P9] speaks
to the sidecar, which serves one connection at a time, and a link that is still
up consumes the answer. The admin shell's variables do not carry over: set
`REPO` again in this session. The interpreter is pinned to `/usr/bin/python3 -I`,
as in step 2's sudoers rule. Name the agent — the account comes from the deployment record (step 4), and the
credential files are derived from the agent's own `bob.yaml`:

```sh
# in bob's own session ($AGENT_USER), not the admin shell
REPO=<the reviewed bob checkout, readable by this account>
cd "$REPO"
BOB_ISOLATION_AGENT=<the agent's name> \
bun run check:reachy-isolation
```

It runs `test/capabilities/reachy/isolation.test.ts` with
`BOB_REQUIRE_ISOLATION_PROOFS=1`, with a minimal environment: PATH is pinned
(`/usr/bin:/bin:/usr/sbin:/sbin`; wherever a proof calls `sudo`, `id` or
`sandbox-exec`, it calls it by absolute path), and HOME is bob's home as the OS account
database records it (`id -P`), never the inherited one. It refuses to start
as root, when the inherited HOME differs from the running account's home, or
when `BOB_REACHY_VOICE_DIR` or `BOB_ISOLATION_AGENTS_ROOT` is set. Every proof
that reads bob's tree FAILS unless the deployment record (step 4) is trusted,
names a non-root account, and that account is the one running (same uid in the
account database); the agents root is `<that account's home>/agents`. It requires all nine pinned proofs to pass:
[P1]/[P3] deny-default confinement, as this user and as `jarvis-sidecar`: the
probed operations are each denied — TCP connects (IPv4, IPv6), a UDP send,
connects to mDNS and to another UNIX socket, a forked child's TCP connect, an exec of
`/usr/bin/true`, the probed mach service lookups, the microphone (the proof asks
the sandbox and opens none), and a file read and a write
outside the sidecar's directories (the profile allows fork and its named exec
paths, so a child is not itself denied; its network call is) — each probed denial shown
to succeed unconfined — as THIS user, since the sudo rule allows no
unconfined probe; of the mach names only those count that can be looked up
unconfined, and at least two must be; with a scratch listener and a fixture file in the place of the
speech-to-text job's socket and model, a connect and a read work, and moving or
removing that socket is denied; [P2]/[P4] the real sidecar's handshake and `say` over the
authorized socket with no speech artifact left in the work directory — [P4] as `jarvis-sidecar` on a SCRATCH
socket with the deployed mode and group (0660, `jarvis-voice`), with an
outsider refused; [P5] #180 S1's key-read proof
on fixtures; [P6] the same on bob's active credentials: every key or token
file the agent's `bob.yaml` names must be an ABSOLUTE path (or `~/`; a relative
one fails the proof, since the capability opens it against its own working
directory) and must EXIST, as must bob's admin-password path (a missing one
fails the proof), and those plus whichever provider stores exist
are each a regular file, 0600, owned by the agent, and refused to the sidecar user — this
process only `stat`s them, and the sidecar user's attempt only opens; [P7] the
installed files at the pinned install root match the checkout, the installed
Piper entry equals `piper-entry.py`, the installed wheels (piper-tts,
sounddevice, pymicro-wakeword and their dependencies) are the pinned set, and each
file in `lib` for which a `RECORD` gives a hash matches it (step 3 names the exception
for bytecode), the PortAudio library sounddevice bundles matches
`portaudio.sha256`, the library and the model pymicro-wakeword bundles match
`wakeword.sha256`, the GUI-domain
plist matches `launch.py`'s derivation, led by the launcher at its pinned path
with the sha256 and the signing its record holds, and there is nothing at
`/Library/LaunchDaemons/dev.tps.reachy-voice.plist` or
`/Library/LaunchAgents/dev.tps.reachy-voice.plist` (where launchd loaded the
label is step 5's `--check`, run as root before this check; it must be green.
`--check` also reads the speech-to-text job: its plist against the derivation,
where launchd loaded it and with which command, the program's sha256 against its
record, its processor and the libraries it names, the model's sha256 against the
pinned one, and the socket's owner and mode. [P7] itself checks only that the
job's plist, program, record and model, and the microphone's record when there is
one, have trusted path chains, ACLs included); [P8] the
DEPLOYED socket at `/usr/local/var/bob/reachy-voice/run/voice.sock` is 0660
`jarvis-sidecar:jarvis-voice` in a 0750 directory of that owner and group, and
an outsider's connect is refused; [P9] the socket the agent's `bob.yaml` names
(`reachy.socket`) completes the `reachy-voice/2` handshake as bob's own account.
Its first line is judged by bob's mouth check. The ears check is reported apart,
and [P9] requires it to be empty. It fails by name when nothing accepts the
connect, when no line arrives within the limit, or when the reply is not a
`reachy-voice/2` health line or fails the mouth check. **A proof that is skipped, fails or is
missing fails the check.**

## 9. The listening test on the real device

Before bob may accept `voice.capture: true`, one person checks the listening
sidecar on the real speakerphone once: the ears start listening, the wake name
is heard with the question, also after a pause, a minute of talk without the
name gives no transcript that holds it, the device's own speech does not come
back as a transcript, and the mute button and the cable are reported. **The
command only shows what the sidecar reports; the person judges it with the
table below.** The transcripts are shown only on a terminal, and the command
makes no file with them. **Stop bob's reachy capability first**: the sidecar
serves one connection at a time. Run the command in bob's own session, as in
step 8, from a built checkout:

```sh
export PATH=/path/to/bun:$PATH     # only to build
bun run build
node scripts/reachy-listening-test.mjs --socket "$SOCKET" --wake-name "$NAME" \
  --version "$SIDECAR_VERSION" --wake-model-sha256 "$WAKE_SHA256" \
  --stt-model-sha256 "$STT_SHA256"
```

The values come from the earlier steps:

- `SOCKET` and `NAME`: `reachy.socket` and `voice.wakeName` in the agent's
  `bob.yaml`, step 6.
- `SIDECAR_VERSION`: `reachy.sidecarVersion` in that file, which must equal
  `SIDECAR_VERSION` in `sidecar/reachy-voice/sidecar.py`.
- `WAKE_SHA256`: the first field of the line for
  `pymicro_wakeword/models/hey_jarvis.tflite` in
  `sidecar/reachy-voice/wakeword.sha256`, whose files step 3 installs; the line
  holds the file's name too.
- `STT_SHA256`: the sha256 of the speech-to-text program's model, step 3's
  `STT_MODEL_SHA256`.

`--only mute,cable` runs the named exercises. When the first one is `playback`
or `long-line`, the command waits for one Enter before it, because these speak
at once. One Enter ends the exercise that runs, and the end of stdin before the
last Enter ends the run with exit 1. It prints each transcript and each playback
report, and the state of the ears when what it shows of it changes, with the
seconds since the command started. Press Enter when the text says to, and judge
each exercise by this table:

| Exercise | Passes when |
| --- | --- |
| before the first one | say something, because the line is an `error` until the microphone gives its first sound; then the last `ears:` line is `listening`, without `muted` and without `not as this test needs it` |
| `phrase` | at least 4 of 5 questions are shown after the name as they were said |
| `pause` | the name, two seconds of silence, the question: at least 2 of 3 |
| `talk` | a minute of talk without the name: no transcript with the name |
| `playback`, `long-line` | `started` and `ended` come (no `playback started`, or `playback failed`, fails the exercise), and no `heard:` from the start of the sound until ten seconds after `ended` |
| `mute` | after the first press `muted`, after the second `listening` without `muted` |
| `cable` | pulled out: `error VOICE_DEVICE_UNAVAILABLE`; back in, and after you said something: `listening` |

Once the ears are `listening`, any `ears: error` outside `cable` fails the
exercise it came in. After the last Enter the command prints `the exercises were
run; compare with the table in the RUNBOOK` and exits 0; exit 0 says only that
the exercises were run. Step 5's table says what to do for each code of an
`ears: error`. bob still accepts only `voice.capture: false`.

## The speech-to-text program

`stt.c` turns one utterance into text with whisper.cpp, on the CPU. Step 3
installs it with its model, and step 5 its job.

Building it needs cmake, the Command Line Tools and, for whisper.cpp's source,
the network. `commit` is the whisper.cpp commit, which the script fixes. The same tools give
the same sha256 in another folder; another version of the compiler, the linker
or the SDK can give another one. With `--source <folder>` the script takes
whisper.cpp from a clean checkout of that commit instead of the network, and
`build-stt.sh --verify <program>` checks a program that is already built.

## Third-party parts of the ears

Step 3 installs these for `ears.py`, which the sidecar loads only for a client that
asks for capture, and for the speech-to-text program. bob's repository holds none of
these files.

| Part | Source | Licence (SPDX) |
| --- | --- | --- |
| `pymicro-wakeword` 2.5.0 | [OHF-Voice/pymicro-wakeword](https://github.com/OHF-Voice/pymicro-wakeword/blob/v2.5.0/LICENSE), tag `v2.5.0`; the wheel from PyPI | `Apache-2.0` |
| `pymicro-features` 2.0.2 | [rhasspy/pymicro-features](https://github.com/rhasspy/pymicro-features/blob/v2.0.2/LICENSE), tag `v2.0.2`; the wheel from PyPI | `Apache-2.0` |
| The wake word model "Hey Jarvis" by Kevin Ahrendt, for [microWakeWord](https://github.com/kahrendt/microWakeWord) | `hey_jarvis.tflite` in pymicro-wakeword's wheel, the same bytes as `models/v2/hey_jarvis.tflite` in [esphome/micro-wake-word-models](https://github.com/esphome/micro-wake-word-models#license) | `Apache-2.0` |
| TensorFlow Lite's C library 2.17.1 | `libtensorflowlite_c.dylib` in pymicro-wakeword's wheel, which takes it from [tphakala/tflite_c](https://github.com/tphakala/tflite_c); its source is [tensorflow/tensorflow](https://github.com/tensorflow/tensorflow/blob/v2.17.1/LICENSE), tag `v2.17.1` | `Apache-2.0` |
| Silero's voice activity model, `v4.0` | [snakers4/silero-vad](https://github.com/snakers4/silero-vad/blob/915dd3d639b8333a52e001af095f87c5b7f1e0ac/LICENSE), by the commit in step 3 | `MIT` |
| whisper.cpp, built into the speech-to-text program | [ggml-org/whisper.cpp](https://github.com/ggml-org/whisper.cpp/blob/5eaee0cc9024eb9e9a99469199920c8b7f5cb9ec/LICENSE), by the commit in `build-stt.sh` | `MIT` |
| The speech-to-text model `small.en` of OpenAI's Whisper, in whisper.cpp's format | `ggml-small.en.bin` in [ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp) on Hugging Face, by the commit in step 3 | `MIT` |
