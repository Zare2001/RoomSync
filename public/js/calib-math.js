// Acoustic self-calibration maths. Pure ESM: used by the browser (detection) and the server (solver).
//
// Walls and desks reflect the test sound, so a recording is treated as a sparse multipath channel:
// a few delayed, scaled copies of one known chirp. Two design choices are inspired by work of
// Ids van der Werf (TU Delft):
//  - a linear chirp with matched filtering, rather than a fractional Fourier method, to estimate the
//    delays: van der Werf, Hendriks, Heusdens, "Channel Parameter Estimation Using a Wideband LFM
//    Preamble: Comparison of the Fractional Fourier Transform and Matched Filtering", EUSIPCO 2023;
//  - delays refined continuously, off the sample grid, to avoid basis mismatch: van der Werf,
//    "Towards Gridless Sound Field Reconstruction", MSc thesis, 2022 (with Bang & Olufsen).
// This is NOT his atomic-norm method: it is greedy path selection followed by joint nonlinear
// least squares over all delays and amplitudes.
//
// Only the direct sounds are lined up. No delay can remove the reflections themselves.
import { SPEED, dist } from './geom.js';

import { reach } from './geom.js';
export { computeDelays, geometricDelays, levelGains } from './geom.js';
export const CHIRP_SEC = 0.1;
export const MIN_SNR_DB = 16;       // pure noise peaks at about 11-12 dB on this scale
export const SELF_DISTANCE = 0.15;  // m, a laptop's speaker to its own mic
const F_HIGH = 9000, F_LOW = 1500, F_MID = (F_HIGH + F_LOW) / 2;
const LOOKBACK = 0.04;     // s, the direct sound can be this far ahead of the strongest echo
const DIRECT_RATIO = 0.1;  // and this much weaker (-20 dB)
const TAIL = 0.06;         // s after the direct sound that is searched for echoes
const MAX_PATHS = 8;       // fitted jointly around the direct sound
const MIN_GAP = 0.00007;   // s, paths closer than this are not told apart
const MAX_DISTANCE = 30, MIN_DISTANCE = -0.3;
const AGREE_MS = 1;
const LOOSE_MS = 5;           // a Bluetooth speaker is not equally late every time

/**
 * The chirp as a function of time, so that every sample rate gets the same sound.
 * It sweeps DOWN: harmonics made by small speakers then correlate after the real arrival,
 * not before it, where they could pass for an early direct sound.
 */
export function chirpAt(t) {
  if (t <= 0 || t >= CHIRP_SEC) return 0;
  const phase = 2 * Math.PI * (F_HIGH * t + ((F_LOW - F_HIGH) * t * t) / (2 * CHIRP_SEC));
  return Math.sin(phase) * 0.5 * (1 - Math.cos((2 * Math.PI * t) / CHIRP_SEC));
}

export function makeChirp(sampleRate) {
  const out = new Float32Array(Math.round(CHIRP_SEC * sampleRate));
  for (let i = 0; i < out.length; i++) out[i] = chirpAt(i / sampleRate);
  return out;
}

const num = (v) => (Number.isFinite(v) ? v : 0);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const middle = (a) => { // median of a plain or typed array; does not modify it
  const s = Float64Array.from(a).sort(), h = s.length >> 1;
  return s.length ? (s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2) : NaN;
};

// ---------- matched filter ----------

const twiddles = new Map();
function twiddle(n) {
  let t = twiddles.get(n);
  if (!t) {
    t = { cos: new Float64Array(n / 2), sin: new Float64Array(n / 2) };
    for (let i = 0; i < n / 2; i++) {
      t.cos[i] = Math.cos((2 * Math.PI * i) / n);
      t.sin[i] = -Math.sin((2 * Math.PI * i) / n);
    }
    twiddles.set(n, t);
  }
  return t;
}

/** In-place radix-2 FFT (forward, unscaled). */
function fft(re, im) {
  const n = re.length, { cos, sin } = twiddle(n);
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const a = i + j, b = a + half;
        const xr = re[b] * cos[k] - im[b] * sin[k];
        const xi = re[b] * sin[k] + im[b] * cos[k];
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

const spectra = new Map();
function chirpSpectrum(sampleRate, n) {
  const key = sampleRate + '/' + n;
  let s = spectra.get(key);
  if (!s) {
    s = { re: new Float64Array(n), im: new Float64Array(n), energy: 0 };
    s.re.set(makeChirp(sampleRate));
    fft(s.re, s.im);
    for (let i = 1; i < n / 2; i++) s.energy += s.re[i] ** 2 + s.im[i] ** 2;
    if (spectra.size > 6) spectra.clear();
    spectra.set(key, s);
  }
  return s;
}

/**
 * Matched filter output for chirp starts first .. first+lags-1: complex, shifted down to baseband
 * and scaled so that a clean full-scale chirp gives 1. env is its magnitude.
 */
export function matchedFilter(recording, sampleRate, first, lags) {
  let n = 1;
  while (n < lags + Math.round(CHIRP_SEC * sampleRate)) n <<= 1;
  const re = new Float64Array(n), im = new Float64Array(n);
  re.set(recording.subarray(first, Math.min(recording.length, first + n - 1, first + lags + Math.round(CHIRP_SEC * sampleRate))));
  fft(re, im);
  const h = chirpSpectrum(sampleRate, n);
  // X * conj(H), positive frequencies only. The inverse runs as a forward FFT of the conjugate.
  re[0] = im[0] = 0;
  for (let i = 1; i < n; i++) {
    if (i >= n / 2) { re[i] = 0; im[i] = 0; continue; }
    const r = re[i] * h.re[i] + im[i] * h.im[i];
    im[i] = re[i] * h.im[i] - im[i] * h.re[i];
    re[i] = r;
  }
  fft(re, im);
  const out = { re: new Float64Array(lags), im: new Float64Array(lags), env: new Float64Array(lags) };
  const w = (2 * Math.PI * F_MID) / sampleRate;
  for (let i = 0; i < lags; i++) {
    const r = re[i] / h.energy, q = -im[i] / h.energy, c = Math.cos(w * i), s = Math.sin(w * i);
    out.re[i] = r * c + q * s;
    out.im[i] = q * c - r * s;
    out.env[i] = Math.sqrt(r * r + q * q);
  }
  return out;
}

// The matched filter's answer to one clean path, against lag. Same baseband convention.
const kernels = new Map();
function kernel(sampleRate) {
  let k = kernels.get(sampleRate);
  if (!k) {
    const c = Math.round(0.02 * sampleRate), rec = new Float32Array(3 * c + Math.round(CHIRP_SEC * sampleRate));
    rec.set(makeChirp(sampleRate), c);
    k = matchedFilter(rec, sampleRate, 0, 2 * c + 1);
    const w = (2 * Math.PI * F_MID * c) / sampleRate, cs = Math.cos(w), sn = Math.sin(w);
    k.energy = 0;
    for (let i = 0; i <= 2 * c; i++) { // zero phase at lag 0
      const r = k.re[i], q = k.im[i];
      k.re[i] = r * cs - q * sn; k.im[i] = r * sn + q * cs;
      k.energy += r * r + q * q;
    }
    k.centre = c;
    kernels.set(sampleRate, k);
  }
  return k;
}

// 6-point Lagrange interpolation; the baseband signal is ~6x oversampled, so it is near exact.
const IV = [0, 0];
function interp(z, x) {
  const i = Math.floor(x), f = x - i;
  if (i < 2 || i + 3 >= z.re.length) { IV[0] = IV[1] = 0; return; }
  const a = f + 2, b = f + 1, c = f - 1, d = f - 2, e = f - 3;
  const w0 = -(b * f * c * d * e) / 120, w1 = (a * f * c * d * e) / 24, w2 = -(a * b * c * d * e) / 12;
  const w3 = (a * b * f * d * e) / 12, w4 = -(a * b * f * c * e) / 24, w5 = (a * b * f * c * d) / 120;
  IV[0] = w0 * z.re[i - 2] + w1 * z.re[i - 1] + w2 * z.re[i] + w3 * z.re[i + 1] + w4 * z.re[i + 2] + w5 * z.re[i + 3];
  IV[1] = w0 * z.im[i - 2] + w1 * z.im[i - 1] + w2 * z.im[i] + w3 * z.im[i + 1] + w4 * z.im[i + 2] + w5 * z.im[i + 3];
}

/** Sub-sample offset of a peak: parabola through the log magnitude. */
function peakOffset(a, b, c) {
  const la = Math.log(a + 1e-300), lb = Math.log(b + 1e-300), lc = Math.log(c + 1e-300);
  const bend = la - 2 * lb + lc;
  return bend < 0 ? clamp((la - lc) / (2 * bend), -0.5, 0.5) : 0;
}

// ---------- sparse multipath fit ----------

/** Inverse of a complex matrix stored as [re, im] row arrays; null if singular. */
function invert(n, gr, gi) {
  const r = gr.map((row, i) => { const v = new Float64Array(2 * n); v.set(row); v[n + i] = 1; return v; });
  const q = gi.map((row) => { const v = new Float64Array(2 * n); v.set(row); return v; });
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let k = c + 1; k < n; k++) if (Math.hypot(r[k][c], q[k][c]) > Math.hypot(r[p][c], q[p][c])) p = k;
    [r[c], r[p]] = [r[p], r[c]]; [q[c], q[p]] = [q[p], q[c]];
    const pr = r[c][c], pi = q[c][c], m = pr * pr + pi * pi;
    if (!(m > 1e-16)) return null;
    for (let k = 0; k < 2 * n; k++) {
      const x = r[c][k], y = q[c][k];
      r[c][k] = (x * pr + y * pi) / m; q[c][k] = (y * pr - x * pi) / m;
    }
    for (let i = 0; i < n; i++) {
      if (i === c) continue;
      const fr = r[i][c], fi = q[i][c];
      if (!fr && !fi) continue;
      for (let k = 0; k < 2 * n; k++) {
        r[i][k] -= fr * r[c][k] - fi * q[c][k];
        q[i][k] -= fr * q[c][k] + fi * r[c][k];
      }
    }
  }
  return [r.map((v) => v.subarray(n)), q.map((v) => v.subarray(n))];
}

