import test from 'node:test';
import assert from 'node:assert/strict';
import { azimuth, roles, matrix, planFor, orbitGains, LAYOUTS } from '../public/js/spatial.js';
import { PlayerCore } from '../public/js/player-core.js';
import { Upmixer } from '../public/js/upmix.js';
import { AudioEngine } from '../public/js/engine.js';

function rng(seed) { return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const SR = 48000, BLOCK = 128, db = (x) => 10 * Math.log10(Math.max(x, 1e-30));
const near = (a, b, e = 1e-9, msg) => assert.ok(Math.abs(a - b) <= e, `${msg || ''} ${a} != ${b}`);
const power = (a, from = 0, to = a.length) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return s / (to - from); };

/** Laptops at [azimuth, metres] around a listener who looks up the map. */
const at = (...p) => p.map(([az, d = 1], i) => ({ id: 'abcdefgh'[i], x: 3 + d * Math.sin(az * Math.PI / 180), y: 3 - d * Math.cos(az * Math.PI / 180), online: true }));
const movie = (o) => ({ w: 6, h: 6, listen: { x: 3, y: 3 }, facing: 0, scene: 'movie', surround: 0.7, ...o });
const party8d = (o) => movie({ scene: 'party', effect: '8d', orbitS: 12, ...o });
const THREE = at([-30], [30], [180]);

const noise = (n, seed, amp = 0.2) => { const r = rng(seed); return Float32Array.from({ length: n }, () => (r() + r() + r() - 1.5) * amp * 2); };
const sine = (n, f, amp = 0.3, sr = SR) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * f * i / sr));
/** Plays channels as a live stream (Int16) or as a song through one core; returns the left speaker. */
function play(plan, channels, { sec = channels[0].length / SR - 0.6, sr = SR, src = SR, song = false, first = 0, start = 0.05, each, right } = {}) {
  const c = new PlayerCore(sr), C = channels.length, out = new Float32Array(Math.floor(sec * sr / BLOCK) * BLOCK), R = new Float32Array(BLOCK);
  c.setPlan(plan);
  if (song) c.setBuffer(channels);
  else {
    const n = channels[0].length, pcm = new Int16Array(960 * C); c.setStream(channels.map(() => new Float32Array(Math.max(n, 6 * src))), src);
    for (let f = 0; f + 960 <= n; f += 960) { for (let i = 0; i < 960; i++) for (let k = 0; k < C; k++) pcm[i * C + k] = Math.round(channels[k][f + i] * 32767); c.writeStream(first + f, pcm, 960); }
  }
  c.setTarget({ ctxTime: 0, pos: first / src + start, slope: 1 });
  for (let i = 0; i < out.length; i += BLOCK) { if (each) each(c, i / sr); c.process(out.subarray(i, i + BLOCK), R, i / sr); if (right) right.set(R, i); }
  return out;
}

// --- spatial ----------------------------------------------------------------------------------------------------
test('azimuth and roles follow the arrow', () => {
  const r = movie(), d = at([-30], [30], [180], [95], [-140]);
  [-30, 30, 180, 95, -140].forEach((a, i) => near(Math.abs(azimuth(d[i], r)), Math.abs(a), 1e-6));
  near(azimuth({ x: 5, y: 3 }, movie({ facing: 90 })), 0); near(azimuth({ x: 3, y: 1 }, movie({ facing: 90 })), -90);
  assert.deepEqual(Object.values(roles(d, r)).map((v) => v.role), ['front-left', 'front-right', 'back', 'right', 'back-left']);
  assert.equal(roles(at([-10], [0], [10]), r).b.label, 'Front'); assert.equal(azimuth({ x: 3, y: 3 }, movie({ facing: 200 })), 0);
});

