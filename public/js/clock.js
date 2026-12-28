// Estimates the server's clock ("shared time", ms) from ping/pong samples. Pure, no DOM.

/**
 * Weighted straight-line fit y = a + b*(x - x0), with a Gaussian prior on the slope b.
 * The prior keeps the slope calm while the window is still too short to measure it.
 * Returns {x0, a, b}.
 */
export function fitLine(xs, ys, ws, n, priorSlope = 0, priorSigma = Infinity) {
  let W = 0, sx = 0, sy = 0;
  const x00 = xs[n - 1], y00 = ys[n - 1]; // subtract first: keeps precision with large numbers
  for (let i = 0; i < n; i++) { const w = ws[i]; W += w; sx += w * (xs[i] - x00); sy += w * (ys[i] - y00); }
  const mx = sx / W, my = sy / W;
  let sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - x00 - mx;
    sxx += ws[i] * dx * dx; sxy += ws[i] * dx * (ys[i] - y00 - my);
  }
  const k = 1 / (priorSigma * priorSigma);
  const den = sxx + k;
  return { x0: x00 + mx, a: y00 + my, b: den > 0 ? (sxy + k * priorSlope) / den : priorSlope };
}

/**
 * A line that is replaced by better lines over time without ever jumping: the difference between the
 * old and the new line at the moment of the change decays exponentially.
 */
export class SmoothLine {
  constructor() { this.valid = false; this.x0 = 0; this.a = 0; this.b = 0; this.xr = 0; this.res = 0; this.tau = 1; }
  at(x) {
    const d = x - this.xr;
    return this.a + this.b * (x - this.x0) + (this.res === 0 ? 0 : this.res * (d > 0 ? Math.exp(-d / this.tau) : 1));
  }
  fitAt(x) { return this.a + this.b * (x - this.x0); }
  set(line, x, tau, jump = false) {
    const before = this.valid && !jump ? this.at(x) : null;
    this.x0 = line.x0; this.a = line.a; this.b = line.b; this.xr = x; this.tau = tau;
    this.res = before === null ? 0 : before - this.fitAt(x);
    this.valid = true;
  }
  /** Solves x + at(x) = t for x. |slope| is < 1e-3, so this converges at once. */
  invert(t) { let x = t - this.at(t); x = t - this.at(x); x = t - this.at(x); return t - this.at(x); }
}

const WINDOW = 240000;     // ms of history: long enough for drift to < 1 ppm, short enough to follow temperature
const BUCKET = 1000, PER_BUCKET = 4;
const MAX_DRIFT = 200e-6;
const MAX_LOW = 4;         // fastest packets per direction that are averaged
const PRIOR_WEIGHT = 0.3;    // ms, shared out over the number of samples
const STEP_COUNT = 4;

export class ClockSync {
  constructor() { this.reset(); }

  reset() {
    this._s = [];            // {x: midpoint perf ms, o: shared - perf, rtt}
    this._line = new SmoothLine();
    this._bad = [];
    this._minRtt = Infinity;
    this._rtt = 0;
    this._se = 0;
    this._last = -Infinity;
  }

  /** c0/c1: performance.now() at send and receive, s: server time in the pong. All ms. */
  addSample(c0, s, c1) {
    const rtt = c1 - c0;
    if (!(rtt >= 0) || !Number.isFinite(s) || rtt > 5000) return;
    const x = (c0 + c1) / 2, p = { x, o: s - x, rtt };
    this._rtt = this._rtt ? this._rtt + 0.15 * (Math.min(rtt, this._rtt * 4) - this._rtt) : rtt;

    // The true offset is always within ±rtt/2 of a sample, however asymmetric the delay is. Several samples in
    // a row that exclude our estimate mean that a clock really stepped (sleep/wake, server restart).
    if (this._line.valid) {
      const slack = 1 + 2e-4 * Math.max(0, x - this._last);
      if (Math.abs(p.o - this._line.at(x)) > rtt / 2 + slack) {
        this._bad.push(p);
        if (this._bad.length < STEP_COUNT) return;
        const drift = this._line.b, keep = this._bad, r = this._rtt;
        this.reset();
        this._drift0 = drift; this._rtt = r;
        this._s = keep;
        this._refit(c1, true);
        return;
      }
      this._bad.length = 0;
    }
    this._last = x;
    this._insert(p);
    this._refit(c1, this._s.length < 5);
  }

