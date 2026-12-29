'use strict';
// All shared state and rules. Knows nothing about sockets: a "client" is {send(text), device}.
const { performance } = require('perf_hooks');
const crypto = require('crypto');
const { Live } = require('./live');
const { MoviePlayer } = require('./movie-player');
const { NearField, agreeing, median, trimsFor } = require('./near');

const DEFAULTS = {
  leadMs: 1200, readyTimeoutMs: 12000, forgetOfflineMs: 120000, abandonedMs: 60000,
  calibLeadMs: 2500, slotMs: 700, rounds: 3, calibGraceMs: 8000, maxOnline: 16,
  wideMs: 3500, walkIdleMs: 180000,
};
const MAX_REMEMBERED = 64;
const MAX_TRIM = 3500; // a TV over AirPlay is about two seconds late
const FAR_OFF = 500;   // more than a device's own loudspeaker can be
const MAX_ECHOES = 6;
const ROLES = ['speaker', 'listener', 'remote'];
const roleOf = (d) => (d.remote ? 'remote' : d.listener ? 'listener' : 'speaker');
const CHANNELS = ['stereo', 'left', 'right', 'mono'];
const MODES = ['spot', 'room', 'off'];
const SCENE = { scene: 'party', facing: 0, effect: 'none', orbitS: 12, surround: 0.7, lipSync: 0, matchLevels: true, screen: null };
// As fractions of the room: a triangle around the middle first, then the gaps.
const SPOTS = [[0.5, 0.15], [0.18, 0.8], [0.82, 0.8], [0.12, 0.2], [0.88, 0.2], [0.5, 0.92], [0.08, 0.5], [0.92, 0.5]];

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
    this.near = new NearField();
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
    this.endWalk();
    if (this.run) this.finishCalib(false, 'Calibration was stopped because music was started.');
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
    const kept = this.measuredPlaces;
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
    if (kept) { // still the measured map
      const order = JSON.parse(kept).map(([id]) => id);
      this.measuredPlaces = JSON.stringify(order.map((id) => { const d = this.devices.get(id); return [id, d?.x, d?.y]; }));
    }
  }

  /** Without a measurement: about as late as the other laptops, which may all be waiting for a Bluetooth speaker or a TV. */
  usualTrim(d = null) {
    const list = [...this.devices.values()].filter((x) => x !== d && x.tuned && roleOf(x) === 'speaker');
    if (!d?.ext && !list.some((x) => x.ext)) return 0;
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
    if (this.run) this.finishCalib(false, 'Calibration was stopped because music was started.');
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
      Object.assign(d, { trim: 0, tuned: false });
      this.near.forget(d.id);
      d.x = this.room.listen.x;
      d.y = this.room.listen.y;
      this.settle(d.id);
    } else {
      d.listener = false;
      d.trim = this.usualTrim(d);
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
      Object.assign(d, { ext: p.ext, trim: p.ext ? 0 : this.usualTrim(d), level: 0, late: 0, tuned: false });
      this.near.forget(d.id);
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
    if (this.run) this.finishCalib(false, 'Calibration was stopped because music was started.');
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
  startCalib() {
    if (this.run) return;
    if (this.listener()) { this.startSpotCalib(false); return; }
    this.pause();
    if (this.live.state.now?.playing) this.live.command('pause');
    this.movie.pause();
    const online = this.speakers();
    const outside = online.filter((d) => d.ext);
    if (outside.length) {
      this.reportCalib(null, false, `${listNames(outside.map((d) => d.name))} ${outside.length > 1 ? 'play' : 'plays'} through another speaker. Hold a phone or laptop next to each speaker and press Measure, or put a phone on the listening spot.`, null);
      return;
    }
    this.endWalk();
    const order = online.filter((d) => d.status.micOk === true).map((d) => d.id);
    const { rounds, slotMs } = this.opt;
    if (order.length < 2) {
      const missing = online.filter((d) => d.status.micOk !== true).map((d) => d.name);
      const message = online.length < 2
        ? 'Calibration needs at least two laptops. Open RoomSync on another one first.'
        : `Calibration needs the microphone on at least two laptops. Allow the microphone on ${listNames(missing)}, then try again.`;
      this.reportCalib(null, false, message, null);
      return;
    }
    const runId = crypto.randomUUID();
    const t0 = this.now() + this.opt.calibLeadMs;
    this.run = { runId, order, record: order, rounds, results: {} };
    this.run.timer = setTimeout(() => this.solve(), this.opt.calibLeadMs + order.length * rounds * slotMs + this.opt.calibGraceMs);
    this.calib = { ...this.calib, running: true, runId };
    this.broadcast({ t: 'calibRun', runId, order, rounds, t0, slotMs });
    this.changed();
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
    if (run.near) run.near.key = `${d.id}:${typeof msg.key === 'string' ? msg.key.slice(0, 60) : ''}`;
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
    if (run.near) { this.solveNear(run); return; }
    if (run.wide) { this.solveWide(run); return; }
    if (run.listener) { await this.solveSpot(run); return; }
    const name = (id) => this.devices.get(id)?.name || 'a laptop';
    const silent = run.order.filter((id) => !run.results[id]?.length);
    const silentText = silent.length ? ` No recording came from ${listNames(silent.map(name))}: bring RoomSync to the front there.` : '';
    if (run.order.length - silent.length < 2) {
      this.finishCalib(false, `Calibration did not hear enough.${silentText} Turn the volume up, keep the page in front on every laptop, and try again.`);
      return;
    }
    let out;
    try {
      const math = await this.loadCalibMath();
      const devices = run.order.map((id) => this.devices.get(id)).filter(Boolean)
        .map(({ id, name: n, x, y, trim }) => ({ id, name: n, x, y, trim }));
      const results = Object.fromEntries(Object.entries(run.results).filter(([, s]) => s.length));
      out = await math.solveCalibration({ order: run.order, results, slotMs: this.opt.slotMs, devices, room: structuredClone(this.room) });
    } catch (e) {
      console.error('Calibration failed:', e);
    }
    if (this.run !== run) return; // cancelled meanwhile
    const trims = Object.entries(isObj(out?.trims) ? out.trims : {})
      .filter(([id, v]) => run.order.includes(id) && this.devices.has(id) && isNum(v));
    if (!out?.ok || !trims.length) {
      const why = cleanMessage(out && !out.ok && out.message) || 'The sounds could not be measured clearly. Make the room quieter, turn the volume up, and try again.';
      this.finishCalib(false, why + silentText);
      return;
    }
    if (trims.some(([, v]) => Math.abs(v) > FAR_OFF)) {
      this.finishCalib(false, `One laptop seems to be more than ${FAR_OFF} ms late, which is usually a Bluetooth speaker or a TV. Nothing was changed. If it is, turn on “Bluetooth speaker or TV” for that device and try again.`);
      return;
    }
    for (const [id, trim] of trims) {
      const d = this.devices.get(id);
      const p = isObj(out.positions) && Object.hasOwn(out.positions, id) ? out.positions[id] : null;
      this.applyDevice(d, { trim, x: p?.x, y: p?.y, level: out.levels?.[id] });
      d.tuned = true;
      this.remember(d);
    }
    this.finishCalib(true, (cleanMessage(out.message) || 'Calibration finished.') + silentText + this.loudnessNote(out.levels), {
      trims: out.trims, distances: out.distances, positions: out.positions, quality: out.quality,
      acoustics: isObj(out.acoustics) ? out.acoustics : null,
    });
  }

  /** What the measured loudness means for people. */
  loudnessNote(levels) {
    const list = Object.entries(levels || {}).filter(([, v]) => isNum(v)).sort((a, b) => b[1] - a[1]);
    if (list.length < 2) return '';
    const cut = -list[list.length - 1][1];
    if (cut < 1.5) return ' They are equally loud.';
    const quiet = this.devices.get(list[0][0])?.name || 'One laptop';
    return ` Loudness is matched to the quietest, ${quiet}.${cut > 9 ? ` It is much quieter than the others: turn up its own volume and measure again, then everything can play louder.` : ''}`;
  }

  // ---- calibration with a device on the listening spot ----
  /** check = only measure what arrives there now, with the delays in use. */
  startSpotCalib(check) {
    if (this.run) return;
    this.beforeMusic();
    if (this.live.state.now?.playing) this.live.command('pause');
    this.movie.pause();
    const ear = this.listener();
    const speakers = this.speakers();
    const stop = (text) => this.reportCalib(null, false, text, null);
    if (!ear) { stop('No device is on the listening spot.'); return; }
    if (speakers.length < 2) { stop('Tuning needs at least two laptops that play.'); return; }
    if (ear.status.micOk !== true) { stop(`Allow the microphone on ${ear.name} first.`); return; }
    this.measureSpot(ear, speakers, check).catch((e) => {
      console.error('Tuning failed:', e);
      if (this.run) this.finishCalib(false, 'Tuning failed. Please try again.');
    });
  }

  /**
   * One pass: every laptop chirps, the device on the spot listens. A tuning is one full pass and one short check; only
   * when those two disagree a third one decides. `job` carries what earlier passes found.
   */
  async measureSpot(ear, speakers, check, job = { passes: [], runs: 0, late: {} }) {
    const { slotMs } = this.opt;
    const order = speakers.map((d) => d.id);
    const outside = speakers.filter((d) => d.ext);
    if (outside.some((d) => !(d.id in job.late))) { this.measureWide(ear, outside, { speakers: order, check, job }); return; }
    const rounds = check ? 2 : this.opt.rounds;
    const record = check ? [ear.id] : [ear.id, ...speakers.filter((d) => d.status.micOk === true && !d.ext).map((d) => d.id)];
    job.runs++;
    const run = this.run = { runId: crypto.randomUUID(), order, record, rounds, results: {}, listener: ear.id, check, job };
    this.calib = { ...this.calib, running: true, runId: run.runId, checking: check, step: job.runs };
    this.changed();
    if (check) {
      const math = await this.loadCalibMath();
      if (this.run !== run) return;
      const list = speakers.map(({ id, x, y, trim, level }) => ({ id, x, y, trim, level }));
      run.delays = math.computeDelays(list, { ...this.room, mode: 'spot' });
      run.gains = math.levelGains(list, { ...this.room, mode: 'spot' });
    }
    // Speakers elsewhere are late by more than the time between two chirps, so the others wait for them.
    let expect = null;
    if (outside.length) {
      const latest = Math.max(0, ...Object.values(job.late));
      run.delays ||= Object.fromEntries(order.map((id) => [id, latest - (job.late[id] || 0)]));
      expect = Object.fromEntries(order.map((id) => [id, run.delays[id] + (job.late[id] || 0)]));
    }
    this.chirp(run, speakers, { slotMs, expect, delays: run.delays || null, gains: run.gains || null, check });
  }

  /** Tells everybody to chirp and listen. expect[id] = when it is expected later than planned (ms), +- radius. */
  chirp(run, speakers, { slotMs, expect = null, ...more }) {
    const lead = this.opt.calibLeadMs + Math.max(0, ...speakers.map((d) => d.status.outMs || 0));
    const { runId, order, record, rounds } = run;
    const wait = Math.max(0, ...Object.values(expect || {}));
    run.timer = setTimeout(() => this.solve(), lead + order.length * rounds * slotMs + wait + this.opt.calibGraceMs);
    this.broadcast({ t: 'calibRun', runId, order, record, rounds, t0: this.now() + lead, slotMs, expect, ...more });
    this.changed();
  }

  /** How late are these speakers, roughly? One at a time, with enough silence after each for the latest TV. */
  measureWide(mic, speakers, more) {
    const { wideMs } = this.opt;
    const order = speakers.map((d) => d.id);
    const run = this.run = { runId: crypto.randomUUID(), order, record: [mic.id], rounds: 2, results: {}, wide: true, listener: mic.id, ...more };
    this.calib = { ...this.calib, running: true, runId: run.runId, checking: false, step: 0 };
    this.chirp(run, speakers, { slotMs: wideMs, expect: Object.fromEntries(order.map((id) => [id, wideMs * 0.44])), radius: wideMs * 0.48, near: !!run.near });
  }

  /** {id: ms} from the wide measurement; missing where nothing convincing was heard. */
  lateness(run) {
    const late = {};
    for (const id of run.order) {
      const seen = (run.results[run.record[0]] || []).filter((s) => s.deviceId === id && isNum(s.late)).map((s) => s.late);
      // The first sound after a silence can be swallowed by the speaker; then only one is left.
      const same = agreeing(seen, 40, 1);
      if (same.length) late[id] = median(same);
    }
    return late;
  }

  solveWide(run) {
    const ear = this.devices.get(run.listener);
    const late = this.lateness(run);
    const deaf = run.order.filter((id) => !(id in late)).map((id) => this.devices.get(id)?.name || 'a speaker');
    if (deaf.length) {
      const them = deaf.length > 1 ? 'them' : 'it';
      this.finishCalib(false, `${ear?.name || 'The listening device'} did not hear ${listNames(deaf)}. Turn ${them} up, check that ${them === 'it' ? 'it is' : 'they are'} connected, and try again.`);
      return;
    }
    Object.assign(run.job.late, late);
    for (const [id, v] of Object.entries(late)) { const d = this.devices.get(id); if (d) d.late = v; }
    this.live.log(`far speakers, late by: ${Object.entries(late).map(([id, v]) => `"${this.devices.get(id)?.name}" ${v.toFixed(0)}`).join(', ')}`);
    this.run = null;
    const speakers = this.speakers().filter((d) => run.speakers.includes(d.id));
    if (!ear?.online || speakers.length !== run.speakers.length) { this.reportCalib(run.runId, false, 'A device left. Nothing was changed.', null); return; }
    this.measureSpot(ear, speakers, run.check, run.job).catch((e) => {
      console.error('Tuning failed:', e);
      if (this.run) this.finishCalib(false, 'Tuning failed. Please try again.');
    });
  }

  // ---- one speaker at a time, with a microphone held next to it ----
  /** The music stays silent from the first measurement until people say that they are done. */
  startNear(mic, id) {
    if (this.run) return;
    const d = this.devices.get(id);
    if (!d?.online || roleOf(d) !== 'speaker' || !mic || (d === mic && !d.ext)) return; // it cannot compare itself with itself
    this.pause();
    if (this.live.state.now?.playing) this.live.command('pause');
    this.movie.pause();
    this.calib.walk = true;
    this.keepWalk();
    const near = { mic: mic.id, id };
    if (d.ext) this.measureWide(mic, [d], { near });
    else this.nearPass(mic, d, near, 0);
  }

  keepWalk() {
    clearTimeout(this.walkTimer);
    this.walkTimer = setTimeout(() => this.endWalk(), this.opt.walkIdleMs);
    this.walkTimer.unref?.();
  }

  endWalk() {
    clearTimeout(this.walkTimer);
    if (!this.calib.walk) return;
    this.calib.walk = false;
    this.changed();
  }

  nearPass(mic, d, near, late) {
    const order = mic.ext ? [d.id] : [d.id, mic.id];
    const run = this.run = { runId: crypto.randomUUID(), order, record: [mic.id], rounds: 4, results: {}, near };
    // Both are heard in turn, so the listening device waits as long as the speaker is late.
    run.delays = Object.fromEntries(order.map((id) => [id, id === d.id ? Math.max(0, -late) : Math.max(0, late)]));
    this.calib = { ...this.calib, running: true, runId: run.runId, checking: false, step: 1 };
    this.chirp(run, [d, mic], { slotMs: this.opt.slotMs, expect: Object.fromEntries(order.map((id) => [id, Math.max(0, late)])), delays: run.delays, near: true });
  }

  solveNear(run) {
    const { near } = run;
    const mic = this.devices.get(near.mic);
    const d = this.devices.get(near.id);
    this.keepWalk();
    if (!mic?.online || !d?.online) { this.finishCalib(false, 'A device left. Nothing was changed.'); return; }
    if (run.wide) {
      const { [d.id]: late } = this.lateness(run);
      if (!isNum(late)) {
        this.finishCalib(false, `${mic.name} did not hear ${d.name}. Hold it closer to the speaker, turn the speaker up, and check that ${d.name} is still connected to it.`);
        return;
      }
      this.run = null;
      this.nearPass(mic, d, near, late);
      return;
    }
    const times = (id) => (run.results[mic.id] || []).filter((s) => s.deviceId === id && isNum(s.late)).map((s) => s.late - run.delays[id]);
    const seen = times(d.id);
    // A busy device loses blocks of its recording, which shifts all that follows. Neighbours in time are hardly ever torn apart.
    const heardAt = (id, round) => { const s = (run.results[mic.id] || []).find((x) => x.deviceId === id && x.round === round); return isNum(s?.late) ? s.late - run.delays[id] : NaN; };
    const gaps = mic.ext ? [] : [...Array(run.rounds).keys()].flatMap((k) => [heardAt(d.id, k) - heardAt(mic.id, k), heardAt(d.id, k + 1) - heardAt(mic.id, k)]).filter(isNum);
    const own = agreeing(gaps, 1.5, 3);
    const same = agreeing(seen, 1.5);
    if (!same.length && !own.length) {
      if (!seen.length && !d.ext && !near.wide) { this.run = null; near.wide = true; this.measureWide(mic, [d], { near }); return; } // perhaps it is a Bluetooth speaker after all
      this.finishCalib(false, seen.length > 1 ? `${d.name} arrives at a different moment each time. Keep both still and close together, and try again.`
        : `${mic.name} did not hear ${d.name}. Hold it closer to the speaker, turn the speaker up, and try again.`);
      return;
    }
    const heard = median(same.length ? same : seen);
    const key = own.length ? `${mic.id}:own` : near.key;
    this.live.log(`near "${mic.name}" hears "${d.name}" ${seen.map((x) => x.toFixed(2)).join(' ')}, itself ${times(mic.id).map((x) => x.toFixed(2)).join(' ') || '-'} (${key})`);
    this.near.add(key, d.id, own.length ? median(own) : heard, this.now());
    if (own.length && roleOf(mic) === 'speaker') this.near.add(key, mic.id, 0, this.now());
    d.late = heard;
    const groups = this.near.solve(this.now());
    const group = groups.find((g) => d.id in g.late);
    const ids = Object.keys(group.late).filter((id) => this.devices.has(id));
    const left = this.speakers().filter((x) => !(x.id in group.late) && !x.tuned).map((x) => x.name);
    if (ids.length < 2 || this.near.heardBy(key) < 2) { // one number of a microphone says nothing
      const before = groups.length > 1;
      this.remember(d);
      this.finishCalib(true, before ? `${d.name} is measured. ${mic.name} was not used before, so also measure one speaker that is already done.` : `${d.name} is measured. Now measure another one, so that they can be compared.`);
      return;
    }
    const trims = trimsFor(Object.fromEntries(ids.map((id) => [id, group.late[id]])), ids.map((id) => this.devices.get(id)), group.last);
    for (const id of ids) {
      const x = this.devices.get(id);
      this.applyDevice(x, { trim: trims[id] });
      x.tuned = true;
      this.remember(x);
    }
    const first = ids.reduce((a, b) => (group.late[b] < group.late[a] ? b : a));
    const gap = group.late[d.id] - group.late[first];
    const text = gap >= 1 ? `${d.name} is ${Math.round(gap)} ms later than ${this.devices.get(first).name}. That is corrected now.` : `${d.name} is measured.`;
    this.finishCalib(true, `${text} ${left.length ? `Still to do: ${listNames(left)}.` : 'Everything is measured. Press Done to play.'}`, { trims });
  }

  nextPass(run, check) {
    const ear = this.devices.get(run.listener);
    const speakers = this.speakers().filter((d) => run.order.includes(d.id));
    if (run.job.runs >= 3 || !ear?.online || speakers.length !== run.order.length) return false;
    this.run = null;
    this.measureSpot(ear, speakers, check, run.job).catch((e) => {
      console.error('Tuning failed:', e);
      if (this.run) this.finishCalib(false, 'Tuning failed. Please try again.');
    });
    return true;
  }

  /** Delays so that arrivals (ms, without any delay) meet; `move` = new places, or null to leave the map alone. */
  tuneTo(math, order, arrive, move, listen, levels) {
    const devices = order.map((id) => this.devices.get(id)).filter(Boolean).map((d) => ({ id: d.id, x: move?.[d.id]?.x ?? d.x, y: move?.[d.id]?.y ?? d.y }));
    const geo = math.geometricDelays(devices, { ...this.room, mode: 'spot', listen });
    // What was measured at the spot decides. The trim is the part of it that the map does not explain.
    const trims = Object.fromEntries(devices.map((d) => [d.id, -arrive[d.id] - geo[d.id]]));
    const low = Math.min(...Object.values(trims));
    if (Object.values(trims).some((v) => !isNum(v) || v - low > MAX_TRIM)) return null;
    for (const v of devices) {
      const d = this.devices.get(v.id);
      this.applyDevice(d, { x: v.x, y: v.y, trim: trims[v.id] - low, level: levels?.[v.id] });
      d.tuned = true;
      this.remember(d);
    }
    this.changed();
    return trims;
  }

  async solveSpot(run) {
    const { slotMs } = this.opt;
    const { job } = run;
    const name = (id) => this.devices.get(id)?.name || 'a laptop';
    const math = await this.loadCalibMath();
    if (this.run !== run) return;
    const { heard, loud, missing } = math.arrivals({ order: run.order, slots: run.results[run.listener], slotMs });
    const ear = name(run.listener);
    const ids = Object.keys(heard);
    this.live.log(`tune pass ${job.runs} ${run.check ? 'check' : 'full'} at "${ear}": ${run.order.map((id) => `"${name(id)}" ${isNum(heard[id]) ? heard[id].toFixed(2) : 'not heard'}${isNum(loud[id]) ? ` ${loud[id].toFixed(1)}dB` : ''}${run.delays ? ` delay ${run.delays[id].toFixed(2)}` : ''}`).join(', ')}`);
    if (missing.length) {
      if (ids.length && this.nextPass(run, run.check)) return;
      const them = missing.length > 1 ? 'them' : 'it';
      this.finishCalib(false, ids.length ? `${ear} did not hear ${listNames(missing.map(name))}. Turn ${them} up, or take ${them} out of the room, and try again. If the sound comes out of a Bluetooth speaker or a TV, turn on “Bluetooth speaker or TV” for that device.`
        : `${ear} heard none of the laptops. Allow its microphone, keep its screen on, turn the laptops up, and try again.`);
      return;
    }

    // Arrival times as if nobody had a delay, around their middle, so that passes can be compared.
    const middle = (l) => { const o = [...l].sort((p, q) => p - q); return (o[(o.length - 1) >> 1] + o[o.length >> 1]) / 2; };
    const raw = Object.fromEntries(ids.map((id) => [id, heard[id] - (run.delays?.[id] || 0)]));
    const mid = middle(Object.values(raw));
    for (const id of ids) raw[id] -= mid;

    if (run.check) {
      const first = Math.min(...Object.values(heard));
      const spread = Math.max(...Object.values(heard)) - first;
      const db = Object.values(loud);
      const loudness = db.length === ids.length ? Math.max(...db) - Math.min(...db) : null;
      const spot = { spread, loudness, late: Object.fromEntries(ids.map((id) => [id, heard[id] - first])) };
      const ms = (v) => (v < 0.1 ? 'less than 0.1' : v.toFixed(1));
      const text = `Measured at ${ear}: all laptops arrive within ${ms(spread)} ms of each other${loudness === null ? '' : `, loudness within ${loudness.toFixed(1)} dB`}.`;
      if (!job.passes.length) { // only a check was asked for
        this.finishCalib(spread < 3, spread < 3 ? text : `${text} Press “Tune the room to this spot” to correct that.`, { spot });
        return;
      }
      job.passes.push(raw);
      if (spread <= 1) { this.finishCalib(true, job.about + text, { ...job.results, spot }); return; }
      const apart = (p, q) => Math.max(...ids.map((id) => Math.abs(p[id] - q[id])));
      if (job.passes.length < 3 && apart(...job.passes) > 3 && this.nextPass(run, true)) return;
      // Two passes: their mean. Three: per laptop the mean of the two that agree best.
      const best = {};
      const doubt = {};
      for (const id of ids) {
        const v = job.passes.map((p) => p[id]).sort((p, q) => p - q);
        const i = v.length > 2 && v[2] - v[1] < v[1] - v[0] ? 1 : 0;
        best[id] = (v[i] + v[i + 1]) / 2;
        doubt[id] = v[i + 1] - v[i];
      }
      this.tuneTo(math, run.order, best, null, this.room.listen);
      const shaky = ids.filter((id) => doubt[id] > 3);
      const off = Math.max(...Object.values(doubt));
      delete spot.late; // those numbers were from before the last correction
      if (shaky.length) {
        this.finishCalib(false, `${listNames(shaky.map(name))} ${shaky.length > 1 ? 'arrive' : 'arrives'} at a different moment each time (up to ${off.toFixed(0)} ms), so tuning cannot fix ${shaky.length > 1 ? 'them' : 'it'}. This happens with phones, Bluetooth speakers, or a blocked path. Take ${shaky.length > 1 ? 'them' : 'it'} out of the room or move ${shaky.length > 1 ? 'them' : 'it'}. The others are tuned.`, { ...job.results, spot });
      } else this.finishCalib(true, `${job.about}Measured ${job.passes.length} times and averaged, good to about ${ms(off / 2)} ms.`, { ...job.results, spot });
      return;
    }

    // Where is everything? Any three laptops with a microphone are enough to place the rest and this device.
    const target = this.devices.get(run.listener);
    if (!target) { this.finishCalib(false, 'The listening device left. Nothing was changed.'); return; }
    const now = run.order.map((id) => this.devices.get(id)).filter(Boolean).map(({ id, name: n, x, y }) => ({ id, name: n, x, y }));
    const mics = run.order.filter((id) => run.results[id]?.length);
    let found = null;
    try {
      found = math.solveRoom({ order: run.order, results: run.results, listener: run.listener, slotMs, devices: now, room: structuredClone(this.room) });
    } catch (e) { console.error('Places not solved:', e); }
    const spots = () => JSON.stringify([...run.order, run.listener].map((id) => { const d = this.devices.get(id); return [id, d?.x, d?.y]; }));
    const measured = this.measuredPlaces === spots();
    const places = found?.places || {};
    // Small differences are the error of measurement, not somebody moving a laptop: leave the map as it is.
    // Places that were set by hand are always replaced by measured ones.
    const moved = Object.entries(places).filter(([id, p]) => {
      const d = this.devices.get(id);
      return d && Math.hypot(p.x - d.x, p.y - d.y) > (!measured ? 0 : id === run.listener ? 0.15 : 0.2);
    }).map(([id]) => id);
    if (moved.length) {
      // If only one thing moved, only that one moves on the map.
      const put = !measured || moved.length > 1 ? places : { [moved[0]]: places[moved[0]] };
      this.placeAll(put);
      this.measuredPlaces = spots();
    }
    const listen = { ...this.room.listen };
    this.live.log(`  mics ${mics.length}/${run.order.length}; ${found ? `${Object.entries(places).map(([id, p]) => `"${name(id)}" ${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ')}; phone fit ${found.fit?.toFixed(2)}; misfit ${found.misfit.toFixed(2)}; not placed ${found.unplaced.map(name).join(', ') || '-'}; solved without ${found.left.map(name).join(', ') || '-'}` : 'places not solved'}; moved ${moved.length}`);
    const levels = math.spotLevels(run.order.map((id) => { const d = this.devices.get(id); return { id, x: d.x, y: d.y }; }), loud, listen);
    const trims = this.tuneTo(math, run.order, raw, null, listen, levels);
    if (!trims) {
      this.finishCalib(false, `One laptop seems to be more than ${MAX_TRIM} ms late, which is too much. Its delay was not changed. Check its connection and try again.`);
      return;
    }
    const deaf = run.order.filter((id) => !mics.includes(id) && !this.devices.get(id)?.ext).map(name);
    const lost = (found?.unplaced || []).map(name);
    const before = found && places[run.listener]
      ? `${lost.length ? `The room is tuned, and all but ${listNames(lost)} are placed on the map.` : 'The room is tuned and everything is placed on the map.'} If the map is turned or mirrored compared with your room, use the buttons under it. `
      : `The room is tuned to ${ear}, but the map was not measured. ${run.order.length < 3 ? 'That takes three laptops.' : mics.length < 3 ? deaf.length ? `Allow the microphone on ${listNames(deaf)}.` : 'Drag the speakers to where they stand.' : 'The laptops did not hear each other clearly: make it quiet, turn them up and try again.'} `;
    const full = found?.base;
    job.passes = [raw];
    job.about = before + (this.loudnessNote(levels).trim() + ' ').trimStart();
    job.results = { trims, distances: full?.distances, positions: found?.places, quality: full?.quality ?? null, acoustics: isObj(full?.acoustics) ? full.acoustics : null };
    if (!this.nextPass(run, true)) this.finishCalib(true, job.about.trim(), job.results);
  }

  finishCalib(ok, message, results = null) {
    clearTimeout(this.run.timer);
    const { runId } = this.run;
    this.run = null;
    this.reportCalib(runId, ok, message, results);
  }

  reportCalib(runId, ok, message, results) {
    this.calib = {
      running: false,
      walk: !!this.calib.walk,
      runId,
      last: { when: Date.now(), ok, message, quality: results?.quality ?? null, acoustics: results?.acoustics ?? null, spot: results?.spot ?? null },
    };
    this.broadcast({ t: 'calibDone', runId, ok, message, results, walk: this.calib.walk });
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
          rtt: n(m.rtt), errMs: n(m.errMs), playing: m.playing === true, micOk: m.micOk === true, clockErr: n(m.clockErr),
          trackId: typeof m.trackId === 'string' ? m.trackId.slice(0, 255) : null,
          audio: m.audio === 'blocked' ? 'blocked' : 'ok', sounding: m.sounding === true,
          outMs: isNum(m.outMs) ? clamp(m.outMs, 0, 4000) : 0, bufferedMs: n(m.liveBufferedMs), underruns: n(m.underruns), duration: n(m.duration),
        };
        this.live.noteUnderruns(d.id, m.underruns);
        this.live.noteOutput(d.status.outMs);
        this.changed(250);
        break;
      }
      case 'device': {
        const target = this.devices.get(m.id);
        if (!target || !isObj(m.patch)) return;
        if ('role' in m.patch || 'ext' in m.patch || 'listener' in m.patch) this.live.log(`"${d.name}" sets "${target.name}" from ${roleOf(target)} to ${JSON.stringify({ role: m.patch.role, listener: m.patch.listener, ext: m.patch.ext }).slice(0, 120)}`);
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
        else if (m.action === 'check') this.startSpotCalib(true);
        else if (m.action === 'near') this.startNear(d, m.id);
        else if (m.action === 'done') this.endWalk();
        else if (m.action === 'cancel' && this.run) this.finishCalib(false, 'Calibration was cancelled. Nothing was changed.');
        break;
      case 'layout': if (!this.run) this.turnMap({ turn: isNum(m.turn) ? clamp(m.turn, -180, 180) : 0, mirror: m.mirror === true }); break;
      case 'restart': this.onRestart?.(); break;
      case 'live':
        if (m.action === 'start' && ['app', 'tab'].includes(m.source)) {
          if (this.run) this.finishCalib(false, 'Calibration was stopped because music was started.');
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
      case 'calibResult': this.calibResult(d, m); break;
      case 'oops': if (typeof m.text === 'string') this.live.log(`page of "${d.name}": ${m.text.replace(/[\u0000-\u001f]+/g, ' ').slice(0, 300)}`); break;
      default:
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.sweeper);
    clearTimeout(this.sendTimer);
    clearTimeout(this.loadTimer);
    clearTimeout(this.run?.timer);
    clearTimeout(this.walkTimer);
    this.run = null;
    this.store.flush();
    this.movie.shutdown();
    await this.live.close();
  }
}

module.exports = { Room };
