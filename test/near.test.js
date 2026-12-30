'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { Room } = require('../lib/room');
const { NearField, agreeing, trimsFor } = require('../lib/near');

const C = 0.343; // m per ms
const math = () => import('file://' + path.join(__dirname, '..', 'public', 'js', 'calib-math.js'));
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const far = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// Where the sound comes from and how late it is: laptops, two Bluetooth speakers, a cable and a TV over AirPlay.
const TRUTH = {
  mac1: { x: 1, y: 0.8, e: 4 }, mac2: { x: 4.2, y: 1.1, e: 11.3 }, mac3: { x: 2.4, y: 3.4, e: 0 },
  jbl: { x: 0.6, y: 3, e: 183.4 }, bose: { x: 4.5, y: 3.2, e: 241.9 }, tv: { x: 2.5, y: 0.2, e: 2042 },
};
const EXT = ['jbl', 'bose', 'tv'];
const SPOT = { x: 2.9, y: 2.1 };

/** `ears`: devices that only listen or control. Each microphone is late as well, by its own unknown amount. */
async function room(ids, ears = {}, { noise = 0.1, options } = {}) {
  const saved = {};
  const r = new Room({ store: { load: () => saved, save() {}, flush() {} }, library: { tracks: [], get() {} }, loadCalibMath: math,
    options: { calibLeadMs: 5, slotMs: 700, wideMs: 3500, calibGraceMs: 6000, ...options } });
  const log = [], at = (id) => r.devices.get(id), micLate = {}, deaf = new Set(), quiet = new Set();
  let near = null; // the speaker that the microphone is held next to
  const add = (id, role) => {
    micLate[id] = 0;
    const client = { key: 'k1', send(text) {
      const m = JSON.parse(text);
      if (id === ids[0] && m.t !== 'state') log.push(m);
      if (m.t !== 'calibRun' || !(m.record || m.order).includes(id)) return;
      micLate[id] = 15 + Math.random() * 60; // another amount every time that something is recorded
      if (at(id).ext || quiet.has(id)) micLate[id] = 33;
      const slots = [], clock = 1000 * (1 + id.length), radius = m.radius || 300;
      for (let k = 0; k < m.order.length * m.rounds; k++) {
        const s = m.order[k % m.order.length], T = TRUTH[s];
        const d = m.near || s === id ? 0.1 + Math.random() * 0.05 : far(T, TRUTH[id] || SPOT);
        const late = (T?.e ?? 9) + (m.delays?.[s] || 0) + d / C + (Math.random() - 0.5) * noise + micLate[id];
        if (deaf.has(s) || (m.near && near !== s && (s !== id || quiet.has(id))) || Math.abs(late - (m.expect?.[s] || 0)) > radius) continue; // outside the window: not heard
        slots.push({ deviceId: s, round: Math.floor(k / m.order.length), at: (clock + k * m.slotMs + late) / 1000, late, snr: 30, drr: 40, echoes: [], level: 50 - 20 * Math.log10(d) });
      }
      setTimeout(() => r.handle(at(id), { t: 'calibResult', runId: m.runId, slots, key: client.key }), 2);
    } };
    const d = r.join(client, { id, name: id, role });
    d.status = { micOk: true };
    return client;
  };
  const clients = Object.fromEntries([...ids.map((id) => [id, add(id, 'speaker')]), ...Object.entries(ears).map(([id, role]) => [id, add(id, role)])]);
  for (const id of ids) {
    r.handle(at(id), { t: 'device', id, patch: { ext: EXT.includes(id), x: TRUTH[id].x, y: TRUTH[id].y } });
  }
  const hold = async (mic, id) => {
    near = id; log.length = 0;
    r.handle(at(mic), { t: 'calib', action: 'near', id });
    for (let i = 0; i < 100 && !log.some((m) => m.t === 'calibDone'); i++) await sleep(5);
    return log.find((m) => m.t === 'calibDone');
  };
  return { r, log, at, clients, micLate, deaf, quiet, hold };
}

/** What is left of the lateness of each speaker after its trim, and the real gap at a place in the room. */
const leftOver = (r, ids) => { const v = ids.map((id) => TRUTH[id].e + r.devices.get(id).trim); return Math.max(...v) - Math.min(...v); };
async function gapAt(r, p, mode) {
  const { computeDelays } = await math();
  const s = r.speakers(), d = computeDelays(s, { ...r.room, mode });
  const t = s.map((x) => TRUTH[x.id].e + d[x.id] + far(TRUTH[x.id], p) / C);
  return Math.max(...t) - Math.min(...t);
}

