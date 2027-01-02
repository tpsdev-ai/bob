#!/bin/sh
# bob#356: puts the listening voice sidecar on its Mac. sidecar/reachy-voice/RUNBOOK.md, steps 3 to 5
#
#   sudo sh voice-host.sh install <folder> <sha256 of its SHA256SUMS>
#   sudo sh voice-host.sh start
#   sudo sh voice-host.sh back
#
# `install` takes the folder that voice-host-prepare.sh made, and keeps the version that is there in $KEPT.
# `start` loads the two jobs, once the sidecar's account has logged in at the screen. `back` puts the kept
# version back. Each can be typed again after a cut run. Three names say how far a run came:
#   $KEPT.cut  what is in place, if anything, is the version from before
#   $KEPT      that version is kept; what is in place, if anything, is the new one
#   $MIXED     and that one is not in place as a whole
set -eu
umask 022
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
export LC_ALL=C
cd /

BOB=/usr/local/libexec/bob
NEW=$BOB/new
COPY=$NEW/copy
KEPT=$BOB/v1
MIXED=$BOB/mixed
STATE=/usr/local/var/bob/reachy-voice
DAEMONS=/Library/LaunchDaemons
VOICE=dev.tps.reachy-voice
STT=dev.tps.reachy-stt
WHO=jarvis-sidecar
GROUP=jarvis-voice
SAME="What was in place still is, and runs as it did."
MAKER="send this line to the person who made the folder."
BREAK='
'

said=
looked=
stop() {
  said=1
  echo "Stopped: $*" >&2
  exit 1
}
ended() {
  [ "$1" = 0 ] || [ "$said" ] || echo "Stopped: a step failed (see the line above), so type the same command again." >&2
  # No run uses what another one left in there.
  [ -z "$looked" ] || rm -rf "$NEW"
}
trap 'ended $?' EXIT

python() {
  /usr/bin/env -i DEVELOPER_DIR=/Library/Developer/CommandLineTools /usr/bin/python3 -I "$@"
}
# Sets `answer`, the last line of what `launch.py --check` says, and fails when it is not green.
check() {
  green=0
  answer=$(python "$BOB/reachy-voice/launch.py" --check 2>&1) || green=1
  answer=${answer##*"$BREAK"}
  return "$green"
}
not_loaded() { case $answer in "launch.py --check: LAUNCH_NOT_LOADED: "*) ;; *) return 1 ;; esac; }
refused() {
  stop "the new version is in place, but its check refuses it ($answer): type the install command again, or: sudo sh voice-host.sh back"
}

