#!/bin/bash
# Double-click to make RoomSync an app on this Mac. Run it again at any time.
# Written for the bash 3.2 of macOS and for tools that come with macOS and Apple's command line tools. It never asks for a password.

HERE="$(cd "$(dirname "$0")" && pwd)" || exit 1
ROOT="$(dirname "$HERE")"
DATA="$ROOT/data"
LOG="$DATA/mac-install.log"
CACHE="${ROOMSYNC_CACHE:-$HOME/Library/Caches/RoomSync-mac}"
APPS="${ROOMSYNC_APPS:-/Applications}"
# Node.js, which runs the server, goes into the app. Only these exact files are ever used: the ones that the Node.js Foundation
# published and signed. Both places have the same program; the second is for when the first cannot be reached.
NODE_VERSION=24.24.0
NODE_SHA_arm64=83f766c7d54f39f0f8f99bf6ae4364c1db505399c2fb270155d3d975d2789c37
NODE_SHA_x86_64=2e7ddcf69ddc3c213d7bf1e9d01cfa979e8b2d55473968f74c3f2f8d7de987b1
WS_VERSION=8.23.4
FINISHED=""

mkdir -p "$DATA" "$CACHE" || { echo "Cannot write to $DATA"; exit 1; }
WORK="$(mktemp -d "${TMPDIR:-/tmp}/roomsync-mac.XXXXXX")" || exit 1 # not on the Desktop: iCloud and Finder add marks there that break signing
: >"$LOG"

say() { printf '  %s\n' "$@"; printf '%s\n' "$@" >>"$LOG"; }
step() { echo; printf '\033[1mStep %s of 5: %s\033[0m\n' "$1" "$2"; printf '\n=== Step %s of 5: %s\n' "$1" "$2" >>"$LOG"; }
run() { printf '$ %s\n' "$*" >>"$LOG"; "$@" >>"$LOG" 2>&1; }

finish() { # finish <exit code> <headline> <lines...>
  local code=$1 head=$2; shift 2
  FINISHED=1
  echo; echo "  ============================================================"
  printf '  \033[1m%s\033[0m\n' "$head"
  printf '\n=== RESULT: %s (exit %s)\n' "$head" "$code" >>"$LOG"
  [ $# -gt 0 ] && say "$@"
  echo "  ============================================================"
  [ "$code" -eq 0 ] || echo "  The details are in data/mac-install.log"
  printf '\n  Press Return to close. '
  read -r _
  exit "$code"
}

# shellcheck disable=SC2329 # called by the trap
leaving() {
  local code=$?
  rm -rf "$WORK"
  [ -n "$FINISHED" ] && return
  echo; echo "  The installer stopped before it was done (code $code). Nothing is broken: double-click it again."
  printf '\n=== RESULT: stopped unexpectedly (code %s)\n' "$code" >>"$LOG"
}
trap leaving EXIT

echo
echo "  RoomSync for this Mac"
printf 'RoomSync for Mac, %s, macOS %s %s\n' "$(date)" "$(sw_vers -productVersion 2>/dev/null)" "$(uname -m)" >>"$LOG"

# ---------- 1 ----------
step 1 "Looking at this Mac"
[ "$(uname -s)" = Darwin ] || finish 1 "This only works on a Mac."
SYSTEM="$(sw_vers -productVersion)"
[ "${SYSTEM%%.*}" -ge 13 ] 2>/dev/null || finish 1 "This needs macOS 13 or newer." "This Mac has macOS $SYSTEM. start.command keeps working."
# xcode-select first: calling clang without the tools opens an installer window.
if ! xcode-select -p >/dev/null 2>&1 || ! CLANG="$(xcrun --sdk macosx --find clang 2>>"$LOG")"; then
  run xcode-select --install
  finish 1 "Apple's command line tools are missing." "A window opens that installs them. Choose Install, wait until it is done," "and double-click this installer again."
fi
SDK="$(xcrun --sdk macosx --show-sdk-path 2>>"$LOG")" || finish 1 "Apple's command line tools are not complete." "Update them in System Settings > General > Software Update."
say "macOS $SYSTEM. Good."

# ---------- 2 ----------
step 2 "Getting what the app needs"
ARCH="$(uname -m)"
case "$ARCH" in
  arm64) SHA=$NODE_SHA_arm64; NAME="node-v$NODE_VERSION-darwin-arm64"; OTHER="https://registry.npmjs.org/node-bin-darwin-arm64/-/node-bin-darwin-arm64-$NODE_VERSION.tgz" ;;
  *) SHA=$NODE_SHA_x86_64; NAME="node-v$NODE_VERSION-darwin-x64"; OTHER="https://registry.npmjs.org/node-darwin-x64/-/node-darwin-x64-$NODE_VERSION.tgz" ;;
esac
NODE="$CACHE/$NAME" # it gets this name only after the check
right() { [ -f "$1" ] && [ "$(shasum -a 256 "$1" | cut -d' ' -f1)" = "$SHA" ]; }

fetch_node() { # fetch_node <address>
  rm -rf "$WORK/node"; mkdir -p "$WORK/node"
  run curl -fL --retry 2 --connect-timeout 20 -o "$WORK/node.tgz" "$1" || return 1
  run tar -xzf "$WORK/node.tgz" -C "$WORK/node" "$2" || return 1
  if ! right "$WORK/node/$2"; then
    say "The download is not the expected program, so it is not used."
    return 1
  fi
  chmod 755 "$WORK/node/$2" && mv -f "$WORK/node/$2" "$NODE"
}

