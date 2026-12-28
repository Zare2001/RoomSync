// Room map: heat canvas (arrival spread, ms) under an SVG layer with draggable tokens.
import { SPEED, dist, geometricDelays, arrivalSpread, spreadStats, lowerBound } from './geom.js';
import { roles } from './spatial.js';

const NS = 'http://www.w3.org/2000/svg';
export const ECHO_MS = 20;
const MAX_MS = 30, BAND = 1.25;
const STOPS = [[0, 250, 253, 251], [5, 207, 230, 235], [10, 150, 200, 217], [15, 96, 161, 197], [19.99, 58, 121, 172],
  [20, 214, 120, 174], [30, 163, 31, 106]];

function colorAt(ms) {
  const v = Math.max(0, Math.min(MAX_MS, ms));
  let i = 1;
  while (i < STOPS.length - 1 && v >= STOPS[i][0]) i++;
  const a = STOPS[i - 1], b = STOPS[i], f = (v - a[0]) / (b[0] - a[0]);
  return [1, 2, 3].map(k => Math.round(a[k] + (b[k] - a[k]) * f));
}
const LUT = (() => {
  const n = Math.ceil(MAX_MS / BAND) + 1, out = new Uint32Array(n);
  for (let i = 0; i < n; i++) { const [r, g, b] = colorAt(i * BAND); out[i] = (255 << 24 | b << 16 | g << 8 | r) >>> 0; }
  return out;
})();
const pix = ms => LUT[Math.min(LUT.length - 1, Math.max(0, Math.floor(ms / BAND)))];

export function paintRamp(canvas) {
  const g = canvas.getContext('2d'), img = g.createImageData(canvas.width, canvas.height), px = new Uint32Array(img.data.buffer);
  for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) px[y * canvas.width + x] = pix(x / canvas.width * MAX_MS);
  g.putImageData(img, 0, 0);
}

/** Evaluate on a coarse grid, interpolate the values, then band: crisp contours at little cost. */
export function paintHeat(canvas, devices, delays, room, pxW = 560) {
  const W = Math.max(2, Math.round(pxW)), H = Math.max(2, Math.round(pxW * room.h / room.w));
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  const g = canvas.getContext('2d');
  const nx = Math.max(12, Math.round(64 * Math.min(1, room.w / room.h))), ny = Math.max(12, Math.round(64 * Math.min(1, room.h / room.w)));
  const grid = new Float32Array((nx + 1) * (ny + 1));
  if (devices.length > 1) {
    const p = { x: 0, y: 0 };
    for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) {
      p.x = i / nx * room.w; p.y = j / ny * room.h;
      grid[j * (nx + 1) + i] = arrivalSpread(devices, delays, p);
    }
  }
  const img = g.createImageData(W, H), px = new Uint32Array(img.data.buffer);
  for (let y = 0; y < H; y++) {
    const gy = y / (H - 1) * ny, j = Math.min(ny - 1, gy | 0), fy = gy - j, r0 = j * (nx + 1), r1 = r0 + nx + 1;
    for (let x = 0; x < W; x++) {
      const gx = x / (W - 1) * nx, i = Math.min(nx - 1, gx | 0), fx = gx - i;
      const a = grid[r0 + i] + (grid[r0 + i + 1] - grid[r0 + i]) * fx, b = grid[r1 + i] + (grid[r1 + i + 1] - grid[r1 + i]) * fx;
      px[y * W + x] = pix(a + (b - a) * fy);
    }
  }
  g.putImageData(img, 0, 0);
}

