// Shows a captured tab's picture later, together with the delayed sound. The waiting pictures are kept compressed
// (a few MB for seconds of video) and are unpacked just before their moment.

const AHEAD_MS = 120;        // unpack this long before a picture is due
const MAX_DECODED = 12;      // hardware decoders have few picture buffers
const MAX_WAIT_MS = 8000;
const MAX_BYTES = 64e6;
const SLEW = 0.25;           // a change of delay is spread out: 200 ms take 0.8 s
const BLACK_MS = 6000;
const CODECS = ['avc1.64002A', 'avc1.4D402A', 'avc1.42E02A', 'vp09.00.41.08', 'vp8'];

async function pickCodec(width, height) {
  for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) {
    for (const codec of CODECS) {
      const config = {
        codec, width, height, hardwareAcceleration, latencyMode: 'realtime', framerate: 60,
        bitrate: Math.round(Math.max(2e6, Math.min(16e6, width * height * 7))),
        ...(codec.startsWith('avc1') && { avc: { format: 'annexb' } }),
      };
      try {
        if (!(await VideoEncoder.isConfigSupported(config)).supported) continue;
        if ((await VideoDecoder.isConfigSupported({ codec, codedWidth: width, codedHeight: height })).supported) return config;
      } catch { /* next */ }
    }
  }
  throw new Error('This browser cannot hold back a video picture. Use a recent Chrome.');
}

/** Largest even size that fits into 1080p. */
function fit(w, h) {
  const k = Math.min(1, 1920 / w, 1088 / h);
  return [Math.max(2, Math.round((w * k) / 2) * 2), Math.max(2, Math.round((h * k) / 2) * 2)];
}

/** Turns a picture's own time stamp into shared time: the picture that arrived fastest tells the offset. */
export class StampClock {
  constructor() { this.reset(); }
  reset() { this.buckets = []; this.offset = null; this.last = null; }
  /** ts and now in ms -> shared time of the capture. */
  add(ts, now) {
    const o = now - ts;
    // The source started again, or this computer slept.
    if (this.offset !== null && (ts < this.last || o - this.offset > 1500 || o < this.offset - 1500)) this.reset();
    this.last = ts;
    const slot = Math.floor(now / 2000);
    const b = this.buckets.at(-1);
    if (b?.slot === slot) b.min = Math.min(b.min, o); else this.buckets.push({ slot, min: o });
    while (this.buckets.length > 10) this.buckets.shift();
    const goal = Math.min(...this.buckets.map((x) => x.min));
    // Faster than before is a fact, slower is only drift: follow that gently.
    this.offset = this.offset === null || goal < this.offset ? goal : this.offset + Math.min(0.05, goal - this.offset);
    return ts + this.offset;
  }
}

const ARRIVAL_MS = 30; // capture until the page has the picture, used only while the browser does not tell the capture time

/**
 * Pictures from a track processor carry a time stamp on an unknown clock. The same track in a video element tells the
 * capture times on the page's own clock, but not the stamps. The small irregularities of both lists make them fit
 * together in one way only. stamps: [{ts, arrived}], captures: [ms] -> stamp minus capture time, or null.
 */
export function matchClocks(stamps, captures) {
  if (stamps.length < 15 || captures.length < 15) return null;
  let best = null;
  const seen = [captures[2], captures[captures.length >> 1], captures.at(-3)];
  for (const c of seen) {
    for (const { ts, arrived } of stamps) {
      if (arrived - c < 0 || arrived - c > 500) continue; // that picture arrived before it was taken, or much too late
      const origin = ts - c;
      const misses = captures.map((x) => Math.min(...stamps.map((s) => Math.abs(s.ts - origin - x)))).sort((x, y) => x - y);
      const miss = misses.slice(0, Math.ceil(misses.length * 0.8)).reduce((x, y) => x + y, 0);
      if (!best || miss < best.miss) best = { miss, origin, n: misses.length * 0.8 };
    }
  }
  return best && best.miss / best.n < 1 ? best.origin : null;
}

