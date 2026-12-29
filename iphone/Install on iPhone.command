#!/bin/bash
# Double-click to put the RoomSync app on your iPhone. Run it again at any time: it starts where it is needed.
# Written for the bash 3.2 of macOS and for tools that come with macOS and Xcode. It never asks for a password.

HERE="$(cd "$(dirname "$0")" && pwd)" || exit 1
ROOT="$(dirname "$HERE")"
DATA="$ROOT/data"
LOG="$DATA/iphone-install.log"
TEAM_FILE="$DATA/iphone-team"
CACHE="$HOME/Library/Caches/RoomSync-iPhone" # not on the Desktop: iCloud and Finder add marks there that break signing
SRC="$CACHE/project"
DERIVED="$CACHE/derived"
MIN_IOS=16.4 # the same number is in make-project.py
# Node.js for iOS, so that the iPhone can be the host. Only this exact file is ever used: its size and fingerprint are fixed here.
ENGINE_NAME="nodejs-mobile-v18.20.4-ios.zip"
ENGINE_URL="https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v18.20.4/$ENGINE_NAME"
ENGINE_BYTES=51492431
ENGINE_SHA=8c5ca3a0d1e38de7f182a5642593e82593b820efd375a14b3ecafc4bcfee620e
ENGINE="$CACHE/$ENGINE_NAME" # it gets this name only after the check; before that it is $ENGINE.part
APPS="${ROOMSYNC_APPS:-/Applications}"
POLL="${ROOMSYNC_POLL:-3}"          # seconds between two looks at the phone
MAX_LOOKS="${ROOMSYNC_LOOKS:-400}"  # about 20 minutes
FINISHED=""

mkdir -p "$DATA" "$CACHE" || { echo "Cannot write to $DATA"; exit 1; }
TMP="$(mktemp -d "${TMPDIR:-/tmp}/roomsync-iphone.XXXXXX")" || exit 1
OUT="$TMP/out"; JSON="$TMP/json"; PHONES="$TMP/phones"; TEAMS="$TMP/teams"
[ -f "$LOG" ] && mv -f "$LOG" "$DATA/iphone-install.previous.log"
: >"$LOG"

# ---------- talking ----------
log() { printf '%s\n' "$*" >>"$LOG"; }
say() { printf '  %s\n' "$@"; printf '%s\n' "$@" >>"$LOG"; }
gap() { echo; echo >>"$LOG"; }
step() { gap; printf '\033[1mStep %s of 7: %s\033[0m\n' "$1" "$2"; log "=== Step $1 of 7: $2 ($(date '+%H:%M:%S'))"; }
dot() { printf '.'; }
# e-mail addresses do not go into the log
keep() { LC_ALL=C sed -E 's/[A-Za-z0-9._%+-]+@[A-Za-z][A-Za-z0-9.-]*\.[A-Za-z]{2,}/<e-mail>/g' "$1" >>"$LOG" 2>/dev/null; }

ask() { # ask <question>: the answer is in $ANSWER; false when nobody can answer
  printf '\n  > %s ' "$1"
  ANSWER=""
  if IFS= read -r ANSWER; then log "? $1 [$ANSWER]"; return 0; fi
  echo; log "? $1 [no answer possible]"; return 1
}

