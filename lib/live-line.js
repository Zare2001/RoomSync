'use strict';
// Turns the jittered arrival of live sound into one steady line: when each sample has to leave every speaker.
// The source's crystal is not ours, so its true sample rate is measured from the fastest arrivals. Delay is only ever
// added, never taken away, so those lie on a straight lower edge while stalls and bursts stay above it. Pure.

const BUCKET = 1000;         // ms; of each only the fastest arrival is kept
const WINDOW = 600;          // buckets used for the rate
const RECENT = 45;           // buckets used for the offset
const MAX_PPM = 200e-6;
const PRIOR = 40e-6;         // how far crystals usually are from nominal
const NOISE = 1;             // ms, scatter of the edge that the prior is weighed against
const USABLE = 100;          // ms after the first arrival
const PULL_TIME = 10000;     // ms, time constant with which an offset error is taken out
const MAX_PULL = 200e-6;     // ms per ms
const MAX_BEND = 50e-6;      // largest change of rate per update
const RESCUE = 3000;         // ms

class LiveLine {
  constructor({ epoch, sampleRate, bufferMs }) {
    this.epoch = epoch; this.sampleRate = sampleRate; this.bufferMs = bufferMs;
    this._ms = 1000 / sampleRate;   // nominal
    this._b = [];                   // {k, x: nominal stream ms, r: arrival - x}, oldest first
    this._first = null;             // first arrival
    this._n = -Infinity;
    this._x = 0; this._y = 0;       // the line, without buffer: sample x (nominal ms) -> y + rate*(x' - x) + x'
    this._rate = 0;                 // deviation from nominal
    this._est = 0;                  // best guess of the crystal's deviation
    this._nextUpdate = 0; this._offSince = null; this._offMin = 0;
    this._line = null;
  }

  /** The frame whose last sample is endSample - 1 arrived at arrivalMs (server time). */
  add(endSample, arrivalMs) {
    if (!Number.isFinite(endSample) || !Number.isFinite(arrivalMs) || endSample <= this._n) return;
    this._n = endSample;
    const x = endSample * this._ms, r = arrivalMs - x;
    if (this._first === null) { this._first = arrivalMs; this._x = x; this._y = r; this._nextUpdate = x + BUCKET; }
    const k = Math.floor(x / BUCKET), b = this._b, last = b[b.length - 1];
    if (!last || last.k !== k) {
      b.push({ k, x, r });
      if (b.length > WINDOW) b.shift();
    } else if (r < last.r) { last.x = x; last.r = r; }

    const age = arrivalMs - this._first;
    // Nothing sounds before the buffer has passed once, so until then the line may still jump.
    if (age < Math.max(USABLE, this.bufferMs * 0.8)) {
      if (r < this._at(x)) { this._x = x; this._y = r; this._publish(); }
      else if (!this._line && age >= USABLE) this._publish();
      return;
    }
    if (!this._line) this._publish();
    if (this._rescue(x, r, arrivalMs)) return;
    if (x >= this._nextUpdate) this._update(x);
  }

  _at(x) { return this._y + this._rate * (x - this._x); }

  // Everything has been far off for seconds, for instance because the source skipped a stretch without counting it.
  // Easing back would take many minutes of silence (or of needless delay), so step.
  _rescue(x, r, now) {
    const off = r - this._at(x);
    if (!(off > this.bufferMs * 0.6 || off < -1500)) { this._offSince = null; return false; }
    if (this._offSince === null) { this._offSince = now; this._offMin = r; }
    this._offMin = Math.min(this._offMin, r);
    if (now - this._offSince < RESCUE) return false;
    this._b = [{ k: Math.floor(x / BUCKET), x, r: this._offMin }];
    this._x = x; this._y = this._offMin; this._rate = this._est; this._offSince = null;
    this._nextUpdate = x + BUCKET;
    this._publish();
    return true;
  }

  _update(x) {
    this._nextUpdate = x + BUCKET;
    this._est = this._slope();
    const b = this._b;
    let edge = Infinity;
    for (let i = Math.max(0, b.length - RECENT); i < b.length; i++) edge = Math.min(edge, b[i].r + this._est * (x - b[i].x));
    // Go on from exactly where the old line is now and let only the rate change: no step, ever.
    const y = this._at(x), pull = Math.max(-MAX_PULL, Math.min(MAX_PULL, (edge - y) / PULL_TIME));
    const bend = this._est + pull - this._rate;
    this._rate += Math.max(-MAX_BEND, Math.min(MAX_BEND, bend));
    this._x = x; this._y = y;
    this._publish();
  }

  // Slope of the lower edge: the side of the lower convex hull that lies under the middle of the window.
  _slope() {
    const b = this._b, h = [];
    if (b.length < 4) return 0;
    for (const p of b) {
      while (h.length > 1) {
        const q = h[h.length - 1], o = h[h.length - 2];
        if ((q.r - o.r) * (p.x - o.x) < (p.r - o.r) * (q.x - o.x)) break;
        h.pop();
      }
      h.push(p);
    }
    const span = b[b.length - 1].x - b[0].x, mid = b[0].x + span / 2;
    let i = 1;
    while (i < h.length - 1 && h[i].x < mid) i++;
    const s = (h[i].r - h[i - 1].r) / (h[i].x - h[i - 1].x);
    const trust = 1 / (1 + (NOISE / (span * PRIOR)) ** 2);
    return Math.max(-MAX_PPM, Math.min(MAX_PPM, s * trust));
  }

  _publish() {
    this._line = {
      epoch: this.epoch,
      n0: Math.round(this._x / this._ms),
      s0: this._x + this._y + this.bufferMs,
      msPerSample: this._ms * (1 + this._rate),
    };
  }

  setBuffer(ms) {
    if (!(ms > 0) || ms === this.bufferMs) return;
    this.bufferMs = ms; this._offSince = null;
    if (this._line) this._publish();
  }

  /** {epoch, n0, s0, msPerSample}, or null while it is too early. */
  get line() { return this._line; }
  /** Measured deviation of the source's crystal, ppm; positive = more samples per second than nominal. */
  get ppm() { return (1 / (1 + this._est) - 1) * 1e6; }
}

module.exports = { LiveLine };