/** Best complex amplitudes for given delays (samples). gain = energy explained. */
function amplitudes(z, K, tau) {
  const n = tau.length, gr = [], gi = [], br = [], bi = [];
  for (let k = 0; k < n; k++) {
    gr.push(new Float64Array(n)); gi.push(new Float64Array(n));
    for (let l = 0; l < n; l++) {
      interp(K, K.centre + tau[k] - tau[l]);
      gr[k][l] = IV[0]; gi[k][l] = IV[1];
    }
    interp(z, tau[k]);
    br.push(IV[0]); bi.push(IV[1]);
  }
  const inv = invert(n, gr, gi);
  if (!inv) return null;
  const ar = new Float64Array(n), ai = new Float64Array(n);
  let gain = 0;
  for (let k = 0; k < n; k++) {
    for (let l = 0; l < n; l++) {
      ar[k] += inv[0][k][l] * br[l] - inv[1][k][l] * bi[l];
      ai[k] += inv[0][k][l] * bi[l] + inv[1][k][l] * br[l];
    }
    gain += br[k] * ar[k] + bi[k] * ai[k];
  }
  return { tau, ar, ai, inv, gain };
}

/** Joint off-grid refinement of all delays: Gauss-Newton with the amplitudes projected out. */
function refine(z, K, fit) {
  const n = fit.tau.length, h = 0.5;
  let damp = 0.01;
  for (let it = 0; it < 12; it++) {
    const { tau, ar, ai, inv } = fit;
    const dr = [], di = [], s2r = [], s2i = [], grad = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      dr.push(new Float64Array(n)); di.push(new Float64Array(n));
      s2r.push(new Float64Array(n)); s2i.push(new Float64Array(n));
      interp(z, tau[k] + h); let gr = IV[0], gi = IV[1];
      interp(z, tau[k] - h); gr -= IV[0]; gi -= IV[1];
      for (let l = 0; l < n; l++) {
        const u = K.centre + tau[k] - tau[l];
        interp(K, u + h); const pr = IV[0], pi = IV[1];
        interp(K, u - h); const mr = IV[0], mi = IV[1];
        interp(K, u);
        dr[k][l] = pr - mr; di[k][l] = pi - mi;
        s2r[k][l] = -(pr - 2 * IV[0] + mr) / (h * h); s2i[k][l] = -(pi - 2 * IV[1] + mi) / (h * h);
        gr -= ar[l] * dr[k][l] - ai[l] * di[k][l];
        gi -= ar[l] * di[k][l] + ai[l] * dr[k][l];
      }
      grad[k] = ar[k] * gr + ai[k] * gi;
    }
    const H = [];
    for (let k = 0; k < n; k++) {
      H.push(new Float64Array(n + 1));
      // t = row k of D * inverse(G)
      const tr = new Float64Array(n), ti = new Float64Array(n);
      for (let m = 0; m < n; m++) for (let l = 0; l < n; l++) {
        tr[l] += dr[k][m] * inv[0][m][l] - di[k][m] * inv[1][m][l];
        ti[l] += dr[k][m] * inv[1][m][l] + di[k][m] * inv[0][m][l];
      }
      for (let l = 0; l < n; l++) {
        let pr = s2r[k][l], pi = s2i[k][l];
        for (let m = 0; m < n; m++) {
          pr -= tr[m] * dr[l][m] + ti[m] * di[l][m];
          pi -= ti[m] * dr[l][m] - tr[m] * di[l][m];
        }
        const cr = ar[k] * ar[l] + ai[k] * ai[l], ci = ar[k] * ai[l] - ai[k] * ar[l];
        H[k][l] = cr * pr - ci * pi;
      }
    }
    let better = null, size = 0;
    for (let t = 0; t < 5 && !better; t++) {
      const m = H.map((row, k) => { const v = Float64Array.from(row); v[k] += damp * Math.abs(row[k]) + 1e-12; v[n] = grad[k]; return v; });
      const step = solveLinear(m);
      size = 0;
      const next = tau.map((v, k) => { const s = clamp(num(step[k]), -3, 3); size = Math.max(size, Math.abs(s)); return v + s; });
      const cand = amplitudes(z, K, next);
      if (cand && cand.gain > fit.gain) { better = cand; damp *= 0.3; } else damp = damp * 8 + 1e-3;
    }
    if (!better) break;
    fit = better;
    if (size < 0.003) break;
  }
  return fit;
}

/** Gauss-Jordan on rows [A | b]. */
function solveLinear(m) {
  const n = m.length;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    [m[c], m[p]] = [m[p], m[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      if (f) for (let k = c; k <= n; k++) m[r][k] -= f * m[c][k];
    }
  }
  return m.map((row, i) => row[n] / row[i]);
}

/** z minus the fitted paths, for lags from..to. */
function remainder(z, K, fit, from, to) {
  const out = { re: z.re.slice(from, to + 1), im: z.im.slice(from, to + 1) };
  for (let k = 0; k < fit.tau.length; k++) subtract(out, K, fit.tau[k] - from, fit.ar[k], fit.ai[k]);
  return out;
}
function subtract(out, K, tau, ar, ai) {
  const a = Math.max(0, Math.ceil(tau - K.centre + 3)), b = Math.min(out.re.length - 1, Math.floor(tau + K.centre - 4));
  for (let i = a; i <= b; i++) {
    interp(K, K.centre + i - tau);
    out.re[i] -= ar * IV[0] - ai * IV[1];
    out.im[i] -= ar * IV[1] + ai * IV[0];
  }
}