finish() { # finish <exit code> <headline> <lines...>
  local code=$1 head=$2; shift 2
  FINISHED=1
  gap
  echo "  ============================================================"
  printf '  \033[1m%s\033[0m\n' "$head"
  log "=== RESULT: $head (exit $code)"
  [ $# -gt 0 ] && say "$@"
  echo "  ============================================================"
  [ "$code" -eq 0 ] || echo "  The details are in data/iphone-install.log"
  printf '\n  Press Return to close. '
  read -r _
  exit "$code"
}

# shellcheck disable=SC2329 # called by the traps
leaving() {
  local code=$?
  [ -n "$RUNNING" ] && kill "$RUNNING" 2>/dev/null
  rm -rf "$TMP"
  [ -n "$FINISHED" ] && return
  echo; echo "  The installer stopped before it was done (code $code). Nothing is broken: double-click it again."
  echo "  The details are in data/iphone-install.log"
  log "=== RESULT: stopped unexpectedly (code $code)"
  printf '\n  Press Return to close. '
  read -r _
}
RUNNING=""
trap leaving EXIT
trap 'finish 130 "STOPPED BY YOU" "Nothing is broken. Double-click the installer again when you want to go on."' INT

# ---------- running tools ----------
run() { # run <seconds> <command...>: output in $OUT and in the log; a tool that hangs is stopped
  local limit=$1 pid rc ticks=0 start=$SECONDS shown=$SECONDS; shift
  log "\$ $*"
  "$@" >"$OUT" 2>&1 </dev/null &
  pid=$!; RUNNING=$pid # so that Control-C stops the tool as well
  while kill -0 "$pid" 2>/dev/null; do
    ticks=$((ticks + 1))
    if [ "$ticks" -lt 20 ]; then sleep 0.03; else sleep 0.3; fi
    if [ -n "$DOTS" ] && [ $((SECONDS - shown)) -ge 3 ]; then dot; shown=$SECONDS; fi
    if [ $((SECONDS - start)) -gt "$limit" ]; then
      kill "$pid" 2>/dev/null; sleep 1; kill -9 "$pid" 2>/dev/null
      echo "timed out after $limit seconds" >>"$OUT"
      break
    fi
  done
  wait "$pid" 2>/dev/null; rc=$?; RUNNING=""
  keep "$OUT"; log "-> $rc"
  return "$rc"
}

device() { # device <seconds> <devicectl arguments...>: the answer as JSON in $JSON
  local limit=$1; shift
  rm -f "$JSON"
  run "$limit" xcrun devicectl "$@" --json-output "$JSON"
}

js() { osascript -l JavaScript -e "$1" "$2" 2>>"$LOG"; }  # js <program with run(argv)> <text>
value() { # value <dotted path>: one value from $JSON
  [ -s "$JSON" ] || return 1
  js 'function run(a) { try { return String("'"$1"'".split(".").reduce(function (o, k) { return o[k]; }, JSON.parse(a[0]))); } catch (e) { return ""; } }' "$(cat "$JSON")"
}
# Commands that Xcode repeats and warnings are left out: file names and options in them look like errors.
NOISE='^ *(cd |export |builtin-|CompileC |Ld |ProcessInfoPlistFile |/[^:]*/usr/bin/[a-z+-]+ )|: (warning|note): '
hit() { LC_ALL=C grep -Ev "$NOISE" "$OUT" | LC_ALL=C grep -Eic -e "$1" >/dev/null; }
older_than() { # older_than 16.3 16.4
  local a1 a2 b1 b2
  IFS=. read -r a1 a2 _ <<<"$1"; IFS=. read -r b1 b2 _ <<<"$2"
  [ "${a1:-0}" -lt "${b1:-0}" ] || { [ "${a1:-0}" -eq "${b1:-0}" ] && [ "${a2:-0}" -lt "${b2:-0}" ]; }
} 2>/dev/null

# ---------- what an error means ----------
OFFLINE='Internet connection appears to be offline|NSURLErrorDomain|Could not connect to the server|network connection was lost'
explain() { # looks at $OUT; sets KIND, WHY and FIX
  KIND=other
  WHY="Apple's tools reported a problem that this installer does not know."
  FIX="Try again once. If it stays, send the file data/iphone-install.log to whoever helps you."
  if hit '\.(m|h|mm|c):[0-9]+:[0-9]+: (fatal )?error:|Undefined symbols|linker command failed'; then
    KIND=code; WHY="The app's own source code does not fit this version of Xcode. You did nothing wrong."
    FIX="Send the file data/iphone-install.log: it shows the line that needs a change."
  elif hit 'have not agreed to the Xcode license|Xcode license agreement|xcodebuild -license'; then
    KIND=retry; WHY="Xcode's licence has not been accepted yet."; FIX="Open Xcode, click Agree, then try again."
  elif hit 'not been explicitly trusted|profile has not been.*trusted'; then
    KIND=trust; WHY="The iPhone does not trust your Apple ID as a developer yet."; FIX="See the steps below."
  elif hit 'Developer Mode (is )?(disabled|not enabled|off)|enable Developer Mode|developerModeDisabled'; then
    KIND=devmode; WHY="Developer Mode is off on the iPhone."; FIX="On the iPhone: Settings > Privacy & Security > Developer Mode."
  elif hit 'maximum number of (installed )?apps|installed apps using a free developer|0xe8008021'; then
    KIND=retry; WHY="This iPhone already has 3 apps from a free Apple ID, and Apple allows no more than 3."
    FIX="Delete one of those apps from the iPhone, then try again."
  elif hit 'maximum App ID|App ID limit|App IDs every 7 days|maximum number of App IDs'; then
    KIND=stop; WHY="A free Apple ID can register only 10 apps in 7 days, and yours has reached that. RoomSync counts as 2 of them."
    FIX="Wait a few days, or run the installer again and choose another team. A RoomSync that is on the iPhone already stays there."
  elif hit 'Failed Registering Bundle Identifier|cannot be registered to your development team|different string|app identifier .* not available'; then
    KIND=stop; WHY="Apple says that the app's name tag (its bundle identifier) already belongs to somebody else."
    FIX="Run the installer again and choose another team, or send the log."
  elif hit 'is not prefixed with the parent app|not signed with the same certificate as the parent|bundle version of an app extension|CFBundleVersion of an app extension'; then
    KIND=parts; WHY="The app and its part that plays the sound of other apps do not fit together."
    FIX="Try again: I make both afresh, which takes a little longer."
  elif hit 'Appex ?Bundle|(invalid|unknown) (app )?extension|extension point .*(not found|unknown|invalid)'; then
    KIND=code; WHY="The iPhone refuses the part of the app that plays the sound of other apps. You did nothing wrong."
    FIX="Send the file data/iphone-install.log: it shows what the iPhone said."
  elif hit 'maximum number of certificates|already have a current .*certificate|certificate request is pending'; then
    KIND=retry; WHY="Your Apple ID already has as many signing certificates as Apple allows."
    FIX="In Xcode: Settings > Accounts > your Apple ID > Manage Certificates, delete an old one, then try again."
  elif hit 'License Agreement.*(updated|review|accept)|PLA Update|agreement.*(updated|expired)'; then
    KIND=retry; WHY="Apple has new terms that you must accept first."
    FIX="Sign in at https://developer.apple.com/account, accept them, then try again."
  elif hit 'No Accounts?( for Team)?[:" ]|No Account for|session has expired|Unable to log in|missing Xcode-(Username|Token)|sign in (to|with) .*(account|Apple)|authentication failed'; then
    KIND=account; WHY="Xcode is not signed in with your Apple ID, or the sign-in is too old."
    FIX="In Xcode: Settings > Accounts, sign in there, then try again."
  elif hit 'iOS [0-9.]+ is not installed|platform .*not installed|install the platform'; then
    KIND=platform; WHY="Xcode is there, but its part for iPhones is not installed yet."; FIX="It has to be downloaded once."
  elif hit 'No space left on device|not enough (free |disk |storage )?space|InsufficientStorage|insufficient storage'; then
    KIND=retry; WHY="There is not enough free space on the Mac or on the iPhone."; FIX="Free some space, then try again."
  elif hit 'errSecInternalComponent|User interaction is not allowed|errSecAuthFailed|User canceled the operation'; then
    KIND=retry; WHY="macOS did not let Xcode use your signing key."
    FIX="Try again. When a macOS window asks about the key, type your Mac password there and click Always Allow."
  elif hit 'resource fork, Finder information'; then
    KIND=retry; WHY="Finder added marks to the files that signing does not accept."; FIX="Try again: the copy is made fresh each time."
  elif hit 'requires a newer version of iOS|DeviceOSVersionTooLow|lower than the (minimum|deployment)|MinimumOSVersion|deployment target.*(newer|higher) than|doesn.t match .*deployment target'; then
    KIND=stop; WHY="The iOS on this iPhone is too old: RoomSync needs iOS $MIN_IOS or newer."
    FIX="On the iPhone: Settings > General > Software Update."
  elif hit 'not be supported by this version of Xcode|developer disk image could not|newer version of Xcode|No matching.*DeviceSupport|DDI.*(could not|not found)'; then
    KIND=retry; WHY="This Xcode is older than the iOS on your iPhone."
    FIX="Update Xcode in the App Store (or Xcode > Settings > Components), then try again."
  elif hit 'device (is|was) (still )?locked|passcode.?protected|Unlock .* to continue|could not be,? unlocked|DeviceLocked|because it is locked|Reason: Locked'; then
    KIND=locked; WHY="The iPhone is locked."; FIX="Unlock it, keep the screen on, then try again."
  elif hit 'application-identifier entitlement|MismatchedApplicationIdentifier'; then
    KIND=retry; WHY="An older RoomSync from another Apple ID is on the iPhone."; FIX="Delete the RoomSync app from the iPhone, then try again."
  elif hit 'no devices from which to generate|device.*(is not|isn.t|not) registered|include the currently selected device'; then
    KIND=retry; WHY="Apple does not know this iPhone as one of your test phones yet."
    FIX="Keep the iPhone on the cable and unlocked, then try again: it is registered on the way."
  elif hit 'Unable to verify app|internet connection (is )?required|requires an internet connection'; then
    KIND=retry; WHY="The iPhone must ask Apple once whether the app is all right, and it has no internet."
    FIX="Turn on Wi-Fi or mobile data on the iPhone, then try again."
  elif hit "$OFFLINE"; then
    KIND=retry; WHY="The Mac could not reach Apple."; FIX="Check the Mac's internet connection, then try again."
  elif hit 'provisioning profile|No profiles for|0xe80080(15|16|17|18|1c)|requires a (development team|provisioning)|Signing for .* requires'; then
    KIND=retry; WHY="Apple did not give out the permit (provisioning profile) for this app and this iPhone."
    FIX="Check the Mac's internet connection and Xcode > Settings > Accounts, then try again."
  elif hit 'tunnel|timed out|disconnected|connection.*(interrupted|invalidated|lost|reset)|NWError|Network is (down|unreachable)|RemotePairing|not connected|(find|locate).*(device|destination)|device.*not (found|available)'; then
    KIND=retry; WHY="The connection between the Mac and the iPhone broke."
    FIX="Use a cable, unlock the iPhone, turn off a VPN if you have one, unplug and plug in again, then try again."
  fi
  log "= $KIND: $WHY"
}

xcode_by_hand() { # the way out when the automatic way does not work
  if [ -d "$SRC/RoomSync.xcodeproj" ]; then
    gap
    if [ -z "$GROUP" ]; then # Apple refused the App Group: Xcode must not stop at it again
      sed '/CODE_SIGN_ENTITLEMENTS = /d' "$SRC/RoomSync.xcodeproj/project.pbxproj" >"$TMP/pbx" && cp "$TMP/pbx" "$SRC/RoomSync.xcodeproj/project.pbxproj"
    fi
    say "I open the project in Xcode. There it takes three steps:" \
      "  1. In the bar at the top, click the device name next to RoomSync and choose your iPhone." \
      "  2. In the list on the left click the blue RoomSync, then Signing & Capabilities, and choose your name at Team." \
      "     Do that for both names in the list there: RoomSync and RoomSyncBroadcast." \
      "  3. Click the play button at the top left. Keep the iPhone unlocked."
    run 30 open -a "$XCODE" "$SRC/RoomSync.xcodeproj"
  fi
  finish 1 "NOT INSTALLED BY THIS WINDOW" "Finish it in Xcode with the three steps, or double-click this installer again."
}

again() { # tells what is wrong and asks; comes back only for another try
  local how="Press Return to try again, type x to open it in Xcode, or q to stop:"
  [ "$KIND" = download ] && how="Press Return to try again, or q to stop:"
  gap
  say "What went wrong: $WHY" "What to do:      $FIX"
  [ "$KIND" = code ] && finish 1 "NOT INSTALLED" "$WHY" "$FIX"
  [ "$KIND" = stop ] && finish 1 "NOT INSTALLED" "$WHY" "$FIX"
  ask "$how" || finish 1 "NOT INSTALLED YET" "$WHY" "$FIX"
  case "$ANSWER" in
    x | X) [ "$KIND" = download ] || xcode_by_hand ;;
    q | Q) finish 1 "NOT INSTALLED YET" "$WHY" "$FIX" ;;
  esac
}

