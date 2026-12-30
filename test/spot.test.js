'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { Room } = require('../lib/room');

const C = 0.343; // m per ms
const math = () => import('file://' + path.join(__dirname, '..', 'public', 'js', 'calib-math.js'));
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const far = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// Real places, how late each loudspeaker is (ms) and how loud it is.
const TRUTH = {
  A: { x: 1, y: 0.8, e: 4, db: 0 }, B: { x: 4.2, y: 1.1, e: 11.3, db: -6 }, C: { x: 2.4, y: 3.4, e: 0, db: -3 },
  boxA: { x: 0.7, y: 2.6, e: 190, db: 3 }, boxB: { x: 4.6, y: 2.9, e: 310, db: -1 }, phone: { x: 2.9, y: 2.1, e: 0 },
};

/** The real room with simulated devices. ids = who is there; `hear(l, s, slot)` may change or drop (null) what l hears of s. */
function room(ids, { deaf = [], thin = [], hear = (l, s, slot) => slot, saved = {} } = {}) {
  const r = new Room({ store: { load: () => saved, save() {}, flush() {} }, library: { tracks: [], get() {} }, loadCalibMath: math, options: { calibLeadMs: 5, calibGraceMs: 500 } });
  const log = [], at = (id) => r.devices.get(id);
  const add = (id) => {
    const client = { send(text) {
      const m = JSON.parse(text);
      if (id === ids[0] && m.t !== 'state') log.push(m);
      if (m.t !== 'calibRun' || !m.record.includes(id)) return;
      const slots = [];
      for (let k = 0; k < m.order.length * m.rounds; k++) {
        const s = m.order[k % m.order.length], d = s === id ? 0.15 : far(TRUTH[s], TRUTH[id]);
        const slot = { deviceId: s, round: Math.floor(k / m.order.length), at: 1000 * (1 + id.length) + k * m.slotMs + TRUTH[s].e + d / C + (Math.random() - 0.5) * 0.02,
          snr: 30, drr: 40, echoes: [], level: 50 + id.length * 3 + TRUTH[s].db - 20 * Math.log10(d) };
        const got = hear(id, s, slot);
        if (got) slots.push({ ...got, at: got.at / 1000 });
      }
      setTimeout(() => at(id) && r.handle(at(id), { t: 'calibResult', runId: m.runId, slots }), 2);
    } };
    const d = r.join(client, { id, name: id, listener: id === 'phone' });
    r.handle(d, { t: 'status', micOk: !deaf.includes(id), thin: thin.includes(id) });
    if (id.startsWith('box')) r.handle(d, { t: 'device', id, patch: { ext: true } });
    // The map as somebody drew it: right to within half a metre.
    if (!saved.done) r.handle(d, { t: 'device', id, patch: { x: TRUTH[id].x + 0.3, y: TRUTH[id].y - 0.2 } });
    return client;
  };
  ids.forEach(add);
  const tune = async () => {
    log.length = 0; r.handle(at(ids[0]), { t: 'calib', action: 'start' });
    for (let i = 0; i < 200 && !log.some((m) => m.t === 'calibDone'); i++) await sleep(5);
    await sleep(30); // time for a second round, which there must never be
    assert.equal(log.filter((m) => m.t === 'calibDone').length, 1);
    return { done: log.find((m) => m.t === 'calibDone'), runs: log.filter((m) => m.t === 'calibRun') };
  };
  return { r, log, at, add, tune };
}

const spread = (v) => Math.max(...v) - Math.min(...v);
/** Real difference (ms) between the devices themselves; `ids` = of these only. */
const uneven = (r, ids = r.speakers().map((d) => d.id)) => spread(ids.map((id) => TRUTH[id].e + r.devices.get(id).trim));
/** Real difference between the first and the last arrival at the phone, with the delays that the music gets. */
async function atPhone(r) {
  const { computeDelays } = await math(), s = r.speakers(), d = computeDelays(s, { ...r.room, mode: 'spot' });
  return spread(s.map((x) => TRUTH[x.id].e + d[x.id] + far(TRUTH[x.id], TRUTH.phone) / C));
}