test('three laptops: 5.1, 7.1 and stereo go where they belong', (t) => {
  const m = matrix(THREE, movie(), '5.1'), [a, b, c] = 'abc'.split('').map((k) => m[k].gains), k = a[0];
  t.diagnostic(`5.1 [FL FR FC LFE SL SR]: left ${a.map((v) => v.toFixed(3))} | right ${b.map((v) => v.toFixed(3))} | back ${c.map((v) => v.toFixed(3))}`);
  assert.deepEqual([a[1], a[4], a[5], b[0], b[4], b[5], c[0], c[1], c[2], c[3]], Array(10).fill(0));
  near(db((a[2] / k) ** 2), -3.01, 0.01); near(a[2], b[2]); near(a[3], b[3]); near(b[1], k); near(db((c[4] / c[5]) ** 2), 0, 1e-9); near(c[4] / k, Math.SQRT1_2, 1e-9);
  const e = m.a.feeds[8], f = m.c.feeds[8]; assert.ok(e[4] === 0 && e[6] === 0); assert.ok(f.slice(4).every((v) => v > 0.5) && f.slice(0, 4).every((v) => v === 0));
  assert.deepEqual(m.a.feeds[2], [1, 0]); assert.deepEqual(m.b.feeds[2], [0, 1]); assert.equal(m.a.surround, null); assert.equal(m.c.surround.delayMs, 15);
  const p = planFor('a', at([-10], [10]), movie(), '5.1'); // no one behind: folded into the front
  near(p.gains[4] / p.gains[0], Math.SQRT1_2, 1e-9); assert.equal(p.gains[1], 0); assert.equal(p.gains[5], 0);
  const quad = matrix(at([-30], [30], [-120], [120]), movie(), '5.1'); assert.ok(quad.c.gains[4] / quad.a.gains[0] > 0.99 && quad.c.gains[5] === 0 && quad.d.gains[4] === 0);
  assert.equal(quad.c.surround.decorrelate, true);
});

test('any arrangement of 1..8 laptops: every channel is heard, nobody is idle, plain numbers', () => {
  const r = rng(5), cases = [at([0]), at([170]), at([20], [20]), at([20], [21], [160]), at([-10], [10]), at([30], [50], [70]), at([100], [150]), at([0, 0]), at([0, 0], [180]), at([-179.5], [179.5], [0]), at([-60], [-20], [0], [20], [60], [120], [180], [-120])];
  for (let i = 0; i < 400; i++) cases.push(at(...Array.from({ length: 1 + Math.floor(r() * 8) }, () => [r() * 360, r() * 4])));
  for (const d of cases) for (const room of [movie(), party8d()]) for (const l of Object.keys(LAYOUTS)) {
    const m = matrix(d, room, l), ps = Object.values(m); assert.equal(ps.length, d.length);
    if (room.scene === 'movie') {
      LAYOUTS[l].forEach((name, c) => { const q = ps.reduce((s, p) => s + (p.gains[c] / p.trimGain) ** 2, 0); assert.ok(q > 0.01, `${name} is lost: ${JSON.stringify(d)}`); });
      for (const p of ps) { assert.ok(p.gains.every((v) => v >= 0 && v <= 1.43)); assert.ok(p.gains.some((v) => v / p.trimGain > 0.1) || p.surround, 'idle laptop'); }
    } else for (const p of ps) assert.ok(p.orbit.gain > 0 && Number.isFinite(p.orbit.gain));
    assert.deepEqual(JSON.parse(JSON.stringify(m)), m);
  }
  const s = matrix(at([-30], [-30], [30]), movie()); near(s.a.gains[0] ** 2 + s.b.gains[0] ** 2, s.c.gains[1] ** 2, 1e-9); // same place: shared
  const far = matrix(at([-30, 1], [30, 2]), movie()); near(far.b.gains[1] / far.a.gains[0], 2, 1e-9); assert.ok(far.b.gains[1] <= 1);
  assert.equal(planFor('a', THREE, movie({ scene: 'party', effect: 'none' })), null); assert.equal(planFor('zz', THREE, movie()), null);
  assert.equal(Object.keys(matrix([...THREE.slice(1), { ...THREE[0], online: false }], movie())).length, 2); assert.deepEqual(matrix([], movie()), {});
});

test('planFor is fast enough for every drag event', (t) => {
  const d = at([-60], [-20], [20], [60], [120], [180], [-120], [90]), t0 = performance.now();
  for (let i = 0; i < 200; i++) { planFor('a', d, movie({ facing: i }), '7.1'); planFor('a', d, party8d({ facing: i })); }
  const ms = (performance.now() - t0) / 400; t.diagnostic(`${ms.toFixed(3)} ms for 8 laptops`); assert.ok(ms < 3);
});

