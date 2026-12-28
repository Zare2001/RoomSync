// The sound generator: plays a song, or a live stream out of a ring buffer, so that it follows a target line
// (position in seconds against ctx time). Pure.
// process() allocates nothing.
//
// Without a RenderPlan the two channels go to the two speakers of the laptop (or as setChannel says). With one
// (spatial.js) the laptop is a single speaker of a surround system: it mixes its feed out of all channels, of ambience
// derived from a stereo source, or of the turning 8D image, and plays it on both of its speakers.
import { orbitGains } from './spatial.js';
import { Upmixer } from './upmix.js';

// Windowed-sinc interpolation. A 4-point cubic would dull the treble by an amount that depends on the fractional
// position, and since laptops drift a few samples per second against each other that is heard as a slow treble wobble.
const TAPS = 32, HALF = TAPS / 2, PHASES = 512;
function makeTable(taps, cutoff) { // cutoff relative to half the source's sample rate
  const t = new Float32Array((PHASES + 1) * taps), half = taps / 2, beta = 8;
  const i0 = (x) => { let s = 1, k = 1; for (let i = 1; i < 40; i++) { k *= (x / 2 / i) ** 2; s += k; } return s; };
  for (let p = 0; p <= PHASES; p++) {
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const d = k - (half - 1) - p / PHASES, q = d / half, c = d * cutoff;
      const sinc = d === 0 ? 1 : Math.sin(Math.PI * c) / (Math.PI * c);
      const v = Math.abs(q) < 1 ? sinc * i0(beta * Math.sqrt(1 - q * q)) / i0(beta) : 0;
      t[p * taps + k] = v; sum += v;
    }
    for (let k = 0; k < taps; k++) t[p * taps + k] /= sum;
  }
  return t;
}
const TABLE = makeTable(TAPS, 1);

function sampleAt(ch, len, pos) {
  const i = Math.floor(pos), first = i - (HALF - 1);
  if (first >= len || first + TAPS <= 0) return 0;
  const ph = (pos - i) * PHASES, p = ph | 0, f = ph - p, a = p * TAPS;
  let k = 0, end = TAPS, s = 0;
  if (first < 0) k = -first;
  if (first + TAPS > len) end = len - first;
  for (; k < end; k++) {
    const c = TABLE[a + k];
    s += ch[first + k] * (c + f * (TABLE[a + TAPS + k] - c));
  }
  return s;
}

const MAX_GAPS = 64;

/**
 * The last few seconds of a live stream. Positions are samples since the stream's epoch (doubles: exact to 2e-6
 * sample at 1e10). Only samples that really arrived count as present; everything else reads as zero.
 */
class Ring {
  constructor(channels, sampleRate, outRate) {
    this.channels = channels; this.size = channels[0].length;
    this.lo = 0; this.hi = 0; this.any = false;
    this.gapA = new Float64Array(MAX_GAPS); this.gapB = new Float64Array(MAX_GAPS); this.gaps = 0; // sorted, in lo..hi
    // Up to 48 -> 44.1 kHz the plain filter does: what folds back lands above 20 kHz. Beyond that, filter lower.
    const ratio = sampleRate / outRate;
    this.taps = ratio <= 1.1 ? TAPS : 2 * Math.ceil(HALF * ratio);
    this.half = this.taps / 2;
    this.table = ratio <= 1.1 ? TABLE : makeTable(this.taps, 1 / ratio);
  }

