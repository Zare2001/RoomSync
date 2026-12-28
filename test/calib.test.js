import test from 'node:test';
import assert from 'node:assert/strict';
import { makeChirp, chirpAt, detectChirp, detectRounds, matchedFilter, solveCalibration, CHIRP_SEC } from '../public/js/calib-math.js';
import { dist, SPEED } from '../public/js/geom.js';

let seed = 42;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const between = (a, b) => a + (b - a) * rnd();
const gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());
const pct = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];
const slotMs = 700, rounds = 3;

// ---------- simulated shoebox room (image sources, order <= 4) ----------

const TABLE = 768000; // chirp table rate; linear interpolation in it is good to about -60 dB
/** The chirp as a small, coloured speaker plays it: two resonances, applied along the sweep. */
function speaker() {
  const res = [0, 1].map(() => ({ f: between(1800, 7000), q: between(1, 3), g: between(-0.4, 0.8) }));
  const out = new Float32Array(Math.ceil(CHIRP_SEC * TABLE) + 2);
  for (let i = 0; i < out.length; i++) {
    const t = i / TABLE, f = 9000 - 75000 * t;
    let re = 1, im = 0; // each resonance: 1 + g * bandpass
    for (const { f: f0, q, g } of res) {
      const x = q * (f / f0 - f0 / f), d = 1 + x * x, r = 1 + g / d, m = -g * x / d;
      [re, im] = [re * r - im * m, re * m + im * r];
    }
    const phase = 2 * Math.PI * (9000 * t - 37500 * t * t) + Math.atan2(im, re);
    out[i] = t < CHIRP_SEC ? Math.hypot(re, im) * Math.sin(phase) * 0.5 * (1 - Math.cos(2 * Math.PI * t / CHIRP_SEC)) : 0;
  }
  return out;
}

function images(s, m, room, walls) {
  const H = 2.6, z = 0.75, out = [];
  const axis = (p, size, a, b) => [
    { x: p, n: 0, g: 1 }, { x: -p, n: 1, g: a }, { x: 2 * size - p, n: 1, g: b },
    { x: 2 * size + p, n: 2, g: a * b }, { x: p - 2 * size, n: 2, g: a * b }];
  for (const X of axis(s.x, room.w, walls.left, walls.right)) {
    for (const Y of axis(s.y, room.h, walls.top, walls.bottom)) {
      for (const Z of axis(z, H, walls.floor, walls.ceiling)) {
        const n = X.n + Y.n + Z.n;
        if (n && n <= 4) out.push({ d: Math.hypot(X.x - m.x, Y.x - m.y, Z.x - z), g: X.g * Y.g * Z.g });
      }
    }
  }
  return out;
}

const SCENES = {
  mild: () => Object.fromEntries(['left', 'right', 'top', 'bottom', 'floor', 'ceiling'].map((k) => [k, between(0.3, 0.6)])),
  hard: () => Object.fromEntries(['left', 'right', 'top', 'bottom', 'floor', 'ceiling'].map((k) => [k, between(0.8, 0.95)])),
  'near wall': () => ({ ...SCENES.mild(), left: 0.95 }),
};

