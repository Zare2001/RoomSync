'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { Room } = require('../lib/room');

const C = 0.343; // m per ms
const math = () => import('file://' + path.join(__dirname, '..', 'public', 'js', 'calib-math.js'));
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const far = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// Real places, and how late each laptop's speaker is.
const TRUTH = { A: { x: 1, y: 0.8, e: 4, db: 0 }, B: { x: 4.2, y: 1.1, e: 11.3, db: -9 }, C: { x: 2.4, y: 3.4, e: 0, db: -3 }, phone: { x: 2.9, y: 2.1, e: 0 }, D: { x: 0.7, y: 2.6, e: 7, db: -2 }, E: { x: 4.6, y: 2.9, e: 2, db: -5 } };

async function room(ids, mics, noise = 0.02, slip = null) {
  const r = new Room({ store: { load: () => ({}), save() {}, flush() {} }, library: { tracks: [], get() {} }, loadCalibMath: math, options: { calibLeadMs: 5, slotMs: 700, calibGraceMs: 3000 } });
  const log = [];
  for (const id of ids) {
    const client = { send(text) {
      const m = JSON.parse(text);
      if (id === ids[0] && m.t !== 'state') log.push(m);
      if (m.t !== 'calibRun' || !(m.record || m.order).includes(id)) return;
      const slots = [], clock = 1000 * (1 + id.length);
      for (let k = 0; k < m.order.length * m.rounds; k++) {
        const s = m.order[k % m.order.length];
        const d = s === id ? 0.15 : far(TRUTH[s], TRUTH[id]);
        const at = clock + k * 700 + TRUTH[s].e + (m.delays?.[s] || 0) + d / C + (Math.random() - 0.5) * noise + (slip && id === 'phone' && k >= slip() ? 10 : 0);
        slots.push({ deviceId: s, round: Math.floor(k / m.order.length), at: at / 1000, snr: 30, drr: 40, echoes: [],
          level: 50 + id.length * 3 + TRUTH[s].db - 20 * Math.log10(d) + 20 * Math.log10(m.gains?.[s] ?? 1) + (Math.random() - 0.5) * 0.4 });
      }
      setTimeout(() => r.handle(r.devices.get(id), { t: 'calibResult', runId: m.runId, slots }), 5);
    } };
    const d = r.join(client, { id, name: id, listener: id === 'phone' });
    d.status = { micOk: mics.includes(id) };
  }
  return { r, log, at: (id) => r.devices.get(id) };
}

/** Real difference between the first and the last arrival at the phone with the delays in use. */
async function realSpread(r) {
  const { computeDelays } = await math();
  const s = r.speakers(), d = computeDelays(s, { ...r.room, mode: 'spot' });
  const t = s.map((x) => TRUTH[x.id].e + d[x.id] + far(TRUTH[x.id], TRUTH.phone) / C);
  return Math.max(...t) - Math.min(...t);
}

test('phone on the spot: silent, found on the map, room tuned to it and checked', async () => {
  const { r, log, at } = await room(['A', 'B', 'C', 'phone'], ['A', 'B', 'C', 'phone']);
  assert.deepEqual(r.speakers().map((d) => d.id), ['A', 'B', 'C']);
  r.handle(at('phone'), { t: 'calib', action: 'start' });
  await sleep(400);
  const done = log.filter((m) => m.t === 'calibDone');
  assert.equal(done.length, 1);
  assert.ok(done[0].ok, done[0].message);
  assert.match(done[0].message, /everything is placed on the map/);
  assert.ok(r.calib.last.spot.spread < 0.1, `${r.calib.last.spot.spread}`);
  assert.ok(await realSpread(r) < 0.05);
  assert.ok(r.calib.last.spot.loudness < 0.8, `${r.calib.last.spot.loudness}`); // 100 % and 60 % laptops end up equal
  assert.ok(Math.abs(at('A').level + 9) < 0.5 && Math.abs(at('C').level + 6) < 0.5 && at('B').level === 0, JSON.stringify(r.speakers().map((d) => d.level)));
  // The map may be turned or mirrored as a whole; the distances to the phone must be right.
  for (const id of ['A', 'B', 'C']) assert.ok(Math.abs(far(at(id), r.room.listen) - far(TRUTH[id], TRUTH.phone)) < 0.05, id);
  assert.deepEqual([at('phone').x, at('phone').y], [r.room.listen.x, r.room.listen.y]);
  assert.equal(log.filter((m) => m.t === 'calibRun').every((m) => !m.order.includes('phone')), true); // it never makes a sound
  await r.close();
});