/** Splits z into paths and picks the direct one. noise = rms of the noise in z. */
function analyse(z, rate, noise) {
  const K = kernel(rate), size = z.re.length;
  const env = new Float64Array(size);
  let top = 0;
  for (let i = 0; i < size; i++) {
    env[i] = Math.hypot(z.re[i], z.im[i]);
    if (env[i] > env[top]) top = i;
  }
  const peak = env[top];

  // Rough start: the first clear peak. The direct sound may hide on its flank or just before it.
  let rough = top;
  for (let i = Math.max(1, Math.round(top - LOOKBACK * rate)); i < top; i++) {
    if (env[i] >= Math.max(DIRECT_RATIO * peak, 6 * noise) && env[i] >= env[i - 1] && env[i] >= env[i + 1]) { rough = i; break; }
  }
  const from = Math.max(3, Math.round(rough - 0.001 * rate)), to = Math.min(size - 5, Math.round(rough + 0.003 * rate));

  // Greedy selection; after every new path all delays and amplitudes are refined together.
  let fit = null;
  while (!fit || fit.tau.length < MAX_PATHS) {
    const rest = fit ? remainder(z, K, fit, from, to) : { re: z.re.slice(from, to + 1), im: z.im.slice(from, to + 1) };
    let best = 0, at = -1;
    for (let i = 0; i < rest.re.length; i++) {
      const m = Math.hypot(rest.re[i], rest.im[i]);
      if (m > best) { best = m; at = i; }
    }
    if (at < 0 || (fit && best < Math.max(4.5 * noise, 0.04 * peak))) break;
    const next = amplitudes(z, K, [...(fit ? fit.tau : []), from + at + (fit && fit.tau.includes(from + at) ? 0.5 : 0)]);
    if (!next) break;
    const refined = refine(z, K, next);
    const sorted = [...refined.tau].sort((a, b) => a - b);
    if (sorted.some((t, i) => i && t - sorted[i - 1] < MIN_GAP * rate)) break; // not separable
    if (sorted[0] < from - 0.001 * rate || sorted[sorted.length - 1] > to + 0.001 * rate) break;
    fit = refined;
  }
  if (!fit) return null;

  const paths = fit.tau.map((t, k) => ({
    t, a: Math.hypot(fit.ar[k], fit.ai[k]), ar: fit.ar[k], ai: fit.ai[k],
    sd: noise * Math.sqrt(Math.max(0, fit.inv[0][k][k])),
  })).sort((p, q) => p.t - q.t);
  const direct = paths.find((p) => p.a >= Math.max(DIRECT_RATIO * peak, 5 * p.sd))
    || paths.reduce((p, q) => (q.a > p.a ? q : p));

  // Everything after the direct sound: its energy, and the clearest later echoes.
  const start = Math.max(0, Math.floor(direct.t)), stop = Math.min(size - 1, Math.round(direct.t + TAIL * rate));
  const later = remainder(z, K, { tau: [direct.t], ar: [direct.ar], ai: [direct.ai] }, start, stop);
  let energy = 0;
  for (let i = 0; i < later.re.length; i++) energy += later.re[i] ** 2 + later.im[i] ** 2;
  energy = Math.max(0, energy - later.re.length * noise * noise) / K.energy;
  const drr = clamp(10 * Math.log10((direct.a * direct.a) / (energy + 1e-12)), -40, 40);

  const echoes = paths.filter((p) => p.t > direct.t && p.a > 5 * p.sd).map((p) => ({ t: p.t, a: p.a }));
  const rest = remainder(z, K, fit, start, stop);
  const skip = Math.max(1, to - start);
  for (let k = 0; k < 20; k++) {
    let best = 0, at = -1;
    for (let i = skip; i < rest.re.length - 1; i++) {
      const m = Math.hypot(rest.re[i], rest.im[i]);
      if (m > best) { best = m; at = i; }
    }
    if (at < 0 || best < Math.max(4.5 * noise, 0.05 * direct.a)) break;
    const t = at + peakOffset(Math.hypot(rest.re[at - 1], rest.im[at - 1]), best, Math.hypot(rest.re[at + 1], rest.im[at + 1]));
    interp(rest, t);
    if (!IV[0] && !IV[1]) break;
    const ar = IV[0], ai = IV[1];
    echoes.push({ t: start + t, a: Math.hypot(ar, ai) });
    subtract(rest, K, t, ar, ai);
  }
  echoes.sort((p, q) => q.a - p.a);
  return {
    t: direct.t, a: direct.a, drr,
    echoes: echoes.slice(0, 6).sort((p, q) => p.t - q.t)
      .map((p) => ({ ms: ((p.t - direct.t) / rate) * 1000, db: 20 * Math.log10(p.a / direct.a) })),
  };
}

const NOTHING = (snr = 0) => ({ at: null, snr, drr: null, echoes: [] });

// -15 dB. Noise, speech and the diffuse echoes of the previous chirp stay below it, however loud. A clear flutter echo
// between two bare walls does not: that one is a real copy of the chirp, and only its odd moment gives it away.
const MIN_SHARE = 10 ** -1.5;

/**
 * Per lag: how much of all sound (1.5-9 kHz) in those 100 ms is our chirp, 0..1. Loudness alone cannot tell a soft laptop
 * from somebody talking or from the last chirp still fading; this can.
 */
function shares(recording, rate, first, env) {
  const lags = env.length, C = Math.round(CHIRP_SEC * rate), D = rate > 30000 ? 4 : 2; // the band fits in 1/D of the rate
  let n = 1;
  while (n < lags + C) n <<= 1;
  const re = new Float64Array(n), im = new Float64Array(n), m = n / D, r = new Float64Array(m), q = new Float64Array(m), hz = rate / n;
  re.set(recording.subarray(first, Math.min(recording.length, first + n - 1, first + lags + C)));
  fft(re, im);
  for (let i = Math.ceil(F_LOW / hz), to = Math.min(n / 2 - 1, Math.floor(F_HIGH / hz)); i <= to; i++) { r[i & (m - 1)] += re[i]; q[i & (m - 1)] -= im[i]; }
  fft(r, q); // the band alone, back in time, one sample in D
  const sum = new Float64Array(m + 1), out = new Float64Array(lags), chirp = (chirpSpectrum(rate, n).energy * n) / D;
  for (let i = 0; i < m; i++) sum[i + 1] = sum[i] + r[i] * r[i] + q[i] * q[i];
  const least = sum[m] * 1e-6 + 1e-30; // lost blocks are all zero
  for (let i = 0; i < lags; i++) {
    const a = Math.round(i / D);
    out[i] = (env[i] * env[i] * chirp) / (sum[Math.min(m, a + Math.round(C / D))] - sum[a] + least);
  }
  return out;
}

/**
 * Finds the direct sound of the same speaker in several rounds. Rounds that look alike are lined up
 * and averaged first, so that they all settle on the same path and noise drops.
 * Returns one {at, snr, drr, echoes} per expected start: at = fractional sample where the chirp
 * starts, or null when there is no convincing chirp; snr = direct sound in dB over the typical
 * matched-filter noise; drr = direct over all later energy, dB; echoes = up to 6 {ms, db}.
 */
