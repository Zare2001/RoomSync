// Browser side of the acoustic calibration: play our chirps, record everybody's, find them.
import { makeChirp, detectRounds } from './calib-math.js';
import { sleep } from './timers.js';

const CHIRP_GAIN = 0.5;
const SEARCH_MS = 300;
const LEAD_MS = 1000; // schedule each chirp this far ahead, so it uses a fresh clock mapping
/** iPhone: 'playback' also sounds with the silent switch on. */
export function setSession(type) {
  try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* not on this device */ }
}
/** The microphone in the device itself, not the one of a headset or a Bluetooth speaker. */
const builtIn = (label) => (/iPhone|iPad/.test(navigator.userAgent) || navigator.maxTouchPoints > 1 ? /iphone|ipad|built-?in/i : /built-?in|macbook|imac|internal/i).test(label);
const PLAIN = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };
const HIDDEN_WAIT = 1500; // Firefox and Safari open no microphone for a page that nobody sees; they answer only when it is seen
const hidden = () => globalThis.document?.visibilityState === 'hidden';

export class Calibrator {
  constructor(engine, clock) {
    this.engine = engine;
    this.clock = clock;
    this.stream = null;
    this.refused = false; // people said no
    this.error = null;   // plain text reason after enableMic() gave false or run() gave nothing
    this.running = false;
    this._cancelled = false;
    this._modules = new WeakSet();
  }

