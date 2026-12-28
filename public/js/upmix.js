// What a laptop behind the listener plays of a stereo source: the part of L and R that the two do not share.
// Pure; process-time code allocates nothing.
//
// Works on overlapping short spectra. In each of ~20 bands the covariance of L and R is tracked, and
//   ambience of L = (Prr*L - Plr*R) / lambda,   lambda = larger eigenvalue
// which is the least-squares estimate of what is left once ONE panned sound (at any place between the speakers) has been
// taken out. L = R gives exactly nothing, a sound in one speaker only gives nothing, independent L and R pass through.
// Sounds in opposite phase, by which old surround mixes mark "behind", pass through as well.
// Frames sit on a fixed grid of stream samples, so every laptop computes the same, whenever it joined. The result is
// aligned with the source (linear phase); the look-ahead of a frame comes out of the live buffer.
const LOW = 120, HIGH = 7000, AVERAGE = 0.06, WARM = 6;
const MAKEUP = 1.19;   // short averages always find a little in common; measured with independent noise

class FFT {
  constructor(n) {
    this.n = n; this.cos = new Float64Array(n / 2); this.sin = new Float64Array(n / 2); this.rev = new Uint16Array(n);
    for (let i = 0; i < n / 2; i++) { this.cos[i] = Math.cos(2 * Math.PI * i / n); this.sin[i] = -Math.sin(2 * Math.PI * i / n); }
    for (let i = 1, b = Math.log2(n); i < n; i++) this.rev[i] = (this.rev[i >> 1] >> 1) | ((i & 1) << (b - 1));
  }
  run(re, im) {
    const { n, cos, sin, rev } = this;
    for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let h = 1, st = n / 2; h < n; h *= 2, st /= 2) {
      for (let k = 0, w = 0; k < h; k++, w += st) {
        const c = cos[w], s = sin[w];
        for (let a = k; a < n; a += 2 * h) {
          const b = a + h, x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c;
          re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
        }
      }
    }
  }
}

export class Upmixer {
  constructor(sampleRate) {
    const N = this.N = sampleRate > 50000 ? 2048 : 1024, half = N / 2, hz = sampleRate / N;
    this.hop = N / 4; this.size = 8 * N; this.fft = new FFT(N);
    this.out = [new Float32Array(this.size), new Float32Array(this.size)];
    this.win = Float64Array.from({ length: N }, (_, i) => Math.sin(Math.PI * (i + 0.5) / N));
    this.re = new Float64Array(N); this.im = new Float64Array(N);
    this.keep = Math.exp(-this.hop / sampleRate / AVERAGE);
    // Band centres: evenly spaced below ~1 kHz, then in equal ratios. Each bin belongs to its two nearest bands.
    const at = [2];
    while (at[at.length - 1] * hz < HIGH * 1.3) at.push(at[at.length - 1] + Math.max(200 / hz, at[at.length - 1] * 0.2));
    const nb = this.bands = at.length;
    this.mid = at.findIndex((k) => k * hz > 400); this.high = at.findIndex((k) => k * hz > 1800);
    this.first = 1; this.last = Math.min(half - 1, Math.ceil(HIGH * 1.3 / hz));
    this.band = new Uint8Array(half); this.frac = new Float64Array(half); this.weight = new Float64Array(half);
    this.turnC = new Float64Array(half); this.turnS = new Float64Array(half);
    const ramp = (x) => { const c = Math.min(1, Math.max(0, x)); return c * c * (3 - 2 * c); };
    for (let k = 1; k <= this.last; k++) {
      let b = 0; while (b < nb - 2 && at[b + 1] <= k) b++;
      this.band[k] = b; this.frac[k] = Math.min(1, Math.max(0, (k - at[b]) / (at[b + 1] - at[b])));
      const f = k * hz;
      this.weight[k] = MAKEUP * ramp((f - LOW * 0.6) / (LOW * 0.8)) * ramp((HIGH * 1.25 - f) / (HIGH * 0.5)) / (2 * N);
      const ph = 0.75 * Math.sin(2 * Math.PI * f * 0.0031) + 0.45 * Math.sin(2 * Math.PI * f * 0.0017 + 1); // all-pass, opposite in the two outputs
      this.turnC[k] = Math.cos(ph); this.turnS[k] = Math.sin(ph);
    }
    for (const n of ['ll', 'rr', 'xr', 'xi', 'wl', 'wr', 'wxr', 'wxi', 'sl', 'sr', 'sxr', 'sxi']) this[n] = new Float64Array(nb);
    this.decorrelate = false; this.from = 0; this.done = 0; this.active = false;
  }

  stop() { this.active = false; }

  /** Makes output samples a..b (whole stream sample numbers) available. src: {channels, lo, hi, size} (a ring or a song). */
  ensure(a, b, src) {
    const H = this.hop, N = this.N;
    if (!this.active || a < this.from || a > this.done + N || this.done - a > this.size - 2 * N) {
      this.active = true;
      this.out[0].fill(0); this.out[1].fill(0);
      for (const n of ['sl', 'sr', 'sxr', 'sxi']) this[n].fill(0);
      this.done = (Math.floor((a - N) / H) - WARM) * H; this.from = a;
    }
    while (this.done <= b) this._frame(src);
  }

