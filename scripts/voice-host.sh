#!/bin/sh
# bob#356: puts the listening voice sidecar on its Mac. sidecar/reachy-voice/RUNBOOK.md, steps 3 to 5
#
#   sudo sh voice-host.sh install <folder> <sha256 of its SHA256SUMS>
#   sudo sh voice-host.sh start
#   sudo sh voice-host.sh back
#
# `install` takes the folder that voice-host-prepare.sh made. The first one keeps the version that it finds in
# place in $KEPT, until `back`; a later one replaces the new version only. `start` loads the two jobs, once the
# sidecar's account has logged in at the screen. `back` puts the kept version back. Each can be typed again
# after a cut run, and one runs at a time. Three names say how far a run came:
#   $KEPT.cut  what is in place, if anything, is the version from before
#   $KEPT      that version is kept in there; what is in place, if anything, is new
#   $MIXED     an `install` or a `back` is not finished, or the check at the end refused. Parts of two new
#              versions can be in place, and `start` stops
# shellcheck disable=SC3040 # macOS's /bin/sh has pipefail, and a shell without it stops here
set -euo pipefail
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

# Whether there is something at the path $1, a link that leads nowhere too. Where macOS does not say it, the
# script stops: what it cannot see can be the version from before.
there() {
  if seen=$(stat "$1" 2>&1); then return 0; fi
  case $seen in *": No such file or directory") return 1 ;; esac
  stop "macOS does not say whether $1 is there ($seen): restart this Mac, and type the same command again."
}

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
# Whether that line only says that jobs are not loaded, and names $1 and $2, where they are given.
not_loaded() {
  case $answer in "launch.py --check: LAUNCH_NOT_LOADED: "*"${1:-}"*"${2:-}"*) ;; *) return 1 ;; esac
}
# Stops with $1, what is wrong with the new version, or with the check's last line.
refused() {
  stop "the new version is in place, but ${1:-its check is not green (${answer:-no answer})}: type the install command again, or: sudo sh voice-host.sh back"
}