  /** pcm: interleaved Int16, as many channels as the ring has, `frames` frames, the first being sample number `first`. */
  write(first, pcm, frames) {
    const N = this.size, end = first + frames, ch = this.channels, C = ch.length;
    if (!(frames > 0) || frames > N || !Number.isSafeInteger(first)) return;
    if (!this.any || first >= this.hi + N) { this.any = true; this.lo = this.hi = first; this.gaps = 0; }
    if (end <= this.lo) return;
    if (first > this.hi) {
      let w = this.hi % N;
      for (let i = first - this.hi; i > 0; i--) { for (let c = 0; c < C; c++) ch[c][w] = 0; if (++w === N) w = 0; }
      if (this.gaps === MAX_GAPS) { this.lo = this.gapB[0]; this._dropGap(0); }
      this.gapA[this.gaps] = this.hi; this.gapB[this.gaps++] = first;
    }
    const skip = Math.max(0, this.lo - first);
    for (let c = 0; c < C; c++) {
      const to = ch[c];
      let w = (first + skip) % N;
      for (let i = skip * C + c, e = frames * C; i < e; i += C) { to[w] = pcm[i] / 32768; if (++w === N) w = 0; }
    }
    if (first < this.hi) this._fill(first, end);
    if (end > this.hi) this.hi = end;
    if (this.hi - N > this.lo) this.lo = this.hi - N;
    while (this.gaps && this.gapB[0] <= this.lo) this._dropGap(0);
  }

  _dropGap(i) {
    this.gapA.copyWithin(i, i + 1, this.gaps); this.gapB.copyWithin(i, i + 1, this.gaps); this.gaps--;
  }

  _fill(a, b) { // late samples a..b have arrived
    for (let i = this.gaps - 1; i >= 0; i--) {
      const ga = this.gapA[i], gb = this.gapB[i];
      if (gb <= a || ga >= b) continue;
      if (a <= ga && b >= gb) this._dropGap(i);
      else if (a <= ga) this.gapA[i] = b;
      else if (b >= gb || this.gaps === MAX_GAPS) this.gapB[i] = a;
      else {
        this.gapA.copyWithin(i + 1, i, this.gaps); this.gapB.copyWithin(i + 1, i, this.gaps); this.gaps++;
        this.gapB[i] = a; this.gapA[i + 1] = b;
      }
    }
  }

  /** How many samples can be played without a hole, starting at position `pos`. */
  run(pos) {
    const a = Math.floor(pos) - this.half + 1;
    if (!this.any || !(a >= this.lo && a < this.hi)) return 0;
    let end = this.hi;
    for (let i = 0; i < this.gaps; i++) {
      if (this.gapB[i] <= a) continue;
      if (this.gapA[i] <= a) return 0;
      end = this.gapA[i]; break;
    }
    return Math.max(0, end - pos - this.half);
  }

  /** Value at base + pos. base is a whole number, so that pos stays small and exact. */
  read(ch, base, pos) {
    const T = this.table, taps = this.taps, N = this.size;
    const i = Math.floor(pos), first = base + i - (this.half - 1);
    if (first >= this.hi || first + taps <= this.lo) return 0;
    const ph = (pos - i) * PHASES, p = ph | 0, f = ph - p, a = p * taps;
    let k = 0, end = taps, s = 0;
    if (first < this.lo) k = this.lo - first;
    if (first + taps > this.hi) end = this.hi - first;
    let w = (first + k) % N;
    for (; k < end; k++) {
      const c = T[a + k];
      s += ch[w] * (c + f * (T[a + taps + k] - c));
      if (++w === N) w = 0;
    }
    return s;
  }
}

/** What a voice plays: a whole song at the output's sample rate, or a ring at its own. */
class Source {
  constructor(channels, sampleRate, outRate, ring) {
    this.channels = channels; this.ring = ring;
    this.L = channels.length ? channels[0] : null;
    this.R = channels.length ? channels[channels.length > 1 ? 1 : 0] : null;
    this.len = this.L ? this.L.length : 0;
    this.sampleRate = sampleRate; this.ratio = sampleRate / outRate;
    this.lo = 0; this.hi = this.len; this.size = this.len; // the same names as in a ring, for the upmixer
  }
  at(ch, base, pos) { return this.ring !== null ? this.ring.read(ch, base, pos) : sampleAt(ch, this.len, pos); }
}