  _frame(src) {
    const { N, hop, size, re, im, win, out } = this, f = this.done, ch = src.channels, L = ch[0], R = ch[ch.length > 1 ? 1 : 0];
    const M = src.size, i0 = Math.max(0, src.lo - f), i1 = Math.min(N, src.hi - f);
    this.done = f + hop;
    let o = (((f + N - hop) % size) + size) % size; // whole hops, so this never wraps inside a hop
    out[0].fill(0, o, o + hop); out[1].fill(0, o, o + hop);
    let energy = 0;
    re.fill(0); im.fill(0);
    if (i1 > i0) {
      let w = (f + i0) % M;
      for (let i = i0; i < i1; i++) {
        const x = L[w] * win[i], y = R[w] * win[i];
        re[i] = x; im[i] = y; energy += x * x + y * y;
        if (++w === M) w = 0;
      }
    }
    const { ll, rr, xr, xi, sl, sr, sxr, sxi, wl, wr, wxr, wxi, band, frac, weight, bands, first, last, keep } = this;
    if (energy < 1e-12) { for (let b = 0; b < bands; b++) { sl[b] *= keep; sr[b] *= keep; sxr[b] *= keep; sxi[b] *= keep; } return; }
    this.fft.run(re, im);
    ll.fill(0); rr.fill(0); xr.fill(0); xi.fill(0);
    for (let k = first; k <= last; k++) { // L and R out of the one transform of L + iR
      const j = N - k, lr = (re[k] + re[j]) / 2, li = (im[k] - im[j]) / 2, rR = (im[k] + im[j]) / 2, ri = (re[j] - re[k]) / 2;
      const b = band[k], q = frac[k], p = 1 - q;
      const a = lr * lr + li * li, c = rR * rR + ri * ri, d = lr * rR + li * ri, e = li * rR - lr * ri;
      ll[b] += p * a; rr[b] += p * c; xr[b] += p * d; xi[b] += p * e;
      ll[b + 1] += q * a; rr[b + 1] += q * c; xr[b + 1] += q * d; xi[b + 1] += q * e;
    }
    let sumX = 0, sumE = 0;
    for (let b = 0; b < bands; b++) {
      const u = 1 - keep;
      sl[b] = keep * sl[b] + u * ll[b]; sr[b] = keep * sr[b] + u * rr[b]; sxr[b] = keep * sxr[b] + u * xr[b]; sxi[b] = keep * sxi[b] + u * xi[b];
      const A = sl[b], B = sr[b];
      let x = sxr[b], y = sxi[b];
      const e = Math.sqrt(A * B) + 1e-30;
      if (b >= this.mid && b < this.high) { sumX += x; sumE += e; }
      // Up high a small time difference looks like opposite phase too; there it has to be so in the middle as well.
      let anti = x < 0 ? Math.min(1, -x / e) : 0;
      if (b >= this.high) anti *= Math.max(0, Math.min(1, -sumX / (sumE + 1e-30)));
      if (anti > 0) { x *= 1 - anti; y *= 1 - anti; }
      const g = 1 / ((A + B + Math.sqrt((A - B) * (A - B) + 4 * (x * x + y * y))) / 2 + 1e-9);
      wl[b] = B * g; wr[b] = A * g; wxr[b] = x * g; wxi[b] = y * g;
    }
    const turn = this.decorrelate;
    re[0] = im[0] = 0;
    for (let k = first; k <= last; k++) {
      const j = N - k, lr = (re[k] + re[j]) / 2, li = (im[k] - im[j]) / 2, rR = (im[k] + im[j]) / 2, ri = (re[j] - re[k]) / 2;
      const b = band[k], q = frac[k], p = 1 - q, w = weight[k];
      const a = (p * wl[b] + q * wl[b + 1]) * w, c = (p * wr[b] + q * wr[b + 1]) * w;
      const x = (p * wxr[b] + q * wxr[b + 1]) * w, y = (p * wxi[b] + q * wxi[b + 1]) * w;
      let ur = a * lr - (x * rR - y * ri), ui = a * li - (x * ri + y * rR);
      // The right one inverted: next to a loud centre both estimates tend to +-(L-R), and one laptop that plays the sum
      // would otherwise hear them cancel.
      let vr = x * lr + y * li - c * rR, vi = x * li - y * lr - c * ri;
      if (turn) {
        const C = this.turnC[k], S = this.turnS[k];
        let t = ur * C - ui * S; ui = ur * S + ui * C; ur = t;
        t = vr * C + vi * S; vi = vi * C - vr * S; vr = t;
      }
      // Spectrum of u + iv, conjugated: a second forward transform then acts as the inverse one.
      re[k] = ur - vi; im[k] = -(ui + vr); re[j] = ur + vi; im[j] = -(vr - ui);
    }
    for (let k = last + 1; k < N - last; k++) re[k] = im[k] = 0;
    this.fft.run(re, im);
    o = ((f % size) + size) % size;
    const U = out[0], V = out[1];
    for (let i = 0; i < N; i++) { U[o] += re[i] * win[i]; V[o] -= im[i] * win[i]; if (++o === size) o = 0; }
  }
}
