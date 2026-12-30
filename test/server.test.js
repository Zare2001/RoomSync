'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { start } = require('../server.js');

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const agent = new https.Agent({ rejectUnauthorized: false });

async function boot(t, opts = {}) {
  const dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'roomsync-'));
  const musicDir = path.join(dir, 'music');
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(musicDir, { recursive: true });
  fs.mkdirSync(publicDir, { recursive: true });
  if (!opts.builtins) for (const n of ['Click test.wav', 'Demo loop.wav']) fs.writeFileSync(path.join(musicDir, n), 'fake');
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<h1>hi</h1>');
  const app = await start({ port: 0, httpPort: 0, musicDir, publicDir, dataDir: path.join(dir, 'data'), moviesDir: path.join(dir, 'movies'), ...opts });
  const clients = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clients.forEach((c) => c.ws.terminate());
    await app.close();
  };
  t.after(async () => { await close(); if (!opts.dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  const join = async (id, name = id) => { const c = await joinClient(app.port, id, name); clients.push(c); return c; };
  return { app, dir, musicDir, close, join, base: `https://localhost:${app.port}` };
}

async function joinClient(port, id, name) {
  const ws = new WebSocket(`wss://localhost:${port}/ws`, { rejectUnauthorized: false, origin: `https://localhost:${port}` });
  const c = { ws, log: [], state: null, id, send: (t, m = {}) => ws.send(JSON.stringify({ ...m, t })) };
  const waiters = new Set();
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    c.log.push(m);
    if (m.state) c.state = m.state;
    for (const w of [...waiters]) w();
  });
  c.until = (fn, ms = 4000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(check); reject(new Error(`timeout: ${fn}`)); }, ms);
    function check() {
      const v = fn(c);
      if (v) { clearTimeout(timer); waiters.delete(check); resolve(v); }
    }
    waiters.add(check);
    check();
  });
  c.msg = (t) => c.until(() => c.log.find((m) => m.t === t));
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  c.send('hello', { id, name });
  const first = await c.until(() => c.log.find((m) => m.t === 'welcome' || m.t === 'error'));
  if (first.t === 'error') throw new Error(first.message);
  c.welcome = first;
  c.id = first.id;
  return c;
}

