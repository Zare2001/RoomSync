// Browser audio engine: decodes songs, keeps the audio<->shared time mapping, steers the worklet.
import { AudioMap } from './audio-map.js';
import { LAYOUTS } from './spatial.js';

// iPhone and iPad; the iPad calls itself a Mac with a touch screen.
const TOUCH_APPLE = /^Apple/.test(globalThis.navigator?.vendor || '') && globalThis.navigator.maxTouchPoints > 1;
const ANDROID = /Android/.test(globalThis.navigator?.userAgent || '');
const SAMPLE_MS = 50;     // least time between two readings of the output timestamp
const TARGET_MS = 250;    // how often the worklet gets a fresh line
const CACHE = 2;          // decoded songs kept (about 115 MB each for 5 min)

/**
 * The line the player has to follow: song seconds against ctx seconds, so that song position P leaves the speaker
 * at shared time startAt + (P - position)*1000 + delay. Pure; used by the tests as well.
 */
export function computeTarget(clock, map, transport, delayMs, ctxTime) {
  const at = (t) => transport.position + (clock.toShared(map.perfAtCtx(t)) - delayMs - transport.startAt) / 1000;
  const pos = at(ctxTime);
  return { ctxTime, pos, slope: at(ctxTime + 1) - pos, startPos: transport.position };
}

/** The same for a live stream: sample n leaves at line.s0 + (n - line.n0)*line.msPerSample + delay. Stream seconds. */
export function computeLiveTarget(clock, map, line, sampleRate, delayMs, ctxTime) {
  const at = (t) => (line.n0 + (clock.toShared(map.perfAtCtx(t)) - delayMs - line.s0) / line.msPerSample) / sampleRate;
  const pos = at(ctxTime);
  return { ctxTime, pos, slope: at(ctxTime + 1) - pos };
}

const RING = 8;                                              // s of live sound the worklet can hold
const EARLY_FRAMES = 250, EARLY_EPOCHS = 2, EARLY_MS = 5000; // frames kept for a stream that has not been started yet

const abortError = () => Object.assign(new Error('Loading was replaced by another track'), { name: 'AbortError' });

export class AudioEngine {
  constructor(clock) {
    this.clock = clock;
    this.map = new AudioMap();
    this.onerror = null;
    this._ctx = null; this._node = null; this._starting = null;
    this._transport = { state: 'stopped', trackId: null, startAt: 0, position: 0, waitingFor: [] };
    this._delay = 0; this._volume = 1; this._level = 1; this._muted = false; this._channel = 'stereo';
    this._cache = new Map();    // trackId -> duration; least recently used first. The PCM itself is in the worklet.
    this._loading = new Map();  // trackId -> {promise, abort}
    this._status = null; this._used = null; this._silent = true;
    this._plan = null; this._planKey = 'null';
    this._live = null;          // {epoch, sampleRate, channels}
    this._line = null;
    this._early = new Map();    // epoch -> [{at, buffer}]
    this._lastSample = -Infinity; this._lastTarget = -Infinity; this._lastResume = -Infinity;
    this._source = 'timestamp'; this._goodAt = -Infinity; this._good = 0; this._late = 0;
  }

  get ctx() { return this._ctx; }
  /** Is sound leaving the player right now? */
  get sounding() { return this.running && !!this._status?.sounding; }
  /** Says that it runs, but nothing comes out: only loading the page again helps then. */
  get stuck() { return this.running && !!this._moved && performance.now() - this._moved.since > 6000; }
  get running() { return !!this._ctx && this._ctx.state === 'running'; }
  /** How early this output needs its sound, ms: small for its own speaker, up to two seconds for a TV over AirPlay. */
  get outputMs() { const l = this._ctx?.outputLatency; return l > 0 && l < 10 ? l * 1000 : 0; }
  /** Shared time at which a recorded frame was taken, plus something constant for as long as the microphone stays open. */
  sharedAtFrame(ctxSec) { return this.map.ready && this.clock.ready ? this.clock.toShared(this.map.perfAtCtx(ctxSec - this._late)) : null; }
  /** Which source feeds the map: 'timestamp' (exact) or 'latency' (estimate). */
  get timingSource() { return this._source; }