export function detectRounds(recording, rate, expectedStarts, radius) {
  const pre = Math.round((LOOKBACK + 0.006) * rate), post = Math.round((TAIL + 0.006) * rate), size = pre + post;
  const found = expectedStarts.map((expected) => {
    const first = Math.max(0, Math.floor(expected - radius));
    const lags = Math.min(recording.length - 1, Math.ceil(expected + radius)) - first + 1;
    if (!(lags >= 8)) return { snr: 0 };
    const z = matchedFilter(recording, rate, first, lags);
    const share = shares(recording, rate, first, z.env);
    let top = 0;
    for (let i = 0; i < lags; i++) if (share[i] > share[top]) top = i;
    const peak = z.env[top];
    if (!(peak > 0)) return { snr: 0 };
    // Noise from before the arrival when there is enough of it: after it there is only reverb.
    const quiet = top - Math.round(LOOKBACK * rate);
    const level = Math.max(middle(quiet > 0.05 * rate ? z.env.subarray(0, quiet) : z.env), peak * 1e-4);
    return { expected, first, z, top, level, snr: 20 * Math.log10(peak / level), clear: share[top] >= MIN_SHARE };
  });
  const usable = found.filter((f) => f.snr >= MIN_SNR_DB && f.clear);
  const cut = (f, start) => {
    const out = { re: new Float64Array(size), im: new Float64Array(size) };
    for (let i = Math.max(0, -start); i < size && start + i < f.z.re.length; i++) {
      out.re[i] = f.z.re[start + i]; out.im[i] = f.z.im[start + i];
    }
    return out;
  };
  const answer = (f, start, shift, res) => (res
    ? { at: f.first + start + shift + res.t, snr: 20 * Math.log10(res.a / f.level), drr: res.drr, echoes: res.echoes, level: 20 * Math.log10(res.a) }
    : NOTHING(f.snr));
  const RMS = 1 / Math.sqrt(Math.LN2); // from the median to the rms of a Rayleigh distribution
  const out = new Map();

  if (usable.length > 1) {
    const ref = usable.reduce((a, b) => (b.snr > a.snr ? b : a));
    const base = ref.top - pre, zr = cut(ref, base), group = [{ f: ref, start: base, shift: 0 }];
    const sum = { re: Float64Array.from(zr.re), im: Float64Array.from(zr.im) };
    let noise2 = ref.level ** 2;
    for (const f of usable) {
      if (f === ref) continue;
      const start = Math.round(base + ref.first - f.first + f.expected - ref.expected);
      const m = align(zr, cut(f, start), pre, rate);
      if (!m) continue; // too different: this round is judged on its own
      const whole = start + Math.floor(m.shift), z = cut(f, whole), frac = m.shift - Math.floor(m.shift);
      for (let i = 0; i < size; i++) {
        interp(z, i + frac);
        sum.re[i] += IV[0] * m.cos + IV[1] * m.sin;
        sum.im[i] += IV[1] * m.cos - IV[0] * m.sin;
      }
      noise2 += f.level ** 2;
      group.push({ f, start: whole, shift: frac });
    }
    if (group.length > 1) {
      for (let i = 0; i < size; i++) { sum.re[i] /= group.length; sum.im[i] /= group.length; }
      const res = analyse(sum, rate, (Math.sqrt(noise2) / group.length) * RMS);
      for (const g of group) out.set(g.f, answer(g.f, g.start, g.shift, res));
    }
  }
  return found.map((f) => {
    if (!usable.includes(f)) return NOTHING(f.snr);
    if (!out.has(f)) out.set(f, answer(f, f.top - pre, 0, analyse(cut(f, f.top - pre), rate, f.level * RMS)));
    return out.get(f);
  });
}

/** Shift (samples) and phase that lay b over a, or null if the two do not look alike. */
function align(a, b, peak, rate) {
  const reach = Math.round(0.005 * rate), step = 3;
  const from = Math.max(reach + 1, peak - Math.round(0.01 * rate)), to = Math.min(a.re.length - reach - 2, peak + Math.round(0.03 * rate));
  const at = (d) => {
    let r = 0, q = 0, e = 0;
    for (let i = from; i < to; i += step) {
      const br = b.re[i + d], bi = b.im[i + d];
      r += a.re[i] * br + a.im[i] * bi;
      q += a.re[i] * bi - a.im[i] * br;
      e += br * br + bi * bi;
    }
    return { m: Math.hypot(r, q), r, q, e };
  };
  let ea = 0, best = { m: 0 }, d = 0;
  for (let i = from; i < to; i += step) ea += a.re[i] ** 2 + a.im[i] ** 2;
  for (let k = -reach; k <= reach; k++) { const c = at(k); if (c.m > best.m) { best = c; d = k; } }
  if (!(best.m > 0.6 * Math.sqrt(ea * best.e)) || Math.abs(d) >= reach) return null;
  const off = peakOffset(at(d - 1).m, best.m, at(d + 1).m);
  // Phase at the fractional shift, interpolated between the neighbours.
  const n = at(d + (off < 0 ? -1 : 1)), w = Math.abs(off);
  const r = best.r * (1 - w) + n.r * w, q = best.q * (1 - w) + n.q * w, m = Math.hypot(r, q);
  return { shift: d + off, cos: r / m, sin: q / m };
}

/** One round on its own; see detectRounds. */
export function detectChirp(recording, sampleRate, expectedStartSample, searchRadiusSamples) {
  return detectRounds(recording, sampleRate, [expectedStartSample], searchRadiusSamples)[0];
}

// ---------- solver ----------

const noAcoustics = () => ({ pairs: [], strongest: null, notes: [] });
const fail = (message, acoustics = noAcoustics()) =>
  ({ ok: false, message, trims: {}, distances: {}, positions: {}, quality: 0, acoustics });

/** Largest group of values that agree; the earliest group on a tie (echoes only come late). */
function agreeing(obs, width = AGREE_MS) {
  const s = [...obs].sort((a, b) => a.v - b.v);
  let best = [];
  for (let i = 0, j = 0; i < s.length; i++) {
    if (j < i) j = i;
    while (j < s.length && s[j].v - s[i].v <= width) j++;
    if (j - i > best.length) best = s.slice(i, j);
  }
  return s.length > 1 && best.length < 2 ? null : best;
}

function components(n, edges) {
  const group = Array.from({ length: n }, (_, i) => i);
  for (let again = true; again;) {
    again = false;
    for (const { a, b } of edges) {
      const g = Math.min(group[a], group[b]);
      if (group[a] !== g || group[b] !== g) { group[a] = group[b] = g; again = true; }
    }
  }
  return group;
}

/** Weighted least squares e with e[b]-e[a] = x on every edge, e[0] = 0. Needs a connected graph. */
function solveOffsets(n, edges) {
  const m = Array.from({ length: n }, () => new Float64Array(n + 1));
  for (const { a, b, x, w } of edges) {
    m[a][a] += w; m[b][b] += w; m[a][b] -= w; m[b][a] -= w;
    m[b][n] += w * x; m[a][n] -= w * x;
  }
  m[0].fill(0); m[0][0] = 1;
  return solveLinear(m);
}

/**
 * A busy device sometimes loses or repeats a block of its recording (10 ms is typical). Everything after it is then
 * shifted, and speakers heard mostly before it no longer compare with those heard mostly after it. Such a step shows
 * between the same speakers in neighbouring rounds; it is found and taken out.
 */
function mendSlips(raw, n, roundMs, slotMs, loose) {
  const all = raw.flat(), steady = all.filter((o) => !loose.includes(o.id)), K = 1 + Math.max(-1, ...all.map((o) => Math.round(o.nominal / slotMs)));
  for (let pass = 0; pass < 3; pass++) {
    const v = new Array(K).fill(null);
    for (const o of steady) v[Math.round(o.nominal / slotMs)] = o.v; // a Bluetooth speaker jumps by itself
    const step = v.map((x, k) => (k >= n && x !== null && v[k - n] !== null ? x - v[k - n] : null));
    const cost = (j, by) => step.reduce((sum, d, k) => sum + (d === null ? 0 : Math.min(3, Math.abs(d - (k - n < j && j <= k ? by : 0)))), 0);
    let best = { c: cost(-1, 0) - 0.8, j: -1, by: 0 };
    for (let j = 1; j < K; j++) {
      const seen = step.filter((d, k) => d !== null && k - n < j && j <= k);
      if (!seen.length) continue;
      const by = middle(seen), c = cost(j, by);
      if (Math.abs(by) > 1 && Math.abs(by) < 200 && c < best.c) best = { c, j, by };
    }
    if (best.j < 0) return;
    for (const o of all) if (Math.round(o.nominal / slotMs) >= best.j) o.v -= best.by;
  }
}

