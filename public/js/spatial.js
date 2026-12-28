// Who plays what: turns the places of the laptops, the listening spot and the viewing direction into one RenderPlan per
// laptop. Pure ESM without imports, because the audio worklet uses orbitGains() as well. Angles in degrees, + = right.
//
// RenderPlan (plain JSON):
//  {v, az, role, layout, trimGain,
//   gains                          per input channel of `layout`; final, i.e. trimGain and headroom are included
//   feeds: {2:[..], 6:[..], 8:[..]} the same for every channel count, so that a plan also fits the next song or stream
//   surround: null | {gains:[left, right], delayMs, decorrelate}   ambience derived from a stereo source (upmix.js)
//   orbit: null | {orbitS, spread, angles, counts, me, gain, floor, shade}}   if set, it replaces feeds and surround

export const LAYOUTS = {
  stereo: ['FL', 'FR'],
  5.1: ['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'],
  7.1: ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR'],
};
const LABELS = {
  'front-left': 'Front left', front: 'Front', 'front-right': 'Front right', left: 'Left', right: 'Right',
  'back-left': 'Back left', back: 'Back', 'back-right': 'Back right',
};
const FRONT = 80;          // up to here a laptop belongs to the front
const SAME = 3;            // laptops closer together than this act as one speaker and share its power
const HERE = 0.15;         // m; a laptop this close to the listener has no direction and counts as straight ahead
const H = Math.SQRT1_2;
const LFE = 0.5, FILL = 0.7;
const SURROUND_REF = 0.7;  // room.surround at which the surrounds are as loud as they were mixed
const SURROUND_MS = 15;    // derived ambience comes later than the front, so that the front keeps the direction
const SPREAD = 30, FLOOR = 0.01, CORR = 0.5;

const num = (v, d = 0) => (Number.isFinite(v) ? v : d);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const wrap = (a) => { const r = (((a + 180) % 360) + 360) % 360 - 180; return r === 0 ? 0 : r; };

function spot(room) {
  const l = room?.listen;
  return l && Number.isFinite(l.x) && Number.isFinite(l.y) ? l : { x: num(room?.w) / 2, y: num(room?.h) / 2 };
}
const distance = (d, room) => { const p = spot(room); return Math.hypot(num(d.x) - p.x, num(d.y) - p.y); };

/** Direction of a laptop as seen from the listening spot, -180..180, 0 = straight ahead, + = right. */
export function azimuth(device, room) {
  if (distance(device, room) < HERE) return 0;
  const p = spot(room);
  return wrap(Math.atan2(num(device.x) - p.x, p.y - num(device.y)) * 180 / Math.PI - num(room?.facing));
}

export function roleOf(az) {
  const a = Math.abs(az), side = az < 0 ? 'left' : 'right';
  return a <= 12 ? 'front' : a <= FRONT ? `front-${side}` : a <= 115 ? side : a < 165 ? `back-${side}` : 'back';
}

const present = (devices) => (devices || []).filter((d) => d && d.online !== false);

export function roles(devices, room) {
  const out = {};
  for (const d of present(devices)) {
    const az = azimuth(d, room), role = roleOf(az);
    out[d.id] = { az, dist: distance(d, room), role, label: LABELS[role] };
  }
  return out;
}

// [{id, u}] -> [{u, ids}] sorted by u, neighbours within SAME degrees joined.
function cluster(list) {
  const out = [];
  for (const s of list.slice().sort((a, b) => a.u - b.u)) {
    const c = out[out.length - 1];
    if (c && s.u - c.from <= SAME) { c.ids.push(s.id); c.sum += s.u; c.u = c.sum / c.ids.length; } else out.push({ from: s.u, u: s.u, sum: s.u, ids: [s.id] });
  }
  return out;
}

// Constant-power panning to angle u along a row of speakers; beyond the outermost one it stays in that one.
function pan(row, u) {
  const g = row.map(() => 0), n = row.length;
  if (u <= row[0].u) g[0] = 1;
  else if (u >= row[n - 1].u) g[n - 1] = 1;
  else {
    let i = 0;
    while (row[i + 1].u < u) i++;
    const p = (u - row[i].u) / (row[i + 1].u - row[i].u) * Math.PI / 2;
    g[i] = Math.cos(p); g[i + 1] = Math.sin(p);
  }
  return g;
}

const add = (rows, row, g, name, k) => row.forEach((c, i) => {
  if (g[i] * k !== 0) for (const id of c.ids) rows[id][name] = (rows[id][name] || 0) + g[i] * k / Math.sqrt(c.ids.length);
});