const JUMP = 0.005;         // s, above this jump instead of steer
const MAX_STEER = 0.0015;   // ±0.15 %
const LOOP_TIME = 1.5;      // s, time constant with which an error is steered away
const ERR_FILTER = 0.15;    // s
const RATE_SMOOTH = 0.08;   // s
const XFADE = 0.012, FADE = 0.010, GAIN_SMOOTH = 0.012; // s
const REGATE = 0.05;        // s, hysteresis so that a tiny correction right at the start does not mute again
const RESTART = 0.1;        // s of stream that must be there before it (re)starts
const DECLICK = 0.003;      // s, decay of the last value when a stream's samples vanish under the playing voice

const PLAN_SMOOTH = 0.04;   // s, a new plan (a laptop dragged, the arrow turned) takes effect over this time
const SHELF = 3500;         // Hz, above this a sound that passes behind the listener gets duller
const CEILING = 0.985, RELEASE = 0.35; // limiter: largest value, and seconds until it lets go
const REAR = 8;             // the channels after the source's own ones: derived ambience left and right
// What a laptop without a plan plays of a surround source: [left speaker, right speaker].
const DOWNMIX = {
  6: [[0.55, 0, 0.39, 0.2, 0.39, 0], [0, 0.55, 0.39, 0.2, 0, 0.39]],
  8: [[0.5, 0, 0.35, 0.18, 0.35, 0, 0.35, 0], [0, 0.5, 0.35, 0.18, 0, 0.35, 0, 0.35]],
};
const BOTH = new Float64Array([1, 1, 1, 1]);
// Which channels a source of surround channels gives to the left and right 8D source.
const FOLD = { 2: [[1, 0], [0, 1]], 6: DOWNMIX[6], 8: DOWNMIX[8] };

/** Mixing state of one voice. a, b = gains into the two buses, now; ta, tb = where they are going. */
class Mix {
  constructor(id) {
    this.id = id; // which of the two upmixers is its own
    for (const n of ['a', 'b', 'ta', 'tb', 'a1', 'b1']) this[n] = new Float64Array(REAR + 2);
    this.use = new Int32Array(REAR + 2); this.up = null; this.delay = 0;
    this.plain = true; // exactly left to bus a, right to bus b
  }
  copy(m) {
    this.a.set(m.a); this.b.set(m.b); this.plain = m.plain; this.delay = m.delay;
  }
}

const H = Math.SQRT1_2;
// Straight up to CEILING, then bending towards 1.
const bend = (v) => { const a = Math.abs(v); if (a <= CEILING) return v; const y = CEILING + (1 - CEILING) * Math.tanh((a - CEILING) / (1 - CEILING)); return v < 0 ? -y : y; };
const curve = (x) => x * x * (3 - 2 * x);