/** One listener's recording: for each speaker {v (ms), snr, dev, drr, echoes} or null, slot times and clock rate removed. */
function listenTo(mine, ids, order, slotMs, loose = []) {
  const raw = ids.map(() => []);
  for (const r of Array.isArray(mine) ? mine : []) {
    const s = ids.indexOf(r?.deviceId);
    if (s < 0 || !Number.isInteger(r.round) || r.round < 0 || !Number.isFinite(r.at)) continue;
    const nominal = (r.round * order.length + order.indexOf(ids[s])) * slotMs;
    raw[s].push({
      id: ids[s], nominal, v: r.at * 1000 - nominal, snr: num(r.snr), level: Number.isFinite(r.level) ? r.level : null, drr: Number.isFinite(r.drr) ? r.drr : null,
      echoes: (Array.isArray(r.echoes) ? r.echoes : []).filter((e) => Number.isFinite(e?.ms) && Number.isFinite(e?.db)).slice(0, 6),
    });
  }
  mendSlips(raw, order.length, order.length * slotMs, slotMs, loose);
  // Sample clocks are off by up to ~100 ppm, which is 0.1-0.2 ms between slots. The same speaker
  // heard in different rounds shows the listener's rate. Implausible slopes are bad detections.
  const slopes = [];
  for (const o of raw) {
    for (let i = 0; i < o.length; i++) {
      for (let j = i + 1; j < o.length; j++) {
        const dt = o[j].nominal - o[i].nominal, slope = dt ? (o[j].v - o[i].v) / dt : NaN;
        // The longer spans are the more exact ones: count them more often.
        if (Math.abs(slope) < 3e-4) {
          const span = Math.round(Math.abs(dt) / (order.length * slotMs));
          for (let k = 0; k < span; k++) slopes.push(slope);
        }
      }
    }
  }
  const rate = slopes.length ? middle(slopes) : 0;
  const heard = raw.map((o) => {
    const far = loose.includes(o[0]?.id), all = o.map((q) => ({ ...q, v: q.v - rate * q.nominal })), spread = Math.max(...all.map((q) => q.v)) - Math.min(...all.map((q) => q.v));
    // The delay of a Bluetooth speaker can still be moving. Then the last one is the best guess.
    let good = agreeing(all, far ? LOOSE_MS : AGREE_MS);
    if (!good && far && spread < SETTLING_MS) good = [all.reduce((a, b) => (b.nominal > a.nominal ? b : a))];
    if (!good || !good.length) return null;
    const v = middle(good.map((g) => g.v)), drrs = good.map((g) => g.drr).filter((d) => d !== null);
    const levels = good.map((g) => g.level).filter((d) => d !== null);
    return {
      level: levels.length ? middle(levels) : null,
      v, snr: middle(good.map((g) => g.snr)), dev: middle(good.map((g) => Math.abs(g.v - v))),
      drr: drrs.length ? middle(drrs) : null, spread: far ? spread : 0, echoes: good.reduce((a, b) => (b.snr > a.snr ? b : a)).echoes,
    };
  });
  return { heard, any: raw.some((o) => o.length) };
}

const MAX_CUT = 9; // dB: one soft device must not silence the rest
/** dB per laptop, <= 0, that brings all down to the quietest one. */
function matched(ids, strength) {
  const low = Math.min(...strength), out = {};
  ids.forEach((id, i) => { out[id] = Math.max(-MAX_CUT, low - strength[i]); });
  return out;
}

/** The same from the laptops hearing each other; their microphones may differ in sensitivity. */
function mutualLevels(ids, y, distances) {
  const n = ids.length, src = new Array(n).fill(0), mic = new Array(n).fill(0), eq = [];
  for (let l = 0; l < n; l++) for (let s = 0; s < n; s++) {
    const o = y[l][s], d = l === s ? SELF_DISTANCE : distances[ids[l] + '|' + ids[s]] ?? distances[ids[s] + '|' + ids[l]];
    if (o?.level == null || !d || (l === s && n > 2)) continue; // its own sound reaches a mic through the case as well
    eq.push({ l, s, v: o.level + 20 * Math.log10(Math.max(0.15, d)) });
  }
  for (let i = 0; i < n; i++) if (eq.filter((e) => e.s === i).length < 1 || eq.filter((e) => e.l === i).length < 1) return null;
  const mean = (a) => a.reduce((p, q) => p + q, 0) / a.length;
  for (let k = 0; k < 400; k++) {
    for (let i = 0; i < n; i++) mic[i] = mean(eq.filter((e) => e.l === i).map((e) => e.v - src[e.s]));
    for (let i = 0; i < n; i++) src[i] = mean(eq.filter((e) => e.s === i).map((e) => e.v - mic[e.l]));
  }
  return matched(ids, src);
}

/**
 * results[listener] = [{deviceId (speaker), round, at (s, listener's own recording), snr, drr?, echoes?}].
 * With y(L,S) = arrival minus slot start, on L's clock:  y(L,S) = clock_L + e_S + D_LS/c
 *   p = y(A,B) - y(A,A) = e_B - e_A + (D - self)/c
 *   q = y(B,B) - y(B,A) = e_B - e_A - (D - self)/c
 * so (p+q)/2 is how much later B's speaker fires than A's, and (p-q)/2 gives the distance.
 */