test('only the phone can listen: timing is still exact at the spot, place is left alone', async () => {
  const { r, log, at } = await room(['A', 'B', 'C', 'phone'], ['phone']);
  const place = { ...r.room.listen };
  r.startCalib(); await sleep(400);
  const done = log.find((m) => m.t === 'calibDone');
  assert.ok(done.ok, done.message);
  assert.deepEqual(r.room.listen, place);
  assert.ok(await realSpread(r) < 0.05);
  // Knocked out of tune: the check says so.
  at('A').trim += 9; log.length = 0;
  r.startSpotCalib(true); await sleep(300);
  assert.equal(log.find((m) => m.t === 'calibDone').ok, false);
  await r.close();
});

test('switching the listener on and off; dragging the spot moves it', async () => {
  const { r, at } = await room(['A', 'B', 'phone'], []);
  assert.equal(at('phone').listener, true);
  r.handle(at('A'), { t: 'room', patch: { listen: { x: 1, y: 1 } } });
  assert.deepEqual([at('phone').x, at('phone').y], [1, 1]);
  r.handle(at('A'), { t: 'device', id: 'B', patch: { listener: true } });
  assert.deepEqual([at('phone').listener, at('B').listener], [false, true]);
  assert.equal(r.speakers().length, 2);
  r.startCalib(); assert.match(r.calib.last.message, /microphone on B/);
  r.handle(at('A'), { t: 'device', id: 'B', patch: { listener: false } });
  assert.equal(r.speakers().length, 3);
  await r.close();
});

test('locate: many random rooms', async () => {
  const { locate } = await math();
  const errs = [];
  for (let k = 0; k < 200; k++) {
    const R = () => Math.random(), rm = { w: 5, h: 4 };
    const s = [{ id: 'a', x: 0.3 + R() * 1.2, y: 0.3 + R() }, { id: 'b', x: 3.5 + R() * 1.2, y: 0.3 + R() }, { id: 'c', x: 1.5 + R() * 2, y: 3 + R() * 0.8 }];
    const p = { x: 1.8 + R() * 1.4, y: 1.5 + R() };
    const got = locate(s, Object.fromEntries(s.map((d) => [d.id, 50 + far(d, p) / C + (R() - 0.5) * 0.1])), rm, { x: 2.5, y: 2 });
    errs.push(got ? far(got, p) : 9);
  }
  errs.sort((a, b) => a - b);
  console.log(`place error cm: median ${(errs[100] * 100).toFixed(1)}, p95 ${(errs[190] * 100).toFixed(1)}`);
  assert.ok(errs[190] < 0.08);
});

test('without a listener the laptops match their loudness by hearing each other', async () => {
  const { r, log, at } = await room(['A', 'B', 'C'], ['A', 'B', 'C']);
  r.startCalib(); await sleep(300);
  const done = log.find((m) => m.t === 'calibDone');
  assert.ok(done.ok, done.message);
  assert.match(done.message, /quietest, B/);
  assert.ok(Math.abs(at('A').level + 9) < 0.7 && Math.abs(at('C').level + 6) < 0.7 && at('B').level === 0, JSON.stringify(r.speakers().map((d) => d.level)));
  await r.close();
});

test('a lost block of the recording, anywhere, does no harm', async () => {
  for (let at = 1; at < 9; at++) {
    const { r, log } = await room(['A', 'B', 'C', 'phone'], ['A', 'B', 'C', 'phone'], 0.02, () => at);
    r.startCalib(); await sleep(250);
    const done = log.find((m) => m.t === 'calibDone');
    assert.ok(done?.ok, `slip at ${at}: ${done?.message}`);
    assert.ok(await realSpread(r) < 0.1, `slip at ${at}: ${await realSpread(r)}`);
    await r.close();
  }
});