  /** Asks for the microphone. False (with this.error set) if that is not possible. */
  async enableMic() {
    if (this.stream?.getAudioTracks().some((t) => t.readyState === 'live')) return true;
    this.error = null; this.refused = false;
    if (!globalThis.navigator?.mediaDevices?.getUserMedia) {
      this.error = 'This browser gives no microphone access here. Open the page with https.';
      return false;
    }
    setSession('play-and-record'); // the only mode in which an iPhone opens the microphone
    try {
      const asked = navigator.mediaDevices.getUserMedia({ audio: PLAIN });
      const stream = hidden() ? await Promise.race([asked, sleep(HIDDEN_WAIT)]) : await asked;
      if (!stream) {
        asked.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {}); // the answer came too late
        setSession('playback');
        this.error = 'RoomSync was hidden, so the browser did not open the microphone.';
        return false;
      }
      this.stream = stream;
      await this._preferBuiltIn();
      this.session = Math.random().toString(36).slice(2, 10); // a microphone that opens again may be late by another amount
      const track = this.stream.getAudioTracks()[0], tell = () => this.onmic?.(track.readyState === 'live' && !track.muted);
      for (const e of ['ended', 'mute', 'unmute']) track.addEventListener(e, tell); // a phone call, or the phone's own rules
      return true;
    } catch (e) {
      this.stream = null;
      setSession('playback');
      this.refused = e?.name === 'NotAllowedError';
      this.error = this.refused
        ? (globalThis.roomsyncApp ? 'The microphone is off for RoomSync. Allow it in the iPhone’s Settings, under Apps, RoomSync.'
          : /iPhone|iPad/.test(navigator.userAgent) ? 'The microphone is blocked. Tap the icon at the left of the address, then Website Settings, and allow the microphone. Then reload.'
          : 'The microphone is blocked. Allow it for this page in the browser and in macOS Privacy settings.')
        : e?.name === 'NotFoundError' ? 'No microphone found.' : 'The microphone could not be opened.';
      return false;
    }
  }

  /** A Bluetooth microphone is somewhere else, and using it makes that speaker sound like a telephone. */
  async _preferBuiltIn() {
    try {
      if (builtIn(this.stream.getAudioTracks()[0].label)) return;
      const own = (await navigator.mediaDevices.enumerateDevices()).find((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && builtIn(d.label));
      if (!own) return;
      const better = await navigator.mediaDevices.getUserMedia({ audio: { ...PLAIN, deviceId: { exact: own.deviceId } } });
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = better;
    } catch { /* keep the one we have */ }
  }

  /** Bluetooth speakers and TVs fall asleep in silence and swallow the next sound: a noise too soft to hear keeps them awake. */
  _keepAwake(ctx) {
    const b = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate), d = b.getChannelData(0), s = ctx.createBufferSource(), g = ctx.createGain();
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    s.buffer = b; s.loop = true; g.gain.value = 0.0015;
    s.connect(g).connect(ctx.destination); s.start();
    return () => { try { s.stop(); } catch { /* over */ } g.disconnect(); };
  }

  /** One input for as long as the microphone is open: every new one starts with another amount of sound waiting in it. */
  _input(ctx) {
    if (this._in?.stream !== this.stream || this._in.ctx !== ctx) {
      this._in?.stop();
      const source = ctx.createMediaStreamSource(this.stream), idle = ctx.createGain();
      idle.gain.value = 0;
      source.connect(idle).connect(ctx.destination); // keeps it flowing
      this._in = { stream: this.stream, ctx, source, stop() { source.disconnect(); idle.disconnect(); } };
    }
    return this._in.source;
  }

  /** Lets go of the microphone. */
  release() {
    if (!this.stream) return;
    this._in?.stop(); this._in = null;
    this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    setSession('playback');
  }

  cancel() { this._cancelled = true; }

  /** For a laptop without a microphone, when another device listens. */
  async _playOnly({ order, rounds, t0, slotMs, delays, gains }, myId, lead = LEAD_MS) {
    this._cancelled = false;
    const ctx = this.engine.ctx, sounds = [], late = delays?.[myId] || 0;
    if (!ctx) return;
    const chirp = makeChirp(ctx.sampleRate);
    for (let k = 0; k < order.length * rounds; k++) {
      if (order[k % order.length] !== myId) continue;
      const start = t0 + k * slotMs + late;
      for (;;) {
        if (this._cancelled) { for (const s of sounds) { try { s.source.stop(); } catch { /* over */ } } return; }
        const left = start - this.clock.toShared(performance.now());
        if (left < 0) break;
        const s = left < lead && this.engine.playBufferAtShared(chirp, start, CHIRP_GAIN * (gains?.[myId] ?? 1));
        if (s) { sounds.push(s); break; }
        await sleep(Math.max(10, Math.min(200, left - lead)));
      }
    }
  }

  /**
   * Returns [{deviceId, round, at (s in our recording), late (ms after its planned moment), snr, drr, echoes}]; chirps not
   * heard are left out. expect[id] +- radius = how late (ms) each one is looked for. far: our sound comes out of a
   * speaker elsewhere.
   */
  async run({ order, rounds, t0, slotMs, delays, gains, expect, radius = SEARCH_MS }, myId, { listen = true, keep = false, far = false } = {}) {
    const lead = LEAD_MS + (this.engine.outputMs > 100 ? this.engine.outputMs : 0);
    const rest = far && order.includes(myId) && this.engine.ctx ? this._keepAwake(this.engine.ctx) : null;
    if (!listen) {
      try { await this._playOnly({ order, rounds, t0, slotMs, delays, gains }, myId, lead); if (rest) await sleep(lead + slotMs); } finally { rest?.(); }
      return [];
    }
    if (this.running) { rest?.(); return []; }
    this.running = true;
    this._cancelled = false;
    let nodes = [], playing = [], unplug = null;
    try {
      if (!(await this.enableMic())) {
        // The others can still hear this device.
        await this._playOnly({ order, rounds, t0, slotMs, delays, gains }, myId, lead);
        return [];
      }
      const ctx = this.engine.ctx;
      if (!ctx) { this.error = 'Sound is not started on this laptop.'; return []; }
      if (!this._modules.has(ctx)) {
        await ctx.audioWorklet.addModule(new URL('./recorder-worklet.js', import.meta.url));
        this._modules.add(ctx);
      }

      const source = this._input(ctx);
      const recorder = new AudioWorkletNode(ctx, 'roomsync-recorder', { numberOfOutputs: 1, outputChannelCount: [1] });
      // The recorder outputs silence, and through a zero gain; the connection only keeps it running.
      const mute = ctx.createGain();
      mute.gain.value = 0;
      nodes = [recorder, mute];
      unplug = () => source.disconnect(recorder);
      const chunks = [];
      let finished;
      const done = new Promise((r) => { finished = r; });
      recorder.port.onmessage = (e) => (e.data.done ? finished() : chunks.push(e.data));
      source.connect(recorder).connect(mute).connect(ctx.destination);

      let broken = false;
      const watch = () => { if (ctx.state !== 'running') broken = true; };
      watch(); ctx.addEventListener('statechange', watch);
      const slots = [];
      for (let k = 0; k < order.length * rounds; k++) {
        slots.push({ deviceId: order[k % order.length], round: Math.floor(k / order.length), start: t0 + k * slotMs });
      }
      const chirp = makeChirp(ctx.sampleRate);
      const late = delays?.[myId] || 0; // a check run plays with the delays that the music gets
      const mine = slots.filter((s) => s.deviceId === myId).map((s) => ({ start: s.start + late }));
      const end = t0 + slots.length * slotMs + 100 + (radius > SEARCH_MS ? 0 : Math.max(0, ...Object.values(expect || {}))); // a wide search fits within its slot
      const offsets = []; // ctx seconds minus local seconds; rough, only to place the search windows
      for (;;) {
        const perf = performance.now(), shared = this.clock.toShared(perf);
        if (this._cancelled) return [];
        offsets.push(ctx.currentTime - perf / 1000);
        while (mine.length && mine[0].start - shared < lead) {
          const s = mine[0];
          // null = the engine is not ready yet: try again until the slot has begun.
          const sound = s.start > shared && this.engine.playBufferAtShared(chirp, s.start, CHIRP_GAIN * (gains?.[myId] ?? 1));
          if (sound) playing.push(sound);
          else if (s.start > shared) break;
          mine.shift();
        }
        if (broken) { this.error = 'The recording was interrupted. Keep the screen on and this page in front, then try again.'; return []; }
        if (shared >= end) break;
        await sleep(Math.min(100, Math.max(5, end - shared)));
      }
      playing = [];
      recorder.port.postMessage('stop');
      await Promise.race([done, sleep(1000)]);
      if (!keep) this.release();
      if (!chunks.length) { this.error = 'The microphone delivered no sound.'; return []; }

      // Lay the chunks out by frame number, so that a dropped block leaves a gap, not a shift.
      const origin = chunks[0].frame, tail = chunks[chunks.length - 1], rate = ctx.sampleRate;
      const rec = new Float32Array(tail.frame - origin + tail.data.length);
      for (const c of chunks) rec.set(c.data, c.frame - origin);
      offsets.sort((a, b) => a - b);
      const offset = offsets[offsets.length >> 1];

      const heard = [];
      for (const id of new Set(order)) {
        const theirs = slots.filter((s) => s.deviceId === id);
        const expected = theirs.map((s) => (this.clock.toLocal(s.start + (expect?.[id] || 0)) / 1000 + offset) * rate - origin);
        detectRounds(rec, rate, expected, (radius / 1000) * rate).forEach(({ at, snr, drr, echoes, level }, i) => {
          if (at === null) return;
          const shared = this.engine.sharedAtFrame((origin + at) / rate);
          heard.push({ deviceId: id, round: theirs[i].round, at: at / rate, late: shared === null ? null : shared - theirs[i].start, snr, drr, echoes, level });
        });
        await sleep(0); // keep the page responsive
        if (this._cancelled) return [];
      }
      return heard;
    } catch (e) {
      this.error = 'Calibration failed on this laptop: ' + (e?.message || e);
      console.error(e);
      return [];
    } finally {
      rest?.();
      for (const p of playing) { try { p.source?.stop(); } catch { /* already ended */ } }
      try { unplug?.(); } catch { /* the microphone is gone */ }
      for (const node of nodes) node.disconnect();
      if (!keep) this.release();
      this.running = false;
    }
  }
}
