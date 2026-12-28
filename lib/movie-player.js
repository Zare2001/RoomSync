'use strict';
// Plays the sound of a movie file to all laptops on an exact line, a few seconds ahead. The picture follows the same line.
const { buildFrame } = require('./live');

const RATE = 48000;
const CHUNK = 960;            // 20 ms
const AHEAD_MS = 3500;        // how far ahead of the speakers the sound is sent; the laptops can hold 6 s
const LEAD_MS = 1500;         // from the first decoded sound to the first audible sound
const KEEP_MS = 300;
const CHANNELS = { stereo: 2, 5.1: 6, 7.1: 8 };
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

class MoviePlayer {
  /** makeAudio({id, track, startAt, layout}) returns a MovieAudio. */
  constructor(room, live, { library = null, makeAudio = null } = {}) {
    Object.assign(this, { room, live, library, makeAudio });
    this.state = null;
    this.opening = 0;
    this.screen = null;
    this.recent = [];
    if (library) library.onChange = () => room.changed(150);
    this.timer = setInterval(() => this.pump(), 40);
    this.timer.unref();
  }

  list() { return this.library ? this.library.list() : []; }
  find(id) { return this.list().find((m) => m.id === id); }

  set(patch) { if (this.state) { Object.assign(this.state, patch); this.room.changed(); } }

  async open(id) {
    if (typeof id !== 'string' || !this.find(id)) return;
    const turn = ++this.opening;
    this.close(false);
    let info;
    try { info = await this.library.prepare(id); } catch { this.room.changed(); return; } // the list shows why
    const m = this.find(id);
    if (turn !== this.opening || !m) return;
    const best = m.audio.find((a) => a.channels >= 6) || m.audio[0];
    this.state = {
      id, title: m.title, duration: info?.duration || m.duration || 0, position: 0, startAt: 0, playing: false, loading: false,
      audioTrack: best ? best.index : null, subTrack: null, layout: best ? best.layout : 'stereo', atmos: !!best?.atmos, rate: 1, screen: this.screen,
    };
    this.room.changed();
  }

  position() {
    const s = this.state;
    if (!s) return 0;
    const p = s.playing ? s.position + Math.max(0, this.room.now() - s.startAt) / 1000 : s.position;
    return s.duration ? Math.min(p, s.duration) : p;
  }

  play() {
    const s = this.state;
    if (!s || s.playing || s.loading) return;
    if (s.duration && s.position >= s.duration - 0.5) s.position = 0;
    this.room.beforeMusic();
    this.live.takeOver('movie');
    this.begin();
  }

  begin() {
    const s = this.state;
    this.stopSound();
    const layout = CHANNELS[s.layout] ? s.layout : 'stereo';
    const channels = CHANNELS[layout];
    const run = this.run = { epoch: this.live.nextEpoch(), channels, next: 0, startAt: 0, rest: Buffer.alloc(0), queue: [], paused: false, ended: false };
    s.loading = true;
    this.live.set({ epoch: run.epoch, sampleRate: RATE, channels, layout, line: null, status: 'starting', message: '' });
    const go = () => {
      if (this.run !== run || run.startAt) return;
      run.startAt = this.room.now() + LEAD_MS;
      this.set({ playing: true, loading: false, startAt: run.startAt });
      this.live.set({ status: 'playing' });
      this.live.setLine({ epoch: run.epoch, n0: 0, s0: run.startAt, msPerSample: 1000 / RATE });
      this.pump();
    };
    if (s.audioTrack === null) { go(); return; } // a silent movie
    const audio = run.audio = this.makeAudio({ id: s.id, track: s.audioTrack, startAt: s.position, layout });
    const size = CHUNK * channels * 2;
    audio.on('pcm', (pcm) => {
      if (this.run !== run) return;
      const all = run.rest.length ? Buffer.concat([run.rest, pcm]) : pcm;
      let at = 0;
      for (; at + size <= all.length; at += size) run.queue.push(all.subarray(at, at + size));
      run.rest = Buffer.from(all.subarray(at));
      if (run.queue.length * 20 > 2000 && !run.paused) { run.paused = true; audio.pause(); }
      if (run.queue.length >= 5) go();
      this.pump();
    });
    audio.on('end', () => { if (this.run === run) { run.ended = true; go(); } });
    audio.on('error', (e) => {
      if (this.run !== run) return;
      this.stopSound();
      this.set({ playing: false, loading: false });
      this.live.set({ status: 'error', message: `The sound of this movie could not be read: ${e.message}` });
    });
    audio.start();
  }