test('8D: total power constant within 1 dB for any music, 1..8 laptops, never silent', (t) => {
  const o = new Float64Array(4); let lo = 9, hi = -9;
  for (const d of [at([0]), at([-10], [10]), THREE, at([0], [90]), at([-30], [-30], [30], [180]), at([0], [45], [90], [135], [180], [-135], [-90], [-45])]) {
    const m = matrix(d, party8d()); let same = [], indep = [], quiet = 1;
    for (let s = 0; s < 12; s += 0.02) {
      let a = 0, b = 0;
      for (const p of Object.values(m)) { orbitGains(p.orbit, s, o); a += (o[0] + o[1]) ** 2; b += o[0] ** 2 + o[1] ** 2; quiet = Math.min(quiet, o[0] ** 2 + o[1] ** 2); assert.ok((o[0] + o[1]) * p.orbit.gain <= 1.0001); }
      same.push(db(a)); indep.push(db(b));
    }
    for (const v of [same, indep]) { const mid = (Math.max(...v) + Math.min(...v)) / 2; lo = Math.min(lo, Math.min(...v) - mid); hi = Math.max(hi, Math.max(...v) - mid); }
    assert.ok(quiet > 1e-3);
  }
  t.diagnostic(`total power ${lo.toFixed(2)}..+${hi.toFixed(2)} dB (L=R as well as independent L, R)`); assert.ok(lo > -1 && hi < 1);
});

// --- through the player -----------------------------------------------------------------------------------------
test('5.1 live: power per direction, separation, timing exactly as without a plan', (t) => {
  const n = SR * 1.6, names = LAYOUTS['5.1'], f = [700, 900, 1100, 1300, 1500, 1700], m = matrix(THREE, movie(), '5.1');
  const ch = f.map((x) => sine(n, x, 0.15)), got = {};
  for (const id of 'abc') {
    const o = play(m[id], ch).subarray(SR / 4, SR / 4 + SR / 2);
    got[id] = f.map((x) => { let s = 0, c = 0; o.forEach((v, i) => { s += v * Math.sin(2 * Math.PI * x * i / SR); c += v * Math.cos(2 * Math.PI * x * i / SR); }); return db((2 * Math.hypot(s, c) / o.length / 0.15) ** 2); });
    t.diagnostic(`${m[id].role.padEnd(11)} ${names.map((k, i) => `${k} ${got[id][i] < -80 ? '--' : got[id][i].toFixed(1)}`).join('  ')} dB`);
    names.forEach((_, i) => { const want = db(m[id].gains[i] ** 2); if (want > -100) near(got[id][i], want, 0.05); else assert.ok(got[id][i] < -80); });
  }
  assert.ok(got.a[0] - got.a[1] > 75);
  const s = [noise(n, 1), noise(n, 2)], x = play(planFor('a', THREE, movie()), s), y = play(null, s);
  let e = 0; for (let i = SR / 4; i < y.length; i++) e = Math.max(e, Math.abs(x[i] - y[i])); assert.ok(e < 1e-6, `differs by ${e}`);
  const v = play(planFor('a', THREE, movie()), s, { song: true }), w = play(null, s, { song: true });
  e = 0; for (let i = SR / 4; i < y.length; i++) e = Math.max(e, Math.abs(v[i] - w[i])); assert.ok(e < 1e-6, `song differs by ${e}`);
});

test('surround source without a plan: dialogue is not lost', () => {
  const n = SR, ch = LAYOUTS['5.1'].map((k) => sine(n, 500, k === 'FC' ? 0.3 : 0)), R = new Float32Array(n), L = play(null, ch, { right: R });
  assert.ok(power(L, 9600) > 0.005); near(power(L, 9600), power(R, 9600, L.length), 1e-6);
});

