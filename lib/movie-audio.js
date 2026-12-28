'use strict';
// Decodes one sound track of a movie with ffmpeg, from any position, as 48 kHz Int16 for the live line.
// Position 0 = the container's start time, as ffprobe reports it; MovieLibrary uses the same zero for the picture.
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { execFile, spawn } = require('child_process');

const RATE = 48000;
const CHUNK = 960; // 20 ms
const PREROLL = 2; // s decoded and thrown away: codecs need a run-up, and containers interleave loosely
const CHANNELS = { stereo: 2, 5.1: 6, 7.1: 8 };
// ffmpeg calls "SL SR" the side variant of 5.1.
const FF_LAYOUT = { stereo: 'stereo', 5.1: '5.1(side)', 7.1: '7.1' };

// Only plain files are ever opened, whatever a file claims to refer to.
const SAFE = ['-protocol_whitelist', 'file'];
const input = (file) => `file:${path.resolve(file)}`;

/** Runs a program without a shell. Resolves with stdout; rejects with a short message. `onChild` allows cancelling. */
function run(cmd, args, { timeout = 60000, onChild } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 }, (e, stdout, stderr) => {
      if (e) reject(new Error(String(stderr).trim().split('\n').pop().slice(0, 300) || `${path.basename(cmd)} failed`));
      else resolve(stdout);
    });
    onChild?.(child);
  });
}

function findTools() {
  const dirs = [...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin'];
  const find = (name) => {
    for (const d of dirs) {
      if (!path.isAbsolute(d)) continue;
      const f = path.join(d, name);
      try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* next */ }
    }
    return null;
  };
  const ffmpeg = find('ffmpeg');
  const ffprobe = find('ffprobe');
  return ffmpeg && ffprobe ? { ffmpeg, ffprobe } : null;
}

async function probeFile(ffprobe, file, opts) {
  const out = await run(ffprobe, ['-v', 'error', ...SAFE, '-of', 'json', '-show_format', '-show_streams', '-i', input(file)], opts);
  const info = JSON.parse(out);
  const start = Number(info.format?.start_time);
  info.origin = Number.isFinite(start) ? start : 0;
  const dur = Number(info.format?.duration);
  // Matroska's duration counts from zero, the others count from the first sample.
  const fromZero = /matroska/.test(info.format?.format_name || '');
  info.duration = Number.isFinite(dur) && dur > 0 ? Math.max(0, dur - (fromZero ? Math.max(0, info.origin) : 0)) : null;
  return info;
}

/** The RoomSync layout that keeps everything a track has. */
function layoutFor(channels) {
  return channels >= 7 ? '7.1' : channels >= 3 ? '5.1' : 'stereo';
}

// Layouts with height speakers, which ffmpeg's own mixer would partly drop. Heights fold into the speaker below them.
const TOPS = {
  TFL: 'FL', TFR: 'FR', TFC: 'FC', TBL: 'BL', TBR: 'BR', TSL: 'SL', TSR: 'SR', FLC: 'FL', FRC: 'FR', WL: 'FL', WR: 'FR',
};
const BIG = {
  '5.1.2': 'FL FR FC LFE SL SR TFL TFR', '5.1.4': 'FL FR FC LFE SL SR TFL TFR TBL TBR',
  '5.1.2(back)': 'FL FR FC LFE BL BR TFL TFR', '5.1.4(back)': 'FL FR FC LFE BL BR TFL TFR TBL TBR',
  '7.1.2': 'FL FR FC LFE BL BR SL SR TFL TFR', '7.1.4': 'FL FR FC LFE BL BR SL SR TFL TFR TBL TBR',
  '9.1.4': 'FL FR FC LFE BL BR FLC FRC SL SR TFL TFR TBL TBR',
  '9.1.6': 'FL FR FC LFE BL BR FLC FRC SL SR TFL TFR TBL TBR TSL TSR',
};

/** A pan filter that folds a layout with heights to 7.1, or null when ffmpeg's mixer handles it. */
function foldHeights(channels, layoutName) {
  if (channels < 8 || /^7\.1(\(.*\))?$|^octagonal$/.test(layoutName || '')) return null;
  let names = (BIG[layoutName] || '').split(' ');
  if (names.length !== channels) names = null;
  if (!names && channels > 8) names = { 10: BIG['7.1.2'], 12: BIG['7.1.4'], 14: BIG['9.1.4'], 16: BIG['9.1.6'] }[channels]?.split(' ');
  if (!names) return null;
  const base = 'FL FR FC LFE BL BR SL SR'.split(' ');
  const out = base.map((o) => {
    const parts = [];
    names.forEach((n, i) => {
      if (n === o) parts.push(`c${i}`);
      else if (TOPS[n] === o) parts.push(`0.7071*c${i}`);
    });
    return `${o}=${parts.join('+') || '0*c0'}`;
  });
  return `pan=7.1|${out.join('|')}`;
}

