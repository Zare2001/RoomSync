'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { AppTap, FrameParser } = require('../lib/tap.js');
const { Spotify, parseNow } = require('../lib/spotify.js');

const frame = (kind, payload) => {
  const head = Buffer.alloc(5);
  head.writeUInt32LE(payload.length + 1, 0);
  head[4] = kind;
  return Buffer.concat([head, payload]);
};
const json = (o) => frame(0, Buffer.from(JSON.stringify(o)));
const pcm = (first, rate, samples) => {
  const b = Buffer.alloc(12 + samples.length * 2);
  b.writeDoubleLE(first, 0);
  b.writeUInt32LE(rate, 8);
  samples.forEach((s, i) => b.writeInt16LE(s, 12 + i * 2));
  return frame(1, b);
};

async function until(check, what, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timeout: ${what}`);
    await sleep(5);
  }
}

/** An AppTap with a fake helper: each launch connects over TCP like the real one. */
function setup(t, { token = (x) => x, connect = true, build = async () => {}, timing } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taptest-'));
  const seen = { sockets: [], launches: [], states: [], pcm: [], killed: [] };
  const tap = new AppTap({
    dataDir,
    build,
    kill: async (pid, signal) => { seen.killed.push([pid, signal]); },
    timing: { launch: 300, denied: 60, backoff: 20, grace: 60, ...timing },
    launch: async (info) => {
      seen.launches.push({ ...info, token: fs.readFileSync(info.tokenFile, 'utf8'), mode: fs.statSync(info.tokenFile).mode & 0o777 });
      if (!connect) return;
      const s = net.connect(info.port, '127.0.0.1');
      s.on('error', () => {});
      s.on('close', () => { s.gone = true; });
      s.write(json({ token: token(seen.launches.at(-1).token) }));
      seen.sockets.push(s);
    },
  });
  tap.on('status', (s) => seen.states.push(s));
  tap.on('pcm', (...a) => seen.pcm.push(a));
  t.after(async () => {
    await tap.stop();
    seen.sockets.forEach((s) => s.destroy());
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { tap, seen, dataDir, last: () => seen.states.at(-1)?.state };
}

test('parser survives every way to cut the stream', () => {
  const bytes = Buffer.concat([json({ a: 1 }), pcm(7, 48000, [1, -2, 3, -4]), json({ b: 2 })]);
  for (let size = 1; size <= bytes.length; size++) {
    const got = [];
    const p = new FrameParser((kind, payload) => got.push([kind, payload.toString('hex')]));
    for (let i = 0; i < bytes.length; i += size) p.push(bytes.subarray(i, i + size));
    assert.deepEqual(got.map((g) => g[0]), [0, 1, 0]);
    assert.equal(got[1][1], bytes.subarray(4 + 8 + 5, 4 + 8 + 5 + 20).toString('hex'));
  }
  assert.throws(() => new FrameParser(() => {}).push(Buffer.from([255, 255, 255, 255, 0])));
  assert.throws(() => new FrameParser(() => {}).push(Buffer.from([0, 0, 0, 0, 0])));
});

test('captures PCM, keeps the token private, and stops the helper', async (t) => {
  const { tap, seen, dataDir, last } = setup(t);
  tap.start();
  await until(() => seen.sockets.length, 'launch');
  assert.equal(seen.launches[0].mode, 0o600);
  assert.ok(!seen.launches[0].tokenFile.startsWith(dataDir));
  const bytes = Buffer.concat([json({ state: 'capturing', message: '', peak: 0.5, pid: 2 ** 30 }), pcm(960, 44100, [1, -1, 32767, -32768])]);
  for (const b of bytes) { seen.sockets[0].write(Buffer.from([b])); if (b % 16 === 0) await sleep(1); }
  await until(() => seen.pcm.length, 'pcm');
  const [buf, rate, arrival, first] = seen.pcm[0];
  assert.deepEqual([...new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2)], [1, -1, 32767, -32768]);
  assert.equal(rate, 44100);
  assert.equal(first, 960);
  assert.ok(Math.abs(performance.now() - arrival) < 1000);
  assert.deepEqual(seen.states.map((s) => s.state), ['building', 'starting', 'capturing']);
  assert.ok(!fs.existsSync(seen.launches[0].tokenFile), 'token file removed');
  await tap.stop();
  await until(() => seen.sockets[0].gone, 'socket closed');
  await sleep(80);
  assert.equal(seen.launches.length, 1, 'no restart after stop');
  const log = fs.readFileSync(path.join(dataDir, 'tap.log'), 'utf8');
  assert.match(log, /capturing/);
  assert.ok(!log.includes(seen.launches[0].token));
  assert.equal(last(), 'capturing');
});

test('a wrong token gets no access', async (t) => {
  const { tap, seen, last } = setup(t, { token: () => 'wrong', timing: { launch: 100, backoff: 10_000 } });
  tap.start();
  await until(() => seen.sockets[0]?.gone, 'refused');
  assert.equal(seen.pcm.length, 0);
  await until(() => last() === 'error', 'launch timeout');
});

test('a second connection is refused', async (t) => {
  const { tap, seen, last } = setup(t);
  tap.start();
  await until(() => seen.sockets.length, 'launch');
  seen.sockets[0].write(json({ state: 'waiting', message: 'x' }));
  await until(() => last() === 'waiting', 'waiting');
  const s = net.connect(seen.launches[0].port, '127.0.0.1');
  await new Promise((resolve) => s.once('error', resolve));
});

test('restarts after a crash, with a new token', async (t) => {
  const { tap, seen, last } = setup(t);
  tap.start();
  await until(() => seen.sockets.length === 1, 'first launch');
  seen.sockets[0].write(json({ state: 'capturing', peak: 1 }));
  await until(() => last() === 'capturing', 'capturing');
  seen.sockets[0].destroy();
  await until(() => seen.sockets.length === 2, 'second launch');
  assert.ok(seen.states.some((s) => s.state === 'error'));
  assert.notEqual(seen.launches[0].token, seen.launches[1].token);
  seen.sockets[1].write(json({ state: 'capturing', peak: 1 }));
  await until(() => last() === 'capturing', 'capturing again');
});

test('gives up after repeated launch failures; start() tries again', async (t) => {
  const { tap, seen } = setup(t, { connect: false, timing: { launch: 10, backoff: 1, maxBackoff: 2 } });
  tap.start();
  await until(() => !tap.running, 'gave up');
  assert.equal(seen.launches.length, 7);
  tap.start();
  await until(() => seen.launches.length > 7, 'new launch');
});

test('silence while Spotify plays means denied, and it recovers', async (t) => {
  const { tap, seen, last } = setup(t);
  tap.start();
  await until(() => seen.sockets.length, 'launch');
  const beat = setInterval(() => seen.sockets[0].write(json({ state: 'capturing', peak: beat.peak ?? 0 })), 10);
  t.after(() => clearInterval(beat));
  await sleep(150);
  assert.equal(last(), 'capturing', 'silence while paused is normal');
  tap.notePlaying(true);
  await until(() => last() === 'denied', 'denied');
  assert.match(seen.states.at(-1).message, /System Audio Recording Only/);
  beat.peak = 0.1;
  await until(() => last() === 'capturing', 'recovered');
});

test('a build problem is reported and not repeated', async (t) => {
  const { tap, seen } = setup(t, { build: async () => { throw new Error('no clang'); } });
  tap.start();
  await until(() => seen.states.length === 2, 'error');
  assert.deepEqual(seen.states[1], { state: 'error', message: 'no clang' });
  assert.equal(seen.launches.length, 0);
  assert.equal(tap.running, false);
});

test('a helper that hangs is ended', async (t) => {
  const { tap, seen, last } = setup(t);
  tap.start();
  await until(() => seen.sockets.length, 'launch');
  seen.sockets[0].write(json({ state: 'waiting', pid: process.pid })); // a pid that stays alive
  await until(() => last() === 'waiting', 'waiting');
  await tap.stop();
  assert.deepEqual(seen.killed.map((k) => k[1]), ['SIGTERM', 'SIGKILL']);
});

test('supported() needs macOS 14.4', () => {
  assert.equal(AppTap.supported('darwin', '23.3.0'), false);
  assert.equal(AppTap.supported('darwin', '23.4.0'), true);
  assert.equal(AppTap.supported('darwin', '25.1.0'), true);
  assert.equal(AppTap.supported('linux', '25.1.0'), false);
});

const S = '\u001f';
test('now-playing text is parsed, also with a decimal comma', () => {
  assert.deepEqual(parseNow(`playing${S}12345${S}200040${S}A "title", yes${S}Bj\u00f6rk${S}Album\n`),
    { title: 'A "title", yes', artist: 'Bj\u00f6rk', album: 'Album', playing: true, position: 12.345, duration: 200.04 });
  assert.equal(parseNow(`paused${S}1500,5${S}2${S}a${S}b${S}c`).position, 1.5005);
  assert.equal(parseNow('off\n'), null);
  assert.equal(parseNow('stopped\n'), null);
});

test('polling does not overlap, reports a denial once and null once', async (t) => {
  let active = 0, most = 0, calls = 0, reply = [null, `playing${S}1${S}2${S}a${S}b${S}c\n`, ''];
  const sp = new Spotify({
    intervalMs: 5,
    exec: (file, args, options, done) => {
      calls++;
      most = Math.max(most, ++active);
      setTimeout(() => { active--; done(...reply); }, 15);
    },
  });
  t.after(() => sp.stopPolling());
  const now = [], errors = [];
  sp.on('now', (n) => now.push(n));
  sp.on('error', (e) => errors.push(e));
  sp.startPolling();
  sp.startPolling();
  await until(() => now.length >= 3, 'polls');
  assert.equal(now[0].title, 'a');
  reply = [new Error('Command failed'), '', 'execution error: Not authorized to send Apple events to Spotify. (-1743)'];
  await until(() => errors.length, 'denial');
  const before = calls;
  await until(() => calls >= before + 3, 'slower polls');
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Automation/);
  assert.equal(now.filter((n) => n === null).length, 1);
  assert.equal(most, 1);
  sp.stopPolling();
  await sleep(30);
  const end = calls;
  await sleep(80);
  assert.equal(calls, end);
});

test('a denial without a listener does not throw', async () => {
  const sp = new Spotify({ exec: (f, a, o, done) => done(new Error('x (-1743)'), '', '') });
  assert.equal((await sp.command('play')).ok, false);
});

test('commands use fixed scripts and a checked number', async () => {
  const calls = [];
  const sp = new Spotify({ exec: (file, args, options, done) => { calls.push([file, args]); done(null, '', ''); } });
  assert.equal((await sp.command('seek', 61.2345)).ok, true);
  assert.equal(calls[0][0], '/usr/bin/osascript');
  assert.equal(calls[0][1][2], '61235');
  assert.ok(!calls[0][1][1].includes('61'));
  for (const bad of ['1', NaN, Infinity, -1, 1e9, undefined, { toString: () => '1' }]) assert.equal((await sp.command('seek', bad)).ok, false);
  for (const bad of ['constructor', '__proto__', 'quit', undefined]) assert.equal((await sp.command(bad)).ok, false);
  assert.equal(calls.length, 1);
  for (const a of ['toggle', 'play', 'pause', 'next', 'previous']) await sp.command(a);
  for (const [, args] of calls) assert.match(args[1], /if application "Spotify" is running/);
  await sp.launch();
  assert.deepEqual(calls.at(-1), ['/usr/bin/open', ['-g', '-a', 'Spotify']]);
});