test('agreeing: the largest group wins, alone is not enough', () => {
  assert.deepEqual(agreeing([5, 1, 1.2, 9, 1.4], 0.5), [1, 1.2, 1.4]);
  assert.deepEqual(agreeing([1, 5], 0.5), []);
  assert.deepEqual(agreeing([7], 0.5, 1), [7]);
  assert.deepEqual(agreeing([], 1), []);
});

test('microphones that share a speaker are tied together, others are not', () => {
  const n = new NearField();
  n.add('p', 'a', 100, 0); n.add('p', 'b', 130, 0); n.add('q', 'c', 500, 0);
  assert.equal(n.solve(1).length, 2);
  n.add('q', 'b', 400, 0);
  const [g] = n.solve(1);
  assert.equal(n.solve(1).length, 1);
  assert.ok(Math.abs(g.late.b - g.late.a - 30) < 1e-6 && Math.abs(g.late.c - g.late.b - 100) < 1e-6, JSON.stringify(g.late));
  n.forget('b'); assert.equal(n.solve(1).length, 2);
  assert.equal(n.solve(1e9).length, 0); // too old
});

test('new trims keep fitting to the speakers that are not measured now', () => {
  const mac = { id: 'mac', trim: 20, tuned: true, ext: false }, box = { id: 'box', trim: 5, tuned: true, ext: true };
  const t = trimsFor({ mac: 40, box: 240 }, [mac, box], 'mac');
  assert.deepEqual(t, { mac: 20, box: -180 }); // the laptop's own speaker did not change
  const u = trimsFor({ box: 215, jbl: 100 }, [box, { id: 'jbl', trim: 120, tuned: true, ext: true }], 'jbl');
  assert.deepEqual(u, { box: 5, jbl: 120 }); // the one measured last is the one that is still right
  assert.deepEqual(trimsFor({ a: 10, b: 30 }, [{ id: 'a' }, { id: 'b' }], 'b'), { a: 20, b: 0 });
});

test('one phone walks past Bluetooth speakers, a TV and laptops: all end up together', async () => {
  const ids = ['mac1', 'mac2', 'jbl', 'bose', 'tv'];
  const { r, at, hold, log } = await room(ids, { phone: 'remote' });
  const first = await hold('phone', 'jbl');
  assert.ok(first.ok, first.message);
  assert.match(first.message, /measure another one/);
  assert.equal(first.walk, true);
  assert.equal(at('jbl').tuned, false);
  const second = await hold('phone', 'tv');
  assert.match(second.message, /tv is 185\d ms later than jbl.*Still to do: mac1, mac2 and bose/);
  for (const id of ['mac1', 'mac2', 'bose']) assert.ok((await hold('phone', id)).ok);
  assert.match(log.find((m) => m.t === 'calibDone').message, /Everything is measured/);
  assert.ok(log.filter((m) => m.t === 'calibRun').every((m) => m.record.join() === 'phone' && m.order.length === (m.radius ? 1 : 2)));
  assert.ok(leftOver(r, ids) < 0.6, `${leftOver(r, ids)}`);
  assert.ok(ids.every((id) => at(id).tuned));
  assert.ok(await gapAt(r, r.room.listen, 'spot') < 0.6);
  const { lowerBound } = await import('file://' + path.join(__dirname, '..', 'public', 'js', 'geom.js'));
  for (const id of ids) assert.ok(await gapAt(r, TRUTH[id], 'room') < lowerBound(r.speakers()) + 0.7);
  r.handle(at('phone'), { t: 'calib', action: 'done' });
  assert.equal(r.calib.walk, false);
  await r.close();
});

test('five phones with five speakers: the walking phone cannot judge its own, a second one ties in', async () => {
  const ids = ['jbl', 'bose', 'tv'];
  const { r, at, hold, clients } = await room(ids);
  await hold('jbl', 'bose'); await hold('jbl', 'tv');
  const alone = await hold('bose', 'jbl');
  assert.match(alone.message, /also measure one speaker that is already done/);
  assert.equal(at('jbl').tuned, false);
  assert.ok((await hold('bose', 'tv')).ok);
  assert.ok(leftOver(r, ids) < 0.6, `${leftOver(r, ids)}`);
  // The same phone with a microphone that was opened again is another microphone.
  clients.bose.key = 'k2';
  assert.match((await hold('bose', 'jbl')).message, /jbl is measured\. Now measure another one/);
  await r.close();
});