function simulate(n, { scene = 'mild', noise = 0.002, shade = [0.3, 1], exactMap = false } = {}) {
  const room = { w: between(4, 9), h: between(3.5, 7) }, walls = SCENES[scene](), devs = [];
  while (devs.length < n) {
    const d = { id: 'd' + devs.length, name: 'Mac ' + devs.length, x: between(0.4, room.w - 0.4), y: between(0.4, room.h - 0.4) };
    if (scene === 'near wall' && !devs.length) d.x = between(0.05, 0.2);
    if (devs.every((o) => dist(o, d) > 0.8)) devs.push(d);
  }
  const emit = devs.map(() => between(-40, 40) / 1000), sound = devs.map(speaker);
  const order = devs.map((d) => d.id), recordings = [];
  let louderEchoes = 0;
  devs.forEach((mic, l) => {
    const rate = l % 2 ? 48000 : 44100, real = rate * (1 + between(-50, 50) * 1e-6);
    const begins = between(-0.9, -0.5); // when this recording starts, unknown to the solver
    const windowError = between(-60, 60) / 1000;
    const rec = new Float32Array(Math.ceil((n * rounds * slotMs / 1000 + 1.3) * rate));
    for (let i = 0; i < rec.length; i++) rec[i] = noise * gauss();
    devs.forEach((src, s) => {
      const paths = images(src, mic, room, walls).map((p) => ({ t: p.d / SPEED, g: 0.15 * p.g / Math.max(p.d, 0.15) }));
      const D = l === s ? 0.15 : dist(src, mic);
      // The direct sound is often weakened: the speaker faces away, or a screen is in between.
      const direct = { t: D / SPEED, g: (0.15 / D) * (l === s ? 1 : between(...shade)) };
      if (paths.some((p) => p.g > direct.g)) louderEchoes++;
      for (let r = 0; r < rounds; r++) {
        const jitter = gauss() * 1e-5;
        for (const { t, g } of [direct, ...paths]) {
          if (g < 1e-4) continue;
          const start = (r * n + s) * slotMs / 1000 + emit[s] + jitter + t - begins, table = sound[s];
          const to = Math.min(rec.length, Math.ceil((start + CHIRP_SEC) * real));
          const step = TABLE / real;
          let i = Math.max(0, Math.ceil(start * real)), x = (i / real - start) * TABLE;
          for (; i < to; i++, x += step) {
            const k = x | 0;
            rec[i] += g * (table[k] + (x - k) * (table[k + 1] - table[k]));
          }
        }
      }
    });
    recordings.push({ rec, rate, begins, windowError });
  });
  const latest = Math.max(...emit), e = exactMap ? 0 : 0.7;
  const devices = devs.map((d) => ({ ...d, x: d.x + between(-e, e), y: d.y + between(-e, e) }));
  return { room, devs, devices, order, slotMs, recordings, louderEchoes, trims: emit.map((v) => (latest - v) * 1000) };
}

/** Runs one detection method over all recordings, in the shape the solver wants. */
function listen(sim, detect) {
  const n = sim.order.length, results = {};
  sim.recordings.forEach(({ rec, rate, begins, windowError }, l) => {
    results[sim.order[l]] = sim.order.flatMap((id, s) => {
      const expected = Array.from({ length: rounds }, (_, r) => ((r * n + s) * slotMs / 1000 - begins + windowError) * rate);
      return detect(rec, rate, expected, 0.3 * rate)
        .map((d, round) => ({ ...d, deviceId: id, round, at: d.at === null ? null : d.at / rate }));
    });
  });
  return { ...sim, results };
}

// What we compare against: plain peak picking on the matched-filter envelope.
const picker = (pick) => (rec, rate, expected, radius) => expected.map((x) => {
  const first = Math.max(0, Math.floor(x - radius)), { env } = matchedFilter(rec, rate, first, 2 * radius + 1);
  let i = env.reduce((b, v, k) => (v > env[b] ? k : b), 0);
  if (pick === 'first') {
    const limit = 0.2 * env[i];
    for (let k = Math.max(1, Math.round(i - 0.04 * rate)); k < i; k++) {
      if (env[k] >= limit && env[k] >= env[k - 1] && env[k] >= env[k + 1]) { i = k; break; }
    }
  }
  const [a, b, c] = [env[i - 1], env[i], env[i + 1]].map(Math.log);
  return { at: first + i + (a - c) / (2 * (a - 2 * b + c)), snr: 40 };
});
const METHODS = { 'strongest peak': picker('strongest'), 'first peak': picker('first'), 'multipath fit': detectRounds };

/** Noise-free timings, for the solver alone. */
function ideal(n, hears = () => true) {
  const room = { w: 8, h: 6 };
  const devs = Array.from({ length: n }, (_, i) => ({ id: 'd' + i, name: 'Mac ' + i, x: between(0, 8), y: between(0, 6) }));
  const emit = devs.map(() => between(-40, 40)), order = devs.map((d) => d.id), results = {};
  devs.forEach((mic, l) => {
    const clock = between(0, 5000);
    results[mic.id] = [];
    for (let k = 0; k < n * rounds; k++) {
      const s = k % n;
      if (!hears(l, s)) continue;
      const d = l === s ? 0.15 : dist(mic, devs[s]);
      results[mic.id].push({ deviceId: order[s], round: Math.floor(k / n), at: (clock + k * slotMs + emit[s] + d / SPEED * 1000) / 1000, snr: 30 });
    }
  });
  const latest = Math.max(...emit);
  return { room, devs, devices: devs.map((d) => ({ ...d })), order, results, slotMs, trims: emit.map((e) => latest - e) };
}
const close = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);
const checkTrims = (s, r, tol) => s.order.forEach((id, i) => close(r.trims[id], s.trims[i], tol, 'trim ' + id));

// ---------- tests ----------

