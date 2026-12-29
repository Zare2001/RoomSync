'use strict';
// Measuring one loudspeaker at a time with a microphone held right next to it. This is for sound that does not come out
// of the device itself: a Bluetooth speaker, a TV. Such a speaker is late by an unknown amount, up to seconds.
//
// The device that listens chirps as well, out of its own loudspeaker. Both sounds are in one recording, so whatever the
// microphone adds drops out:  v(mic, speaker) = lateness of the speaker - lateness of the listening device's own one.
// That last part is unknown but always the same, so it drops out between speakers measured by the same device. A device
// without a loudspeaker of its own (it plays through a Bluetooth speaker itself) cannot do that; then v includes the
// lateness of its microphone, which only stays the same while the microphone is open.
// Several devices can share the work, if they have at least one speaker in common.

const MAX_AGE = 45 * 60_000;

const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  const h = s.length >> 1;
  return s.length ? (s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2) : NaN;
};

/** The largest set of numbers that lie within `width` of each other, or [] if fewer than `least` do. */
function agreeing(values, width, least = 2) {
  const s = [...values].sort((a, b) => a - b);
  let best = [];
  for (let i = 0, j = 0; i < s.length; i++) {
    while (s[i] - s[j] > width) j++;
    if (i - j + 1 > best.length) best = s.slice(j, i + 1);
  }
  return best.length >= least ? best : [];
}

function groupsOf(all) {
  const group = new Map(); // node -> group; nodes are 'm'+mic and 's'+id
  const nodes = (v) => [`m${v.mic}`, `s${v.id}`];
  let count = 0;
  for (const v of all) {
    const [a, b] = nodes(v);
    const [ga, gb] = [group.get(a), group.get(b)];
    if (ga === undefined && gb === undefined) { group.set(a, count); group.set(b, count++); }
    else if (ga === undefined) group.set(a, gb);
    else if (gb === undefined) group.set(b, ga);
    else if (ga !== gb) for (const [k, g] of group) if (g === gb) group.set(k, ga);
  }
  const groups = new Map();
  for (const v of all) {
    const g = group.get(`s${v.id}`);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(v);
  }
  return [...groups.values()].map((list) => {
    const late = {};
    const mics = {};
    for (const v of list) { late[v.id] ??= 0; mics[v.mic] ??= 0; }
    const mean = (l) => l.reduce((s, x) => s + x, 0) / l.length;
    for (let i = 0; i < 300; i++) { // a small least squares problem, solved by turns
      for (const m of Object.keys(mics)) mics[m] = mean(list.filter((v) => v.mic === m).map((v) => v.ms - late[v.id]));
      for (const s of Object.keys(late)) late[s] = mean(list.filter((v) => v.id === s).map((v) => v.ms - mics[v.mic]));
    }
    return { late, newest: Math.max(...list.map((v) => v.n)), last: list.reduce((a, b) => (b.n > a.n ? b : a)).id };
  }).sort((a, b) => Object.keys(b.late).length - Object.keys(a.late).length || b.newest - a.newest);
}

class NearField {
  constructor() { this.clear(); }

  clear() { this.values = new Map(); this.order = 0; }

  /** mic: '<device>:own', or '<device>:<something>' for one microphone that was opened once. */
  add(mic, id, ms, now) {
    this.values.set(`${mic}|${id}`, { mic, id, ms, at: now, n: ++this.order });
    // Has a speaker changed since another microphone heard it (it was connected again)? Then the old number must go.
    const mine = [...this.values.values()].filter((v) => v.mic === mic);
    const others = [...this.values.values()].filter((v) => v.mic !== mic);
    for (const { late } of groupsOf(others)) {
      const shared = mine.filter((v) => v.id in late).map((v) => ({ id: v.id, by: v.ms - late[v.id] }));
      if (shared.length < 2) continue;
      const same = agreeing(shared.map((s) => s.by), 1.5);
      for (const s of shared) if (!same.includes(s.by)) for (const v of others) if (v.id === s.id) this.values.delete(`${v.mic}|${v.id}`);
    }
  }

  /** How many speakers this microphone has heard. */
  heardBy(mic) { return [...this.values.values()].filter((v) => v.mic === mic).length; }

  /** This speaker changed: what was measured before no longer holds. */
  forget(id) { for (const [k, v] of this.values) if (v.id === id || v.mic.startsWith(`${id}:`)) this.values.delete(k); }

  /** Speakers that can be compared with each other, the largest group first: [{late: {id: ms}, last: id}]. */
  solve(now) {
    for (const [k, v] of this.values) if (now - v.at > MAX_AGE) this.values.delete(k);
    return groupsOf([...this.values.values()]);
  }
}

/**
 * Trims for the measured speakers. Only differences between speakers matter, so the measured ones may be shifted
 * together: such that they keep fitting to those that were tuned earlier and are not measured now.
 * devices: [{id, trim, tuned, ext}] of everything in `late`.
 */
function trimsFor(late, devices, last) {
  const raw = Object.fromEntries(Object.entries(late).map(([id, v]) => [id, -v]));
  const tuned = devices.filter((d) => d.tuned && d.id in raw);
  // A device's own loudspeaker is always equally late; a Bluetooth speaker changes when it connects again.
  let anchors = tuned.filter((d) => !d.ext);
  if (!anchors.length) anchors = tuned.length === 2 ? tuned.filter((d) => d.id === last) : tuned;
  const shift = anchors.length ? median(anchors.map((d) => d.trim - raw[d.id])) : -Math.min(...Object.values(raw));
  return Object.fromEntries(Object.entries(raw).map(([id, v]) => [id, v + shift]));
}

module.exports = { NearField, agreeing, median, trimsFor };