  /** Sends what is due, in small steps so that the ping replies stay quick. */
  pump() {
    const { run, state: s } = this;
    if (!run?.startAt || !s) return;
    const now = this.room.now();
    let budget = 12;
    while (run.queue.length && budget-- > 0 && run.startAt + (run.next / RATE) * 1000 < now + AHEAD_MS) {
      const frame = buildFrame(run.epoch, run.next, RATE, run.queue.shift(), run.channels);
      run.next += CHUNK;
      this.recent.push({ until: run.startAt + (run.next / RATE) * 1000, frame });
      this.room.broadcastBinary(frame, 6 * 1024 * 1024);
    }
    while (this.recent.length && this.recent[0].until < now - KEEP_MS) this.recent.shift();
    if (run.paused && run.queue.length * 20 < 1000) { run.paused = false; run.audio.resume(); }
    if (s.duration && this.position() >= s.duration) this.pause();
  }

  /** A laptop that joins in the middle gets the sound that the others already hold. */
  catchUp(client) { for (const r of this.recent) client.sendBinary?.(r.frame, 6 * 1024 * 1024); }

  stopSound() {
    const { run } = this;
    this.run = null;
    this.recent = [];
    if (run?.audio) { run.audio.removeAllListeners(); run.audio.on('error', () => {}); run.audio.stop(); }
  }

  pause() {
    const s = this.state;
    if (!s || !(s.playing || s.loading)) return;
    const position = this.position();
    this.stopSound();
    this.set({ position, playing: false, loading: false, startAt: 0 });
    if (this.live.state.source === 'movie') { this.live.set({ status: 'waiting', message: '' }); this.live.setLine(null); }
  }

  seek(position) {
    const s = this.state;
    if (!s || !isNum(position)) return;
    const again = s.playing || s.loading;
    this.pause();
    this.set({ position: Math.min(Math.max(0, position), s.duration || 1e6) });
    if (again) this.play();
  }

  audio(index) {
    const s = this.state;
    const a = s && this.find(s.id)?.audio.find((x) => x.index === index);
    if (!a) return;
    const again = s.playing || s.loading;
    this.pause();
    this.set({ audioTrack: a.index, layout: a.layout, atmos: !!a.atmos });
    if (again) this.play();
  }

  subs(index) {
    const s = this.state;
    if (s && (index === null || this.find(s.id)?.subs.some((x) => x.index === index && x.text))) this.set({ subTrack: index });
  }

  close(cancel = true) {
    if (cancel) this.opening++;
    this.stopSound();
    if (!this.state) return;
    this.state = null;
    if (this.live.state.source === 'movie') this.live.stop();
    this.room.changed();
  }

  /** Which laptop shows the picture; null when its window is closed. */
  setScreen(device, open) {
    if (open) this.screen = device.id;
    else if (this.screen === device.id) this.screen = null;
    this.set({ screen: this.screen });
  }

  handle(m, device) {
    switch (m.action) {
      case 'screen': this.setScreen(device, m.open === true); break;
      case 'open': this.open(m.id); break;
      case 'play': this.play(); break;
      case 'pause': this.pause(); break;
      case 'seek': this.seek(m.position); break;
      case 'audio': this.audio(m.index); break;
      case 'subs': this.subs(m.index ?? null); break;
      case 'close': this.close(); break;
      case 'folder': this.library?.openFolder?.(); break;
      default:
    }
  }

  shutdown() { clearInterval(this.timer); this.opening++; this.stopSound(); this.library?.close?.(); }
}

module.exports = { MoviePlayer };
