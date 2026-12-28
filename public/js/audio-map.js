// Maps this device's audio timeline (ctx seconds) to performance.now() (ms), from noisy pairs. Pure, no DOM.
import { fitLine, SmoothLine } from './clock.js';

const WINDOW = 90000;   // ms
const MAX_N = 900;
const RECENT = 10;      // samples looked at to decide on a step
const MAX_RATE = 500e-6;

function median(a) {
  const b = a.slice().sort((p, q) => p - q), m = b.length >> 1;
  return b.length & 1 ? b[m] : (b[m - 1] + b[m]) / 2;
}

export class AudioMap {
  constructor() { this.reset(); }

  /** Forget the history. keepRate: same hardware as before, so its crystal rate still holds. */
  reset(keepRate = false) {
    const known = keepRate && this._line && this._line.valid && this._span > 5000;
    this._prior = known ? this._line.b : 0;
    this._priorSigma = known ? 5e-6 : 60e-6;
    this._x = []; this._y = [];
    this._line = new SmoothLine();
    this._sigma = 1; this._span = 0;
    this._lastC = NaN;
    this.steps = this.steps || 0;
  }

  /** contextTime (s) is the frame that reaches the speaker at performanceTimeMs. */
  add(contextTime, performanceTimeMs) {
    if (!(contextTime > 0) || !(performanceTimeMs > 0) || !Number.isFinite(contextTime + performanceTimeMs)) return;
    if (contextTime === this._lastC) return; // same report read again
    const X = this._x, Y = this._y;
    if (X.length && performanceTimeMs <= X[X.length - 1]) return;
    this._lastC = contextTime;
    X.push(performanceTimeMs); Y.push(contextTime * 1000 - performanceTimeMs);

    let jump = X.length < 8;
    if (!jump && this._line.valid && X.length > RECENT) jump = this._checkStep();
    let k = 0;
    while (X.length - k > 5 && (X.length - k > MAX_N || X[k] < performanceTimeMs - WINDOW)) k++;
    if (k) { X.splice(0, k); Y.splice(0, k); }
    this._refit(performanceTimeMs, jump);
  }

  // Outliers come alone; a device change or an underrun moves every later sample by the same amount.
  _checkStep() {
    const X = this._x, Y = this._y, n = X.length, r = [];
    for (let i = n - RECENT; i < n; i++) r.push(Y[i] - this._line.fitAt(X[i]));
    const m = median(r.slice(-7));
    if (Math.abs(m) < Math.max(0.3, 3 * this._sigma)) return false;
    const x = [], y = [];
    for (let i = 0; i < RECENT; i++) {
      if (Math.abs(r[i] - m) < Math.abs(m) / 2) { x.push(X[n - RECENT + i]); y.push(Y[n - RECENT + i]); }
    }
    if (x.length < 5) return false;
    const last = this._lastC;
    this.reset(true);
    this._lastC = last; this._x = x; this._y = y;
    this.steps++;
    return true;
  }

  _refit(now, jump) {
    const X = this._x, Y = this._y, n = X.length, w = new Array(n), r = new Array(n);
    this._span = now - X[0];
    let line = this._line.valid && !jump
      ? { x0: this._line.x0, a: this._line.a, b: this._line.b }
      : { x0: X[n - 1], a: median(Y), b: this._prior };
    for (let it = 0; it < 2; it++) {
      for (let i = 0; i < n; i++) r[i] = Math.abs(Y[i] - line.a - line.b * (X[i] - line.x0));
      const s = Math.max(0.03, 1.4826 * median(r));
      this._sigma = s;
      for (let i = 0; i < n; i++) { // Tukey weights: far outliers count for nothing
        const u = r[i] / (5 * s);
        const t = u < 1 ? 1 - u * u : 0;
        w[i] = (t * t + 1e-6) / (s * s);
      }
      line = fitLine(X, Y, w, n, this._prior, this._priorSigma);
      line.b = Math.max(-MAX_RATE, Math.min(MAX_RATE, line.b));
    }
    this._line.set(line, now, Math.max(300, Math.min(4000, this._span / 6)), jump);
  }

  get ready() { return this._line.valid && this._x.length >= 6; }
  ctxAtPerf(perfMs) { return (perfMs + this._line.at(perfMs)) / 1000; }
  perfAtCtx(ctxSec) { return this._line.invert(ctxSec * 1000); }
  /** Audio crystal relative to the computer clock, ppm. */
  get ratePpm() { return this._line.b * 1e6; }
  /** Scatter of the reports, ms. */
  get jitterMs() { return this._sigma; }
}
