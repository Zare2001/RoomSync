#!/bin/bash
# Builds "native/build/RoomSync Tap.app". Does nothing when the sources did not change, because a new
# signature is a new identity for macOS: the user would have to give the audio permission again.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
data="${ROOMSYNC_DATA_DIR:-$here/../data}"
out="$here/build"
name="RoomSync Tap"
app="$out/$name.app"

want="$(cat "$here/tap.m" "$here/Info.plist" | shasum -a 256 | cut -d' ' -f1)"
if [ -n "$want" ] && [ -x "$app/Contents/MacOS/$name" ] && [ "$(cat "$out/source.sha256" 2>/dev/null)" = "$want" ]; then
  echo "RoomSync Tap is up to date."
  exit 0
fi

mkdir -p "$data" "$out" || exit 1
log="$data/tap-build.log"
: > "$log"
say() { echo "$*" | tee -a "$log"; }
fail() { say "ERROR: $*"; exit 1; }

[ "$(uname -s)" = "Darwin" ] || fail "RoomSync Tap can only be built on a Mac."
# xcode-select first: calling clang without the tools opens an installer window.
if ! xcode-select -p >/dev/null 2>&1 || ! clang="$(xcrun --sdk macosx --find clang 2>>"$log")"; then
  fail "Apple's command line tools are missing. Run this in Terminal, then start RoomSync again: xcode-select --install"
fi
sdk="$(xcrun --sdk macosx --show-sdk-path 2>>"$log")" || fail "No macOS SDK found. Run: xcode-select --install"
[ -f "$sdk/System/Library/Frameworks/CoreAudio.framework/Headers/CATapDescription.h" ] ||
  fail "The macOS SDK is too old. Update the command line tools in System Settings > General > Software Update."

# Built and signed outside the project folder: iCloud adds attributes on the Desktop that codesign refuses.
work="$(mktemp -d "${TMPDIR:-/tmp}/roomsync-tap.XXXXXX")" || fail "No temporary folder."
trap 'rm -rf "$work"' EXIT
new="$work/$name.app"
mkdir -p "$new/Contents/MacOS"
cp "$here/Info.plist" "$new/Contents/Info.plist"

compile() {
  "$clang" "$@" -isysroot "$sdk" -mmacosx-version-min=14.4 -fobjc-arc -O2 -Wall -Wextra \
    -framework CoreAudio -framework AudioToolbox -framework AppKit -framework Foundation \
    -o "$new/Contents/MacOS/$name" "$here/tap.m" 2>&1 | tee -a "$log"
  return "${PIPESTATUS[0]}"
}
say "Building RoomSync Tap with $clang ($sdk)"
if ! compile -arch arm64 -arch x86_64; then
  say "Universal build failed; trying this Mac's own processor only."
  compile -arch "$(uname -m)" || fail "The build failed. See data/tap-build.log."
fi

xattr -cr "$new" 2>/dev/null
codesign --force -s - "$new" 2>&1 | tee -a "$log"
[ "${PIPESTATUS[0]}" = 0 ] || fail "Signing failed. See data/tap-build.log."

rm -rf "$app" "$out/source.sha256"
ditto "$new" "$app" 2>&1 | tee -a "$log"
[ "${PIPESTATUS[0]}" = 0 ] || fail "Could not copy the app to $out."
echo "$want" > "$out/source.sha256"
say "Built $app"