/** Float32 -> Int16 with a gain that only ever drops where a peak would clip. Looks one 5 ms block ahead, adds no shift. */
class Limiter {
  constructor(channels) {
    this.ch = channels;
    this.n = 240 * channels;
    this.held = null; // block waiting to learn how loud its successor is
    this.heldMax = 1;
    this.gain = 1;    // at the start of the held block
  }

  static target(block) {
    let peak = 0;
    for (let i = 0; i < block.length; i++) { const a = Math.abs(block[i]); if (a > peak) peak = a; }
    return peak > 0.999 && Number.isFinite(peak) ? 0.999 / peak : 1;
  }

  /** block: Float32Array of 240 frames, or shorter for the last; null flushes. Returns Int16 Buffer or null. */
  push(block) {
    const next = block ? Limiter.target(block) : 1;
    const out = this.held && this.render(this.held, this.heldMax, next);
    if (!out) this.gain = next;
    this.held = block;
    this.heldMax = next;
    return out;
  }

  render(x, max, next) {
    const { ch } = this;
    const frames = x.length / ch;
    const from = this.gain;
    const to = Math.min(max, next, from + 0.01); // recovers over about half a second
    const b = Buffer.allocUnsafe(x.length * 2);
    const y = new Int16Array(b.buffer, b.byteOffset, x.length);
    for (let i = 0, k = 0; i < frames; i++) {
      const g = (from + (to - from) * (i / frames)) * 32767;
      for (let c = 0; c < ch; c++, k++) {
        const v = x[k] * g;
        y[k] = v > 32767 ? 32767 : v < -32768 ? -32768 : Math.round(v) || 0;
      }
    }
    this.gain = to;
    return b;
  }
}

/**
 * Events: 'pcm' (Buffer Int16 interleaved, firstSample), 'end', 'error' (Error).
 * 20 ms per 'pcm'; sample n is position startAt + n/48000. Sound that starts late or ends early is filled with silence,
 * so 'end' is the end of the movie. pause()/resume() for backpressure; after pause() nothing more is emitted.
 */
class MovieAudio extends EventEmitter {
  /** track: ffmpeg stream index, as in Movie.audio[].index. night: gentle compression so that dialogue stays clear when quiet. */
  constructor({ ffmpeg, ffprobe, file, track, startAt = 0, layout = 'stereo', night = false }) {
    super();
    if (!CHANNELS[layout]) throw new Error(`Unknown layout ${layout}`);
    Object.assign(this, { ffmpeg, file, track, layout, night });
    this.ffprobe = ffprobe || path.join(path.dirname(ffmpeg), 'ffprobe');
    if (!ffprobe && !fs.existsSync(this.ffprobe)) this.ffprobe = findTools()?.ffprobe || this.ffprobe;
    this.startAt = Math.max(0, Number(startAt) || 0);
    this.channels = CHANNELS[layout];
    this.sent = 0;
    this.paused = false;
    this.raw = [];
    this.rawBytes = 0;
    this.out = [];
    this.outBytes = 0;
    this.limiter = new Limiter(this.channels);
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.begin().catch((e) => this.fail(e));
  }

  async begin() {
    const info = await probeFile(this.ffprobe, this.file, { onChild: (c) => { this.child = c; } });
    if (this.stopped) return;
    const stream = info.streams?.find((s) => s.index === this.track && s.codec_type === 'audio');
    if (!stream) throw new Error('This movie does not have that sound track.');
    this.total = info.duration === null ? null : Math.max(0, Math.round((info.duration - this.startAt) * RATE));
    this.child = spawn(this.ffmpeg, this.args(info, stream), { stdio: ['ignore', 'pipe', 'pipe'] });
    let errors = '';
    this.child.stderr.on('data', (d) => { errors = (errors + d).slice(-2000); });
    this.child.on('error', (e) => this.fail(e));
    this.child.stdout.on('data', (d) => this.take(d));
    this.child.on('close', (code) => {
      if (this.stopped) return;
      if (code !== 0 && !this.sent && !this.rawBytes && !this.outBytes) {
        this.fail(new Error(errors.trim().split('\n').pop() || 'ffmpeg could not decode the sound.'));
        return;
      }
      this.closed = true;
      this.pump();
    });
    if (this.paused) this.child.stdout.pause();
  }

