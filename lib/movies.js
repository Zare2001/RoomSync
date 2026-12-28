'use strict';
// The movie folder: what is in it, what Chrome can show as it is, and a copy that it can show for the rest.
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const { Transform, pipeline: pipe } = require('stream');
const { pipeline } = require('stream/promises');
const { HttpError } = require('./library');
const { findTools, probeFile, run, input, SAFE, layoutFor } = require('./movie-audio');

const EXTENSIONS = ['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.ts', '.m2ts', '.mts', '.mpg', '.mpeg', '.vob', '.wmv', '.flv', '.ogv', '.3gp'];
const TEXT_SUBS = ['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text', 'subviewer', 'microdvd'];
const GB = 1024 ** 3;
const MAX_UPLOAD = 60 * GB;
const SPARE = 2 * GB; // never fill the Mac's disk to the brim
const CACHE_VERSION = 1;
const isMovie = (n) => EXTENSIONS.includes(path.extname(n).toLowerCase());
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);

function keyOf(id, st) {
  return crypto.createHash('sha1').update(`${CACHE_VERSION}|${id}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 24);
}

/** Can the picture be copied, or must it be converted? */
function canCopy(v) {
  if (v.codec_name === 'h264') return /^yuvj?420p$/.test(v.pix_fmt || '') && !/High 10|4:2:2|4:4:4/.test(v.profile || '');
  if (v.codec_name === 'hevc') return /^yuvj?420p(10le)?$/.test(v.pix_fmt || '');
  return v.codec_name === 'vp9' || v.codec_name === 'av1';
}

/** Can Chrome on a Mac play the file as it is? */
function canPlay(info, v, ext) {
  const format = info.format.format_name || '';
  // Chrome counts from zero, not from the first picture. A file that starts late has a confusing duration there.
  if (!canCopy(v) || Math.abs(info.origin) > 0.5) return false;
  if (/mp4/.test(format)) return v.codec_name !== 'hevc' || v.codec_tag_string === 'hvc1';
  return /webm/.test(format) && ext === '.webm' && ['vp9', 'av1'].includes(v.codec_name);
}

async function freeSpace(dir) {
  if (!fsp.statfs) return Infinity; // Node before 18.15
  try { const s = await fsp.statfs(dir); return s.bavail * s.bsize; } catch { return Infinity; }
}

/** First packets of the picture: [{pts, key, pos}]. `plain`: without ffmpeg's rewriting of MP4 edit lists. */
async function firstPackets(ffprobe, file, index, plain, opts) {
  const out = await run(ffprobe, ['-v', 'error', ...SAFE, ...(plain ? ['-advanced_editlist', '0'] : []), '-select_streams', String(index),
    '-read_intervals', '%+#300', '-show_entries', 'packet=pts_time,dts_time,flags,pos', '-of', 'json', '-i', input(file)], opts);
  return (JSON.parse(out).packets || []).map((p) => ({ pts: num(p.pts_time) ?? num(p.dts_time), key: /K/.test(p.flags), pos: p.pos }))
    .filter((p) => p.pts !== null);
}

class MovieLibrary {
  static tools() { return findTools(); }

  constructor({ dir, cacheDir, tools = findTools(), onChange = () => {}, maxUpload = MAX_UPLOAD }) {
    this.dir = path.resolve(dir);
    this.cacheDir = path.resolve(cacheDir);
    this.tools = tools;
    this.onChange = onChange;
    this.maxUpload = maxUpload;
    this.items = new Map(); // id -> {movie, key, info, ...}
    this.unsettled = new Map();
    this.jobs = [];
    this.start().catch((e) => console.error('The movies folder cannot be read:', e.message));
  }

  /** Runs by itself; await it to know that the folder has been read once. */
  start() { return this.starting ||= this.open(); }

  async open() {
    await fsp.mkdir(this.dir, { recursive: true });
    await fsp.mkdir(this.cacheDir, { recursive: true });
    for (const n of await fsp.readdir(this.dir)) {
      if (/^\.upload-.*\.part$/.test(n)) await fsp.rm(path.join(this.dir, n), { force: true });
    }
    await this.scan(true);
    if (this.closed) return;
    try {
      this.watcher = fs.watch(this.dir, () => this.scanSoon());
      this.watcher.on('error', () => {});
    } catch { /* the interval below still finds new files */ }
    this.interval = setInterval(() => this.scanSoon(0), 10000);
    this.interval.unref();
  }

  close() {
    this.closed = true;
    this.watcher?.close();
    clearInterval(this.interval);
    clearTimeout(this.timer);
    this.child?.kill('SIGKILL');
    for (const j of this.jobs.splice(0)) j.reject(new Error('RoomSync is closing.'));
  }

  list() { return [...this.items.values()].map((i) => i.movie); }

  /** Names may arrive in another Unicode form than the disk uses. Only scanned names ever become a path. */
  item(id) {
    const direct = this.items.get(id);
    if (direct || typeof id !== 'string') return direct;
    for (const [k, v] of this.items) if (k.normalize('NFC') === id.normalize('NFC')) return v;
    return undefined;
  }

  get(id) { return this.item(id)?.movie; }

  /** The original file, for MovieAudio. */
  file(id) { return this.item(id)?.file; }

  changed() { if (!this.closed) this.onChange(); }

  scanSoon(ms = 500) {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.scan().catch(() => {}), ms);
    this.timer.unref();
  }

  scan(trust) {
    const p = (this.scanning || Promise.resolve()).then(() => this.scanNow(trust));
    this.scanning = p.catch(() => {});
    return p;
  }

  async scanNow(trust) {
    const found = new Map();
    const unsettled = new Map();
    let dirty = false;
    for (const id of await fsp.readdir(this.dir)) {
      if (id.startsWith('.') || !isMovie(id)) continue;
      const file = path.join(this.dir, id);
      let st;
      try { st = await fsp.stat(file); } catch { continue; }
      if (!st.isFile() || !st.size) continue;
      const key = keyOf(id, st);
      const old = this.items.get(id);
      if (old?.key === key) { found.set(id, old); continue; }
      // A file that is still being copied in keeps changing.
      const settled = trust === id || this.unsettled.get(id) === key || (trust === true && Date.now() - st.mtimeMs > 5000);
      if (!settled) { unsettled.set(id, key); continue; }
      const movie = {
        id, title: path.basename(id, path.extname(id)), size: st.size, duration: null, video: null, audio: [], subs: [],
        state: 'new', progress: 0, message: '',
      };
      found.set(id, { id, key, file, movie });
      dirty = true;
    }
    if (this.closed) return;
    this.unsettled = unsettled;
    if (unsettled.size) this.scanSoon(1500);
    for (const [id, old] of this.items) {
      if (found.get(id) === old) continue;
      dirty = true;
      old.gone = true;
      if (this.working === old) this.child?.kill('SIGKILL');
    }
    this.items = new Map([...found].sort(([a, x], [b, y]) => x.movie.title.localeCompare(y.movie.title, 'en', { numeric: true }) || (a < b ? -1 : 1)));
    await this.cleanCache();
    if (!this.tools) for (const i of this.items.values()) Object.assign(i.movie, { state: 'error', message: 'ffmpeg is not installed.' });
    else for (const i of this.items.values()) if (!i.probed) { i.probed = true; this.probe(i).catch(() => {}); }
    if (dirty) this.changed();
  }

  async cleanCache() {
    const keys = new Set([...this.items.values()].map((i) => i.key));
    for (const n of await fsp.readdir(this.cacheDir).catch(() => [])) {
      const m = /^([0-9a-f]{24})\./.exec(n);
      if (m && (!keys.has(m[1]) || (n.endsWith('.part') && this.working?.key !== m[1]))) await fsp.rm(path.join(this.cacheDir, n), { force: true });
    }
  }

  /** One heavy job at a time; what somebody waits for goes first. */
  enqueue(item, urgent, fn) {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new Error('RoomSync is closing.')); return; }
      const job = { item, urgent, fn, resolve, reject };
      const at = urgent ? this.jobs.findIndex((j) => !j.urgent) : -1;
      if (at < 0) this.jobs.push(job); else this.jobs.splice(at, 0, job);
      this.next();
    });
  }

  async next() {
    if (this.working || !this.jobs.length || this.closed) return;
    const job = this.jobs.shift();
    this.working = job.item;
    try {
      if (job.item.gone) throw new Error('That movie is no longer in the folder.');
      job.resolve(await job.fn());
    } catch (e) { job.reject(job.item.gone ? new Error('That movie is no longer in the folder.') : e); }
    this.child = null;
    this.working = null;
    this.next();
  }

  cache(item, suffix) { return path.join(this.cacheDir, `${item.key}.${suffix}`); }

  probe(item, urgent = false) {
    item.probing ||= this.enqueue(item, urgent, () => this.probeNow(item)).catch((e) => {
      item.probing = null;
      if (!item.gone && !this.closed) {
        Object.assign(item.movie, { state: 'error', message: `This file could not be read: ${e.message}` });
        this.changed();
      }
      throw e;
    });
    return item.probing;
  }

  async probeNow(item) {
    const opts = { onChild: (c) => { this.child = c; } };
    const cached = this.cache(item, 'json');
    let data;
    try { data = JSON.parse(await fsp.readFile(cached, 'utf8')); } catch { /* first time */ }
    if (!data) {
      data = await this.examine(item, opts);
      await fsp.writeFile(`${cached}.part`, JSON.stringify(data));
      await fsp.rename(`${cached}.part`, cached);
    }
    item.data = data;
    Object.assign(item.movie, data.movie, { message: data.warning || '' });
    const have = (f) => fs.existsSync(f);
    const subsDone = data.movie.subs.every((s) => !s.text) || have(this.cache(item, 'subs'));
    item.movie.state = subsDone && (data.direct || (data.prepared && have(this.cache(item, 'mp4')))) ? 'ready' : 'new';
    item.movie.progress = item.movie.state === 'ready' ? 1 : 0;
    item.movie.videoOffset = this.offset(data);
    this.changed();
  }

  /** Movie position = video.currentTime + this. */
  offset(d) { return d.direct ? d.directOffset : d.prepared ? d.prepared.offset : 0; }

  async examine(item, opts) {
    const { ffprobe } = this.tools;
    const info = await probeFile(ffprobe, item.file, opts);
    const streams = info.streams || [];
    const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
    if (!v) throw new Error('there is no picture in it.');
    const mov = /mp4/.test(info.format.format_name);
    const plain = await firstPackets(ffprobe, item.file, v.index, mov, opts);
    const first = plain.find((p) => p.key) || plain[0];
    if (!first) throw new Error('its picture is empty.');
    // ffmpeg and Chrome start an MP4 that was cut between two pictures at the next picture, up to a picture early.
    let early = 0;
    if (mov) {
      const same = (await firstPackets(ffprobe, item.file, v.index, false, opts)).find((p) => p.pos === first.pos);
      if (same) early = first.pts - same.pts;
      if (Math.abs(early) < 0.0015 || Math.abs(early) > 0.2) early = 0; // rounding / a real edit
    }
    const direct = canPlay(info, v, path.extname(item.file).toLowerCase());
    const tag = (s, k) => s.tags?.[k] || s.tags?.[k.toUpperCase()] || '';
    const dolby = v.side_data_list?.find((s) => s.dv_profile !== undefined);
    return {
      direct,
      directOffset: early - info.origin,
      firstPicture: first.pts,
      origin: info.origin,
      copy: canCopy(v),
      mov,
      format: info.format.format_name,
      videoIndex: v.index,
      fps: (() => { const [a, b] = String(v.avg_frame_rate || '').split('/').map(Number); return a > 0 && b > 0 ? a / b : 60; })(),
      warning: dolby?.dv_profile === 5 ? 'This Dolby Vision file may show wrong colours. A normal HDR or SDR version will look right.' : '',
      movie: {
        duration: info.duration,
        video: { codec: v.codec_name, w: v.width, h: v.height },
        audio: streams.filter((s) => s.codec_type === 'audio' && s.channels).map((s) => ({
          index: s.index, lang: tag(s, 'language'), title: tag(s, 'title'), codec: s.codec_name, channels: s.channels,
          layout: layoutFor(s.channels), atmos: /atmos|joc/i.test(s.profile || ''),
        })),
        subs: streams.filter((s) => s.codec_type === 'subtitle').map((s) => ({
          index: s.index, lang: tag(s, 'language'), title: tag(s, 'title'), text: TEXT_SUBS.includes(s.codec_name),
        })),
      },
    };
  }

  /** -> {file, videoPath, type, duration, videoOffset, direct}. Safe to call often. */
  prepare(id) {
    const item = this.item(id);
    if (!item) return Promise.reject(new Error('That movie is no longer in the folder.'));
    if (!this.tools) return Promise.reject(new Error('ffmpeg is not installed.'));
    item.preparing ||= this.prepareItem(item).finally(() => { item.preparing = null; });
    return item.preparing;
  }

  async prepareItem(item) {
    if (!item.data) {
      // Jump the queue if the look into this file is still waiting its turn.
      const waiting = this.jobs.findIndex((j) => j.item === item);
      if (waiting > 0) this.jobs.unshift(...this.jobs.splice(waiting, 1));
      await this.probe(item, true);
    }
    if (item.movie.state !== 'ready') {
      Object.assign(item.movie, { state: 'preparing', progress: 0, message: '' });
      this.changed();
      try {
        await this.enqueue(item, true, () => this.convert(item));
        Object.assign(item.movie, { state: 'ready', progress: 1, message: item.data.warning || '', videoOffset: this.offset(item.data) });
        this.changed();
      } catch (e) {
        if (!item.gone && !this.closed) { Object.assign(item.movie, { state: 'error', message: e.message }); this.changed(); }
        throw e;
      }
    }
    return { file: item.file, ...this.video(item), duration: item.movie.duration, videoOffset: item.movie.videoOffset, direct: item.data.direct };
  }

  video(item) {
    if (!item.data.direct) return { videoPath: this.cache(item, 'mp4'), type: 'video/mp4' };
    return { videoPath: item.file, type: /webm/.test(item.data.format) ? 'video/webm' : 'video/mp4' };
  }

  async convert(item) {
    const d = item.data;
    const subs = d.movie.subs.filter((s) => s.text);
    const needVideo = !d.direct && !(d.prepared && fs.existsSync(this.cache(item, 'mp4')));
    const seconds = d.movie.duration || 0;
    // High rate for a conversion: it is watched on a big monitor.
    const bitrate = Math.round(Math.min(40e6, Math.max(4e6, (d.movie.video.w * d.movie.video.h * Math.min(60, d.fps)) * 0.12)));
    if (needVideo) {
      const need = d.copy ? item.movie.size : Math.max(item.movie.size / 2, (bitrate * seconds) / 8 * 1.2);
      const free = await freeSpace(this.cacheDir);
      if (free < need + SPARE) {
        throw new Error(`Not enough free space on this Mac: this movie needs ${Math.ceil((need + SPARE) / GB)} GB, and ${Math.floor(free / GB)} GB is free.`);
      }
    }
    const mp4 = this.cache(item, 'mp4');
    const part = `${mp4}.part`;
    const subFile = (s) => this.cache(item, `s${s.index}.vtt`);
    // Room for the index at the front of the file, so that it need not be written twice.
    const index = Math.ceil(2 * 1024 * 1024 + (seconds || 4 * 3600) * Math.max(d.fps, 25) * 40);

    const attempt = (withSubs, reserve, encoder) => {
      const args = ['-nostdin', '-v', 'error', '-y', '-progress', 'pipe:1', ...SAFE, '-copyts',
        ...(d.mov ? ['-advanced_editlist', '0'] : []), ...(/avi/.test(d.format) ? ['-fflags', '+genpts'] : []), '-i', input(item.file)];
      if (needVideo) {
        args.push('-map', `0:${d.videoIndex}`, '-an', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1');
        if (d.copy) args.push('-c:v', 'copy', ...(d.movie.video.codec === 'hevc' ? ['-tag:v', 'hvc1'] : []));
        else {
          args.push('-vf', 'yadif=deint=interlaced,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p', '-fps_mode', 'passthrough', '-c:v', encoder,
            '-b:v', String(bitrate), '-g', '60', ...(encoder === 'libx264' ? ['-preset', 'veryfast'] : ['-allow_sw', '1']));
        }
        // The first picture goes to 0, whatever the original's clock says.
        args.push('-output_ts_offset', (-d.firstPicture).toFixed(6), '-video_track_timescale', '90000',
          ...(reserve ? ['-moov_size', String(index)] : ['-movflags', '+faststart']), '-f', 'mp4', input(part));
      }
      if (withSubs) for (const s of subs) args.push('-map', `0:${s.index}`, '-c:s', 'webvtt', '-output_ts_offset', (-d.origin).toFixed(6), '-f', 'webvtt', input(`${subFile(s)}.part`));
      return this.ffmpeg(item, args, seconds);
    };

    let encoder = 'libx264';
    if (needVideo && !d.copy) {
      const list = await run(this.tools.ffmpeg, ['-hide_banner', '-encoders'], { onChild: (c) => { this.child = c; } });
      if (/h264_videotoolbox/.test(list)) encoder = 'h264_videotoolbox';
    }
    const tries = [[subs.length > 0, true]];
    if (needVideo) { if (subs.length) tries.push([false, true]); tries.push([false, false]); }
    let gotSubs = false;
    try {
      for (let i = 0; i < tries.length; i++) {
        try {
          await attempt(...tries[i], encoder);
          [gotSubs] = tries[i];
          break;
        } catch (e) {
          if (this.closed || item.gone || e.full) throw e;
          if (i === tries.length - 1) {
            if (needVideo) throw new Error(`This movie could not be converted: ${e.message}`);
            break; // the picture is fine, only the subtitles are not
          }
        }
      }
      if (needVideo) {
        const pk = await firstPackets(this.tools.ffprobe, part, 0, false, { onChild: (c) => { this.child = c; } });
        const first = pk.find((p) => p.key);
        if (!first) throw new Error('This movie could not be converted: the result is empty.');
        d.prepared = { offset: d.firstPicture - d.origin - first.pts };
        await fsp.rename(part, mp4);
      }
      for (const s of subs) {
        if (gotSubs) await fsp.rename(`${subFile(s)}.part`, subFile(s)).catch(() => { s.text = false; });
        else s.text = false; // offer only what can be shown
      }
      item.movie.subs = d.movie.subs;
      await fsp.writeFile(this.cache(item, 'subs'), '');
      await fsp.writeFile(this.cache(item, 'json'), JSON.stringify(d));
    } catch (e) {
      for (const n of await fsp.readdir(this.cacheDir).catch(() => [])) {
        if (n.startsWith(item.key) && n.endsWith('.part')) await fsp.rm(path.join(this.cacheDir, n), { force: true });
      }
      throw e;
    }
  }

  ffmpeg(item, args, seconds) {
    return new Promise((resolve, reject) => {
      const child = this.child = spawn(this.tools.ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let errors = '';
      let line = '';
      child.stderr.on('data', (x) => { errors = (errors + x).slice(-2000); });
      child.stdout.on('data', (x) => {
        line = (line + x).slice(-2000);
        const m = [...line.matchAll(/out_time_us=(\d+)/g)].pop();
        if (!m || !seconds) return;
        const p = Math.min(0.99, m[1] / 1e6 / seconds);
        if (p - item.movie.progress >= 0.01) { item.movie.progress = p; this.changed(); }
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) { resolve(); return; }
        const full = /No space left/i.test(errors);
        reject(Object.assign(new Error(full ? 'The disk of this Mac is full.' : errors.trim().split('\n').pop()?.slice(0, 300) || 'ffmpeg stopped'), { full }));
      });
    });
  }

  /** For GET /movie: only what is ready. */
  videoFile(id) {
    const item = this.item(id);
    return item?.data && item.movie.state === 'ready' ? { ...this.video(item), etag: `"${item.key}"` } : null;
  }

  subFile(id, index) {
    const item = this.item(id);
    return item?.data?.movie.subs.some((s) => s.index === index && s.text) ? { path: this.cache(item, `s${index}.vtt`), etag: `"${item.key}-${index}"` } : null;
  }

  checkName(raw) {
    const name = String(raw || '').normalize('NFC').trim();
    if (!name) throw new HttpError(400, 'The file needs a name.');
    if (/[/\\\x00-\x1f\x7f]/.test(name) || name.startsWith('.')) throw new HttpError(400, 'That file name is not allowed.');
    if (Buffer.byteLength(name) > 200) throw new HttpError(400, 'That file name is too long.');
    if (!isMovie(name)) throw new HttpError(415, `Only movie files can be added (${EXTENSIONS.map((e) => e.slice(1)).join(', ')}).`);
    return name;
  }

  async upload(rawName, req) {
    const name = this.checkName(rawName);
    const max = this.maxUpload;
    const tooBig = () => new HttpError(413, `That file is too big (limit ${Math.round(max / GB)} GB).`);
    const length = Number(req.headers['content-length']) || 0;
    if (length > max) throw tooBig();
    if (await freeSpace(this.dir) < length + SPARE) throw new HttpError(507, 'There is not enough free space on the host Mac for this movie.');
    const tmp = path.join(this.dir, `.upload-${crypto.randomBytes(8).toString('hex')}.part`);
    let size = 0;
    const limit = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        if (size > max) cb(tooBig()); else cb(null, chunk);
      },
    });
    const taken = (f) => { try { fs.lstatSync(path.join(this.dir, f)); return true; } catch { return false; } };
    let id = name;
    try {
      // Not destroying req on failure lets us still send the error reply.
      await pipeline(req.iterator({ destroyOnReturn: false }), limit, fs.createWriteStream(tmp, { flags: 'wx' }));
      if (!req.complete) throw new HttpError(400, 'The upload was interrupted.');
      if (!size) throw new HttpError(400, 'That file is empty.');
      const ext = path.extname(name);
      for (let n = 2; taken(id); n++) id = `${path.basename(name, ext)} (${n})${ext}`;
      fs.renameSync(tmp, path.join(this.dir, id));
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      if (e.code === 'ENOSPC') throw new HttpError(507, 'The disk of the host Mac is full.');
      throw e;
    }
    await this.scan(id);
    return id;
  }
}

async function sendFile(req, res, file, headers) {
  const fh = await fsp.open(file, 'r').catch(() => { throw new HttpError(404, 'Not found'); });
  try {
    const { size } = await fh.stat();
    let start = 0;
    let end = size - 1;
    let status = 200;
    const h = { 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache', ...headers };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    const changed = req.headers['if-range'] && req.headers['if-range'] !== h.ETag;
    if (m && (m[1] || m[2]) && !changed) {
      if (m[1]) {
        start = Number(m[1]);
        if (m[2]) end = Math.min(end, Number(m[2]));
      } else start = Math.max(0, size - Number(m[2]));
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        res.end();
        return;
      }
      status = 206;
      h['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    h['Content-Length'] = end - start + 1;
    res.writeHead(status, h);
    if (req.method === 'HEAD' || end < start) { res.end(); return; }
    // Chrome drops these requests whenever it seeks, so a broken pipe is normal.
    await new Promise((resolve) => { pipe(fh.createReadStream({ start, end, autoClose: false, highWaterMark: 512 * 1024 }), res, resolve); });
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * GET /movie/<id>, GET /movie-sub/<id>/<index>.vtt, PUT /api/movie?name=. Resolves true when it answered.
 * The caller checks the Origin of a PUT first. `library` may be null when there is none.
 */
async function handleMovieHttp(req, res, url, library) {
  const u = typeof url === 'string' ? new URL(url, 'https://localhost') : url;
  const put = u.pathname === '/api/movie';
  const get = /^\/movie\/([^/]+)$/.exec(u.pathname);
  const sub = /^\/movie-sub\/([^/]+)\/(\d{1,4})\.vtt$/.exec(u.pathname);
  if (!put && !get && !sub) return false;
  try {
    if (!library) throw new HttpError(404, 'Movies are not available.');
    if (put) {
      if (req.method !== 'PUT') throw new HttpError(405, 'Use PUT');
      const id = await library.upload(u.searchParams.get('name'), req);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ id }));
      return true;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    let id;
    try { id = decodeURIComponent((get || sub)[1]); } catch { throw new HttpError(400, 'Bad address'); }
    const f = get ? library.videoFile(id) : library.subFile(id, Number(sub[2]));
    if (!f) throw new HttpError(404, 'Not found');
    await sendFile(req, res, get ? f.videoPath : f.path, { 'Content-Type': get ? f.type : 'text/vtt; charset=utf-8', ETag: f.etag });
  } catch (e) {
    const status = e.status || 500;
    if (status === 500 && !req.destroyed && e.code !== 'ECONNRESET') console.error('Movie request failed:', e.message);
    if (res.headersSent || res.destroyed) { res.destroy(); return true; }
    if (!req.complete) {
      // Swallow the rest for a moment so the browser reads our answer, then hang up.
      res.setHeader('Connection', 'close');
      req.on('error', () => {});
      req.resume();
      const { socket } = req;
      setTimeout(() => socket.destroy(), 3000).unref();
    }
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: status === 500 ? 'Something went wrong on the server.' : e.message }));
  }
  return true;
}

module.exports = { MovieLibrary, handleMovieHttp, EXTENSIONS, canPlay, canCopy };
