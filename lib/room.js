'use strict';
// All shared state and rules. Knows nothing about sockets: a "client" is {send(text), device}.
const { performance } = require('perf_hooks');
const crypto = require('crypto');
const { Live } = require('./live');
const { MoviePlayer } = require('./movie-player');

const DEFAULTS = {
  leadMs: 1200, readyTimeoutMs: 12000, forgetOfflineMs: 120000, abandonedMs: 60000,
  calibLeadMs: 2500, slotMs: 700, extSlotMs: 1200, tvSlotMs: 3500, rounds: 3, calibGraceMs: 8000, maxOnline: 16,
};
const MAX_REMEMBERED = 64;
const MAX_TRIM = 3500; // a TV over AirPlay is about two seconds late
const MAX_ECHOES = 6;
const ROLES = ['speaker', 'listener', 'remote'];
const roleOf = (d) => (d.remote ? 'remote' : d.listener ? 'listener' : 'speaker');
const CHANNELS = ['stereo', 'left', 'right', 'mono'];
const MODES = ['spot', 'room', 'off'];
const SCENE = { scene: 'party', facing: 0, effect: 'none', orbitS: 12, surround: 0.7, lipSync: 0, matchLevels: true, screen: null, volume: 1 };
// As fractions of the room: a triangle around the middle first, then the gaps.
const SPOTS = [[0.5, 0.15], [0.18, 0.8], [0.82, 0.8], [0.12, 0.2], [0.88, 0.2], [0.5, 0.92], [0.08, 0.5], [0.92, 0.5]];

const median = (list) => { const a = [...list].sort((p, q) => p - q), h = a.length >> 1; return a.length % 2 ? a[h] : (a[h - 1] + a[h]) / 2; };
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const cleanName = (v) => (typeof v === 'string' ? [...v.replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '').trim()].slice(0, 40).join('') : '');
const cleanMessage = (v) => (typeof v === 'string' ? v.trim().slice(0, 500) : '');
const validId = (v) => typeof v === 'string' && /^[A-Za-z0-9][\w-]{0,63}$/.test(v);
const listNames = (l) => (l.length < 2 ? l.join('') : `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}`);

class Room {
  constructor({ store, library, loadCalibMath, options, live, movies, host = { platform: 'other' } }) {
    this.host = host;
    this.opt = { ...DEFAULTS, ...options };
    this.store = store;
    this.library = library;
    this.loadCalibMath = loadCalibMath;
    this.clients = new Set();
    this.devices = new Map();
    this.known = new Map(); // remembered layout, outlives this.devices
    this.room = { w: 5, h: 4, mode: 'spot', listen: { x: 2.5, y: 2 }, ...SCENE };
    this.transport = { state: 'stopped', trackId: null, startAt: 0, position: 0, waitingFor: [] };
    this.lastEnded = null;
    this.calib = { running: false, runId: null, last: null };
    this.run = null;
    this.live = new Live(this, live);
    this.movie = new MoviePlayer(this, this.live, movies);
    this.restore(store.load());
    this.sweeper = setInterval(() => this.sweep(), 5000);
    this.sweeper.unref();
  }

  now() { return performance.now(); }

  // ---- persistence ----
  restore(saved) {
    if (isObj(saved.room)) this.applyRoom(saved.room);
    this.live.heardApp = saved.heardApp === true;
    if (isNum(saved.bufferMs)) this.live.state.bufferMs = clamp(Math.round(saved.bufferMs), 300, 3000);
    for (const r of Array.isArray(saved.devices) ? saved.devices.slice(-MAX_REMEMBERED) : []) {
      if (!isObj(r) || !validId(r.id)) continue;
      const rec = { id: r.id, name: cleanName(r.name) || 'Laptop', helloName: cleanName(r.helloName), x: 0, y: 0, volume: 1, channel: 'stereo', trim: 0, level: 0, listener: r.listener === true, remote: r.remote === true,
        ext: r.ext === true, late: isNum(r.late) ? r.late : 0, tuned: r.tuned === true || (r.tuned === undefined && isNum(r.trim) && r.trim !== 0) };
      this.applyDevice(rec, { ...r, name: undefined, listener: undefined, ext: undefined });
      this.known.set(rec.id, rec);
    }
  }

  persist() {
    this.store.save(() => ({ room: this.room, bufferMs: this.live.state.bufferMs, heardApp: this.live.heardApp === true, devices: [...this.known.values()] }));
  }

  remember(d) {
    const { id, name, helloName, x, y, volume, channel, trim, level, listener, remote, ext, late, tuned } = d;
    this.known.delete(id); // re-insert, so the oldest comes first
    this.known.set(id, { id, name, helloName, x, y, volume, channel, trim, level, listener, remote, ext, late, tuned });
    for (const key of [...this.known.keys()]) {
      if (this.known.size <= MAX_REMEMBERED) break;
      if (!this.devices.has(key)) this.known.delete(key);
    }
    this.persist();
  }