  args(info, stream) {
    const at = info.origin + this.startAt;
    const filters = [];
    const fold = foldHeights(stream.channels, stream.channel_layout);
    if (fold) filters.push(`aformat=sample_fmts=flt,${fold}`);
    // Float all the way: ffmpeg would otherwise turn the whole track down to make room for a downmix.
    // Two steps, because first_pts miscounts when the same step also changes the rate.
    filters.push(`aresample=${RATE}:out_sample_fmt=flt`, `aresample=${RATE}:async=1:min_hard_comp=0.008:first_pts=${Math.round(at * RATE)}`
      + `:out_sample_fmt=flt:out_chlayout=${FF_LAYOUT[this.layout]}`);
    if (this.night) filters.push('acompressor=threshold=0.08:ratio=2.5:attack=15:release=300:makeup=1.8:link=maximum');
    return ['-nostdin', '-v', 'error', ...SAFE,
      // Dolby's built-in volume compression would change the mix.
      ...(/^e?ac3$/.test(stream.codec_name) ? ['-drc_scale', '0'] : []),
      '-copyts', '-noaccurate_seek',
      ...(this.startAt > PREROLL ? ['-seek_timestamp', '1', '-ss', (at - PREROLL).toFixed(6)] : []),
      '-i', input(this.file), '-map', `0:${stream.index}`, '-vn', '-sn', '-dn',
      '-af', filters.join(','), '-ar', String(RATE), '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1'];
  }

  take(d) {
    if (this.stopped) return;
    this.raw.push(d);
    this.rawBytes += d.length;
    this.pump();
  }

  /** Next limiter block of up to 240 frames, or null when more data is needed. */
  block() {
    const want = 240 * this.channels * 4;
    if (this.rawBytes < want && !this.closed) return null;
    let b = this.raw.length === 1 ? this.raw[0] : Buffer.concat(this.raw);
    const n = Math.min(want, b.length - (b.length % (this.channels * 4)));
    if (!n) return null;
    const f = new Float32Array(n / 4);
    Buffer.from(f.buffer).set(b.subarray(0, n));
    b = b.subarray(n);
    this.raw = b.length ? [b] : [];
    this.rawBytes = b.length;
    return f;
  }

  pump() {
    if (this.pumping) return; // a listener may call resume() from inside 'pcm'
    this.pumping = true;
    const frame = this.channels * 2;
    while (!this.paused && !this.stopped) {
      const left = this.total === null ? Infinity : this.total - this.sent;
      if (left <= 0) { this.finish(); break; }
      const need = Math.min(CHUNK, left) * frame;
      if (this.outBytes >= need || (this.flushed && this.outBytes)) {
        const all = this.out.length === 1 ? this.out[0] : Buffer.concat(this.out);
        const pcm = all.subarray(0, need);
        this.out = all.length > need ? [all.subarray(need)] : [];
        this.outBytes = all.length - pcm.length;
        const first = this.sent;
        this.sent += pcm.length / frame;
        this.emit('pcm', pcm, first);
        continue;
      }
      if (this.flushed) {
        if (left === Infinity) { this.finish(); break; }
        this.out = [Buffer.alloc(need)];
        this.outBytes = need;
        continue;
      }
      const b = this.block();
      if (!b && !this.closed) break;
      if (!b) this.flushed = true;
      const y = this.limiter.push(b);
      if (y) { this.out.push(y); this.outBytes += y.length; }
    }
    this.pumping = false;
  }

  finish() {
    this.stop();
    this.emit('end');
  }

  fail(e) {
    if (this.stopped) return;
    this.stop();
    this.emit('error', e);
  }

  pause() {
    this.paused = true;
    this.child?.stdout?.pause();
  }

  resume() {
    if (!this.paused || this.stopped) return;
    this.paused = false;
    this.pump();
    if (!this.paused) this.child?.stdout?.resume();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.child?.kill('SIGKILL');
    this.raw = [];
    this.out = [];
  }
}

module.exports = { MovieAudio, Limiter, foldHeights, layoutFor, findTools, probeFile, run, input, SAFE, CHANNELS };
