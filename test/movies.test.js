'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { MovieLibrary, handleMovieHttp } = require('../lib/movies');
const { MovieAudio, Limiter, foldHeights, layoutFor, findTools } = require('../lib/movie-audio');

const tools = findTools();
const skip = tools ? false : 'ffmpeg is not installed';
let root;
let library;
const ff = (...a) => execFileSync(tools.ffmpeg, ['-nostdin', '-v', 'error', '-y', ...a], { cwd: root });
const at = (n) => path.join(root, 'movies', n);
const until = async (fn) => { for (let i = 0; i < 400; i++) { if (fn()) return; await new Promise((r) => { setTimeout(r, 50); }); } assert.fail('took too long'); };

/** 12 s, a white picture and a beep in the same moment at every whole second. */
function samples() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-movies-'));
  fs.mkdirSync(path.join(root, 'movies'));
  ff('-f', 'lavfi', '-i', "color=c=black:s=160x90:r=24:d=12,drawbox=w=160:h=90:color=white:t=fill:enable='eq(mod(n,24),0)'", '-c:v', 'libx264', '-bf', '3', '-g', '48', '-pix_fmt', 'yuv420p', 'v.mkv');
  // Every channel beeps, each at its own loudness, so that swapped channels show.
  const beep = (g) => `${g}*sin(2*PI*1000*t)*lt(mod(t,1),0.03)`;
  ff('-f', 'lavfi', '-i', `aevalsrc='${[0.5, 0.25, 0.4, 0.3, 0.35, 0.2].map(beep).join('|')}':c=5.1:s=48000:d=12`, 'six.wav');
  ff('-f', 'lavfi', '-i', `aevalsrc='${beep(0.5)}|${beep(0.25)}':c=stereo:s=44100:d=12`, 'two.wav');
  fs.writeFileSync(path.join(root, 's.srt'), '1\n00:00:02,000 --> 00:00:03,500\n<i>Hello</i> there\n\n2\n00:00:05,000 --> 00:00:06,000\nSecond\n');
  const v = ['-i', 'v.mkv'];
  ff(...v, '-i', 'six.wav', '-i', 's.srt', '-map', '0', '-map', '1', '-map', '2', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '384k', '-metadata:s:a:0', 'language=eng', at('aac 5.1.mkv'));
  ff(...v, '-i', 'six.wav', '-c:v', 'copy', '-c:a', 'ac3', '-b:a', '448k', at('ac3.mkv'));
  ff(...v, '-i', 'six.wav', '-c:v', 'copy', '-c:a', 'eac3', '-b:a', '448k', '-output_ts_offset', '7', at('eac3 late start.mkv'));
  ff(...v, '-i', 'two.wav', '-c:v', 'copy', '-c:a', 'aac', at('plain.mp4'));
  // The sound starts 0.5 s after the picture, or before it, with its beeps still in the right place.
  ff(...v, '-ss', '0.5', '-i', 'two.wav', '-filter_complex', '[1:a]asetpts=PTS+0.5/TB[a]', '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', at('late sound.mp4'));
  ff('-itsoffset', '1', ...v, '-i', 'two.wav', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', at('late picture.mp4'));
  ff('-ss', '1.3', '-i', at('plain.mp4'), '-c', 'copy', at('cut.mp4')); // an edit list in the middle of a group of pictures
  ff(...v, '-i', 'two.wav', '-c:v', 'copy', '-c:a', 'mp2', at('stream.ts'));
  ff(...v, '-i', 'two.wav', '-c:v', 'mpeg4', '-q:v', '4', '-bf', '2', '-c:a', 'pcm_s16le', at('old.avi'));
  ff(...v, '-i', 'two.wav', '-c:v', 'mpeg2video', '-q:v', '4', '-c:a', 'mp2', at('tv.ts'));
  ff(...v, '-i', 'two.wav', '-c:v', 'libx265', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p10le', '-c:a', 'aac', at('hevc.mkv'));
  fs.writeFileSync(at('broken.mkv'), 'this is no movie');
  fs.writeFileSync(at('notes.txt'), 'x');
  const old = new Date(Date.now() - 60000);
  for (const n of fs.readdirSync(at(''))) fs.utimesSync(at(n), old, old);
}

/** Movie positions of the white pictures as Chrome will show them: container time + videoOffset. */
function flashes({ videoPath, videoOffset }) {
  const r = spawnSync(tools.ffmpeg, ['-nostdin', '-hide_banner', '-copyts', '-i', videoPath, '-an', '-fps_mode', 'passthrough',
    '-vf', 'scale=1:1,format=gray,showinfo', '-f', 'null', '-'], { maxBuffer: 1e8 });
  return [...r.stderr.toString().matchAll(/pts_time:(\S+).*?mean:\[(\d+)/g)].filter((m) => m[2] > 128).map((m) => Number(m[1]) + videoOffset);
}

function decode(file, track, startAt, layout, { slow = false } = {}) {
  return new Promise((resolve, reject) => {
    const a = new MovieAudio({ ffmpeg: tools.ffmpeg, file, track, startAt, layout });
    const parts = [];
    let next = 0;
    a.on('pcm', (b, first) => {
      assert.equal(a.paused, false);
      assert.equal(first, next);
      next += b.length / a.channels / 2;
      parts.push(Buffer.from(b));
      if (slow && parts.length % 50 === 0) { a.pause(); setTimeout(() => a.resume(), 3); }
    });
    a.on('error', reject);
    a.on('end', () => {
      const all = Buffer.concat(parts);
      const s = new Int16Array(all.buffer.slice(all.byteOffset, all.byteOffset + all.length));
      resolve({ s, channels: a.channels, frames: s.length / a.channels });
    });
    a.start();
  });
}

/** Onsets of the beeps, s after startAt. */
function onsets({ s, channels, frames }) {
  const out = [];
  let quiet = 0;
  for (let i = 0; i < frames; i++) {
    const loud = Math.abs(s[i * channels]) > 2500;
    if (loud && quiet > 4800) out.push(i / 48000);
    quiet = loud ? 0 : quiet + 1;
  }
  return out;
}

test.before(async () => {
  if (skip) return;
  samples();
  library = new MovieLibrary({ dir: path.join(root, 'movies'), cacheDir: path.join(root, 'cache') });
  await library.start();
  await until(() => library.list().every((m) => m.state !== 'new' || m.video));
});
test.after(() => { library?.close(); if (root) fs.rmSync(root, { recursive: true, force: true }); });

test('lists movies with their tracks', { skip }, () => {
  const m = library.get('aac 5.1.mkv');
  assert.equal(library.list().length, 12);
  assert.deepEqual(m.video, { codec: 'h264', w: 160, h: 90 });
  assert.deepEqual([m.audio[0].channels, m.audio[0].layout, m.audio[0].lang, m.audio[0].atmos], [6, '5.1', 'eng', false]);
  assert.equal(m.subs[0].text, true);
  assert.ok(Math.abs(m.duration - 12) < 0.1);
  assert.equal(library.get('plain.mp4').state, 'ready');
  assert.equal(library.get('broken.mkv').state, 'error');
  assert.equal(library.get('../s.srt'), undefined);
  assert.ok(Math.abs(library.get('eac3 late start.mkv').duration - 12) < 0.1);
});

for (const [name, layout] of [['aac 5.1.mkv', '5.1'], ['ac3.mkv', '5.1'], ['eac3 late start.mkv', '7.1'], ['plain.mp4', 'stereo'], ['late sound.mp4', 'stereo'],
  ['late picture.mp4', 'stereo'], ['cut.mp4', 'stereo'], ['stream.ts', 'stereo'], ['old.avi', 'stereo'], ['tv.ts', 'stereo'], ['hevc.mkv', 'stereo']]) {
  test(`beeps meet flashes within 2 ms: ${name}`, { skip }, async (t) => {
    const ready = await library.prepare(name);
    assert.equal(library.get(name).state, 'ready');
    // "late picture" deliberately has every flash one second after a beep.
    const seen = flashes(ready);
    assert.ok(seen.length >= 10, `${seen.length} flashes`);
    const track = library.get(name).audio[0].index;
    let worst = 0;
    for (const startAt of [0, 0.37, 2.5, 5.123, 9.4]) {
      const heard = onsets(await decode(ready.file, track, startAt, layout)).map((x) => x + startAt);
      for (const f of seen) {
        if (f < startAt + 0.2 || f > 10.9) continue;
        if (name === 'late sound.mp4' && f < 0.6) continue;
        worst = Math.max(worst, Math.min(...heard.map((h) => Math.abs(h - f))));
      }
    }
    t.diagnostic(`worst ${(worst * 1000).toFixed(2)} ms`);
    assert.ok(worst < 0.002, `${worst * 1000} ms`);
  });
}

test('channels stay in order, loudness stays, silence fills up to the end', { skip }, async () => {
  const track = library.get('ac3.mkv').audio[0].index;
  const peaks = async (layout) => {
    const r = await decode(at('ac3.mkv'), track, 3, layout, { slow: true });
    assert.ok(Math.abs(r.frames / 48000 - 9) < 0.1, `${r.frames}`);
    return Array.from({ length: r.channels }, (_, c) => { let p = 0; for (let i = c; i < r.s.length; i += r.channels) p = Math.max(p, Math.abs(r.s[i])); return p / 32768; });
  };
  const near = (a, b) => a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) < 0.05, `${a} / ${b}`));
  const five = await peaks('5.1');
  near([...five.slice(0, 3), ...five.slice(4)], [0.5, 0.25, 0.4, 0.35, 0.2]); // FL FR FC SL SR
  assert.ok(five[3] > 0.02 && five[3] < 0.2, 'AC-3 filters 1 kHz out of the LFE channel, but not all of it');
  const seven = await peaks('7.1');
  near(seven.slice(0, 3), [0.5, 0.25, 0.4]);
  assert.ok(seven[4] + seven[6] > 0.3 && seven[5] + seven[7] > 0.15, `${seven}`);
  const two = await peaks('stereo');
  assert.ok(two[0] <= 1 && two[0] > 0.9 && two[1] < two[0], `${two}`);
});