export function solveCalibration({ order, results, slotMs, devices, room, only = null }) {
  const ids = only || [...new Set(order || [])], n = ids.length;
  const info = ids.map((id) => (devices || []).find((d) => d.id === id) || { id });
  const name = (i) => info[i].name || 'Laptop ' + (i + 1);
  const list = (idx) => {
    const a = idx.map(name);
    return a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
  };
  if (n < 2) return fail('Calibration needs at least two laptops.');

  // y[l][s] = {v (ms), snr, dev, drr, echoes} or null, without slot times and clock rate error.
  const heardAnything = [];
  const y = ids.map((id, l) => {
    const row = listenTo(results?.[id], ids, order, slotMs);
    heardAnything[l] = row.any;
    return row.heard;
  });
  const { acoustics, weakShare } = describe(y, ids, name);

  const all = ids.map((_, i) => i);
  const silent = all.filter((i) => !heardAnything[i]);
  if (silent.length) {
    return fail(`${list(silent)} did not hear any test sounds. Check that its microphone is allowed and its volume is up, then try again.`, acoustics);
  }
  const deaf = all.filter((i) => !y[i][i]);

  let edges = [];
  const absurd = [], missed = new Array(n).fill(0);
  for (let a = 0; a < n; a++) {
    for (let b = a + 1; b < n; b++) {
      const ab = y[a][b], ba = y[b][a];
      if (!ab) missed[b]++;
      if (!ba) missed[a]++;
      if (!y[a][a] || !y[b][b] || !ab || !ba) continue;
      const p = ab.v - y[a][a].v, q = y[b][b].v - ba.v;
      const d = ((p - q) / 2 / 1000) * SPEED + SELF_DISTANCE;
      // A path that is mostly reflections is a less certain measurement.
      const drr = Math.min(ab.drr ?? 40, ba.drr ?? 40);
      const e = { a, b, x: (p + q) / 2, d: Math.max(0.05, d), w: 1 / (1 + 10 ** (-(drr + 3) / 10)) + 0.02, snr: Math.min(ab.snr, ba.snr) };
      if (d < MIN_DISTANCE || d > MAX_DISTANCE) absurd.push(e); else edges.push(e);
    }
  }

  const group = components(n, edges);
  if (group.some((g) => g !== 0)) {
    if (deaf.length) {
      return fail(`${list(deaf)} could not hear its own test sound. Turn up its volume and check its microphone, then try again.`, acoustics);
    }
    if (absurd.length && components(n, [...edges, ...absurd]).every((g) => g === 0)) {
      return fail(`The measured distance between ${name(absurd[0].a)} and ${name(absurd[0].b)} makes no sense. Make the room quiet and try again.`, acoustics);
    }
    // Name the laptop the others miss most, among those cut off (any, if there is no main group).
    const sizes = group.map((g) => group.filter((h) => h === g).length), biggest = Math.max(...sizes);
    const cut = n === 2 || biggest === 1 ? all : all.filter((i) => group[i] !== group[sizes.indexOf(biggest)]);
    const worst = Math.max(...cut.map((i) => missed[i]));
    const who = cut.filter((i) => missed[i] === worst), it = who.length === 1 ? 'it' : 'them';
    return fail(`The other laptops could not hear ${list(who)} well enough. Turn ${it} up or move ${it} closer, then try again.`, acoustics);
  }

  // Around any loop the offsets must add up to zero. If they do not, one pair locked on an echo.
  let e, residual;
  for (;;) {
    e = solveOffsets(n, edges);
    residual = edges.map((g) => Math.abs(e[g.b] - e[g.a] - g.x));
    const max = Math.max(...residual);
    if (max < 0.35) break;
    const suspects = edges.filter((g, i) => residual[i] > 0.6 * max
      && components(n, edges.filter((h) => h !== g)).every((v) => v === 0));
    // In a loop of three the bad pair cannot be singled out by its error, only by its signal.
    suspects.sort((p, q) => p.w - q.w || p.snr - q.snr);
    if (max > 1.5 || !suspects.length) {
      return fail('The measurements do not agree with each other. Make the room quiet, keep the laptops still and try again.', acoustics);
    }
    edges = edges.filter((g) => g !== suspects[0]);
  }

  const latest = Math.max(...e), trims = {}, distances = {}, positions = {};
  ids.forEach((id, i) => { trims[id] = latest - e[i]; });
  for (const g of edges) distances[ids[g.a] + '|' + ids[g.b]] = g.d;
  const placed = solvePositions(info, edges, room);
  ids.forEach((id, i) => { positions[id] = placed.points[i]; });
  if (placed.solved) acoustics.notes.push(...matchWalls(y, placed.points, edges, room));

  const jitter = middle(y.flat().filter(Boolean).map((o) => o.dev));
  const loop = Math.sqrt(residual.reduce((s, r) => s + r * r, 0) / residual.length);
  const errorMs = jitter + loop;
  const coverage = edges.length / ((n * (n - 1)) / 2);
  return {
    ok: true,
    message: placed.solved
      ? `${n} laptops lined up and placed on the map.`
      : `${n} laptops lined up. Their places on the map could not be measured, so those stay as they were.`,
    trims, distances, positions, levels: mutualLevels(ids, y, distances),
    quality: Math.exp(-errorMs / 0.4) * (0.6 + 0.4 * coverage) * (1 - 0.5 * weakShare), // 0..1
    errorMs, acoustics,
  };
}

// ---------- what the reflections say ----------

function describe(y, ids, name) {
  const out = noAcoustics(), n = ids.length, near = ids.map(() => 0), heard = ids.map(() => 0);
  const weak = [], early = [];
  for (let s = 0; s < n; s++) {
    for (let l = 0; l < n; l++) {
      const o = y[l][s];
      if (l === s || !o || (o.drr === null && !o.echoes.length)) continue;
      out.pairs.push({ from: ids[s], to: ids[l], drr: o.drr, echoes: o.echoes });
      heard[s]++; heard[l]++;
      for (const q of o.echoes) {
        if (!out.strongest || q.db > out.strongest.db) out.strongest = { from: ids[s], to: ids[l], ms: q.ms, db: q.db };
      }
      if (o.echoes.some((q) => q.ms <= 1 && q.db > -6)) { near[s]++; near[l]++; early.push([s, l]); }
      if ((o.drr !== null && o.drr < -8) || o.echoes.some((q) => q.db > 3)) weak.push([s, l]);
    }
  }
  // A surface close to one laptop shows on every path to and from it, and not on the others.
  const against = ids.map((_, i) => i).filter((i) => heard[i] >= 4 && near[i] === heard[i]);
  if (against.length === 1 && early.length < out.pairs.length) {
    out.notes.push(`${name(against[0])} seems to stand close to a wall or another hard surface: every path to and from it has a strong early reflection.`);
  }
  const pairs = new Map();
  for (const [s, l] of early) {
    if (against.length !== 1 || (s !== against[0] && l !== against[0])) pairs.set(Math.min(s, l) + '|' + Math.max(s, l), [s, l]);
  }
  if (pairs.size > 2) out.notes.push('There are strong early reflections between most laptops, probably from tables or walls close to them.');
  else for (const [s, l] of pairs.values()) {
    out.notes.push(`There is a strong early reflection between ${name(s)} and ${name(l)}, probably from a hard surface near one of them.`);
  }
  if (weak.length > 2) {
    out.notes.push('Most laptops hear each other more through reflections than directly. Give them a clear line of sight or move them closer, then calibrate again.');
  } else for (const [s, l] of weak) {
    out.notes.push(`${name(l)} hears ${name(s)} more through reflections than directly. Something may be in the way, or the speaker points elsewhere.`);
  }
  if (out.strongest?.db > -6) {
    out.notes.push('Lining up the laptops matches their direct sounds. The reflections stay part of the room.');
  }
  return { acoustics: out, weakShare: weak.length / Math.max(1, out.pairs.length) };
}

/**
 * Names a wall only if its mirror image predicts a clear echo on EVERY pair, in both directions,
 * within 0.12 ms, and there are at least three pairs. Otherwise a match is too likely to be chance.
 */
function matchWalls(y, pts, edges, room) {
  const { w, h } = room || {};
  if (!(w > 0 && h > 0) || edges.length < 3) return [];
  const walls = [['left', (p) => ({ x: -p.x, y: p.y })], ['right', (p) => ({ x: 2 * w - p.x, y: p.y })],
    ['top', (p) => ({ x: p.x, y: -p.y })], ['bottom', (p) => ({ x: p.x, y: 2 * h - p.y })]];
  const notes = [];
  for (const [side, mirror] of walls) {
    const seen = (l, s) => {
      const extra = ((dist(mirror(pts[s]), pts[l]) - dist(pts[s], pts[l])) / SPEED) * 1000;
      return y[l][s].echoes.some((q) => q.db > -14 && extra > 0.3 && Math.abs(q.ms - extra) < 0.12);
    };
    if (edges.every((g) => seen(g.a, g.b) && seen(g.b, g.a))) {
      notes.push(`The ${side} wall on the map reflects clearly: the measured echoes match its position.`);
    }
  }
  return notes;
}

// ---------- positions ----------

