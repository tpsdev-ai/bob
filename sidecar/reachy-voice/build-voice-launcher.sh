#!/bin/sh
# Build, sign and verify the voice-launcher (bob#356 V2b, slice 1a).
#
#   sidecar/reachy-voice/build-voice-launcher.sh <absolute output path>
#   sidecar/reachy-voice/build-voice-launcher.sh --identity <sha1> --keychain <absolute path> <absolute output path>
#   sidecar/reachy-voice/build-voice-launcher.sh --verify [--identity <sha1>] <launcher>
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
# The second form signs with a Developer ID Application identity instead: the
# one whose certificate's SHA-1 is --identity, in the keychain file --keychain,
# for the Team ID pinned in launch.py (TEAM_ID). The keychain must list that
# identity as its only code-signing identity, and as valid. Its certificate
# must be named Developer ID Application, carry TEAM_ID as its subject OU,
# name Developer ID Certification Authority (G2) as its issuer, carry the
# codeSigning extended key usage and be inside its validity period. The
# signature carries the hardened runtime, no timestamp and a designated
# requirement naming this one certificate. The script takes no keychain
# password: the operator unlocks the keychain at the terminal first. Its
# first `security` call sets the keychain to lock after 300 s idle and on
# sleep; from then on, when it exits, it attempts to lock the keychain if the
# file still exists and warns BUILD_KEYCHAIN_NOT_LOCKED if that attempt fails.
# Next it puts the keychain first on the user's keychain search list, unless
# it is on it already, and on exit attempts to restore the saved list, warning
# BUILD_SEARCH_LIST_NOT_RESTORED if that fails: codesign found no identity
# in a keychain off that list, --keychain or not. It prints the three lines
# above, then:
#
#   teamid=<TEAM_ID>
#   requirement=<the designated requirement it signed with and verified>
#   leaf=<the certificate's SHA-1, lowercase>
#   notafter=<the certificate's NotAfter, UTC, YYYY-MM-DDTHH:MM:SSZ>
#
# --verify --identity reads a Developer ID launcher back: Developer ID
# Application for TEAM_ID in place of ad-hoc, then `codesign -v -R` with that
# requirement. It prints the lines above, notafter excepted.
#
# Each refusal exits 1 with a fixed code on stderr, and the build then writes
# no output file: a plist without NSMicrophoneUsageDescription or with another
# identifier, a signed binary without the identifier, the runtime flag, the
# audio-input entitlement (or with another), the embedded usage string or the
# embedded identifier, an invalid signature, an output path that is relative
# or exists; for Developer ID, the BUILD_IDENTITY_*, BUILD_KEYCHAIN_*,
# BUILD_SEARCH_LIST, BUILD_TEAM_*, BUILD_NOT_DEVELOPER_ID,
# BUILD_CERTIFICATE_NOT_CURRENT and BUILD_REQUIREMENT_MISMATCH codes below.
# An ad-hoc grant is pinned to the code hash: a rebuild that changes it needs a
# TCC reset and fresh consent (RUNBOOK step 7). A Developer ID build is signed
# with a designated requirement naming one certificate; whether TCC keys the
# grant to it across rebuilds is a host measurement (RUNBOOK step 7).
set -eu
umask 022
# Byte ranges in the patterns below, whatever the caller's locale.
LC_ALL=C
export LC_ALL

IDENTIFIER=dev.tps.reachy-voice.launcher
ENTITLEMENTS_JSON='{"com.apple.security.device.audio-input":true}'

refuse() {
	printf 'build-voice-launcher: %s\n' "$1" >&2
	exit 1
}

usage() {
	printf 'usage: build-voice-launcher.sh [--identity <sha1> --keychain <keychain>] <absolute output path>\n' >&2
	printf '       build-voice-launcher.sh --verify [--identity <sha1>] <launcher>\n' >&2
	exit 2
}