  /** Must be called from a click. Safe to call again. */
  start() {
    if (!this._starting) {
      this._starting = this._start().catch((e) => { this._starting = null; throw e; });
    } else this._resume();
    return this._starting;
  }

  async _start() {
    try { if (navigator.audioSession && navigator.audioSession.type !== 'play-and-record') navigator.audioSession.type = 'playback'; } catch { /* only on Apple's own */ } // else the iPhone's silent switch wins
    // 'playback', not 'interactive': large output buffers survive a busy CPU. Every underrun shifts the audio timeline
    // and would be heard as a jump, while a constant latency costs nothing because the output timestamps include it.
    const ctx = new (globalThis.AudioContext || globalThis.webkitAudioContext)({ latencyHint: 'playback' });
    try {
      const resumed = ctx.resume(); // first, while the click still counts
      await ctx.audioWorklet.addModule(new URL('./player-worklet.js', import.meta.url));
      const node = new AudioWorkletNode(ctx, 'roomsync-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
      node.port.onmessage = (e) => {
        if (e.data.type !== 'status') return;
        this._status = e.data;
        this._tick(); // unlike timers, these messages are not slowed down in a background tab
      };
      node.onprocessorerror = () => this.onerror && this.onerror(new Error('The audio player crashed. Reload the page.'));
      node.connect(ctx.destination);
      this._ctx = ctx; this._node = node;
      await resumed;
    } catch (e) { this._ctx = this._node = null; ctx.close().catch(() => {}); throw e; }

    ctx.addEventListener('statechange', () => {
      if (ctx.state === 'running') { this._resetMap(true); this._hush(); } else this._resume();
    });
    const wake = () => { if (document.visibilityState !== 'hidden') this._resume(); };
    document.addEventListener('visibilitychange', wake);
    for (const ev of ['focus', 'pageshow', 'pointerdown', 'keydown']) addEventListener(ev, wake);
    navigator.mediaDevices?.addEventListener?.('devicechange', () => this._resetMap(false));
    this._sendGain();
    this._post({ type: 'channel', value: this._channel });
    this._post({ type: 'plan', value: this._plan });
    if (this._live) this._openStream();
    // Random intervals: a fixed one can beat with the audio buffer size and turn quantised reports into a slow bias.
    const loop = () => { this._tick(); setTimeout(loop, 60 + Math.random() * 80); };
    loop();
  }

  _post(m, transfer) { if (this._node) this._node.port.postMessage(m, transfer || []); }

  _resume() {
    const c = this._ctx, now = performance.now();
    if (!c || c.state === 'running' || c.state === 'closed' || now - this._lastResume < 500) return;
    this._lastResume = now;
    c.resume().catch(() => {});
  }

  _resetMap(keepRate) {
    this.map.reset(keepRate);
    this._good = 0; this._goodAt = performance.now();
    this._lastTarget = -Infinity;
  }

  // After a sleep the old line points at live sound that is long past. Silence, until the timing is known again.
  _hush() { if (this._live && !this._silent) { this._post({ type: 'target', target: null }); this._silent = true; } }

  // --- timing -------------------------------------------------------------------------------------------------

  _sample(now) {
    const c = this._ctx;
    let ts = null;
    try { ts = c.getOutputTimestamp ? c.getOutputTimestamp() : null; } catch { /* use the fallback */ }
    let ok = false;
    if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
      const latency = c.currentTime - (ts.contextTime + (now - ts.performanceTime) / 1000);
      ok = latency > -0.03 && latency < 4 && now - ts.performanceTime < 1000;
    }
    if (ok) { this._good++; this._goodAt = now; } else this._good = 0;
    if (this._source === 'timestamp') {
      if (ok) {
        // An iPhone reports when a block was made, not when it is heard; the way to the loudspeaker is told apart.
        const late = TOUCH_APPLE ? c.outputLatency || 0 : 0;
        if (Math.abs(late - this._late) > 0.001) { this._late = late; this._resetMap(true); }
        this.map.add(ts.contextTime - this._late, ts.performanceTime);
      }
      else if (now - this._goodAt > 1500) { this._source = 'latency'; this._resetMap(true); }
    } else if (this._good >= 10) { this._source = 'timestamp'; this._resetMap(true); }
    if (this._source === 'latency') {
      this.map.add(c.currentTime - (c.outputLatency || c.baseLatency || 0), now);
    }
  }