// A left/right pair of channels on a row: outermost laptops play them pure, a single one plays both at -3 dB.
function pair(rows, row, l, r, k, inner = null) {
  const n = row.length, e = (i) => row.map((_, j) => (j === i ? 1 : 0));
  if (n === 1) { add(rows, row, [1], l, k * H); add(rows, row, [1], r, k * H); return; }
  if (inner === null) { add(rows, row, e(0), l, k); add(rows, row, e(n - 1), r, k); return; }
  // Back channels between the side ones: at +-inner degrees, but each stays on its own half.
  const left = row.filter((c) => c.u < 0), right = row.filter((c) => c.u > 0);
  add(rows, row, left.length ? pan(row, clamp(-inner, left[0].u, left[left.length - 1].u)) : e(0), l, k);
  add(rows, row, right.length ? pan(row, clamp(inner, right[0].u, right[right.length - 1].u)) : e(n - 1), r, k);
}

// Laptops between the outermost ones that would otherwise have little or nothing to do.
function fill(rows, row, l, r, k) {
  const n = row.length;
  for (let i = 1; i < n - 1; i++) {
    let q = 0;
    for (const [name, v] of Object.entries(rows[row[i].ids[0]])) if (name !== 'LFE') q += v * v * row[i].ids.length;
    const room = FILL * k * Math.sqrt(Math.max(0, 1 - q)), p = (row[i].u - row[0].u) / (row[n - 1].u - row[0].u) * Math.PI / 2;
    add(rows, row, row.map((_, j) => (j === i ? 1 : 0)), l, Math.cos(p) * room);
    add(rows, row, row.map((_, j) => (j === i ? 1 : 0)), r, Math.sin(p) * room);
  }
}

function speakers(names, ids, front, back, s) {
  const rows = Object.fromEntries(ids.map((id) => [id, {}]));
  const has = (n) => names.includes(n), F = front.length ? front : back, split = front.length > 0 && back.length > 0;
  pair(rows, F, 'FL', 'FR', 1);
  if (has('FC')) add(rows, F, pan(F, 0), 'FC', 1);
  if (has('LFE')) add(rows, F, F.map(() => 1), 'LFE', LFE);
  fill(rows, F, 'FL', 'FR', 1);
  // The largest sum a laptop may have to play. L and R are often the same sound, so they add up fully; the rest by power.
  const load = () => Math.max(1, ...ids.map((id) => {
    const r = rows[id], v = (n) => r[n] || 0;
    let q = (v('FL') + v('FR')) ** 2;
    for (const n of ['FC', 'LFE', 'SL', 'SR', 'BL', 'BR']) q += v(n) ** 2;
    return Math.sqrt(q);
  }));
  let max = 1;
  if (!split) {
    if (has('SL')) pair(rows, F, 'SL', 'SR', H);
    if (has('BL')) pair(rows, F, 'BL', 'BR', H);
    max = load();
  } else {
    max = load();
    if (has('BL')) pair(rows, back, 'BL', 'BR', s, 35);
    pair(rows, back, 'SL', 'SR', s); // for stereo these are the derived ones
    fill(rows, back, 'SL', 'SR', s);
  }
  for (const id of ids) for (const n of Object.keys(rows[id])) rows[id][n] /= max;
  return rows;
}

// Laptops further away play louder, i.e. (as nothing can go beyond full scale) the nearer ones softer.
function trims(list, room) {
  const d = list.map((v) => Math.max(0.3, distance(v, room)));
  const mean = Math.exp(d.reduce((a, v) => a + Math.log(v), 0) / d.length);
  const g = d.map((v) => clamp(v / mean, 0.5, 2)), max = Math.max(...g);
  return Object.fromEntries(list.map((v, i) => [v.id, g[i] / max]));
}

function orbitPlans(list, room, az, trim) {
  const row = cluster(list.map((d) => ({ id: d.id, u: az[d.id] })));
  if (row.length > 1 && row[0].from + 360 - row[row.length - 1].u <= SAME) row[0].ids.push(...row.pop().ids); // around the back
  const angles = row.map((c) => c.u), counts = row.map((c) => c.ids.length), n = row.length;
  const base = { orbitS: clamp(num(room.orbitS, 12), 4, 40), spread: SPREAD, angles, counts, floor: FLOOR, shade: n === 1 ? 0.45 : n === 2 ? 0.35 : 0.2 };
  const out = new Float64Array(4);
  let max = 0;
  for (let me = 0; me < n; me++) for (let t = 0; t < 90; t++) { orbitGains({ ...base, me }, t / 90 * base.orbitS, out); max = Math.max(max, out[0] + out[1]); }
  const plans = {};
  row.forEach((c, me) => c.ids.forEach((id) => { plans[id] = { ...base, me, gain: trim[id] / max }; }));
  return plans;
}