# ---------- 1 Xcode ----------
find_xcode() {
  local d
  for d in "$DEVELOPER_DIR" "$(xcode-select -p 2>/dev/null)" "$APPS/Xcode.app/Contents/Developer" \
    "$APPS"/Xcode*.app/Contents/Developer "$HOME"/Applications/Xcode*.app/Contents/Developer \
    "$(mdfind "kMDItemCFBundleIdentifier == 'com.apple.dt.Xcode'" 2>/dev/null | head -1)/Contents/Developer"; do
    # the Command Line Tools alone have no iPhone part
    if [ -d "$d/Platforms/iPhoneOS.platform" ]; then DEVELOPER_DIR="$d"; export DEVELOPER_DIR; return 0; fi
  done
  return 1
}

check_xcode() {
  local rounds
  step 1 "Xcode"
  if ! find_xcode; then
    run 20 open "macappstore://apps.apple.com/app/id497799835"
    finish 1 "XCODE IS MISSING" "Apple's free program Xcode is needed to put an app on an iPhone." \
      "1. Install Xcode from the App Store (it is large, so give it time) and open it once." "2. Double-click this installer again."
  fi
  XCODE="${DEVELOPER_DIR%/Contents/Developer}"
  log "using $XCODE"
  rounds=0
  while :; do
    if ! run 120 xcodebuild -license check; then
      say "Xcode's licence is not accepted yet."
    elif ! run 120 xcodebuild -checkFirstLaunchStatus; then
      say "Xcode has not finished its first start."
    else
      break
    fi
    # the check itself can be wrong: after two rounds go on, the build tells more
    rounds=$((rounds + 1)); [ "$rounds" -gt 2 ] && { say "I go on anyway."; break; }
    run 30 open -a "$XCODE"
    say "I opened Xcode. Accept the licence there, let it install its components (choose iOS if it asks)," \
      "and wait until its welcome window shows." \
      "(If a macOS window asks for your Mac password, that is Apple's installer. Never type it in this window.)"
    ask "Press Return when Xcode is ready:" || finish 1 "XCODE IS NOT READY" "Open Xcode once, accept the licence, then run this again."
  done
  run 120 xcodebuild -version
  XCODE_VERSION="$(sed -n 's/^Xcode //p' "$OUT" | head -1)"
  if older_than "${XCODE_VERSION:-99}" 15; then
    finish 1 "XCODE IS TOO OLD" "You have Xcode $XCODE_VERSION. Update it in the App Store (15 or newer), then run this again."
  fi
  if [ "$(js 'function run(a) { return a[0]; }' ok)" != ok ]; then log "! osascript cannot run JavaScript: device details are not readable"; fi
  say "OK: Xcode $XCODE_VERSION"
}

# ---------- 2 iPhone ----------
# One line for each device: state|type|id|udid|iOS version|name
READ_DEVICES='function run(a) {
  var d; try { d = JSON.parse(a[0]).result.devices || []; } catch (e) { return ""; }
  var clean = function (s) { return String(s || "").replace(/[|\r\n]/g, " "); };
  return d.map(function (x) {
    var h = x.hardwareProperties || {}, c = x.connectionProperties || {}, p = x.deviceProperties || {};
    var type = h.deviceType || (/^(iPhone|iPad)/.exec(h.productType || "") || [""])[0];
    if ((type !== "iPhone" && type !== "iPad") || h.reality === "virtual" || h.reality === "simulated") return "";
    var state = c.pairingState && c.pairingState !== "paired" ? "untrusted" : c.tunnelState === "unavailable" ? "away" : c.transportType === "wired" ? "cable" : "wifi";
    return [state, type, x.identifier, h.udid, p.osVersionNumber, p.name || h.marketingName || type].map(clean).join("|");
  }).filter(Boolean).join("\n");
}'

