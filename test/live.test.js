import test from 'node:test';
import assert from 'node:assert/strict';
import { ClockSync } from '../public/js/clock.js';
import { AudioMap } from '../public/js/audio-map.js';
import { PlayerCore } from '../public/js/player-core.js';
import { AudioEngine, computeLiveTarget } from '../public/js/engine.js';
import liveLine from '../lib/live-line.js';
const { LiveLine } = liveLine;

function rng(seed) { return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const pct = (a, p) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];
const BLOCK = 128, F = 440, AMP = 0.5;
const natural = (f, sr) => AMP * 2 * Math.PI * f / sr; // steepest step of the pure sine
/** Interleaved Int16 tone, samples first..first+n. Phase is taken modulo one second, so large numbers stay exact. */
function pcm(first, n, sr, f = F) {
  const a = new Int16Array(2 * n);
  for (let i = 0; i < n; i++) a[2 * i] = a[2 * i + 1] = Math.round(AMP * 32767 * Math.sin(2 * Math.PI * f * ((first + i) % sr) / sr));
  return a;
}
const ring = (sr) => { const n = Math.ceil(6 * sr); return [new Float32Array(n), new Float32Array(n)]; };

// --- the whole chain in simulated time --------------------------------------------------------------------------
class Laptop { // T = server time, ms. Wall clock and audio crystal have their own offset and error (ppm).
  constructor(o, seed) {
    Object.assign(this, { wall: 0, audio: 0, sr: 48000, up: 1.5, down: 1.4, jitter: 1.5, spike: 0.03, latency: 40, delay: 0, joinAt: 0 }, o);
    this.r = rng(seed); this.perf0 = this.r() * 1e6; this.frames = null;
    this.clock = new ClockSync(); this.map = new AudioMap(); this.core = new PlayerCore(this.sr);
    this.nextPing = this.nextTs = this.nextTarget = this.joinAt; this.pongs = []; this.inbox = []; this.free = 0;
    this.L = new Float32Array(BLOCK); this.R = new Float32Array(BLOCK);
    this.prev = 0; this.maxStep = 0; this.line = null; this.epoch = -1; this.startedAt = null;
  }
  perf(T) { return T * (1 + this.wall * 1e-6) + this.perf0; }
  ctxOut(T) { return T * (1 + this.audio * 1e-6) / 1000; }
  outTime(ctx) { return ctx * 1000 / (1 + this.audio * 1e-6); }
  leg(min) { return min - Math.log(1 - this.r()) * this.jitter + (this.r() < this.spike ? 20 + this.r() * 150 : 0); }
  send(T, m) { // over TCP: in order
    if (T < this.joinAt) return;
    const big = this.r() < 0.002 ? this.r() * 290 : 0; // Wi-Fi hangs now and then
    this.free = Math.max(this.free, T + 1.5 - Math.log(1 - this.r()) * this.jitter + big); this.inbox.push({ at: this.free, m });
  }
  receive(m) {
    if (m.pcm) { if (m.epoch === this.epoch) this.core.writeStream(m.first, m.pcm, m.pcm.length / 2); }
    else if (m.start) { this.epoch = m.start; this.srcRate = m.sampleRate; this.core.setTarget(null); this.core.setStream(ring(m.sampleRate), m.sampleRate); this.line = null; }
    else { this.line = m.line; this.nextTarget = 0; }
  }
  run(T) {
    if (T < this.joinAt) return;
    if (T >= this.nextPing) {
      this.nextPing = T + (T - this.joinAt < 3000 ? 100 : 500);
      const up = this.leg(this.up); this.pongs.push({ at: T + up + this.leg(this.down), c0: T, s: T + up });
    }
    this.pongs = this.pongs.filter((p) => T < p.at || (this.clock.addSample(this.perf(p.c0), p.s, this.perf(p.at)), false));
    if (T >= this.nextTs) {
      this.nextTs = T + 60 + this.r() * 80;
      const now = T + this.r() * 8;
      this.map.add(Math.round(this.ctxOut(now) * this.sr) / this.sr, this.perf(now) + (this.r() - 0.5) * 2);
    }
    while (this.inbox.length && this.inbox[0].at <= T) this.receive(this.inbox.shift().m);
    const ctxNow = Math.floor(this.ctxOut(T + this.latency) * this.sr / BLOCK) * BLOCK / this.sr;
    if (T >= this.nextTarget && this.clock.ready && this.map.ready && this.line && this.line.epoch === this.epoch) {
      this.nextTarget = T + 250;
      this.core.setTarget(computeLiveTarget(this.clock, this.map, this.line, this.srcRate, this.delay, ctxNow));
    }
    const upto = Math.round(ctxNow * this.sr);
    if (this.frames === null) this.frames = upto;
    while (this.frames < upto) {
      this.last = { t: this.frames / this.sr, pos: 0 };
      const was = this.core.sounding;
      if (this.core.process(this.L, this.R, this.last.t) && !was && this.startedAt === null) this.startedAt = T;
      this.last.end = this.core.position; // of the sample right after this block
      for (let i = 0; i < BLOCK; i++) { const d = Math.abs(this.L[i] - this.prev); if (d > this.maxStep) this.maxStep = d; this.prev = this.L[i]; }
      this.frames += BLOCK;
    }
  }
  /** True time at which stream second 0 would have left the speaker, going by what is audible now. */
  zero(rate) { return this.outTime(this.last.t + BLOCK / this.sr) - this.delay - this.last.end * 1000 / rate; }
}

