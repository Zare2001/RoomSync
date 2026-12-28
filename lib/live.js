'use strict';
// Live mode: takes Spotify's sound from the native helper or from a shared browser tab, and sends it to every laptop
// together with one common play-out line. Nothing is stored.
const { performance } = require('perf_hooks');
const { LiveLine } = require('./live-line');

const HEADER = 24;
const MIN_BUFFER = 300;
const MAX_BUFFER = 3000;
const ACTIONS = ['toggle', 'play', 'pause', 'next', 'previous', 'seek'];
const OFF = {
  active: false, source: null, status: 'off', message: '', epoch: 0, sampleRate: 0, line: null, sourceDevice: null, now: null,
  channels: 2, layout: 'stereo', app: null, picture: false,
};
// Apps whose sound the helper can take. The key is all that a page may send.
const APPS = {
  spotify: 'com.spotify.client', safari: 'com.apple.WebKit', vlc: 'org.videolan.vlc', iina: 'com.colliderli.iina',
  quicktime: 'com.apple.QuickTimePlayerX', tv: 'com.apple.TV', music: 'com.apple.Music', firefox: 'org.mozilla.firefox',
};

function buildFrame(epoch, firstSample, sampleRate, pcm, channels = 2) {
  const f = Buffer.allocUnsafe(HEADER + pcm.length);
  f.writeUInt8(1, 0);
  f.writeUInt8(channels, 1);
  f.writeUInt16LE(pcm.length / (2 * channels), 2);
  f.writeUInt32LE(epoch, 4);
  f.writeDoubleLE(firstSample, 8);
  f.writeUInt32LE(sampleRate, 16);
  f.writeUInt32LE(0, 20);
  pcm.copy(f, HEADER);
  return f;
}

/** A frame from a capturing browser, or null if it is malformed. */
function parseFrame(b) {
  if (!Buffer.isBuffer(b) || b.length <= HEADER || b[0] !== 2 || b[1] !== 2) return null;
  const frames = b.readUInt16LE(2);
  const firstSample = b.readDoubleLE(8);
  const sampleRate = b.readUInt32LE(16);
  if (!frames || b.length !== HEADER + frames * 4 || !Number.isSafeInteger(firstSample) || firstSample < 0) return null;
  if (sampleRate < 8000 || sampleRate > 192000) return null;
  return { firstSample, sampleRate, pcm: b.subarray(HEADER) };
}

class Live {
  /**
   * room: {now(), broadcast(msg), broadcastBinary(buf), changed(ms), pause(), devices}.
   * makeTap / makeSpotify return an AppTap / Spotify, or null where that is not possible.
   */
  constructor(room, { makeTap = () => null, makeSpotify = () => null, appSupported = false, log = () => {} } = {}) {
    this.log = log;
    this.room = room;
    this.makeTap = makeTap;
    this.makeSpotify = makeSpotify;
    // Random start: after a restart of RoomSync, a laptop that reconnects must not mistake the new stream for its old one.
    this.epochs = Math.floor(Math.random() * 2 ** 31);
    this.ticks = 0;
    this.lastLoud = 0;
    this.underruns = new Map();
    this.lastRaise = -Infinity;
    this.state = { ...OFF, bufferMs: 700, appSupported };
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }

  set(patch) { Object.assign(this.state, patch); this.room.changed(); }

  /** Something else is about to play: Spotify must not go on aloud once the helper lets go of it. */
  hushSpotify() { if (this.spotify && this.state.now?.playing !== false) this.command('pause'); }

  nextEpoch() { return ++this.epochs; }

  /** The movie player drives the stream itself. */
  takeOver(source) {
    if (this.state.active && this.state.source === source) return;
    this.hushSpotify();
    this.stop();
    this.set({ active: true, source, status: 'starting', message: '' });
  }

  setLine(line) {
    this.state.line = line;
    this.room.changed();
    if (line) this.room.broadcast({ t: 'liveLine', line });
  }