look_for_phones() { # look_for_phones <how many looks before this one>
  local slow=""
  : >"$PHONES"
  if device 40 list devices || [ -s "$JSON" ]; then
    [ $(($1 % 5)) -eq 0 ] || slow=1 # the second way is slow: only at every fifth look
    js "$READ_DEVICES" "$(cat "$JSON" 2>/dev/null)" >"$PHONES"
    if ! grep -q . "$PHONES" && [ -s "$JSON" ]; then log "device list as JSON:"; head -c 6000 "$JSON" >>"$LOG"; log ""; fi
  fi
  if [ -z "$slow" ] && ! grep -q . "$PHONES"; then
    run 60 xcrun xctrace list devices
    # "Name (18.1) (00008120-000A1B2C3D4E5F60)" before the first heading after "== Devices =="
    awk '/^== /{on = ($0 == "== Devices ==")} on' "$OUT" | grep -iv 'watch' |
      sed -nE 's/^(.*) \(([0-9][0-9.]*)\) \(([0-9A-Fa-f]{8}-[0-9A-Fa-f]{16}|[0-9a-f]{40})\)$/cable|iPhone|\3|\3|\2|\1/p' >"$PHONES"
  fi
  log "devices:"; cat "$PHONES" >>"$LOG"
}

phone_on_usb() { ioreg -p IOUSB -w 0 2>/dev/null | grep -Eq 'iPhone|iPad'; }

choose_phone() { # from $PHONES into STATE TYPE DEV UDID IOS NAME
  local n i line list="$TMP/choice"
  grep '^cable|' "$PHONES" >"$list"
  grep -q '|iPhone|' "$list" || grep '^wifi|iPhone|' "$PHONES" >>"$list"
  n=$(grep -c . "$list")
  [ "$n" -gt 0 ] || return 1
  i=1
  if [ "$n" -gt 1 ]; then
    gap; say "There are several devices:"
    while IFS='|' read -r _ TYPE _ _ IOS NAME; do say "  $i) $NAME ($TYPE, iOS $IOS)"; i=$((i + 1)); done <"$list"
    while :; do
      ask "Type the number of the one you want and press Return:" || finish 1 "NO IPHONE CHOSEN" "Run the installer again and type a number."
      case "$ANSWER" in '' | *[!0-9]*) ;; *) [ "$ANSWER" -ge 1 ] && [ "$ANSWER" -le "$n" ] && break ;; esac
      say "Please type a number from 1 to $n."
    done
    i=$ANSWER
  fi
  line="$(sed -n "${i}p" "$list")"
  IFS='|' read -r STATE TYPE DEV UDID IOS NAME <<<"$line"
  [ -n "$UDID" ] || UDID="$DEV"
  [ -n "$DEV" ] || DEV="$UDID"
}

find_phone() {
  local looks=0 said="" now
  step 2 "Your iPhone"
  while :; do
    look_for_phones "$looks"
    choose_phone && break
    if grep -q '^untrusted|' "$PHONES"; then now=trust
    elif phone_on_usb; then now=trust
    else now=none; fi
    if [ "$now" != "$said" ]; then
      [ -n "$said" ] && gap
      if [ "$now" = trust ]; then
        say "The Mac notices an iPhone, but may not talk to it yet." \
          "  1. Keep it on the cable and unlock it." "  2. Tap Trust when it asks \"Trust This Computer?\", and type the iPhone's code." \
          "  3. No question? Unplug the cable and plug it in again."
        DEV="$(sed -n 's/^untrusted|[^|]*|\([^|]*\)|.*/\1/p' "$PHONES" | head -1)"
        [ -n "$DEV" ] && device 20 manage pair --device "$DEV"
      else
        say "I do not see an iPhone yet." \
          "  1. Connect it to this Mac with a cable, and unlock it." \
          "  2. If the Mac asks whether the accessory may connect, click Allow." \
          "  3. Still nothing? Try another cable: some cables only charge."
      fi
      say "I keep looking by myself. (Control-C stops.)"
      said=$now
    fi
    looks=$((looks + 1)); dot
    [ "$looks" -ge "$MAX_LOOKS" ] && finish 1 "NO IPHONE FOUND" "Connect the iPhone with a cable, unlock it, tap Trust, then run this again."
    sleep "$POLL"
  done
  [ "$looks" -gt 0 ] && gap
  if [ -n "$IOS" ] && older_than "$IOS" "$MIN_IOS"; then
    finish 1 "THE IOS ON THIS IPHONE IS TOO OLD" "\"$NAME\" has iOS $IOS. RoomSync needs iOS $MIN_IOS or newer." \
      "On the iPhone: Settings > General > Software Update. Then run this again."
  fi
  say "OK: \"$NAME\", iOS $IOS"
  [ "$STATE" = wifi ] && say "It is connected over Wi-Fi. That works, but a cable is quicker and safer."
  return 0
}

wait_unlocked() { # never waits for ever: if the phone's answer makes no sense, go on and let the next step tell
  local looks=0
  while device 30 device info lockState --device "$DEV" && [ "$(value result.passcodeRequired)" = true ]; do
    [ "$looks" -eq 0 ] && say "The iPhone is locked. Unlock it and keep its screen on. I go on by myself."
    looks=$((looks + 1)); dot
    if [ "$looks" -ge 40 ] || [ "$looks" -ge "$MAX_LOOKS" ]; then log "! still locked, going on"; break; fi
    sleep "$POLL"
  done
  [ "$looks" -gt 0 ] && gap
  return 0
}

# ---------- 3 Developer Mode ----------
devmode() { device 40 device info details --device "$DEV"; MODE="$(value result.deviceProperties.developerModeStatus)"; log "developer mode: ${MODE:-unknown}"; }

check_devmode() {
  local looks=0
  step 3 "Developer Mode on the iPhone"
  wait_unlocked
  devmode
  if [ "$MODE" = disabled ]; then
    say "Developer Mode is off. Apple wants it on for apps that do not come from the App Store." \
      "  1. On the iPhone open Settings > Privacy & Security, scroll to the very bottom, tap Developer Mode." \
      "  2. Turn it on and tap Restart." \
      "  3. After the restart unlock the iPhone, tap Turn On, and type the iPhone's code." \
      "Developer Mode is not in the list? Close Settings on the iPhone, open it again, and look once more." \
      "I keep looking by myself. (Control-C stops.)"
    while [ "$MODE" != enabled ]; do
      looks=$((looks + 1)); dot
      [ "$looks" -ge "$MAX_LOOKS" ] && finish 1 "DEVELOPER MODE IS STILL OFF" "Turn it on with the steps above, then run this again."
      sleep "$POLL"
      devmode
    done
    gap
    wait_unlocked
  fi
  if [ "$MODE" = enabled ]; then say "OK: Developer Mode is on"; else say "I could not read whether Developer Mode is on. I go on, the next steps will tell."; fi
}