export class PlayerCore {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this._none = new Source([], sampleRate, sampleRate, null);
    this._src = this._none; this._pos = 0; this._rate = 1; // current voice, position in samples of its source
    this._old = null; this._opos = 0; this._orate = 1;     // voice that is fading out
    this._x = 1;             // crossfade progress, 1 = done
    this._env = 0;           // 0 silent .. 1 on
    this._pending = null;
    this._hasTarget = false; this._tc = 0; this._tp = 0; this._ts = 1; this._start = -Infinity;
    this._open = false;
    this._err = 0;
    this._gain = 1; this._g = 1;
    this._m = new Float64Array([1, 0, 0, 1]);  // smoothed L<-L, L<-R, R<-L, R<-R
    this._mt = new Float64Array([1, 0, 0, 1]);
    /** Seconds of song by which the sound is behind (+) or ahead (-) of the target. */
    this.posError = 0;
    this.jumps = 0;
    /** How often a stream ran dry while it sounded. */
    this.underruns = 0;
    this._dry = true; this._tnow = 0;
    this._lastL = 0; this._lastR = 0; this._resL = 0; this._resR = 0;
    this._plan = null;
    this._mix = new Mix(0); this._omix = new Mix(1);
    this._o = new Float64Array(4);                          // from orbitGains
    this._h = new Float64Array([1, 1]); this._lp = new Float64Array(2); // treble and filter memory of the two buses
    this._lim = 1;
    this._spare = new Map();                                // sampleRate -> two Upmixers
    this._c = new Float64Array(4 * TAPS); this._size(128);
  }

  _size(n) { // only when the block length changes
    this._pa = new Float64Array(n); this._pb = new Float64Array(n);
    this._ba = new Float64Array(n); this._bb = new Float64Array(n);
  }

  /** A RenderPlan from spatial.js, or null: left and right as set by setChannel. Changes are smoothed. */
  setPlan(p) {
    if (!p || typeof p !== 'object') { this._plan = null; return; }
    const row = (v, n) => Float64Array.from({ length: n }, (_, i) => (v && Number.isFinite(v[i]) ? v[i] : 0));
    const f = p.feeds || {}, s = p.surround, o = p.orbit;
    this._plan = {
      2: row(f[2] || [H, H], 2), 6: row(f[6], 6), 8: row(f[8], 8),
      rear: s ? row(s.gains, 2) : null, delay: s ? Math.max(0, +s.delayMs || 0) / 1000 : 0, decorrelate: !!(s && s.decorrelate),
      orbit: o ? { ...o, angles: Float64Array.from(o.angles), counts: Float64Array.from(o.counts) } : null,
    };
    if (s) this._prepare(this._src); // here and not in process(), because it allocates
    if (s && this._pending) this._prepare(this._pending);
  }

  // Upmixers for both voices of a crossfade.
  _prepare(src) {
    if (src.channels.length !== 2 || this._spare.has(src.sampleRate)) return;
    this._spare.set(src.sampleRate, [new Upmixer(src.sampleRate), new Upmixer(src.sampleRate)]);
  }

  /** One Float32Array per channel at this core's sample rate, or null. A sounding song is faded out. */
  setBuffer(channels) {
    this._pending = channels && channels.length ? new Source(channels, this.sampleRate, this.sampleRate, null) : this._none;
    if (this._plan && this._plan.rear) this._prepare(this._pending);
  }

  /**
   * Play a live stream instead of a song. channels: 2, 6 or 8 Float32Arrays that serve as the ring (their length is what
   * it can hold). Then writeStream(); target positions are stream seconds = samples since the epoch / sampleRate.
   */
  setStream(channels, sampleRate) {
    this._pending = new Source(channels, sampleRate, this.sampleRate, new Ring(channels, sampleRate, this.sampleRate));
    this._dry = true;
    if (this._plan && this._plan.rear) this._prepare(this._pending);
  }

  writeStream(first, pcm, frames) {
    const r = (this._pending || this._src).ring;
    if (r) r.write(first, pcm, frames);
  }

  /** Seconds of stream that are there but have not been played yet. */
  get buffered() {
    const s = this._pending || this._src, r = s.ring;
    if (!r || !r.any) return 0;
    const from = this._hasTarget ? this._tnow * s.sampleRate : r.lo;
    return Math.max(0, r.hi - Math.max(from, r.lo)) / s.sampleRate;
  }

  /**
   * {ctxTime, pos, slope, startPos?}: song (or stream) second `pos` belongs to ctx second `ctxTime`, advancing by `slope`.
   * Before `startPos` (after a seek or resume that begins in the near future) it stays silent. null = silence.
   */
  setTarget(t) {
    if (!t) { this._hasTarget = false; return; }
    const start = t.startPos > 0 ? t.startPos : -Infinity;
    if (start !== this._start || !this._hasTarget) this._open = false;
    this._hasTarget = true;
    this._tc = t.ctxTime; this._tp = t.pos; this._ts = t.slope || 1; this._start = start;
  }

  setGain(g) { this._gain = Math.max(0, +g || 0); }

  setChannel(c) {
    const m = this._mt;
    m[0] = c === 'right' ? 0 : c === 'mono' ? 0.5 : 1;
    m[1] = c === 'right' ? 1 : c === 'mono' ? 0.5 : 0;
    m[2] = c === 'left' ? 1 : c === 'mono' ? 0.5 : 0;
    m[3] = c === 'left' ? 0 : c === 'mono' ? 0.5 : 1;
  }

  /** Song position of the next sample, seconds. */
  get position() { return this._pos / this._src.sampleRate; }
  get sounding() { return this._env > 0; }
  /** Is this set of channels still needed? */
  holds(channels) {
    return !!channels && ((this._pending !== null && this._pending.channels === channels) || this._src.channels === channels
      || (this._x < 1 && this._old !== null && this._old.channels === channels));
  }

  _jump(pos, src, n) {
    const o = this._src;
    if (o.ring && o.ring.run(this._pos) < XFADE * o.sampleRate + n * o.ratio * 1.01) { // too little left to fade out
      this._old = null; this._resL = this._lastL; this._resR = this._lastR;
    } else { this._old = o; this._opos = this._pos; this._orate = this._rate * o.ratio; }
    const m = this._omix; this._omix = this._mix; this._mix = m;
    this._src = src;
    this._attach(m, src);
    if (src.channels.length === o.channels.length && src.sampleRate === o.sampleRate) m.copy(this._omix);
    else { this._aim(m, src, pos / src.sampleRate); this._snap(m); }
    this._x = 0; this._pos = pos; this._rate = this._ts; this._err = 0;
    this.jumps++;
  }

  // Sets the gains the mix has to go to, and the treble of the buses. sec = stream second at the end of the block.
  _aim(m, src, sec) {
    const { ta, tb } = m, p = this._plan, n = src.channels.length, o = this._o;
    ta.fill(0); tb.fill(0); o[2] = o[3] = 1;
    if (p === null) {
      const d = DOWNMIX[n];
      if (d) for (let c = 0; c < n; c++) { ta[c] = d[0][c]; tb[c] = d[1][c]; }
      else { ta[0] = 1; tb[1] = 1; }
    } else if (p.orbit !== null) {
      // The smoothing lags behind a moving target by its time constant, hence the lead.
      orbitGains(p.orbit, sec + PLAN_SMOOTH, o);
      const f = FOLD[n] || FOLD[2], A = o[0] * p.orbit.gain, B = o[1] * p.orbit.gain;
      for (let c = 0; c < f[0].length; c++) { ta[c] = f[0][c] * A; tb[c] = f[1][c] * B; }
    } else {
      const f = p[n] || p[2];
      for (let c = 0; c < f.length; c++) ta[c] = f[c];
      if (n === 2 && p.rear !== null) {
        if (m.up === null) this._attach(m, src);
        if (m.up !== null) {
          ta[REAR] = p.rear[0]; ta[REAR + 1] = p.rear[1];
          if (m.a[REAR] === 0 && m.a[REAR + 1] === 0) m.delay = Math.round(p.delay * src.sampleRate);
          m.up.decorrelate = p.decorrelate;
        }
      }
    }
  }

  _attach(m, src) {
    const u = src.channels.length === 2 ? this._spare.get(src.sampleRate) : undefined;
    m.up = u !== undefined ? u[m.id] : null;
    if (m.up !== null) m.up.stop();
  }

  _snap(m) { m.a.set(m.ta); m.b.set(m.tb); m.plain = this._plan === null && m.a[0] === 1 && m.b[1] === 1; this._h[0] = this._o[2]; this._h[1] = this._o[3]; }

  // Adds the voice at the positions base + at[i] to the two buses. sign 0: whole, 1: fading in, -1: fading out.
  _voice(m, src, base, at, n, sign, x0, dX) {
    const { a, b, a1, b1, use } = m, C = src.channels.length, ring = src.ring, d = this._c, A = this._ba, B = this._bb;
    let used = 0, rear = false;
    for (let c = 0; c < REAR + 2; c++) if (a[c] !== 0 || b[c] !== 0 || a1[c] !== 0 || b1[c] !== 0) { use[used++] = c; if (c >= REAR) rear = true; }
    if (!used || !C) return;
    const T = ring !== null ? ring.table : TABLE, taps = ring !== null ? ring.taps : TAPS, half = taps / 2;
    const store = ring !== null ? ring : src, lo = store.lo, hi = store.hi, N = store.size, up = m.up;
    if (rear) up.ensure(base + Math.floor(at[0]) - m.delay - half, base + Math.floor(at[n - 1]) - m.delay + half + 2, store);
    else if (up !== null) up.stop();
    for (let i = 0; i < n; i++) {
      const pos = at[i], w0 = Math.floor(pos), first = base + w0 - (half - 1), t = (i + 1) / n;
      const inside = first < hi && first + taps > lo;
      if (!inside && !rear) continue;
      const ph = (pos - w0) * PHASES, p = ph | 0, f = ph - p, row = p * taps;
      for (let k = 0; k < taps; k++) { const c = T[row + k]; d[k] = c + f * (T[row + taps + k] - c); }
      let fade = 1;
      if (sign !== 0) { const x = x0 + i * dX, y = x >= 1 ? 1 : curve(x); fade = sign > 0 ? y : 1 - y; }
      let sa = 0, sb = 0;
      for (let j = 0; j < used; j++) {
        const c = use[j];
        let s = 0, k = 0, end = taps, from = first, ch, M;
        if (c < REAR) {
          if (!inside) continue;
          ch = src.channels[c < C ? c : C - 1]; M = N;
          if (first < lo) k = lo - first;
          if (first + taps > hi) end = hi - first;
        } else { ch = up.out[c - REAR]; M = up.size; from = first - m.delay; }
        let w = (from + k) % M; if (w < 0) w += M;
        const stop = Math.min(end, k + M - w);
        for (; k < stop; k++) s += ch[w++] * d[k];
        for (w = 0; k < end; k++) s += ch[w++] * d[k];
        sa += s * (a[c] + (a1[c] - a[c]) * t); sb += s * (b[c] + (b1[c] - b[c]) * t);
      }
      A[i] += sa * fade; B[i] += sb * fade;
    }
  }

  // Everything that is not plain stereo. Fills the buses, moves the gains on, returns nothing; x as at the start.
  _render(n, base, obase, pos, opos, rate, step, x, dX) {
    if (this._pa.length !== n) this._size(n);
    const sr = this.sampleRate, src = this._src, old = this._old, m = this._mix, o = this._omix;
    const pa = this._pa, pb = this._pb, A = this._ba, B = this._bb;
    for (let i = 0; i < n; i++) { pa[i] = pos; rate += step; pos += rate * src.ratio; pb[i] = opos; opos += this._orate; }
    this._aim(m, src, (base + pos) / src.sampleRate);
    const k = 1 - Math.exp(-n / (sr * PLAN_SMOOTH)), { a, b, a1, b1, ta, tb } = m;
    let plain = this._plan === null && src.channels.length <= 2;
    for (let c = 0; c < REAR + 2; c++) {
      a1[c] = Math.abs(ta[c] - a[c]) < 1e-6 ? ta[c] : a[c] + (ta[c] - a[c]) * k;
      b1[c] = Math.abs(tb[c] - b[c]) < 1e-6 ? tb[c] : b[c] + (tb[c] - b[c]) * k;
      if (a1[c] !== ta[c] || b1[c] !== tb[c]) plain = false;
    }
    A.fill(0); B.fill(0);
    this._voice(m, src, base, pa, n, old !== null || x < 1 ? 1 : 0, x, dX);
    if (old !== null) { o.a1.set(o.a); o.b1.set(o.b); this._voice(o, old, obase, pb, n, -1, x, dX); }
    a.set(a1); b.set(b1);
    // Treble of what passes behind.
    const kf = 1 - Math.exp(-2 * Math.PI * SHELF / sr), h = this._h, lp = this._lp;
    for (let c = 0; c < 2; c++) {
      const v = c === 0 ? A : B, t = this._o[2 + c], h0 = h[c], h1 = Math.abs(t - h0) < 1e-6 ? t : h0 + (t - h0) * k;
      let y = lp[c];
      if (h0 === 1 && h1 === 1) for (let i = 0; i < n; i++) y += (v[i] - y) * kf;
      else for (let i = 0; i < n; i++) { y += (v[i] - y) * kf; v[i] = y + (v[i] - y) * (h0 + (h1 - h0) * (i + 1) / n); }
      lp[c] = Math.abs(y) < 1e-20 ? 0 : y; h[c] = h1;
      if (h1 !== 1) plain = false;
    }
    m.plain = plain;
  }

  // Keeps a sum of channels below full scale. The whole block is known before it is played, so the gain is already down
  // when a peak comes; only a peak right at the start of a block meets the soft bend above CEILING.
  _limit(L, R, n) {
    const g0 = this._lim, up = Math.min(1, g0 + (1 - g0) * (1 - Math.exp(-n / (this.sampleRate * RELEASE))) + 1e-6);
    let slope = (up - g0) / n, low = up;
    for (let i = 0; i < n; i++) {
      const p = Math.max(Math.abs(L[i]), Math.abs(R[i]));
      if (p * up <= CEILING) continue;
      const need = CEILING / p, s = (need - g0) / (i + 8);
      if (s < slope) slope = s;
      if (need < low) low = need;
    }
    if (g0 === 1 && low === 1) return;
    let g = g0;
    for (let i = 0; i < n; i++) {
      g += slope; if (slope < 0 && g < low) g = Math.min(g0, low);
      L[i] = bend(L[i] * g); R[i] = L === R ? L[i] : bend(R[i] * g);
    }
    this._lim = g > 0.99999 ? 1 : g;
  }

  process(outL, outR, ctxTime) {
    const n = outL.length, sr = this.sampleRate, dt = n / sr;
    const tpos = this._tp + (ctxTime - this._tc) * this._ts; // seconds
    this._tnow = tpos;
    if (this._hasTarget) this._open = tpos >= (this._open ? this._start - REGATE : this._start);
    const next = this._pending || this._src, wasOn = this._env > 0;
    let want = this._hasTarget && this._open && next.L !== null;

    // The samples under the playing voice are gone (after a sleep, say): let its last value die away.
    if (wasOn && this._src.ring && this._src.ring.run(this._pos) < n * this._src.ratio * 1.01) {
      this._env = 0; this._resL = this._lastL; this._resR = this._lastR;
    }
    if (next.ring) {
      if (want) {
        // Stop while there is still enough to fade out with; start again only with some reserve.
        const s = next.sampleRate, here = this._env > 0 && !this._pending && Math.abs(tpos - this._pos / s) <= JUMP;
        const enough = next.ring.run(here ? this._pos : tpos * s) >= (this._dry ? RESTART : XFADE + 2 * dt) * s;
        if (!enough && !this._dry && wasOn) this.underruns++;
        this._dry = !enough; want = enough;
      } else this._dry = true;
    }

    if (this._env === 0) {
      this._x = 1; this._old = null;
      if (this._pending) { this._src = this._pending; this._pending = null; }
      if (want) {
        this._pos = tpos * this._src.sampleRate; this._rate = this._ts; this._err = 0;
        const q = this._mix; this._attach(q, this._src); this._aim(q, this._src, tpos); this._snap(q);
        this._lp[0] = this._lp[1] = 0;
      }
    } else if (want && this._x === 1) {
      if (this._pending) {
        this._jump(tpos * next.sampleRate, next, n);
        this._pending = null;
      } else if (Math.abs(tpos - this._pos / next.sampleRate) > JUMP) this._jump(tpos * next.sampleRate, next, n);
    }

    if (!want && this._env === 0 && this._resL === 0 && this._resR === 0) {
      outL.fill(0); if (outR !== outL) outR.fill(0);
      this.posError = 0; this._g = this._gain;
      for (let i = 0; i < 4; i++) this._m[i] = this._plan ? 1 : this._mt[i];
      this._lim = 1;
      return false;
    }

    // Steering: the target line's own slope, plus a gentle pull that removes what error is left.
    let rate = this._rate, step = 0;
    if (want) {
      const e = tpos - this._pos / this._src.sampleRate;
      this.posError = e;
      this._err += (e - this._err) * Math.min(1, dt / ERR_FILTER);
      let r = this._ts + Math.max(-MAX_STEER, Math.min(MAX_STEER, this._err / LOOP_TIME));
      r = rate + (r - rate) * Math.min(1, dt / RATE_SMOOTH);
      step = (r - rate) / n;
    }

    const src = this._src, L = src.L, R = src.R, ratio = src.ratio;
    const old = this._old, oL = old ? old.L : null, oR = old ? old.R : null;
    const m = this._m, mt = this._plan ? BOTH : this._mt, ks = 1 - Math.exp(-1 / (sr * GAIN_SMOOTH));
    const dEnv = (want ? 1 : -1) / (sr * FADE), dX = 1 / (sr * XFADE), kr = Math.exp(-1 / (sr * DECLICK));
    let resL = this._resL, resR = this._resR;
    const base = src.ring ? Math.floor(this._pos) : 0, obase = old && old.ring ? Math.floor(this._opos) : 0;
    let pos = this._pos - base, opos = this._opos - obase, env = this._env, x = this._x, g = this._g;
    const mixed = this._plan !== null || !this._mix.plain || (old !== null && !this._omix.plain);
    if (mixed) this._render(n, base, obase, pos, opos, rate, step, x, dX);
    const busA = this._ba, busB = this._bb;
    for (let i = 0; i < n; i++) {
      let l, r;
      if (mixed) { l = busA[i]; r = busB[i]; } else { l = L ? src.at(L, base, pos) : 0; r = R === L ? l : src.at(R, base, pos); }
      if (mixed) { if (x < 1) { opos += this._orate; x += dX; if (x > 1) x = 1; } } else if (x < 1) {
        const a = curve(x), b = 1 - a, ol = oL ? old.at(oL, obase, opos) : 0;
        l = l * a + ol * b;
        r = r * a + (oR === oL ? ol : old.at(oR, obase, opos)) * b;
        opos += this._orate;
        x += dX; if (x > 1) x = 1;
      }
      m[0] += (mt[0] - m[0]) * ks; m[1] += (mt[1] - m[1]) * ks;
      m[2] += (mt[2] - m[2]) * ks; m[3] += (mt[3] - m[3]) * ks;
      g += (this._gain - g) * ks;
      env += dEnv; if (env > 1) env = 1; else if (env < 0) env = 0;
      const v = g * curve(env);
      outL[i] = (l * m[0] + r * m[1]) * v + resL;
      outR[i] = (l * m[2] + r * m[3]) * v + resR;
      resL *= kr; resR *= kr;
      rate += step; pos += rate * ratio;
    }
    if (mixed || this._lim !== 1) this._limit(outL, outR, n);
    this._resL = Math.abs(resL) > 1e-6 ? resL : 0; this._resR = Math.abs(resR) > 1e-6 ? resR : 0;
    this._lastL = outL[n - 1]; this._lastR = outR[n - 1];
    this._pos = base + pos; this._rate = rate; this._opos = obase + opos; this._env = env; this._x = x; this._g = g;
    if (x === 1) this._old = null;
    return true;
  }
}
