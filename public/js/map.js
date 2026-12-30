// Room map: heat canvas (arrival spread, ms) and glows in a room box, under an SVG layer with draggable tokens. Looks: map.css.
import { SPEED, dist, geometricDelays, arrivalSpread, spreadStats, lowerBound } from './geom.js';
import { roles } from './spatial.js';

const NS = 'http://www.w3.org/2000/svg';
export const ECHO_MS = 20;
const MAX_MS = 30, BAND = 2.5, SUB = 24; // bands of 2.5 ms, each with a soft slope, so that they look like rings of sound
const HEAT = [[0, '--heat-0', '#fff3d6'], [5, '--heat-1', '#d9ecdf'], [10, '--heat-2', '#a9d3d3'], [15, '--heat-3', '#7bb0c4'], [19.99, '--heat-4', '#5b8bb0'],
  [20, '--heat-bad', '#d98a9f'], [MAX_MS, '--heat-bad2', '#b4506f']];

/** Any CSS colour as [r, g, b]. */
function rgbOf(probe, g, name, fallback) {
  probe.style.color = ''; probe.style.color = `var(${name}, ${fallback})`;
  g.clearRect(0, 0, 1, 1); g.fillStyle = fallback; g.fillStyle = getComputedStyle(probe).color; g.fillRect(0, 0, 1, 1);
  return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3);
}
// Mixed in OKLab: even steps of light, and no false colours between a warm and a cool stop.
const toLab = c => {
  const [r, g, b] = c.map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b), m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b), s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
  return [.2104542553 * l + .793617785 * m - .0040720468 * s, 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, .0259040371 * l + .7827717662 * m - .808675766 * s];
};
const toRgb = ([L, A, B]) => {
  const l = (L + .3963377774 * A + .2158037573 * B) ** 3, m = (L - .1055613458 * A - .0638541728 * B) ** 3, s = (L - .0894841775 * A - 1.291485548 * B) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + .2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - .3413193965 * s, -.0041960863 * l - .7034186147 * m + 1.707614701 * s]
    .map(v => Math.round(255 * clamp(v <= .0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - .055, 0, 1)));
};
let LUT = null;
function makeLut() {
  const probe = document.createElement('i'), g = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
  probe.style.display = 'none'; document.documentElement.append(probe);
  const stops = HEAT.map(([ms, name, fallback]) => [ms, toLab(rgbOf(probe, g, name, fallback))]), ink = toLab(rgbOf(probe, g, '--map-ink', '#23303a'));
  probe.remove();
  const mix = (a, b, f) => a.map((v, k) => v + (b[k] - v) * f);
  const at = v => {
    let i = 1;
    while (i < stops.length - 1 && v >= stops[i][0]) i++;
    const [a, ca] = stops[i - 1], [b, cb] = stops[i];
    return mix(ca, cb, clamp((v - a) / (b - a), 0, 1));
  };
  const n = Math.round(MAX_MS / BAND) * SUB, out = new Uint32Array(n + 1), edge = new Uint32Array(n + 1);
  const pack = c => { const [r, gg, b] = toRgb(c); return (255 << 24 | b << 16 | gg << 8 | r) >>> 0; };
  for (let i = 0; i <= n; i++) {
    const band = Math.floor(i / SUB), f = i % SUB / SUB;
    const c = mix(at(band * BAND), at((band + 1) * BAND - .011), f * f * .7);
    out[i] = pack(c); edge[i] = pack(mix(c, ink, .16));
  }
  return { fill: out, edge };
}
const lut = () => LUT ||= makeLut();
const ramps = new Set();
if (typeof addEventListener === 'function') addEventListener('themechange', () => { LUT = null; for (const c of ramps) if (c.isConnected) paintRamp(c); else ramps.delete(c); });