# ---------- 4 signing team ----------
# One line for each team: id|free or paid|name
# shellcheck disable=SC2016 # JavaScript, not shell
READ_TEAMS='function run(a) {
  var seen = {}, out = [], m, block = /\{[^{}]*\}/g;
  while ((m = block.exec(a[0]))) {
    var get = function (k) {
      var r = new RegExp("\"?" + k + "\"?\\s*=\\s*(\"((?:[^\"\\\\]|\\\\.)*)\"|[^;]*);").exec(m[0]);
      return r ? (r[2] !== undefined ? r[2] : r[1]).replace(/\\+U([0-9a-fA-F]{4})/g, function (_, h) { return String.fromCharCode(parseInt(h, 16)); }).replace(/\\(.)/g, "$1") : "";
    };
    var id = get("teamID").trim(), name = get("teamName").replace(/[|\r\n]/g, " ").trim();
    if (!/^[A-Z0-9]{10}$/.test(id) || seen[id]) continue;
    seen[id] = 1;
    var free = /^(1|YES|true)$/i.test(get("isFreeProvisioningTeam").trim()) || /personal/i.test(get("teamType") + name);
    out.push([id, free ? "free" : "paid", name || id].join("|"));
  }
  return out.join("\n");
}'

look_for_teams() {
  local key
  : >"$TEAMS"
  for key in IDEProvisioningTeamByIdentifier IDEProvisioningTeams; do
    run 20 defaults read com.apple.dt.Xcode "$key" && js "$READ_TEAMS" "$(cat "$OUT")" | grep . >>"$TEAMS"
  done
  # Without a list from Xcode: certificates in the keychain know their team too (their OU, not the code after the name).
  [ -s "$TEAMS" ] || teams_from_certificates
  awk -F'|' '!seen[$1]++' "$TEAMS" >"$TEAMS.once" && mv -f "$TEAMS.once" "$TEAMS"
  log "teams:"; cat "$TEAMS" >>"$LOG"
}

teams_from_certificates() {
  local cn subject id name
  run 20 security find-identity -v -p codesigning
  sed -nE 's/.*"((Apple Development|iPhone Developer): [^"]*)".*/\1/p' "$OUT" | sort -u >"$TMP/names"
  while IFS= read -r cn; do
    subject="$(security find-certificate -c "$cn" -p 2>/dev/null | openssl x509 -noout -subject 2>/dev/null)"
    id="$(printf '%s\n' "$subject" | sed -nE 's/.*OU *= *([A-Z0-9]{10}).*/\1/p')"
    name="$(printf '%s\n' "$subject" | sed -nE 's/.*[,\/] *O *= *"?([^,"\/|]*).*/\1/p')"
    [ -n "$id" ] && printf '%s|unknown|%s\n' "$id" "${name:-$id}" >>"$TEAMS"
  done <"$TMP/names"
}

describe_team() {
  case "$1" in
    free) echo "free Apple ID: the app runs 7 days for each install" ;;
    paid) echo "paid developer account: the app runs about a year" ;;
    *) echo "from a certificate on this Mac" ;;
  esac
}

pick_team() { # pick_team <line number>
  local line
  line="$(sed -n "${1}p" "$TEAMS")"
  IFS='|' read -r TEAM TEAM_KIND TEAM_NAME <<<"$line"
}

check_team() {
  local n i id kind name saved
  step 4 "Your Apple ID as the app's maker"
  look_for_teams
  while ! grep -q . "$TEAMS"; do
    run 30 open -a "$XCODE"
    say "Apple wants to know who made the app. A normal, free Apple ID is enough. I opened Xcode:" \
      "  1. In the menu bar at the top choose Xcode > Settings, then Accounts." \
      "  2. Click +, choose Apple ID (or Apple Account), and sign in there." \
      "  3. Your name with \"(Personal Team)\" appears. Click it, then Manage Certificates, then + > Apple Development, then Done." \
      "Your password goes only into Apple's window, never into this one."
    ask "Press Return when that is done (q stops):" || finish 1 "NO APPLE ID IN XCODE YET" "Sign in at Xcode > Settings > Accounts, then run this again."
    case "$ANSWER" in q | Q) finish 1 "NO APPLE ID IN XCODE YET" "Sign in at Xcode > Settings > Accounts, then run this again." ;; esac
    look_for_teams
    grep -q . "$TEAMS" || say "I still do not see a team."
  done
  n=$(grep -c . "$TEAMS")
  saved="$(head -1 "$TEAM_FILE" 2>/dev/null)"
  i="$(awk -F'|' -v t="$saved" 't != "" && $1 == t {print NR; exit}' "$TEAMS")"
  if [ -n "$i" ]; then
    [ "$n" -gt 1 ] && say "Using the team you chose last time. To choose again, delete the file data/iphone-team."
  elif [ "$n" -eq 1 ]; then
    i=1
  else
    say "Your Apple ID belongs to several teams:"
    i=1
    while IFS='|' read -r id kind name; do say "  $i) $name - $(describe_team "$kind")"; i=$((i + 1)); done <"$TEAMS"
    while :; do
      ask "Type the number of the team you want and press Return:" || finish 1 "NO TEAM CHOSEN" "Run the installer again and type a number."
      case "$ANSWER" in '' | *[!0-9]*) ;; *) [ "$ANSWER" -ge 1 ] && [ "$ANSWER" -le "$n" ] && break ;; esac
      say "Please type a number from 1 to $n."
    done
    i=$ANSWER
  fi
  pick_team "$i"
  echo "$TEAM" >"$TEAM_FILE"
  BUNDLE="dev.roomsync.app.$(printf '%s' "$TEAM" | tr '[:upper:]' '[:lower:]')"
  say "OK: $TEAM_NAME ($(describe_team "$TEAM_KIND"))"
  log "team $TEAM, bundle id $BUNDLE"
}

# ---------- 5 what the iPhone needs to be the host ----------
size_of() { [ -f "$1" ] && wc -c <"$1" | tr -d ' ' || echo 0; }
is_engine() { # the size first, because that is quick
  [ "$(size_of "$1")" -eq "$ENGINE_BYTES" ] && [ "$(shasum -a 256 "$1" 2>>"$LOG" | cut -d ' ' -f 1)" = "$ENGINE_SHA" ]
}

