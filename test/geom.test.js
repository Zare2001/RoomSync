import test from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../public/js/geom.js';

let seed = 7;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const room = (mode) => ({ w: 3 + rnd() * 7, h: 3 + rnd() * 5, mode });
const place = (r, n) => Array.from({ length: n }, (_, i) => ({ id: 'd' + i, x: rnd() * r.w, y: rnd() * r.h, trim: 0 }));

test('no delays can beat the bound: gaps at A and at B differ by 2D/c', () => {
  for (let k = 0; k < 2000; k++) {
    const r = room('off'), dev = place(r, 2 + (k % 7));
    const delays = Object.fromEntries(dev.map((d) => [d.id, rnd() * 60]));
    const [a, b] = dev;
    const gap = (p) => (G.dist(b, p) - G.dist(a, p)) / G.SPEED * 1000 + delays[b.id] - delays[a.id];
    assert.ok(Math.abs(gap(a) - gap(b) - 2 * G.dist(a, b) / G.SPEED * 1000) < 1e-9);
    assert.ok(Math.max(...dev.map((p) => G.arrivalSpread(dev, delays, p))) >= G.lowerBound(dev) - 1e-9);
    if (k < 300) assert.ok(G.spreadStats(dev, delays, r).worst >= G.lowerBound(dev) - 1e-9);
  }
});

test('room mode reaches the bound and is never worse than off', () => {
  let better = 0;
  for (let k = 0; k < 200; k++) {
    const r = room('room'), dev = place(r, 2 + (k % 7));
    const on = G.spreadStats(dev, G.geometricDelays(dev, r), r);
    const off = G.spreadStats(dev, G.geometricDelays(dev, { ...r, mode: 'off' }), r);
    assert.ok(on.worst <= off.worst + 1e-6);
    assert.ok(on.worst <= G.lowerBound(dev) + 1e-6);
    assert.ok(on.mean <= off.mean * 1.01 + 1e-6);
    if (on.mean < off.mean - 0.1) better++;
  }
  assert.ok(better > 50);
});

test('spot mode: everything arrives together, trims are added, min is 0', () => {
  const r = { w: 6, h: 5, mode: 'spot', listen: { x: 2, y: 3 } }, dev = place(r, 3);
  dev[1].trim = 12;
  const g = G.geometricDelays(dev, r), t = G.computeDelays(dev, r);
  assert.ok(G.arrivalSpread(dev, g, r.listen) < 1e-9);
  assert.equal(Math.min(...Object.values(g)), 0);
  assert.equal(Math.min(...Object.values(t)), 0);
  assert.ok(Math.abs((t.d1 - t.d0) - (g.d1 - g.d0) - 12) < 1e-9);
  assert.deepEqual(G.computeDelays(dev, { ...r, mode: 'off' }), { d0: 0, d1: 12, d2: 0 });
});

test('edge cases', () => {
  assert.deepEqual(G.computeDelays([], { mode: 'room' }), {});
  assert.deepEqual(G.computeDelays([{ id: 'a', x: 1, y: 1, trim: 5 }], { w: 4, h: 4, mode: 'room' }), { a: 0 });
  assert.equal(G.spreadStats([{ id: 'a' }], {}, { w: 4, h: 4 }).fusedShare, 1);
  const same = [0, 1, 2].map((i) => ({ id: 'd' + i, x: 1, y: 1 }));
  assert.equal(G.lowerBound(same), 0);
  assert.deepEqual(G.geometricDelays(same, { w: 4, h: 4, mode: 'room' }), { d0: 0, d1: 0, d2: 0 });
});

test('fast enough for every drag event', (t) => {
  const r = { w: 6, h: 5, mode: 'room' }, times = [];
  for (let k = 0; k < 200; k++) {
    const dev = place(r, 3), s = performance.now();
    G.computeDelays(dev, r);
    G.spreadStats(dev, G.geometricDelays(dev, r), r);
    times.push(performance.now() - s);
  }
  times.sort((a, b) => a - b);
  t.diagnostic(`3 devices, delays twice + stats: median ${times[100].toFixed(2)} ms`);
  assert.ok(times[100] < 4);
});