test('limiter: quiet passes untouched, peaks never clip', () => {
  const l = new Limiter(1);
  const quiet = new Float32Array(240).fill(0.5);
  const loud = new Float32Array(240).map((_, i) => 2 * Math.sin(i / 5));
  const out = [quiet, quiet, loud, quiet, null].map((b) => l.push(b)).filter(Boolean);
  assert.equal(out.length, 4);
  assert.equal(out[0].readInt16LE(200), 16384);
  for (const b of out) for (let i = 0; i < b.length; i += 2) assert.ok(Math.abs(b.readInt16LE(i)) <= 32767);
  const w = new Int16Array(new Uint8Array(out[2]).buffer);
  assert.ok(w.filter((x) => Math.abs(x) >= 32767).length === 0);
});

test('height channels fold into 7.1', { skip }, async () => {
  assert.equal(layoutFor(1), 'stereo');
  assert.equal(foldHeights(8, '7.1'), null);
  assert.match(foldHeights(12, '7.1.4'), /FL=c0\+0\.7071\*c8\|.*BL=c4\+0\.7071\*c10/);
  const f = path.join(root, 'twelve.mkv');
  ff('-f', 'lavfi', '-i', "aevalsrc='0|0|0|0|0|0|0|0|0.4*sin(2*PI*300*t)|0|0|0':c=FL+FR+FC+LFE+BL+BR+SL+SR+TFL+TFR+TBL+TBR:s=48000:d=1", '-c:a', 'pcm_s16le', f);
  const r = await decode(f, 0, 0, '7.1');
  let p = 0;
  for (let i = 0; i < r.s.length; i += 8) p = Math.max(p, r.s[i]);
  assert.ok(Math.abs(p / 32768 - 0.283) < 0.02, `${p / 32768}`);
});