test('chirp is clean and in range', () => {
  for (const rate of [44100, 48000]) {
    const c = makeChirp(rate);
    assert.equal(c.length, Math.round(0.1 * rate));
    assert.ok(Math.abs(c[0]) < 1e-3 && Math.abs(c[c.length - 1]) < 1e-3);
    assert.ok(c.every((v) => Math.abs(v) <= 1));
  }
});

test('clean chirp: exact start; noise and silence are rejected', () => {
  for (let k = 0; k < 20; k++) {
    const rate = k % 2 ? 48000 : 44100, at = 15000 + between(-9000, 9000);
    const rec = Float32Array.from({ length: 40000 }, (_, i) => 0.3 * chirpAt((i - at) / rate));
    const d = detectChirp(rec, rate, 15000, 14000);
    close(d.at, at, 0.02, 'start');
    assert.ok(d.drr > 20 && d.echoes.every((e) => e.db < -20));
  }
  for (let k = 0; k < 40; k++) {
    assert.equal(detectChirp(Float32Array.from({ length: 40000 }, gauss), 48000, 15000, 14400).at, null);
  }
  assert.equal(detectChirp(new Float32Array(40000), 48000, 15000, 14400).at, null);
  assert.equal(detectChirp(new Float32Array(100), 48000, 15000, 14400).at, null);
});

test('one echo 0.1-1 ms behind the direct sound, up to twice as loud', (t) => {
  const err = { 'strongest peak': [], 'first peak': [], 'multipath fit': [] }, bands = {};
  for (let k = 0; k < 240; k++) {
    const rate = 48000, gap = 0.1 + 0.9 * ((k % 24) / 23), g = between(0.5, 2) * (k % 2 ? 1 : -1);
    const starts = [15000, 48600, 82200].map((v) => v + between(-40, 40));
    const rec = new Float32Array(118000);
    for (let i = 0; i < rec.length; i++) rec[i] = 0.002 * gauss();
    for (const at of starts) {
      for (let i = Math.floor(at); i < at + 5000; i++) rec[i] += 0.1 * (chirpAt((i - at) / rate) + g * chirpAt((i - at) / rate - gap / 1000));
    }
    for (const [m, f] of Object.entries(METHODS)) {
      const e = pct(f(rec, rate, [15000, 48600, 82200], 14400).map((d, i) => Math.abs(d.at - starts[i]) / 48), 0.5);
      err[m].push(e);
      ((bands[m] ??= {})[gap < 0.2 ? '0.1-0.2' : gap < 0.4 ? '0.2-0.4' : '0.4-1'] ??= []).push(e);
    }
  }
  for (const m in err) {
    t.diagnostic(`${m.padEnd(15)} mean ${(err[m].reduce((a, b) => a + b) / 240).toFixed(3)} ms; share wrong by > 0.1 ms: `
      + Object.keys(bands[m]).map((b) => `gap ${b} ms ${(100 * bands[m][b].filter((v) => v > 0.1).length / bands[m][b].length).toFixed(0)}%`).join(', '));
  }
  const mean = (m) => err[m].reduce((a, b) => a + b) / 240;
  assert.ok(mean('multipath fit') < 0.5 * Math.min(mean('first peak'), mean('strongest peak')));
});

test('echoes and direct-to-reverberant ratio are reported', () => {
  const rate = 48000, rec = Float32Array.from({ length: 40000 }, (_, i) => {
    const x = (i - 15000.3) / rate;
    return 0.2 * (chirpAt(x) + 0.5 * chirpAt(x - 0.003) - 0.25 * chirpAt(x - 0.0201)) + 0.0005 * gauss();
  });
  const d = detectChirp(rec, rate, 15000, 14000), [a, b] = d.echoes.filter((e) => e.db > -20);
  close(a.ms, 3, 0.02, 'ms'); close(a.db, -6, 0.5, 'db');
  close(b.ms, 20.1, 0.02, 'ms'); close(b.db, -12, 0.7, 'db');
  close(d.drr, 10 * Math.log10(1 / (0.25 + 0.0625)), 0.6, 'drr');
});

