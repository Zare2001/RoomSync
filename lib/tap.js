'use strict';
// Runs the native helper (native/tap.m) that captures Spotify's sound, and turns its TCP stream into events:
//   'pcm'    (Buffer Int16 stereo interleaved, sampleRate, arrivalMs = performance.now(), firstSample)
//   'status' ({state: 'building'|'starting'|'waiting'|'capturing'|'denied'|'error', message})
// Audio is never written to disk; data/tap.log holds status lines only.
const { EventEmitter } = require('node:events');
const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const NATIVE = path.join(__dirname, '..', 'native');
const APP = path.join(NATIVE, 'build', 'RoomSync Tap.app');
const BUNDLE_PREFIX = 'com.spotify.client';
const MAX_FRAME = 1 << 20;
const MAX_FRAME_BEFORE_AUTH = 4096;
const LOG_LIMIT = 64 * 1024;

const DENIED = 'Spotify is playing, but macOS gives RoomSync only silence. If macOS shows a question, click Allow. ' +
  'Otherwise open System Settings > Privacy & Security > Screen & System Audio Recording > System Audio Recording Only, ' +
  'and enable RoomSync Tap. Also check that the volume inside Spotify is not zero.';

/** Splits a byte stream into [u32le length][u8 kind][payload] frames, however the chunks are cut. */
class FrameParser {
  constructor(onFrame) {
    this.onFrame = onFrame; // (kind, payload); payload is only valid during the call
    this.limit = MAX_FRAME_BEFORE_AUTH;
    this.chunks = [];
    this.size = 0;
    this.need = 4;
  }

  /** Throws on a frame that cannot be right. */
  push(chunk) {
    this.chunks.push(chunk);
    this.size += chunk.length;
    if (this.size < this.need) return;
    let buf = this.chunks.length === 1 ? chunk : Buffer.concat(this.chunks, this.size);
    this.need = 4;
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (len < 1 || len > this.limit) throw new Error(`bad frame length ${len}`);
      if (buf.length < 4 + len) {
        this.need = 4 + len;
        break;
      }
      this.onFrame(buf[4], buf.subarray(5, 4 + len));
      buf = buf.subarray(4 + len);
    }
    this.chunks = buf.length ? [buf] : [];
    this.size = buf.length;
  }
}

function run(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve(stdout);
    });
  });
}

async function buildHelper({ dataDir }) {
  try {
    await run('/bin/bash', [path.join(NATIVE, 'build.sh')], {
      timeout: 180_000,
      env: { ...process.env, ROOMSYNC_DATA_DIR: dataDir },
    });
  } catch (err) {
    const line = String(err.stdout || '').split('\n').filter((l) => l.startsWith('ERROR: ')).pop();
    throw new Error(line ? line.slice(7) : 'Building RoomSync Tap failed. See data/tap-build.log.');
  }
}

// Through `open`, so that macOS asks the permission for RoomSync Tap and not for Terminal.
function launchHelper({ port, tokenFile, bundlePrefix }) {
  return run('/usr/bin/open', ['-n', '-g', APP, '--args',
    '--port', String(port), '--token-file', tokenFile, '--bundle-prefix', bundlePrefix], { timeout: 10_000 });
}

/** Ends a helper that ignores the closed socket. Checks the name first, as the pid may have been reused. */
async function killHelper(pid, signal) {
  try {
    const name = await run('/bin/ps', ['-o', 'comm=', '-p', String(pid)], { timeout: 3000 });
    if (name.includes('RoomSync Tap')) process.kill(pid, signal);
  } catch { /* it is gone */ }
}

class AppTap extends EventEmitter {
  /** Process taps that work reliably need macOS 14.4, which is Darwin 23.4. */
  static supported(platform = process.platform, release = os.release()) {
    if (platform !== 'darwin') return false;
    const [major, minor] = release.split('.').map(Number);
    return major > 23 || (major === 23 && minor >= 4);
  }

