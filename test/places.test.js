'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const load = () => import('file://' + path.join(__dirname, '..', 'public', 'js', 'places.js'));
const devs = (n, at = (i) => ({ x: 0.5 + i, y: 0.5 })) => Array.from({ length: n }, (_, i) => ({ id: 'd' + i, ...at(i) }));
const gap = (a, b) => Math.abs((((a - b) % 360) + 540) % 360 - 180);

test('in the middle of a room: all equally far, spread out, and away from the walls', async () => {
  const { bestPlaces, angles } = await load();
  for (let n = 2; n <= 10; n++) for (const scene of ['party', 'movie']) {
    const room = { w: 7, h: 6, listen: { x: 3.5, y: 3 }, facing: 20, scene }, { places, squeezed } = bestPlaces(devs(n), room);
    assert.equal(squeezed, false);
    assert.equal(new Set(places.map((p) => p.angle)).size, n);
    for (const p of places) {
      assert.ok(Math.abs(p.d - places[0].d) < 1e-9 && p.d >= 1 && p.d <= 2.5, `${n} ${p.d}`);
      assert.ok(Math.abs(Math.hypot(p.x - 3.5, p.y - 3) - p.d) < 1e-9);
      assert.ok(p.x >= 0.39 && p.x <= 6.61 && p.y >= 0.39 && p.y <= 5.61);
    }
  }
  assert.deepEqual([...angles(5, true)].sort((a, b) => a - b), [-110, -30, 0, 30, 110]);
  assert.deepEqual(angles(4).sort((a, b) => a - b), [-135, -45, 45, 135]);
});

test('directions follow where you look', async () => {
  const { bestPlaces, side } = await load();
  const { places } = bestPlaces(devs(2), { w: 6, h: 6, listen: { x: 3, y: 3 }, facing: 90, scene: 'party' }); // to the right on the map
  assert.ok(places.every((p) => p.x > 3.5));
  assert.deepEqual([0, -30, 30, -90, 110, -140, 180, 360].map(side), ['straight ahead', 'front left', 'front right', 'left', 'right', 'back left', 'behind you', 'straight ahead']);
});

test('a sofa against the wall: nobody ends up in the wall, or on top of somebody else', async () => {
  const { bestPlaces } = await load();
  for (let n = 2; n <= 8; n++) for (const scene of ['party', 'movie']) for (const listen of [{ x: 2.5, y: 3.8 }, { x: 0.3, y: 3.7 }, { x: 0, y: 0 }]) {
    const { places } = bestPlaces(devs(n), { w: 5, h: 4, listen, facing: 0, scene });
    for (const p of places) assert.ok(p.x >= 0 && p.x <= 5 && p.y >= 0 && p.y <= 4 && Number.isFinite(p.move));
  }
  const { places, squeezed } = bestPlaces(devs(4), { w: 5, h: 4, listen: { x: 2.5, y: 3.8 }, facing: 0, scene: 'party' });
  assert.equal(squeezed, true);
  assert.ok(places.every((p) => p.d >= 0.99), JSON.stringify(places));
  places.forEach((p, i) => places.slice(i + 1).forEach((q) => assert.ok(gap(p.angle, q.angle) >= 25)));
});

test('everybody takes the place that is close by', async () => {
  const { bestPlaces } = await load();
  const room = { w: 6, h: 6, listen: { x: 3, y: 3 }, facing: 0, scene: 'party' }, first = bestPlaces(devs(6), room).places;
  const again = bestPlaces(first.map(({ id, x, y }) => ({ id, x, y })).reverse(), room).places;
  assert.ok(again.every((p) => p.move < 1e-9));
});