  start(source, device, { app = 'spotify', picture = false } = {}) {
    if (!Object.hasOwn(APPS, app)) return;
    if (source !== 'app' && source !== 'tab') return;
    if (source === 'app' && this.state.active && this.state.source === 'app' && this.state.app === app && this.state.status !== 'error') return;
    if (source === 'app' && !this.state.appSupported) {
      this.stop();
      this.set({ status: 'error', message: 'The Spotify app can only be used when RoomSync runs on a Mac with macOS 14.4 or newer. Use a Chrome tab instead.' });
      return;
    }
    if (source === 'tab' || app !== 'spotify') this.hushSpotify();
    this.stop();
    this.room.pause();
    this.room.movie?.pause();
    this.set({ active: true, source, app: source === 'app' ? app : null, picture: source === 'tab' && picture === true, status: 'starting', message: '', sourceDevice: source === 'tab' ? device.id : null });
    this.underruns.clear();
    this.lastLoud = performance.now();
    if (source === 'app') this.startApp();
  }

  startApp() {
    const tap = this.tap = this.makeTap({ bundlePrefix: APPS[this.state.app] });
    const spotify = this.spotify = this.state.app === 'spotify' ? this.makeSpotify() : null;
    if (!tap) { this.set({ status: 'error', message: 'The Spotify helper is not available on this computer.' }); return; }
    const mine = (fn) => (...a) => { if (this.tap === tap) fn(...a); };
    tap.on('pcm', mine((pcm, rate, arrival, first) => this.ingest(first, rate, pcm, arrival)));
    tap.on('status', mine(({ state, message }) => {
      const status = { building: 'starting', starting: 'starting', waiting: 'waiting', capturing: 'playing', denied: 'silent', error: 'error' }[state];
      if (state === 'capturing') this.lastLoud = performance.now();
      if (status) this.set({ status, message: message || '' });
    }));
    if (spotify) {
      spotify.on('now', mine((n) => {
        tap.notePlaying?.(!!n?.playing);
        this.set({ now: n ? { ...n, at: this.room.now() } : null });
      }));
      spotify.on('error', mine((e) => { this.set({ message: String(e?.message || '') }); }));
      Promise.resolve(spotify.launch?.()).catch(() => {});
      spotify.startPolling();
    }
    Promise.resolve(tap.start()).catch((e) => { if (this.tap === tap) this.set({ status: 'error', message: e.message }); });
  }

  stop() {
    const { tap, spotify } = this;
    this.tap = null;
    this.spotify = null;
    this.stream = null;
    if (tap) Promise.resolve(tap.stop()).catch(() => {});
    if (spotify) spotify.stopPolling();
    if (this.state.active || this.state.status !== 'off') this.set({ ...OFF, epoch: this.epochs });
  }

  /** Frame from a browser that shares a tab. */
  fromBrowser(device, data) {
    if (!this.state.active || this.state.source !== 'tab' || this.state.sourceDevice !== device.id) return;
    const f = parseFrame(data);
    if (f) this.ingest(f.firstSample, f.sampleRate, f.pcm, performance.now());
  }

  ingest(first, rate, pcm, arrival) {
    if (!this.state.active || !pcm.length) return;
    let s = this.stream;
    const n = pcm.length / 4;
    // A new stream after a pause of the source, a restart of its counter, a big loss, or another sample rate.
    if (!s || s.rate !== rate || first < s.next || first - s.next > rate || arrival - s.arrival > 1500) {
      const epoch = ++this.epochs;
      s = this.stream = { epoch, rate, base: first, next: first, arrival, line: new LiveLine({ epoch, sampleRate: rate, bufferMs: this.state.bufferMs }) };
      this.set({ epoch, sampleRate: rate, line: null });
    }
    s.next = first + n;
    for (let i = 1; i < pcm.length; i += 32) { // the high byte of a few samples is enough to tell sound from silence
      if (pcm[i] !== 0 && pcm[i] !== 255) { this.lastLoud = arrival; break; }
    }
    s.arrival = arrival;
    s.line.add(s.next - s.base, arrival);
    this.room.broadcastBinary(buildFrame(s.epoch, first - s.base, rate, pcm));
    if (!this.state.line && s.line.line) { this.publishLine(); this.room.changed(); }
    if (this.state.source === 'tab' && this.state.status !== 'playing') this.set({ status: 'playing', message: '' });
  }