test('a laptop as the microphone needs one press per other speaker', async () => {
  const ids = ['mac1', 'jbl', 'mac2'];
  const { r, at, hold } = await room(ids);
  const done = await hold('mac1', 'jbl');
  assert.match(done.message, /jbl is 1(79|80) ms later than mac1.*Still to do: mac2/);
  await hold('mac1', 'mac2');
  assert.ok(leftOver(r, ids) < 0.8, `${leftOver(r, ids)}`);
  r.handle(at('mac1'), { t: 'calib', action: 'near', id: 'mac1' }); assert.equal(r.run, null);
  await r.close();
});

test('lost blocks in the recording do no harm', async () => {
  const ids = ['mac1', 'jbl'];
  const { r, at, hold } = await room(ids), real = r.calibResult.bind(r);
  r.calibResult = (d, m) => { let by = 0; m.slots.forEach((s, i) => { if (i === 1 || i === 4 || i === 7) by += 10; if (r.run?.order.length === 2) s.late += by; }); real(d, m); };
  assert.ok((await hold('mac1', 'jbl')).ok);
  assert.ok(at('jbl').tuned && leftOver(r, ids) < 0.6, `${leftOver(r, ids)}`);
  await r.close();
});

test('a phone with its own volume at zero still works, as long as its microphone stays open', async () => {
  const ids = ['mac1', 'jbl', 'tv'];
  const { r, hold, quiet } = await room(ids, { phone: 'remote' });
  quiet.add('phone');
  for (const id of ids) assert.ok((await hold('phone', id)).ok);
  assert.ok(leftOver(r, ids) < 0.6, `${leftOver(r, ids)}`);
  await r.close();
});

test('a speaker that connected again: that one and one laptop are enough', async () => {
  const ids = ['mac1', 'mac2', 'mac3', 'jbl'];
  const { r, at, hold, clients, quiet } = await room(ids, { phone: 'remote' });
  quiet.add('phone');
  for (const id of ids) await hold('phone', id);
  const old = at('mac3').trim;
  const before = TRUTH.jbl.e;
  for (const [key, by] of [['k1', 0], ['k2', 37], ['k3', -21]]) { // each time with a microphone that was opened again
    TRUTH.jbl.e = before + by; clients.phone.key = key;
    await hold('phone', 'jbl'); await hold('phone', 'mac2');
    assert.ok(Math.abs(at('mac3').trim - old) < 0.8, `${at('mac3').trim} ${old}`);
    assert.ok(leftOver(r, ids) < 1, `${key}: ${leftOver(r, ids)}`);
  }
  r.near.clear(); TRUTH.jbl.e = before + 12; clients.phone.key = 'k4'; // much later
  await hold('phone', 'jbl'); await hold('phone', 'mac2');
  assert.ok(leftOver(r, ids) < 1, `${leftOver(r, ids)}`);
  quiet.clear(); TRUTH.jbl.e = before - 30;
  await hold('phone', 'jbl'); await hold('phone', 'mac2');
  assert.ok(leftOver(r, ids) < 1, `${leftOver(r, ids)}`);
  TRUTH.jbl.e = before;
  await r.close();
});

test('a phone on the listening spot measures laptops, Bluetooth speakers and the TV at once', async () => {
  const ids = ['mac1', 'mac2', 'mac3', 'jbl', 'tv'];
  const { r, at, log } = await room(ids, { phone: 'listener' });
  r.handle(at('phone'), { t: 'calib', action: 'start' });
  for (let i = 0; i < 200 && !log.some((m) => m.t === 'calibDone'); i++) await sleep(5);
  const done = log.find((m) => m.t === 'calibDone'), runs = log.filter((m) => m.t === 'calibRun');
  assert.ok(done.ok, done.message);
  assert.deepEqual(runs[0].order, ['jbl', 'tv']); // first roughly, one at a time
  assert.ok(runs.every((m) => !m.record.includes('jbl') && !m.record.includes('tv'))); // their microphones are elsewhere
  assert.equal(runs.length, 3);
  assert.ok(r.calib.last.spot.spread < 0.3, `${r.calib.last.spot.spread}`);
  assert.ok(await gapAt(r, SPOT, 'spot') < 0.3, `${await gapAt(r, SPOT, 'spot')}`);
  // Only checking works as well, and sees that something changed.
  log.length = 0; at('jbl').trim += 25;
  r.handle(at('phone'), { t: 'calib', action: 'check' });
  for (let i = 0; i < 200 && !log.some((m) => m.t === 'calibDone'); i++) await sleep(5);
  assert.equal(log.find((m) => m.t === 'calibDone').ok, false);
  assert.ok(Math.abs(r.calib.last.spot.spread - 25) < 0.5, `${r.calib.last.spot.spread}`);
  await r.close();
});

