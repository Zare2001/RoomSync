// Where devices sound best around the listening spot. Pure, no DOM. Metres; angles in degrees, 0 = where you look, clockwise.
import { dist } from './geom.js';

const RAD = Math.PI / 180;
const WALL = 0.4;            // closer to a wall gives booming bass and an early echo
const NEAR = 1, FAR = 2.5;   // closer than NEAR one device drowns out the others
const APART = 25;            // degrees between two devices, at least
const wrap = (d) => ((d % 360) + 540) % 360 - 180;

/** The directions that suit n devices: music all around, or the places that a film is mixed for. */
export function angles(n, movie = false) {
  const film = [[], [0], [-30, 30], [-30, 30, 0], [-30, 30, -110, 110], [-30, 30, 0, -110, 110], [-30, 30, 0, -110, 110, 180], [-30, 30, 0, -90, 90, -150, 150], [-30, 30, 0, -90, 90, -150, 150, 180]];
  if (movie && n < film.length) return film[n];
  if (n === 2) return [-30, 30];
  return Array.from({ length: n }, (_, i) => wrap(((n % 2 ? i : i + 0.5) * 360) / n));
}

/** How far you can go from p in direction a (degrees on the map, 0 = up) before a wall is WALL away. */
function free(p, a, { w, h }) {
  const dx = Math.sin(a * RAD), dy = -Math.cos(a * RAD);
  const x = dx > 1e-9 ? (w - WALL - p.x) / dx : dx < -1e-9 ? (WALL - p.x) / dx : Infinity;
  const y = dy > 1e-9 ? (h - WALL - p.y) / dy : dy < -1e-9 ? (WALL - p.y) / dy : Infinity;
  return Math.max(0, Math.min(x, y));
}

/** The front half first, then left to right, in words. */
export function side(angle) {
  const a = wrap(angle), s = a < 0 ? 'left' : 'right', b = Math.abs(a);
  return b <= 12 ? 'straight ahead' : b < 65 ? `front ${s}` : b < 115 ? s : b < 168 ? `back ${s}` : 'behind you';
}

/**
 * devices: [{id, x, y}], room: {w, h, listen: {x, y}, facing, scene}.
 * Returns {places: [{id, x, y, angle, d, move}], squeezed: a wall is in the way of some}. Everybody walks as little as possible.
 */
export function bestPlaces(devices, room) {
  const p = room.listen, facing = +room.facing || 0, spots = [];
  let squeezed = false;
  for (const ideal of angles(devices.length, room.scene === 'movie')) {
    // A wall in the way: turn away from it, as little as needed.
    let angle = ideal, room4 = free(p, facing + ideal, room);
    if (room4 < NEAR) {
      squeezed = true;
      for (let off = 5; off <= 90 && room4 < NEAR; off += 5) for (const s of ideal > 0 ? [-1, 1] : [1, -1]) {
        const a = ideal + s * off, f = free(p, facing + a, room);
        if (f >= NEAR && spots.every((q) => Math.abs(wrap(q.angle - a)) >= APART)) { angle = a; room4 = f; break; }
      }
    }
    spots.push({ angle: wrap(angle), free: room4 });
  }
  // As equally far as the room allows: then they are equally loud, and the sound comes from all of them.
  const same = Math.min(FAR, Math.max(NEAR, Math.min(...spots.map((s) => s.free))));
  const typical = [...spots].map((s) => s.free).sort((a, b) => a - b)[spots.length >> 1] || same;
  const wish = Math.min(FAR, Math.max(same, Math.min(typical, same * 1.4)));
  const at = spots.map((s) => {
    const d = Math.max(0.3, Math.min(wish, s.free)), a = (facing + s.angle) * RAD;
    return { angle: s.angle, d, x: Math.min(room.w, Math.max(0, p.x + d * Math.sin(a))), y: Math.min(room.h, Math.max(0, p.y - d * Math.cos(a))) };
  });
  const to = devices.map((_, i) => i), cost = (i, j) => dist(devices[i], at[j]) ** 2;
  for (let better = true; better;) {
    better = false;
    for (let i = 0; i < to.length; i++) for (let j = i + 1; j < to.length; j++) {
      if (cost(i, to[j]) + cost(j, to[i]) < cost(i, to[i]) + cost(j, to[j]) - 1e-9) { [to[i], to[j]] = [to[j], to[i]]; better = true; }
    }
  }
  return { squeezed, places: devices.map((d, i) => ({ id: d.id, ...at[to[i]], move: dist(d, at[to[i]]) })) };
}
