#!/bin/sh
# Build the speech-to-text program from source (bob#356 V2b, slice 1b).
#
#   sidecar/reachy-voice/build-stt.sh [--source <folder>] <absolute output path>
#   sidecar/reachy-voice/build-stt.sh --verify <program>
#
# It fetches whisper.cpp at COMMIT into a temporary folder, builds it there as
# static libraries (for the CPU, with Accelerate; without Metal, OpenMP and
# -march=native), links stt.c with them, reads the program back, moves it to
# the output path and prints:
#
#   commit=<the whisper.cpp commit it was built from>
#   sha256=<the program's sha256>
#
# --source takes the commit from a git checkout that is already there; git then
# uses no network. Its HEAD must be COMMIT and it must hold no changed, untracked
# or ignored file. The commit is fetched into the temporary folder and built
# there. Keep TMPDIR and the output path outside the checkout.
#
# --verify only reads a program back, as each build does before it moves one to
# the output path: it must be for arm64 alone and link no library from outside
# the system. It prints the sha256 line.
#
# A build needs cmake; both need the Xcode command-line tools. A wrong call
# prints the usage and exits 2. refuse() below exits 1 with a fixed code on
# stderr. The move to the output path is the last step: a failure before it
# creates no output file.
set -eu
umask 022
LC_ALL=C
export LC_ALL

REPOSITORY=https://github.com/ggml-org/whisper.cpp
COMMIT=5eaee0cc9024eb9e9a99469199920c8b7f5cb9ec # tag b5907

refuse() {
	printf 'build-stt: %s\n' "$1" >&2
	exit 1
}

usage() {
	printf 'usage: build-stt.sh [--source <folder>] <absolute output path>\n' >&2
	printf '       build-stt.sh --verify <program>\n' >&2
	exit 2
}

