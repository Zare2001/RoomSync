// A device that is silent must not be "heard": not in the fading echoes of the one before it, not in people talking.
// Belongs in test/. Elsewhere: MATH=/path/to/calib-math.js node --test detect.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
const { makeChirp, detectRounds } = await import(process.env.MATH ? 'file://' + process.env.MATH : new URL('../public/js/calib-math.js', import.meta.url).href);

const RATE = 48000, SLOT = 0.7, ROUNDS = 3, RADIUS = 0.35 * RATE, CHIRP = makeChirp(RATE);
let seed = 7;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const between = (a, b) => a + (b - a) * rnd();
const gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());

/** The chirp with the echoes of a room behind it. rt = s until they are 60 dB down, drr = direct over all echoes, dB. */
function inRoom(rt, drr) {
  const n = Math.round(0.8 * RATE), h = Float32Array.from({ length: n }, (_, i) => (i < 200 ? 0 : gauss() * Math.exp((-6.9 * i) / (rt * RATE))));
  const g = Math.sqrt(10 ** (-drr / 10) / h.reduce((s, v) => s + v * v, 0)), out = new Float32Array(n + CHIRP.length);
  for (let i = 0; i < n; i++) h[i] *= g;
  h[0] = 1;
  for (let k = 0; k < CHIRP.length; k++) { const c = CHIRP[k]; for (let i = 0; i < n; i++) out[k + i] += c * h[i]; }
  return out;
}

/** Slot 0: a loud device. Slot 1: nothing at all. Slot 2: one that is 30 dB softer. Returns what is found in each. */
function listen({ talk }) {
  const rec = new Float32Array(Math.round((1 + 3 * ROUNDS * SLOT + 1) * RATE)), at = (slot, r) => Math.round((1 + (r * 3 + slot) * SLOT) * RATE);
  for (let i = 0; i < rec.length; i++) rec[i] = 0.0002 * gauss();
  if (talk) { // hisses, as in s and sh
    for (let t = 0; t < rec.length;) {
      const n = Math.round(between(0.05, 0.2) * RATE), a = 0.01 * between(0.3, 1);
      for (let i = 0; i < n && t + i < rec.length; i++) rec[t + i] += a * gauss() * Math.sin((Math.PI * i) / n);
      t += n + Math.round(between(0.05, 0.6) * RATE);
    }
  }
  const late = [0, 2].map(() => Math.round(between(-0.03, 0.03) * RATE)), rt = between(0.4, 0.8);
  [[0, 0.05], [2, 0.05 / 31.6]].forEach(([slot, g], k) => {
    const wave = inRoom(rt, between(0, 8));
    for (let r = 0; r < ROUNDS; r++) { const s = at(slot, r) + late[k]; for (let i = 0; i < wave.length && s + i < rec.length; i++) rec[s + i] += g * wave[i]; }
  });
  const found = [0, 1, 2].map((slot) => detectRounds(rec, RATE, Array.from({ length: ROUNDS }, (_, r) => at(slot, r)), RADIUS));
  const right = (slot, k) => found[slot].filter((d, r) => d.at !== null && Math.abs(d.at - at(slot, r) - late[k]) < 0.001 * RATE).length;
  return { ghosts: found[1].filter((d) => d.at !== null).length, loud: right(0, 0), soft: right(2, 1) };
}

for (const talk of [false, true]) {
  test(`a silent device is not heard ${talk ? 'while people talk' : 'in the echoes of the one before it'}`, (t) => {
    const all = Array.from({ length: 8 }, () => listen({ talk })), sum = (k) => all.reduce((s, r) => s + r[k], 0);
    t.diagnostic(`of 24 chirps each: silent device "heard" ${sum('ghosts')}, loud one right ${sum('loud')}, soft one right ${sum('soft')}`);
    assert.equal(sum('ghosts'), 0);
    assert.equal(sum('loud'), 24);
    if (!talk) assert.equal(sum('soft'), 24); // the rule must not cost a soft device
  });
}
