import test from 'node:test';
import assert from 'node:assert/strict';
import { ClockSync } from '../public/js/clock.js';
import { AudioMap } from '../public/js/audio-map.js';
import { PlayerCore } from '../public/js/player-core.js';
import { computeTarget } from '../public/js/engine.js';

function rng(seed) { return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const pct = (a, p) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];
const SR = 48000, BLOCK = 128;

// A laptop. T is true (= server) time in ms. Its own clocks have an offset and a rate error.
class Device {
  constructor(o, seed) {
    Object.assign(this, { wall: 0, audio: 0, up: 1.5, down: 1.4, jitter: 1.5, spike: 0.03, quant: 0, latency: 40, delay: 0 }, o);
    this.r = rng(seed);
    this.perf0 = 1000 + this.r() * 1e6; this.frames = 0;
    this.stepPerf = 0; this.stepCtx = 0; this.asleepUntil = 0;
    this.clock = new ClockSync(); this.map = new AudioMap(); this.core = new PlayerCore(SR);
    // Tiny song: outside of it the core skips the arithmetic but runs the same control loop, so hours are cheap.
    this.core.setBuffer([new Float32Array(16)]);
    this.nextPing = 0; this.nextTs = 0; this.nextTarget = 0; this.pongs = []; this.errs = [];
    this.L = new Float32Array(BLOCK); this.R = new Float32Array(BLOCK);
  }
  perf(T) { return T * (1 + this.wall * 1e-6) + this.perf0 + this.stepPerf; }
  ctxOut(T) { return (T * (1 + this.audio * 1e-6) + this.stepCtx) / 1000; } // frame at the speaker at T
  outTime(ctx) { return (ctx * 1000 - this.stepCtx) / (1 + this.audio * 1e-6); }
  leg(min) { const e = -Math.log(1 - this.r()) * this.jitter; return min + e + (this.r() < this.spike ? 20 + this.r() * 150 : 0); }
  run(T, tr) { // up to true time T
    if (T < this.asleepUntil) return;
    if (T >= this.nextPing) {
      this.nextPing = T + (T < 3000 ? 100 : 500);
      const up = this.leg(this.up), dn = this.leg(this.down);
      this.pongs.push({ at: T + up + dn, c0: T, s: T + up });
    }
    this.pongs = this.pongs.filter((p) => T < p.at || (this.clock.addSample(this.perf(p.c0), p.s, this.perf(p.at)), false));
    if (T >= this.nextTs) {
      this.nextTs = T + 60 + this.r() * 80;
      const now = T + this.r() * 8; // the 8 ms simulation step must not beat with the 128-frame quantisation
      let c = this.ctxOut(now), p = this.perf(now) + (this.r() - 0.5) * 2 * 1.2;
      if (this.quant) c = Math.round(c * SR / this.quant) * this.quant / SR;
      if (this.r() < 0.01) p += 15 * this.r();
      if (T < 200) c = p = 0;
      this.map.add(c, p);
    }
    const ctxNow = Math.floor((this.ctxOut(T) + this.latency / 1000) * SR / BLOCK) * BLOCK / SR;
    if (T >= this.nextTarget && this.clock.ready && this.map.ready && tr) {
      this.nextTarget = T + 250;
      this.core.setTarget(computeTarget(this.clock, this.map, tr, this.delay, ctxNow));
    }
    const upto = Math.round(ctxNow * SR);
    if (upto - this.frames > SR) this.frames = upto;
    while (this.frames < upto) {
      const t = this.frames / SR, pos = this.core.position;
      this.core.process(this.L, this.R, t);
      this.frames += BLOCK;
      this.last = { t, pos };
    }
  }
  // Error of what is audible: song position at the speaker, against the ideal at that true time. ms, late = positive.
  audible(tr) { const T = this.outTime(this.last.t); return (tr.position * 1000 + T - tr.startAt - this.delay) - this.last.pos * 1000; }
}

function simulate(devs, minutes, onT) {
  const tr = { state: 'playing', trackId: 'x', startAt: 4000, position: 0 }, pair = [], step = 8;
  for (let T = 0; T < minutes * 60000; T += step) {
    if (onT) onT(T);
    for (const d of devs) d.run(T, tr);
    if (T % 200 === 0 && T > 20000) {
      const e = devs.map((d) => d.audible(tr));
      let m = 0;
      for (let i = 0; i < e.length; i++) for (let j = i + 1; j < e.length; j++) m = Math.max(m, Math.abs(e[i] - e[j]));
      pair.push({ T, m, e });
    }
  }
  return pair;
}

const three = (o = {}) => [
  new Device({ wall: 30, audio: -80, up: 1.2, down: 1.0, ...o }, 1),
  new Device({ wall: -45, audio: 80, up: 2.0, down: 2.2, quant: 128, latency: 60, ...o }, 2),
  new Device({ wall: 5, audio: 12, up: 2.9, down: 2.6, latency: 25, ...o }, 3),
];