  /** `build`, `launch`, `kill` and `timing` are replaceable for tests. */
  constructor({ dataDir = path.join(__dirname, '..', 'data'), bundlePrefix = BUNDLE_PREFIX,
    build = buildHelper, launch = launchHelper, kill = killHelper, timing = {} } = {}) {
    super();
    this.dataDir = dataDir;
    this.bundlePrefix = bundlePrefix;
    this.build = build;
    this.launch = launch;
    this.kill = kill;
    this.timing = { launch: 10_000, denied: 5000, backoff: 1000, maxBackoff: 30_000, stable: 30_000, grace: 1500, ...timing };
    this.status = null;
    this.peak = 0;
    this.running = false;
    this.run = 0; // changes with every start/stop, so that late callbacks can see they are outdated
    this.failures = 0;
    this.spotifyPlaying = false;
    this.silentSince = null;
    this.helper = null; // last status of the helper
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.failures = 0;
    this.#attempt(++this.run);
  }

  /** Resolves when the helper is gone; it is safe not to wait for it. */
  async stop() {
    if (!this.running) return;
    this.running = false;
    this.run++;
    clearTimeout(this.retryTimer);
    const pid = this.helper?.pid;
    const closed = this.#closeSession();
    this.#log('stopped');
    this.status = null;
    await this.#ensureGone(pid, closed);
  }

  /** Tell the tap whether Spotify says that it is playing: silence then means that macOS refuses the sound. */
  notePlaying(playing) {
    playing = Boolean(playing);
    if (playing === this.spotifyPlaying) return;
    this.spotifyPlaying = playing;
    this.silentSince = null;
    clearTimeout(this.deniedTimer);
    if (this.helper) this.#judge();
  }