/** Speech-like: noise in syllables with pauses, low-passed. */
function speech(n, seed) { const a = noise(n, seed, 0.5); let y = 0; for (let i = 0; i < n; i++) { y += (a[i] - y) * 0.25; a[i] = y * Math.max(0, Math.sin(2 * Math.PI * 3.1 * i / SR)) * (Math.sin(2 * Math.PI * 0.4 * i / SR) > -0.7 ? 1 : 0); } return a; }
/** How much of `ref` is in `x` (least squares), the delay being known. */
const share = (x, ref, d) => { let a = 0, b = 0; for (let i = SR / 2; i < x.length; i++) { a += x[i] * ref[i - d]; b += ref[i - d] ** 2; } return a / b; };

test('rear from stereo: dialogue stays in front, ambience comes through', (t) => {
  const n = SR * 5, plan = planFor('c', THREE, movie()), v = speech(n, 3), out = (l, r) => play(plan, [l, r], { song: true });
  const d = Math.round(0.015 * SR) - 0.05 * SR; // out[i] = source at i + 0.05 s - 15 ms
  const same = out(v, v), pv = power(v, SR / 2, same.length);
  // Near the centre: 0.8 dB louder left, 4 samples late on the right, some room on each side.
  const ra = noise(n, 11, 0.004), rb = noise(n, 12, 0.004);
  const nl = v.map((x, i) => x * 1.05 + ra[i]), nr = v.map((_, i) => (v[i - 4] || 0) * 0.95 + rb[i]), close = out(nl, nr);
  const hard = out(v, new Float32Array(n)), anti = out(v, v.map((x) => -x));
  const a = noise(n, 21), b = noise(n, 22), amb = out(a, b);
  // A quiet hall under loud dialogue, as in a film.
  const mix = out(v.map((x, i) => x + a[i] * 0.15), v.map((x, i) => x + b[i] * 0.15));
  const R = { same: db(power(same, SR / 2) / pv), close: db(power(close, SR / 2) / pv), hard: db(power(hard, SR / 2) / pv), anti: db(power(anti, SR / 2) / pv), leak: db(share(mix, v, d) ** 2), hall: db(power(mix, SR / 2) / (power(a) * 0.15 ** 2)) };
  const bw = (7000 - 120) / 24000; R.amb = db(power(amb, SR / 2) / (power(a) * bw));
  t.diagnostic(`rear relative to one front channel: L=R ${R.same.toFixed(0)} dB, near centre with room ${R.close.toFixed(1)}, one side only ${R.hard.toFixed(0)}, opposite phase ${R.anti.toFixed(1)}, independent ${R.amb.toFixed(1)} (in band); dialogue leaking next to a hall ${R.leak.toFixed(1)}, the hall itself ${R.hall.toFixed(1)} (all band)`);
  assert.ok(R.same < -60); assert.ok(R.close < -15); assert.ok(R.hard < -20); assert.ok(R.anti > -4); assert.ok(R.leak < -20);
  assert.ok(Math.abs(R.amb) < 1.5); assert.ok(R.hall > -12);
});

test('rear is linear phase, 15 ms late, and steady', (t) => {
  const n = SR * 4, a = noise(n, 31), b = noise(n, 32), o = play(planFor('c', THREE, movie()), [a, b], { song: true });
  let best = 0, where = 0;
  for (let lag = -200; lag < 1500; lag++) { let s = 0; for (let i = SR; i < 2 * SR; i++) s += o[i] * a[i + 2400 - lag]; if (s > best) { best = s; where = lag; } }
  t.diagnostic(`the rear follows the front by ${(where / 48).toFixed(2)} ms`); assert.equal(where, 720);
  const lv = []; for (let i = SR; i + SR / 5 < o.length; i += SR / 5) lv.push(db(power(o, i, i + SR / 5)));
  assert.ok(Math.max(...lv) - Math.min(...lv) < 1.5, `level varies ${Math.max(...lv) - Math.min(...lv)}`);
});

