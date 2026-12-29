// Room geometry: who hears what when. Pure ESM. Metres and milliseconds.
//
// Why "the same everywhere" is impossible, however clever the delays:
// for speakers A and B a distance D apart, with delays dA and dB,
//   at A:  arrival(B) - arrival(A) = (dB - dA) + D/c
//   at B:  arrival(B) - arrival(A) = (dB - dA) - D/c
// The two always differ by 2D/c, so at one of the two places the gap is at least D/c.
// lowerBound() is that number for the furthest pair. 'room' mode reaches it exactly.
export const SPEED = 343;
export const FUSED_MS = 20; // below this, music from two speakers is heard as one sound
export const TIGHT_MS = 5;

const num = (v) => (Number.isFinite(v) ? v : 0);
const ms = (metres) => (metres / SPEED) * 1000;

export function dist(a, b) {
  return Math.hypot(num(a.x) - num(b.x), num(a.y) - num(b.y));
}

function shifted(devices, values) {
  const min = values.length ? Math.min(...values) : 0;
  const out = {};
  devices.forEach((d, i) => { out[d.id] = values[i] - min; });
  return out;
}

function listenPoint(room) {
  const l = room?.listen;
  if (l && Number.isFinite(l.x) && Number.isFinite(l.y)) return l;
  return { x: num(room?.w) / 2, y: num(room?.h) / 2 };
}

/** Delays from geometry only (no trim), min 0. */
export function geometricDelays(devices, room) {
  let d;
  if (room?.mode === 'spot') {
    const p = listenPoint(room);
    d = devices.map((dev) => -ms(dist(dev, p)));
  } else if (room?.mode === 'room') d = roomDelays(devices, room);
  else d = devices.map(() => 0);
  return shifted(devices, d);
}

/** Total delay to apply on each device: geometry + hardware trim, min 0. */
export function computeDelays(devices, room) {
  const g = geometricDelays(devices, room);
  return shifted(devices, devices.map((d) => g[d.id] + num(d.trim)));
}

/**
 * How long (ms) all sound together is behind its plan, because the others wait for a Bluetooth speaker or a TV.
 * The picture of a movie has to wait just as long. A device's own speaker is taken to be on time.
 */
export function commonLate(devices) {
  if (!devices.some((d) => d.ext)) return 0;
  const low = Math.min(...devices.map((d) => num(d.trim))), own = devices.filter((d) => !d.ext);
  const v = (own.length ? own : devices).map((d) => num(d.trim) - low + (d.ext ? num(d.late) : 0)).sort((a, b) => a - b);
  return Math.max(0, v[v.length >> 1]);
}

/** Gap in ms between the first and the last direct wavefront at a point. */
export function arrivalSpread(devices, delays, point) {
  let lo = Infinity, hi = -Infinity;
  for (const d of devices) {
    const t = ms(dist(d, point)) + num(delays[d.id]);
    if (t < lo) lo = t;
    if (t > hi) hi = t;
  }
  return devices.length ? hi - lo : 0;
}

export function lowerBound(devices) {
  let max = 0;
  for (let i = 0; i < devices.length; i++) {
    for (let j = i + 1; j < devices.length; j++) max = Math.max(max, dist(devices[i], devices[j]));
  }
  return ms(max);
}

// Travel times on a cell-centred grid: one row of nx*ny values per device.
function travelGrid(devices, room, nx, ny) {
  const w = num(room?.w), h = num(room?.h), n = devices.length, m = nx * ny;
  const t = new Float64Array(n * m);
  for (let i = 0; i < n; i++) {
    const x = num(devices[i].x), y = num(devices[i].y);
    for (let r = 0, k = i * m; r < ny; r++) {
      const dy = ((r + 0.5) / ny) * h - y;
      for (let c = 0; c < nx; c++, k++) {
        const dx = ((c + 0.5) / nx) * w - x;
        t[k] = ms(Math.sqrt(dx * dx + dy * dy));
      }
    }
  }
  return t;
}