test('always one round: laptops, with boxes, with a phone on the spot', async () => {
  for (const [ids, slot] of [[['A', 'B', 'C'], 700], [['A', 'B', 'C', 'phone'], 700], [['A', 'B', 'C', 'boxA', 'boxB'], 1200], [['A', 'B', 'C', 'boxA', 'boxB', 'phone'], 1200]]) {
    const k = room(ids), { done, runs } = await k.tune();
    assert.ok(done.ok, done.message);
    assert.equal(runs.length, 1, ids.join());
    assert.equal(runs[0].slotMs, slot);
    assert.ok(!runs[0].order.includes('phone')); // it never makes a sound
    assert.match(done.message, new RegExp(`^All ${ids.length - ids.includes('phone')} devices are in sync`));
    assert.ok(uneven(k.r) < 0.3, `${ids}: ${uneven(k.r)}`);
    if (ids.includes('phone')) assert.ok(await atPhone(k.r) < 0.1, `${await atPhone(k.r)}`);
    assert.ok(k.r.speakers().every((d) => d.tuned));
    await k.r.close();
  }
});

test('who listens: laptops and the spot, never a box, phones only if there is nobody else', async () => {
  const who = async (ids, o) => { const k = room(ids, o), { runs } = await k.tune(); await k.r.close(); return runs[0]?.record; };
  assert.deepEqual(await who(['A', 'B', 'C', 'boxA', 'phone'], { thin: ['C', 'phone'] }), ['A', 'B', 'phone']);
  assert.deepEqual(await who(['A', 'B', 'boxA'], { deaf: ['B'] }), ['A']);
  assert.deepEqual(await who(['A', 'B'], { thin: ['A', 'B'] }), ['A', 'B']);
  const one = room(['A', 'B', 'boxA'], { deaf: ['B'] }); assert.equal((await one.tune()).done.message, 'All 3 devices are in sync.'); await one.r.close();
  const none = room(['A', 'boxA'], { deaf: ['A'] }), { done, runs } = await none.tune();
  assert.equal(runs.length, 0); assert.match(done.message, /microphone on one laptop/); await none.r.close();
  const ear = room(['A', 'B', 'phone'], { deaf: ['phone'] });
  assert.match((await ear.tune()).done.message, /microphone on phone/); await ear.r.close();
});

test('only the phone listens: still exact at the spot', async () => {
  const k = room(['A', 'B', 'C', 'boxA', 'phone'], { deaf: ['A', 'B', 'C'] }), { done } = await k.tune();
  assert.ok(done.ok, done.message);
  assert.ok(await atPhone(k.r) < 0.1);
  await k.r.close();
});

test('30 December: noise taken for a soft laptop spoils nobody, and turns nobody down', async () => {
  // B is almost silent. The phone "hears" it 270 ms too early at -66 dB, the others do not hear it at all.
  const k = room(['A', 'B', 'C', 'boxA', 'boxB', 'phone'], { hear: (l, s, x) => (s !== 'B' || l === 'B' ? x : l === 'phone' ? { ...x, at: x.at - 270, level: x.level - 66, snr: 9 } : null) });
  const { done, runs } = await k.tune();
  assert.equal(runs.length, 1); assert.ok(done.ok, done.message);
  assert.match(done.message, /B is much softer than the rest/);
  assert.ok(uneven(k.r, ['A', 'C', 'boxA', 'boxB']) < 0.5, `${uneven(k.r, ['A', 'C', 'boxA', 'boxB'])}`);
  assert.ok(uneven(k.r) < 5, `${uneven(k.r)}`); // B hears itself and the rest, so it still fits by the map
  assert.ok(k.r.speakers().every((d) => d.level >= -9), JSON.stringify(k.r.speakers().map((d) => d.level)));
  await k.r.close();
});

test('a device that nobody hears is named; the rest is in sync, and it gets the usual delay', async () => {
  const k = room(['A', 'B', 'C', 'boxA', 'phone'], { deaf: ['B'], hear: (l, s, x) => (s === 'B' ? null : x) }), { done, runs } = await k.tune();
  assert.equal(runs.length, 1); assert.equal(done.ok, false);
  assert.match(done.message, /^B was not heard\. .*The other 3 are in sync\.$/);
  assert.ok(uneven(k.r, ['A', 'C', 'boxA']) < 0.3);
  assert.ok(uneven(k.r) < 15, `${uneven(k.r)}`);
  assert.equal(k.at('B').tuned, false);
  await k.r.close();
});