test('two behind: decorrelated, same level; upmix does not depend on when a laptop joined', (t) => {
  const n = SR * 4, a = noise(n, 41), b = noise(n, 42), c = noise(n, 43), l = a.map((x, i) => x + c[i] * 0.7), r = b.map((x, i) => x + c[i] * 0.7);
  const src = { channels: [l, r], lo: 0, hi: n, size: n }, cor = [];
  const whole = (u, from) => { const o = [new Float32Array(n), new Float32Array(n)]; for (let i = from; i < n - 256; i += 128) { u.ensure(i, i + 127, src); for (let k = 0; k < 2; k++) for (let j = i; j < i + 128; j++) o[k][j] = u.out[k][j % u.size]; } return o; };
  for (const on of [false, true]) { const u = new Upmixer(SR); u.decorrelate = on; const o = whole(u, 0); let s = 0; for (let i = SR; i < 3 * SR; i++) s += o[0][i] * o[1][i]; cor.push(s / 2 / SR / Math.sqrt(power(o[0], SR, 3 * SR) * power(o[1], SR, 3 * SR))); }
  const x = whole(new Upmixer(SR), 0), y = whole(new Upmixer(SR), 47 * 128); let e = 0; for (let i = 2 * SR; i < 3 * SR; i++) e += (x[0][i] - y[0][i]) ** 2;
  const d = db(e / SR / power(x[0], 2 * SR, 3 * SR));
  t.diagnostic(`correlation of the two rears ${cor[0].toFixed(2)}, decorrelated ${cor[1].toFixed(2)}; late joiner differs by ${d.toFixed(0)} dB after 1.9 s`);
  assert.ok(Math.abs(cor[1]) < 0.4 && Math.abs(cor[1]) <= Math.abs(cor[0]) + 0.02); assert.ok(d < -90);
});

test('8D through the player: phase agrees between 44.1 and 48 kHz laptops, power is constant', (t) => {
  const m = matrix(THREE, party8d({ orbitS: 4 })), n = SR * 5.6, one = new Float32Array(n).fill(0.25), first = 48000 * 7200; // two hours in
  // Constant input: the output is the sum of the gains, i.e. the orbit itself.
  const a = play(m.a, [one, one], { first, start: 0.1 }), b = play(m.a, [one, one], { first, start: 0.1, sr: 44100 });
  let e = 0; for (let k = 20; k < 480; k++) { const T = k / 100; e = Math.max(e, Math.abs(a[Math.round(T * SR)] - b[Math.round(T * 44100)]) / 0.25); }
  const o = new Float64Array(4); let g = 0;
  for (let k = 20; k < 480; k++) { orbitGains(m.a.orbit, 7200 + 0.1 + k / 100, o); g = Math.max(g, Math.abs(a[k * 480] / 0.25 - (o[0] + o[1]) * m.a.orbit.gain)); }
  const music = (seed) => { let y = 0; return noise(n, seed, 1).map((v) => (y += (v - y) * 0.15)); }; // most power below 1.5 kHz
  const s = [music(51), music(52)], q = 'abc'.split('').map((id) => play(m[id], s, { song: true })), lv = [];
  for (let i = SR / 2; i + SR / 4 < q[0].length; i += SR / 8) lv.push(db(q.reduce((z, x) => z + power(x, i, i + SR / 4), 0)));
  t.diagnostic(`gain differs by at most ${e.toExponential(1)} between the two, ${g.toExponential(1)} from the ideal; total power ${(Math.max(...lv) - Math.min(...lv)).toFixed(2)} dB peak to peak with noise`);
  assert.ok(e < 2e-3); assert.ok(g < 0.015); assert.ok(Math.max(...lv) - Math.min(...lv) < 2);
});

