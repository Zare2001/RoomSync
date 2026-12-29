'use strict';
// Tells phones on the same network that a room is here (Bonjour), so that nobody has to type an address.
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const { localHostName } = require('./net');

const DNS_SD = '/usr/bin/dns-sd';

/** SHA-256 of the certificate as phones see it: 64 hex digits. */
const fingerprint = (pem) => new crypto.X509Certificate(pem).fingerprint256.replace(/:/g, '').toLowerCase();

function computerName() {
  let name = '';
  try {
    name = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { /* fall back below */ }
  name = (name || localHostName().replace(/\.local$/, '') || 'RoomSync').replace(/[\u0000-\u001f\u007f]/g, '');
  while (Buffer.byteLength(name) > 63) name = [...name].slice(0, -1).join(''); // Bonjour's limit
  return name;
}

class Announcer {
  constructor({ run = spawn, name = computerName, retryMs = 5000 } = {}) {
    Object.assign(this, { run, name, retryMs });
    this.child = null;
    this.key = '';
    this.tries = 0;
    this.onExit = () => this.child?.kill();
  }

  static supported() { return process.platform === 'darwin'; }

  /** Call again when the port or the certificate changed. */
  start({ port, cert }) {
    const key = `${port} ${fingerprint(cert)}`;
    if (key === this.key) return;
    this.stop();
    this.key = key;
    this.tries = 0;
    process.on('exit', this.onExit);
    this.launch();
  }

  launch() {
    const [port, fp] = this.key.split(' ');
    const child = this.child = this.run(DNS_SD, ['-R', this.name(), '_roomsync._tcp', 'local', port, 'v=1', `fp=${fp}`], { stdio: 'ignore' });
    const gone = () => {
      if (this.child !== child) return;
      this.child = null;
      if (++this.tries > 5) return; // phones can still scan the QR code
      this.timer = setTimeout(() => this.launch(), this.retryMs);
      this.timer.unref?.();
    };
    child.on('error', gone);
    child.on('exit', gone);
  }

  stop() {
    clearTimeout(this.timer);
    const { child } = this;
    this.child = null;
    this.key = '';
    process.off('exit', this.onExit);
    child?.kill();
  }
}

module.exports = { Announcer, computerName, fingerprint };
