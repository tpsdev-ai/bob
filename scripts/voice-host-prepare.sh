#!/bin/sh
# bob#356: makes the folder that `voice-host.sh install` takes. sidecar/reachy-voice/RUNBOOK.md, step 3
#
#   sh scripts/voice-host-prepare.sh <voice>.onnx <new folder>
#
# Run it in a checkout of bob, without sudo, on a Mac with Apple's chip, macOS 15 or later, the Command
# Line Tools and cmake. <voice>.onnx.json has to be beside the voice. It needs the network. It writes into
# the new folder and, for the builds and pip, into the folders for temporary files and pip's cache.
#
# The folder has the layout of /usr/local/libexec/bob. SHA256SUMS comes last: a folder without it is not
# finished. Each pin is read from where it is: the RUNBOOK, piper-requirements.txt, the two *.sha256 files
# and build-stt.sh.
# shellcheck disable=SC3040 # macOS's /bin/sh has pipefail, and a shell without it stops here
set -euo pipefail
umask 022
export LC_ALL=C

stop() {
  echo "Stopped: $*" >&2
  exit 1
}
python() {
  /usr/bin/env -i DEVELOPER_DIR=/Library/Developer/CommandLineTools /usr/bin/python3 -I "$@"
}

[ $# = 2 ] || stop "use voice-host-prepare.sh <voice>.onnx <new folder>."
me=$(id -u) || me=
case $me in
  0) stop "run this without sudo." ;;
  '' | *[!0-9]*) stop "macOS does not say who runs this: run it again." ;;
esac
# pip takes the wheels for the platform that it is told, whatever this Mac's is.
{ chip=$(uname -m) && version=$(sw_vers -productVersion); } || version=
version=${version%%.*}
case $version in '' | *[!0-9]*) stop "macOS does not say which chip and which version this Mac has: run this again." ;; esac
if [ "$chip" != arm64 ] || [ "$version" -lt 15 ]; then stop "this needs a Mac with Apple's chip and macOS 15 or later."; fi
command -v cmake >/dev/null || stop "cmake is missing: run this on a Mac that has it, and copy the folder."
voice=$1
if [ ! -f "$voice" ] || [ ! -f "$voice.json" ]; then stop "$voice and $voice.json have to be files."; fi
from=$(dirname -- "$0")
from=$(CDPATH='' cd -- "$from/../sidecar/reachy-voice" && pwd -P)
mkdir -- "$2" || stop "$2 cannot be made: give the path of a folder that is not there yet."
folder=$(CDPATH='' cd -- "$2" && pwd -P)
mkdir "$folder/reachy-voice" "$folder/piper" "$folder/piper/models" "$folder/stt"
again="Run this again with another new folder."

echo "The sidecar's files and the launcher"
for file in sidecar.py ears.py microphone.py reachy-voice.sb reachy-stt.sb proof.py egress-probe.py launch.py; do
  cp "$from/$file" "$folder/reachy-voice/"
done
built=$(sh "$from/build-voice-launcher.sh" "$folder/voice-launcher") ||
  stop "the launcher could not be built: see the line above."
echo "$built"
sum=$(echo "$built" | sed -n 's/^sha256=//p') || sum=
case $sum in *[!0-9a-f]*) sum= ;; esac
[ ${#sum} = 64 ] || stop "the launcher's build did not give one line with its sha256. $again"
printf 'mode=adhoc\nsha256=%s\n' "$sum" >"$folder/reachy-voice/voice-launcher.record"
cp "$from/piper-entry.py" "$folder/piper/piper"
cp -- "$voice" "$folder/piper/voice.onnx"
cp -- "$voice.json" "$folder/piper/voice.onnx.json"

# Writes the plist $1 from what launch.py prints for the words after it.
plist() {
  to=$folder/reachy-voice/$1.plist
  shift
  { python "$folder/reachy-voice/launch.py" "$@" >"$to" && plutil -convert xml1 "$to"; } ||
    stop "the plists could not be made: see the line above."
}
plist dev.tps.reachy-voice --voice "$folder/piper/voice.onnx"
plist dev.tps.reachy-stt --stt

echo "Piper and the wake word, from the pinned wheels"
DEVELOPER_DIR=/Library/Developer/CommandLineTools /usr/bin/python3 -I -m pip install \
  --disable-pip-version-check --no-deps --only-binary=:all: --require-hashes --platform macosx_15_0_arm64 \
  --no-compile --target "$folder/piper/lib" -r "$from/piper-requirements.txt" || stop "pip could not install the pinned wheels. $again"
# Whether the record $1 is, byte for byte, what shasum prints for the files after it.
pinned() (
  record=$1
  shift
  cd "$folder/piper/lib" && sums=$(shasum -a 256 "$@") && printf '%s\n' "$sums" | cmp -s - "$record"
)
pinned "$from/portaudio.sha256" _sounddevice_data/portaudio-binaries/libportaudio.dylib ||
  stop "the PortAudio library is not confirmed as the one in portaudio.sha256. Do not use this folder."
pinned "$from/wakeword.sha256" pymicro_wakeword/lib/libtensorflowlite_c.dylib \
  pymicro_wakeword/models/hey_jarvis.tflite ||
  stop "the wake word's library and model are not confirmed as the ones in wakeword.sha256. Do not use this folder."

echo "The speech-to-text program, built from source"
sh "$from/build-stt.sh" "$folder/stt/reachy-stt" >"$folder/stt/reachy-stt.record" ||
  stop "the speech-to-text program could not be built: see the line above."
cat "$folder/stt/reachy-stt.record"

# Sets `pin`, the value that the RUNBOOK has for the name $1.
pin() {
  pin=$(sed -n "s/^$1=\([0-9a-f]*\)\$/\1/p" "$from/RUNBOOK.md") || stop "the RUNBOOK cannot be read: see the line above. $again"
  case $pin in '' | *[!0-9a-f]*) stop "the RUNBOOK does not have one line $1=." ;; esac
}
# Fetches the address $3 into the file $1, which has to have the sha256 that the RUNBOOK names $2.
fetch() {
  echo "$3"
  curl -fsSL --retry 3 -o "$folder/$1" "$3" || stop "this could not be fetched. $again"
  pin "$2"
  sum=$(shasum -a 256 <"$folder/$1") || stop "$1 cannot be read: see the line above. $again"
  [ "$sum" = "$pin  -" ] || stop "$1 is not the file with the RUNBOOK's $2. $again"
}
pin SILERO_COMMIT
fetch piper/models/silero_vad.onnx SILERO_SHA256 \
  "https://raw.githubusercontent.com/snakers4/silero-vad/$pin/files/silero_vad.onnx"
pin STT_MODEL_COMMIT
fetch stt/ggml-small.en.bin STT_MODEL_SHA256 \
  "https://huggingface.co/ggerganov/whisper.cpp/resolve/$pin/ggml-small.en.bin"

# The same list as in voice-host.sh, which refuses links and empty folders.
odd=$(find "$folder" ! -type f ! -type d -o -type d -empty) || stop "the folder cannot be read: see the line above. $again"
[ -z "$odd" ] || stop "these are no files: $odd"
sums=$(cd "$folder" && find . -type f ! -path ./SHA256SUMS -print0 | sort -z | xargs -0 shasum -a 256) ||
  stop "the folder's files cannot be listed: see the line above. $again"
printf '%s\n' "$sums" >"$folder/SHA256SUMS"
sum=$(shasum -a 256 <"$folder/SHA256SUMS")
echo "Ready: copy $folder to the sidecar's Mac. There, an administrator types:"
echo "  sudo sh voice-host.sh install <the folder's whole path there> ${sum%% *}"