test('no clicks while laptops are dragged, the arrow turns, scenes and layouts change', (t) => {
  const f = 330, n = SR * 8, steep = 2 * Math.PI * f / SR;
  for (const [what, C, amp] of [['stereo', 2, 0.3], ['5.1', 6, 0.12]]) {
    const ch = Array.from({ length: C }, (_, k) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(steep * i + k * 0.9)));
    const r = rng(8), R = new Float32Array(n); let last = -1, worst = 0;
    const o = play(null, ch, {
      sec: 7, song: C === 2, right: R,
      each: (c, T) => {
        const k = Math.floor(T * 25); if (k === last) return; last = k; // 25 drag events a second
        if (k % 40 === 0) { c.setPlan(null); c.setChannel(['stereo', 'left', 'mono'][(k / 40) % 3]); return; }
        const room = k % 60 < 40 ? movie({ facing: k * 9 }) : party8d({ facing: k * 9, orbitS: 4 });
        c.setPlan(planFor('a', at([r() * 360], [30], [180]), room, what));
        if (k === 90) c.setTarget({ ctxTime: T, pos: 1, slope: 1 }); // and a jump on top
      },
    });
    let peak = 0; for (const x of [o, R]) for (let i = 1; i < o.length; i++) { worst = Math.max(worst, Math.abs(x[i] - x[i - 1])); peak = Math.max(peak, Math.abs(x[i])); }
    // Second difference relative to a pure tone of the same peak: a click would stand out by far.
    let bend = 0; for (const x of [o, R]) for (let i = 2; i < o.length; i++) bend = Math.max(bend, Math.abs(x[i] - 2 * x[i - 1] + x[i - 2]));
    t.diagnostic(`${what}: steepest step ${(worst / (peak * steep)).toFixed(3)} x sine at the same peak (${peak.toFixed(2)}), sharpest bend ${bend.toExponential(1)}`);
    assert.ok(worst < peak * steep * 1.1); assert.ok(bend < 0.004);
  }
});

test('limiter: nothing beyond full scale, untouched below', (t) => {
  const n = SR * 2, plan = planFor('a', THREE, movie(), '5.1'), loud = Array.from({ length: 6 }, () => sine(n, 220, 0.99));
  const o = play(plan, loud), top = o.reduce((m, v) => Math.max(m, Math.abs(v)), 0), a = o.subarray(SR, SR + 24000);
  let s = 0, c = 0; a.forEach((v, i) => { s += v * Math.sin(2 * Math.PI * 220 * i / SR); c += v * Math.cos(2 * Math.PI * 220 * i / SR); });
  const h = Math.hypot(s, c) * 2 / a.length, dist = db(power(a) / (h * h / 2) - 1);
  const sum = plan.gains.reduce((x, g) => x + g, 0) * 0.99;
  t.diagnostic(`sum would be ${sum.toFixed(2)}, peak ${top.toFixed(3)}, distortion ${dist.toFixed(0)} dB`);
  assert.ok(sum > 1.3 && top <= 1); assert.ok(dist < -35);
  const quiet = play(plan, Array.from({ length: 6 }, () => sine(n, 220, 0.3))); near(Math.max(...quiet), 0.3 * sum / 0.99, 1e-3);
});

test('CPU: 8 channels, and the worst case for stereo', (t) => {
  const n = SR * 6, run = (plan, ch) => { const t0 = performance.now(); play(plan, ch, { sec: 5 }); return (performance.now() - t0) / 50; };
  const eight = Array.from({ length: 8 }, (_, i) => noise(n, i, 0.05)), all = { feeds: { 8: Array(8).fill(0.3) } };
  run(all, eight.slice()); const a = run(all, eight), b = run(planFor('c', at([-30], [30], [150], [-150]), movie()), eight.slice(0, 2)), c = run(null, eight.slice(0, 2));
  t.diagnostic(`share of real time: 8 channels ${a.toFixed(1)} %, derived rear ${b.toFixed(1)} %, plain stereo ${c.toFixed(1)} %`); assert.ok(a < 15 && b < 15);
});

test('engine: 6-channel stream and plans reach the worklet', () => {
  const e = new AudioEngine({ ready: false }), sent = []; e._node = { port: { postMessage: (m) => sent.push(m) } };
  e.startLive({ epoch: 3, sampleRate: 48000, channels: 6, layout: '5.1' }); assert.equal(sent.find((m) => m.type === 'stream').channels.length, 6);
  const frame = (ch, size) => { const b = new ArrayBuffer(24 + size), v = new DataView(b); v.setUint8(0, 1); v.setUint8(1, ch); v.setUint16(2, 10, true); v.setUint32(4, 3, true); return b; };
  sent.length = 0; e.pushLive(frame(6, 120)); e.pushLive(frame(6, 119)); e.pushLive(frame(5, 120)); assert.equal(sent.length, 1);
  const p = planFor('a', THREE, movie()); e.setPlan(p); e.setPlan(structuredClone(p)); e.setPlan(null); e.setPlan(null);
  assert.deepEqual(sent.slice(1).map((m) => [m.type, m.value === null]), [['plan', false], ['plan', true]]);
});