  _tick() {
    const now = performance.now(), c = this._ctx;
    if (!c) return;
    if (c.state !== 'running') { this._resume(); return; }
    if (TOUCH_APPLE || ANDROID) this._unfreeze(c, now);
    if (now - this._lastSample >= SAMPLE_MS) {
      if (now - this._lastSample > 3000) { this._resetMap(true); this._hush(); } // the laptop slept, or the page was frozen
      this._lastSample = now;
      this._sample(now);
    }
    if (now - this._lastTarget >= TARGET_MS) this._sendTarget(now);
  }

  /** After a call, or when a Bluetooth speaker went away and came back, a phone can say 'running' while its audio stands still. */
  _unfreeze(c, now) {
    if (c.currentTime !== this._moved?.time || document.visibilityState === 'hidden') { this._moved = { time: c.currentTime, at: now, since: now }; return; }
    if (now - this._moved.at < 1200) return;
    this._moved = { time: c.currentTime, at: now + 3000, since: this._moved.since };
    c.suspend().then(() => c.resume()).catch(() => {});
  }

  _sendTarget(now = performance.now()) {
    if (!this._node) return;
    if (this._live) { this._sendLiveTarget(now); return; }
    const t = this._transport;
    if (t.state !== 'playing' || !this._cache.has(t.trackId)) {
      if (!this._silent) { this._post({ type: 'target', target: null }); this._silent = true; }
      return;
    }
    if (!this.map.ready || !this.clock.ready) return; // keep following the previous line for the moment
    if (this._used !== t.trackId) { this._post({ type: 'use', trackId: t.trackId }); this._used = t.trackId; }
    this._post({ type: 'target', target: computeTarget(this.clock, this.map, t, this._delay, this._ctx.currentTime) });
    this._silent = false; this._lastTarget = now;
  }

  _sendLiveTarget(now) {
    const v = this._live, l = this._line;
    if (!l || l.epoch !== v.epoch) { this._hush(); return; }
    if (!this.map.ready || !this.clock.ready) return;
    this._post({ type: 'target', target: computeLiveTarget(this.clock, this.map, l, v.sampleRate, this._delay, this._ctx.currentTime) });
    this._silent = false; this._lastTarget = now;
  }

  // --- live ---------------------------------------------------------------------------------------------------

  /**
   * From now on the stream with this epoch plays instead of the song. Call it again when the epoch changes.
   * channels 2, 6 or 8; `layout` alone ('stereo', '5.1', '7.1') is enough as well.
   */
  startLive({ epoch, sampleRate, channels, layout = 'stereo' }) {
    const v = this._live, n = [2, 6, 8].includes(channels) ? channels : (LAYOUTS[layout] || LAYOUTS.stereo).length;
    if (v && v.epoch === epoch && v.sampleRate === sampleRate && v.channels === n) return;
    this._live = { epoch, sampleRate, channels: n };
    if (this._node) this._openStream();
  }

  _openStream() {
    const { epoch, sampleRate } = this._live, n = Math.ceil(RING * sampleRate);
    const channels = Array.from({ length: this._live.channels }, () => new Float32Array(n));
    this._post({ type: 'target', target: null }); this._silent = true;
    this._post({ type: 'stream', epoch, sampleRate, channels }, channels.map((a) => a.buffer));
    this._used = null;
    for (const f of this._early.get(epoch) || []) this._post({ type: 'pcm', buffer: f.buffer }, [f.buffer]);
    this._early.delete(epoch);
    this._sendTarget();
  }