why_no_download() { # why_no_download <exit code of curl>
  local http
  http="$(sed -n 's/.*returned error: *//p' "$OUT" | tail -1)"
  KIND=download
  FIX="Check the Mac's internet connection, then try again. What is there already is kept."
  case "$1" in
    5 | 6 | 7) WHY="The Mac cannot reach GitHub. It seems to be offline, or the network blocks GitHub." ;;
    22) WHY="GitHub answered, but did not give the file (error ${http:-unknown})."
      FIX="Wait a few minutes, then try again." ;;
    23) WHY="The file could not be saved. The disk of this Mac may be full."; FIX="Free some space, then try again." ;;
    35 | 51 | 58 | 60 | 77) WHY="There is no safe connection to GitHub: something in this network, or the Mac's clock, is in the way."
      FIX="Check the date and time of the Mac, turn off a VPN or a filter, or use another network. Then try again." ;;
    *) WHY="The download broke off." ;;
  esac
  log "= $KIND: $WHY"
}

get_engine() {
  local part="$ENGINE.part" rc had tries=0
  is_engine "$ENGINE" && return 0
  rm -f "$ENGINE"
  say "This part comes from GitHub: Node.js for iPhones (nodejs-mobile 18.20.4, open source). It is a download" \
    "of 51 MB, only this once. It makes the app on the iPhone about 60 MB bigger."
  [ "$(size_of "$part")" -gt 0 ] && say "A part is here already. I go on from there."
  while ! is_engine "$part"; do
    had="$(size_of "$part")"
    if [ "$had" -lt "$ENGINE_BYTES" ]; then
      DOTS=1 run 3600 curl --fail --location --silent --show-error --proto '=https' --proto-redir '=https' \
        --connect-timeout 20 --speed-limit 1000 --speed-time 60 --retry 3 --retry-delay 2 \
        --continue-at - --output "$part" "$ENGINE_URL"
      rc=$?
      echo
      if [ "$rc" -ne 0 ]; then
        # 33 and 36: going on from the middle is not possible here, so begin again
        case "$rc" in 33 | 36) rm -f "$part" ;; esac
        # broken off on the way: go on by itself as long as it gets further
        if [ "$(size_of "$part")" -gt "$had" ] && [ "$tries" -lt 20 ]; then tries=$((tries + 1)); continue; fi
        why_no_download "$rc"
        again
        continue
      fi
      is_engine "$part" && break
    fi
    log "! size $(size_of "$part"), SHA-256 $(shasum -a 256 "$part" 2>/dev/null)"
    rm -f "$part"
    finish 1 "NOT INSTALLED: THE DOWNLOAD IS NOT THE RIGHT FILE" \
      "The file from GitHub is not exactly the one that RoomSync was made with. I deleted it and used nothing of it." \
      "Mostly the download was damaged: double-click this installer again, and it starts afresh." \
      "If this comes back, try another network. If it still comes back, send the file data/iphone-install.log."
  done
  mv -f "$part" "$ENGINE"
}