  _insert(p) {
    const a = this._s, b = Math.floor(p.x / BUCKET);
    let same = 0, worst = -1;
    for (let i = a.length - 1; i >= 0 && Math.floor(a[i].x / BUCKET) >= b; i--) {
      same++;
      if (worst < 0 || a[i].rtt > a[worst].rtt) worst = i;
    }
    // The first seconds keep everything, so that a burst of pings at start-up pays off.
    if (same >= PER_BUCKET && a.length > 40) {
      if (p.rtt >= a[worst].rtt) return;
      a.splice(worst, 1);
    }
    a.push(p);
    let k = 0;
    while (a.length - k > 5 && a[k].x < p.x - WINDOW) k++;
    if (k) a.splice(0, k);
  }

  // Queueing only ever adds delay, and it does so separately in each direction. So instead of trusting whole round
  // trips, take the fastest packets of each direction on their own: the line sought is the one that leaves the
  // least spare room under both. This is far less noisy than averaging, and spikes do not count at all.
  _refit(now, jump) {
    const a = this._s, n = a.length, xr = a[n - 1].x, or = a[n - 1].o;
    let min = Infinity;
    for (const p of a) if (p.rtt < min) min = p.rtt;
    this._minRtt = min;
    const k = Math.max(1, Math.min(MAX_LOW, Math.floor(n / 12)));
    const X = new Float64Array(n), U = new Float64Array(n), D = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const o = a[i].o - or;
      X[i] = a[i].x - xr; U[i] = a[i].rtt / 2 + o; D[i] = a[i].rtt / 2 - o;
    }
    const low = new Float64Array(k);
    const floor = (V, sign, b) => { // mean of the k lowest values of V + sign*b*x
      low.fill(Infinity);
      for (let i = 0; i < n; i++) {
        let v = V[i] + sign * b * X[i];
        for (let j = 0; j < k && v < Infinity; j++) if (v < low[j]) { const t = low[j]; low[j] = v; v = t; }
      }
      let m = 0;
      for (let j = 0; j < k; j++) m += low[j];
      return m / k;
    };
    // Concave in the drift b, so a golden-section search finds the maximum. The prior holds b while history is short.
    const prior = this._drift0 || 0, sg = this._drift0 ? 5e-6 : 40e-6;
    const score = (b) => floor(U, -1, b) + floor(D, 1, b) - PRIOR_WEIGHT / n * ((b - prior) / sg) ** 2;
    const G = 0.6180339887498949;
    let lo = -MAX_DRIFT, hi = MAX_DRIFT, p = hi - G * (hi - lo), q = lo + G * (hi - lo), fp = score(p), fq = score(q);
    while (hi - lo > 5e-8) {
      if (fp > fq) { hi = q; q = p; fq = fp; p = hi - G * (hi - lo); fp = score(p); }
      else { lo = p; p = q; fp = fq; q = lo + G * (hi - lo); fq = score(q); }
    }
    const b = (lo + hi) / 2, up = floor(U, -1, b), down = floor(D, 1, b);
    this._se = Math.max(0, up + down) / 2;
    const span = now - a[0].x;
    this._line.set({ x0: xr, a: or + (up - down) / 2, b }, now, Math.max(500, Math.min(5000, span / 6)), jump);
  }

  get ready() { return this._line.valid && this._s.length >= 5; }
  toShared(perfMs) { return this._line.valid ? perfMs + this._line.at(perfMs) : perfMs; }
  toLocal(sharedMs) { return this._line.valid ? this._line.invert(sharedMs) : sharedMs; }
  /** Smoothed round trip, ms. */
  get rtt() { return this._rtt; }
  /** Worst case error, ms: all of the unavoidable delay on one leg, plus a correction still being eased in. */
  get errorBound() { return this._line.valid ? Math.min(this._se, this._minRtt / 2) + Math.abs(this._line.res) : Infinity; }
  /** Rate of the shared clock relative to this computer's, ppm. */
  get driftPpm() { return this._line.valid ? this._line.b * 1e6 : 0; }
}