function simulate(laptops, { minutes, crystal = 60, sr = 48000, bufferMs = 700, first = 0, uplink = 1.5, onT, onLine }) {
  const r = rng(99), rate = 1 + crystal * 1e-6, chunk = Math.round(sr / 50), pair = [], lat = [];
  const s = { T: 0, epoch: 0, n: 0, t0: 0, line: null, free: 0, sr, bufferMs, begin(e, n) { s.epoch = e; s.n = n; s.t0 = s.T - n * 1000 / (sr * rate); s.live = new LiveLine({ epoch: e, sampleRate: sr, bufferMs: s.bufferMs }); s.queue = []; s.nextLine = 0; for (const l of laptops) l.send(s.T, { start: e, sampleRate: sr }); } };
  s.captured = (n) => s.t0 + n * 1000 / (sr * rate);
  s.begin(1, first);
  for (const l of laptops) if (l.joinAt) l.inbox.push({ at: l.joinAt, m: { start: 1, sampleRate: sr } });
  for (let T = 0; T < minutes * 60000; T += 4) {
    s.T = T; if (onT) onT(T, s);
    while (s.captured(s.n + chunk) <= T) {
      const hang = r() < 0.001 ? r() * 290 : 0;
      s.free = Math.max(s.free, s.captured(s.n + chunk) + 1 - Math.log(1 - r()) * uplink + hang);
      s.queue.push({ at: s.free, epoch: s.epoch, first: s.n, pcm: pcm(s.n, chunk, sr) }); s.n += chunk;
    }
    while (s.queue.length && s.queue[0].at <= T) {
      const f = s.queue.shift(); s.live.add(f.first + chunk, f.at);
      if (!s.drop || !s.drop(T)) for (const l of laptops) l.send(T, f);
    }
    if (T >= s.nextLine && s.live.line) { s.nextLine = T + 1000; if (onLine) onLine(T, s); for (const l of laptops) l.send(T, { line: s.live.line }); }
    for (const l of laptops) l.run(T);
    if (T % 200 === 0 && T > (s.from ?? 20000) && laptops.every((l) => l.core.sounding)) {
      const z = laptops.map((l) => l.zero(rate));
      pair.push(Math.max(...z) - Math.min(...z)); lat.push(z[0] - s.t0);
    }
  }
  return { pair, lat, s };
}
const three = () => [
  new Laptop({ wall: 30, audio: 50, up: 1.2, down: 1 }, 1),
  new Laptop({ wall: -45, audio: -50, up: 2, down: 2.2, latency: 60, delay: 3 }, 2),
  new Laptop({ wall: 5, audio: 12, up: 2.9, down: 2.6, latency: 25 }, 3),
];