const oL = new Float64Array(64), oR = new Float64Array(64);
function around(angles, floor, psi, g) {
  const n = angles.length;
  for (let i = 0; i < n; i++) g[i] = n === 1 ? 1 : 0;
  if (n > 1) {
    for (let i = 0; i < n; i++) {
      const b = i + 1 === n ? 0 : i + 1;
      let span = angles[b] - angles[i], x = (psi - angles[i]) % 360;
      if (span <= 0) span += 360;
      if (x < 0) x += 360;
      if (x > span) continue;
      const p = x / span * Math.PI / 2;
      g[i] = Math.cos(p); g[b] = Math.sin(p);
      break;
    }
    for (let i = 0; i < n; i++) g[i] = Math.sqrt(floor + (1 - n * floor) * g[i] * g[i]); // nobody ever falls quite silent
  }
}

/**
 * 8D: where the turning stereo image is at stream second `sec`. out = [gain for L, gain for R, treble of L, treble of R]
 * for laptop group o.me (without o.gain). Same answer on every laptop, since it depends on nothing else. No allocation.
 */
export function orbitGains(o, sec, out) {
  const turn = sec / o.orbitS, th = (turn - Math.floor(turn)) * 360, n = o.angles.length;
  around(o.angles, o.floor, th - o.spread, oL); around(o.angles, o.floor, th + o.spread, oR);
  let both = 0;
  for (let i = 0; i < n; i++) both += oL[i] * oR[i];
  // Equal parts of L and R add up when one laptop plays both. Halfway between the two extremes (nothing or everything in
  // common) the loudness stays within +-1 dB for any music.
  const k = 1 / Math.sqrt((1 + CORR * both) * o.counts[o.me]);
  out[0] = oL[o.me] * k; out[1] = oR[o.me] * k;
  out[2] = 1 - o.shade * 0.5 * (1 - Math.cos((th - o.spread) * Math.PI / 180));
  out[3] = 1 - o.shade * 0.5 * (1 - Math.cos((th + o.spread) * Math.PI / 180));
}

/** {[id]: RenderPlan | null}. null = play as without surround (party without effect). */
export function matrix(devices, room, layout = 'stereo') {
  const list = present(devices), out = {};
  const movie = room?.scene === 'movie', orbit = !movie && room?.effect === '8d';
  if (!movie && !orbit) { for (const d of list) out[d.id] = null; return out; }
  if (!list.length) return out;
  const ids = list.map((d) => d.id), names = LAYOUTS[layout] ? layout : 'stereo';
  const az = {}, trim = trims(list, room);
  for (const d of list) az[d.id] = azimuth(d, room);
  const front = cluster(ids.filter((id) => Math.abs(az[id]) <= FRONT).map((id) => ({ id, u: az[id] })));
  const back = cluster(ids.filter((id) => Math.abs(az[id]) > FRONT).map((id) => ({ id, u: (az[id] > 0 ? 180 : -180) - az[id] })));
  const s = clamp(num(room.surround, SURROUND_REF), 0, 1) / SURROUND_REF;
  const feeds = {};
  for (const [name, chans] of Object.entries(LAYOUTS)) feeds[name] = speakers(chans, ids, front, back, s);
  const turning = orbit ? orbitPlans(list, room, az, trim) : null;
  for (const id of ids) {
    const of = (name) => LAYOUTS[name].map((c) => (feeds[name][id][c] || 0) * trim[id]);
    const st = feeds.stereo[id], sg = [(st.SL || 0) * trim[id], (st.SR || 0) * trim[id]];
    const f = { 2: of('stereo'), 6: of('5.1'), 8: of('7.1') };
    out[id] = {
      v: 1, az: az[id], role: roleOf(az[id]), layout: names, trimGain: trim[id],
      gains: f[LAYOUTS[names].length], feeds: f,
      surround: sg[0] || sg[1] ? { gains: sg, delayMs: SURROUND_MS, decorrelate: back.length > 1 } : null,
      orbit: turning ? turning[id] : null,
    };
  }
  return out;
}

/** The RenderPlan of one laptop: hand it to engine.setPlan(). `devices` = all of them; offline ones are left out. */
export function planFor(id, devices, room, layout = 'stereo') {
  return matrix(devices, room, layout)[id] || null;
}