VERIFY=
IDENTITY=
IDENTITY_GIVEN=
KEYCHAIN=
KEYCHAIN_GIVEN=
while [ $# -gt 0 ]; do
	case $1 in
	--verify)
		[ -z "$VERIFY" ] || usage
		VERIFY=1
		shift
		;;
	--identity)
		[ $# -ge 2 ] && [ -z "$IDENTITY_GIVEN" ] || usage
		IDENTITY=$2
		IDENTITY_GIVEN=1
		shift 2
		;;
	--keychain)
		[ $# -ge 2 ] && [ -z "$KEYCHAIN_GIVEN" ] || usage
		KEYCHAIN=$2
		KEYCHAIN_GIVEN=1
		shift 2
		;;
	--*) usage ;;
	*) break ;;
	esac
done
[ $# -eq 1 ] || usage
TARGET=$1

# The 40 hex digits of a certificate's SHA-1, as given; LEAF is them lowercase.
if [ -n "$IDENTITY_GIVEN" ]; then
	case $IDENTITY in
	*[!0-9a-fA-F]*) refuse "BUILD_IDENTITY_FORMAT" ;;
	esac
	[ ${#IDENTITY} -eq 40 ] || refuse "BUILD_IDENTITY_FORMAT"
	LEAF=$(printf '%s' "$IDENTITY" | /usr/bin/tr 'A-F' 'a-f')
fi

HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
SOURCE=$HERE/voice-launcher.c
INFO=$HERE/voice-launcher-Info.plist
ENTITLEMENTS=$HERE/voice-launcher.entitlements

# TEAM_ID from launch.py: ten digits or uppercase letters, or BUILD_TEAM_UNSET.
read_team_id() {
	TEAM_ID=$(/usr/bin/sed -n 's/^TEAM_ID = "\(.*\)"$/\1/p' "$HERE/launch.py")
	case $TEAM_ID in
	*[!0-9A-Z]*) refuse "BUILD_TEAM_UNSET" ;;
	esac
	[ ${#TEAM_ID} -eq 10 ] || refuse "BUILD_TEAM_UNSET"
}

# The designated requirement a Developer ID launcher carries: this identifier,
# an Apple-anchored Developer ID chain, TEAM_ID, and the one leaf certificate.
# launch.py's expected_requirement builds the same text.
requirement() {
	printf 'identifier "%s" and anchor apple generic' "$IDENTIFIER"
	printf ' and certificate 1[field.1.2.840.113635.100.6.2.6]'
	printf ' and certificate leaf[field.1.2.840.113635.100.6.1.13]'
	printf ' and certificate leaf[subject.OU] = "%s" and certificate leaf = H"%s"' "$TEAM_ID" "$LEAF"
}

if [ -n "$VERIFY" ]; then
	[ -z "$KEYCHAIN_GIVEN" ] || usage
	[ -f "$TARGET" ] || refuse "BUILD_NO_LAUNCHER"
	[ -z "$IDENTITY_GIVEN" ] || read_team_id
else
	[ "$IDENTITY_GIVEN" = "$KEYCHAIN_GIVEN" ] || refuse "BUILD_IDENTITY_KEYCHAIN_PAIR"
	if [ -n "$KEYCHAIN_GIVEN" ]; then
		case $KEYCHAIN in
		/*) ;;
		*) refuse "BUILD_KEYCHAIN_NOT_ABSOLUTE" ;;
		esac
	fi
	case $TARGET in
	/*) ;;
	*) refuse "BUILD_OUTPUT_NOT_ABSOLUTE" ;;
	esac
	{ [ -e "$TARGET" ] || [ -L "$TARGET" ]; } && refuse "BUILD_OUTPUT_EXISTS"
	if [ -n "$KEYCHAIN_GIVEN" ]; then
		# macOS `security` given a keychain file that does not exist uses the
		# login keychain instead: nothing below names the keychain unless this
		# test passed just before.
		[ -f "$KEYCHAIN" ] || refuse "BUILD_KEYCHAIN_MISSING"
		read_team_id
	fi
fi

LOCK=
LISTED=
WORK=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/voice-launcher.XXXXXX")
# Sets the user's keychain search list back to the paths in
# $WORK/search-list, one per line: the list as search_list_add read it.
restore_search_list() {
	set --
	while IFS= read -r listed_path; do
		set -- "$@" "$listed_path"
	done <"$WORK/search-list"
	/usr/bin/security list-keychains -d user -s "$@"
}
cleanup() {
	if [ -n "$LISTED" ]; then
		restore_search_list ||
			printf 'build-voice-launcher: BUILD_SEARCH_LIST_NOT_RESTORED\n' >&2
	fi
	if [ -n "$LOCK" ] && [ -f "$KEYCHAIN" ]; then
		/usr/bin/security lock-keychain "$KEYCHAIN" ||
			printf 'build-voice-launcher: BUILD_KEYCHAIN_NOT_LOCKED\n' >&2
	fi
	/bin/rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

keychain_present() {
	[ -f "$KEYCHAIN" ] || refuse "BUILD_KEYCHAIN_MISSING"
}

# Puts the keychain first on the user's keychain search list; the EXIT trap
# attempts to restore the saved list: codesign found no signing identity in a keychain off that
# list, with or without --keychain, and builds the chain it embeds from that
# list (man codesign). A keychain already on the list leaves the list as it is.
search_list_add() {
	current=$(/usr/bin/security list-keychains -d user) || refuse "BUILD_SEARCH_LIST"
	printf '%s\n' "$current" | /usr/bin/sed -n 's/^[[:space:]]*"\(.*\)"$/\1/p' >"$WORK/search-list"
	[ "$(printf '%s\n' "$current" | /usr/bin/grep -c .)" = "$(/usr/bin/grep -c '' "$WORK/search-list")" ] ||
		refuse "BUILD_SEARCH_LIST"
	if /usr/bin/grep -Fqx -- "$KEYCHAIN" "$WORK/search-list"; then
		return 0
	fi
	set -- "$KEYCHAIN"
	while IFS= read -r listed_path; do
		set -- "$@" "$listed_path"
	done <"$WORK/search-list"
	keychain_present
	LISTED=1
	/usr/bin/security list-keychains -d user -s "$@" || refuse "BUILD_SEARCH_LIST"
}

# The SHA-1s (uppercase) of the identities a find-identity listing names.
listed() {
	/usr/bin/sed -n 's/^[[:space:]]*[0-9][0-9]*) \([0-9A-Fa-f]\{40\}\) .*/\1/p' | /usr/bin/tr 'a-f' 'A-F'
}

# The leaf certificate's subject or issuer attribute ($1 subject|issuer, $2
# the attribute's long name), one value per line.
attribute() {
	/usr/bin/openssl x509 -in "$WORK/leaf.pem" -noout "-$1" -nameopt multiline,-esc_msb,utf8 |
		/usr/bin/sed -n "s/^    $2 *= //p"
}

# An openssl date ("Dec  4 12:00:00 2031 GMT") in the date(1) format $2.
utc() {
	/bin/date -j -u -f '%b %d %T %Y GMT' "$1" "$2" 2>/dev/null
}

# The keychain lists exactly one code-signing identity, valid, and it is
# --identity; its certificate is a current Developer ID Application
# certificate for TEAM_ID. Sets NOTAFTER.
check_identity() {
	upper=$(printf '%s' "$LEAF" | /usr/bin/tr 'a-f' 'A-F')
	keychain_present
	listing=$(/usr/bin/security find-identity -p codesigning "$KEYCHAIN") ||
		refuse "BUILD_IDENTITY_NOT_UNIQUE"
	[ "$(printf '%s\n' "$listing" | /usr/bin/sed '/Valid identities only/,$d' | listed)" = "$upper" ] ||
		refuse "BUILD_IDENTITY_NOT_UNIQUE"
	keychain_present
	/usr/bin/security find-certificate -a -p "$KEYCHAIN" >"$WORK/certificates.pem" ||
		refuse "BUILD_NOT_DEVELOPER_ID"
	/usr/bin/awk -v dir="$WORK" '
		/^-----BEGIN CERTIFICATE-----$/ { n++; out = dir "/certificate." n ".pem" }
		out != "" { print > out }
		/^-----END CERTIFICATE-----$/ { close(out); out = "" }
	' "$WORK/certificates.pem"
	for certificate in "$WORK"/certificate.*.pem; do
		[ -f "$certificate" ] || continue
		fingerprint=$(/usr/bin/openssl x509 -in "$certificate" -noout -fingerprint -sha1 |
			/usr/bin/sed 's/^.*=//; s/://g' | /usr/bin/tr 'a-f' 'A-F')
		if [ "$fingerprint" = "$upper" ]; then
			/bin/cp "$certificate" "$WORK/leaf.pem"
			break
		fi
	done
	[ -f "$WORK/leaf.pem" ] || refuse "BUILD_NOT_DEVELOPER_ID"
	case $(attribute subject commonName) in
	*"
"*) refuse "BUILD_NOT_DEVELOPER_ID" ;;
	"Developer ID Application: "*) ;;
	*) refuse "BUILD_NOT_DEVELOPER_ID" ;;
	esac
	[ "$(attribute issuer commonName)" = "Developer ID Certification Authority" ] ||
		refuse "BUILD_NOT_DEVELOPER_ID"
	[ "$(attribute issuer organizationalUnitName)" = "G2" ] || refuse "BUILD_NOT_DEVELOPER_ID"
	usages=$(/usr/bin/openssl x509 -in "$WORK/leaf.pem" -noout -text |
		/usr/bin/awk '/X509v3 Extended Key Usage/ { getline; sub(/^[ \t]+/, ""); print; exit }')
	case ", $usages, " in
	*", Code Signing, "*) ;;
	*) refuse "BUILD_NOT_DEVELOPER_ID" ;;
	esac
	[ "$(attribute subject organizationalUnitName)" = "$TEAM_ID" ] || refuse "BUILD_TEAM_MISMATCH"
	not_before=$(/usr/bin/openssl x509 -in "$WORK/leaf.pem" -noout -startdate | /usr/bin/sed 's/^notBefore=//')
	not_after=$(/usr/bin/openssl x509 -in "$WORK/leaf.pem" -noout -enddate | /usr/bin/sed 's/^notAfter=//')
	start=$(utc "$not_before" +%s) && end=$(utc "$not_after" +%s) &&
		NOTAFTER=$(utc "$not_after" +%Y-%m-%dT%H:%M:%SZ) || refuse "BUILD_CERTIFICATE_NOT_CURRENT"
	now=$(/bin/date -u +%s)
	[ "$start" -le "$now" ] && [ "$now" -lt "$end" ] || refuse "BUILD_CERTIFICATE_NOT_CURRENT"
	keychain_present
	valid=$(/usr/bin/security find-identity -v -p codesigning "$KEYCHAIN") || refuse "BUILD_IDENTITY_INVALID"
	if printf '%s\n' "$valid" | /usr/bin/grep -q 'Valid identities only'; then
		valid=$(printf '%s\n' "$valid" | /usr/bin/sed -n '/Valid identities only/,$p')
	fi
	[ "$(printf '%s\n' "$valid" | listed)" = "$upper" ] || refuse "BUILD_IDENTITY_INVALID"
}