  publishLine() {
    const line = this.stream?.line.line;
    if (!line) return;
    this.state.line = line;
    this.room.broadcast({ t: 'liveLine', line });
  }

  /** macOS reports success and delivers zeros when recording is not allowed, so look at the sound itself. */
  checkSilence() {
    const st = this.state;
    if (st.source === 'app' && !['playing', 'silent'].includes(st.status)) return;
    const quiet = performance.now() - this.lastLoud > 5000 && st.now?.playing !== false;
    if (quiet && st.status === 'playing') {
      this.set({ status: 'silent', message: st.source === 'tab' ? 'The shared tab is silent. Start a song in it, and check that “Also share tab audio” was on.'
        : 'Spotify’s sound arrives as silence. If a song is playing: on the host MacBook open System Settings > Privacy & Security > Screen & System Audio Recording, turn on RoomSync Tap under “System Audio Recording Only”, then stop and start here. Also turn up the volume inside Spotify.' });
    } else if (!quiet && st.status === 'silent') this.set({ status: 'playing', message: '' });
  }

  /** One line per laptop, so that a problem can be found afterwards. Numbers only, no sound. */
  diagnose() {
    const st = this.state;
    const s = this.stream;
    this.log(`live ${st.source} ${st.status} epoch=${st.epoch} rate=${st.sampleRate} buffer=${st.bufferMs} line=${!!st.line}`
      + ` lastFrame=${s ? Math.round(performance.now() - s.arrival) : '-'}ms lastSound=${this.lastLoud ? Math.round(performance.now() - this.lastLoud) : '-'}ms spotify=${st.now ? (st.now.playing ? 'playing' : 'paused') : 'unknown'}`);
    for (const d of this.room.devices.values()) {
      const x = d.status || {};
      this.log(`  "${d.name}" online=${d.online} audio=${x.audio} sounding=${x.sounding} buffered=${x.bufferedMs} underruns=${x.underruns} err=${x.errMs} rtt=${x.rtt} volume=${d.volume}`);
    }
  }

  tick() {
    if (!this.state.active) return;
    if (++this.ticks % 5 === 0) this.diagnose();
    if (!this.stream) return;
    this.checkSilence();
    if (performance.now() - this.stream.arrival < 1500) this.publishLine();
  }

  setBuffer(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return;
    const v = Math.round(Math.min(MAX_BUFFER, Math.max(MIN_BUFFER, ms)));
    if (v === this.state.bufferMs) return;
    this.stream?.line.setBuffer(v);
    this.set({ bufferMs: v });
    this.room.persist?.(); // next time, start with what this Wi-Fi turned out to need
    this.publishLine();
  }

  /** A laptop that runs dry means Wi-Fi is worse than the buffer allows: give everybody a little more. */
  noteUnderruns(id, count) {
    if (!this.state.active || this.state.source === 'movie' || typeof count !== 'number') return;
    const old = this.underruns.get(id);
    this.underruns.set(id, count);
    const now = this.room.now();
    // The first seconds do not count, and one raise needs time to take effect.
    if (old === undefined || count <= old || now - this.lastRaise < 6000 || !this.stream) return;
    // A source that stalls makes everyone run dry; a bigger buffer is only a remedy while data keeps coming.
    if (performance.now() - this.stream.arrival > 500) return;
    this.lastRaise = now;
    if (this.state.bufferMs < 2000) this.setBuffer(this.state.bufferMs + 200);
  }

  command(action, position) {
    if (!this.spotify || !ACTIONS.includes(action)) return;
    if (action === 'seek' && !(typeof position === 'number' && position >= 0 && position < 86400)) return;
    Promise.resolve(this.spotify.command(action, position)).catch(() => {});
  }

  left(device) {
    this.underruns.delete(device.id);
    if (this.state.source === 'tab' && this.state.sourceDevice === device.id) this.stop();
  }

  async close() {
    clearInterval(this.timer);
    const { tap } = this;
    this.stop();
    await tap?.stop?.();
  }
}

module.exports = { APPS, Live, buildFrame, parseFrame, HEADER };
