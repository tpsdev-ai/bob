#!/bin/sh
# Build, sign and fingerprint the voice-launcher (bob#356 V2b, slice 1a).
#
#   sidecar/reachy-voice/build-voice-launcher.sh <absolute output path>
#
# Compiles voice-launcher.c with the Xcode command-line tools, embeds
# voice-launcher-Info.plist as its __TEXT,__info_plist section, signs it AD-HOC
# with the hardened runtime, the fixed identifier and the audio-input
# entitlement, verifies what it signed, and prints:
#
#   identifier=dev.tps.reachy-voice.launcher
#   cdhash=<the code directory hash the microphone grant is pinned to>
#   sha256=<the file's sha256, written to the launcher record at install>
#
# It refuses (exit 1, a fixed code on stderr, no output file) when the plist
# lacks NSMicrophoneUsageDescription or names another identifier, when the
# signed binary does not carry them, the runtime flag or the entitlement, and
# when the output path already exists. An ad-hoc grant is pinned to the code
# hash: every rebuild needs a TCC reset and fresh consent (RUNBOOK step 5).
set -eu
umask 022

IDENTIFIER=dev.tps.reachy-voice.launcher
ENTITLEMENT=com.apple.security.device.audio-input

refuse() {
	printf 'build-voice-launcher: %s\n' "$1" >&2
	exit 1
}

[ $# -eq 1 ] || {
	printf 'usage: build-voice-launcher.sh <absolute output path>\n' >&2
	exit 2
}
OUT=$1
case $OUT in
/*) ;;
*) refuse "BUILD_OUTPUT_NOT_ABSOLUTE" ;;
esac
{ [ -e "$OUT" ] || [ -L "$OUT" ]; } && refuse "BUILD_OUTPUT_EXISTS"

HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
SOURCE=$HERE/voice-launcher.c
INFO=$HERE/voice-launcher-Info.plist
ENTITLEMENTS=$HERE/voice-launcher.entitlements

# The usage string and the identifier, in the plist that gets embedded.
usage=$(/usr/bin/plutil -extract NSMicrophoneUsageDescription raw -o - "$INFO" 2>/dev/null) ||
	refuse "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"
[ -n "$usage" ] || refuse "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"
named=$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$INFO" 2>/dev/null) ||
	refuse "BUILD_IDENTIFIER_MISMATCH"
[ "$named" = "$IDENTIFIER" ] || refuse "BUILD_IDENTIFIER_MISMATCH"

WORK=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/voice-launcher.XXXXXX")
trap '/bin/rm -rf "$WORK"' EXIT HUP INT TERM
BINARY=$WORK/voice-launcher

/usr/bin/xcrun clang -std=c11 -O2 -Wall -Wextra -Wpedantic -Werror \
	-o "$BINARY" "$SOURCE" \
	-Wl,-sectcreate,__TEXT,__info_plist,"$INFO"
/usr/bin/codesign --sign - --options runtime --identifier "$IDENTIFIER" \
	--entitlements "$ENTITLEMENTS" --force "$BINARY"
/usr/bin/codesign --verify --strict "$BINARY" || refuse "BUILD_SIGNATURE_INVALID"

# Re-read what was signed: the identifier, ad-hoc with the hardened runtime,
# the entitlement, and the usage string in the embedded section itself.
details=$(/usr/bin/codesign -d --verbose=4 "$BINARY" 2>&1)
printf '%s\n' "$details" | /usr/bin/grep -qx "Identifier=$IDENTIFIER" || refuse "BUILD_IDENTIFIER_MISMATCH"
printf '%s\n' "$details" | /usr/bin/grep -Eq '^CodeDirectory .*flags=0x[0-9a-f]+\(adhoc,runtime\)' ||
	refuse "BUILD_NOT_ADHOC_RUNTIME"
/usr/bin/codesign -d --entitlements - --xml "$BINARY" 2>/dev/null >"$WORK/entitlements.plist"
granted=$(/usr/bin/plutil -extract "$(printf '%s' "$ENTITLEMENT" | /usr/bin/sed 's/\./\\./g')" raw -o - \
	"$WORK/entitlements.plist" 2>/dev/null) || refuse "BUILD_NO_AUDIO_INPUT_ENTITLEMENT"
[ "$granted" = "true" ] || refuse "BUILD_NO_AUDIO_INPUT_ENTITLEMENT"
/usr/bin/xcrun segedit "$BINARY" -extract __TEXT __info_plist "$WORK/embedded.plist"
embedded=$(/usr/bin/plutil -extract NSMicrophoneUsageDescription raw -o - "$WORK/embedded.plist" 2>/dev/null) ||
	refuse "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"
[ "$embedded" = "$usage" ] || refuse "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"

cdhash=$(printf '%s\n' "$details" | /usr/bin/sed -n 's/^CDHash=//p')
sha256=$(/usr/bin/shasum -a 256 "$BINARY" | /usr/bin/cut -d ' ' -f 1)
[ -n "$cdhash" ] && [ -n "$sha256" ] || refuse "BUILD_NO_FINGERPRINT"
/bin/mv "$BINARY" "$OUT"
printf 'identifier=%s\ncdhash=%s\nsha256=%s\n' "$IDENTIFIER" "$cdhash" "$sha256"