# Reads the program $1 back and sets sha256.
verify() {
	[ "$(/usr/bin/lipo -archs "$1" 2>/dev/null)" = arm64 ] || refuse "BUILD_NOT_ARM64"
	listing=$(/usr/bin/otool -L "$1") || refuse "BUILD_LIBRARIES_UNREADABLE"
	libraries=$(printf '%s\n' "$listing" | /usr/bin/sed 1d)
	[ -n "$libraries" ] || refuse "BUILD_LIBRARIES_UNREADABLE"
	foreign=$(printf '%s\n' "$libraries" |
		/usr/bin/sed -e '/^[[:space:]]*\/System\/Library\//d' -e '/^[[:space:]]*\/usr\/lib\//d')
	[ -z "$foreign" ] || refuse "BUILD_FOREIGN_LIBRARY"
	sha256=$(/usr/bin/shasum -a 256 "$1" | /usr/bin/cut -d ' ' -f 1)
	[ ${#sha256} -eq 64 ] || refuse "BUILD_NO_FINGERPRINT"
}

if [ "${1-}" = --verify ]; then
	[ $# -eq 2 ] && [ -n "$2" ] || usage
	{ [ -f "$2" ] && [ -r "$2" ]; } || refuse "BUILD_PROGRAM_UNREADABLE"
	verify "$2"
	printf 'sha256=%s\n' "$sha256"
	exit 0
fi

SOURCE=
if [ "${1-}" = --source ]; then
	[ $# -ge 2 ] && [ -n "$2" ] || usage
	SOURCE=$2
	shift 2
fi
[ $# -eq 1 ] || usage
TARGET=$1
case $TARGET in
/*) ;;
-*) usage ;;
*) refuse "BUILD_OUTPUT_NOT_ABSOLUTE" ;;
esac
{ [ -e "$TARGET" ] || [ -L "$TARGET" ]; } && refuse "BUILD_OUTPUT_EXISTS"
CMAKE=$(command -v cmake) || refuse "BUILD_CMAKE_MISSING"

HERE=$(CDPATH='' cd -- "$(/usr/bin/dirname -- "$0")" && pwd -P)
WORK=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/reachy-stt.XXXXXX")
trap '/bin/rm -rf "$WORK"' EXIT
trap 'exit 1' HUP INT TERM
WORK=$(CDPATH='' cd -- "$WORK" && pwd -P)
TREE=$WORK/whisper.cpp
BUILD=$WORK/build
LOG=$WORK/build.log
BINARY=$WORK/reachy-stt

# Runs git or a build step with a fixed environment in place of the caller's, so
# without its compiler flags, PATH and settings for git. Two things of the
# caller's reach these commands: which cmake it is (found on PATH above) and where
# the temporary folder lies. git reads no configuration but the folder's own, does not refresh
# the source's index, and uses no transport but PROTOCOL.
PROTOCOL=file
clean() {
	/usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME="$WORK" TMPDIR="$WORK" LC_ALL=C \
		GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_OPTIONAL_LOCKS=0 \
		GIT_ALLOW_PROTOCOL="$PROTOCOL" "$@"
}

if [ -n "$SOURCE" ]; then
	SOURCE=$(CDPATH='' cd -- "$SOURCE" 2>/dev/null && pwd -P) || refuse "BUILD_SOURCE_UNREADABLE"
	head=$(clean /usr/bin/git -C "$SOURCE" rev-parse HEAD 2>/dev/null) || refuse "BUILD_SOURCE_UNREADABLE"
	[ "$head" = "$COMMIT" ] || refuse "BUILD_SOURCE_OTHER_COMMIT"
	changes=$(clean /usr/bin/git -C "$SOURCE" status --porcelain --ignored --untracked-files=all) ||
		refuse "BUILD_SOURCE_UNREADABLE"
	[ -z "$changes" ] || refuse "BUILD_SOURCE_NOT_CLEAN"
	REPOSITORY=$SOURCE
else
	PROTOCOL=https
fi

clean /usr/bin/git init -q "$TREE" || refuse "BUILD_FETCH_FAILED"
clean /usr/bin/git -C "$TREE" fetch -q --depth 1 "$REPOSITORY" "$COMMIT" || refuse "BUILD_FETCH_FAILED"
clean /usr/bin/git -C "$TREE" checkout -q --detach FETCH_HEAD || refuse "BUILD_FETCH_FAILED"
[ "$(clean /usr/bin/git -C "$TREE" rev-parse HEAD)" = "$COMMIT" ] || refuse "BUILD_COMMIT_MISMATCH"
PROTOCOL=file # whisper.cpp's own build runs git too

# A build step. Its output goes to the log; a failure prints the log's end.
step() {
	code=$1
	shift
	clean "$@" >"$LOG" 2>&1 || {
		/usr/bin/tail -n 20 "$LOG" >&2
		refuse "$code"
	}
}

# whisper.cpp's assertions name their source file. Without the folder in those
# names, the same tools give the same bytes in different folders.
NAMES="-ffile-prefix-map='$TREE'=whisper.cpp"
step "BUILD_CMAKE_FAILED" "$CMAKE" -S "$TREE" -B "$BUILD" \
	-DCMAKE_C_FLAGS="$NAMES" \
	-DCMAKE_CXX_FLAGS="$NAMES" \
	-DCMAKE_BUILD_TYPE=Release \
	-DBUILD_SHARED_LIBS=OFF \
	-DGGML_ACCELERATE=ON \
	-DGGML_BLAS=ON \
	-DGGML_CCACHE=OFF \
	-DGGML_METAL=OFF \
	-DGGML_NATIVE=OFF \
	-DGGML_OPENMP=OFF \
	-DWHISPER_BUILD_EXAMPLES=OFF \
	-DWHISPER_BUILD_SERVER=OFF \
	-DWHISPER_BUILD_TESTS=OFF
step "BUILD_WHISPER_FAILED" "$CMAKE" --build "$BUILD" --target whisper -j 4
step "BUILD_COMPILE_FAILED" /usr/bin/xcrun clang -std=c11 -O2 -Wall -Wextra -Wpedantic -Werror \
	-isystem "$TREE/include" -isystem "$TREE/ggml/include" \
	-c "$HERE/stt.c" -o "$WORK/stt.o"
step "BUILD_LINK_FAILED" /usr/bin/xcrun clang++ -o "$BINARY" "$WORK/stt.o" \
	"$BUILD/src/libwhisper.a" \
	"$BUILD/ggml/src/libggml.a" \
	"$BUILD/ggml/src/libggml-cpu.a" \
	"$BUILD/ggml/src/ggml-blas/libggml-blas.a" \
	"$BUILD/ggml/src/libggml-base.a" \
	-framework Accelerate

verify "$BINARY"
/bin/mv "$BINARY" "$TARGET" || refuse "BUILD_OUTPUT_FAILED"
printf 'commit=%s\nsha256=%s\n' "$COMMIT" "$sha256"
