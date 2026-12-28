'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { performance } = require('perf_hooks');
const { Live, parseFrame, HEADER } = require('../lib/live');

function setup(appSupported = true) {
  const out = { msgs: [], bin: [], cmds: [], taps: [] };
  const room = { now: () => performance.now(), broadcast: (m) => out.msgs.push(m), broadcastBinary: (b) => out.bin.push(b), changed() {}, pause() { out.paused = true; }, devices: new Map() };
  const live = new Live(room, {
    appSupported,
    makeTap: () => { const t = new EventEmitter(); t.start = async () => {}; t.stop = async () => { t.stopped = true; }; t.notePlaying = (v) => { t.playing = v; }; out.taps.push(t); return t; },
    makeSpotify: () => { const s = new EventEmitter(); s.launch = async () => {}; s.startPolling = () => {}; s.stopPolling = () => { s.stopped = true; }; s.command = async (...a) => { out.cmds.push(a); }; out.spotify = s; return s; },
  });
  return { live, out };
}
const pcm = (n) => Buffer.alloc(n * 4, 1);
const feed = (tap, from, count, t0 = performance.now(), rate = 48000) => { for (let i = 0; i < count; i++) tap.emit('pcm', pcm(960), rate, t0 + i * 20, from + i * 960); };

test('app source: frames get one epoch, a line follows, controls reach Spotify, stop releases it', async () => {
  const { live, out } = setup();
  live.start('app', { id: 'a' });
  const [tap] = out.taps;
  tap.emit('status', { state: 'capturing' });
  feed(tap, 5000, 40);
  assert.ok(out.paused);
  assert.equal(out.bin.length, 40);
  assert.equal(out.bin[1].readDoubleLE(8), 960); // counted from the start of the epoch
  assert.equal(out.bin[1].readUInt32LE(4), live.state.epoch);
  assert.equal(live.state.line.epoch, live.state.epoch);
  out.spotify.emit('now', { title: 'T', artist: 'A', playing: true, position: 3, duration: 100 });
  assert.equal(tap.playing, true);
  assert.equal(live.state.now.title, 'T');
  live.command('next'); live.command('seek', 12); live.command('seek', 'x'); live.command('rm -rf');
  assert.deepEqual(out.cmds, [['next', undefined], ['seek', 12]]);
  live.stop();
  assert.ok(tap.stopped && out.spotify.stopped);
  assert.equal(live.state.active, false);
  const n = out.bin.length; feed(tap, 90000, 2);
  assert.equal(out.bin.length, n); // late sound of a stopped helper is dropped
  await live.close();
});

test('restart of the counter, another rate or a long gap begin a new epoch; a small loss does not', async () => {
  const { live, out } = setup();
  live.start('app', { id: 'a' });
  const [tap] = out.taps; const t = performance.now();
  feed(tap, 0, 10, t); const e = live.state.epoch;
  feed(tap, 12000, 5, t + 250); assert.equal(live.state.epoch, e);
  feed(tap, 0, 5, t + 400); assert.equal(live.state.epoch, e + 1);
  feed(tap, 4800, 5, t + 500, 44100); assert.equal(live.state.epoch, e + 2);
  feed(tap, 9600, 5, t + 9000, 44100); assert.equal(live.state.epoch, e + 3);
  await live.close();
});

test('tab source: only the sharing laptop feeds it, junk is refused, leaving stops it', async () => {
  const { live, out } = setup(false);
  live.start('app', { id: 'a' });
  assert.equal(live.state.status, 'error');
  live.start('tab', { id: 'b' });
  const f = Buffer.concat([Buffer.alloc(HEADER), pcm(960)]);
  f[0] = 2; f[1] = 2; f.writeUInt16LE(960, 2); f.writeDoubleLE(0, 8); f.writeUInt32LE(48000, 16);
  live.fromBrowser({ id: 'a' }, f); assert.equal(out.bin.length, 0);
  live.fromBrowser({ id: 'b' }, f); assert.equal(out.bin.length, 1);
  assert.equal(live.state.status, 'playing');
  for (const bad of [Buffer.alloc(3), f.subarray(0, 100), Buffer.alloc(HEADER + 4)]) assert.equal(parseFrame(bad), null);
  live.left({ id: 'b' });
  assert.equal(live.state.active, false);
  await live.close();
});

test('underruns raise the buffer for everybody, once at a time', async () => {
  const { live, out } = setup();
  live.start('app', { id: 'a' });
  feed(out.taps[0], 0, 40, performance.now() - 780);
  live.noteUnderruns('a', 3); assert.equal(live.state.bufferMs, 700);
  const before = live.state.line.s0 - live.state.line.n0 * live.state.line.msPerSample;
  live.noteUnderruns('a', 4); assert.equal(live.state.bufferMs, 900);
  const after = live.state.line.s0 - live.state.line.n0 * live.state.line.msPerSample;
  assert.ok(Math.abs(after - before - 200) < 1, `moved ${after - before}`);
  live.noteUnderruns('a', 5); assert.equal(live.state.bufferMs, 900);
  await live.close();
});

test('silence from macOS is reported although the helper says it captures', async () => {
  const { live, out } = setup();
  live.start('app', { id: 'a' });
  const [tap] = out.taps;
  tap.emit('status', { state: 'capturing' });
  tap.emit('pcm', Buffer.alloc(2048), 48000, performance.now(), 0);
  live.checkSilence(); assert.equal(live.state.status, 'playing');
  live.lastLoud -= 6000;
  live.checkSilence(); assert.equal(live.state.status, 'silent'); assert.match(live.state.message, /RoomSync Tap/);
  tap.emit('pcm', pcm(512), 48000, performance.now(), 512);
  live.checkSilence(); assert.equal(live.state.status, 'playing');
  await live.close();
});

test('Spotify is paused when a movie takes over, and left alone when RoomSync only stops', async () => {
  const { live, out } = setup();
  live.start('app', { id: 'a' });
  out.spotify.emit('now', { title: 'T', playing: true, position: 0, duration: 9 });
  live.takeOver('movie');
  assert.deepEqual(out.cmds, [['pause', undefined]]);
  live.start('app', { id: 'a' }); live.stop();
  assert.equal(out.cmds.length, 1);
  await live.close();
});