function request(url, { method = 'GET', headers = {}, body, rawPath } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({ host: u.hostname, port: u.port, path: rawPath || u.pathname + u.search, method, headers, agent }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const TRACK = 'Click test.wav';
const isPlaying = (c) => c.state.transport.state === 'playing';

test('three devices: welcome, clock, defaults, edits, clamping, junk', async (t) => {
  const { join } = await boot(t);
  const a = await join('a');
  await join('b');
  const c = await join('c');
  assert.ok(Array.isArray(a.welcome.urls));
  await a.until(() => a.state.devices.length === 3);
  assert.deepEqual(a.state.room, { w: 5, h: 4, mode: 'spot', listen: { x: 2.5, y: 2 }, scene: 'party', facing: 0, effect: 'none', orbitS: 12, surround: 0.7, lipSync: 0, matchLevels: true, screen: null, volume: 1 });
  a.send('room', { patch: { volume: 0.35 } }); await a.until(() => a.state.room.volume === 0.35);
  a.send('room', { patch: { volume: 7 } }); await a.until(() => a.state.room.volume === 1);
  assert.equal(new Set(a.state.devices.map((d) => `${d.x},${d.y}`)).size, 3);

  a.send('ping', { c: 12.5 });
  const pong = await a.msg('pong');
  assert.equal(pong.c, 12.5);
  assert.ok(Math.abs(pong.s - performance.now()) < 1000);

  c.send('device', { id: 'a', patch: { name: 'Kitchen', x: 99, y: -4, volume: 7, channel: 'left', trim: 1e9 } });
  await a.until(() => a.state.devices[0].name === 'Kitchen');
  const { x, y, volume, channel, trim } = a.state.devices[0];
  assert.deepEqual({ x, y, volume, channel, trim }, { x: 5, y: 0, volume: 1, channel: 'left', trim: 3500 });

  for (const junk of ['', '{', 'null', '[]', '1', '{"t":"device"}', '{"t":"device","id":"a","patch":null}', '{"t":"device","id":{},"patch":{"x":"1"}}',
    '{"t":"room","patch":{"listen":null,"w":"x","mode":"zzz"}}', '{"t":"play","trackId":{}}', '{"t":"play","trackId":"../x"}', '{"t":"seek"}',
    '{"t":"calibResult","slots":5}', '{"t":"status","rtt":"a"}', '{"t":"hello"}', '{"t":"__proto__"}', '{"t":"ready","trackId":1}', '{"t":"calib"}']) c.ws.send(junk);
  c.ws.send(Buffer.from([1, 2, 3]));
  c.send('room', { patch: { w: 3, h: 1000, mode: 'off' } });
  await a.until(() => a.state.room.mode === 'off');
  assert.equal(a.state.room.w, 3);
  assert.equal(a.state.room.h, 50);
  assert.equal(a.state.devices[0].x, 3);
  assert.equal(c.ws.readyState, WebSocket.OPEN);
});

test('play waits for every online device; a repeated play does not wait again', async (t) => {
  const { join } = await boot(t);
  const [a, b, c] = [await join('a'), await join('b'), await join('c')];
  a.send('play', { trackId: TRACK, position: 3 });
  await b.until(() => b.state.transport.waitingFor.length === 3);
  a.send('ready', { trackId: TRACK });
  b.send('ready', { trackId: 'Demo loop.wav' });
  await sleep(60);
  b.send('ready', { trackId: TRACK });
  await a.until(() => a.state.transport.waitingFor.join() === 'c');
  assert.equal(a.state.transport.state, 'loading');
  const before = performance.now();
  c.send('ready', { trackId: TRACK });
  await a.until(isPlaying);
  const lead = a.state.transport.startAt - before;
  assert.ok(lead >= 1200 && lead < 1500, `lead ${lead}`);
  assert.equal(a.state.transport.position, 3);
  assert.deepEqual(a.state.transport.waitingFor, []);

  a.send('play', { trackId: TRACK, position: 9 });
  await a.until(() => isPlaying(a) && a.state.transport.position === 9);

  const late = await join('late');
  assert.equal(late.welcome.state.transport.state, 'playing');
});

test('a device that leaves, or never answers, does not block play', async (t) => {
  const { join } = await boot(t, { roomOptions: { readyTimeoutMs: 1500 } });
  const [a, b] = [await join('a'), await join('b')];
  a.send('play', { trackId: TRACK });
  a.send('ready', { trackId: TRACK });
  await a.until(() => a.state.transport.waitingFor.join() === 'b');
  b.ws.terminate();
  await a.until(isPlaying, 1000);

  await join('c');
  a.send('play', { trackId: 'Demo loop.wav' });
  await a.until(() => a.state.transport.state === 'loading');
  const t0 = performance.now();
  await a.until(isPlaying);
  assert.ok(performance.now() - t0 > 1200);
});

test('pause, seek, resume, next and ended', async (t) => {
  const { join } = await boot(t, { roomOptions: { leadMs: 100 } });
  const [a, b] = [await join('a'), await join('b')];
  const loadAll = async (id) => {
    for (const c of [a, b]) {
      await c.until(() => c.state.transport.trackId === id);
      c.send('ready', { trackId: id });
    }
    await a.until(isPlaying);
  };
  a.send('play', { trackId: TRACK, position: 10 });
  await loadAll(TRACK);
  await sleep(400);
  const { startAt } = a.state.transport;
  a.send('pause');
  const expected = 10 + (performance.now() - startAt) / 1000;
  await a.until(() => a.state.transport.state === 'paused');
  assert.ok(Math.abs(a.state.transport.position - expected) < 0.1);

  a.send('play', { trackId: TRACK, position: a.state.transport.position });
  await a.until(isPlaying);
  const now = performance.now();
  a.send('seek', { position: 42 });
  await a.until(() => a.state.transport.position === 42);
  assert.ok(Math.abs(a.state.transport.startAt - now - 100) < 100);
  a.send('pause');
  await a.until(() => a.state.transport.state === 'paused');
  const held = a.state.transport.position;
  assert.ok(held >= 42 && held < 42.1);

  a.send('play'); // no arguments: resume
  await a.until(isPlaying);
  assert.equal(a.state.transport.position, held);
  a.send('ended', { trackId: 'Demo loop.wav' }); // stale
  a.send('ended', { trackId: TRACK });
  b.send('ended', { trackId: TRACK });
  await loadAll('Demo loop.wav');
  b.send('ended', { trackId: TRACK });
  await sleep(80);
  assert.equal(a.state.transport.trackId, 'Demo loop.wav');
  a.send('next');
  await a.until(() => a.state.transport.trackId === TRACK);
  a.send('stop');
  await a.until(() => a.state.transport.state === 'stopped');
});

test('a returning laptop regains its place, across restarts, by id or name', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roomsync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const one = await boot(t, { dir });
  const a = await one.join('a', 'Anna');
  const twin = await one.join('a', 'Anna'); // duplicated tab
  assert.notEqual(twin.id, 'a');
  a.send('device', { id: 'a', patch: { x: 1.25, trim: 7 } });
  await a.until(() => a.state.devices[0].trim === 7);
  await one.close();
  const two = await boot(t, { dir });
  const again = await two.join('new-id', 'Anna');
  const d = again.state.devices[0];
  assert.deepEqual([d.id, d.x, d.trim, d.name], ['new-id', 1.25, 7, 'Anna']);
  await two.close();
});

test('offline devices are dropped and the room has a cap', async (t) => {
  const { join, app } = await boot(t, { roomOptions: { maxOnline: 2, forgetOfflineMs: 0 } });
  const [a, b] = [await join('a'), await join('b')];
  await assert.rejects(join('c'), /full/);
  b.ws.terminate();
  await a.until(() => a.state.devices.some((d) => !d.online));
  app.room.sweep();
  await a.until(() => a.state.devices.length === 1);
});

test('http: static files, traversal, music, ranges, redirect', async (t) => {
  const { app, base, dir } = await boot(t);
  fs.symlinkSync(path.join(dir, 'data', 'key.pem'), path.join(dir, 'public', 'link.pem'));
  assert.equal((await request(base)).body.toString(), '<h1>hi</h1>');
  for (const p of ['/../data/key.pem', '/%2e%2e/data/key.pem', '/..%2fdata%2fkey.pem', '/link.pem', '/music/..%2fdata%2fkey.pem',
    '/music/../data/key.pem', '/music/.hidden', '/%00', '/%zz', '//etc/passwd', '/js/']) {
    const r = await request(base, { rawPath: p });
    assert.ok([400, 404].includes(r.status), `${p} -> ${r.status}`);
  }
  assert.equal((await request(`${base}/music/Click%20test.wav`)).body.toString(), 'fake');
  const part = await request(`${base}/music/Click%20test.wav`, { headers: { Range: 'bytes=1-2' } });
  assert.deepEqual([part.status, part.body.toString()], [206, 'ak']);
  assert.equal(JSON.parse((await request(`${base}/api/tracks`)).body).length, 2);
  const res = await new Promise((r) => { http.get({ port: app.httpPort, host: 'localhost', path: '/x', headers: { host: '10.0.0.5:8080' } }, r); });
  res.resume();
  assert.equal(res.headers.location, `https://10.0.0.5:${app.port}/x`);
});

test('websocket origin must match the host', async (t) => {
  const { app } = await boot(t);
  for (const origin of ['https://evil.example', `http://localhost:${app.port}`, 'null', undefined]) {
    const ws = new WebSocket(`wss://localhost:${app.port}/ws`, { rejectUnauthorized: false, origin });
    const err = await new Promise((r) => { ws.once('error', r); ws.once('open', () => r(null)); });
    assert.match(String(err), /403/, String(origin));
  }
});

test('upload: stored, listed, never overwritten, limited', async (t) => {
  const { base, join, musicDir } = await boot(t, { maxUpload: 100000 });
  const a = await join('a');
  const put = (name, body, headers) => request(`${base}/api/upload?name=${encodeURIComponent(name)}`, { method: 'PUT', body, headers });
  assert.deepEqual(JSON.parse((await put('Sóng & 1.mp3', 'one')).body), { id: 'Sóng & 1.mp3' });
  await a.until(() => a.state.tracks.some((x) => x.title === 'Sóng & 1'));
  assert.deepEqual(JSON.parse((await put('Sóng & 1.mp3', 'two')).body), { id: 'Sóng & 1 (2).mp3' });
  assert.equal(fs.readFileSync(path.join(musicDir, 'Sóng & 1.mp3'), 'utf8'), 'one');
  for (const [name, status] of [['../x.mp3', 400], ['a\\b.mp3', 400], ['.x.mp3', 400], ['', 400], ['x.html', 415], ['x\0.mp3', 400]]) {
    assert.equal((await put(name, 'x')).status, status, name);
  }
  assert.equal((await put('big.mp3', Buffer.alloc(100001))).status, 413);
  assert.equal((await put('big.mp3', Buffer.alloc(100001), { 'Transfer-Encoding': 'chunked' })).status, 413);
  assert.equal((await put('empty.mp3', '')).status, 400);
  assert.equal((await put('x.mp3', 'x', { Origin: 'https://evil.example' })).status, 403);

  await new Promise((resolve) => { // connection lost half way
    const req = https.request(`${base}/api/upload?name=half.mp3`, { method: 'PUT', agent, headers: { 'Content-Length': 5000 } });
    req.on('error', resolve);
    req.write('x'.repeat(100));
    setTimeout(() => req.destroy(new Error('gone')), 100);
  });
  await sleep(200);
  assert.deepEqual(fs.readdirSync(musicDir).sort(), [TRACK, 'Demo loop.wav', 'Sóng & 1 (2).mp3', 'Sóng & 1.mp3'].sort());
});

test('files copied into the music folder appear', async (t) => {
  const { join, musicDir } = await boot(t);
  const a = await join('a');
  fs.writeFileSync(path.join(musicDir, 'New.flac'), 'x');
  fs.writeFileSync(path.join(musicDir, 'notes.txt'), 'x');
  await a.until(() => a.state.tracks.length === 3);
});

const fastCalib = { calibLeadMs: 20, slotMs: 5, calibGraceMs: 400 };
async function micsOn(clients) {
  for (const c of clients) c.send('status', { micOk: true, rtt: 2 });
  await clients[0].until((c) => c.state.devices.filter((d) => d.status.micOk).length === clients.length);
}
const slotsFor = (run) => run.order.flatMap((deviceId) => [0, 1, 2].map((round) => ({ deviceId, round, at: 1 + round, snr: 20 })));

test('calibration: success is applied, junk filtered, reflections passed on', async (t) => {
  let input;
  const acoustics = { pairs: [{ from: 'a', to: 'b', drr: 3, echoes: [{ ms: 4, db: -6 }] }], strongest: null, notes: ['Hard wall.'] };
  const solveCalibration = (x) => {
    input = x;
    return { ok: true, message: 'Done.', trims: { a: 4, b: 0, zz: 1 }, distances: { 'a|b': 2 }, positions: { a: { x: 1, y: 2 } }, quality: 0.9, acoustics };
  };
  const { join } = await boot(t, { roomOptions: { ...fastCalib, calibGraceMs: 5000 }, loadCalibMath: async () => ({ solveCalibration }) });
  const [a, b] = [await join('a'), await join('b')];
  await micsOn([a, b]);
  a.send('calib', { action: 'start' });
  const run = await b.msg('calibRun');
  assert.deepEqual([run.order, run.rounds, run.slotMs], [['a', 'b'], 3, 5]);
  const [first, ...rest] = slotsFor(run).slice(0, 4);
  const echoes = [{ ms: 4, db: -6 }, { ms: 'x', db: 1 }, null, ...Array(9).fill({ ms: 1e9, db: -1e9 })];
  a.send('calibResult', { runId: run.runId, slots: [{ ...first, drr: 1e9, echoes }, { ...first, at: 99 }, ...rest, { deviceId: 'a', round: 77, at: 1 }] });
  b.send('calibResult', { runId: run.runId, slots: slotsFor(run) });
  const done = await a.msg('calibDone');
  assert.deepEqual([done.ok, done.runId, done.message], [true, run.runId, 'All 2 devices are in sync.']);
  assert.deepEqual(done.results.acoustics, acoustics);
  assert.deepEqual([input.results.a.length, input.results.b.length], [4, 6]);
  const far = { ms: 1000, db: -120 };
  assert.deepEqual(input.results.a[0], { ...first, drr: 100, echoes: [{ ms: 4, db: -6 }, far, far, far] });
  await a.until(() => !a.state.calib.running && a.state.calib.last?.ok);
  assert.deepEqual(a.state.calib.last.acoustics, acoustics);
  const d = a.state.devices[0];
  assert.deepEqual([d.trim, d.x, d.y], [4, 1, 2]);
});

test('calibration: too few mics, missing results, unsolved, solver crash, cancel', async (t) => {
  let mode = 'unsolved';
  const solveCalibration = () => { if (mode === 'crash') throw new Error('boom'); return { ok: false }; };
  const solveRound = () => ({ trims: {}, missing: [], positions: null, levels: null, off: null });
  const { join } = await boot(t, { roomOptions: fastCalib, loadCalibMath: async () => ({ solveCalibration, solveRound }) });
  const clients = [await join('a'), await join('b'), await join('c')];
  const [a] = clients;
  const go = async (act) => {
    a.log.length = 0;
    a.send('calib', { action: 'start' });
    if (act) act(await a.msg('calibRun'));
    const done = await a.msg('calibDone');
    assert.equal(done.ok, false);
    return done.message;
  };
  assert.match(await go(), /Allow the microphone on one laptop/);
  await micsOn(clients);
  const reply = (n) => (run) => clients.slice(0, n).forEach((c) => c.send('calibResult', { runId: run.runId, slots: slotsFor(run) }));
  assert.match(await go(reply(0)), /a, b and c heard nothing/);
  assert.match(await go(reply(2)), /not heard clearly: a, b and c/);
  assert.match(await go(reply(3)), /Nothing was changed/);
  mode = 'crash';
  t.mock.method(console, 'error', () => {});
  assert.match(await go(reply(3)), /Nothing was changed/);
  assert.match(await go(() => a.send('calib', { action: 'cancel' })), /cancelled/);
  await a.until(() => a.state.calib.last?.message.includes('cancelled'));
  assert.equal(a.state.calib.last.acoustics, null);
  assert.equal(a.state.devices[0].trim, 0);
});

test('certificate and built-in tracks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roomsync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const one = await boot(t, { dir, builtins: true });
  const pem = fs.readFileSync(path.join(dir, 'data', 'cert.pem'));
  const cert = new crypto.X509Certificate(pem);
  assert.match(cert.subjectAltName, /DNS:localhost/);
  assert.match(cert.subjectAltName, /IP Address:127\.0\.0\.1/);
  assert.deepEqual([...cert.keyUsage], ['1.3.6.1.5.5.7.3.1']); // serverAuth
  assert.ok(Date.parse(cert.validTo) - Date.parse(cert.validFrom) <= 398 * 86400000);
  assert.equal(fs.statSync(path.join(dir, 'data', 'key.pem')).mode & 0o777, 0o600);
  const click = fs.readFileSync(path.join(one.musicDir, 'Click test.wav'));
  assert.equal(click.length, 44 + 60 * 48000 * 2);
  for (let k = 0; k < 120; k += 7) assert.ok(click.readInt16LE(44 + k * 24000 * 2) > 15000);
  const demo = fs.readFileSync(path.join(one.musicDir, 'Demo loop.wav'));
  assert.equal(demo.length, 44 + 32 * 48000 * 4);
  let peak = 0;
  for (let i = 44; i < demo.length; i += 2) peak = Math.max(peak, Math.abs(demo.readInt16LE(i)));
  assert.ok(peak > 12000 && peak < 32700, `peak ${peak}`);
  await one.close();
  await (await boot(t, { dir, builtins: true })).close();
  assert.deepEqual(fs.readFileSync(path.join(dir, 'data', 'cert.pem')), pem);
});