test('live: three laptops, 20 minutes, source +60 ppm, players ±50 ppm, hanging Wi-Fi', (t) => {
  const v = three(), { pair, lat } = simulate(v, { minutes: 20 });
  const step = Math.max(...v.map((l) => l.maxStep)) / natural(F, 48000);
  t.diagnostic(`worst pair: median ${pct(pair, 0.5).toFixed(3)} ms, p99 ${pct(pair, 0.99).toFixed(3)}, max ${pct(pair, 1).toFixed(3)}; latency ${pct(lat, 0).toFixed(1)}..${pct(lat, 1).toFixed(1)} ms; underruns ${v.map((l) => l.core.underruns)}; jumps ${v.map((l) => l.core.jumps)}; steepest step ${step.toFixed(3)} x sine`);
  assert.ok(pair.length > 5800); assert.ok(pct(pair, 0.99) < 1);
  for (const l of v) { assert.equal(l.core.underruns, 0); assert.ok(l.startedAt < 1500, `sounds after ${l.startedAt} ms`); }
  assert.ok(step < 1.05); assert.ok(pct(lat, 1) - pct(lat, 0) < 5);
});

test('live: 44.1 kHz source, joining late, buffer step, lost frames, new epoch', (t) => {
  const v = [...three(), new Laptop({ wall: 20, audio: -30, joinAt: 30000 }, 4)];
  let under = null;
  const { pair } = simulate(v, {
    minutes: 1.6, sr: 44100, first: 1e10,
    onT(T, s) {
      if (T === 40000) { s.bufferMs = 1100; s.live.setBuffer(1100); s.nextLine = 0; }
      if (T === 50000) { s.bufferMs = 600; s.live.setBuffer(600); s.nextLine = 0; }
      s.drop = (x) => x > 60000 && x < 60400;
      if (T === 64000) under = v.map((l) => l.core.underruns);
      if (T === 70000) s.begin(2, 0);
    },
  });
  const step = Math.max(...v.map((l) => l.maxStep)) / natural(F, 48000);
  t.diagnostic(`worst pair p95 ${pct(pair, 0.95).toFixed(3)} ms; joined after ${v[3].startedAt - 30000} ms; underruns ${under}; steepest step ${step.toFixed(3)} x sine`);
  assert.ok(pct(pair, 0.95) < 1); assert.deepEqual(under, [1, 1, 1, 1]);
  assert.ok(v[3].startedAt < 32500); assert.ok(step < 1.1);
  for (const l of v) { assert.equal(l.epoch, 2); assert.ok(l.core.sounding); assert.equal(l.core.underruns, 1); }
});

// --- PlayerCore -------------------------------------------------------------------------------------------------
function play(sr, src, f, sec, { slope = 1, first = 0, each } = {}) {
  const c = new PlayerCore(sr), out = [], L = new Float32Array(BLOCK), R = new Float32Array(BLOCK), chunk = src / 50;
  c.setStream(ring(src), src); let n = first;
  for (let b = 0; b * BLOCK < sec * sr; b++) {
    const T = b * BLOCK / sr;
    while ((n - first) / src < T + 0.5) { if (!each || each(n - first) !== false) c.writeStream(n, pcm(n, chunk, src, f), chunk); n += chunk; }
    if (b % 90 === 0) c.setTarget({ ctxTime: T, pos: first / src + 0.02 + T * slope, slope });
    c.process(L, R, T); out.push(...L);
  }
  return { c, out: Float64Array.from(out) };
}
/** Everything but the tone itself, dB below it. Fits sine and cosine. */
function residue(a, w) {
  let ss = 0, cc = 0, sc = 0, sy = 0, cy = 0;
  for (let i = 0; i < a.length; i++) { const s = Math.sin(w * i), c = Math.cos(w * i); ss += s * s; cc += c * c; sc += s * c; sy += s * a[i]; cy += c * a[i]; }
  const d = ss * cc - sc * sc, p = (sy * cc - cy * sc) / d, q = (cy * ss - sy * sc) / d;
  let e = 0; for (let i = 0; i < a.length; i++) e += (a[i] - p * Math.sin(w * i) - q * Math.cos(w * i)) ** 2;
  return { amp: Math.hypot(p, q), db: 10 * Math.log10(2 * e / a.length / (p * p + q * q)) };
}

