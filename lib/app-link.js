'use strict';
// The Mac app (mac/RoomSync.m) runs the server without a window. The server tells it what happens in lines of JSON on
// standard output, and stops when standard input closes: then the app is gone, however it went.
const { fingerprint } = require('./announce');

class AppLink {
  static wanted(env = process.env) { return env.ROOMSYNC_APP === '1'; }

  constructor({ input = process.stdin, output = process.stdout, onGone = () => {} } = {}) {
    this.output = output;
    this.last = '';
    output.on?.('error', () => {});
    const text = (parts) => parts.map((p) => (p instanceof Error ? p.stack : typeof p === 'string' ? p : JSON.stringify(p))).join(' ').trim();
    for (const f of ['log', 'info', 'warn', 'error']) console[f] = (...parts) => { const line = text(parts); if (line) this.tell({ t: 'log', line: line.slice(0, 2000) }); };
    input.on('error', onGone);
    input.on('end', onGone);
    input.on('close', onGone);
    input.resume();
  }

  tell(msg) { try { this.output.write(`${JSON.stringify(msg)}\n`); } catch { /* the app is gone */ } }

  /** After the start, and again when the network changed. */
  running(app) {
    this.tell({ t: 'running', port: app.port, url: `https://localhost:${app.port}`, urls: app.urls(), fp: fingerprint(app.cert()) });
  }

  /** n = other devices in the room; here = the page is open on this Mac; updated = a restart brings a new version. */
  watch(app) {
    const look = () => {
      const on = app.room.online();
      const here = on.some((d) => d.client?.machine === 'self');
      const msg = { t: 'room', n: on.length - (here ? 1 : 0), here, updated: !!app.room.outdated };
      const key = JSON.stringify(msg);
      if (key !== this.last) { this.last = key; this.tell(msg); }
    };
    look();
    this.timer = setInterval(look, 700);
    this.timer.unref();
  }
}

module.exports = { AppLink };