export function paintRamp(canvas) {
  ramps.add(canvas);
  const L = lut().fill, g = canvas.getContext('2d'), img = g.createImageData(canvas.width, canvas.height), px = new Uint32Array(img.data.buffer);
  for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) px[y * canvas.width + x] = L[x / canvas.width * (L.length - 1) | 0];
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
    // arrivalSpread() written out for a whole grid: this runs while you drag.
    const n = devices.length, X = Float64Array.from(devices, d => +d.x || 0), Y = Float64Array.from(devices, d => +d.y || 0), D = Float64Array.from(devices, d => +delays[d.id] || 0), k = 1000 / SPEED;
    for (let j = 0, q = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) {
      const x = i / nx * room.w, y = j / ny * room.h;
      let lo = Infinity, hi = -Infinity;
      for (let e = 0; e < n; e++) { const dx = X[e] - x, dy = Y[e] - y, t = Math.sqrt(dx * dx + dy * dy) * k + D[e]; if (t < lo) lo = t; if (t > hi) hi = t; }
      grid[q++] = hi - lo;
    }
  }
  const { fill, edge } = lut(), top = fill.length - 1, k = SUB / BAND, above = new Uint8Array(W); // the ring above each pixel
  const img = g.createImageData(W, H), px = new Uint32Array(img.data.buffer);
  const col = new Uint16Array(W), part = new Float32Array(W);
  for (let x = 0; x < W; x++) { const gx = x / (W - 1) * nx; col[x] = Math.min(nx - 1, gx | 0); part[x] = gx - col[x]; }
  for (let y = 0; y < H; y++) {
    const gy = y / (H - 1) * ny, j = Math.min(ny - 1, gy | 0), fy = gy - j, r0 = j * (nx + 1), r1 = r0 + nx + 1;
    let left = 0;
    for (let x = 0; x < W; x++) {
      const i = col[x], fx = part[x];
      const a = grid[r0 + i] + (grid[r0 + i + 1] - grid[r0 + i]) * fx, b = grid[r1 + i] + (grid[r1 + i + 1] - grid[r1 + i]) * fx;
      const v = (a + (b - a) * fy) * k, n = v < top ? v | 0 : top, ring = n / SUB | 0;
      px[y * W + x] = (y && ring !== above[x] || x && ring !== left ? edge : fill)[n];
      above[x] = left = ring;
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
const RAD = Math.PI / 180, HANDLE_R = 54, ORBIT_R = 38, CONE = 32;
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
    const div = (cls, parent) => { const n = document.createElement('div'); n.className = cls; parent.append(n); return n; };
    // The room is HTML, so that light can pulse on the compositor without repainting the drawing.
    this.box = div('map-room', root); this.box.setAttribute('aria-hidden', 'true');
    this.canvas = document.createElement('canvas'); this.box.append(this.canvas);
    this.light = div('map-light', this.box); this.glows = div('map-glows', this.box);
    this.svg = el('svg', { role: 'group', 'aria-label': 'Room map. Focus a laptop or the listening spot and use the arrow keys to move it. Focus the viewing direction and use the arrow keys to turn it.' });
    root.append(this.svg);
    const defs = el('defs', {}, this.svg);
    this.fade = el('radialGradient', { id: 'coneFade', gradientUnits: 'userSpaceOnUse', cx: 0, cy: 0, r: 1 }, defs);
    const beam = el('radialGradient', { id: 'screenGlow', cx: .5, cy: 0, r: .5, gradientTransform: 'scale(1 2)' }, defs);
    for (const g of [this.fade, beam]) { el('stop', { offset: 0, class: 'light-near' }, g); el('stop', { offset: 1, class: 'light-far' }, g); }
    this.gFrame = el('g', { class: 'frame' }, this.svg);
    this.gScene = el('g', { class: 'scene' }, this.svg);
    this.cone = el('path', { class: 'cone', fill: 'url(#coneFade)' }, this.gScene);
    this.gLinks = el('g', { class: 'links' }, this.svg);
    this.gGoals = el('g', { class: 'goals' }, this.svg); this.goals = [];
    this.guides = [0, 1].map(() => el('line', { class: 'guide', visibility: 'hidden' }, this.svg));
    this.gTokens = el('g', {}, this.svg);
    this.gOrbit = el('g', { class: 'orbit', visibility: 'hidden' }, this.svg);
    el('circle', { class: 'orbit-path', r: ORBIT_R }, this.gOrbit);
    this.orbitMark = el('g', {}, this.gOrbit);
    const back = Math.PI / 3; // a tail, so that the direction shows on a still picture too
    el('path', { class: 'orbit-tail', d: `M${-Math.sin(back) * ORBIT_R} ${-Math.cos(back) * ORBIT_R}A${ORBIT_R} ${ORBIT_R} 0 0 1 0 ${-ORBIT_R}` }, this.orbitMark);
    el('circle', { class: 'orbit-dot', cy: -ORBIT_R, r: 6.5 }, this.orbitMark);
    this.makeArrow();
    this.gLabels = el('g', { class: 'labels' }, this.svg);
    this.tip = this.makeChip('hint'); this.probe = this.makeChip('probe');
    this.widths = new Map();
    this.tokens = new Map(); this.links = new Map();
    this.devices = []; this.room = null; this.heatCost = 0; this.heatAt = 0;
    new ResizeObserver(() => this.draw()).observe(root);
    new MutationObserver(() => this.draw()).observe(root, { attributeFilter: ['data-details'] });
    addEventListener('themechange', () => { this.widths.clear(); this.heatKey = ''; this.draw(); });
    this.svg.addEventListener('pointermove', e => this.onProbe(e));
    this.svg.addEventListener('pointerleave', () => this.setChip(this.probe, ''));
  }

  /** goals: [{id, x, y, name}], where devices should go. */
  update({ devices, room, myId, chirpId, earName = '', goals = [] }) {
    this.goals = goals;
    this.earName = earName;
    this.devices = devices; this.room = room; this.movie = room.scene === 'movie';
    this.root.classList.toggle('movie', this.movie);
    // Only shown when it does something: the sound is made for it, circles around it, or a phone lies there.
    this.spotOn = this.movie || room.mode === 'spot' || room.effect === '8d' || !!earName || goals.length > 0;
    // While the handle is held, the hand is right and the echoed state is late.
    if (!this.turning) this.facing = wrap(+room.facing || 0); this.myId = myId; this.chirpId = chirpId;
    this.online = devices.filter(d => d.online);
    this.root.style.setProperty('--ar', Math.max(0.6, room.w / room.h));
    this.draw();
  }

  draw() {
    const W = this.root.clientWidth, H = this.root.clientHeight, r = this.room;
    if (!r || !W || !H) return;
    const pad = 28;
    const s = this.scale = Math.min((W - pad * 2) / r.w, (H - pad * 2) / r.h);
    this.W = W; this.H = H; this.long = W < 460 ? 15 : 22; this.size = clamp(Math.min(W, H) / 520, .82, 1.2); // of the drawings, not of the room
    this.ox = Math.round((W - r.w * s) / 2); this.oy = Math.round((H - r.h * s) / 2);
    this.drawFrame(W, H);
    this.roles = roles(this.online, { ...r, facing: this.facing });
    this.drawTokens();
    this.drawGoals();
    this.drawView();
    this.drawHelp();
    this.drawLabels();
    this.drawLinks();
    this.box.classList.toggle('plain', this.online.length < 2);
    const key = JSON.stringify([r.w, r.h, r.mode, r.listen, this.movie, W, H, this.online.map(d => [d.id, d.x, d.y])]);
    if (key !== this.heatKey) { this.heatKey = key; this.scheduleHeat(); }
  }

  px(p) { return [this.ox + p.x * this.scale, this.oy + p.y * this.scale]; }

  drawFrame(W, H) {
    const { w, h } = this.room, s = this.scale, key = [W, H, w, h].join();
    if (key === this.frameKey) return;
    this.frameKey = key;
    this.svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const x0 = this.ox, y0 = this.oy, x1 = x0 + w * s, y1 = y0 + h * s, t = 6;
    Object.assign(this.box.style, { left: x0 + 'px', top: y0 + 'px', width: w * s + 'px', height: h * s + 'px' });
    this.gFrame.replaceChildren();
    // Small marks outside the wall, one for each metre.
    const every = s < 24 ? 5 : s < 45 ? 2 : 1;
    let d = '';
    for (let i = 1; i < w; i++) d += `M${x0 + i * s} ${y0 - t - 2}v-${i % every ? 3 : 5}`;
    for (let i = 1; i < h; i++) d += `M${x0 - t - 2} ${y0 + i * s}h-${i % every ? 3 : 5}`;
    if (d) el('path', { class: 'tick', d }, this.gFrame);
    for (let i = every; i < w; i += every) setText(el('text', { class: 'metre', x: x0 + i * s, y: y0 - t - 10 }, this.gFrame), i === every ? i + ' m' : String(i));
    for (let i = every; i < h; i += every) setText(el('text', { class: 'metre', x: x0 - t - 14, y: y0 + i * s + 4 }, this.gFrame), String(i));
    // A faint cross on the floor at every metre gives the eye a scale.
    if (s >= 24) { let c = ''; for (let i = 1; i < w; i++) for (let j = 1; j < h; j++) c += `M${x0 + i * s - 3} ${y0 + j * s}h6m-3 -3v6`; if (c) el('path', { class: 'floor-mark', d: c }, this.gFrame); }
    this.x1 = x1; this.y1 = y1;
  }

  /** A small label with a rounded background: at most two lines. */
  makeChip(cls, parent = this.gLabels) {
    const g = el('g', { class: 'chip ' + cls, visibility: 'hidden' }, parent), at = el('g', { class: 'chip-at' }, g);
    return { g, at, bg: el('rect', { rx: 8 }, at), a: el('text', { class: 'name' }, at), b: el('text', { class: 'role' }, at) };
  }
  /** Measured once per text, never from the layout. */
  width(text, font) {
    const key = font + text; let w = this.widths.get(key);
    if (w == null) {
      this.pen ||= document.createElement('canvas').getContext('2d');
      if (!this.widths.size) this.family = getComputedStyle(this.root).fontFamily;
      this.pen.font = `${font} ${this.family}`; this.widths.set(key, w = this.pen.measureText(text).width);
      if (this.widths.size > 600) this.widths.clear();
    }
    return w;
  }
  /** Fills a chip; returns its size. big: the second line is the message. */
  setChip(c, text, second = '', big = false) {
    c.g.setAttribute('visibility', text ? 'visible' : 'hidden');
    if (!text) { c.key = ''; return null; }
    const key = text + '\n' + second + big;
    if (c.key !== key || !this.widths.size) {
      c.key = key;
      const w = Math.ceil(Math.max(this.width(text, '600 13px'), second ? this.width(second, big ? '700 22px' : '500 12px') : 0)) + 16, h = second ? big ? 50 : 38 : 23;
      setText(c.a, text); setText(c.b, second);
      c.g.classList.toggle('big', big);
      c.bg.setAttribute('width', w); c.bg.setAttribute('height', h); c.bg.setAttribute('x', -w / 2); c.bg.setAttribute('y', -h / 2);
      c.a.setAttribute('y', second ? big ? -10 : -4 : 4.5); c.b.setAttribute('y', big ? 15 : 12);
      c.w = w; c.h = h;
    }
    return c;
  }

  makeToken(kind, id) {
    const g = el('g', { class: 'token ' + (kind === 'listen' ? 'spot' : kind), tabindex: 0, role: 'button', 'aria-roledescription': 'movable item' }, this.gTokens);
    const hit = kind === 'screen' ? el('path', { class: 'hit' }, g) : el('circle', { class: 'hit', r: 30 }, g);
    const icon = el('g', { class: 'icon' }, g);
    let bar = null, stand = null, beam = null, edge = null, glow = null, ring = null;
    if (kind === 'screen') {
      beam = el('path', { class: 'beam', fill: 'url(#screenGlow)' }, icon);
      ring = el('path', { class: 'ring' }, icon);
      stand = el('path', { class: 'stand', d: 'M-13 -10H13M0 -10V-4' }, icon);
      bar = el('rect', { y: -5, height: 10, rx: 4 }, icon);
      edge = el('path', { class: 'edge' }, icon);
    } else if (kind === 'listen') {
      // A person in a chair seen from above, looking up; for a phone that listens, the phone.
      el('circle', { class: 'ring', r: 28 }, icon);
      const p = el('g', { class: 'person' }, icon);
      el('path', { class: 'chair', d: 'M-23 -3V9Q-23 24 -8 24H8Q23 24 23 9V-3' }, p);
      el('path', { class: 'body', d: 'M-19 6C-19 -4 -11 -7 0 -7S19 -4 19 6 11 16 0 16 -19 14 -19 6Z' }, p);
      el('path', { class: 'ears', d: 'M-11 -4.5a4 4.5 0 1 0 0 9M11 -4.5a4 4.5 0 1 1 0 9' }, p);
      el('path', { class: 'nose', d: 'M-3.5 -9.5L0 -15L3.5 -9.5Z' }, p);
      el('circle', { class: 'head', r: 11 }, p);
      const f = el('g', { class: 'phone' }, icon);
      el('path', { class: 'phone-body', d: 'M-8 -19H8a4 4 0 0 1 4 4V15a4 4 0 0 1 -4 4H-8a4 4 0 0 1 -4 -4V-15a4 4 0 0 1 4 -4Z' }, f);
      el('path', { class: 'phone-mic', d: 'M0 -9a3 3 0 0 1 3 3v5a3 3 0 0 1 -6 0v-5a3 3 0 0 1 3 -3ZM-6.500 -2a6.500 6.500 0 0 0 13 0M0 4.500V9' }, f);
    } else {
      // An open laptop from above; its keyboard side (down) points to the listener.
      el('circle', { class: 'ring', r: 29 }, icon);
      el('path', { class: 'lid', d: 'M-20 -9L-22 -18.500Q-22 -20 -20.500 -20H20.500Q22 -20 22 -18.500L20 -9Z' }, icon);
      el('path', { class: 'shine', d: 'M-17.500 -11.500L-18.800 -17.500H18.800L17.500 -11.500Z' }, icon);
      el('path', { class: 'lap', d: 'M-20 -9H20V14Q20 17 17 17H-17Q-20 17 -20 14Z' }, icon);
      el('path', { class: 'keys', d: 'M-13 -4.500H13M-13 -.5H13M-13 3.500H13' }, icon);
      el('path', { class: 'pad', d: 'M-5.500 8H5.500V13.500H-5.500Z' }, icon);
      // The same place when the sound comes out of another speaker: that speaker.
      const s = el('g', { class: 'box' }, icon);
      el('rect', { class: 'lap', x: -15, y: -20, width: 30, height: 40, rx: 7 }, s);
      el('circle', { class: 'cone', cx: 0, cy: 6, r: 8.5 }, s);
      el('circle', { class: 'cone', cx: 0, cy: -10.5, r: 3.5 }, s);
      glow = document.createElement('div'); glow.className = 'map-glow'; this.glows.append(glow);
    }
    const tok = { g, hit, icon, kind, id, bar, stand, beam, edge, ring, glow, chip: this.makeChip('tag'), slot: 0, pos: { x: 0, y: 0 } };
    const at = e => { const b = this.svg.getBoundingClientRect(); return { x: (e.clientX - b.left - this.ox) / this.scale, y: (e.clientY - b.top - this.oy) / this.scale }; };
    const move = (p, held) => {
      const q = { x: +clamp(p.x, 0, this.room.w).toFixed(3), y: +clamp(p.y, 0, this.room.h).toFixed(3) };
      tok.pos = q; this.cb.move(kind, id, q, held);
    };
    const hover = on => { if (on) this.hover = tok; else if (this.hover === tok) this.hover = null; if (!this.dragging && this.room) this.draw(); };
    g.addEventListener('pointerenter', () => hover(true)); g.addEventListener('pointerleave', () => hover(false));
    g.addEventListener('focus', () => { if (g.matches(':focus-visible')) hover(true); }); g.addEventListener('blur', () => { this.keyed = null; hover(false); });
    g.addEventListener('pointerdown', e => {
      if (e.button || tok.grab) return;
      const p = at(e);
      tok.grab = { dx: tok.pos.x - p.x, dy: tok.pos.y - p.y, ptr: e.pointerId, moved: false };
      g.setPointerCapture(e.pointerId); g.classList.add('drag');
      g.focus({ focusVisible: false, preventScroll: true });
      e.preventDefault();
    });
    g.addEventListener('pointermove', e => {
      if (tok.grab?.ptr !== e.pointerId) return;
      const p = at(e); tok.grab.moved = true; this.dragging = tok; this.keyed = null;
      p.x += tok.grab.dx; p.y += tok.grab.dy;
      move(e.altKey ? (this.snapped = null, p) : this.snapMove(tok, p), true);
    });
    const end = e => {
      if (tok.grab?.ptr !== e.pointerId) return;
      const moved = tok.grab.moved; tok.grab = null; g.classList.remove('drag');
      this.dragging = this.snapped = null;
      if (moved) { this.heatKey = ''; move(tok.pos, false); this.draw(); } // once more, now in full detail
    };
    g.addEventListener('pointerup', end); g.addEventListener('pointercancel', end); g.addEventListener('lostpointercapture', end);
    g.addEventListener('keydown', e => {
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!d || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      const step = e.shiftKey ? 0.5 : 0.1;
      this.keyed = tok;
      move({ x: tok.pos.x + d[0] * step, y: tok.pos.y + d[1] * step }, false);
    });
    return tok;
  }

  /** Light snapping to the middle of the room, to other things, and to the mirror place of another laptop. Alt: free. */
  snapMove(tok, p) {
    const { w, h, listen } = this.room, near = 5 / this.scale, xs = [w / 2], ys = [h / 2];
    for (const t of this.tokens.values()) {
      if (t === tok || t.kind === 'screen' && !this.room.screen) continue;
      xs.push(t.pos.x); ys.push(t.pos.y);
      if (tok.kind === 'device' && t.kind === 'device') { xs.push(2 * listen.x - t.pos.x); ys.push(2 * listen.y - t.pos.y); }
    }
    const best = (v, list) => { let b = null, off = near; for (const q of list) if (Math.abs(q - v) < off) { off = Math.abs(q - v); b = q; } return b; };
    const x = best(p.x, xs), y = best(p.y, ys);
    this.snapped = { x, y };
    return { x: x ?? p.x, y: y ?? p.y };
  }

  drawTokens() {
    const seen = new Set(), k = this.size, { listen } = this.room;
    const place = (kind, id, pos, name, second = '', big = false) => {
      const key = kind + ':' + id; seen.add(key);
      let t = this.tokens.get(key);
      if (!t) this.tokens.set(key, t = this.makeToken(kind, id));
      t.pos = { x: clamp(+pos.x || 0, 0, this.room.w), y: clamp(+pos.y || 0, 0, this.room.h) };
      [t.x, t.y] = this.px(t.pos);
      t.g.setAttribute('transform', `translate(${t.x.toFixed(1)} ${t.y.toFixed(1)})`);
      this.setChip(t.chip, name.length > this.long ? name.slice(0, this.long - 1) + '…' : name, second, big);
      t.g.setAttribute('aria-label', `${name}${second && ', ' + second}, ${t.pos.x.toFixed(1)} metres from the left, ${t.pos.y.toFixed(1)} metres from the top`);
      return t;
    };
    for (const d of this.devices) {
      const mine = d.id === this.myId, testing = d.id === this.test?.id, chirp = d.id === this.chirpId, role = d.online ? this.roles[d.id] : null;
      const second = testing ? this.test.label : !d.online ? 'Offline' : this.movie && role?.label || (d.ext ? mine ? 'This device’s speaker' : 'Bluetooth or TV' : mine ? 'This device' : '');
      const t = place('device', d.id, d, d.name || 'Laptop', second, testing && !!second), front = !!role?.role.startsWith('front');
      if (dist(d, listen) > .05) t.turn = bearing(d, listen) - 180;
      t.icon.setAttribute('transform', `rotate(${(t.turn || 0).toFixed(1)}) scale(${k})`);
      t.glow.style.transform = `translate(${(t.x - this.ox).toFixed(1)}px,${(t.y - this.oy).toFixed(1)}px)`;
      for (const n of [t.g, t.chip.g, t.glow]) {
        const c = n.classList;
        c.toggle('mine', mine); c.toggle('ext', !!d.ext); c.toggle('off', !d.online); c.toggle('chirp', chirp); c.toggle('testing', testing);
        c.toggle('front', this.movie && front); c.toggle('behind', this.movie && !!role && !front);
      }
    }
    if (this.spotOn) {
      const spot = place('listen', '', listen, this.earName || 'Listening spot');
      spot.g.classList.toggle('ear-on', !!this.earName);
      spot.icon.setAttribute('transform', `rotate(${this.earName ? 0 : this.facing}) scale(${k})`);
    }
    if (this.movie) {
      const c = this.screenPlace(), t = place('screen', '', c, 'Screen'), w = c.wide / 2;
      this.view = c;
      t.icon.setAttribute('transform', `rotate(${c.angle})`); t.hit.setAttribute('transform', `rotate(${c.angle})`);
      if (t.wide !== c.wide) {
        t.wide = c.wide;
        t.bar.setAttribute('x', -w); t.bar.setAttribute('width', c.wide);
        t.edge.setAttribute('d', `M${4 - w} 4H${w - 4}`);
        t.hit.setAttribute('d', `M${-w - 4} -22H${w + 4}V22H${-w - 4}Z`);
        t.ring.setAttribute('d', `M${-w - 6} -15H${w + 6}V11H${-w - 6}Z`);
        t.beam.setAttribute('d', `M${-w * 1.5} 4H${w * 1.5}V${w * 1.2}H${-w * 1.5}Z`);
      }
    }
    for (const [key, t] of this.tokens) if (!seen.has(key)) {
      if (this.hover === t) this.hover = null; if (this.dragging === t) this.dragging = this.snapped = null; if (this.keyed === t) this.keyed = null;
      t.g.remove(); t.chip.g.remove(); t.glow?.remove(); this.tokens.delete(key);
    }
  }

  /** A dashed ring where a device should go, and an arrow from where it is. */
  drawGoals() {
    while (this.gGoals.childElementCount > this.goals.length) this.gGoals.lastChild.remove();
    while (this.gGoals.childElementCount < this.goals.length) { const g = el('g', { class: 'goal' }, this.gGoals); el('path', { class: 'way' }, g); el('circle', { class: 'here' }, g); el('path', { class: 'done', d: 'M-7 0l5 5 9-10' }, g); }
    this.goals.forEach((q, i) => {
      const g = this.gGoals.children[i], [way, here, done] = g.children, [x, y] = this.px(q), t = this.tokens.get('device:' + q.id), r = 27 * this.size;
      const off = t ? Math.hypot(t.x - x, t.y - y) : 0, there = !t || off < r * .7;
      g.classList.toggle('there', there);
      here.setAttribute('cx', x.toFixed(1)); here.setAttribute('cy', y.toFixed(1)); here.setAttribute('r', r.toFixed(1));
      done.setAttribute('transform', `translate(${(x + r * .75).toFixed(1)} ${(y - r * .75).toFixed(1)})`);
      if (there || off < r * 1.9) { way.setAttribute('d', ''); return; }
      const ux = (x - t.x) / off, uy = (y - t.y) / off, ax = t.x + ux * 26 * this.size, ay = t.y + uy * 26 * this.size, bx = x - ux * (r + 3), by = y - uy * (r + 3);
      way.setAttribute('d', `M${ax.toFixed(1)} ${ay.toFixed(1)}L${bx.toFixed(1)} ${by.toFixed(1)}m${(-ux * 9 - uy * 6).toFixed(1)} ${(-uy * 9 + ux * 6).toFixed(1)}L${bx.toFixed(1)} ${by.toFixed(1)}l${(-ux * 9 + uy * 6).toFixed(1)} ${(-uy * 9 - ux * 6).toFixed(1)}`);
    });
  }

  /** What helps while something moves: guide lines and one line of numbers. */
  drawHelp() {
    const t = this.dragging || this.keyed, s = this.dragging && this.snapped, { listen } = this.room;
    for (const [i, v] of [s?.x, s?.y].entries()) {
      const l = this.guides[i], on = v != null; l.setAttribute('visibility', on ? 'visible' : 'hidden');
      if (!on) continue;
      const q = i ? this.oy + v * this.scale : this.ox + v * this.scale;
      for (const [k, a] of Object.entries(i ? { x1: this.ox, x2: this.x1, y1: q, y2: q } : { x1: q, x2: q, y1: this.oy, y2: this.y1 })) l.setAttribute(k, a);
    }
    let text = '', x = 0, y = 0;
    if (this.turning?.moved) { [x, y] = this.px(listen); text = `${Math.round(this.facing) % 360}°`; }
    else if (t) {
      const m = dist(t.pos, listen); x = t.x; y = t.y;
      text = t.kind === 'listen' || !this.spotOn ? `${t.pos.x.toFixed(1)} m from left, ${t.pos.y.toFixed(1)} m from top` : t.kind === 'screen' ? `${m.toFixed(1)} m away` : `${m.toFixed(1)} m away, ${(m / SPEED * 1000).toFixed(1)} ms`;
    }
    const c = this.setChip(this.tip, text);
    this.tipBox = null;
    if (!c) return;
    const gap = t?.kind === 'listen' || !t ? 84 : 46, up = y - gap - c.h / 2 > 2 ? y - gap : y + gap;
    x = clamp(x, c.w / 2 + 2, this.W - c.w / 2 - 2);
    c.g.setAttribute('transform', `translate(${x.toFixed(1)} ${up.toFixed(1)})`);
    this.tipBox = [x - c.w / 2, up - c.h / 2, x + c.w / 2, up + c.h / 2];
  }

  /** Each label takes the best free side of its thing: clear of laptops, arrow, walls and other labels. */
  drawLabels() {
    const solid = [], k = this.size, all = [...this.tokens.values()];
    const cover = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
    for (const t of all) {
      if (t.kind === 'screen') {
        const a = (this.view.angle || 0) * RAD, hx = Math.abs(Math.cos(a)) * t.wide / 2 + 8, hy = Math.abs(Math.sin(a)) * t.wide / 2 + 8;
        t.half = [hx, hy];
      } else { const r = t.kind === 'listen' ? this.orbit ? ORBIT_R + 6 : 24 * k : 23 * k; t.half = [r, r]; }
      solid.push([t.x - t.half[0], t.y - t.half[1], t.x + t.half[0], t.y + t.half[1], t]);
    }
    const [lx, ly] = this.px(this.room.listen), sin = Math.sin(this.facing * RAD), cos = Math.cos(this.facing * RAD);
    const kx = lx + sin * HANDLE_R, ky = ly - cos * HANDLE_R;
    if (this.spotOn) solid.push([kx - 15, ky - 15, kx + 15, ky + 15, 'grip']);
    if (this.tipBox) solid.push(this.tipBox);
    const rank = t => t.id === this.test?.id && t.kind === 'device' ? 0 : t.kind === 'device' ? t.id === this.myId ? 1 : 2 : t.kind === 'listen' ? 3 : 4;
    for (const t of all.sort((a, b) => rank(a) - rank(b))) {
      const { w, h } = t.chip, gx = t.half[0] + w / 2 + 4, gy = t.half[1] + h / 2 + 4;
      const spots = [[0, gy], [0, -gy], [gx, 0], [-gx, 0], [gx * .7, gy], [-gx * .7, gy], [gx * .7, -gy], [-gx * .7, -gy], [0, gy + 24], [0, -gy - 24]];
      let best = null, low = Infinity;
      spots.forEach(([dx, dy], i) => {
        const x = clamp(t.x + dx, w / 2 + 2, this.W - w / 2 - 2), y = clamp(t.y + dy, h / 2 + 2, this.H - h / 2 - 2), b = [x - w / 2 - 2, y - h / 2 - 2, x + w / 2 + 2, y + h / 2 + 2];
        let cost = i * 14 - (i === t.slot ? 90 : 0); // stay where you are, unless it is clearly better elsewhere
        for (const o of solid) cost += cover(b, o) * (o[4] === t ? 3 : o[4] === 'grip' ? 6 : 1);
        cost += ((b[2] - b[0]) * (b[3] - b[1]) - cover(b, [this.ox, this.oy, this.x1, this.y1])) * .35; // rather inside the room
        if (cost < low) { low = cost; best = [x, y, b, i]; }
      });
      t.slot = best[3]; solid.push(best[2]);
      t.chip.g.setAttribute('transform', `translate(${t.x.toFixed(1)} ${t.y.toFixed(1)})`);
      t.chip.at.style.transform = `translate(${(best[0] - t.x).toFixed(1)}px,${(best[1] - t.y).toFixed(1)}px)`;
    }
    this.solid = solid; this.cover = cover;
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
    el('path', { class: 'shaft', d: `M0 -20V${13 - HANDLE_R}` }, g);
    el('circle', { class: 'hit', cy: -HANDLE_R, r: 24 }, g);
    el('circle', { class: 'ring', cy: -HANDLE_R, r: 17 }, g);
    el('circle', { class: 'knob', cy: -HANDLE_R, r: 13 }, g);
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
      if (moved) { set(this.facing, false); this.draw(); }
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
    const { listen } = this.room, [x, y] = this.px(listen), f = this.facing, s = this.scale;
    this.arrow.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${f})`);
    this.arrow.style.display = this.spotOn ? '' : 'none';
    this.gOrbit.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
    const deg = Math.round(f) % 360;
    this.arrow.setAttribute('aria-valuenow', deg);
    this.arrow.setAttribute('aria-valuetext', `${deg} degrees, towards the ${['top', 'top right', 'right', 'bottom right', 'bottom', 'bottom left', 'left', 'top left'][Math.round(f / 45) % 8]} of the map`);
    this.gScene.setAttribute('visibility', this.movie ? 'visible' : 'hidden');
    if (this.movie) {
      const r = Math.max(60, dist(listen, this.view) * s);
      const px = CONE * RAD, cx = Math.sin(px) * r, cy = -Math.cos(px) * r;
      this.fade.setAttribute('r', r);
      this.cone.setAttribute('d', `M0 0L${-cx} ${cy}A${r} ${r} 0 0 1 ${cx} ${cy}Z`);
      this.cone.setAttribute('transform', `translate(${x} ${y}) rotate(${f})`);
    }
  }

  /** {id, label} of the laptop that sounds in the speaker test, or null. */
  setTest(t) {
    if (this.test?.id === t?.id && this.test?.label === t?.label) return;
    this.test = t; if (this.room) this.draw();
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

  /** Distances: of the thing you point at or move; of all laptops while the details are open. */
  drawLinks() {
    const one = this.dragging || this.hover || this.keyed, ds = this.online.map(d => this.tokens.get('device:' + d.id)), spot = this.tokens.get('listen:');
    const pairs = [], seen = new Set();
    if (one && (one.kind !== 'device' || ds.includes(one))) for (const t of [spot, ...one.kind === 'screen' ? [] : ds]) { if (t && t !== one) pairs.push([one, t]); }
    else if (this.root.dataset.details === 'true' && !this.movie) ds.forEach((a, i) => ds.slice(i + 1).forEach(b => pairs.push([a, b])));
    const names = one ? pairs.length <= 6 : ds.length <= 4;
    for (const [a, b] of pairs) {
      const key = [a.kind + a.id, b.kind + b.id].sort().join('|'); seen.add(key);
      let l = this.links.get(key);
      if (!l) this.links.set(key, l = { line: el('line', { class: 'link' }, this.gLinks), chip: this.makeChip('gap') });
      for (const [k, v] of Object.entries({ x1: a.x, y1: a.y, x2: b.x, y2: b.y })) l.line.setAttribute(k, v.toFixed(1));
      l.line.classList.toggle('to-spot', a === spot || b === spot);
      const m = dist(a.pos, b.pos), c = names && this.setChip(l.chip, `${m.toFixed(1)} m, ${(m / SPEED * 1000).toFixed(1)} ms`);
      const free = c && [.5, .42, .58, .34, .66, .26, .74].map(q => [a.x + (b.x - a.x) * q, a.y + (b.y - a.y) * q])
        .find(([x, y]) => { const r = [x - c.w / 2, y - c.h / 2, x + c.w / 2, y + c.h / 2]; return !this.solid.some(o => this.cover(r, o) > 0) && this.solid.push(r); });
      if (free) l.chip.g.setAttribute('transform', `translate(${free[0].toFixed(1)} ${free[1].toFixed(1)})`);
      else this.setChip(l.chip, '');
    }
    for (const [k, l] of this.links) if (!seen.has(k)) { l.line.remove(); l.chip.g.remove(); this.links.delete(k); }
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
    paintHeat(this.canvas, ds, del, room, Math.min(this.dragging ? 460 : 860, Math.max(200, room.w * this.scale)));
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
    const c = this.setChip(this.probe, floor ? arrivalSpread(this.online, this.delays, p).toFixed(1) + ' ms here' : '');
    if (c) c.g.setAttribute('transform', `translate(${clamp(x, c.w / 2 + 2, this.W - c.w / 2 - 2).toFixed(1)} ${(y > 44 ? y - 24 : y + 30).toFixed(1)})`);
  }
}