test('missed once: a device that was tuned keeps what it had', async () => {
  let miss = false;
  const k = room(['A', 'B', 'C', 'boxA', 'phone'], { hear: (l, s, x) => (miss && (s === 'B' || s === 'boxA') ? null : x) });
  await k.tune(); const first = uneven(k.r); miss = true;
  const { done } = await k.tune();
  assert.equal(done.ok, false); assert.equal(k.r.calib.last.partial, true);
  assert.match(done.message, /^B and boxA were not heard/);
  assert.ok(uneven(k.r) < first + 0.3, `${first} ${uneven(k.r)}`);
  await k.r.close();
});

test('a Bluetooth speaker that nobody marked as one is tuned all the same', async () => {
  TRUTH.C.e = 200;
  for (const ids of [['A', 'B', 'C', 'phone'], ['A', 'B', 'C']]) {
    const k = room(ids, { deaf: ['C'] }), { done } = await k.tune();
    assert.ok(done.ok, `${ids}: ${done.message}`);
    if (ids[3]) assert.ok(await atPhone(k.r) < 0.1); else assert.ok(uneven(k.r) < 5, `${uneven(k.r)}`);
    await k.r.close();
  }
  TRUTH.C.e = 0;
});

test('a room that is drawn too small grows instead of squeezing the map', async () => {
  const k = room(['A', 'B', 'C', 'phone']);
  k.r.handle(k.at('A'), { t: 'room', patch: { w: 2.5, h: 2 } });
  await k.tune();
  for (const [a, b] of [['A', 'B'], ['B', 'C'], ['A', 'phone']]) assert.ok(Math.abs(far(k.at(a), k.at(b)) - far(TRUTH[a], TRUTH[b])) < 0.05, a + b);
  assert.ok(await atPhone(k.r) < 0.1);
  await k.r.close();
});

test('a TV that is two seconds late is found the second time', async () => {
  TRUTH.boxB.e = 2050;
  const k = room(['A', 'B', 'C', 'boxB'], { hear: (l, s, x) => (s === 'boxB' && k.log.findLast((m) => m.t === 'calibRun').slotMs < 3000 ? null : x) });
  const first = await k.tune(); assert.match(first.done.message, /^boxB was not heard/);
  const next = await k.tune(); assert.ok(next.done.ok, next.done.message);
  assert.equal(next.runs.length, 1); assert.equal(next.runs[0].slotMs, 3500);
  assert.ok(uneven(k.r) < 0.5, `${uneven(k.r)}`);
  TRUTH.boxB.e = 310;
  await k.r.close();
});

test('whoever is not there during a round still fits in afterwards', async () => {
  const ids = ['A', 'B', 'C', 'boxA'], k = room(ids);
  await k.tune(); assert.ok(uneven(k.r) < 0.3);
  k.r.leave(k.at('boxA').client); await k.tune(); k.add('boxA'); // away
  assert.ok(uneven(k.r) < 0.5, `away: ${uneven(k.r)}`);
  const role = (id, v) => k.r.handle(k.at('A'), { t: 'device', id, patch: { role: v } });
  role('C', 'listener'); await k.tune(); role('C', 'speaker'); // on the spot (where the map has it wrong), then it plays again
  assert.ok(uneven(k.r) < 6, `spot: ${uneven(k.r)}`);
  k.r.leave(k.at('C').client); k.r.devices.delete('C'); k.r.known.delete('C'); k.add('C'); // a new laptop
  assert.ok(uneven(k.r) < 12, `new: ${uneven(k.r)}`); // as late as the other laptops, until the next round
  await k.r.close();
});

test('without a listener the laptops match their loudness by hearing each other', async () => {
  const k = room(['A', 'B', 'C']); await k.tune();
  assert.ok(Math.abs(k.at('A').level + 6) < 0.7 && Math.abs(k.at('C').level + 3) < 0.7 && k.at('B').level === 0, JSON.stringify(k.r.speakers().map((d) => d.level)));
  await k.r.close();
});

test('tuning again changes nothing that was right', async () => {
  const k = room(['A', 'B', 'C', 'boxA', 'phone']); await k.tune();
  const now = () => k.r.speakers().map((d) => [d.x, d.y, d.trim]), first = now();
  for (let i = 0; i < 3; i++) { await k.tune(); now().forEach((d, j) => d.forEach((v, q) => assert.ok(Math.abs(v - first[j][q]) < 0.1, `${v} ${first[j][q]}`))); }
  await k.r.close();
});