/** Collects capture times for a moment; the track is a clone of our own. */
async function captureTimes(track, wanted = 45) {
  const v = document.createElement('video');
  v.muted = true;
  v.srcObject = new MediaStream([track]);
  const found = [];
  try {
    await v.play();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 6000); // a still tab sends little
      const look = (_now, meta) => {
        if (typeof meta.captureTime === 'number') found.push(meta.captureTime);
        if (found.length < wanted) v.requestVideoFrameCallback(look); else { clearTimeout(timer); resolve(); }
      };
      v.requestVideoFrameCallback(look);
    });
  } catch { /* too few, then */ } finally { v.pause(); v.srcObject = null; track.stop(); }
  return found;
}

export class DelayedVideo {
  static get supported() { return typeof VideoEncoder === 'function' && typeof VideoDecoder === 'function'; }

  /** sharedNow(): ms on the clock that delayMs() refers to. The delay counts from the moment the picture was captured. */
  constructor(videoTrack, { sharedNow = () => performance.now() } = {}) {
    this.source = videoTrack;
    this.sharedNow = sharedNow;
    this.waiting = [];  // {chunk, at, config}
    this.decoding = new Map(); // time stamp -> shared capture time
    this.ready = [];    // {frame, at}
    this.stamps = new StampClock();
    this.stats = { width: 0, height: 0, codec: '', delayMs: 0, lateMs: 0, queued: 0, bytes: 0, dropped: 0, shown: 0, black: false, exact: false };
  }

  async start(canvas, delayMs) {
    if (!DelayedVideo.supported) throw new Error('This browser cannot hold back a video picture. Use a recent Chrome.');
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.delayMs = delayMs;
    this.small = new OffscreenCanvas(32, 18).getContext('2d', { willReadFrequently: true });
    this.running = true;
    this.track = this.source.clone(); // stopping this window must not end the sharing
    this.origin = null;
    this.arrivals = [];
    this.calibrate();
    this.timer = setInterval(() => this.pump(), 50); // goes on when animation frames do not
    const draw = (now) => { if (!this.running) return; this.raf = requestAnimationFrame(draw); this.draw(now); };
    this.raf = requestAnimationFrame(draw);
    try { await this.read(); } catch (e) { if (this.running) { this.stop(); throw e; } }
  }

