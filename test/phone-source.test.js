'use strict';
// The sound of an iPhone's own apps: a second socket next to the page of that iPhone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');
const { start } = require('../server');

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
function frame(first, value = 1000, rate = 44100, n = 882) {
  const b = Buffer.alloc(24 + n * 4);
  b[0] = 2; b[1] = 2; b.writeUInt16LE(n, 2); b.writeDoubleLE(first, 8); b.writeUInt32LE(rate, 16);
  for (let i = 24; i < b.length; i += 2) b.writeInt16LE(value, i);
  return b;
}

async function boot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-src-'));
  const app = await start({ port: 0, httpPort: null, dataDir: path.join(dir, 'd'), musicDir: path.join(dir, 'm'), makeBuiltins: (m) => fs.mkdirSync(m, { recursive: true }), openssl: false, movieTools: null, roomOptions: { onePerMachine: false }, live: { appSupported: false } });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const open = async (first) => {
    const ws = new WebSocket(`wss://127.0.0.1:${app.port}/ws`, { rejectUnauthorized: false, headers: { Host: 'localhost:47811', Origin: 'http://localhost:47811' } });
    const c = { ws, msgs: [], bin: [], closed: false, send: (m) => ws.send(Buffer.isBuffer(m) ? m : JSON.stringify(m)) };
    ws.on('message', (d, isBin) => { if (isBin) c.bin.push(d); else c.msgs.push(JSON.parse(d)); });
    ws.on('close', () => { c.closed = true; });
    await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
    c.send(first); await wait(150);
    c.has = (type) => c.msgs.find((m) => m.t === type);
    return c;
  };
  return { app, open, live: app.room.live, page: (name, role) => open({ t: 'hello', name, role, browser: name }) };
}

test('an iPhone plays its own apps into the room, and falls silent itself', async (t) => {
  const { app, open, live, page } = await boot(t);
  const early = await open({ t: 'source' });
  assert.match(early.has('sourceStop').message, /join the room/); await wait(600); assert.ok(early.closed);

  const phone = await page('iPhone', 'speaker');
  const id = phone.has('welcome').id;
  const s = await open({ t: 'source', name: 'iPhone' });
  assert.ok(s.has('sourceOk'));
  assert.deepEqual([live.state.source, live.state.sourceDevice, live.state.status], ['phone', id, 'starting']);
  assert.equal(app.room.snapshot().devices[0].role, 'remote');
  const mac = await page('Mac', 'speaker');
  for (let i = 0; i < 30; i++) { s.send(frame(9000 + i * 882)); await wait(15); }
  await wait(100);
  assert.equal(live.state.status, 'playing');
  assert.equal(mac.bin.length, 30); assert.equal(phone.bin.length, 0);
  assert.equal(mac.bin[1].readUInt32LE(16), 44100);
  s.send(Buffer.from('junk')); s.send({ t: 'live', action: 'stop' }); await wait(50); // it is a source, not a page
  assert.equal(live.state.active, true);

  s.ws.close(); await wait(150);
  assert.equal(live.state.active, false);
  phone.send({ t: 'live', action: 'start', source: 'phone' }); await wait(50); // a page alone cannot
  assert.equal(live.state.active, false);
});

test('stopping in the room, or something else that plays, ends the capture on the iPhone', async (t) => {
  const { open, live, page } = await boot(t);
  const phone = await page('iPhone', 'remote');
  const a = await open({ t: 'source' });
  phone.send({ t: 'live', action: 'stop' }); await wait(700);
  assert.match(a.has('sourceStop').message, /stopped/); assert.ok(a.closed); assert.equal(live.state.active, false);
  const b = await open({ t: 'source' });
  const c = await open({ t: 'source' });
  assert.match(b.has('sourceStop').message, /took over/); assert.equal(live.state.active, true);
  await wait(600); assert.equal(live.state.active, true); // the old one closing does not stop the new one
  phone.send({ t: 'live', action: 'start', source: 'tab' }); await wait(100);
  assert.ok(c.has('sourceStop')); assert.equal(live.state.source, 'tab');
  phone.send({ t: 'live', action: 'stop' }); await wait(50);
  phone.ws.close(); await wait(150); // its page fell asleep behind the music app
  const e = await open({ t: 'source' });
  assert.ok(e.has('sourceOk')); assert.equal(live.state.active, true);
});

test('the iPhone tells what it gets from iOS; the page says so when no sound comes', async (t) => {
  const { open, live, page } = await boot(t);
  await page('iPhone', 'remote');
  const lines = []; live.log = (l) => lines.push(l);
  const s = await open({ t: 'source' });
  s.send({ t: 'sourceInfo', video: 90, app: 0, mic: 0, format: 'x\n"y"', note: {} }); await wait(60);
  assert.match(lines[0], /^iphone video=90 app=0 /); assert.equal(live.state.message, ''); // give it a moment
  live.lastLoud -= 9000;
  s.send({ t: 'sourceInfo', video: 200, app: 0 }); await wait(60);
  assert.match(live.state.message, /passes on no sound/);
  s.send(frame(0)); await wait(60);
  assert.deepEqual([live.state.status, live.state.message], ['playing', '']);
});