test('a used port gives a friendly message', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roomsync-'));
  const blocker = net.createServer();
  await new Promise((r) => { blocker.listen(0, r); });
  t.after(() => { blocker.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: blocker.address().port, HTTP_PORT: 0, NO_OPEN: '1', MUSIC_DIR: `${dir}/m`, DATA_DIR: `${dir}/d` },
  });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((r) => { child.on('close', r); });
  assert.equal(code, 1);
  assert.match(err, /already in use/);
});

test('a second tab on the same laptop takes over instead of joining as another laptop', async (t) => {
  const { app, join } = await boot(t, { roomOptions: { onePerMachine: true } });
  const raw = async (id, name, browser) => {
    const ws = new WebSocket(`wss://localhost:${app.port}/ws`, { rejectUnauthorized: false, origin: `https://localhost:${app.port}` });
    const log = [];
    ws.on('message', (d) => log.push(JSON.parse(d)));
    await new Promise((r) => { ws.once('open', r); });
    ws.send(JSON.stringify({ t: 'hello', id, name, browser }));
    await sleep(200);
    t.after(() => ws.terminate());
    return { ws, log };
  };
  const one = await raw('one', 'Zare', 'chrome');
  one.ws.send(JSON.stringify({ t: 'device', id: 'one', patch: { x: 1.5, trim: 7 } }));
  await sleep(50);
  const two = await raw('two', 'Zare', 'chrome');
  assert.ok(one.log.some((m) => m.t === 'replaced'));
  const { devices } = two.log.find((m) => m.t === 'welcome').state;
  assert.deepEqual(devices.map((d) => [d.id, d.name, d.x, d.trim]), [['two', 'Zare', 1.5, 7]]);
  await raw('three', 'Zare', 'safari'); // another browser, same computer
  assert.deepEqual([...app.room.devices.keys()], ['three']);
  await assert.rejects(join('old', 'Zare'), /updated/); // page from an older version
  assert.deepEqual([...app.room.devices.keys()], ['three']);
  const four = await raw('four', 'Bo', 'chrome2');
  four.ws.send(JSON.stringify({ t: 'device', id: 'four', patch: { x: 4 } }));
  four.ws.send(JSON.stringify({ t: 'remove', id: 'four' }));
  await sleep(100);
  assert.ok(four.log.some((m) => m.t === 'removed'));
  assert.equal(app.room.devices.size, 0);
  const again = await raw('four', 'Bo', 'chrome2');
  assert.equal(again.log.find((m) => m.t === 'welcome').state.devices[0].x, 4);
});