test('three laptops stay together for 20 minutes on jittery Wi-Fi', (t) => {
  const v = simulate(three(), 20).map((p) => p.m);
  t.diagnostic(`worst pair: median ${pct(v, 0.5).toFixed(3)} ms, p99 ${pct(v, 0.99).toFixed(3)} ms, max ${pct(v, 1).toFixed(3)} ms`);
  assert.ok(pct(v, 0.99) < 1); assert.ok(pct(v, 1) < 1.5);
});

test('bad Wi-Fi: 5 ms jitter and 15 % spikes', (t) => {
  const v = simulate(three({ jitter: 5, spike: 0.15 }), 12).map((p) => p.m);
  t.diagnostic(`worst pair: median ${pct(v, 0.5).toFixed(3)} ms, p99 ${pct(v, 0.99).toFixed(3)} ms, max ${pct(v, 1).toFixed(3)} ms`);
  assert.ok(pct(v, 0.99) < 2);
});

test('one hour without slow drift', (t) => {
  const v = simulate(three(), 60).map((p) => p.m), end = v.slice(-3000);
  t.diagnostic(`last 10 min: p99 ${pct(end, 0.99).toFixed(3)} ms`);
  assert.ok(pct(v, 0.99) < 1); assert.ok(pct(end, 0.99) < 1);
});

test('recovers from sleep (clock step) and from an audio device change', (t) => {
  const devs = three();
  const v = simulate(devs, 6, (T) => {
    if (T === 75000) devs[0].asleepUntil = 120000;
    if (T === 120000) devs[0].stepPerf = devs[0].stepCtx = -45000; // its clocks stood still while asleep
    if (T === 240000) devs[1].stepCtx = -23;           // new output device: timeline moved by 23 ms
  });
  const rec = (T0) => { const w = v.filter((p) => p.T > T0); let last = T0; for (const p of w) if (p.T < T0 + 100000 && p.m > 1.2) last = p.T; return (last - T0) / 1000; };
  t.diagnostic(`back within 1.2 ms after ${rec(120000)} s (sleep) and ${rec(240000)} s (device change)`);
  assert.ok(rec(120000) < 10); assert.ok(rec(240000) < 8);
});

test('ClockSync: drift, inversion, spikes do not move it', () => {
  const c = new ClockSync(), r = rng(9);
  assert.equal(c.ready, false);
  const off = (x) => 5000 + 40e-6 * x;
  for (let x = 0; x < 200000; x += 500) { const u = 1.5 + r(), d = 1.5 + r(), m = x + u; c.addSample(x, m + off(m), x + u + d); }
  assert.ok(c.ready); assert.ok(Math.abs(c.driftPpm - 40) < 3);
  const x = 200000;
  assert.ok(Math.abs(c.toShared(x) - x - off(x)) < 0.2);
  assert.ok(Math.abs(c.toLocal(c.toShared(x)) - x) < 1e-6);
  const before = c.toShared(x + 3000);
  for (let i = 0; i < 10; i++) { const a = x + i * 200, s = a + 140; c.addSample(a, s + off(s), a + 141.7); }
  assert.ok(Math.abs(c.toShared(x + 3000) - before) < 0.1);
});

test('AudioMap: ignores zeros and repeats, round trip', () => {
  const m = new AudioMap();
  m.add(0, 0); m.add(0, 50); assert.equal(m.ready, false);
  for (let i = 1; i < 100; i++) { m.add(i * 0.1, 1000 + i * 100); m.add(i * 0.1, 1000 + i * 100); }
  assert.ok(m.ready); assert.ok(Math.abs(m.ctxAtPerf(6000) - 5) < 1e-5);
  assert.ok(Math.abs(m.perfAtCtx(m.ctxAtPerf(7000)) - 7000) < 1e-6);
});

// --- PlayerCore with real sound ---------------------------------------------------------------------------------
const F = 440, sine = (sec, f = F) => Float32Array.from({ length: Math.round(sec * SR) }, (_, i) => 0.5 * Math.sin(2 * Math.PI * f * i / SR));
function render(core, from, to, each) {
  const n = Math.round((to - from) * SR / BLOCK), out = new Float32Array(n * BLOCK), R = new Float32Array(BLOCK);
  for (let b = 0; b < n; b++) { const t = from + b * BLOCK / SR; if (each) each(t, b); core.process(out.subarray(b * BLOCK, (b + 1) * BLOCK), R, t); }
  return out;
}
const biggestStep = (a) => { let m = 0; for (let i = 1; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - a[i - 1])); return m; };
const NATURAL = 0.5 * 2 * Math.PI * F / SR; // steepest step of the pure sine