# Read back what the binary carries, and print its fingerprint. With
# --identity, the Developer ID checks replace the ad-hoc one.
verify() {
	binary=$1
	/usr/bin/codesign --verify --strict "$binary" 2>/dev/null || refuse "BUILD_SIGNATURE_INVALID"
	details=$(/usr/bin/codesign -d --verbose=4 "$binary" 2>&1) || refuse "BUILD_SIGNATURE_INVALID"
	printf '%s\n' "$details" | /usr/bin/grep -Fqx "Identifier=$IDENTIFIER" ||
		refuse "BUILD_IDENTIFIER_MISMATCH"
	if [ -z "$IDENTITY_GIVEN" ]; then
		printf '%s\n' "$details" | /usr/bin/grep -Eq '^CodeDirectory .*flags=0x[0-9a-f]+\(adhoc,runtime\)' ||
			refuse "BUILD_NOT_ADHOC_RUNTIME"
	else
		printf '%s\n' "$details" | /usr/bin/grep -Eq '^CodeDirectory .*flags=0x[0-9a-f]+\(runtime\)' ||
			refuse "BUILD_NOT_DEVELOPER_ID"
		authority=$(printf '%s\n' "$details" | /usr/bin/sed -n 's/^Authority=//p' | /usr/bin/sed -n 1p)
		case $authority in
		"Developer ID Application: "*" ($TEAM_ID)") ;;
		"Developer ID Application: "*) refuse "BUILD_TEAM_MISMATCH" ;;
		*) refuse "BUILD_NOT_DEVELOPER_ID" ;;
		esac
		printf '%s\n' "$details" | /usr/bin/grep -Fqx "TeamIdentifier=$TEAM_ID" ||
			refuse "BUILD_TEAM_MISMATCH"
	fi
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
	if [ -n "$IDENTITY_GIVEN" ]; then
		/usr/bin/codesign -v -R "=$(requirement)" "$binary" 2>/dev/null ||
			refuse "BUILD_REQUIREMENT_MISMATCH"
	fi
	cdhash=$(printf '%s\n' "$details" | /usr/bin/sed -n 's/^CDHash=//p')
	sha256=$(/usr/bin/shasum -a 256 "$binary" | /usr/bin/cut -d ' ' -f 1)
	[ -n "$cdhash" ] && [ -n "$sha256" ] || refuse "BUILD_NO_FINGERPRINT"
}