/*
 * Minimax over the room. The worst gap of pair i,j over the room is D_ij/c + |d_i - d_j|
 * (reached at one of the two laptops), so all delays with |d_i - d_j| <= (Dmax - D_ij)/c
 * reach the lower bound, and equal delays always do. That leaves some freedom with three or
 * more laptops, which is spent on the smallest AVERAGE gap. (Convex; coordinate descent.)
 */
function roomDelays(devices, room) {
  const n = devices.length, d = new Float64Array(n);
  if (n < 3) return Array.from(d);
  const nx = 14, ny = 10, m = nx * ny;
  const t = travelGrid(devices, room, nx, ny);
  const bound = lowerBound(devices);
  const slack = devices.map((a) => devices.map((b) => bound - ms(dist(a, b))));
  const lo = new Float64Array(m), hi = new Float64Array(m);

  for (let sweep = 0; sweep < 6; sweep++) {
    let moved = 0;
    for (let i = 0; i < n; i++) {
      let from = -Infinity, to = Infinity;
      lo.fill(Infinity); hi.fill(-Infinity);
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        from = Math.max(from, d[j] - slack[i][j]);
        to = Math.min(to, d[j] + slack[i][j]);
        for (let k = 0, q = j * m; k < m; k++, q++) {
          const v = t[q] + d[j];
          if (v < lo[k]) lo[k] = v;
          if (v > hi[k]) hi[k] = v;
        }
      }
      if (!(to - from > 1e-9)) continue;
      const cost = (di) => {
        let s = 0;
        for (let k = 0, q = i * m; k < m; k++, q++) {
          const v = t[q] + di;
          s += v > hi[k] ? v - lo[k] : v < lo[k] ? hi[k] - v : hi[k] - lo[k];
        }
        return s;
      };
      let a = from, b = to;
      for (let it = 0; it < 14; it++) {
        const p = a + (b - a) * 0.382, q = b - (b - a) * 0.382;
        if (cost(p) <= cost(q)) b = q; else a = p;
      }
      const best = (a + b) / 2;
      if (cost(best) < cost(d[i]) - 1e-9) {
        moved = Math.max(moved, Math.abs(best - d[i]));
        d[i] = best;
      }
    }
    if (moved < 0.02) break;
  }
  return Array.from(d);
}

/** Spread over the floor. Shares are 0..1 of the floor area. */
export function spreadStats(devices, delays, room) {
  if (devices.length < 2) return { best: 0, mean: 0, worst: 0, fusedShare: 1, tightShare: 1 };
  const nx = 32, ny = 24, m = nx * ny, n = devices.length;
  const t = travelGrid(devices, room, nx, ny);
  const d = devices.map((v) => num(delays[v.id]));
  let best = Infinity, worst = 0, sum = 0, fused = 0, tight = 0;
  for (let k = 0; k < m; k++) {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) {
      const v = t[i * m + k] + d[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const s = hi - lo;
    sum += s;
    if (s < best) best = s;
    if (s > worst) worst = s;
    if (s <= FUSED_MS) fused++;
    if (s <= TIGHT_MS) tight++;
  }
  // The extremes sit exactly at the laptops and at the listening spot, between grid points.
  for (const p of devices) worst = Math.max(worst, arrivalSpread(devices, delays, p));
  best = Math.min(best, arrivalSpread(devices, delays, listenPoint(room)));
  return { best, mean: sum / m, worst, fusedShare: fused / m, tightShare: tight / m };
}

/** Distance as far as loudness is concerned. */
export const reach = (d, p) => Math.min(8, Math.max(0.3, dist(d, p)));

/**
 * Gain (0..1] per device from the measured loudness (device.level, dB) and, when everything is made for one spot, the
 * distance to it. `handled` = gains by which the surround plan already evens out distance; then only `level` counts.
 */
export function levelGains(devices, room, handled = false) {
  const on = room?.matchLevels !== false && devices.some((d) => num(d.level) < 0), out = {};
  const spot = on && !handled && room?.mode === 'spot';
  const g = devices.map((d) => (on ? 10 ** (num(d.level) / 20) : 1) * (spot ? Math.min(2, Math.max(0.5, reach(d, listenPoint(room)) / 2)) : 1));
  const max = Math.max(...g, 1e-9);
  devices.forEach((d, i) => { out[d.id] = on ? g[i] / max : 1; });
  return out;
}