function solvePositions(info, edges, room) {
  const n = info.length;
  const w = room?.w > 0 ? room.w : 1000, h = room?.h > 0 ? room.h : 1000;
  const now = info.map((d) => ({ x: num(d.x), y: num(d.y) }));

  if (n === 2) {
    const mid = { x: (now[0].x + now[1].x) / 2, y: (now[0].y + now[1].y) / 2 };
    const len = dist(now[0], now[1]);
    const ux = len > 1e-6 ? (now[1].x - now[0].x) / len : 1;
    const uy = len > 1e-6 ? (now[1].y - now[0].y) / len : 0;
    const r = edges[0].d / 2;
    const pts = [{ x: mid.x - ux * r, y: mid.y - uy * r }, { x: mid.x + ux * r, y: mid.y + uy * r }];
    return { solved: true, points: fitIn(pts, w, h, false) };
  }

  // Weighted stress minimisation from the current map and, if the shape is fully determined,
  // from random starts as well. The current map wins when it is as good.
  let seed = 12345;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
  const total = edges.reduce((s, g) => s + g.w, 0);
  const relax = (start) => {
    const p = start.map((q) => ({ x: q.x + rnd() * 1e-3, y: q.y + rnd() * 1e-3 }));
    for (let it = 0; it < 400; it++) {
      let moved = 0;
      for (let i = 0; i < n; i++) {
        let sx = 0, sy = 0, k = 0;
        for (const g of edges) {
          if (g.a !== i && g.b !== i) continue;
          const o = p[g.a === i ? g.b : g.a], l = dist(p[i], o) || 1e-9;
          sx += g.w * (o.x + ((p[i].x - o.x) / l) * g.d);
          sy += g.w * (o.y + ((p[i].y - o.y) / l) * g.d);
          k += g.w;
        }
        sx /= k; sy /= k;
        moved = Math.max(moved, Math.abs(sx - p[i].x) + Math.abs(sy - p[i].y));
        p[i].x = sx; p[i].y = sy;
      }
      if (moved < 1e-6) break;
    }
    const sq = edges.reduce((s, g) => s + g.w * (dist(p[g.a], p[g.b]) - g.d) ** 2, 0);
    return { p, rms: Math.sqrt(sq / total) };
  };
  let best = relax(now);
  if (edges.length >= 2 * n - 3) {
    const size = Math.max(...edges.map((g) => g.d));
    for (let k = 0; k < 16; k++) {
      const t = relax(now.map(() => ({ x: rnd() * size, y: rnd() * size })));
      if (t.rms < best.rms - 0.02) best = t;
    }
  }
  if (!(best.rms < 0.5)) {
    return { solved: false, points: now.map((p) => ({ x: clamp(p.x, 0, w), y: clamp(p.y, 0, h) })) };
  }
  return { solved: true, points: fitIn(overlay(best.p, now), w, h, true) };
}

const centre = (p) => ({
  x: p.reduce((s, q) => s + q.x, 0) / p.length,
  y: p.reduce((s, q) => s + q.y, 0) / p.length,
});
const turn = (p, a) => p.map((v) => ({
  x: v.x * Math.cos(a) - v.y * Math.sin(a),
  y: v.x * Math.sin(a) + v.y * Math.cos(a),
}));

/** Rotate, mirror and move `p` to lie as close as possible to `target`. */
function overlay(p, target) {
  const cp = centre(p), ct = centre(target);
  let best = null;
  for (const flip of [1, -1]) {
    let dot = 0, cross = 0;
    const q = p.map((v) => ({ x: v.x - cp.x, y: (v.y - cp.y) * flip }));
    q.forEach((v, i) => {
      const tx = target[i].x - ct.x, ty = target[i].y - ct.y;
      dot += v.x * tx + v.y * ty;
      cross += v.x * ty - v.y * tx;
    });
    const score = Math.hypot(dot, cross);
    if (!best || score > best.score + 1e-9) best = { score, q, angle: Math.atan2(cross, dot) };
  }
  return turn(best.q, best.angle).map((v) => ({ x: v.x + ct.x, y: v.y + ct.y }));
}

/** Move the whole shape into the room, turning it as little as possible if it needs that to fit. */
function fitIn(pts, w, h, mayTurn) {
  const c = centre(pts), rel = pts.map((v) => ({ x: v.x - c.x, y: v.y - c.y }));
  for (let deg = 0; deg <= (mayTurn ? 90 : 0); deg += 3) {
    for (const s of deg ? [1, -1] : [1]) {
      const q = turn(rel, (s * deg * Math.PI) / 180);
      const xs = q.map((v) => v.x), ys = q.map((v) => v.y);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      if (x1 - x0 > w || y1 - y0 > h) continue;
      const cx = clamp(c.x, -x0, w - x1), cy = clamp(c.y, -y0, h - y1);
      return q.map((v) => ({ x: clamp(v.x + cx, 0, w), y: clamp(v.y + cy, 0, h) }));
    }
  }
  return pts.map((v) => ({ x: clamp(v.x, 0, w), y: clamp(v.y, 0, h) }));
}

const SETTLING_MS = 120;   // ms by which the delay of a Bluetooth speaker may move during a round
const OWN_SPREAD = 120;   // ms: laptops and phones with their own loudspeakers differ less than this, travel included
const MOST_CUT = 9;       // dB: louder ones are turned down this far at most, so one soft device never silences the rest

/**
 * Everything from ONE round: everybody in `order` chirped, whoever has an entry in `results` listened (also a silent
 * `listener`). Every recording has an unknown start, every device an unknown delay; all that was heard is explained at once
 * by one delay per device. With three or more laptops that hear each other the places are found as well; otherwise the map
 * is taken as it is drawn.
 * devices: [{id, x, y, ext}], listener: {id, x, y} | null.
 * Returns {trims: {id: ms}, late: {id: ms}, missing: [id], positions: {id: {x, y}} | null, levels: {id: dB} | null, off: ms}.
 * trims are of those that were heard, the smallest is 0. off = how well it all fits.
 */