print_fingerprint() {
	printf 'identifier=%s\ncdhash=%s\nsha256=%s\n' "$IDENTIFIER" "$cdhash" "$sha256"
	if [ -n "$IDENTITY_GIVEN" ]; then
		printf 'teamid=%s\nrequirement=%s\nleaf=%s\n' "$TEAM_ID" "$(requirement)" "$LEAF"
	fi
}

if [ -n "$VERIFY" ]; then
	verify "$TARGET"
	print_fingerprint
	exit 0
fi

# The usage string and the identifier, in the plist that gets embedded.
usage=$(/usr/bin/plutil -extract NSMicrophoneUsageDescription raw -expect string -o - "$INFO" 2>/dev/null) ||
	refuse "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"
[ -n "$usage" ] || refuse "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"
named=$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$INFO" 2>/dev/null) ||
	refuse "BUILD_IDENTIFIER_MISMATCH"
[ "$named" = "$IDENTIFIER" ] || refuse "BUILD_IDENTIFIER_MISMATCH"

if [ -n "$IDENTITY_GIVEN" ]; then
	LOCK=1
	keychain_present
	/usr/bin/security set-keychain-settings -lu -t 300 "$KEYCHAIN" || refuse "BUILD_KEYCHAIN_SETTINGS"
	search_list_add
	check_identity
fi

BINARY=$WORK/voice-launcher
/usr/bin/xcrun clang -std=c11 -O2 -Wall -Wextra -Wpedantic -Werror \
	-o "$BINARY" "$SOURCE" \
	-framework CoreFoundation -framework Security -framework AudioToolbox \
	-Wl,-sectcreate,__TEXT,__info_plist,"$INFO"
if [ -z "$IDENTITY_GIVEN" ]; then
	/usr/bin/codesign --sign - --options runtime --identifier "$IDENTIFIER" \
		--entitlements "$ENTITLEMENTS" --force "$BINARY" 2>/dev/null ||
		refuse "BUILD_SIGNATURE_INVALID"
else
	keychain_present
	/usr/bin/codesign -f -s "$LEAF" --keychain "$KEYCHAIN" -o runtime --timestamp=none \
		-i "$IDENTIFIER" --entitlements "$ENTITLEMENTS" -r="designated => $(requirement)" "$BINARY" 2>/dev/null ||
		refuse "BUILD_SIGNATURE_INVALID"
fi
verify "$BINARY"
/bin/mv "$BINARY" "$TARGET"
print_fingerprint
[ -z "$IDENTITY_GIVEN" ] || printf 'notafter=%s\n' "$NOTAFTER"