  /** Resolves when pictures are coming in; reading goes on in the background. */
  async read() {
    if (typeof MediaStreamTrackProcessor === 'function') {
      this.reader = new MediaStreamTrackProcessor({ track: this.track, maxBufferSize: 4 }).readable.getReader();
      const loop = async () => {
        while (this.running) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (!this.running) { value.close(); break; }
          await this.take(value);
        }
      };
      loop().catch((e) => { if (this.running) { console.error(e); this.failed = e; } });
      return;
    }
    const v = this.element = document.createElement('video');
    v.muted = true;
    v.srcObject = new MediaStream([this.track]);
    await v.play();
    const next = (_now, meta) => {
      if (!this.running) return;
      v.requestVideoFrameCallback(next);
      this.take(new VideoFrame(v, { timestamp: Math.round((meta.captureTime ?? performance.now()) * 1000) })).catch((e) => { this.failed = e; });
    };
    v.requestVideoFrameCallback(next);
  }

  /** Until it succeeds, for instance because the tab stands still, try again now and then. */
  async calibrate() {
    while (this.running && this.origin === null) {
      const captures = await captureTimes(this.source.clone());
      if (this.running) this.origin = matchClocks(this.arrivals, captures);
      if (this.origin === null) await new Promise((r) => { setTimeout(r, 3000); });
    }
    this.arrivals = [];
  }

  /** Shared time at which a picture was captured. */
  capturedAt(ts) {
    const now = this.sharedNow();
    if (this.origin === null) {
      this.arrivals.push({ ts, arrived: performance.now() });
      if (this.arrivals.length > 400) this.arrivals.shift();
    }
    const guess = this.stamps.add(ts, now) - ARRIVAL_MS;
    if (this.origin !== null) {
      const age = performance.now() - (ts - this.origin);
      this.stats.exact = age > -5 && age < 1000;
      if (this.stats.exact) return now - age;
      this.odd = (this.odd || 0) + 1;
      if (this.odd > 60) { this.odd = 0; this.origin = null; this.calibrate(); }
    }
    return guess;
  }

  async take(frame) {
    try {
      const at = this.capturedAt(frame.timestamp / 1000);
      const [w, h] = fit(frame.displayWidth, frame.displayHeight);
      if (w !== this.stats.width || h !== this.stats.height || this.encoder?.state !== 'configured') await this.openEncoder(w, h);
      if (!this.running) return;
      this.checkBlack(frame);
      if (this.encoder.encodeQueueSize > 4) { this.stats.dropped++; return; }
      const key = this.wantKey || this.sinceKey >= 120;
      this.sinceKey = key ? 1 : this.sinceKey + 1;
      this.wantKey = false;
      this.captured.set(frame.timestamp, at);
      while (this.captured.size > 60) this.captured.delete(this.captured.keys().next().value);
      this.encoder.encode(frame, { keyFrame: key });
    } finally { frame.close(); }
  }

  async openEncoder(width, height) {
    const config = await pickCodec(width, height);
    if (!this.running) return;
    if (this.encoder?.state === 'configured') { await this.encoder.flush().catch(() => {}); this.encoder.close(); }
    this.captured = new Map();
    this.wantKey = true;
    this.sinceKey = 0;
    Object.assign(this.stats, { width, height, codec: config.codec });
    let decoderConfig = null;
    const encoder = new VideoEncoder({
      output: (chunk, meta) => {
        if (!this.running) return;
        const at = this.captured.get(chunk.timestamp);
        if (meta?.decoderConfig) decoderConfig = meta.decoderConfig;
        if (at === undefined || !decoderConfig) return;
        this.stats.bytes += chunk.byteLength;
        this.waiting.push({ chunk, at, config: decoderConfig });
        this.trim();
        this.pump();
      },
      error: (e) => { console.warn('Encoder:', e.message); if (this.encoder === encoder) this.encoder = null; }, // the next picture opens a new one
    });
    encoder.configure(config);
    this.encoder = encoder;
  }

  /** Never more than a few seconds in memory, whatever happens to the clock. */
  trim() {
    const w = this.waiting;
    if (this.stats.bytes < MAX_BYTES && w.at(-1).at - w[0].at < MAX_WAIT_MS) return;
    let cut = w.findIndex((x, i) => i > 0 && x.chunk.type === 'key');
    if (cut < 0) { cut = w.length; this.wantKey = true; }
    for (const x of w.splice(0, cut)) this.stats.bytes -= x.chunk.byteLength;
    this.stats.dropped += cut;
  }

  delay(now) {
    const goal = this.delayMs();
    if (this.held === undefined) this.held = goal;
    else {
      const step = Math.min(200, Math.max(0, now - this.heldAt)) * SLEW;
      this.held += Math.max(-step, Math.min(step, goal - this.held));
    }
    this.heldAt = now;
    this.stats.delayMs = this.held;
    return this.held;
  }

  /** Unpacks what is due soon. */
  pump() {
    if (!this.running) return;
    const now = this.sharedNow();
    const delay = this.delay(now);
    this.dropOld(now - delay);
    while (this.waiting.length && this.waiting[0].at + delay - now < AHEAD_MS && this.ready.length + this.decoding.size < MAX_DECODED) {
      const { chunk, at, config } = this.waiting.shift();
      this.stats.bytes -= chunk.byteLength;
      if (this.decoder?.state !== 'configured' || (chunk.type === 'key' && this.config !== config)) {
        if (chunk.type !== 'key') { this.stats.dropped++; continue; }
        this.openDecoder(config);
      }
      this.decoding.set(chunk.timestamp, at);
      this.fedAt = now;
      try { this.decoder.decode(chunk); } catch { this.decoding.delete(chunk.timestamp); }
    }
    // A still tab sends no more pictures, and some decoders hold on to the last one until another comes.
    if (this.decoding.size && !this.waiting.length && now - this.fedAt > 250 && !this.encoder?.encodeQueueSize && this.decoder?.state === 'configured') {
      this.fedAt = now;
      this.wantKey = true;
      this.decoder.flush().then(() => this.decoding.clear()).catch(() => {});
    }
    this.stats.queued = this.waiting.length + this.decoding.size + this.ready.length;
  }

  openDecoder(config) {
    const old = this.decoder;
    if (old?.state === 'configured') old.flush().catch(() => {}).then(() => { if (old.state !== 'closed') old.close(); });
    else this.decoding.clear();
    const decoder = new VideoDecoder({
      output: (frame) => {
        const at = this.decoding.get(frame.timestamp);
        this.decoding.delete(frame.timestamp);
        if (!this.running || at === undefined) { frame.close(); return; }
        this.ready.push({ frame, at });
        this.ready.sort((a, b) => a.at - b.at);
      },
      error: (e) => { console.warn('Decoder:', e.message); this.decoding.clear(); this.wantKey = true; },
    });
    decoder.configure({ ...config, optimizeForLatency: true });
    this.decoder = decoder;
    this.config = config;
  }

  /** Keeps the newest picture that is due, closes the older ones. */
  dropOld(due) {
    while (this.ready.length > 1 && this.ready[1].at <= due) { this.ready.shift().frame.close(); this.stats.dropped++; }
  }

  draw(now) {
    this.pump();
    this.interval = this.prev ? (this.interval || 16) * 0.95 + Math.min(50, now - this.prev) * 0.05 : 16;
    this.prev = now;
    // What is drawn now appears with the next refresh; half a refresh more or less is the best a screen can do.
    const shows = this.sharedNow() + (now - performance.now()) + this.interval;
    const due = shows - this.held + this.interval / 2;
    this.dropOld(due);
    if (this.ready.length && this.ready[0].at <= due) {
      const { frame, at } = this.ready.shift();
      if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
        this.canvas.width = frame.displayWidth; this.canvas.height = frame.displayHeight;
      }
      this.ctx.drawImage(frame, 0, 0);
      frame.close();
      const late = shows - this.held - at;
      this.stats.lateMs += (late - this.stats.lateMs) * (this.stats.shown ? 0.1 : 1);
      this.stats.shown++;
      this.onshow?.({ at, shows });
    }
    if (this.blackSince) this.stats.black = this.sharedNow() - this.blackSince > BLACK_MS;
  }

  /** Protected sites hand out pure black. A dark scene is hardly ever this black for this long. */
  checkBlack(frame) {
    const now = this.sharedNow();
    if (now - (this.looked || -Infinity) < 500) return;
    this.looked = now;
    this.small.drawImage(frame, 0, 0, 32, 18);
    const { data } = this.small.getImageData(0, 0, 32, 18);
    let lit = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] > 24) lit++;
    if (lit > 6) { this.blackSince = 0; this.stats.black = false; } else this.blackSince ||= now;
  }

  stop() {
    this.running = false;
    clearInterval(this.timer);
    cancelAnimationFrame(this.raf);
    this.reader?.cancel().catch(() => {});
    if (this.element) { this.element.pause(); this.element.srcObject = null; }
    this.track?.stop();
    for (const c of [this.encoder, this.decoder]) if (c && c.state !== 'closed') c.close();
    for (const { frame } of this.ready) frame.close();
    this.ready = []; this.waiting = []; this.decoding.clear();
    Object.assign(this.stats, { queued: 0, bytes: 0 });
  }
}
