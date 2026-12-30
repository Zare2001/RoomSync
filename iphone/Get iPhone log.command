#!/bin/bash
# Copies RoomSync's own logs (no sound, no keys) from the connected iPhone into data/iphone-log on this Mac.
cd "$(dirname "$0")/.." || exit 1
OUT="$PWD/data/iphone-log"; REPORT="$OUT/report.txt"; JSON="$OUT/devices.json"
mkdir -p "$OUT/crashes" && chmod 700 "$OUT"
[ -d /Applications/Xcode.app ] && export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
TEAM="$(tr -dc 'A-Za-z0-9' <data/iphone-team 2>/dev/null | tr 'A-Z' 'a-z')"
if [ -z "$TEAM" ]; then echo "Install RoomSync on the iPhone first."; read -r -p "Press Return to close."; exit 1; fi
APP="dev.roomsync.app.$TEAM"
echo; echo "  Getting RoomSync's log from the iPhone. Leave it on the cable and unlocked."; echo
xcrun devicectl list devices --json-output "$JSON" >/dev/null 2>&1
pick() { osascript -l JavaScript -e 'function run(a){var d=JSON.parse(a[0]).result.devices.filter(function(x){return x.hardwareProperties&&x.hardwareProperties.platform==="iOS"&&x.connectionProperties&&x.connectionProperties.pairingState==="paired"});d.sort(function(p,q){return (q.connectionProperties.transportType==="wired")-(p.connectionProperties.transportType==="wired")});return d.length?d[0].identifier:""}' "$(cat "$JSON")" 2>/dev/null; }
DEV="$(pick)"
if [ -z "$DEV" ]; then echo "  No iPhone found. Connect it with the cable, unlock it, and run this again."; read -r -p "  Press Return to close."; exit 1; fi
{
  echo "RoomSync iPhone log, $(date)"; echo "app $APP device $DEV"
  one() { # bundle, path in its container, name here
    echo; echo "== $1: $2"
    xcrun devicectl device copy from --device "$DEV" --domain-type appDataContainer --domain-identifier "$1" --source "$2" --destination "$OUT/$3" 2>&1 | tail -4
  }
  echo; echo "== files in the app"
  xcrun devicectl device info files --device "$DEV" --domain-type appDataContainer --domain-identifier "$APP" --subdirectory "Library/Application Support/RoomSync" 2>&1 | tail -25
  one "$APP" "Library/Application Support/RoomSync/diag.log" diag.log
  one "$APP" "Library/Application Support/RoomSync/diag.previous.log" diag.previous.log
  one "$APP" "Library/Application Support/RoomSync/state.json" state.json
  one "$APP" "Library/Caches/app.log" app.log
  one "$APP.broadcast" "Library/Caches/broadcast.log" broadcast.log
  echo; echo "== crashes"
  xcrun devicectl device info files --device "$DEV" --domain-type systemCrashLogs 2>&1 | grep -i "roomsync" | tee "$OUT/crashes.txt" | tail -20
  grep -oiE "[^ ]*RoomSync[^ ]*\.ips" "$OUT/crashes.txt" | sort -u | tail -6 | while IFS= read -r f; do
    xcrun devicectl device copy from --device "$DEV" --domain-type systemCrashLogs --source "$f" --destination "$OUT/crashes/$(basename "$f")" </dev/null 2>&1 | tail -2
  done
  echo; echo "== processes"
  xcrun devicectl device info processes --device "$DEV" 2>&1 | grep -i "roomsync\|spotify" | cut -c1-200
} >"$REPORT" 2>&1
rm -f "$JSON"
echo "  Done. It is in data/iphone-log."
echo; read -r -p "  Press Return to close this window."