test('stop is silent, a missing track is an error', { skip }, async () => {
  const a = new MovieAudio({ ffmpeg: tools.ffmpeg, file: at('ac3.mkv'), track: 1, startAt: 0, layout: '5.1' });
  let after = 0;
  await new Promise((r) => { a.once('pcm', () => { a.stop(); a.on('pcm', () => after++); a.on('end', () => after++); a.on('error', () => after++); setTimeout(r, 200); }); a.start(); });
  assert.equal(after, 0);
  await assert.rejects(decode(at('ac3.mkv'), 9, 0, '5.1'), /sound track/);
});

test('HTTP: ranges, subtitles, uploads, no way out of the folder', { skip }, async () => {
  const server = http.createServer(async (req, res) => {
    if (!await handleMovieHttp(req, res, req.url, library)) { res.writeHead(418); res.end(); }
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const id = encodeURIComponent('aac 5.1.mkv');
    await library.prepare('aac 5.1.mkv');
    const r = await fetch(`${base}/movie/${id}`, { headers: { Range: 'bytes=4-7' } });
    assert.equal(r.status, 206);
    assert.equal(await r.text(), 'ftyp');
    assert.equal((await fetch(`${base}/movie/${id}`, { headers: { Range: 'bytes=999999999-' } })).status, 416);
    const sub = library.get('aac 5.1.mkv').subs[0].index;
    const vtt = await (await fetch(`${base}/movie-sub/${id}/${sub}.vtt`)).text();
    assert.match(vtt, /^WEBVTT[^]*00:02\.0\d\d --> 00:03\.5\d\d\n<i>Hello<\/i> there/);
    for (const p of ['/movie/..%2Fs.srt', '/movie/notes.txt', '/movie/broken.mkv', `/movie-sub/${id}/99.vtt`]) assert.equal((await fetch(base + p)).status, 404);
    assert.equal((await fetch(`${base}/other`)).status, 418);
    const put = (n, body) => fetch(`${base}/api/movie?name=${encodeURIComponent(n)}`, { method: 'PUT', body });
    assert.equal((await put('a.txt', 'x')).status, 415);
    assert.equal((await put('../a.mp4', 'x')).status, 400);
    const up = await put('plain.mp4', fs.readFileSync(at('plain.mp4')));
    assert.deepEqual(await up.json(), { id: 'plain (2).mp4' });
    await until(() => library.get('plain (2).mp4')?.state === 'ready');
  } finally { server.closeAllConnections?.(); server.close(); }
});

test('the prepared copy is reused, and removed with its movie', { skip }, async () => {
  const cache = path.join(root, 'cache');
  const { videoPath, videoOffset } = await library.prepare('ac3.mkv');
  const again = new MovieLibrary({ dir: path.join(root, 'movies'), cacheDir: cache });
  await again.start();
  await until(() => again.get('ac3.mkv').state === 'ready');
  assert.equal((await again.prepare('ac3.mkv')).videoOffset, videoOffset);
  again.close();
  assert.ok(fs.existsSync(videoPath));
  fs.rmSync(at('ac3.mkv'));
  await library.scan();
  assert.ok(!fs.existsSync(videoPath));
  assert.equal(library.get('ac3.mkv'), undefined);
  assert.ok(!fs.readdirSync(cache).some((n) => n.endsWith('.part')));
});
