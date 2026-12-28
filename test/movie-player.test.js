'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { performance } = require('perf_hooks');
const { Live } = require('../lib/live');
const { MoviePlayer } = require('../lib/movie-player');

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const MOVIE = { id: 'm.mkv', title: 'M', duration: 100, audio: [{ index: 1, channels: 2, layout: 'stereo' }, { index: 2, channels: 6, layout: '5.1', atmos: true }], subs: [{ index: 3, text: true }], state: 'ready' };

function setup() {
  const out = { bin: [], msgs: [], audios: [] };
  const room = { now: () => performance.now(), broadcast: (m) => out.msgs.push(m), broadcastBinary: (b) => out.bin.push(b), changed() {}, pause() {}, beforeMusic() { out.before = true; } };
  const live = new Live(room, {});
  const movie = room.movie = new MoviePlayer(room, live, {
    library: { list: () => [MOVIE], prepare: async () => ({ duration: 100 }), close() {} },
    makeAudio: (o) => {
      const a = new EventEmitter(); Object.assign(a, o); a.sent = 0;
      const ch = o.layout === '5.1' ? 6 : 2;
      a.start = () => { a.timer = setInterval(() => { if (!a.paused) { a.sent += 1000; a.emit('pcm', Buffer.alloc(1000 * ch * 2, 1)); } }, 2); };
      a.pause = () => { a.paused = true; }; a.resume = () => { a.paused = false; };
      a.stop = () => { clearInterval(a.timer); a.stopped = true; };
      out.audios.push(a); return a;
    },
  });
  return { movie, live, out, done: async () => { movie.shutdown(); await live.close(); } };
}

test('a movie opens on its surround track and plays on an exact line, ahead but not too far', async () => {
  const { movie, live, out, done } = setup();
  await movie.open('nope'); assert.equal(movie.state, null);
  await movie.open('m.mkv');
  assert.deepEqual([movie.state.audioTrack, movie.state.layout, movie.state.atmos], [2, '5.1', true]);
  movie.play();
  await sleep(900);
  const s = movie.state;
  assert.ok(s.playing && live.state.line);
  assert.deepEqual([live.state.source, live.state.channels, live.state.layout], ['movie', 6, '5.1']);
  assert.equal(live.state.line.s0, s.startAt);
  const f = out.bin[1];
  assert.deepEqual([f[1], f.readUInt16LE(2), f.readDoubleLE(8), f.length], [6, 960, 960, 24 + 960 * 12]);
  const ahead = s.startAt + out.bin.length * 20 - performance.now();
  assert.ok(ahead > 2500 && ahead < 3600, `ahead ${ahead}`);
  assert.ok(out.audios[0].paused);
  const late = []; movie.catchUp({ sendBinary: (b) => late.push(b) });
  assert.equal(late.length, out.bin.length);
  await done();
});

test('pause keeps the place, seek and another track start a new stream, end stops', async () => {
  const { movie, live, out, done } = setup();
  await movie.open('m.mkv');
  movie.play(); await sleep(150);
  movie.state.startAt -= 10000; // as if 10 s had been played
  const first = live.state.epoch;
  movie.pause();
  assert.ok(Math.abs(movie.state.position - 8.6) < 0.4, `${movie.state.position}`);
  assert.equal(live.state.line, null);
  assert.ok(out.audios[0].stopped);
  movie.play(); await sleep(60);
  assert.ok(out.audios[1].startAt > 8);
  movie.seek(50); await sleep(60);
  assert.equal(out.audios[2].startAt, 50);
  movie.audio(1); await sleep(60);
  assert.deepEqual([out.audios[3].track, live.state.channels], [1, 2]);
  assert.ok(live.state.epoch > first);
  movie.subs(3); assert.equal(movie.state.subTrack, 3); movie.subs(9); assert.equal(movie.state.subTrack, 3);
  movie.state.startAt -= 60000; await sleep(80);
  assert.equal(movie.state.playing, false);
  assert.equal(movie.state.position, 100);
  movie.close(); assert.equal(live.state.active, false);
  await done();
});