test('switching the listener on and off; dragging the spot moves it', async () => {
  const { r, at } = room(['A', 'B', 'phone']);
  assert.equal(at('phone').listener, true);
  r.handle(at('A'), { t: 'room', patch: { listen: { x: 1, y: 1 } } });
  assert.deepEqual([at('phone').x, at('phone').y], [1, 1]);
  r.handle(at('A'), { t: 'device', id: 'B', patch: { listener: true } });
  assert.deepEqual([at('phone').listener, at('B').listener], [false, true]);
  assert.equal(r.speakers().length, 2);
  r.handle(at('A'), { t: 'device', id: 'B', patch: { listener: false } });
  assert.equal(r.speakers().length, 3);
  await r.close();
});

const measured = async (k, from, id) => {
  k.log.length = 0; k.r.handle(k.at(from), { t: 'calib', action: 'near', id });
  for (let i = 0; i < 200 && !k.log.some((m) => m.t === 'calibDone'); i++) await sleep(5);
  return k.log.find((m) => m.t === 'calibDone');
};

test('one Bluetooth speaker by hand: only that one changes, whatever was wrong with it', async () => {
  const k = room(['A', 'B', 'C', 'boxA', 'boxB', 'phone']); await k.tune();
  const before = Object.fromEntries(k.r.speakers().map((d) => [d.id, d.trim]));
  TRUTH.boxA.e = 420; // connected again, now later
  const place = { ...TRUTH.boxA }; Object.assign(TRUTH.boxA, { x: TRUTH.A.x, y: TRUTH.A.y + 0.15 }); // the laptop is held next to it
  const done = await measured(k, 'A', 'boxA');
  Object.assign(TRUTH.boxA, { x: place.x, y: place.y });
  assert.ok(done.ok && done.near, done.message); assert.match(done.message, /^boxA plays 416 ms later than A/);
  assert.equal(k.log.filter((m) => m.t === 'calibRun').length, 1);
  assert.ok(uneven(k.r) < 0.5, `${uneven(k.r)}`);
  for (const d of k.r.speakers()) if (d.id !== 'boxA') assert.equal(d.trim, before[d.id], d.id);
  // Not from a phone, a box, the listening spot, and not for a laptop.
  for (const [a, b] of [['phone', 'boxA'], ['boxB', 'boxA'], ['A', 'B']]) { k.r.handle(k.at(a), { t: 'calib', action: 'near', id: b }); assert.equal(k.r.run, null, a + b); }
  TRUTH.boxA.e = 190;
  await k.r.close();
});

test('by hand, a speaker that is not heard keeps what it had, and is waited for longer next time', async () => {
  let deaf = true;
  const k = room(['A', 'boxA'], { hear: (l, s, x) => (deaf && s === 'boxA' ? null : x) });
  const first = await measured(k, 'A', 'boxA');
  assert.equal(first.ok, false); assert.match(first.message, /A did not hear boxA/); assert.equal(k.at('boxA').trim, 0);
  deaf = false; const next = await measured(k, 'A', 'boxA');
  assert.ok(next.ok, next.message); assert.equal(k.log.find((m) => m.t === 'calibRun').slotMs, 3500);
  await k.r.close();
});

test('30 December: a Bluetooth speaker whose delay is still moving is tuned to where it is now', async () => {
  // As it was heard: 127, 104 and 77 ms late in the three rounds.
  const k = room(['A', 'B', 'C', 'boxA'], { hear: (l, s, x) => (s === 'boxA' ? { ...x, at: x.at + [50, 27, 0][x.round] } : x) }), { done } = await k.tune();
  assert.ok(done.ok, done.message); assert.match(done.message, /delay of boxA is still moving/);
  assert.ok(uneven(k.r) < 0.5, `${uneven(k.r)}`);
  await k.r.close();
});

test('a phone whose page cannot play is told apart from a speaker that is too soft', async () => {
  const k = room(['A', 'B', 'boxA'], { hear: (l, s, x) => (s === 'boxA' ? null : x) });
  const send = k.r.broadcast.bind(k.r);
  k.r.broadcast = (m) => { send(m); if (m.t === 'calibRun') k.r.handle(k.at('boxA'), { t: 'calibPlayed', runId: m.runId, n: 0 }); };
  const { done } = await k.tune();
  assert.match(done.message, /^boxA made no sound\. Open RoomSync on it and tap the screen\. The other 2 are in sync\.$/);
  await k.r.close();
});