  async #attempt(run) {
    try {
      this.#setStatus('building', 'Preparing the Spotify capture...');
      await this.build({ dataDir: this.dataDir });
      if (run !== this.run) return;
    } catch (err) {
      if (run === this.run) {
        // Trying again gives the same answer, so wait for the user to press start.
        this.#setStatus('error', err.message);
        this.running = false;
      }
      return;
    }
    this.#setStatus('starting', 'Starting the Spotify capture...');
    try {
      await this.#openSession(run);
    } catch (err) {
      if (run === this.run) this.#failed(run, err.message);
    }
  }

  async #openSession(run) {
    const token = crypto.randomBytes(32).toString('hex');
    const session = { socket: null, server: null, dir: null, timer: null, startedAt: 0 };
    this.session = session;

    const server = net.createServer((socket) => this.#connection(run, session, token, socket));
    session.server = server;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    if (run !== this.run) return void server.close();
    server.on('error', () => {});

    // In the user's private temporary folder: the helper may not read the Desktop without another question.
    session.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roomsync-'));
    const tokenFile = path.join(session.dir, 'token');
    fs.writeFileSync(tokenFile, token, { mode: 0o600 });

    session.timer = setTimeout(() => {
      if (run === this.run && this.session === session) this.#failed(run, 'RoomSync Tap did not start in time.');
    }, this.timing.launch);
    try {
      await this.launch({ port: server.address().port, tokenFile, bundlePrefix: this.bundlePrefix });
    } catch (err) {
      if (this.session === session) throw new Error(`RoomSync Tap could not be opened: ${String(err.stderr || err.message).trim()}`);
    }
  }

  #connection(run, session, token, socket) {
    let authed = false;
    const expected = crypto.createHash('sha256').update(token).digest();
    const authTimer = setTimeout(() => socket.destroy(), 3000);
    const parser = new FrameParser((kind, payload) => {
      if (run !== this.run || this.session !== session || socket.destroyed) return;
      if (authed) return this.#frame(kind, payload);
      let given;
      try { given = kind === 0 && JSON.parse(payload.toString()).token; } catch { /* not JSON */ }
      const hash = crypto.createHash('sha256').update(String(given)).digest();
      if (typeof given !== 'string' || !crypto.timingSafeEqual(hash, expected) || session.socket) {
        this.#log('refused a connection');
        socket.destroy();
        return;
      }
      authed = true;
      parser.limit = MAX_FRAME;
      session.socket = socket;
      session.startedAt = performance.now();
      clearTimeout(authTimer);
      clearTimeout(session.timer);
      this.#removeTokenFile(session);
      session.server.close(); // one connection only
      this.#log('helper connected');
    });
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      try {
        parser.push(chunk);
      } catch (err) {
        this.#log(err.message);
        socket.destroy();
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(authTimer);
      if (authed && run === this.run && this.session === session) this.#failed(run, 'RoomSync Tap stopped unexpectedly.');
    });
  }

  #frame(kind, payload) {
    if (kind === 1) {
      const arrival = performance.now();
      const bytes = payload.length - 12;
      if (bytes <= 0 || bytes % 4) return;
      const firstSample = payload.readDoubleLE(0);
      const sampleRate = payload.readUInt32LE(8);
      if (!Number.isSafeInteger(firstSample) || firstSample < 0 || sampleRate < 8000 || sampleRate > 384_000) return;
      const pcm = Buffer.allocUnsafeSlow(bytes); // own memory at offset 0, so Int16Array views work
      payload.copy(pcm, 0, 12);
      this.emit('pcm', pcm, sampleRate, arrival, firstSample);
      return;
    }
    if (kind !== 0) return;
    let status;
    try { status = JSON.parse(payload.toString()); } catch { return; }
    if (!status || typeof status.state !== 'string') return;
    this.helper = {
      state: status.state,
      message: String(status.message || ''),
      peak: Number(status.peak) || 0,
      pid: Number.isInteger(status.pid) && status.pid > 1 ? status.pid : null,
    };
    this.peak = this.helper.peak;
    if (status.state === 'capturing' && Number(status.builds) > 0 && status.builds !== this.builds) {
      this.builds = status.builds;
      this.#log(`tap ${this.builds} (${String(status.why).slice(0, 40)}): ${Number(status.processes) || 0} processes, Spotify itself ${status.muted === true ? 'muted' : 'NOT muted'}`);
    }
    if (this.session?.startedAt && performance.now() - this.session.startedAt > this.timing.stable) this.failures = 0;
    this.#judge();
  }

  /** Combines what the helper says with what Spotify says. */
  #judge() {
    const { state, message, peak } = this.helper;
    if (state !== 'capturing') {
      this.silentSince = null;
      const known = ['starting', 'waiting', 'error'].includes(state);
      this.#setStatus(known ? state : 'error', known ? message : `Unknown helper state ${state}`);
      return;
    }
    const now = performance.now();
    if (peak > 0 || !this.spotifyPlaying) {
      this.silentSince = null;
    } else {
      this.silentSince ??= now;
      if (now - this.silentSince >= this.timing.denied) return this.#setStatus('denied', DENIED);
      if (this.status?.state === 'denied') return;
    }
    this.#setStatus('capturing', message);
  }

  #failed(run, message) {
    const pid = this.helper?.pid;
    this.#ensureGone(pid, this.#closeSession());
    this.failures++;
    if (this.failures > 6) {
      this.running = false;
      this.run++;
      this.#setStatus('error', `${message} Start it again to retry.`);
      return;
    }
    const wait = Math.min(this.timing.maxBackoff, this.timing.backoff * 2 ** (this.failures - 1));
    this.#setStatus('error', `${message} Trying again...`);
    this.retryTimer = setTimeout(() => { if (run === this.run) this.#attempt(run); }, wait);
  }

  /** @returns a promise that resolves when the socket is closed */
  #closeSession() {
    const session = this.session;
    this.session = null;
    this.helper = null;
    this.builds = 0;
    this.peak = 0;
    this.silentSince = null;
    if (!session) return Promise.resolve();
    clearTimeout(session.timer);
    this.#removeTokenFile(session);
    session.server?.close();
    const { socket } = session;
    if (!socket || socket.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      socket.once('close', resolve);
      socket.destroy();
    });
  }

  // The helper exits by itself when the socket closes. This is for a helper that hangs.
  async #ensureGone(pid, closed) {
    await closed;
    if (!pid) return;
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      const end = performance.now() + this.timing.grace;
      while (performance.now() < end) {
        try { process.kill(pid, 0); } catch { return; }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await this.kill(pid, signal);
    }
  }

  #removeTokenFile(session) {
    if (session.dir) fs.rmSync(session.dir, { recursive: true, force: true });
    session.dir = null;
  }

  #setStatus(state, message) {
    if (this.status?.state === state && this.status.message === message) return;
    this.status = { state, message };
    this.#log(`${state} ${message}`);
    this.emit('status', this.status);
  }

  #log(line) {
    try {
      const file = path.join(this.dataDir, 'tap.log');
      fs.mkdirSync(this.dataDir, { recursive: true });
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > LOG_LIMIT) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
    } catch { /* a log problem must not stop the music */ }
  }
}

module.exports = { AppTap, FrameParser };