USE_NODE=""
if right "$NODE"; then
  say "Node.js $NODE_VERSION is here already."
else
  say "Getting Node.js $NODE_VERSION, about 50 MB. This happens once."
  if fetch_node "https://nodejs.org/dist/v$NODE_VERSION/$NAME.tar.gz" "$NAME/bin/node" || fetch_node "$OTHER" "package/bin/node"; then
    say "Done."
  else
    NODE=""
    for c in "$(command -v node)" /opt/homebrew/bin/node /usr/local/bin/node; do
      if [ -x "$c" ] && [ "$("$c" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 18 ]; then USE_NODE="$c"; break; fi
    done
    [ -n "$USE_NODE" ] || finish 1 "Node.js could not be downloaded." "Check the internet connection and double-click this installer again."
    say "That did not work, so the app uses the Node.js that is on this Mac: $USE_NODE"
  fi
fi

if [ ! -d "$ROOT/node_modules/ws" ]; then
  mkdir -p "$WORK/ws" "$ROOT/node_modules"
  if run curl -fL --retry 2 -o "$WORK/ws.tgz" "https://registry.npmjs.org/ws/-/ws-$WS_VERSION.tgz" \
    && [ "$(shasum -a 256 "$WORK/ws.tgz" | cut -d' ' -f1)" = "59990f8b4b3109a7ad3ce00796bf5bfc59a87e2897e9d104b799e0517339ac76" ] \
    && run tar -xzf "$WORK/ws.tgz" -C "$WORK/ws"; then
    mv "$WORK/ws/package" "$ROOT/node_modules/ws"
  else
    finish 1 "One small component could not be downloaded." "Check the internet connection and double-click this installer again."
  fi
fi

# ---------- 3 ----------
step 3 "Building the app"
APP="$WORK/RoomSync.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$APP/Contents/Helpers"
compile() {
  run "$CLANG" "$@" -isysroot "$SDK" -mmacosx-version-min=13.0 -std=gnu17 -fobjc-arc -fobjc-weak -O2 -Wall \
    -framework AppKit -framework Foundation -framework ServiceManagement -framework SystemConfiguration -framework CoreServices \
    -o "$APP/Contents/MacOS/RoomSync" "$HERE/RoomSync.m"
}
compile -arch "$ARCH" || finish 1 "The app could not be built." "$(grep -m 3 'error:' "$LOG")"
cp "$HERE/RoomSync.icns" "$APP/Contents/Resources/RoomSync.icns" || finish 1 "The icon is missing."
cp "$HERE/Info.plist" "$APP/Contents/Info.plist" || finish 1 "Info.plist is missing."
[ -z "$NODE" ] || cp "$NODE" "$APP/Contents/Helpers/node" || finish 1 "This Mac is full." "Make about 300 MB of space and try again."
run plutil -replace RSFolder -string "$ROOT" "$APP/Contents/Info.plist" || finish 1 "The app could not be put together."
run plutil -replace RSNode -string "$USE_NODE" "$APP/Contents/Info.plist"
run plutil -replace CFBundleVersion -string "$(date +%Y%m%d.%H%M)" "$APP/Contents/Info.plist"
say "Built."

# ---------- 4 ----------
step 4 "Signing it"
# With an Apple ID in Xcode there is a certificate. Then macOS knows the app again after an update and keeps its permissions.
xattr -cr "$APP" 2>/dev/null
IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null | awk '/"Apple Development: /{print $2; exit}')"
SIGNED=""
if [ -n "$IDENTITY" ]; then
  say "If macOS asks whether codesign may use a key, enter your Mac's password and choose Always Allow."
  run codesign --force --timestamp=none -s "$IDENTITY" "$APP" && SIGNED=1
fi
if [ -n "$SIGNED" ]; then say "Signed with your own Apple certificate."
else
  run codesign --force -s - "$APP" || finish 1 "The app could not be signed."
  say "Signed for this Mac only. After an update of the app, macOS may ask its questions again."
fi
run codesign --verify --strict "$APP" || finish 1 "The signature of the app is not right." "Double-click this installer again."

# ---------- 5 ----------
step 5 "Putting it with your apps"
if [ ! -w "$APPS" ]; then APPS="$HOME/Applications"; mkdir -p "$APPS"; fi
DEST="$APPS/RoomSync.app"
OLD="$(pgrep -f "$DEST/Contents/MacOS/RoomSync" 2>/dev/null)"
if [ -n "$OLD" ]; then
  say "RoomSync is open. It restarts."
  # shellcheck disable=SC2086 # may be more than one number
  kill $OLD 2>/dev/null
  sleep 4 # its server stops a moment later
fi
NEW="$APPS/.RoomSync.new.app"
rm -rf "$NEW"
run ditto "$APP" "$NEW" || finish 1 "RoomSync could not be copied to $APPS."
if ! rm -rf "$DEST" || ! mv "$NEW" "$DEST"; then finish 1 "The old RoomSync could not be replaced." "Quit RoomSync and try again."; fi
run open "$DEST"
finish 0 "DONE: RoomSync is an app now." \
  "It is in $APPS, and it opens right now." \
  "macOS asks a few things the first time: allow the folder and the local network." \
  "To keep it in the Dock: right-click its icon there > Options > Keep in Dock." \
  "Leave the RoomSync folder where it is: your music and settings are in it."