const ROOMS = Number(process.env.ROOMS) || 10; // ROOMS=40 for the full comparison (about 2 minutes)
for (const scene of Object.keys(SCENES)) {
  test(`shoebox rooms end to end: ${scene}`, (t) => {
    const score = {};
    let louder = 0;
    for (const m in METHODS) score[m] = { trim: [], dist: [], refused: 0, bad: 0 };
    for (let k = 0; k < ROOMS; k++) {
      const sim = simulate(3, { scene });
      louder += sim.louderEchoes;
      for (const [m, f] of Object.entries(METHODS)) {
        const r = solveCalibration(listen(sim, f)), s = score[m];
        if (!r.ok) { s.refused++; continue; }
        let worst = 0;
        sim.order.forEach((a, i) => sim.order.forEach((b, j) => {
          if (j <= i) return; // relative timing of two laptops is what is heard
          worst = Math.max(worst, Math.abs((r.trims[a] - r.trims[b]) - (sim.trims[i] - sim.trims[j])));
          const d = r.distances[a + '|' + b];
          if (d) s.dist.push(100 * Math.abs(d - dist(sim.devs[i], sim.devs[j])));
        }));
        s.trim.push(worst);
        if (worst > 0.2) s.bad++;
      }
    }
    t.diagnostic(`${ROOMS} rooms; ${louder} of ${ROOMS * 9} paths have an echo louder than the direct sound`);
    for (const [m, s] of Object.entries(score)) {
      t.diagnostic(`${m.padEnd(15)} worst-pair trim error ms: median ${pct(s.trim, 0.5).toFixed(3)}, p90 ${pct(s.trim, 0.9).toFixed(3)}, max ${Math.max(...s.trim).toFixed(3)}`
        + ` | distance cm: median ${pct(s.dist, 0.5).toFixed(1)}, p90 ${pct(s.dist, 0.9).toFixed(1)} | off by > 0.2 ms ${s.bad}/${ROOMS}, refused ${s.refused}/${ROOMS}`);
    }
    const ours = score['multipath fit'];
    for (const m of ['strongest peak', 'first peak']) {
      assert.ok(ours.bad + ours.refused <= score[m].bad + score[m].refused, 'fewer failures than ' + m);
      assert.ok(pct(ours.trim, 0.5) <= pct(score[m].trim, 0.5), 'smaller median error than ' + m);
    }
    assert.ok(pct(ours.trim, 0.5) < 0.1);
    assert.ok(pct(ours.dist, 0.5) < 5);
  });
}

test('noisy room', (t) => {
  const err = [];
  let refused = 0;
  for (let k = 0; k < 12; k++) {
    const s = listen(simulate(3, { noise: 0.05 }), detectRounds), r = solveCalibration(s);
    if (!r.ok) { refused++; continue; }
    err.push(Math.max(...s.order.map((id, i) => Math.abs(r.trims[id] - s.trims[i]))));
  }
  t.diagnostic(`noise 0.05 rms: refused ${refused}/12, trim error median ${pct(err, 0.5).toFixed(3)}, max ${Math.max(...err).toFixed(3)} ms`);
  assert.ok(refused <= 6 && pct(err, 0.5) < 0.2);
});

test('2 to 8 laptops, exact timings', () => {
  for (let n = 2; n <= 8; n++) {
    const s = ideal(n), r = solveCalibration(s);
    assert.ok(r.ok, r.message);
    checkTrims(s, r, 1e-6);
    assert.equal(Math.min(...Object.values(r.trims)), 0);
    s.devs.forEach((d, i) => close(dist(r.positions[d.id], d), 0, 0.02, 'position ' + i));
    assert.ok(r.quality > 0.95);
    assert.deepEqual(r.acoustics, { pairs: [], strongest: null, notes: [] });
  }
});

test('two laptops keep midpoint and direction', () => {
  const s = ideal(2);
  s.devs.forEach((d, i) => Object.assign(s.devices[i], { x: 8 + i, y: 8 }));
  s.room = { w: 20, h: 20 };
  const r = solveCalibration(s), [a, b] = s.order.map((id) => r.positions[id]);
  close(dist(a, b), dist(...s.devs), 1e-6, 'distance');
  close((a.x + b.x) / 2, 8.5, 1e-6, 'mid'); close(a.y, 8, 1e-6, 'y'); assert.ok(b.x > a.x);
});

test('a pair that cannot hear each other is bridged by the others', () => {
  const s = ideal(4, (l, k) => !(l === 0 && k === 3)), r = solveCalibration(s);
  assert.ok(r.ok, r.message);
  checkTrims(s, r, 1e-6);
  assert.equal(r.distances['d0|d3'], undefined);
});

test('a pair with a weak direct path counts less', () => {
  const run = (drr) => {
    const s = ideal(3);
    for (const q of s.results.d0) if (q.deviceId === 'd1') { q.at += 0.0006; q.drr = drr; }
    const r = solveCalibration(s);
    assert.ok(r.ok, r.message);
    return Math.max(...s.order.map((id, i) => Math.abs(r.trims[id] - s.trims[i])));
  };
  assert.ok(run(-12) < 0.6 * run(12));
});

