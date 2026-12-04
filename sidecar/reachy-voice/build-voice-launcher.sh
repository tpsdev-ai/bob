#!/bin/sh
# Build, sign and verify the voice-launcher (bob#356 V2b, slice 1a).
#
#   sidecar/reachy-voice/build-voice-launcher.sh <absolute output path>
#   sidecar/reachy-voice/build-voice-launcher.sh --verify <launcher>
#
# The first form compiles voice-launcher.c with the Xcode command-line tools,
# embeds voice-launcher-Info.plist as its __TEXT,__info_plist section, signs it
# AD-HOC with the hardened runtime, the fixed identifier and the audio-input
# entitlement, verifies the signed binary (as --verify does), moves it to the
# output path and prints:
#
#   identifier=dev.tps.reachy-voice.launcher
#   cdhash=<the code directory hash an ad-hoc microphone grant is pinned to>
#   sha256=<the file's sha256, written to the launcher record at install>
#
# --verify reads back an existing launcher and prints the same three lines:
# a valid signature; the fixed identifier; ad-hoc with the hardened runtime;
# the audio-input entitlement and no other; and an embedded Info.plist with the
# fixed identifier and the usage string.
#
# Each refusal exits 1 with a fixed code on stderr, and the build then writes
# no output file: a plist without NSMicrophoneUsageDescription or with another
# identifier, a signed binary without the identifier, the runtime flag, the
# audio-input entitlement (or with another), the embedded usage string or the
# embedded identifier, an invalid signature, an output path that is relative
# or exists. An ad-hoc grant is pinned to the
# code hash: a rebuild that changes it needs a TCC reset and fresh consent, and
# the RUNBOOK (step 7) does both after every rebuild.
set -eu
umask 022

IDENTIFIER=dev.tps.reachy-voice.launcher
ENTITLEMENTS_JSON='{"com.apple.security.device.audio-input":true}'

refuse() {
	printf 'build-voice-launcher: %s\n' "$1" >&2
	exit 1
}

usage() {
	printf 'usage: build-voice-launcher.sh <absolute output path>\n' >&2
	printf '       build-voice-launcher.sh --verify <launcher>\n' >&2
	exit 2
}

WORK=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/voice-launcher.XXXXXX")
trap '/bin/rm -rf "$WORK"' EXIT HUP INT TERM

# Read back what the binary carries, and print its fingerprint.
verify() {
	binary=$1
	/usr/bin/codesign --verify --strict "$binary" 2>/dev/null || refuse "BUILD_SIGNATURE_INVALID"
	details=$(/usr/bin/codesign -d --verbose=4 "$binary" 2>&1) || refuse "BUILD_SIGNATURE_INVALID"
	printf '%s\n' "$details" | /usr/bin/grep -Fqx "Identifier=$IDENTIFIER" ||
		refuse "BUILD_IDENTIFIER_MISMATCH"
	printf '%s\n' "$details" | /usr/bin/grep -Eq '^CodeDirectory .*flags=0x[0-9a-f]+\(adhoc,runtime\)' ||
		refuse "BUILD_NOT_ADHOC_RUNTIME"
	/usr/bin/codesign -d --entitlements - --xml "$binary" >"$WORK/entitlements.plist" 2>/dev/null ||
		refuse "BUILD_NO_AUDIO_INPUT_ENTITLEMENT"
	audio=$(/usr/bin/plutil -extract 'com\.apple\.security\.device\.audio-input' raw -o - \
		"$WORK/entitlements.plist" 2>/dev/null) || refuse "BUILD_NO_AUDIO_INPUT_ENTITLEMENT"
	[ "$audio" = "true" ] || refuse "BUILD_NO_AUDIO_INPUT_ENTITLEMENT"
	granted=$(/usr/bin/plutil -convert json -o - "$WORK/entitlements.plist" 2>/dev/null) ||
		refuse "BUILD_UNEXPECTED_ENTITLEMENT"
	[ "$granted" = "$ENTITLEMENTS_JSON" ] || refuse "BUILD_UNEXPECTED_ENTITLEMENT"
	/bin/rm -f "$WORK/embedded.plist"
	/usr/bin/xcrun segedit "$binary" -extract __TEXT __info_plist "$WORK/embedded.plist" 2>/dev/null ||
		refuse "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"
	embedded=$(/usr/bin/plutil -extract NSMicrophoneUsageDescription raw -expect string -o - \
		"$WORK/embedded.plist" 2>/dev/null) ||
		refuse "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"
	[ -n "$embedded" ] || refuse "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"
	named=$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$WORK/embedded.plist" 2>/dev/null) ||
		refuse "BUILD_IDENTIFIER_MISMATCH"
	[ "$named" = "$IDENTIFIER" ] || refuse "BUILD_IDENTIFIER_MISMATCH"
	cdhash=$(printf '%s\n' "$details" | /usr/bin/sed -n 's/^CDHash=//p')
	sha256=$(/usr/bin/shasum -a 256 "$binary" | /usr/bin/cut -d ' ' -f 1)
	[ -n "$cdhash" ] && [ -n "$sha256" ] || refuse "BUILD_NO_FINGERPRINT"
}

[ $# -ge 1 ] || usage
if [ "$1" = "--verify" ]; then
	[ $# -eq 2 ] || usage
	[ -f "$2" ] || refuse "BUILD_NO_LAUNCHER"
	verify "$2"
	printf 'identifier=%s\ncdhash=%s\nsha256=%s\n' "$IDENTIFIER" "$cdhash" "$sha256"
	exit 0
fi
[ $# -eq 1 ] || usage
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
usage=$(/usr/bin/plutil -extract NSMicrophoneUsageDescription raw -expect string -o - "$INFO" 2>/dev/null) ||
	refuse "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"
[ -n "$usage" ] || refuse "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"
named=$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$INFO" 2>/dev/null) ||
	refuse "BUILD_IDENTIFIER_MISMATCH"
[ "$named" = "$IDENTIFIER" ] || refuse "BUILD_IDENTIFIER_MISMATCH"

BINARY=$WORK/voice-launcher
/usr/bin/xcrun clang -std=c11 -O2 -Wall -Wextra -Wpedantic -Werror \
	-o "$BINARY" "$SOURCE" \
	-framework CoreFoundation -framework Security -framework AudioToolbox \
	-Wl,-sectcreate,__TEXT,__info_plist,"$INFO"
/usr/bin/codesign --sign - --options runtime --identifier "$IDENTIFIER" \
	--entitlements "$ENTITLEMENTS" --force "$BINARY" 2>/dev/null ||
	refuse "BUILD_SIGNATURE_INVALID"
verify "$BINARY"
/bin/mv "$BINARY" "$OUT"
printf 'identifier=%s\ncdhash=%s\nsha256=%s\n' "$IDENTIFIER" "$cdhash" "$sha256"