find_npm() { # npm next to a Node.js, at the same places as in start.command
  local c
  for c in "$(command -v npm)" /opt/homebrew/bin/npm /usr/local/bin/npm "$HOME"/.nvm/versions/node/*/bin/npm; do
    if [ -x "$c" ]; then NPM="$c"; return 0; fi
  done
  return 1
}

check_server() { # the RoomSync folder itself: the iPhone gets the same server as the Mac
  local f
  for f in server.js phone-host.js package.json lib public; do
    [ -e "$ROOT/$f" ] || finish 1 "FILES ARE MISSING" "\"$f\" is not in the RoomSync folder. Get the whole RoomSync folder again."
  done
  [ -f "$ROOT/node_modules/ws/package.json" ] && return 0
  if find_npm; then
    say "RoomSync has not been started on this Mac yet. I get the one small component that it needs (ws, from npm)."
    DOTS=1 run 300 env PATH="$(dirname "$NPM"):$PATH" "$NPM" --prefix "$ROOT" ci --omit=dev --ignore-scripts --no-audit --no-fund
    echo
  fi
  [ -f "$ROOT/node_modules/ws/package.json" ] && return 0
  finish 1 "START ROOMSYNC ON THE MAC FIRST" "RoomSync needs one small component (ws), and it is not here yet." \
    "1. Double-click start.command in the RoomSync folder. It gets the component by itself." \
    "2. When RoomSync is open, double-click this installer again."
}

check_host_parts() {
  step 5 "Getting the engine that lets the iPhone host"
  check_server
  get_engine
  say "OK: the iPhone can be the host too, without a Mac"
}

# ---------- 6 build ----------
copy_server() { # only what the server needs: never music, movies, data, tests or hidden files
  local to="$SRC/Server"
  mkdir -p "$to/node_modules" || return 1
  cp "$ROOT/server.js" "$ROOT/phone-host.js" "$ROOT/package.json" "$to/" || return 1
  cp -R "$ROOT/lib" "$ROOT/public" "$to/" || return 1
  cp -R "$ROOT/node_modules/ws" "$to/node_modules/" || return 1
  find "$to" -name '.*' -prune -exec rm -rf {} + || return 1
  find "$to" -type f -exec chmod 644 {} + # a file that may run would count as a program when the app is signed
}

copy_engine() { # only the part for real iPhones; the part for the simulator is twice as big and stays in the zip
  local to="$SRC/Frameworks"
  mkdir -p "$to" || return 1
  run 120 unzip -q -o "$ENGINE" 'NodeMobile.xcframework/ios-arm64/*' -d "$to" || return 1
  cat >"$to/NodeMobile.xcframework/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>AvailableLibraries</key>
	<array>
		<dict>
			<key>BinaryPath</key>
			<string>NodeMobile.framework/NodeMobile</string>
			<key>LibraryIdentifier</key>
			<string>ios-arm64</string>
			<key>LibraryPath</key>
			<string>NodeMobile.framework</string>
			<key>SupportedArchitectures</key>
			<array>
				<string>arm64</string>
			</array>
			<key>SupportedPlatform</key>
			<string>ios</string>
		</dict>
	</array>
	<key>CFBundlePackageType</key>
	<string>XFWK</string>
	<key>XCFrameworkFormatVersion</key>
	<string>1.0</string>
</dict>
</plist>
PLIST
}

copy_project() {
  local d kit="$DEVELOPER_DIR/Platforms/iPhoneOS.platform/Developer/SDKs/iPhoneOS.sdk/System/Library/Frameworks/ScreenCaptureKit.framework"
  rm -rf "$SRC"
  mkdir -p "$SRC" && cp -R "$HERE/App" "$HERE/Icons" "$HERE/RoomSync.xcodeproj" "$SRC/" || return 1
  for d in Shared Broadcast; do
    if [ -d "$HERE/$d" ]; then cp -R "$HERE/$d" "$SRC/" || return 1; fi
  done
  copy_server && copy_engine || return 1
  xattr -cr "$SRC" 2>>"$LOG"
  # Only in this copy: the team and the names (bundle ids) that follow from it, the app's and its extension's. They must not go
  # to xcodebuild as one setting for all, because each part has its own.
  sed -e "s/DEVELOPMENT_TEAM = \"\";/DEVELOPMENT_TEAM = $TEAM;/" -e "s/dev\.roomsync\.app\.\$(DEVELOPMENT_TEAM:lower)/$BUNDLE/" \
    "$HERE/RoomSync.xcodeproj/project.pbxproj" |
    # An Xcode from before iOS 27 has no ScreenCaptureKit for iPhones: the app does without it there.
    if [ -d "$kit" ]; then cat; else log "no ScreenCaptureKit in this Xcode"; sed '/ScreenCaptureKit\.framework in Frameworks/d'; fi \
      >"$SRC/RoomSync.xcodeproj/project.pbxproj"
}

# A free permit runs 7 days from the day it was made. Xcode would use an old one until its last day,
# so it is put aside before the build and put back if the build fails. The app and its extension each have one,
# and the extension's name begins with the app's, so that this finds both. A paid permit lasts long and stays,
# except one from before the App Group when the group is wanted.
permits_aside() {
  local dir f
  mkdir -p "$CACHE/old-permits"
  for dir in "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles" "$HOME/Library/MobileDevice/Provisioning Profiles"; do
    for f in "$dir"/*.mobileprovision; do
      if [ -f "$f" ] && LC_ALL=C grep -aq "$BUNDLE" "$f"; then
        if [ "$TEAM_KIND" = paid ] && { [ -z "$GROUP" ] || LC_ALL=C grep -aq "group\.$BUNDLE" "$f"; }; then continue; fi
        printf '%s\n' "$dir" >"$CACHE/old-permits/$(basename "$f").from"
        mv -f "$f" "$CACHE/old-permits/" && log "put aside: $(basename "$f")"
      fi
    done
  done
}
permits_back() {
  local f dir
  for f in "$CACHE/old-permits"/*.mobileprovision; do
    [ -f "$f" ] || continue
    dir="$(cat "$f.from" 2>/dev/null)"
    [ -d "$dir" ] && mv -f "$f" "$dir/" && log "put back: $(basename "$f")"
  done
}

# The app and its extension share a folder, an App Group. Apple may refuse that for an Apple ID; then the app is built without.
group_refused() {
  LC_ALL=C grep 'error:' "$OUT" | LC_ALL=C grep -Eiq 'application-groups|App(lication)? Groups?|provisioning profile|No profiles for|entitlement'
}
permit_has_group() { security cms -D -i "$1/embedded.mobileprovision" 2>/dev/null | grep -q "group\.$BUNDLE"; }

xcode_build() { # xcode_build <arguments that say for which device>
  [ -n "$GROUP" ] || set -- "$@" CODE_SIGN_ENTITLEMENTS= RS_APP_GROUP= # empty for both targets
  DOTS=1 run 1800 xcodebuild -project "$SRC/RoomSync.xcodeproj" -configuration Release "$@" \
    -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
    DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_STYLE=Automatic build
}

no_destination() { hit 'Unable to find a (destination|device)|Ineligible destinations|Timed out waiting for all destinations'; }
NOT_INSTALLED='iOS [0-9.]+ is not installed|platform .*not installed|install the platform'

try_build() {
  xcode_build -scheme RoomSync -destination "id=$UDID" -destination-timeout 60 -derivedDataPath "$DERIVED" && return 0
  if no_destination && ! hit "$NOT_INSTALLED"; then
    log "! this device is not a destination, trying any iOS device"
    xcode_build -scheme RoomSync -destination "generic/platform=iOS" -derivedDataPath "$DERIVED" && return 0
  fi
  if hit "$NOT_INSTALLED"; then
    # Building without a destination often works without the big download, if Apple knows the phone already.
    cp "$OUT" "$TMP/first"
    log "! iOS platform reported missing, trying without a destination"
    xcode_build -target RoomSync -sdk iphoneos SYMROOT="$DERIVED/Build/Products" OBJROOT="$DERIVED/Build/Intermediates.noindex" && return 0
    hit '\.(m|h|mm|c):[0-9]+:[0-9]+: (fatal )?error:' || cp "$TMP/first" "$OUT"
  fi
  return 1
}

get_platform() {
  local free
  gap
  say "$WHY" "Apple's download is large: about 8 to 10 GB. It can take from 10 minutes to over an hour." "It is needed once for each new Xcode."
  free=$(($(df -Pk "$HOME" 2>/dev/null | awk 'NR == 2 {print $4}') / 1048576))
  [ "$free" -gt 0 ] && say "Free space on this Mac: $free GB (25 GB or more is good)."
  ask "Press Return to download it now, or type q to stop:" || finish 1 "NOT INSTALLED YET" "$WHY" "Run this again to download it."
  case "$ANSWER" in q | Q) finish 1 "NOT INSTALLED YET" "$WHY" "Run this again to download it, or use Xcode > Settings > Components." ;; esac
  log "\$ xcodebuild -downloadPlatform iOS"
  xcodebuild -downloadPlatform iOS </dev/null 2>&1 | tee "$OUT"
  if [ "${PIPESTATUS[0]}" -ne 0 ]; then
    tr '\r' '\n' <"$OUT" | tail -40 >>"$LOG"
    KIND=retry; WHY="The download did not finish."; FIX="Check the internet connection and the free space, then try again."
    again
    return
  fi
  log "-> downloaded"
}

make_app() { # comes back only with a built app in $APP
  local wish=$GROUP # what to begin with after each question
  while :; do
    copy_project || finish 1 "NOT INSTALLED" "I could not copy the project to $CACHE." "Is the disk full?"
    rm -rf "$DERIVED/Build/Products"
    permits_aside
    log "App Group: ${GROUP:-none}"
    if try_build; then
      APP="$(find "$DERIVED/Build/Products" -type d -name RoomSync.app 2>/dev/null | head -1)"
      if [ -n "$APP" ]; then rm -rf "$CACHE/old-permits"; return 0; fi
      echo "the build gave no app" >>"$OUT"
    fi
    echo
    permits_back
    explain
    # These have another cause, and without the group it would be the same.
    case "$KIND" in code | platform | account | locked | devmode) ;; *)
      if [ -n "$GROUP" ] && ! hit "$OFFLINE" && group_refused; then
        say "It did not work with a shared folder (App Group) for the app's two parts. No problem: I build it without."
        GROUP=""
        continue
      fi ;;
    esac
    case "$KIND" in
      platform) get_platform ;;
      locked) say "$WHY"; wait_unlocked; again ;;
      devmode) check_devmode; again ;;
      account) run 30 open -a "$XCODE"; again ;;
      parts) rm -rf "$DERIVED"; again ;;
      *) again ;;
    esac
    GROUP=$wish
  done
}

build_app() {
  step 6 "Building the app"
  if ! ls "$HERE"/App/*.m >/dev/null 2>&1 || [ ! -f "$HERE/RoomSync.xcodeproj/project.pbxproj" ] ||
    { grep -q RoomSyncBroadcast "$HERE/RoomSync.xcodeproj/project.pbxproj" && [ ! -f "$HERE/Broadcast/Info.plist" ]; }; then
    finish 1 "FILES ARE MISSING" "The folder iphone is not complete. Get the whole RoomSync folder again."
  fi
  say "This takes a minute or two, the first time a little longer." \
    "If macOS asks whether \"codesign\" may use a key: type your Mac password in that window and click Always Allow."
  # only a project that has both files with the group's name can ask for it
  if grep -q 'CODE_SIGN_ENTITLEMENTS = ' "$HERE/RoomSync.xcodeproj/project.pbxproj"; then HAS_GROUP=1; GROUP="group.$BUNDLE"; fi
  make_app
  echo
  UNTIL="$(security cms -D -i "$APP/embedded.mobileprovision" 2>/dev/null |
    awk '/<key>ExpirationDate<\/key>/ {getline; gsub(/.*<date>|<\/date>.*/, ""); print; exit}')"
  log "permit ends: ${UNTIL:-unknown}"
  if [ -n "$UNTIL" ]; then
    UNTIL="$(date -r "$(date -j -u -f '%Y-%m-%dT%H:%M:%SZ' "$UNTIL" +%s 2>/dev/null)" '+%A %e %B %Y, %H:%M' 2>/dev/null || echo "${UNTIL%%T*}")"
  fi
  group_result
  say "OK: the app is built"
}