  // ---- broadcast ----
  snapshot() {
    return {
      tracks: this.library.tracks,
      devices: [...this.devices.values()].map((d) => ({
        id: d.id, name: d.name, x: d.x, y: d.y, volume: d.volume, channel: d.channel, trim: d.trim, level: d.level,
        role: roleOf(d), listener: d.listener, online: d.online, status: d.status, ext: d.ext, late: d.late, tuned: d.tuned,
      })),
      room: this.room,
      transport: this.transport,
      calib: this.calib,
      live: this.live.state,
      movie: this.movie.state,
      movies: this.movie.list(),
      movieTools: !!this.movie.library,
      host: this.host,
      outdated: this.outdated || null,
    };
  }

  broadcast(msg) {
    const text = JSON.stringify(msg);
    for (const c of this.clients) c.send(text);
  }

  broadcastBinary(buf, limit) {
    for (const c of this.clients) c.sendBinary?.(buf, limit);
  }

  /** Something new is about to sound. */
  beforeMusic() {
    if (this.run) this.finishCalib(false, 'Tuning was stopped because music was started.');
    this.pause();
  }

  changed(delay = 30) {
    const due = this.now() + delay;
    if (this.closed || (this.sendTimer && this.sendDue <= due)) return;
    clearTimeout(this.sendTimer);
    this.sendDue = due;
    this.sendTimer = setTimeout(() => {
      this.sendTimer = null;
      this.broadcast({ t: 'state', state: this.snapshot() });
    }, delay);
  }

  // ---- devices ----
  online() { return [...this.devices.values()].filter((d) => d.online); }

  /** Those that play. */
  speakers() { return this.online().filter((d) => roleOf(d) === 'speaker'); }

  /** Those that have a place in the room; a remote control is anywhere. */
  placed() { return this.online().filter((d) => !d.remote); }

  listener() { return this.online().find((d) => d.listener); }