test('switching a device to another speaker forgets what was measured; without a walk tuning explains itself', async () => {
  const { r, at, hold, log, deaf } = await room(['mac1', 'mac2', 'jbl'], { phone: 'remote' });
  log.length = 0; r.handle(at('mac1'), { t: 'calib', action: 'start' });
  assert.match(log.find((m) => m.t === 'calibDone').message, /jbl plays through another speaker/);
  await hold('phone', 'mac1'); await hold('phone', 'jbl');
  assert.ok(at('jbl').tuned && leftOver(r, ['mac1', 'jbl']) < 0.6);
  const late = r.join({ send() {} }, { id: 'mac3', name: 'mac3' }); // a new laptop waits for the Bluetooth speaker like the other one
  assert.equal(late.trim, at('mac1').trim);
  r.handle(at('mac1'), { t: 'device', id: 'jbl', patch: { ext: false } });
  assert.deepEqual([at('jbl').tuned, at('jbl').trim, at('jbl').ext], [false, at('mac1').trim, false]); // the best guess for its own speaker
  const again = await hold('phone', 'jbl'); // nobody told that it is a Bluetooth speaker: still found
  assert.ok(again.ok && leftOver(r, ['mac1', 'jbl']) < 0.6, again.message);
  deaf.add('mac2');
  assert.match((await hold('phone', 'mac2')).message, /did not hear mac2/);
  await r.close();
});

test('walking keeps the room silent until done, music or a long pause', async () => {
  const { r, at, hold } = await room(['mac1', 'jbl'], { phone: 'remote' }, { options: { walkIdleMs: 40 } });
  await hold('phone', 'jbl'); assert.equal(r.calib.walk, true);
  await sleep(70); assert.equal(r.calib.walk, false);
  await hold('phone', 'jbl'); assert.equal(r.calib.walk, true);
  r.beforeMusic(); assert.equal(r.calib.walk, false);
  await hold('phone', 'jbl'); assert.equal(r.calib.walk, true);
  r.handle(at('phone'), { t: 'live', action: 'start', source: 'tab' }); assert.equal(r.calib.walk, false); // Play my Spotify, without Done
  r.live.stop();
  r.handle(at('phone'), { t: 'calib', action: 'near', id: 'nobody' }); assert.equal(r.run, null);
  r.handle(at('phone'), { t: 'calib', action: 'near', id: 'phone' }); assert.equal(r.run, null); // plays nothing
  await r.close();
});

test('the picture of a movie waits for slow speakers', async () => {
  const { commonLate } = await import('file://' + path.join(__dirname, '..', 'public', 'js', 'geom.js'));
  assert.equal(commonLate([{ trim: 0 }, { trim: 9 }]), 0); // only own speakers
  assert.equal(commonLate([{ trim: 2042 }, { trim: 2030 }, { trim: 0, ext: true, late: 2050 }]), 2042);
  assert.equal(commonLate([{ trim: 0, ext: true, late: 240 }, { trim: 60, ext: true, late: 180 }]), 240);
  assert.equal(commonLate([]), 0);
});

test('remembered: another speaker stays another speaker, also from an older file', async () => {
  const { r, at, hold } = await room(['mac1', 'jbl'], { phone: 'remote' });
  await hold('phone', 'mac1'); await hold('phone', 'jbl');
  const devices = JSON.parse(JSON.stringify([...r.known.values()]));
  delete devices.find((d) => d.id === 'mac1').tuned; delete devices.find((d) => d.id === 'mac1').ext;
  const q = new Room({ store: { load: () => ({ devices }), save() {}, flush() {} }, library: { tracks: [], get() {} }, loadCalibMath: math });
  const d = q.join({ send() {} }, { id: 'jbl', name: 'jbl' }), m = q.join({ send() {} }, { id: 'mac1', name: 'mac1' });
  assert.deepEqual([d.ext, d.tuned, d.trim], [true, true, at('jbl').trim]);
  assert.deepEqual([m.ext, m.tuned, m.trim], [false, at('mac1').trim !== 0, at('mac1').trim]);
  await q.close(); await r.close();
});