/** spoil(pass) -> {id: extra ms} heard by the phone in that pass. */
async function spoiled(spoil) {
  const k = await room(['A', 'B', 'C', 'phone'], ['A', 'B', 'C', 'phone']);
  const real = k.r.calibResult.bind(k.r); let n = 0;
  k.r.calibResult = (d, m) => { if (d.id === 'phone') { const by = spoil(++n); for (const s of m.slots) s.at += (by[s.deviceId] || 0) / 1000; } real(d, m); };
  k.r.startCalib(); await sleep(500);
  const done = k.log.filter((m) => m.t === 'calibDone');
  assert.equal(done.length, 1);
  return { ...k, done: done[0], runs: k.log.filter((m) => m.t === 'calibRun').length };
}

test('one bad pass out of three is outvoted, whichever it is', async () => {
  for (const bad of [1, 2, 3]) {
    const k = await spoiled((p) => (p === bad ? { B: 9 } : {}));
    assert.ok(k.done.ok, k.done.message);
    assert.equal(k.runs, bad === 3 ? 2 : 3);
    assert.ok(await realSpread(k.r) < 0.1, `bad ${bad}: ${await realSpread(k.r)}`);
    await k.r.close();
  }
});

test('small disagreement is averaged without another round of chirps', async () => {
  const k = await spoiled((p) => (p === 2 ? { B: 1.6 } : {}));
  assert.equal(k.runs, 2); assert.ok(k.done.ok); assert.match(k.done.message, /averaged/);
  assert.ok(await realSpread(k.r) < 1);
  await k.r.close();
});

test('a device that is never the same is named, after three passes at most', async () => {
  const k = await spoiled((p) => ({ C: [0, 15, -20, 40][p] }));
  assert.equal(k.runs, 3); assert.equal(k.done.ok, false); assert.match(k.done.message, /^C arrives at a different moment/);
  await k.r.close();
});

test('tuning again without moving anything leaves the map still', async () => {
  const k = await room(['A', 'B', 'C', 'phone'], ['A', 'B', 'C', 'phone'], 0.25);
  k.r.startCalib(); await sleep(400);
  const at = () => JSON.stringify([...k.r.devices.values()].map((d) => [d.x, d.y]));
  const first = at();
  for (let i = 0; i < 4; i++) { k.r.startCalib(); await sleep(400); assert.equal(at(), first); }
  TRUTH.phone.x -= 0.6; // now somebody really moves the phone
  k.r.startCalib(); await sleep(400); TRUTH.phone.x += 0.6;
  assert.notEqual(at(), first);
  const p = [...k.r.devices.values()], old = JSON.parse(first);
  assert.deepEqual(p.slice(0, 3).map((d) => [d.x, d.y]), old.slice(0, 3)); // the laptops stay
  assert.ok(Math.abs(Math.hypot(p[3].x - old[3][0], p[3].y - old[3][1]) - 0.6) < 0.15);
  await k.r.close();
});

const shape = (r, ids) => { // largest error in any distance on the map
  let max = 0;
  for (const a of ids) for (const b of ids) max = Math.max(max, Math.abs(far(r.devices.get(a), r.devices.get(b)) - far(TRUTH[a], TRUTH[b])));
  return max;
};

test('places: laptops without a microphone are found as well', async () => {
  const all = ['A', 'B', 'C', 'D', 'E', 'phone'];
  const { r, log } = await room(all, ['A', 'B', 'C', 'phone']);
  r.startCalib(); await sleep(500);
  assert.match(log.find((m) => m.t === 'calibDone').message, /everything is placed/);
  assert.ok(shape(r, all) < 0.12, `${shape(r, all)}`);
  assert.ok(await realSpread(r) < 0.05);
  await r.close();
});

test('places: one laptop that spoils the solution does not spoil the map', async () => {
  const all = ['A', 'B', 'C', 'D', 'phone'];
  const { r, log } = await room(all, all);
  const real = r.calibResult.bind(r);
  r.calibResult = (d, m) => { if (d.id === 'D') for (const s of m.slots) if (s.deviceId === 'D') s.at += 0.008; real(d, m); }; // hears itself wrong
  r.startCalib(); await sleep(500);
  assert.match(log.find((m) => m.t === 'calibDone').message, /everything is placed/);
  assert.ok(shape(r, all) < 0.12, `${shape(r, all)}`);
  await r.close();
});