  uniqueName(base, id) {
    const taken = new Set([...this.devices.values()].filter((d) => d.id !== id).map((d) => d.name));
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base} ${n}`;
    return name;
  }

  freeSpot() {
    const used = [...this.devices.values()].filter((d) => !d.remote);
    const spots = SPOTS.map(([x, y]) => ({ x: x * this.room.w, y: y * this.room.h }));
    const gap = 0.12 * Math.min(this.room.w, this.room.h);
    return spots.find((s) => used.every((d) => Math.hypot(d.x - s.x, d.y - s.y) > gap)) || spots[used.length % spots.length];
  }

  /** Returns the device, or null when the room is full. `msg.id` must not be online already. */
  join(client, msg) {
    const id = validId(msg.id) ? msg.id : crypto.randomUUID();
    if (msg.role !== 'remote' && this.placed().length >= this.opt.maxOnline) return null;
    const helloName = cleanName(msg.name) || 'Laptop';
    let rec = this.known.get(id);
    if (validId(msg.replaces) && msg.replaces !== id && this.known.has(msg.replaces)) { // another tab of the same laptop
      rec = this.known.get(msg.replaces);
      this.known.delete(msg.replaces);
      this.devices.delete(msg.replaces);
    }
    if (!rec) { // same laptop, new tab: recognise it by name
      const free = [...this.known.values()].reverse().filter((r) => !this.devices.get(r.id)?.online);
      const old = free.find((r) => r.name === helloName) || free.find((r) => r.helloName === helloName);
      if (old) {
        this.known.delete(old.id);
        this.devices.delete(old.id);
        rec = old;
      }
    }
    // A name given in the room wins over the laptop's own, until the laptop itself sends a new one.
    // "Anna 2" only existed because there was another Anna; it is not a chosen name.
    const numbered = rec && rec.name.startsWith(`${helloName} `) && /^\d+$/.test(rec.name.slice(helloName.length + 1));
    const wanted = rec && rec.helloName === helloName && !numbered ? rec.name : helloName;
    const spot = rec || this.freeSpot();
    const d = {
      id, name: this.uniqueName(wanted, id), helloName, x: spot.x, y: spot.y,
      volume: rec ? rec.volume : 1, channel: rec ? rec.channel : 'stereo', trim: rec ? rec.trim : this.usualTrim(), level: rec?.level || 0, ext: rec?.ext || false, late: rec?.late || 0, tuned: rec?.tuned || false,
      online: true, status: {}, readyFor: null, client, listener: false, remote: false,
    };
    this.devices.set(id, d);
    this.setRole(d, ROLES.includes(msg.role) ? msg.role : msg.listener === true ? 'listener' : msg.listener === false ? 'speaker' : rec ? roleOf(rec) : 'speaker');
    client.device = d;
    this.clients.add(client);
    this.emptySince = null;
    this.remember(d);
    this.changed();
    return d;
  }

  leave(client) {
    this.clients.delete(client);
    const d = client.device;
    if (!d || d.client !== client) return;
    d.online = false;
    d.client = null;
    d.readyFor = null;
    d.status = {};
    d.offlineSince = this.now();
    this.live.left(d);
    this.movie.setScreen(d, false);
    if (!this.online().length) this.emptySince = this.now();
    this.settle(d.id);
    if (this.run) this.checkCalibComplete();
    this.changed();
  }

  sweep() {
    const now = this.now();
    for (const d of [...this.devices.values()]) {
      if (!d.online && now - d.offlineSince > this.opt.forgetOfflineMs) {
        this.devices.delete(d.id);
        this.changed();
      }
    }
    if (this.emptySince && now - this.emptySince > this.opt.abandonedMs) {
      if (this.transport.state === 'playing') this.pause();
      this.movie.pause();
      if (this.live.state.active) this.live.stop(); // gives Spotify its own sound back
    }
  }

  /** Puts measured places on the map; a room that is drawn too small grows. */
  placeAll(places) {
    const all = { ...Object.fromEntries(this.placed().map((d) => [d.id, { x: d.x, y: d.y }])), ...places };
    if (!this.listener()) all[''] = { ...this.room.listen };
    const p = [...Object.values(all), ...(this.room.screen ? [this.room.screen] : [])];
    const edge = 0.15;
    const x0 = Math.min(...p.map((q) => q.x)) - edge;
    const y0 = Math.min(...p.map((q) => q.y)) - edge;
    const x1 = Math.max(...p.map((q) => q.x)) + edge;
    const y1 = Math.max(...p.map((q) => q.y)) + edge;
    const up = (v) => Math.min(50, Math.ceil(v * 2 - 1e-6) / 2);
    this.room.w = Math.max(this.room.w, up(x1 - x0));
    this.room.h = Math.max(this.room.h, up(y1 - y0));
    const dx = x0 < 0 ? -x0 : Math.min(0, this.room.w - x1);
    const dy = y0 < 0 ? -y0 : Math.min(0, this.room.h - y1);
    for (const [id, q] of Object.entries(all)) {
      if (id === '') { this.room.listen = { x: clamp(q.x + dx, 0, this.room.w), y: clamp(q.y + dy, 0, this.room.h) }; continue; }
      const d = this.devices.get(id);
      if (!d) continue;
      this.applyDevice(d, { x: q.x + dx, y: q.y + dy });
      this.remember(d);
    }
    if (this.room.screen) {
      const c = this.room.screen;
      this.room.screen = { ...c, x: clamp(c.x + dx, 0, this.room.w), y: clamp(c.y + dy, 0, this.room.h) };
      this.lookAtScreen();
    }
    this.persist();
    this.changed();
  }

  lookAtScreen() {
    const { screen: c, listen: l } = this.room;
    if (c && Math.hypot(c.x - l.x, c.y - l.y) > 0.1) this.room.facing = ((Math.atan2(c.x - l.x, l.y - c.y) * 180) / Math.PI + 360) % 360;
  }

  /** Sound cannot tell which way round a room is, so people can turn the whole map, or make its mirror image. */
  turnMap({ turn = 0, mirror = false }) {
    const ids = this.placed().map((d) => d.id);
    if (!ids.length || !isNum(turn)) return;
    const pts = ids.map((id) => this.devices.get(id));
    const spot = this.listener() ? [] : [this.room.listen];
    const all = [...pts, ...spot];
    const cx = all.reduce((s, q) => s + q.x, 0) / all.length;
    const cy = all.reduce((s, q) => s + q.y, 0) / all.length;
    const a = (turn * Math.PI) / 180;
    const move = (q) => {
      const x = (mirror ? -1 : 1) * (q.x - cx);
      const y = q.y - cy;
      return { x: cx + x * Math.cos(a) - y * Math.sin(a), y: cy + x * Math.sin(a) + y * Math.cos(a) };
    };
    const next = Object.fromEntries(pts.map((d) => [d.id, move(d)]));
    if (spot.length) this.room.listen = move(spot[0]);
    const c = this.room.screen;
    if (c) this.room.screen = { ...move(c), angle: ((((mirror ? -1 : 1) * c.angle + turn) % 360) + 360) % 360 };
    this.room.facing = ((((mirror ? -1 : 1) * this.room.facing + turn) % 360) + 360) % 360;
    this.placeAll(next);
  }

  /** Without a measurement: about as late as the other laptops, which may all be waiting for a Bluetooth speaker or a TV. */
  usualTrim(d = null) {
    const list = [...this.devices.values()].filter((x) => x !== d && x.tuned && roleOf(x) === 'speaker');
    if (!list.length) return 0;
    const own = list.filter((x) => !x.ext);
    return median(own.length ? own.map((x) => x.trim) : list.map((x) => x.trim + x.late));
  }

  /** 'speaker' plays, 'listener' lies silently on the listening spot, 'remote' only controls. */
  setRole(d, role) {
    if (role === roleOf(d)) return;
    this.setListener(d, false);
    const was = d.remote;
    d.remote = role === 'remote';
    if (role === 'listener') this.setListener(d, true);
    else if (d.remote) this.settle(d.id);
    else if (was) { // back in the room: its old place, unless somebody took it
      const taken = [...this.devices.values()].some((o) => o !== d && !o.remote && Math.hypot(o.x - d.x, o.y - d.y) < 0.3);
      if (taken) Object.assign(d, this.freeSpot());
    }
  }

  /** An iPhone plays its own apps into the room. Its loudspeaker must be silent, or it would capture the room's sound again. */
  startPhone(link, d) {
    if (this.run) this.finishCalib(false, 'Tuning was stopped because music was started.');
    this.setRole(d, 'remote');
    this.live.startPhone(link, d);
    this.changed();
  }

  /** One device can lie on the listening spot: it plays nothing, and the spot is where it is. */
  setListener(d, on) {
    if (!!d.listener === on) return;
    if (on) {
      const old = [...this.devices.values()].find((x) => x.listener && x !== d);
      if (old) { this.setListener(old, false); this.remember(old); }
      d.listener = true;
      d.x = this.room.listen.x;
      d.y = this.room.listen.y;
      this.settle(d.id);
    } else {
      d.listener = false;
      if (!d.tuned) d.trim = this.usualTrim(d);
      Object.assign(d, this.freeSpot());
    }
  }

  applyDevice(d, p) {
    if (ROLES.includes(p.role)) this.setRole(d, p.role);
    else if (typeof p.listener === 'boolean' && p.listener !== d.listener) this.setRole(d, p.listener ? 'listener' : 'speaker');
    if (isNum(p.x)) d.x = p.x;
    if (isNum(p.y)) d.y = p.y;
    d.x = clamp(d.x, 0, this.room.w);
    d.y = clamp(d.y, 0, this.room.h);
    if (d.listener && d.online) this.room.listen = { x: d.x, y: d.y };
    // The sound now comes out of something else: nothing that was measured holds any more.
    if (typeof p.ext === 'boolean' && p.ext !== d.ext) {
      Object.assign(d, { ext: p.ext, trim: this.usualTrim(d), level: 0, late: 0, tuned: false });
    }
    if (isNum(p.volume)) d.volume = clamp(p.volume, 0, 1);
    if (isNum(p.trim)) d.trim = clamp(p.trim, -MAX_TRIM, MAX_TRIM);
    if (isNum(p.level)) d.level = clamp(p.level, -24, 0);
    if (CHANNELS.includes(p.channel)) d.channel = p.channel;
    if (cleanName(p.name)) d.name = this.uniqueName(cleanName(p.name), d.id);
  }

  applyRoom(p) {
    const r = this.room;
    if (isNum(p.w)) r.w = clamp(p.w, 1, 50);
    if (isNum(p.h)) r.h = clamp(p.h, 1, 50);
    if (MODES.includes(p.mode)) r.mode = p.mode;
    if (p.scene === 'party' || p.scene === 'movie') r.scene = p.scene;
    if (p.effect === 'none' || p.effect === '8d') r.effect = p.effect;
    if (typeof p.matchLevels === 'boolean') r.matchLevels = p.matchLevels;
    if (isNum(p.volume)) r.volume = clamp(p.volume, 0, 1); // on top of each device's own, so their balance stays
    // The monitor has a place of its own; null = between the two laptops in front.
    if (p.screen === null) r.screen = null;
    else if (isObj(p.screen) && isNum(p.screen.x) && isNum(p.screen.y)) {
      r.screen = { x: clamp(p.screen.x, 0, r.w), y: clamp(p.screen.y, 0, r.h), angle: isNum(p.screen.angle) ? ((p.screen.angle % 360) + 360) % 360 : (r.screen?.angle ?? 0) };
    }
    if (isNum(p.facing)) r.facing = ((p.facing % 360) + 360) % 360;
    if (isNum(p.orbitS)) r.orbitS = clamp(p.orbitS, 4, 40);
    if (isNum(p.surround)) r.surround = clamp(p.surround, 0, 1);
    if (isNum(p.lipSync)) r.lipSync = clamp(p.lipSync, -500, 500);
    if (isObj(p.listen)) {
      if (isNum(p.listen.x)) r.listen.x = p.listen.x;
      if (isNum(p.listen.y)) r.listen.y = p.listen.y;
    }
    r.listen.x = clamp(r.listen.x, 0, r.w);
    r.listen.y = clamp(r.listen.y, 0, r.h);
    for (const d of this.devices.values()) this.applyDevice(d, d.listener ? { x: r.listen.x, y: r.listen.y } : {});
    for (const d of this.known.values()) this.applyDevice(d, {});
  }

  // ---- transport ----
  setTransport(patch) {
    clearTimeout(this.loadTimer);
    this.transport = { ...this.transport, waitingFor: [], ...patch };
    this.changed();
  }

  position() {
    const t = this.transport;
    return t.state === 'playing' ? t.position + Math.max(0, this.now() - t.startAt) / 1000 : t.position;
  }

  play(trackId, position) {
    const t = this.transport;
    const id = typeof trackId === 'string' ? trackId : (t.trackId ?? this.library.tracks[0]?.id);
    if (!this.library.get(id)) return;
    this.movie.pause();
    this.live.hushSpotify();
    this.live.stop();
    if (this.run) this.finishCalib(false, 'Tuning was stopped because music was started.');
    const resume = t.trackId === id && t.state !== 'playing' ? t.position : 0;
    const waitingFor = [];
    for (const d of this.speakers()) {
      if (d.readyFor === id) continue;
      d.readyFor = null; // it will load the new track instead
      waitingFor.push(d.id);
    }
    this.setTransport({ state: 'loading', trackId: id, startAt: 0, position: isNum(position) ? clamp(position, 0, 86400) : resume, waitingFor });
    if (waitingFor.length) this.loadTimer = setTimeout(() => this.begin(), this.opt.readyTimeoutMs);
    else this.begin();
  }

  begin() {
    // Nobody left to play to: keep the place instead of running on unheard.
    if (!this.online().length) this.setTransport({ state: 'paused' });
    else this.setTransport({ state: 'playing', startAt: this.now() + this.opt.leadMs });
  }

  /** Device is ready, or gone: stop waiting for it. */
  settle(id) {
    const t = this.transport;
    if (t.state !== 'loading' || !t.waitingFor.includes(id)) return;
    t.waitingFor = t.waitingFor.filter((x) => x !== id);
    if (t.waitingFor.length) this.changed();
    else this.begin();
  }

  pause() {
    const s = this.transport.state;
    if (s === 'playing' || s === 'loading') this.setTransport({ state: 'paused', position: this.position(), startAt: 0 });
  }

  seek(position) {
    if (!isNum(position) || !this.transport.trackId) return;
    const pos = clamp(position, 0, 86400);
    if (this.transport.state === 'playing') this.setTransport({ position: pos, startAt: this.now() + this.opt.leadMs });
    else {
      this.transport.position = pos;
      this.changed();
    }
  }

  next() {
    const list = this.library.tracks;
    if (!list.length) return;
    const i = list.findIndex((x) => x.id === this.transport.trackId);
    this.play(list[(i + 1) % list.length].id, 0);
  }

  ended(trackId) {
    const t = this.transport;
    if (t.state !== 'playing' || trackId !== t.trackId) return;
    // Every device reports the end. With a single track the ids can't tell the reports apart.
    if (this.lastEnded?.trackId === trackId && this.now() - this.lastEnded.at < 5000) return;
    this.lastEnded = { trackId, at: this.now() };
    this.next();
  }

  // ---- calibration ----
  /**
   * One round, whatever is in the room: everybody that plays chirps in turn, and every laptop with a microphone listens, together with
   * the device on the listening spot if there is one. Phones that play never listen: an open microphone changes their sound.
   */
  startCalib() {
    if (this.run) return;
    this.beforeMusic();
    if (this.live.state.now?.playing) this.live.command('pause');
    this.movie.pause();
    const speakers = this.speakers(), ear = this.listener(), hears = (d) => d.status.micOk === true && !d.ext;
    const stop = (text) => this.reportCalib(null, false, text, null);
    if (speakers.length < 2) { stop('Tuning needs at least two devices that play. Open RoomSync on another one first.'); return; }
    if (ear && ear.status.micOk !== true) { stop(`Allow the microphone on ${ear.name} first.`); return; }
    let ears = speakers.filter((d) => hears(d) && !d.status.thin);
    if (!ears.length && !ear) ears = speakers.filter(hears); // only phones
    if (ear) ears.push(ear);
    if (!ears.length) { stop(speakers.some((d) => !d.ext) ? 'Nobody can listen. Allow the microphone on one laptop, then try again.' : 'Nobody can listen. Set one more phone or laptop to “Listening spot”, then try again.'); return; }
    this.chirp(speakers, ears, ear);
  }

  /** One round: `speakers` chirp in turn, `ears` record it. */
  chirp(speakers, ears, ear, near = null) {
    const { slotMs, extSlotMs, tvSlotMs, calibLeadMs, calibGraceMs, rounds } = this.opt, far = speakers.some((d) => d.ext);
    // A TV can be two seconds late. That is only waited for if one was, or if it was not heard in the usual time.
    const slot = !far ? slotMs : speakers.some((d) => d.ext && d.wide) ? tvSlotMs : extSlotMs;
    const order = speakers.map((d) => d.id), lead = calibLeadMs + Math.max(0, ...speakers.map((d) => d.status.outMs || 0));
    const run = this.run = { runId: crypto.randomUUID(), order, record: ears.map((d) => d.id), rounds, results: {}, played: {}, listener: ear?.id || null, slotMs: slot, near };
    // Somebody whose page was closed must not hold up the rest for long.
    run.timer = setTimeout(() => this.solve(), lead + order.length * rounds * slot + calibGraceMs);
    this.calib = { ...this.calib, running: true, runId: run.runId };
    this.live.log(`tuning${near ? ' by hand' : ''}, slot ${slot}: ${speakers.map((d) => `"${d.name}"${d.ext ? ' far' : ''} audio=${d.status.audio} volume=${d.volume} out=${Math.round(d.status.outMs || 0)} timing=${d.status.timing} trim=${d.trim.toFixed(1)}`).join(', ')}`);
    // A Bluetooth speaker is looked for in all of its own slot, everything else close to its moment.
    const expect = far ? Object.fromEntries(speakers.map((d) => [d.id, d.ext ? slot * 0.41 : 0])) : null;
    const radius = far ? Object.fromEntries(speakers.map((d) => [d.id, d.ext ? slot * 0.45 : 350])) : undefined;
    this.broadcast({ t: 'calibRun', runId: run.runId, order, record: run.record, rounds, t0: this.now() + lead, slotMs: slot, expect, radius });
    this.changed();
  }

  /** One Bluetooth speaker by hand: a laptop held right next to it chirps along and compares. Nothing else changes. */
  startNear(mic, id) {
    const d = this.devices.get(id);
    if (this.run || !d?.online || !d.ext || roleOf(d) !== 'speaker' || !mic || mic.ext || roleOf(mic) !== 'speaker') return;
    this.beforeMusic();
    if (this.live.state.now?.playing) this.live.command('pause');
    this.movie.pause();
    this.chirp([d, mic], [mic], null, d.id);
  }

  solveNear(run) {
    const mic = this.devices.get(run.record[0]), d = this.devices.get(run.near);
    if (!mic?.online || !d?.online) { this.finishCalib(false, 'A device left. Nothing was changed.'); return; }
    const at = (id) => Object.fromEntries((run.results[mic.id] || []).filter((x) => x.deviceId === id).map((x) => [x.round, x.at * 1000 - (x.round * run.order.length + run.order.indexOf(id)) * run.slotMs]));
    const own = at(mic.id), its = at(d.id), all = Object.keys(its).filter((k) => k in own).map((k) => its[k] - own[k]);
    if (all.length < 2) {
      d.wide = true; // the next one waits longer
      this.finishCalib(false, Object.keys(own).length < 2 ? `${mic.name} did not hear itself. Turn its volume up and measure again.` : `${this.silent(run, d.id) || `${mic.name} did not hear ${d.name}. Turn the speaker up, hold ${mic.name} closer to it, and measure again.`}`);
      return;
    }
    const sorted = [...all].sort((a, b) => a - b), mid = median(all), same = all.filter((v) => Math.abs(v - mid) < 5);
    const gap = same.length > 1 ? median(same) : all[all.length - 1], moved = sorted[sorted.length - 1] - sorted[0];
    this.applyDevice(d, { trim: mic.trim - gap });
    Object.assign(d, { late: Math.max(0, gap), tuned: true, wide: gap > 900 });
    this.remember(d);
    this.finishCalib(true, `${d.name} plays ${Math.round(Math.abs(gap))} ms ${gap < 0 ? 'earlier' : 'later'} than ${mic.name}. That is corrected now.${moved > 15 ? ` Its delay is still moving (${Math.round(moved)} ms), so measure it again in a moment.` : ''}`);
  }

  /** For a device whose page could not play its chirps at all. Null if it did, or did not say. */
  silent(run, id) {
    return run.played[id] === 0 ? `${this.devices.get(id)?.name} made no sound. Open RoomSync on it and tap the screen.` : null;
  }

  calibResult(d, msg) {
    const run = this.run;
    if (!run || run.solving || msg.runId !== run.runId || !run.record.includes(d.id) || !Array.isArray(msg.slots)) return;
    const seen = new Set();
    const slots = [];
    for (const s of msg.slots.slice(0, run.order.length * run.rounds)) {
      if (!isObj(s) || !run.order.includes(s.deviceId) || !Number.isInteger(s.round)) continue;
      if (s.round < 0 || s.round >= run.rounds || !isNum(s.at) || Math.abs(s.at) > 3600) continue;
      const key = `${s.deviceId}|${s.round}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const slot = { deviceId: s.deviceId, round: s.round, at: s.at, snr: isNum(s.snr) ? s.snr : 0 };
      // Room reflections: direct-to-reverberant ratio, and the first echoes after the direct sound.
      if (isNum(s.late)) slot.late = clamp(s.late, -20000, 20000);
      if (isNum(s.level)) slot.level = clamp(s.level, -300, 300);
      if (isNum(s.drr)) slot.drr = clamp(s.drr, -100, 100);
      if (Array.isArray(s.echoes)) {
        slot.echoes = s.echoes.slice(0, MAX_ECHOES).filter((e) => isObj(e) && isNum(e.ms) && isNum(e.db))
          .map((e) => ({ ms: clamp(e.ms, 0, 1000), db: clamp(e.db, -120, 60) }));
      }
      slots.push(slot);
    }
    run.results[d.id] = slots;
    this.checkCalibComplete();
  }

  checkCalibComplete() {
    const { run } = this;
    if (!run.solving && run.record.every((id) => run.results[id] || !this.devices.get(id)?.online)) this.solve();
  }

  async solve() {
    const run = this.run;
    if (!run || run.solving) return;
    run.solving = true;
    clearTimeout(run.timer);
    const name = (id) => this.devices.get(id)?.name || 'a device', names = (ids) => listNames(ids.map(name));
    this.logHeard(run);
    if (run.near) { this.solveNear(run); return; }
    const results = Object.fromEntries(Object.entries(run.results).filter(([, v]) => v.length)), deaf = run.record.filter((id) => !results[id]);
    if (deaf.length === run.record.length || deaf.includes(run.listener)) {
      this.finishCalib(false, `${names(run.listener ? [run.listener] : deaf)} heard nothing. Keep RoomSync visible there, allow its microphone, and try again.`);
      return;
    }
    const here = run.order.map((id) => this.devices.get(id)).filter((d) => d?.online), ear = this.devices.get(run.listener);
    let out = null;
    try {
      const math = await this.loadCalibMath();
      const place = ({ id, x, y, ext }) => ({ id, x, y, ext });
      // Only laptops, all with a microphone: they compare with each other both ways, which needs no map.
      if (!ear && here.length === run.order.length && run.record.length === run.order.length && !here.some((d) => d.ext || d.status.thin)) {
        const all = math.solveCalibration({ order: run.order, results, slotMs: run.slotMs, devices: here.map(({ id, name: n, x, y, trim }) => ({ id, name: n, x, y, trim })), room: structuredClone(this.room) });
        const low = all.ok ? median(Object.values(all.trims)) : 0;
        if (all.ok) out = { ...all, missing: [], off: all.errorMs, late: Object.fromEntries(Object.entries(all.trims).map(([id, v]) => [id, low - v])) };
      }
      out ||= math.solveRound({ order: run.order, results, slotMs: run.slotMs, devices: run.order.map((id) => place(this.devices.get(id) || { id, x: 0, y: 0, ext: false })), listener: ear ? place(ear) : null });
    } catch (e) { console.error('Tuning failed:', e); }
    if (this.run !== run) return; // cancelled meanwhile
    const heard = here.filter((d) => isNum(out?.trims[d.id])), missing = here.filter((d) => !isNum(out?.trims[d.id])).map((d) => d.id);
    if (heard.length < 2 || heard.some((d) => out.trims[d.id] > MAX_TRIM)) {
      if (here.length < run.order.length) { this.finishCalib(false, 'A device left. Nothing was changed.'); return; }
      this.finishCalib(false, `The chirps were not heard clearly${missing.length ? `: ${names(missing)}` : ''}. Turn the volume up, make the room quiet, and try again. Nothing was changed.`);
      return;
    }
    this.live.log(`tuned: ${heard.map((d) => `"${d.name}" ${out.trims[d.id].toFixed(1)}${isNum(out.levels?.[d.id]) ? ` ${out.levels[d.id].toFixed(1)} dB` : ''}`).join(', ')}; not heard: ${names(missing) || '-'}; map ${out.positions ? 'measured' : 'as drawn'}; fits to ${out.off?.toFixed(2)} ms`);
    // Only differences count. The new numbers start where the old ones did, so whoever is away right now still fits in later.
    const own = heard.filter((d) => !d.ext), old = [own, heard].map((l) => l.filter((d) => d.tuned)).find((l) => l.length);
    const shift = old ? median(old.map((d) => d.trim - out.trims[d.id])) : 0, usual = median((own.length ? own : heard).map((d) => out.trims[d.id])) + shift;
    for (const d of here) {
      const ok = !missing.includes(d.id);
      // Not heard: its last measurement is a better guess than none, unless that was nonsense.
      if (!ok && (d.ext ? d.late > 0 : d.tuned && Math.abs(d.trim - usual) < 30)) { d.wide = true; continue; }
      d.late = ok ? Math.max(0, out.late[d.id]) : 0;
      this.applyDevice(d, { trim: ok ? out.trims[d.id] + shift : usual, level: ok ? out.levels?.[d.id] ?? 0 : 0 });
      d.tuned = ok;
      d.wide = !ok || d.late > 900;
      this.remember(d);
    }
    if (out.positions) this.placeAll(out.positions);
    const mute = missing.filter((id) => this.silent(run, id)), lost = missing.filter((id) => !mute.includes(id)), them = lost.length > 1 ? 'them' : 'it';
    const text = !missing.length ? `All ${heard.length} devices are in sync.` : [...mute.map((id) => this.silent(run, id)),
      lost.length && `${names(lost)} ${lost.length > 1 ? 'were' : 'was'} not heard. Turn ${them} up and tune again.${lost.some((id) => !this.devices.get(id)?.ext) ? ' Does it play through a Bluetooth speaker or a TV? Turn that switch on for it.' : ''}`,
      `The other ${heard.length} are in sync.`].filter(Boolean).join(' ');
    const soft = names(out.soft || []), moving = names(out.moving || []);
    this.finishCalib(!missing.length, text + (moving ? ` The delay of ${moving} is still moving. Tune once more if you hear an echo.` : '') + (soft ? ` ${soft} ${out.soft.length > 1 ? 'are' : 'is'} much softer than the rest: turn the volume up there.` : ''), { trims: out.trims, positions: out.positions, distances: out.distances, quality: out.quality, partial: missing.length > 0, acoustics: isObj(out.acoustics) ? out.acoustics : null });
  }

  /** What every microphone heard, so that any result can be worked out again afterwards. */
  logHeard(run) {
    const name = (id) => this.devices.get(id)?.name || 'a device';
    this.live.log(`heard: ${run.record.map((id) => `"${name(id)}" ${run.order.map((s) => {
      const slots = (run.results[id] || []).filter((x) => x.deviceId === s);
      return `"${name(s)}" ${slots.map((x) => (x.at * 1000 - (x.round * run.order.length + run.order.indexOf(s)) * run.slotMs).toFixed(1)).join('/') || '-'}${isNum(slots[0]?.level) ? ` ${slots[0].level.toFixed(0)} dB` : ''}`;
    }).join(', ')}`).join('; ')}`);
  }

  finishCalib(ok, message, results = null) {
    clearTimeout(this.run.timer);
    const { runId, near } = this.run;
    this.run = null;
    this.reportCalib(runId, ok, message, results, near);
  }

  reportCalib(runId, ok, message, results, near = null) {
    this.calib = {
      running: false,
      runId,
      last: { when: Date.now(), ok, near: !!near, partial: results?.partial === true, message, quality: results?.quality ?? null, acoustics: results?.acoustics ?? null },
    };
    this.broadcast({ t: 'calibDone', runId, ok, message, results, near: !!near });
    this.changed();
  }

  // ---- messages from a joined device ----
  handle(d, m) {
    switch (m.t) {
      case 'ready':
        // A late "ready" for a track we already left must not count.
        if (typeof m.trackId !== 'string' || m.trackId !== this.transport.trackId) return;
        d.readyFor = m.trackId;
        this.settle(d.id);
        break;
      case 'status': {
        const n = (v) => (isNum(v) ? clamp(v, -1e6, 1e6) : null);
        d.status = {
          rtt: n(m.rtt), errMs: n(m.errMs), playing: m.playing === true, micOk: m.micOk === true, thin: m.thin === true, clockErr: n(m.clockErr),
          trackId: typeof m.trackId === 'string' ? m.trackId.slice(0, 255) : null,
          audio: m.audio === 'blocked' ? 'blocked' : 'ok', sounding: m.sounding === true,
          timing: ['timestamp', 'latency'].includes(m.timing) ? m.timing : null, outMs: isNum(m.outMs) ? clamp(m.outMs, 0, 4000) : 0, bufferedMs: n(m.liveBufferedMs), underruns: n(m.underruns), duration: n(m.duration),
        };
        this.live.noteUnderruns(d.id, m.underruns);
        if (roleOf(d) === 'speaker') this.live.noteOutput(d.status.outMs);
        this.changed(250);
        break;
      }
      case 'device': {
        const target = this.devices.get(m.id);
        if (!target || !isObj(m.patch)) return;
        this.applyDevice(target, m.patch);
        this.remember(target);
        this.changed();
        break;
      }
      case 'remove': {
        const target = this.devices.get(m.id);
        if (!target) return;
        const c = target.client;
        if (c) {
          c.send(JSON.stringify({ t: 'removed' }));
          this.leave(c);
          c.device = null;
          setTimeout(() => c.ws?.close(1000, 'Removed'), 200);
        }
        this.devices.delete(m.id); // its place stays remembered for when it joins again
        this.changed();
        break;
      }
      case 'room':
        if (!isObj(m.patch)) return;
        this.applyRoom(m.patch);
        this.persist();
        this.changed();
        break;
      case 'play': this.play(m.trackId, m.position); break;
      case 'pause': this.pause(); break;
      case 'stop': this.setTransport({ state: 'stopped', position: 0, startAt: 0 }); break;
      case 'seek': this.seek(m.position); break;
      case 'next': this.next(); break;
      case 'ended': this.ended(m.trackId); break;
      case 'calib':
        if (m.action === 'start') this.startCalib();
        else if (m.action === 'near') this.startNear(d, m.id);
        else if (m.action === 'cancel' && this.run) this.finishCalib(false, 'Tuning was cancelled. Nothing was changed.');
        break;
      case 'layout': if (!this.run) this.turnMap({ turn: isNum(m.turn) ? clamp(m.turn, -180, 180) : 0, mirror: m.mirror === true }); break;
      case 'restart': this.onRestart?.(); break;
      case 'live':
        if (m.action === 'start' && ['app', 'tab'].includes(m.source)) {
          if (this.run) this.finishCalib(false, 'Tuning was stopped because music was started.');
          this.live.start(m.source, d, { app: m.app, picture: m.picture });
        } else if (m.action === 'stop') { this.movie.pause(); this.live.stop(); }
        else if (m.action === 'buffer') this.live.setBuffer(m.ms);
        break;
      case 'movie': this.movie.handle(m, d); break;
      case 'speakerTest':
        if (m.action === 'start' && !this.run && Array.isArray(m.order)) {
          const order = [...new Set(m.order)].filter((id) => this.devices.get(id)?.online).slice(0, 16);
          if (order.length) this.broadcast({ t: 'speakerTest', t0: this.now() + 800, order, slotMs: 1400 });
        }
        break;
      case 'spotify': this.live.command(m.action, m.position); break;
      case 'calibPlayed': if (this.run?.runId === m.runId && Number.isInteger(m.n)) this.run.played[d.id] = m.n; break;
      case 'calibResult': this.calibResult(d, m); break;
      default:
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.sweeper);
    clearTimeout(this.sendTimer);
    clearTimeout(this.loadTimer);
    clearTimeout(this.run?.timer);
    this.run = null;
    this.store.flush();
    this.movie.shutdown();
    await this.live.close();
  }
}

module.exports = { Room };