export function solveRound({ order, results, slotMs, devices, listener = null, room }) {
  const ids = devices.map((d) => d.id), n = ids.length, loose = devices.filter((d) => d.ext).map((d) => d.id);
  const nodes = [...devices, ...(listener ? [listener] : [])], now = nodes.map((d) => ({ x: num(d.x), y: num(d.y) }));
  const L = nodes.length, k = 1000 / SPEED, median = (v) => { const a = [...v].sort((p, q) => p - q), h = a.length >> 1; return a.length % 2 ? a[h] : (a[h - 1] + a[h]) / 2; };
  let obs = [];
  nodes.forEach((node, l) => {
    if (!results[node.id]?.length) return;
    const { heard } = listenTo(results[node.id], ids, order, slotMs, loose);
    // Most loudspeakers of laptops and phones are about equally late. Whatever is impossibly far from them in time is not that
    // device: too early, or late and soft. Late and loud is right: somebody forgot to say that it is a Bluetooth speaker.
    const own = heard.map((o, s) => ({ v: o?.v, level: ids[s] === node.id ? 999 : o?.level ?? -999, s })).filter(({ v, s }) => v !== undefined && !devices[s].ext);
    const near = (a) => own.filter((b) => Math.abs(a.v - b.v) <= OWN_SPREAD).length, top = Math.max(...own.filter((a) => a.level < 999).map((a) => a.level));
    const sure = own.reduce((a, b) => (!a || near(b) > near(a) || (near(b) === near(a) && b.level > a.level) ? b : a), null);
    heard.forEach((o, s) => {
      if (!o) return;
      const by = sure ? o.v - sure.v : 0;
      if (devices[s].ext ? by < -OWN_SPREAD || by > slotMs : by < -OWN_SPREAD || (by > OWN_SPREAD && (o.level ?? 0) < top - 15 && s !== l)) return;
      obs.push({ l, s, spread: o.spread, v: o.v, level: o.level, dev: o.dev });
    });
  });

  // Only devices that are tied together by what somebody heard can be compared: the largest such group.
  const tied = () => {
    const g = Array.from({ length: L + n }, (_, i) => i);
    for (let again = true; again;) {
      again = false;
      for (const { l, s } of obs) { const a = g[l], b = g[L + s], m = Math.min(a, b); if (a !== m || b !== m) { g[l] = g[L + s] = m; again = true; } }
    }
    const count = {};
    obs.forEach((o) => { (count[g[L + o.s]] ??= new Set()).add(o.s); });
    const best = Object.entries(count).sort((a, b) => b[1].size - a[1].size)[0];
    return new Set(best ? best[1] : []);
  };

  const hears = (a, b) => obs.some((o) => o.l === a && o.s === b);
  const base = [...Array(n).keys()].filter((a) => obs.some((o) => o.l === a) && [...Array(n).keys()].filter((b) => b !== a && hears(a, b) && hears(b, a)).length >= 2);
  let free = base.length >= 3, fit = null;

  const solve = (places) => {
    // places = true: find them, held by the map only weakly. false: the map is right to within a metre.
    const X = n + L, N = places ? X + 2 * L : X;
    const sdOf = (o) => (o.l === o.s ? 0.4 : places ? 0.4 : o.l === n ? 0.2 : 3) * (devices[o.s].ext ? 2 : 1);
    const step = (p) => {
      const m = Array.from({ length: N }, () => new Float64Array(N + 1)); let cost = 0;
      const add = (terms, r, w) => { for (const [i, a] of terms) { for (const [j, b] of terms) m[i][j] += w * a * b; m[i][N] += w * a * r; } };
      for (const o of obs) {
        const at = (i) => (places ? { x: p[X + 2 * i], y: p[X + 2 * i + 1] } : now[i]), a = at(o.l), b = at(o.s);
        const d = o.l === o.s ? SELF_DISTANCE : Math.max(0.05, dist(a, b)), sd = sdOf(o);
        const r = o.v - p[o.s] - k * d - p[n + o.l], q = Math.abs(r) / sd, w = Math.min(1, 2.5 / q) / sd ** 2, terms = [[o.s, 1], [n + o.l, 1]];
        if (places && o.l !== o.s) {
          const cx = (k * (a.x - b.x)) / d, cy = (k * (a.y - b.y)) / d;
          terms.push([X + 2 * o.l, cx], [X + 2 * o.l + 1, cy], [X + 2 * o.s, -cx], [X + 2 * o.s + 1, -cy]);
        }
        add(terms, r, w); cost += q < 2.5 ? q * q : 5 * q - 6.25; o.r = r;
      }
      for (let i = 0; i < X; i++) add([[i, 1]], -p[i], 1e-7);
      if (places) for (let i = 0; i < L; i++) for (const [j, h] of [[0, now[i].x], [1, now[i].y]]) { const e = h - p[X + 2 * i + j]; add([[X + 2 * i + j, 1]], e, 0.25); cost += 0.25 * e * e; }
      return { m, cost };
    };
    const run = (start) => {
      const p = new Float64Array(N);
      for (const o of obs) p[n + o.l] = o.v;
      const put = (pts) => pts.forEach((q, i) => { p[X + 2 * i] = q.x; p[X + 2 * i + 1] = q.y; });
      if (places) put(start);
      let s = step(p);
      for (let it = 0; it < 60; it++) {
        const by = solveLinear(s.m.map((row) => Float64Array.from(row)));
        if (!by || !by.every(Number.isFinite)) return null;
        let a = 1, q, next;
        for (;; a /= 2) { q = p.map((v, i) => v + a * by[i]); next = step(q); if (next.cost <= s.cost + 1e-9 || a < 0.01) break; }
        const gain = s.cost - next.cost;
        p.set(q); s = next;
        if (places && (it % 10 === 9 || gain < 1e-7)) { // turned or mirrored it fits the same: closest to the map
          put(overlay(now.map((_, i) => ({ x: p[X + 2 * i], y: p[X + 2 * i + 1] })), now)); s = step(p);
        }
        if (gain < 1e-7) break;
      }
      return { p, cost: s.cost, pts: places ? now.map((_, i) => ({ x: p[X + 2 * i], y: p[X + 2 * i + 1] })) : null };
    };
    let seed = 4711, best = null;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
    for (let t = 0; t < (places ? 10 : 1); t++) {
      const f = run(now.map((q) => ({ x: q.x + rnd() * (t ? 8 : 0.01), y: q.y + rnd() * (t ? 8 : 0.01) })));
      if (f && (!best || f.cost < best.cost - 0.5)) best = f;
    }
    if (best) step(best.p); // leaves the residuals in obs
    return best;
  };

  let group = tied();
  obs = obs.filter((o) => group.has(o.s));
  if (obs.length) {
    fit = solve(free);
    // What does not fit was not a direct sound. Without it, once more.
    const bad = (o) => Math.abs(o.r) > (free ? 4 : 25) * (devices[o.s].ext ? 2 : 1);
    if (fit && obs.some(bad)) {
      const rest = obs.filter((o) => !bad(o));
      if (rest.length < obs.length * 0.6 && free) free = false; else obs = rest;
      group = tied(); obs = obs.filter((o) => group.has(o.s));
      fit = obs.length ? solve(free) : null;
    }
  }
  const heard = ids.map((_, s) => s).filter((s) => group.has(s) && obs.some((o) => o.s === s)), missing = ids.filter((_, s) => !heard.includes(s));
  if (!fit || !heard.length) return { trims: {}, late: {}, missing: [...ids], positions: null, levels: null, off: null };

  const pts = free ? fitIn(fit.pts, room?.w > 0 ? room.w : 1000, room?.h > 0 ? room.h : 1000, true) : null, spot = (pts || now)[n];
  // What the device on the listening spot heard itself is what counts there, so with it the sums must be exact.
  const there = {};
  if (listener) for (const o of obs) if (o.l === n) there[o.s] = o.v - fit.p[n + n] - k * dist(spot, (pts || now)[o.s]);
  const e = (s) => there[s] ?? fit.p[s], last = Math.max(...heard.map(e)), own = heard.filter((s) => !devices[s].ext), usual = median((own.length ? own : heard).map(e));

  // Loudness at one metre. A microphone right next to its own loudspeaker says nothing about it, so others have to.
  const far = obs.filter((o) => o.l !== o.s && o.level !== null).map((o) => ({ ...o, v: o.level + 20 * Math.log10(Math.max(0.3, dist((fit.pts || now)[o.l], (fit.pts || now)[o.s]))) }));
  const mean = (a) => a.reduce((p, q) => p + q, 0) / a.length, src = new Array(n).fill(0), mic = new Array(L).fill(0);
  let levels = null;
  const loud = heard.filter((s) => far.some((o) => o.s === s)), soft = heard.filter((s) => !loud.includes(s) && far.some((o) => o.l !== s)).map((s) => ids[s]); // soft: others listened, but only it heard itself
  if (loud.length > 1 && loud.length + soft.length === heard.length) {
    for (let t = 0; t < 300; t++) {
      for (let l = 0; l < L; l++) { const v = far.filter((o) => o.l === l); if (v.length) mic[l] = mean(v.map((o) => o.v - src[o.s])); }
      for (const s of loud) src[s] = mean(far.filter((o) => o.s === s).map((o) => o.v - mic[o.l]));
    }
    // The softest one that is not much softer than most sets the level.
    const mid = median(loud.map((s) => src[s])), low = Math.min(...loud.map((s) => src[s]).filter((v) => v >= mid - MOST_CUT));
    levels = Object.fromEntries(loud.map((s) => [ids[s], Math.min(0, Math.max(-MOST_CUT, low - src[s]))]));
  }
  const inside = listener ? obs.filter((o) => o.l === n) : obs.filter((o) => o.l !== o.s);
  return {
    trims: Object.fromEntries(heard.map((s) => [ids[s], last - e(s)])), late: Object.fromEntries(heard.map((s) => [ids[s], e(s) - usual])), missing,
    positions: pts && Object.fromEntries(nodes.map((d, i) => [d.id, pts[i]]).filter(([id]) => !missing.includes(id))), levels, soft,
    moving: heard.filter((s) => obs.some((o) => o.s === s && o.spread > 15)).map((s) => ids[s]), // Bluetooth speakers that did not keep one delay
    off: inside.length ? Math.sqrt(mean(inside.map((o) => o.r ** 2))) : null,
  };
}