export const el = (tag, attrs = {}, parent) => {
  const n = document.createElementNS(NS, tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  parent?.append(n);
  return n;
};
const setText = (n, s) => { if (n.textContent !== s) n.textContent = s; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/* ---------- viewing direction: degrees, 0 = up, clockwise ---------- */
const RAD = Math.PI / 180, HANDLE_R = 54, ORBIT_R = 36, CONE = 32;
const wrap = d => ((d % 360) + 360) % 360;
const turnBy = (from, to) => wrap(to - from + 180) - 180; // shortest way, -180..180
const bearing = (from, to) => wrap(Math.atan2(to.x - from.x, from.y - to.y) / RAD);
const middle = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** The two laptops nearest to straight ahead, or null. */
function frontPair(devices, listen, facing, within = 100) {
  const near = devices.filter(d => dist(d, listen) > 0.15).map(d => ({ d, off: Math.abs(turnBy(facing, bearing(listen, d))) }))
    .filter(e => e.off <= within).sort((a, b) => a.off - b.off);
  return near.length > 1 ? [near[0].d, near[1].d] : null;
}

/** Direction to the middle of the two laptops in front. If you look away from such a pair, the two that stand closest together as seen from the spot. Null if there is no such middle. */
export { bearing, dist };
export function screenFacing(devices, listen, facing = 0) {
  const ds = devices.filter(d => dist(d, listen) > 0.15);
  if (ds.length < 2) return ds.length ? bearing(listen, ds[0]) : null;
  let pair = frontPair(ds, listen, facing, 60);
  if (!pair) {
    let best = 180;
    ds.forEach((a, i) => ds.slice(i + 1).forEach(b => { const gap = Math.abs(turnBy(bearing(listen, a), bearing(listen, b))); if (gap < best) { best = gap; pair = [a, b]; } }));
  }
  const m = pair && middle(...pair);
  return m && dist(m, listen) > 0.1 ? bearing(listen, m) : null;
}

export class RoomMap {
  /** cb: move(kind 'device'|'listen', id, {x,y}, held), turn(deg, held), stats({count,spot,worst,floor,fusedShare}) */
  constructor(root, cb) {
    this.root = root; this.cb = cb;
    this.canvas = document.createElement('canvas');
    this.canvas.setAttribute('aria-hidden', 'true');
    this.svg = el('svg', { role: 'group', 'aria-label': 'Room map. Focus a laptop or the listening spot and use the arrow keys to move it. Focus the viewing direction and use the arrow keys to turn it.' });
    root.append(this.canvas, this.svg);
    const fade = el('radialGradient', { id: 'coneFade', gradientUnits: 'userSpaceOnUse', cx: 0, cy: 0, r: 1 }, el('defs', {}, this.svg));
    el('stop', { offset: 0, 'stop-color': '#f4b92f', 'stop-opacity': .6 }, fade);
    el('stop', { offset: 1, 'stop-color': '#f4b92f', 'stop-opacity': 0 }, fade);
    this.fade = fade;
    this.gFrame = el('g', {}, this.svg);
    this.gScene = el('g', { class: 'scene' }, this.svg);
    this.cone = el('path', { class: 'cone', fill: 'url(#coneFade)' }, this.gScene);
    this.gLinks = el('g', {}, this.svg);
    this.gTokens = el('g', {}, this.svg);
    this.gLabels = el('g', {}, this.svg);
    this.gOrbit = el('g', { class: 'orbit', visibility: 'hidden' }, this.svg);
    el('circle', { class: 'orbit-path', r: ORBIT_R }, this.gOrbit);
    this.orbitMark = el('g', {}, this.gOrbit);
    const back = Math.PI / 3; // a tail, so that the direction shows on a still picture too
    el('path', { class: 'orbit-tail', d: `M${-Math.sin(back) * ORBIT_R} ${-Math.cos(back) * ORBIT_R}A${ORBIT_R} ${ORBIT_R} 0 0 1 0 ${-ORBIT_R}` }, this.orbitMark);
    el('circle', { class: 'orbit-dot', cy: -ORBIT_R, r: 6.5 }, this.orbitMark);
    this.makeArrow();
    this.big = el('text', { class: 'big' }, this.svg);
    this.probe = el('text', { class: 'probe' }, this.svg);
    this.tokens = new Map(); this.links = new Map();
    this.devices = []; this.room = null; this.heatCost = 0; this.heatAt = 0;
    new ResizeObserver(() => this.draw()).observe(root);
    this.svg.addEventListener('pointermove', e => this.onProbe(e));
    this.svg.addEventListener('pointerleave', () => setText(this.probe, ''));
  }

  update({ devices, room, myId, chirpId, earName = '' }) {
    this.earName = earName;
    this.devices = devices; this.room = room; this.movie = room.scene === 'movie';
    this.root.classList.toggle('movie', this.movie);
    // While the handle is held, the hand is right and the echoed state is late.
    if (!this.turning) this.facing = wrap(+room.facing || 0); this.myId = myId; this.chirpId = chirpId;
    this.online = devices.filter(d => d.online);
    this.root.style.setProperty('--ar', Math.max(0.6, room.w / room.h));
    this.draw();
  }

  draw() {
    const W = this.root.clientWidth, H = this.root.clientHeight, r = this.room;
    if (!r || !W || !H) return;
    const pad = 24;
    const s = this.scale = Math.min((W - pad * 2) / r.w, (H - pad * 2) / r.h);
    this.ox = Math.round((W - r.w * s) / 2); this.oy = Math.round((H - r.h * s) / 2);
    this.svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    Object.assign(this.canvas.style, { left: this.ox + 'px', top: this.oy + 'px', width: r.w * s + 'px', height: r.h * s + 'px' });
    this.drawFrame(W, H);
    this.roles = roles(this.online, { ...r, facing: this.facing });
    this.drawTokens();
    this.drawLinks();
    this.drawView();
    const key = JSON.stringify([r.w, r.h, r.mode, r.listen, this.movie, W, H, this.online.map(d => [d.id, d.x, d.y])]);
    if (key !== this.heatKey) { this.heatKey = key; this.scheduleHeat(); }
  }

  px(p) { return [this.ox + p.x * this.scale, this.oy + p.y * this.scale]; }

  drawFrame(W, H) {
    const { w, h } = this.room, s = this.scale, key = [W, H, w, h].join();
    if (key === this.frameKey) return;
    this.frameKey = key;
    this.gFrame.replaceChildren();
    const x0 = this.ox, y0 = this.oy, t = 6;
    // One frame segment is one metre.
    const seg = (x, y, ww, hh, i) => el('rect', { x, y, width: ww, height: hh, fill: i % 2 ? '#fbfdfd' : '#12263f', stroke: '#12263f' }, this.gFrame);
    for (let i = 0; i < w; i++) { const l = Math.min(1, w - i) * s; seg(x0 + i * s, y0 - t, l, t, i); seg(x0 + i * s, y0 + h * s, l, t, i); }
    for (let i = 0; i < h; i++) { const l = Math.min(1, h - i) * s; seg(x0 - t, y0 + i * s, t, l, i); seg(x0 + w * s, y0 + i * s, t, l, i); }
    const every = s < 24 ? 5 : s < 45 ? 2 : 1;
    for (let i = every; i <= w; i += every) setText(el('text', { x: x0 + i * s, y: y0 - t - 5 }, this.gFrame), i === every ? i + ' m' : String(i));
    for (let i = every; i <= h; i += every) setText(el('text', { x: x0 - t - 10, y: y0 + i * s + 4 }, this.gFrame), String(i));
  }

  makeToken(kind, id) {
    const g = el('g', { class: 'token' + (kind === 'listen' ? ' spot' : ''), tabindex: 0, role: 'button', 'aria-roledescription': 'movable item' }, this.gTokens);
    el('circle', { class: 'hit', r: 30 }, g);
    el('circle', { class: 'ring', r: kind === 'listen' ? 20 : 29 }, g);
    let bar = null;
    if (kind === 'screen') { g.classList.add('screen'); bar = el('rect', { y: -5, height: 10, rx: 1 }, g); }
    else if (kind === 'listen') { el('circle', { class: 'head', r: 13 }, g); el('circle', { class: 'dot', r: 3.5 }, g); }
    else {
      el('rect', { class: 'lap', x: -19, y: -14, width: 38, height: 27, rx: 3 }, g);
      el('path', { class: 'keys', d: 'M-13 -8H13M-13 -3H13M-6 6H6' }, g);
    }
    const label = el('text', { class: 'name', y: 31 }, g), role = el('text', { class: 'role' }, g);
    const tok = { g, label, role, kind, id, bar, pos: { x: 0, y: 0 } };
    const at = e => { const b = this.svg.getBoundingClientRect(); return { x: (e.clientX - b.left - this.ox) / this.scale, y: (e.clientY - b.top - this.oy) / this.scale }; };
    const move = (p, held) => {
      const q = { x: +clamp(p.x, 0, this.room.w).toFixed(3), y: +clamp(p.y, 0, this.room.h).toFixed(3) };
      tok.pos = q; this.cb.move(kind, id, q, held);
    };
    g.addEventListener('pointerdown', e => {
      if (e.button) return;
      const p = at(e);
      tok.grab = { dx: tok.pos.x - p.x, dy: tok.pos.y - p.y, ptr: e.pointerId, moved: false };
      g.setPointerCapture(e.pointerId); g.classList.add('drag');
      g.focus({ focusVisible: false, preventScroll: true });
      e.preventDefault();
    });
    g.addEventListener('pointermove', e => {
      if (tok.grab?.ptr !== e.pointerId) return;
      const p = at(e); tok.grab.moved = true;
      move({ x: p.x + tok.grab.dx, y: p.y + tok.grab.dy }, true);
    });
    const end = e => {
      if (tok.grab?.ptr !== e.pointerId) return;
      const moved = tok.grab.moved; tok.grab = null; g.classList.remove('drag');
      if (moved) move(tok.pos, false);
    };
    g.addEventListener('pointerup', end); g.addEventListener('pointercancel', end); g.addEventListener('lostpointercapture', end);
    g.addEventListener('keydown', e => {
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!d || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      const step = e.shiftKey ? 0.5 : 0.1;
      move({ x: tok.pos.x + d[0] * step, y: tok.pos.y + d[1] * step }, false);
    });
    return tok;
  }

  drawTokens() {
    const seen = new Set();
    const place = (kind, id, pos, name) => {
      const key = kind + ':' + id; seen.add(key);
      let t = this.tokens.get(key);
      if (!t) this.tokens.set(key, t = this.makeToken(kind, id));
      t.pos = { x: clamp(+pos.x || 0, 0, this.room.w), y: clamp(+pos.y || 0, 0, this.room.h) };
      const [x, y] = this.px(t.pos);
      t.g.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
      const role = this.movie && kind === 'device' && this.roles[id]?.label || '';
      // The listening spot's name keeps clear of the arrow and of the 8D ring; everything keeps clear of the lower edge.
      const gap = kind === 'listen' && this.orbit ? 58 : 31, low = this.oy + this.room.h * this.scale + 14;
      const up = y + gap + (role ? 17 : 0) > low || kind === 'listen' && Math.abs(turnBy(180, this.facing)) < 80 && y - gap > this.oy;
      t.label.setAttribute('y', up ? (role ? -38 : 10 - gap) : gap);
      t.role.setAttribute('y', up ? -21 : gap + 17);
      const short = name.length > 18 ? name.slice(0, 17) + '…' : name, half = short.length * 3.9 + 4, w = this.root.clientWidth;
      const nx = x < half ? half - x : x > w - half ? w - half - x : 0;
      t.label.setAttribute('x', nx); t.role.setAttribute('x', nx);
      setText(t.label, short); setText(t.role, role);
      t.g.setAttribute('aria-label', `${name}${role && ', ' + role}, ${t.pos.x.toFixed(1)} metres from the left, ${t.pos.y.toFixed(1)} metres from the top`);
      return t;
    };
    for (const d of this.devices) {
      const t = place('device', d.id, d, d.name || 'Laptop');
      t.g.classList.toggle('mine', d.id === this.myId);
      t.g.classList.toggle('off', !d.online);
      t.g.classList.toggle('chirp', d.id === this.chirpId);
      t.g.classList.toggle('testing', d.id === this.test?.id);
      const side = this.movie && d.online ? this.roles[d.id]?.role : '';
      t.g.classList.toggle('front', !!side && side.startsWith('front'));
      t.g.classList.toggle('behind', !!side && !side.startsWith('front'));
    }
    place('listen', '', this.room.listen, this.earName || 'Listening spot').g.classList.toggle('ear-on', !!this.earName);
    if (this.movie) {
      const c = this.screenPlace(), t = place('screen', '', c, 'Screen');
      t.bar.setAttribute('x', -c.wide / 2); t.bar.setAttribute('width', c.wide); t.bar.setAttribute('transform', `rotate(${c.angle})`);
    }
    for (const [k, t] of this.tokens) if (!seen.has(k)) { t.g.remove(); this.tokens.delete(k); }
  }

  /** Where the monitor is: where people put it, otherwise between the two laptops in front, never outside the room. */
  screenPlace() {
    const { listen, w, h, screen: c } = this.room, f = this.facing, s = this.scale, sin = Math.sin(f * RAD), cos = Math.cos(f * RAD);
    const pair = frontPair(this.online, listen, f), wide = clamp((pair ? dist(...pair) * .5 : 1.2) * s, 40, 1.2 * s + 10);
    if (c) return { x: c.x, y: c.y, angle: c.angle || 0, wide };
    const ahead = p => (p.x - listen.x) * sin - (p.y - listen.y) * cos;
    const wall = Math.min(sin > 1e-6 ? (w - listen.x) / sin : sin < -1e-6 ? -listen.x / sin : 1e9, cos > 1e-6 ? listen.y / cos : cos < -1e-6 ? (listen.y - h) / cos : 1e9);
    const far = Math.max(0, Math.min(wall - 8 / s, Math.max(pair ? ahead(middle(...pair)) : 2, 1)));
    return { x: listen.x + sin * far, y: listen.y - cos * far, angle: f, wide };
  }

  /* ---------- viewing direction ---------- */
  makeArrow() {
    const g = this.arrow = el('g', { class: 'turn', tabindex: 0, role: 'slider', 'aria-label': 'Viewing direction', 'aria-valuemin': 0, 'aria-valuemax': 359 }, this.svg);
    el('path', { class: 'shaft', d: `M0 -15V${11 - HANDLE_R}` }, g);
    el('circle', { class: 'hit', cy: -HANDLE_R, r: 22 }, g);
    el('circle', { class: 'ring', cy: -HANDLE_R, r: 17 }, g);
    el('circle', { class: 'knob', cy: -HANDLE_R, r: 11 }, g);
    el('path', { class: 'tip', d: `M-5 ${3 - HANDLE_R}L0 ${-4 - HANDLE_R}L5 ${3 - HANDLE_R}` }, g);
    const angle = e => {
      const b = this.svg.getBoundingClientRect(), [x, y] = this.px(this.room.listen);
      const dx = e.clientX - b.left - x, dy = e.clientY - b.top - y;
      return Math.hypot(dx, dy) < 6 ? null : wrap(Math.atan2(dx, -dy) / RAD); // too close to the centre to mean anything
    };
    const set = (deg, held) => { this.facing = Math.round(wrap(deg) * 10) / 10 % 360; this.draw(); this.cb.turn?.(this.facing, held); };
    g.addEventListener('pointerdown', e => {
      if (e.button || this.turning) return;
      const a = angle(e);
      this.turning = { ptr: e.pointerId, off: a == null ? 0 : turnBy(a, this.facing), moved: false };
      g.setPointerCapture(e.pointerId); g.classList.add('drag');
      g.focus({ focusVisible: false, preventScroll: true });
      e.preventDefault();
    });
    g.addEventListener('pointermove', e => {
      if (this.turning?.ptr !== e.pointerId) return;
      const a = angle(e);
      if (a == null) return;
      this.turning.moved = true;
      set(this.snap(wrap(a + this.turning.off)), true);
    });
    const end = e => {
      if (this.turning?.ptr !== e.pointerId) return;
      const moved = this.turning.moved; this.turning = null; g.classList.remove('drag');
      if (moved) set(this.facing, false);
    };
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) g.addEventListener(ev, end);
    g.addEventListener('keydown', e => {
      const d = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
      if (!d || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault(); set(this.facing + d * (e.shiftKey ? 1 : 5), false);
    });
  }

  /** Light snapping: first to the middle of the two laptops in front, then to every 45 degrees. */
  snap(deg) {
    const pair = frontPair(this.online, this.room.listen, deg), m = pair && middle(...pair);
    if (m && dist(m, this.room.listen) > 0.1) { const b = bearing(this.room.listen, m); if (Math.abs(turnBy(deg, b)) < 4) return b; }
    const q = Math.round(deg / 45) * 45;
    return Math.abs(deg - q) < 3 ? wrap(q) : deg;
  }

  /** Where "Turn me towards the screen" would look, or null. */
  screenFacing() { return this.room?.screen ? bearing(this.room.listen, this.room.screen) : this.room ? screenFacing(this.online, this.room.listen, this.facing) : null; }

  drawView() {
    const { listen, h } = this.room, [x, y] = this.px(listen), f = this.facing, s = this.scale;
    this.arrow.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${f})`);
    this.gOrbit.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
    const deg = Math.round(f) % 360;
    this.arrow.setAttribute('aria-valuenow', deg);
    this.arrow.setAttribute('aria-valuetext', `${deg} degrees, towards the ${['top', 'top right', 'right', 'bottom right', 'bottom', 'bottom left', 'left', 'top left'][Math.round(f / 45) % 8]} of the map`);
    this.gScene.setAttribute('visibility', this.movie ? 'visible' : 'hidden');
    if (this.movie) {
      const r = Math.max(60, dist(listen, this.screenPlace()) * s);
      const px = CONE * RAD, cx = Math.sin(px) * r, cy = -Math.cos(px) * r;
      this.fade.setAttribute('r', r);
      this.cone.setAttribute('d', `M0 0L${-cx} ${cy}A${r} ${r} 0 0 1 ${cx} ${cy}Z`);
      this.cone.setAttribute('transform', `translate(${x} ${y}) rotate(${f})`);
    }
    // Speaker test: the role in large letters beside the laptop, always inside the map.
    const d = this.test && this.devices.find(e => e.id === this.test.id);
    setText(this.big, d ? this.test.label : '');
    if (d) {
      const [dx, dy] = this.px(d), half = this.big.getComputedTextLength() / 2 + 8, W = this.root.clientWidth;
      this.big.setAttribute('x', clamp(dx, half, Math.max(half, W - half)));
      this.big.setAttribute('y', dy > this.oy + h * s / 2 ? dy - (this.movie ? 58 : 42) : dy + (this.movie ? 82 : 66));
    }
  }

  /** {id, label} of the laptop that sounds in the speaker test, or null. */
  setTest(t) {
    if (this.test?.id === t?.id && this.test?.label === t?.label) return;
    this.test = t; this.draw();
  }

  /** angle(): degrees 0..360 clockwise from the viewing direction, or null for "hide"; pass null to end it. */
  setOrbit(angle) {
    if (!!angle === !!this.orbit) { this.orbit = angle; return; }
    this.orbit = angle;
    this.gOrbit.setAttribute('visibility', angle ? 'visible' : 'hidden');
    this.draw();
    if (!angle) return;
    const calm = matchMedia('(prefers-reduced-motion:reduce)').matches;
    const step = () => {
      if (!this.orbit) return;
      const a = this.orbit();
      if (a != null) this.orbitMark.setAttribute('transform', `rotate(${wrap(this.facing + a).toFixed(1)})`);
      if (calm) setTimeout(step, 1000); else requestAnimationFrame(step);
    };
    cancelAnimationFrame(this.orbitRaf); this.orbitRaf = requestAnimationFrame(step);
  }

  drawLinks() {
    const ds = this.movie ? [] : this.online, // in a movie the roles matter, not the distances
      seen = new Set(), labelled = ds.length <= 4;
    for (let i = 0; i < ds.length; i++) for (let j = i + 1; j < ds.length; j++) {
      const a = ds[i], b = ds[j], key = a.id + '|' + b.id; seen.add(key);
      let l = this.links.get(key);
      if (!l) this.links.set(key, l = { line: el('line', { class: 'link' }, this.gLinks), label: el('text', {}, this.gLabels) });
      const [x1, y1] = this.px(a), [x2, y2] = this.px(b), len = Math.hypot(x2 - x1, y2 - y1);
      for (const [k, v] of Object.entries({ x1, y1, x2, y2 })) l.line.setAttribute(k, v);
      // Slide the label along the line if the listening spot covers the middle.
      const [lx, ly] = this.px(this.room.listen);
      const near = q => { const dx = x1 + (x2 - x1) * q - lx, dy = y1 + (y2 - y1) * q - ly; return Math.abs(dx) < 105 && dy > -26 && dy < (this.orbit ? 76 : 46) || Math.hypot(dx - Math.sin(this.facing * RAD) * HANDLE_R, (dy + Math.cos(this.facing * RAD) * HANDLE_R) * 2) < 66; };
      const f = near(.5) ? [.36, .64, .28, .72].find(q => !near(q)) : .5;
      const m = dist(a, b);
      if (f) { l.label.setAttribute('x', x1 + (x2 - x1) * f); l.label.setAttribute('y', y1 + (y2 - y1) * f + 4); }
      setText(l.label, labelled && f && len > 110 ? `${m.toFixed(1)} m, ${(m / SPEED * 1000).toFixed(1)} ms` : '');
    }
    for (const [k, l] of this.links) if (!seen.has(k)) { l.line.remove(); l.label.remove(); this.links.delete(k); }
  }

  scheduleHeat() {
    if (this.heatTimer) return;
    // Tokens always move at full frame rate; a slow solve only lowers the heat map's rate.
    const wait = this.heatCost > 12 ? Math.max(0, this.heatAt + this.heatCost * 2 - performance.now()) : 0;
    this.heatTimer = setTimeout(() => requestAnimationFrame(() => { this.heatTimer = 0; this.heat(); }), wait);
  }

  heat() {
    const t0 = performance.now(), ds = this.online, room = this.movie ? { ...this.room, mode: 'spot' } : this.room;
    const del = this.delays = geometricDelays(ds, room);
    paintHeat(this.canvas, ds, del, room, Math.min(620, Math.max(200, room.w * this.scale)));
    const many = ds.length > 1;
    const st = many ? spreadStats(ds, del, room) : { worst: 0, fusedShare: 1 };
    this.cb.stats({ count: ds.length, spot: many ? arrivalSpread(ds, del, room.listen) : 0, worst: st.worst, fusedShare: st.fusedShare, floor: many ? lowerBound(ds) : 0 });
    this.heatAt = performance.now(); this.heatCost = this.heatAt - t0;
  }

  onProbe(e) {
    if (!this.delays || this.online.length < 2) return;
    const b = this.svg.getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top;
    const p = { x: (x - this.ox) / this.scale, y: (y - this.oy) / this.scale };
    const inside = p.x >= 0 && p.y >= 0 && p.x <= this.room.w && p.y <= this.room.h;
    const floor = e.pointerType === 'mouse' && inside && !e.buttons && !e.target.closest?.('.token,.turn');
    this.probe.setAttribute('x', x); this.probe.setAttribute('y', y - 14);
    setText(this.probe, floor ? arrivalSpread(this.online, this.delays, p).toFixed(1) + ' ms here' : '');
  }
}
