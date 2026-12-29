'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const TYPES = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.flac': 'audio/flac',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.aiff': 'audio/aiff', '.aif': 'audio/aiff',
};
const extOf = (n) => path.extname(n).toLowerCase();
/** 2 before 10, and a before B; an iPhone host has no language tables that would do this. */
function byTitle(a, b) {
  const parts = (s) => s.toLowerCase().match(/\d+|\D+/g) || [];
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < x.length && i < y.length; i++) {
    if (x[i] === y[i]) continue;
    const [m, n] = [Number(x[i]), Number(y[i])];
    if (m !== n && Number.isFinite(m) && Number.isFinite(n)) return m - n;
    const d = x[i].localeCompare(y[i], 'en');
    if (d) return d;
  }
  return x.length - y.length;
}
const isAudio = (n) => Object.hasOwn(TYPES, extOf(n));

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** The music folder: scanning, watching, uploads. Calls onChange when the list changes. */
class Library {
  constructor(dir, { maxUpload = 500 * 1024 * 1024, onChange = () => {} } = {}) {
    this.dir = dir;
    this.maxUpload = maxUpload;
    this.onChange = onChange;
    this.tracks = [];
    this.unsettled = new Map(); // files still being copied in: name -> last seen size
  }

  async start() {
    for (const n of await fsp.readdir(this.dir)) {
      if (/^\.(upload|gen)-.*\.part$/.test(n)) await fsp.rm(path.join(this.dir, n), { force: true });
    }
    await this.scan(true);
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
  }

  scanSoon(ms = 400) {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.scan().catch(() => {}), ms);
  }

  /** `trust`: a name (or true for all) to list at once, without waiting for the size to settle. */
  async scan(trust) {
    // One scan at a time, so an older result can't overwrite a newer one.
    const run = (this.scanning || Promise.resolve()).then(() => this.scanNow(trust));
    this.scanning = run.catch(() => {});
    return run;
  }

  async scanNow(trust) {
    const found = [];
    const unsettled = new Map();
    const current = new Map(this.tracks.map((t) => [t.id, t.size]));
    for (const id of await fsp.readdir(this.dir)) {
      if (id.startsWith('.') || !isAudio(id)) continue;
      let st;
      try { st = await fsp.stat(path.join(this.dir, id)); } catch { continue; }
      if (!st.isFile() || !st.size) continue;
      const settled = trust === true || trust === id || current.get(id) === st.size || this.unsettled.get(id) === st.size;
      if (settled) found.push({ id, title: path.basename(id, path.extname(id)), size: st.size });
      else unsettled.set(id, st.size);
    }
    this.unsettled = unsettled;
    if (unsettled.size) this.scanSoon(700);
    found.sort((a, b) => byTitle(a.title, b.title) || (a.id < b.id ? -1 : 1));
    if (JSON.stringify(found) !== JSON.stringify(this.tracks)) {
      this.tracks = found;
      this.onChange();
    }
  }

  get(id) { return this.tracks.find((t) => t.id === id); }

  /** Only names that are in the scanned list ever become a path. */
  file(id) {
    return this.get(id) && { path: path.join(this.dir, id), type: TYPES[extOf(id)] };
  }

  checkName(raw) {
    const name = String(raw || '').normalize('NFC').trim();
    if (!name) throw new HttpError(400, 'The file needs a name.');
    if (/[/\\\x00-\x1f\x7f]/.test(name) || name.startsWith('.')) throw new HttpError(400, 'That file name is not allowed.');
    if (Buffer.byteLength(name) > 200) throw new HttpError(400, 'That file name is too long.');
    if (!isAudio(name)) throw new HttpError(415, `Only audio files can be added (${Object.keys(TYPES).map((e) => e.slice(1)).join(', ')}).`);
    return name;
  }

  async upload(rawName, req) {
    const name = this.checkName(rawName);
    const tooBig = () => new HttpError(413, `That file is too big (limit ${Math.round(this.maxUpload / 1048576)} MB).`);
    if (Number(req.headers['content-length']) > this.maxUpload) throw tooBig();
    const tmp = path.join(this.dir, `.upload-${crypto.randomBytes(8).toString('hex')}.part`);
    const max = this.maxUpload;
    let size = 0;
    const limit = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        if (size > max) cb(tooBig());
        else cb(null, chunk);
      },
    });
    let id = name;
    try {
      // Not destroying req on failure lets us still send the error reply.
      const src = req.iterator({ destroyOnReturn: false });
      await pipeline(src, limit, fs.createWriteStream(tmp, { flags: 'wx' }));
      if (!req.complete) throw new HttpError(400, 'The upload was interrupted.');
      if (!size) throw new HttpError(400, 'That file is empty.');
      // Check and rename run in one tick, so two uploads can't pick the same name.
      const ext = path.extname(name);
      for (let n = 2; fs.existsSync(path.join(this.dir, id)); n++) id = `${path.basename(name, ext)} (${n})${ext}`;
      fs.renameSync(tmp, path.join(this.dir, id));
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      throw e;
    }
    await this.scan(id);
    return id;
  }
}

module.exports = { Library, HttpError };
