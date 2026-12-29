'use strict';
// Reads and controls the Spotify desktop app with AppleScript. The scripts are fixed texts; the only
// value that comes from outside (the seek position) is a checked number, passed as an argument.
const { EventEmitter } = require('node:events');
const { execFile } = require('node:child_process');
const fs = require('node:fs');

const SEP = '\u001f';
const OSASCRIPT = '/usr/bin/osascript';
const DENIED = 'macOS does not let RoomSync control Spotify. Open System Settings > Privacy & Security > Automation, '
  + `and enable Spotify under ${process.env.ROOMSYNC_APP === '1' ? 'RoomSync' : 'Terminal (or the app that started RoomSync)'}.`;

// Asking an app that is not running would start it, so each script looks first.
const guarded = (body) => `on run argv
if application "Spotify" is running then
tell application "Spotify"
${body}
end tell
else
return "off"
end if
end run`;

// Whole milliseconds, because AppleScript writes decimals with a comma on a Dutch Mac.
const POLL = guarded(`set s to character id 31
set st to "stopped"
if player state is playing then set st to "playing"
if player state is paused then set st to "paused"
try
set t to current track
return st & s & ((player position * 1000) as integer) & s & (duration of t) & s & (name of t) & s & (artist of t) & s & (album of t)
on error number n
if n is -1743 then error number n
return st
end try`);

const COMMANDS = {
  toggle: guarded('playpause'),
  play: guarded('play'),
  pause: guarded('pause'),
  next: guarded('next track'),
  previous: guarded('previous track'),
  seek: guarded('set player position to ((item 1 of argv) as integer) / 1000'),
};

function parseNumber(text) {
  const n = Number(String(text).trim().replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Output of POLL -> now-playing object (seconds), or null when Spotify is off or has no track. */
function parseNow(stdout) {
  const parts = String(stdout).replace(/\r?\n$/, '').split(SEP);
  if (parts.length < 6) return null;
  const [state, position, duration, title, artist, album] = parts;
  return {
    title, artist, album,
    playing: state === 'playing',
    position: parseNumber(position) / 1000,
    duration: parseNumber(duration) / 1000,
  };
}

class Spotify extends EventEmitter {
  static supported() {
    return process.platform === 'darwin' && fs.existsSync(OSASCRIPT);
  }

  /** `exec` has the signature of child_process.execFile and is replaceable for tests. */
  constructor({ exec = execFile, intervalMs = 1000 } = {}) {
    super();
    this.exec = exec;
    this.intervalMs = intervalMs;
    this.polling = 0; // number of the current polling run, 0 = off
    this.runs = 0;
    this.denied = false;
    this.last = undefined;
  }

  #run(file, args, timeout) {
    return new Promise((resolve, reject) => {
      this.exec(file, args, { timeout, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) reject(Object.assign(err, { stderr: String(stderr || '') }));
        else resolve(String(stdout));
      });
    });
  }

  // Long, because the very first call waits until the user answers macOS's question.
  #script(script, ...args) {
    return this.#run(OSASCRIPT, ['-e', script, ...args], 60_000);
  }

  /** Starts Spotify in the background. Never rejects: {ok, message}. */
  async launch() {
    try {
      await this.#run('/usr/bin/open', ['-g', '-a', 'Spotify'], 15_000);
      return { ok: true, message: '' };
    } catch {
      return { ok: false, message: 'The Spotify app could not be opened. Is it installed on this Mac?' };
    }
  }

  /** action: toggle, play, pause, next, previous or seek (position in seconds). Never rejects: {ok, message}. */
  async command(action, position) {
    if (!Object.hasOwn(COMMANDS, action)) return { ok: false, message: 'Unknown Spotify command.' };
    const args = [];
    if (action === 'seek') {
      if (typeof position !== 'number' || !Number.isFinite(position) || position < 0 || position > 86_400)
        return { ok: false, message: 'Invalid position.' };
      args.push(String(Math.round(position * 1000)));
    }
    try {
      const out = await this.#script(COMMANDS[action], ...args);
      if (out.trim() === 'off') return { ok: false, message: 'The Spotify app is not open.' };
      return { ok: true, message: '' };
    } catch (err) {
      if (this.#isDenial(err)) return { ok: false, message: DENIED };
      return { ok: false, message: 'Spotify did not accept the command.' };
    }
  }

  startPolling() {
    if (this.polling) return;
    this.polling = ++this.runs;
    this.last = undefined;
    this.#poll(this.polling);
  }

  stopPolling() {
    this.polling = 0;
    clearTimeout(this.timer);
  }

  async #poll(run) {
    const started = Date.now();
    let now = null;
    try {
      now = parseNow(await this.#script(POLL));
      this.denied = false;
    } catch (err) {
      this.#isDenial(err);
    }
    if (run !== this.polling) return;
    if (now || this.last !== null) this.emit('now', now); // null only once
    this.last = now;
    if (run !== this.polling) return; // a listener may have stopped it
    const wait = this.denied ? this.intervalMs * 10 : Math.max(this.intervalMs / 5, this.intervalMs - (Date.now() - started));
    this.timer = setTimeout(() => this.#poll(run), wait);
  }

  /** Reports a refused Automation permission, once until it works again. */
  #isDenial(err) {
    if (!/-1743\b/.test(`${err.stderr} ${err.message}`)) return false;
    if (!this.denied) {
      this.denied = true;
      // Without a listener, Node would end the server on 'error'.
      if (this.listenerCount('error')) this.emit('error', { message: DENIED });
    }
    return true;
  }
}

module.exports = { Spotify, parseNow };