test('stream: tones stay pure across sample rates, also far into a stream', (t) => {
  for (const [src, sr] of [[44100, 48000], [48000, 44100], [48000, 48000], [96000, 48000]]) {
    for (const f of [1000, 15000]) {
      const slope = 1.00008, { c, out } = play(sr, src, f, 3, { slope, first: src === 44100 ? 0 : 1e10 });
      const r = residue(out.subarray(sr, 2 * sr), 2 * Math.PI * f * slope / sr);
      t.diagnostic(`${src} -> ${sr}, ${f} Hz: residue ${r.db.toFixed(1)} dB, level ${(20 * Math.log10(r.amp / AMP)).toFixed(3)} dB`);
      assert.ok(r.db < -80); assert.ok(Math.abs(20 * Math.log10(r.amp / AMP)) < 0.1); assert.equal(c.underruns, 0);
    }
  }
});

test('stream: what lies above the output range does not fold back', (t) => {
  const { out } = play(48000, 96000, 34000, 2); // would fold to 14 kHz
  const peak = Math.max(...out.subarray(24000).map(Math.abs));
  t.diagnostic(`34 kHz at 96 kHz played at 48 kHz: ${(20 * Math.log10(peak / AMP)).toFixed(1)} dB`);
  assert.ok(peak < AMP * 1e-3);
});

test('stream: gaps fade out and in without clicks, one underrun each, nothing stale', (t) => {
  const s = (x) => x * 48000, gone = (n) => (n >= s(2) && n < s(2.3)) || (n >= s(4) && n < s(11.5)); // the second is longer than the ring
  const { c, out } = play(48000, 48000, F, 14, { each: (n) => !gone(n) });
  let m = 0; for (let i = 1; i < out.length; i++) m = Math.max(m, Math.abs(out[i] - out[i - 1]));
  t.diagnostic(`underruns ${c.underruns}, steepest step ${(m / natural(F, 48000)).toFixed(3)} x sine`);
  assert.equal(c.underruns, 2); assert.ok(m < natural(F, 48000) * 1.1);
  const quiet = (a, b) => out.subarray(s(a), s(b)).every((v) => v === 0), loud = (a, b) => Math.max(...out.subarray(s(a), s(b))) > 0.49;
  assert.ok(quiet(2, 2.27) && quiet(4, 11.47)); assert.ok(loud(1.9, 1.95) && loud(2.35, 2.4) && loud(3.9, 3.95) && loud(11.55, 11.6));
});

test('stream: samples that vanish under the voice (sleep) die away; it starts again on its own', () => {
  const c = new PlayerCore(48000), L = new Float32Array(BLOCK), R = new Float32Array(BLOCK); c.setStream(ring(48000), 48000);
  for (let n = 0; n < 48000; n += 960) c.writeStream(n, pcm(n, 960, 48000), 960);
  c.setTarget({ ctxTime: 0, pos: 0.1, slope: 1 }); let T = 0, m = 0, prev = 0;
  const go = (k) => { for (; k > 0; k--, T += BLOCK / 48000) { c.process(L, R, T); for (const v of L) { m = Math.max(m, Math.abs(v - prev)); prev = v; } } };
  go(41);
  for (let n = 48000 * 100; n < 48000 * 101; n += 960) c.writeStream(n, pcm(n, 960, 48000), 960);
  go(40); assert.equal(c.underruns, 1); assert.equal(c.sounding, false);
  c.setTarget({ ctxTime: T, pos: 100.2, slope: 1 }); go(40);
  assert.ok(c.sounding); assert.ok(m < natural(F, 48000) * 1.3, String(m / natural(F, 48000)));
});