  /** One binary frame from the server. The ArrayBuffer is handed on to the audio thread, so it is empty afterwards. */
  pushLive(buffer) {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 24) return;
    const h = new DataView(buffer), epoch = h.getUint32(4, true), ch = h.getUint8(1);
    if (h.getUint8(0) !== 1 || (ch !== 2 && ch !== 6 && ch !== 8) || buffer.byteLength < 24 + 2 * ch * h.getUint16(2, true)) return;
    if (this._node && this._live && this._live.epoch === epoch) { this._post({ type: 'pcm', buffer }, [buffer]); return; }
    // Frames can overtake the news that a new stream began.
    const now = performance.now();
    let q = this._early.get(epoch);
    if (!q) {
      this._early.set(epoch, q = []);
      if (this._early.size > EARLY_EPOCHS) this._early.delete(this._early.keys().next().value);
    }
    q.push({ at: now, buffer });
    for (const [e, a] of this._early) {
      while (a.length && (a.length > EARLY_FRAMES || a[0].at < now - EARLY_MS)) a.shift();
      if (!a.length) this._early.delete(e);
    }
  }

  /** The line all laptops follow, or null for silence. */
  setLiveLine(line) {
    this._line = line ? { ...line } : null;
    if (this._live) this._sendTarget();
  }

  stopLive() {
    this._line = null; this._early.clear();
    if (!this._live) return;
    this._live = null; this._used = null;
    this._post({ type: 'target', target: null }); this._silent = true;
    this._post({ type: 'stream', channels: null, epoch: -1 });
    this._sendTarget(); // the song, if one should be playing
  }

  /** underruns: since the page was opened. bufferedMs: sound that has arrived and is still to be played. */
  get liveStats() {
    const s = this._status;
    return { underruns: s ? s.underruns : 0, bufferedMs: s && this._live ? s.buffered * 1000 : 0 };
  }

  // --- songs --------------------------------------------------------------------------------------------------

  /**
   * Fetches and decodes a song; it sounds once setTransport names it. Resolves to its duration in seconds.
   * A newer load of another song cancels this one (rejects with name 'AbortError'), unless the transport wants it.
   */
  load(trackId, url) {
    if (this._cache.has(trackId)) { this._touch(trackId); return Promise.resolve(this._cache.get(trackId)); }
    const running = this._loading.get(trackId);
    if (running) return running.promise;
    for (const [id, l] of this._loading) if (id !== this._transport.trackId) l.abort.abort();
    const abort = new AbortController(), entry = { abort, promise: null };
    entry.promise = this._load(trackId, url, abort.signal).catch((e) => {
      throw abort.signal.aborted ? abortError() : e;
    }).finally(() => { if (this._loading.get(trackId) === entry) this._loading.delete(trackId); });
    abort.signal.addEventListener('abort', () => { if (this._loading.get(trackId) === entry) this._loading.delete(trackId); });
    this._loading.set(trackId, entry);
    return entry.promise;
  }

  async _load(trackId, url, signal) {
    if (!this._starting) throw new Error('Audio is not started yet');
    await this._starting;
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`Could not download the song (${res.status})`);
    const bytes = await res.arrayBuffer();
    if (signal.aborted) throw abortError();
    let audio;
    try { audio = await this._ctx.decodeAudioData(bytes); } catch { throw new Error('This browser cannot decode this file'); }
    if (signal.aborted) throw abortError();
    const channels = [];
    // Surround files keep all their channels, unless they are so long that this would take too much memory.
    const n = audio.numberOfChannels, keep = (n === 6 || n === 8) && audio.duration < 900 ? n : Math.min(2, n);
    for (let i = 0; i < keep; i++) channels.push(audio.getChannelData(i).slice());
    const duration = audio.duration;
    this._makeRoom();
    this._post({ type: 'load', trackId, channels }, channels.map((a) => a.buffer));
    this._cache.set(trackId, duration);
    this._sendTarget();
    return duration;
  }

  _touch(id) { const d = this._cache.get(id); this._cache.delete(id); this._cache.set(id, d); }

  _makeRoom() {
    for (const id of [...this._cache.keys()]) {
      if (this._cache.size < CACHE) return;
      if (id === this._transport.trackId) continue;
      this._cache.delete(id);
      this._post({ type: 'drop', trackId: id });
      if (this._used === id) this._used = null;
    }
  }

  // --- control ------------------------------------------------------------------------------------------------

  setTransport(t) {
    this._transport = { ...t };
    if (this._cache.has(t.trackId)) this._touch(t.trackId);
    this._sendTarget();
  }

  setDelay(ms) { ms = +ms || 0; if (ms !== this._delay) { this._delay = ms; this._sendTarget(); } }
  /** Fixed factor on top of the volume: evens out laptops that are not equally loud. */
  setLevel(g) { const v = Math.max(0, Math.min(1, +g || 0)); if (v !== this._level) { this._level = v; this._sendGain(); } }
  /**
   * Chrome on Android lets go of the loudspeaker after 30 s of pure silence, and Bluetooth speakers fall asleep. When the
   * sound comes back it is late by another amount. A noise of -80 dB, which nobody can hear, keeps the way open.
   */
  setAwake(on) {
    const c = this._ctx;
    if (!c || !!on === !!this._noise) return;
    if (!on) { this._noise.stop(); this._noise = null; return; }
    const b = c.createBuffer(1, c.sampleRate, c.sampleRate), d = b.getChannelData(0), s = this._noise = c.createBufferSource();
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() - 0.5) * 3e-4;
    s.buffer = b; s.loop = true;
    s.onended = () => s.disconnect();
    s.connect(c.destination); s.start();
  }
  setVolume(v) { this._volume = Math.max(0, Math.min(1, +v || 0)); this._sendGain(); }
  mute(on) { this._muted = !!on; this._sendGain(); }
  setChannel(c) { this._channel = c; this._post({ type: 'channel', value: c }); }
  /** What this laptop plays in a surround setup: spatial.planFor(...), or null for plain stereo. Cheap to call often. */
  setPlan(plan) {
    const key = JSON.stringify(plan || null);
    if (key === this._planKey) return;
    this._plan = plan || null; this._planKey = key;
    this._post({ type: 'plan', value: this._plan });
  }
  _sendGain() { this._post({ type: 'gain', value: this._muted ? 0 : this._volume * this._level }); }

  /** How far the sound is behind (+) or ahead (-) of where it should be, ms. 0 while nothing plays. */
  get errMs() { return (this._live ? !this._silent : this._transport.state === 'playing') && this._status ? this._status.posError * 1000 : 0; }

  get duration() { return this._cache.get(this._transport.trackId) || 0; }

  /** Song position now, seconds (without this device's delay). */
  get position() {
    const t = this._transport;
    if (t.state === 'stopped') return 0;
    let p = t.position || 0;
    if (t.state === 'playing') p += Math.max(0, this.clock.toShared(performance.now()) - t.startAt) / 1000;
    return this.duration ? Math.min(p, this.duration) : p;
  }

  /** A short, soft two-note chime at a shared time, to find out which laptop is which. Returns as playBufferAtShared. */
  testTone(sharedMs, gain = 0.5) {
    if (!this._ctx) return null;
    const sr = this._ctx.sampleRate, a = new Float32Array(Math.round(0.9 * sr));
    for (const [at, f] of [[0, 659.26], [0.16, 987.77]]) {
      for (let i = Math.round(at * sr), k = 0; i < a.length; i++, k++) {
        const t = k / sr, e = Math.min(1, t / 0.004) * Math.exp(-t * 6) * Math.min(1, (a.length - i) / (0.05 * sr));
        a[i] += 0.4 * e * (Math.sin(2 * Math.PI * f * t) + 0.3 * Math.exp(-t * 9) * Math.sin(4 * Math.PI * f * t));
      }
    }
    return this.playBufferAtShared(a, sharedMs, gain);
  }

  /**
   * Plays mono samples (at ctx.sampleRate) so that the first one leaves the speaker at sharedMs. Independent of song,
   * volume, mute and delay. Returns {source, ctxTime}, or null if it is too late or timing is not ready yet.
   */
  playBufferAtShared(samples, sharedMs, gain = 1) {
    const c = this._ctx;
    if (!this.running || !this.map.ready || !this.clock.ready) return null;
    const ctxTime = this.map.ctxAtPerf(this.clock.toLocal(sharedMs));
    if (ctxTime < c.currentTime) return null;
    const buffer = c.createBuffer(1, samples.length, c.sampleRate);
    buffer.copyToChannel(samples, 0);
    const source = c.createBufferSource(), g = c.createGain();
    source.buffer = buffer; g.gain.value = gain;
    source.connect(g).connect(c.destination);
    source.onended = () => g.disconnect();
    source.start(ctxTime);
    return { source, ctxTime };
  }
}
