#!/bin/bash
# Double-click to start RoomSync.
cd "$(dirname "$0")" || exit 1

finish() { echo; read -r -p "Press Return to close." _; exit "$1"; }
good_node() { [ -x "$1" ] && [ "$("$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 18 ]; }

NODE=""
for c in "$(command -v node)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do
  if good_node "$c"; then NODE="$c"; break; fi
done

if [ -z "$NODE" ]; then
  echo
  echo "  RoomSync needs Node.js (version 18 or newer), which is free."
  echo "  1. Go to https://nodejs.org and download the LTS version."
  echo "  2. Install it, then double-click start.command again."
  finish 1
fi
PATH="$(dirname "$NODE"):$PATH"
export PATH

if [ ! -d node_modules/ws ]; then
  echo "  First start: getting one small component..."
  if ! npm install --omit=dev --no-audit --no-fund; then
    echo "  That did not work. Check the internet connection and try again."
    finish 1
  fi
fi

# caffeinate keeps this Mac awake while the music server runs.
export ROOMSYNC_LOOP=1
while :; do
  if command -v caffeinate >/dev/null; then caffeinate -i "$NODE" server.js; else "$NODE" server.js; fi
  code=$?
  [ "$code" -eq 75 ] || break # 75 = RoomSync was updated and wants to start again
  export NO_OPEN=1            # the pages that are open reconnect by themselves
done
[ "$code" -eq 0 ] || finish "$code"