# Whether launchd has $1, a job <domain>/<label> or a login's gui/<uid>. No clear answer stops the script. The
# numbers are launch.py's NOT_LOADED and NO_GUI_SESSION.
loaded() {
  rc=0
  launchctl print "$1" >/dev/null 2>&1 || rc=$?
  case $rc:$1 in
    0:*) ;;
    112:* | 113:* | 125:gui/*) return 1 ;;
    *) stop "macOS does not say whether $1 is loaded ($rc): restart this Mac, and type the same command again." ;;
  esac
}
# Whether $1, what `launchctl print` says of a job, says that the job runs.
runs() { case $1 in *"$BREAK"[[:space:]]"state = running$BREAK"*) ;; *) return 1 ;; esac; }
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
  rc=0
  uid=$(id -u "$WHO" 2>&1) || rc=$?
  case $rc:$uid in
    *": no such user")
      # `id` says that also when it cannot reach the directory; dscl tells the two apart.
      uid=$(dscl . -read "/Users/$WHO" UniqueID 2>&1) || rc=$?
      case $uid in *eDSRecordNotFound*) stop "there is no account $WHO: do steps 1 and 2 of the RUNBOOK first." ;; esac
      ;;
  esac
  case $rc:$uid in
    0: | 0:*[!0-9]* | [!0]*) stop "macOS does not say whether there is an account $WHO (${uid:-no answer}): restart this Mac, and type the same command again." ;;
  esac
  for path in / /usr /usr/local /usr/local/libexec "$BOB" /usr/local/var /usr/local/var/bob "$STATE" /Library \
    "$DAEMONS"; do
    there "$path" || continue
    loose=$(find "$path" -maxdepth 0 \( ! -user root -o -perm +022 -o -acl -o -type l \)) ||
      stop "macOS does not say who may change $path: $MAKER"
    [ -z "$loose" ] || stop "$path is not root's, is a link, has an access list or can be written by others: $MAKER"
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
  sum=$(shasum -a 256 <"$COPY/SHA256SUMS") || stop "the folder's SHA256SUMS cannot be read (see the line above): $MAKER $SAME"
  [ "$sum" = "$2  -" ] ||
    stop "the folder's SHA256SUMS is not the one with the sha256 that you typed: compare it, and type the command again. $SAME"
  (cd "$COPY" && list >"$NEW/sums") ||
    stop "the copy's files cannot be listed (see the line above): type the same command again. $SAME"
  rc=0
  diff "$NEW/sums" "$COPY/SHA256SUMS" >"$NEW/diff" || rc=$?
  case $rc in
    0) ;;
    1)
      first=$(sed -n '2s/^[<>] [^ ]*  //p' "$NEW/diff" | tr -cd '[:print:]')
      stop "$first was changed, added or taken away after SHA256SUMS was made: copy the folder to this Mac again. $SAME"
      ;;
    *) stop "the copy cannot be compared with SHA256SUMS (see the line above): type the same command again. $SAME" ;;
  esac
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
# The record of bob's account: when there is none, or an empty one, the group's other member. Then the sidecar's
# own folders.
state() {
  agent=
  if there "$STATE/agent-user"; then
    agent=$(cat "$STATE/agent-user") || stop "$STATE/agent-user cannot be read: restart this Mac, and type the same command again. $SAME"
  fi
  if [ -z "$agent" ]; then
    rc=0
    members=$(dscl . -read "/Groups/$GROUP" GroupMembership 2>&1) || rc=$?
    case $rc:$members in
      "0:GroupMembership:"*) members=${members#GroupMembership:} ;;
      "0:No such key: GroupMembership") members= ;;
      *eDSRecordNotFound*) stop "there is no group $GROUP: do the three lines with dseditgroup in step 1 of the RUNBOOK first. $SAME" ;;
      *)
        members=${members##*"$BREAK"}
        stop "macOS does not say who is in the group $GROUP (${members:-no answer}): restart this Mac, and type the same command again. $SAME"
        ;;
    esac
    sidecar=
    set -f
    for name in $members; do
      if [ "$name" = "$WHO" ]; then sidecar="$sidecar $name"; else agent="$agent $name"; fi
    done
    set +f
    found=$(printf '%s' "$sidecar$agent" | tr -cd '[:print:]')
    [ "$sidecar" = " $WHO" ] || agent=
    case ${agent# } in
      '' | *' '*) stop "in the group $GROUP macOS has:${found:- nobody}. It has to have $WHO and bob's account, and nobody else: correct the group, and type the same command again. $SAME" ;;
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

# Keeps the version from before: its job's plist and its two folders. Once $KEPT has its name, no `install`
# changes what is in there. $MIXED is there from just before that until `install` is through.
keep() {
  if ! there "$KEPT"; then
    mkdir -p "$KEPT.cut"
    unload "system/$VOICE"
    for path in "$DAEMONS/$VOICE.plist" "$BOB/reachy-voice" "$BOB/piper"; do
      if there "$path"; then mv "$path" "$KEPT.cut/"; fi
    done
  fi
  : >"$MIXED"
  there "$KEPT" || mv "$KEPT.cut" "$KEPT"
}
install() {
  folder=$1
  case $folder in /*) ;; *) stop "give the whole path of the folder, from / on." ;; esac
  [ -d "$folder" ] || stop "macOS shows no folder $folder: type the command again with the right path."
  ready
  mkdir -p "$BOB" "$STATE"
  echo "Copying and checking the folder"
  take "$folder" "$2"
  { same_job "$VOICE" --voice "$COPY/piper/voice.onnx" && same_job "$STT" --stt; } ||
    stop "it is not confirmed that the folder's launch.py makes the folder's plists on this Mac: $MAKER $SAME"
  microphone
  state

  keep
  unload "gui/$uid/$VOICE"
  unload "gui/$uid/$STT"
  mkdir "$NEW/old"
  for part in piper stt voice-launcher reachy-voice; do
    if there "$BOB/$part"; then mv "$BOB/$part" "$NEW/old/"; fi
    mv "$COPY/$part" "$BOB/$part"
  done
  # The check says last that jobs are not loaded, so nothing else is wrong then. It has to name both.
  if check; then refused "its two jobs are loaded, and they should not be yet"; fi
  not_loaded "$VOICE" "$STT" || refused
  rm "$MIXED"
  echo "Installed. When $WHO is logged in at this Mac's screen, type: sudo sh voice-host.sh start"
}

start() {
  ready
  if ! there "$KEPT" || there "$MIXED"; then
    stop "there is no new version in place, or the last install or back is not finished: type the install command first."
  fi
  if ! check; then
    not_loaded || refused
    loaded "gui/$uid" ||
      stop "macOS shows no login of $WHO at the screen: log it in there, and then type the same command again."
    missing=$answer
    for label in "$VOICE" "$STT"; do
      case $missing in
        *"$label"*)
          # macOS 27 loads no job file whose path begins with /usr/local/lib. This is the same file by its other name.
          launchctl bootstrap "gui/$uid" "/System/Volumes/Data$BOB/reachy-voice/$label.plist" ||
            stop "macOS says that it did not load $label (see the line above): log $WHO out and in again, and type the same command again."
          ;;
      esac
    done
    check || refused
  fi
  # The check reads what launchd has loaded, not whether the sidecar stays.
  sleep 5
  now=$(launchctl print "gui/$uid/$VOICE") ||
    stop "macOS does not say whether the sidecar runs (see the line above): type the same command again."
  if ! runs "$now"; then
    last=$(sudo -u "$WHO" sh -c '[ ! -f "$1" ] || tail -c 400 "$1"' sh "$STATE/log/sidecar.log" | tail -n 1 | tr -cd '[:print:]') || last=
    stop "five seconds later the sidecar does not run, and the end of its log, as far as it can be read and printed, is \"$last\": $MAKER"
  fi
  echo "Started: both jobs are loaded, and their check is green. Go on with step 7 of the RUNBOOK."
}

back() {
  ready
  if there "$KEPT"; then
    unload "gui/$uid/$VOICE"
    unload "gui/$uid/$STT"
    rm -rf "$NEW"
    mkdir -m 700 "$NEW"
    : >"$MIXED"
    for part in reachy-voice voice-launcher stt piper; do
      if there "$BOB/$part"; then mv "$BOB/$part" "$NEW/"; fi
    done
    # The sidecar's account owns that folder, so what it put there can refuse to go. The version from before does not use it.
    rm -f "$STATE/run/stt.sock" 2>/dev/null || :
    mv "$KEPT" "$KEPT.cut"
  fi
  there "$KEPT.cut" || stop "there is nothing to put back: no new version is in place."
  for part in piper reachy-voice; do
    if there "$KEPT.cut/$part"; then mv "$KEPT.cut/$part" "$BOB/"; fi
  done
  if there "$KEPT.cut/$VOICE.plist"; then mv "$KEPT.cut/$VOICE.plist" "$DAEMONS/"; fi
  if there "$DAEMONS/$VOICE.plist" && ! loaded "system/$VOICE"; then
    { launchctl bootstrap system "$DAEMONS/$VOICE.plist" && loaded "system/$VOICE"; } ||
      stop "the version from before is back, but its job is not confirmed as loaded: restart this Mac, and type the same command again."
  fi
  rm -f "$MIXED"
  rmdir "$KEPT.cut"
  echo "Back: the new version and its two jobs are out, and the version from before is in place, if there was one."
}

me=$(id -u) || me=
case $me in
  0) ;;
  '' | *[!0-9]*) stop "macOS does not say who runs this: restart this Mac, and type the same command again." ;;
  *) stop "run this with sudo." ;;
esac
# One run at a time: `install` and `back` move the same folders, `start` loads the jobs from them, and each of the
# three removes $NEW at its end. macOS drops the lock when this run and the last program that it started have ended,
# however they end. Only root can open that folder, so nobody else can hold it.
exec 9</var/root
rc=0
lockf -s -t 0 9 || rc=$?
case $rc in
  0) ;;
  75) stop "another install, start or back is still at work on this Mac: wait until it has ended, and type the same command again." ;;
  *) stop "macOS does not say whether another install, start or back is at work ($rc): restart this Mac, and type the same command again." ;;
esac
case ${1:-}:$# in
  install:3) install "$2" "$3" ;;
  start:1) start ;;
  back:1) back ;;
  *) stop "use install <folder> <sha256>, start, or back." ;;
esac