test('no clicks while steering, jumping, pausing, resuming, swapping songs', (t) => {
  const c = new PlayerCore(SR); c.setBuffer([sine(20)]);
  const line = (ctxTime, pos) => ({ ctxTime, pos, slope: 1.00005 });
  let shift = 0; const r = rng(4);
  const out = render(c, 0, 12, (T, b) => {
    if (b === 750) shift += 0.004;           // steer
    if (b === 1900) shift += 0.0317;         // jump
    if (b === 1901) shift -= 0.5;            // another one during the crossfade
    if (b === 2600) c.setTarget(null);
    if (b > 2600 && b < 2900) return;
    if (b === 3300) c.setBuffer([sine(20, 330)]);
    if (b === 3700) { c.setTarget(null); c.setBuffer([sine(20)]); }
    if (b === 3900) c.setGain(0.4);
    if (b === 4000) c.setChannel('mono');
    if (b % 94 === 0 || b === 1900 || b === 1901 || b === 2900) c.setTarget(line(T, T + shift + (r() - 0.5) * 2e-5));
  });
  const m = biggestStep(out);
  t.diagnostic(`largest sample step ${(m / NATURAL).toFixed(3)} x that of the pure sine, ${c.jumps} jumps`);
  assert.ok(c.jumps >= 3); assert.ok(m < NATURAL * 1.1);
  assert.ok(out.every(Number.isFinite));
});

test('locked output is a clean copy: no wobble, treble intact', (t) => {
  for (const f of [1000, 15000]) {
    const c = new PlayerCore(SR); c.setBuffer([sine(10, f)]); const r = rng(5);
    const slope = 1.00007;
    const out = render(c, 0, 8, (T, b) => { if (b % 94 === 0) c.setTarget({ ctxTime: T, pos: T * slope + (r() - 0.5) * 4e-5, slope }); });
    // Amplitude in 20 ms windows, in dB
    const lv = []; for (let i = SR; i + 960 < out.length; i += 960) { let s = 0; for (let k = 0; k < 960; k++) s += out[i + k] ** 2; lv.push(10 * Math.log10(s / 960 / 0.125)); }
    const w = Math.max(...lv) - Math.min(...lv);
    t.diagnostic(`${f} Hz: level wobble ${w.toFixed(3)} dB, loss ${(-Math.min(...lv)).toFixed(3)} dB`);
    assert.ok(w < 0.1); assert.ok(Math.min(...lv) > -0.1);
  }
});

test('error is steered away, rate limited, no hunting', () => {
  const c = new PlayerCore(SR); c.setBuffer([new Float32Array(16)]);
  c.setTarget({ ctxTime: 0, pos: 1, slope: 1 }); render(c, 0, 1);
  c.setTarget({ ctxTime: 0, pos: 1.004, slope: 1 });
  let low = 1, prev = c.position;
  render(c, 1, 16, () => { const p = c.position, d = (p - prev) * SR / BLOCK; if (d) assert.ok(Math.abs(d - 1) < 0.00151); prev = p; low = Math.min(low, c.posError); });
  assert.equal(c.jumps, 0); assert.ok(Math.abs(c.posError) < 2e-6); assert.ok(low > -1e-4);
});

test('silent before 0, before startPos and after the end; seek lands exactly', () => {
  const c = new PlayerCore(SR), s = sine(2); c.setBuffer([s]);
  c.setTarget({ ctxTime: 0, pos: -0.5, slope: 1, startPos: 0 });
  let o = render(c, 0, 3);
  assert.ok(o.subarray(0, 0.499 * SR).every((v) => v === 0));
  for (let i = 100; i < 90000; i += 777) assert.ok(Math.abs(o[i + SR / 2] - s[i]) < 1e-4);
  assert.ok(o.subarray(2.51 * SR).every((v) => v === 0));
  c.setTarget({ ctxTime: 3, pos: 0.4, slope: 1, startPos: 1 });      // resume at 1 s, 0.6 s from now
  o = render(c, 3, 4.5);
  assert.ok(o.subarray(0.02 * SR, 0.599 * SR).every((v) => v === 0));
  const i = Math.round(1 * SR); assert.ok(Math.abs(o[i] - s[Math.round(1.4 * SR)]) < 1e-4);
  c.setTarget(null); o = render(c, 4.5, 4.6);
  assert.ok(o.subarray(0.0125 * SR).every((v) => v === 0)); assert.equal(c.sounding, false);
});

test('channel routing', () => {
  const c = new PlayerCore(SR), k = (v) => new Float32Array(SR).fill(v); c.setBuffer([k(0.2), k(0.6)]);
  const L = new Float32Array(BLOCK), R = new Float32Array(BLOCK); let T = 0.1;
  for (const [ch, l, r] of [['stereo', .2, .6], ['left', .2, .2], ['right', .6, .6], ['mono', .4, .4]]) {
    c.setChannel(ch); c.setTarget({ ctxTime: 0, pos: 0, slope: 1 });
    for (let i = 0; i < 60; i++, T += BLOCK / SR) c.process(L, R, T);
    assert.ok(Math.abs(L[127] - l) < 1e-3 && Math.abs(R[127] - r) < 1e-3, ch);
  }
});