test('stream: song -> live -> song, late and doubled frames', () => {
  const c = new PlayerCore(48000), L = new Float32Array(BLOCK), R = new Float32Array(BLOCK); let T = 0, m = 0, prev = 0;
  const go = (k) => { for (; k > 0; k--, T += BLOCK / 48000) { c.process(L, R, T); for (const v of L) { m = Math.max(m, Math.abs(v - prev)); prev = v; } } };
  const song = [Float32Array.from({ length: 480000 }, (_, i) => AMP * Math.sin(2 * Math.PI * F * i / 48000))];
  c.setBuffer(song); c.setTarget({ ctxTime: 0, pos: 0, slope: 1 }); go(100);
  const r = ring(44100); c.setStream(r, 44100);
  for (const k of [0, 1, 3, 2, 2, 5, 4, 6, 7, 8, 9]) c.writeStream(k * 4410, pcm(k * 4410, 4410, 44100), 4410);
  c.setTarget({ ctxTime: T, pos: 0.1, slope: 1 }); go(200);
  assert.ok(c.sounding); assert.equal(c.underruns, 0); assert.ok(c.holds(r)); assert.ok(!c.holds(song));
  c.setTarget(null); c.setBuffer(song); c.setTarget({ ctxTime: T, pos: 2, slope: 1 }); go(100);
  assert.ok(c.sounding && c.holds(song) && !c.holds(r)); assert.ok(m < natural(F, 48000) * 1.1);
});

// --- AudioEngine ------------------------------------------------------------------------------------------------
test('engine: frames of other epochs, early frames, silence without a line, back to the song', () => {
  const e = new AudioEngine({ ready: true, toShared: (x) => x }), sent = [];
  e.map = { ready: true, perfAtCtx: (x) => x * 1000 }; e._ctx = { currentTime: 10 };
  e._node = { port: { postMessage: (m) => sent.push(m) } };
  const frame = (epoch, first) => { const b = new ArrayBuffer(24 + 960 * 4), v = new DataView(b); v.setUint8(0, 1); v.setUint8(1, 2); v.setUint16(2, 960, true); v.setUint32(4, epoch, true); v.setFloat64(8, first, true); return b; };
  const take = () => sent.splice(0).map((m) => m.type + (m.type === 'target' ? (m.target ? '+' : '-') : ''));
  e.pushLive(frame(7, 0)); e.pushLive(frame(7, 960)); e.pushLive(new ArrayBuffer(3)); assert.deepEqual(take(), []);
  e.setLiveLine({ epoch: 7, n0: 48000, s0: 9000, msPerSample: 1 / 48 });
  e.startLive({ epoch: 7, sampleRate: 48000 });
  const target = sent.at(-1).target; assert.ok(Math.abs(target.pos - 2) < 1e-9 && Math.abs(target.slope - 1) < 1e-9);
  assert.deepEqual(take(), ['target-', 'stream', 'pcm', 'pcm', 'target+']);
  e.startLive({ epoch: 7, sampleRate: 48000 }); assert.deepEqual(take(), []);
  e.pushLive(frame(6, 0)); e.pushLive(frame(8, 0)); e.pushLive(frame(7, 1920)); assert.deepEqual(take(), ['pcm']);
  e.setDelay(5); assert.ok(Math.abs(sent.at(-1).target.pos - 1.995) < 1e-9); take();
  e.setLiveLine(null); assert.deepEqual(take(), ['target-']);
  e.setLiveLine({ epoch: 7, n0: 0, s0: 0, msPerSample: 1 / 48 }); take();
  e.startLive({ epoch: 8, sampleRate: 44100 }); assert.deepEqual(take(), ['target-', 'stream', 'pcm']);
  e._cache.set('x', 100); e.setTransport({ state: 'playing', trackId: 'x', startAt: 0, position: 0 }); assert.deepEqual(take(), []);
  e.stopLive(); assert.deepEqual(take(), ['target-', 'stream', 'use', 'target+']);
});