# Whether launchd has the job $1, <domain>/<label>. No clear answer stops the script. The numbers are
# launch.py's NOT_LOADED and NO_GUI_SESSION.
loaded() {
  rc=0
  launchctl print "$1" >/dev/null 2>&1 || rc=$?
  case $rc:$1 in
    0:*) ;;
    112:* | 113:* | 125:gui/*) return 1 ;;
    *) stop "macOS does not say whether $1 is loaded ($rc): restart this Mac, and type the same command again." ;;
  esac
}
unload() {
  if ! loaded "$1"; then return; fi
  # It can say that the job is still ending. What counts is whether the job goes.
  launchctl bootout "$1" 2>/dev/null || :
  tries=0
  while loaded "$1"; do
    tries=$((tries + 1))
    [ "$tries" -le 30 ] || stop "$1 does not end: restart this Mac, and type the same command again."
    sleep 1
  done
}

# The account from step 1 of the RUNBOOK. Then the folders that hold what root starts here, and the ones above
# them, each before the ones in it: only root may change them. Those below /usr/local that are not there yet
# are made by `install`.
ready() {
  uid=$(id -u "$WHO" 2>/dev/null) || stop "there is no account $WHO: do steps 1 and 2 of the RUNBOOK first."
  for path in / /usr /usr/local /usr/local/libexec "$BOB" /usr/local/var /usr/local/var/bob "$STATE" /Library \
    "$DAEMONS"; do
    if [ ! -e "$path" ] && [ ! -L "$path" ]; then continue; fi
    loose=$(find "$path" -maxdepth 0 \( ! -user root -o -perm +022 -o -acl -o -type l \)) ||
      stop "macOS does not say who may change $path: $MAKER"
    [ -z "$loose" ] || stop "not only root may change $path: $MAKER"
  done
  looked=1
}

# The sums of all files but SHA256SUMS in the folder in which it runs, as voice-host-prepare.sh writes them.
list() { find . -type f ! -path ./SHA256SUMS -print0 | sort -z | xargs -0 shasum -a 256; }
# Copies the folder $1 to where only root can change it, and looks at the copy only: whoever owns the folder can
# change it at any time. Nothing of the copy is started before this function ends.
take() {
  rm -rf "$NEW"
  mkdir -m 700 "$NEW" "$COPY"
  cp -RP "$1/." "$COPY" || stop "the folder could not be copied (see the line above): $MAKER $SAME"
  odd=$(find "$COPY" ! -type f ! -type d -o -type d -empty) || stop "the copy cannot be read: $MAKER $SAME"
  [ -z "$odd" ] || stop "the folder has a link, an empty folder or another thing that is no file: $MAKER $SAME"
  [ "$(shasum -a 256 <"$COPY/SHA256SUMS")" = "$2  -" ] ||
    stop "the folder's SHA256SUMS is not the one with the sha256 that you typed: compare it, and type the command again. $SAME"
  if ! { (cd "$COPY" && list >"$NEW/sums") && cmp -s "$NEW/sums" "$COPY/SHA256SUMS"; }; then
    first=$(diff "$NEW/sums" "$COPY/SHA256SUMS" | sed -n '2s/^[<>] [^ ]*  //p' | tr -cd '[:print:]') || first=
    stop "$first was changed, added or taken away after SHA256SUMS was made: copy the folder to this Mac again. $SAME"
  fi
  xattr -cr "$COPY" # cp takes along macOS's mark on a file that came from the network
  chown -R root:wheel "$COPY"
  find "$COPY" -type d -exec chmod 755 {} +
  find "$COPY" -type f -exec chmod 644 {} +
  chmod 755 "$COPY/voice-launcher" "$COPY/stt/reachy-stt"
}

# Whether the copy's plist for the job $1 is what its launch.py makes on this Mac with the words after it.
same_job() {
  plist=$COPY/reachy-voice/$1.plist
  shift
  python "$COPY/reachy-voice/launch.py" "$@" >"$NEW/here" && plutil -convert xml1 "$NEW/here" &&
    plutil -convert xml1 -o "$NEW/there" "$plist" && cmp -s "$NEW/here" "$NEW/there"
}
# Writes the record of the one USB microphone that the sidecar can use.
microphone() {
  python "$COPY/reachy-voice/microphone.py" --list >"$NEW/microphones" ||
    stop "macOS does not list its microphones: restart this Mac, and type the same command again. $SAME"
  rc=0
  python -c '
import json, sys
found = [one for one in map(json.loads, sys.stdin.buffer) if one["usable"] and one["transport"] == "usb"]
if len(found) != 1:
    sys.exit(4 if found else 3)
with open(sys.argv[1], "wb") as record:
    record.write(found[0]["uid"].encode("utf-8") + b"\n")
print("The microphone: " + ascii(found[0]["name"]))
' "$COPY/reachy-voice/microphone.record" <"$NEW/microphones" || rc=$?
  case $rc in
    0) ;;
    3) stop "there is no USB microphone that the sidecar can use: plug the speakerphone in, and type the same command again. $SAME" ;;
    4) stop "there is more than one USB microphone: unplug all but the speakerphone, and type the same command again. $SAME" ;;
    *) stop "the list of the microphones cannot be read: $MAKER $SAME" ;;
  esac
}
# The record of bob's account, when there is none: the group's other member. Then the sidecar's own folders.
state() {
  if [ ! -s "$STATE/agent-user" ]; then
    members=$(dscl . -read "/Groups/$GROUP" GroupMembership) || members=
    agent=
    sidecar=
    set -f
    for name in ${members#GroupMembership:}; do
      if [ "$name" = "$WHO" ]; then sidecar="$sidecar $name"; else agent="$agent $name"; fi
    done
    set +f
    [ "$sidecar" = " $WHO" ] || agent=
    case ${agent# } in
      '' | *' '*) stop "the group $GROUP has to have $WHO and bob's account, and nobody else: do step 1 of the RUNBOOK again. $SAME" ;;
    esac
    echo "${agent# }" >"$NEW/agent-user"
    mv "$NEW/agent-user" "$STATE/agent-user"
  fi
  for part in work run log; do mkdir -p "$STATE/$part"; done
  chown "$WHO:staff" "$STATE/work" "$STATE/log"
  chown "$WHO:$GROUP" "$STATE/run"
  chmod 700 "$STATE/work" "$STATE/log"
  chmod 750 "$STATE/run"
}

# Keeps the version from before: its job's plist and its two folders. Once $KEPT has its name, this is done for
# good, and from then on the new version counts as not in place, until `install` is through.
keep() {
  if [ ! -e "$KEPT" ]; then
    mkdir -p "$KEPT.cut"
    unload "system/$VOICE"
    for path in "$DAEMONS/$VOICE.plist" "$BOB/reachy-voice" "$BOB/piper"; do
      [ ! -e "$path" ] || mv "$path" "$KEPT.cut/"
    done
  fi
  : >"$MIXED"
  [ -e "$KEPT" ] || mv "$KEPT.cut" "$KEPT"
}
install() {
  folder=$1
  case $folder in /*) ;; *) stop "give the whole path of the folder, from / on." ;; esac
  [ -d "$folder" ] || stop "there is no folder $folder: type the command again with the right path."
  ready
  mkdir -p "$BOB" "$STATE"
  echo "Copying and checking the folder"
  take "$folder" "$2"
  { same_job "$VOICE" --voice "$COPY/piper/voice.onnx" && same_job "$STT" --stt; } ||
    stop "the folder was made for another Python than this Mac's Command Line Tools have: $MAKER $SAME"
  microphone
  state

  keep
  unload "gui/$uid/$VOICE"
  unload "gui/$uid/$STT"
  mkdir "$NEW/old"
  for part in piper stt voice-launcher reachy-voice; do
    [ ! -e "$BOB/$part" ] || mv "$BOB/$part" "$NEW/old/"
    mv "$COPY/$part" "$BOB/$part"
  done
  # The check says last that the jobs are not loaded, so nothing else is wrong then.
  check || :
  not_loaded || refused
  rm "$MIXED"
  echo "Installed. When $WHO is logged in at this Mac's screen, type: sudo sh voice-host.sh start"
}

start() {
  ready
  { [ -e "$KEPT" ] && [ ! -e "$MIXED" ]; } || stop "the new version is not in place as a whole: type the install command first."
  if ! check; then
    not_loaded || refused
    launchctl print "gui/$uid" >/dev/null 2>&1 ||
      stop "macOS shows no login of $WHO at the screen: log it in there, and then type the same command again."
    missing=$answer
    for label in "$VOICE" "$STT"; do
      case $missing in
        *"$label"*)
          launchctl bootstrap "gui/$uid" "$BOB/reachy-voice/$label.plist" ||
            stop "macOS did not load $label (see the line above): log $WHO out and in again, and type the same command again."
          ;;
      esac
    done
    check || refused
  fi
  # The check reads what launchd has loaded, not whether the sidecar stays.
  sleep 5
  now=$(launchctl print "gui/$uid/$VOICE") || now=
  if ! printf '%s\n' "$now" | grep -qxE '[[:space:]]state = running'; then
    last=$(sudo -u "$WHO" sh -c '[ ! -f "$1" ] || tail -c 400 "$1"' sh "$STATE/log/sidecar.log" | tail -n 1 | tr -cd '[:print:]') || last=
    stop "the sidecar does not keep running, and the last line of its log is \"$last\": $MAKER"
  fi
  echo "Started: both jobs are loaded, and their check is green. Go on with step 7 of the RUNBOOK."
}

back() {
  ready
  if [ -e "$KEPT" ]; then
    unload "gui/$uid/$VOICE"
    unload "gui/$uid/$STT"
    rm -rf "$NEW"
    mkdir -m 700 "$NEW"
    : >"$MIXED"
    for part in reachy-voice voice-launcher stt piper; do
      [ ! -e "$BOB/$part" ] || mv "$BOB/$part" "$NEW/"
    done
    # The sidecar's account owns that folder, so what it put there can refuse to go. The version from before does not use it.
    rm -f "$STATE/run/stt.sock" 2>/dev/null || :
    mv "$KEPT" "$KEPT.cut"
  fi
  [ -e "$KEPT.cut" ] || stop "there is nothing to put back: no new version is in place."
  for part in piper reachy-voice; do
    [ ! -e "$KEPT.cut/$part" ] || mv "$KEPT.cut/$part" "$BOB/"
  done
  [ ! -e "$KEPT.cut/$VOICE.plist" ] || mv "$KEPT.cut/$VOICE.plist" "$DAEMONS/"
  if [ -e "$DAEMONS/$VOICE.plist" ] && ! loaded "system/$VOICE"; then
    launchctl bootstrap system "$DAEMONS/$VOICE.plist" ||
      stop "the version from before is back, but its job did not start (see the line above): restart this Mac."
  fi
  rm -f "$MIXED"
  rmdir "$KEPT.cut"
  echo "Back: the new version and its two jobs are out, and the version from before is in place, if there was one."
}

[ "$(id -u)" = 0 ] || stop "run this with sudo."
case ${1:-}:$# in
  install:3) install "$2" "$3" ;;
  start:1) start ;;
  back:1) back ;;
  *) stop "use install <folder> <sha256>, start, or back." ;;
esac