test('failures are explained and name the laptop', () => {
  const named = (r, re) => { assert.equal(r.ok, false); assert.match(r.message, re); assert.deepEqual(r.trims, {}); assert.ok(r.acoustics); };
  named(solveCalibration(ideal(3, (l, k) => l === k || k !== 1)), /hear Mac 1 .*Turn it up/);
  named(solveCalibration(ideal(2, (l, k) => !(l === 0 && k === 1))), /hear Mac 1 /);
  named(solveCalibration(ideal(3, (l, k) => !(l === 2 && k === 2))), /Mac 2 could not hear its own/);
  const gone = ideal(3); delete gone.results.d2;
  named(solveCalibration(gone), /Mac 2 did not hear any/);
  named(solveCalibration({ ...ideal(2), results: undefined }), /did not hear/);
  for (const shift of [0.3, -0.3]) {
    const s = ideal(2);
    for (const q of s.results.d0) if (q.deviceId === 'd1') q.at += shift;
    named(solveCalibration(s), /makes no sense/);
  }
});

test('one bad round and missing slots do no harm', () => {
  const s = ideal(3);
  for (const l of s.order) s.results[l].forEach((q, i) => { if (i === 1) q.at += 0.012; });
  s.results.d2.splice(4, 2);
  const r = solveCalibration(s);
  assert.ok(r.ok, r.message);
  checkTrims(s, r, 1e-3);
});

test('positions stay inside the room; an impossible shape keeps the old map but still trims', () => {
  const s = ideal(3);
  s.room = { w: 2, h: 2 };
  for (const p of Object.values(solveCalibration(s).positions)) assert.ok(p.x >= 0 && p.x <= 2 && p.y >= 0 && p.y <= 2);
  const t = ideal(3);
  for (const [l, k] of [[0, 1], [1, 0]]) for (const q of t.results['d' + l]) if (q.deviceId === 'd' + k) q.at += 0.05;
  const r = solveCalibration(t);
  assert.ok(r.ok, r.message);
  checkTrims(t, r, 1e-6);
  t.devices.forEach((d) => close(dist(d, r.positions[d.id]), 0, 1e-9, 'kept'));
});

test('acoustics: a wall is named only when the drawn room matches', () => {
  const build = (drawn) => {
    const s = ideal(3);
    const at = [{ x: 1, y: 1 }, { x: 4, y: 2 }, { x: 2.5, y: 4.5 }];
    s.order.forEach((l, i) => {
      s.results[l] = [];
      s.order.forEach((k, j) => {
        const d = i === j ? 0.15 : dist(at[i], at[j]), extra = Math.hypot(at[i].x + at[j].x, at[i].y - at[j].y) - d;
        for (let r = 0; r < rounds; r++) {
          s.results[l].push({ deviceId: k, round: r, at: 1 + (r * 3 + j) * 0.7 + d / SPEED, snr: 30, drr: 3, echoes: [{ ms: extra / SPEED * 1000, db: -5 }, { ms: 13.37, db: -9 }] });
        }
      });
      Object.assign(s.devices[i], at[i], drawn);
    });
    const r = solveCalibration(s);
    assert.ok(r.ok, r.message);
    return r.acoustics;
  };
  const a = build({});
  assert.equal(a.pairs.length, 6);
  assert.ok(a.strongest.db === -5 && a.strongest.from !== a.strongest.to);
  assert.deepEqual(a.notes.filter((n) => /wall on the map/.test(n)).length, 1);
  assert.match(a.notes.join(' '), /left wall on the map/);
  assert.doesNotMatch(build({ x: 6, y: 3 }).notes.join(' '), /wall on the map/);
});

test('acoustics: blocked path and laptop against a wall are mentioned', () => {
  const s = ideal(3);
  for (const l of s.order) for (const q of s.results[l]) {
    q.drr = l === 'd1' && q.deviceId === 'd2' ? -12 : 4;
    q.echoes = l === 'd0' || q.deviceId === 'd0' ? [{ ms: 0.4, db: -2 }] : [];
  }
  const { notes } = solveCalibration(s).acoustics;
  assert.ok(notes.some((n) => /^Mac 0 seems to stand close to a wall/.test(n)));
  assert.ok(notes.some((n) => /^Mac 1 hears Mac 2 more through reflections/.test(n)));
  assert.ok(!notes.some((n) => /(remove|cancel)s? (the )?(echo|reflection)/i.test(n)));
});