// --- LiveLine ---------------------------------------------------------------------------------------------------
function feed(l, { hours, ppm, sr = 48000, delay, each, lost = 0, lostAt = Infinity }) {
  const chunk = sr / 50; let free = 0;
  for (let n = chunk; n < hours * 3600 * sr; n += chunk) {
    const cap = 5e6 + n * 1000 / (sr * (1 + ppm * 1e-6)) + (n > lostAt ? lost : 0);
    free = Math.max(free, cap + delay(cap)); l.add(n, free); each(n, cap, free);
  }
}

test('LiveLine: rate found, moves slowly, never leaves the buffer, stalls of 500 ms with bursts, 4 hours', (t) => {
  for (const ppm of [60, -190, 190]) {
    const r = rng(3), l = new LiveLine({ epoch: 1, sampleRate: 48000, bufferMs: 700 });
    let firstLine = null, prev = null, move = 0, lo = Infinity, hi = -Infinity, late = 0, end = 0, stall = 0;
    feed(l, {
      hours: 4, ppm,
      delay: (T) => { if (r() < 1 / 3000) stall = T + 500; return stall > T ? stall - T : 1 - Math.log(1 - r()) * 4; },
      each: (n, cap, at) => {
        const v = l.line; if (!v) return;
        if (firstLine === null) firstLine = at - 5e6;
        const plays = v.s0 + (n - v.n0) * v.msPerSample, lat = plays - cap;
        if (at > plays) late++;
        if (cap - 5e6 > 1000) {
          lo = Math.min(lo, lat); hi = Math.max(hi, lat);
          if (prev && cap - prev.cap >= 1000) { move = Math.max(move, Math.abs(lat - prev.lat)); prev = { cap, lat }; } else if (!prev) prev = { cap, lat };
        }
        end = lat;
      },
    });
    t.diagnostic(`${ppm} ppm: measured ${l.ppm.toFixed(2)}, line after ${firstLine.toFixed(0)} ms, latency ${lo.toFixed(1)}..${hi.toFixed(1)} ms (at the end ${end.toFixed(2)}), fastest move ${move.toFixed(3)} ms/s, late frames ${late}`);
    assert.ok(Math.abs(l.ppm - ppm) < 1.5); assert.ok(firstLine < 300); assert.ok(move < 0.3); assert.equal(late, 0);
    assert.ok(lo > 690 && hi < 715);
  }
});

test('LiveLine: buffer step is exact; a source that skipped time is caught up with', () => {
  const l = new LiveLine({ epoch: 5, sampleRate: 48000, bufferMs: 700 }); let lat = 0, stepped = false;
  feed(l, {
    hours: 0.05, ppm: 20, delay: () => 2, lost: 2500, lostAt: 48000 * 90,
    each: (n, cap) => {
      if (n === 48000 * 60) { const a = l.line; l.setBuffer(1000); const b = l.line; stepped = Math.abs(b.s0 - a.s0 - 300) < 1e-6 && a.n0 === b.n0 && a.msPerSample === b.msPerSample; }
      if (l.line) lat = l.line.s0 + (n - l.line.n0) * l.line.msPerSample - cap;
    },
  });
  assert.ok(stepped); assert.ok(Math.abs(lat - 1002) < 1, String(lat)); assert.equal(l.line.epoch, 5);
});