# ---------- 7 install and open ----------
trust_steps() {
  say "RoomSync is on the iPhone. Now tell the iPhone that you trust yourself (only the first time):" \
    "  1. On the iPhone open Settings > General > VPN & Device Management." \
    "  2. Under Developer App tap your Apple ID." \
    "  3. Tap Trust, and Trust again. The iPhone needs internet for this."
}

group_result() { # for the summary and the log: which of the two it became
  [ -n "$HAS_GROUP" ] || return 0
  if [ -z "$GROUP" ]; then
    SHARING="Built WITHOUT the shared folder (App Group) for the sound of other apps: with it, the build was refused."
  else
    SHARING="Built WITH the shared folder (App Group) for the sound of other apps."
    if permit_has_group "$APP"; then log "permit of the app: has $GROUP"; else log "! permit of the app: does not name $GROUP"; fi
    if permit_has_group "$APP/PlugIns/RoomSyncBroadcast.appex"; then log "permit of the extension: has $GROUP"; else log "! permit of the extension: does not name $GROUP"; fi
  fi
}

install_app() {
  step 7 "Putting it on the iPhone"
  while :; do
    wait_unlocked
    DOTS=1 run 600 xcrun devicectl device install app --device "$DEV" "$APP" && break
    echo
    explain
    # The iPhone itself can refuse the group as well. (An application-identifier is about an old RoomSync, not about this.)
    if [ -n "$GROUP" ] && ! hit 'application-identifier' && hit 'application-groups|App Groups?|0xe8008016|invalid entitlements|entitlements? .*not (permitted|allowed|match)'; then
      say "The iPhone does not take the app with the shared folder (App Group). No problem: I build it again without."
      GROUP=""
      make_app
      echo
      group_result
      continue
    fi
    [ "$KIND" = devmode ] && check_devmode
    again
  done
  echo
  say "OK: RoomSync is on \"$NAME\""
  OPENED=""
  while :; do
    if run 90 xcrun devicectl device process launch --device "$DEV" "$BUNDLE"; then OPENED=1; break; fi
    explain
    gap
    case "$KIND" in
      trust)
        trust_steps
        ask "Press Return when that is done (s skips opening the app):" || break ;;
      locked)
        say "The iPhone is locked, so I cannot open the app. Unlock it."
        ask "Press Return to try again (s skips opening the app):" || break ;;
      *) break ;; # it is installed; opening it by hand is easy
    esac
    case "$ANSWER" in s | S) break ;; esac
  done
}

result() {
  local life
  if [ "$TEAM_KIND" = paid ]; then life="It runs until ${UNTIL:-about a year from now}."
  else life="With a free Apple ID an app runs 7 days${UNTIL:+ (this one until $UNTIL)}, and a phone can have 3 such apps."; fi
  if [ -n "$OPENED" ]; then
    finish 0 "DONE: RoomSync is on \"$NAME\" and open." \
      "On the Mac start RoomSync with start.command. Both must be in the same Wi-Fi." \
      "No Mac at hand? Tap \"Host on this iPhone\" in the app." \
      "When the iPhone asks about devices in your local network, tap Allow: that is how the devices find each other." \
      "$life" "To renew it, connect the iPhone and double-click this installer again. Your settings stay." \
      ${SHARING:+"$SHARING"}
  fi
  [ "$KIND" = trust ] && WHY="It opens after you trust it: Settings > General > VPN & Device Management."
  [ "$KIND" = other ] && WHY="I could not open it from here. That is no problem."
  finish 0 "INSTALLED: RoomSync is on \"$NAME\". Tap its icon to open it." "$WHY" \
    "On the Mac start RoomSync with start.command, or tap \"Host on this iPhone\" in the app. Use the same Wi-Fi." \
    "$life" "To renew it, connect the iPhone and double-click this installer again. Your settings stay." \
    ${SHARING:+"$SHARING"}
}

DOTS=""; DEV=""; XCODE=""; KIND=""; WHY=""; FIX=""; ANSWER=""; UNTIL=""; NPM=""; GROUP=""; HAS_GROUP=""; SHARING=""
printf '\n\033[1m  RoomSync for iPhone\033[0m\n'
echo "  This puts the RoomSync app on your iPhone. Leave the iPhone on the cable and unlocked."
log "RoomSync for iPhone, $(date), macOS $(sw_vers -productVersion 2>/dev/null) $(uname -m)"
check_xcode
find_phone
check_devmode
check_team
check_host_parts
build_app
install_app
result