test('places: a room drawn too small grows instead of squeezing the laptops', async () => {
  const all = ['A', 'B', 'C', 'D', 'phone'];
  const { r } = await room(all, all);
  r.applyRoom({ w: 2, h: 1.5 });
  r.startCalib(); await sleep(500);
  assert.ok(shape(r, all) < 0.06, `${shape(r, all)}`);
  assert.ok(r.room.w > 2 && r.room.h > 1.5);
  for (const d of r.devices.values()) assert.ok(d.x >= 0 && d.x <= r.room.w && d.y >= 0 && d.y <= r.room.h);
  await r.close();
});

test('the whole map can be turned and mirrored without changing its shape', async () => {
  const all = ['A', 'B', 'C', 'phone'];
  const { r, at } = await room(all, all);
  r.startCalib(); await sleep(400);
  const side = () => { const [a, b, c] = ['A', 'B', 'C'].map(at); return Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)); };
  const before = side();
  r.handle(at('A'), { t: 'layout', mirror: true });
  assert.equal(side(), -before); assert.ok(shape(r, all) < 0.06);
  for (let i = 0; i < 7; i++) r.handle(at('A'), { t: 'layout', turn: 15 });
  assert.ok(shape(r, all) < 0.06, `${shape(r, all)}`); assert.equal(Math.round(r.room.facing), 105);
  const kept = JSON.stringify(all.map((id) => [at(id).x, at(id).y]));
  r.startCalib(); await sleep(400); // measuring again respects how people turned it
  assert.equal(JSON.stringify(all.map((id) => [at(id).x, at(id).y])), kept);
  await r.close();
});

test('the screen has a place of its own: it stays when the spot moves, and turns with the map', async () => {
  const { r, at } = await room(['A', 'B', 'phone'], []);
  const say = (patch) => r.handle(at('A'), { t: 'room', patch });
  say({ screen: { x: 2, y: 0.5, angle: 0 } });
  say({ listen: { x: 3, y: 3 } });
  assert.deepEqual(r.room.screen, { x: 2, y: 0.5, angle: 0 });
  const gap = () => Math.hypot(r.room.screen.x - at('A').x, r.room.screen.y - at('A').y);
  const before = gap();
  r.handle(at('A'), { t: 'layout', turn: 30 });
  assert.ok(Math.abs(gap() - before) < 1e-6);
  assert.equal(Math.round(r.room.screen.angle), 30);
  const l = r.room.listen, c = r.room.screen; // looking at it
  assert.ok(Math.abs(((Math.atan2(c.x - l.x, l.y - c.y) * 180 / Math.PI + 360) % 360) - r.room.facing) < 0.01);
  say({ screen: { x: 'a', y: 1 } }); assert.deepEqual(r.room.screen, c);
  say({ screen: null }); assert.equal(r.room.screen, null);
  await r.close();
});

test('a remote control: no sound, no place, no part in tuning; roles can change', async () => {
  const { r, log, at } = await room(['A', 'B', 'C', 'phone'], ['A', 'B', 'C', 'phone']);
  const bin = [];
  const d = r.join({ send() {}, sendBinary: (b) => bin.push(b) }, { id: 'hand', name: 'Hand', role: 'remote' });
  assert.equal(r.snapshot().devices.find((x) => x.id === 'hand').role, 'remote');
  assert.deepEqual(r.speakers().map((x) => x.id), ['A', 'B', 'C']);
  assert.equal(r.listener().id, 'phone');
  const place = [d.x, d.y];
  r.startCalib(); await sleep(500);
  assert.ok(log.find((m) => m.t === 'calibDone').ok);
  assert.ok(log.filter((m) => m.t === 'calibRun').every((m) => !m.order.includes('hand') && !m.record.includes('hand')));
  r.turnMap({ turn: 40 });
  assert.deepEqual([d.x, d.y], place);
  r.handle(at('A'), { t: 'device', id: 'hand', patch: { role: 'listener' } });
  assert.deepEqual([at('phone').listener, d.listener, d.remote], [false, true, false]);
  r.handle(at('A'), { t: 'device', id: 'hand', patch: { role: 'speaker' } });
  assert.deepEqual([d.listener, d.remote, r.speakers().length], [false, false, 5]);
  r.handle(at('A'), { t: 'device', id: 'hand', patch: { role: 'nonsense' } });
  assert.equal(r.speakers().length, 5);
  await r.close();
});
