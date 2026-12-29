// The movie window on the external monitor. The room's sound runs on an exact line; this page bends the picture to it.
// Everything about the room comes from the page that opened this window (window.opener.roomsync).
import { DelayedVideo } from './delayed-video.js';
import { commonLate } from './geom.js';

const $ = (id) => document.getElementById(id);
const video = $('video');
const MAX_BEND = 0.03;   // of the speed: nobody sees it
const JUMP_MS = 400;     // further off than this, jumping is better than bending
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const clockText = (s) => { const t = Math.max(0, Math.floor(s)); const h = Math.floor(t / 3600); return `${h ? `${h}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}` : Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };

/* ---------- the room ---------- */
let rs = null, unsubscribe = null, state = null, perfOffset = 0, lostSince = 0;

/** performance.now() of the opener minus ours. Both windows share one thread, so asking directly is exact. */
function measureOffset() {
  let best = Infinity;
  for (let i = 0; i < 20; i++) {
    const a = performance.now(), b = window.opener.performance.now(), c = performance.now();
    if (c - a < best) { best = c - a; perfOffset = b - (a + c) / 2; }
  }
}
function findOpener() {
  let o = null;
  try { o = window.opener && !window.opener.closed ? window.opener.roomsync || null : null; } catch { /* it went to another site */ }
  if (o === rs) return;
  try { unsubscribe?.(); } catch { /* its page is gone */ }
  rs = o; unsubscribe = null;
  if (!rs) return;
  measureOffset();
  state = rs.state();
  unsubscribe = rs.onState((s) => { state = s || rs.state(); tick(); });
}
/** Shared time at a moment of this window's performance clock, or null while the clock is not set. */
function sharedAt(perf) {
  if (!rs) return null;
  try {
    const s = rs.clock?.ready === false ? null : rs.clock?.toShared ? rs.clock.toShared(perf + perfOffset) : rs.now() + (perf - performance.now());
    return Number.isFinite(s) ? s : null;
  } catch { return null; }
}
const send = (m) => { try { rs?.send(m); } catch { /* the message about the opener will show */ } };
const lipSync = () => state?.room?.lipSync || 0;
/** ms that the picture is shown later than planned: what people chose, and what slow speakers take. */
const behind = () => lipSync() + commonLate((state?.devices || []).filter((d) => d.online && (d.role || 'speaker') === 'speaker'));

/* ---------- the picture ---------- */
const player = {
  mode: 'idle',      // idle | hold (paused) | cue (waiting for its moment) | lock
  id: null, key: '', turn: 0, errs: [], rate: 1, last: null, history: [], jumps: 0,
  lead: 0.4,         // s needed to seek
  startLag: Number(localStorage.getItem('roomsync.startLag')) || 40, // ms between play() and the first moving picture
};
const movie = () => state?.movie || null;
const entry = () => state?.movies?.find((m) => m.id === movie()?.id);
const offset = () => entry()?.videoOffset || 0; // movie position = video time + offset

/** Position in the movie that belongs on the monitor at a moment of our clock. */
function positionAt(perf) {
  const m = movie();
  if (!m) return null;
  if (!m.playing) return m.position;
  const s = sharedAt(perf);
  return s === null ? null : m.position + ((s - behind() - m.startAt) / 1000) * (m.rate || 1);
}
const wantAt = (perf) => { const p = positionAt(perf); return p === null ? null : p - offset(); };
const length = () => (Number.isFinite(video.duration) ? video.duration : Infinity);

function setRate(r) { if (Math.abs(r - player.rate) > 0.0004 || r === 1) { player.rate = r; if (video.playbackRate !== r) video.playbackRate = r; } }
function reset() { player.turn++; player.errs = []; setRate(1); }

function load(id) {
  reset();
  Object.assign(player, { id, mode: 'idle', key: '', failed: 0 });
  if (id === null) { video.removeAttribute('src'); video.load(); return; }
  video.src = `movie/${encodeURIComponent(id)}`;
  video.load();
}

/** Goes to a place a little ahead of the sound, and lets go in the moment when the sound gets there. */
function cue(attempt = 0) {
  reset();
  const { turn } = player;
  player.mode = 'cue';
  player.cueSince ||= performance.now();
  video.pause();
  const want = wantAt(performance.now());
  if (want === null) { player.mode = 'idle'; return; }
  const goal = Math.max(0, movie().position - offset(), want + player.lead);
  if (goal >= length()) { video.currentTime = length(); player.mode = 'end'; return; }
  const began = performance.now();
  if (Math.abs(video.currentTime - goal) > 0.004) video.currentTime = goal;
  const step = () => {
    if (player.turn !== turn) return;
    if (video.seeking || video.readyState < 3) { setTimeout(step, 8); return; }
    const now = performance.now();
    const w = wantAt(now);
    if (w === null) { player.mode = 'idle'; return; }
    const left = (goal - w) * 1000 - player.startLag;
    if (left < -60 && attempt < 4) {
      player.lead = Math.min(6, Math.max(player.lead, ((now - began) / 1000) * 1.3 + 0.15));
      cue(attempt + 1);
      return;
    }
    if (left > 6) { setTimeout(step, Math.min(200, left - 5)); return; }
    while (performance.now() < now + left) { /* a few ms, better than a timer */ }
    player.lead = Math.max(0.25, player.lead * 0.9);
    Object.assign(player, { mode: 'lock', errs: [], fresh: true, cueSince: 0, lastFrame: performance.now() });
    video.play().catch(() => { if (player.turn === turn) player.mode = 'idle'; });
  };
  step();
}

function jump() { player.jumps++; cue(); }

/** Runs for every picture the browser shows. */
function onFrame(_now, meta) {
  video.requestVideoFrameCallback(onFrame);
  if (player.mode !== 'lock') return;
  const at = Math.max(meta.expectedDisplayTime, performance.now() - 50);
  const want = wantAt(at);
  if (want === null) return;
  const err = (meta.mediaTime - want) * 1000; // + = the picture is ahead
  const now = performance.now();
  player.lastFrame = now;
  player.last = { mediaTime: meta.mediaTime, at, err };
  player.history.push({ now, err });
  while (player.history.length && player.history[0].now < now - 2000) player.history.shift();
  const { errs } = player;
  errs.push({ now, err });
  const off = median(errs.map((e) => e.err));
  if (errs.length >= 3 && Math.abs(off) > JUMP_MS) { jump(); return; }
  // Close to the goal, look longer and steer softer, or the measuring noise itself would make the picture wander.
  const near = Math.abs(off) < 15;
  if (errs.length < 6 || now - errs[0].now < (near ? 600 : 240)) return;
  if (player.fresh) { // learn how long this computer needs to get going
    player.fresh = false;
    player.startLag = clamp(player.startLag - off * 0.7, -80, 400);
    try { localStorage.setItem('roomsync.startLag', String(Math.round(player.startLag))); } catch { /* private window */ }
  }
  // Single pictures wander by half a screen refresh; their middle is what counts. Gone in about a second.
  setRate((movie().rate || 1) * (1 - clamp(off / (near ? 2000 : 900), -MAX_BEND, MAX_BEND)));
  errs.length = 0;
}

function followMovie() {
  const m = movie();
  const e = entry();
  const usable = m && e?.state === 'ready';
  if (!usable) { if (player.id !== null && !m) load(null); video.pause(); if (player.mode !== 'idle') { reset(); player.mode = 'idle'; } return; }
  if (player.id !== m.id) load(m.id);
  if (video.error || video.readyState < 1) return;
  const now = performance.now();
  if (!m.playing) {
    if (player.mode !== 'hold') { reset(); player.mode = 'hold'; player.cueSince = 0; }
    if (!video.paused) video.pause();
    const to = clamp(m.position - offset(), 0, length());
    if (!video.seeking && Math.abs(video.currentTime - to) > 0.02) video.currentTime = to;
    return;
  }
  const want = wantAt(now);
  if (want === null) return; // the clock is being set again: just keep going
  const key = `${m.position}|${m.startAt}`;
  if (key !== player.key) {
    player.key = key;
    player.errs = [];
    if (player.mode === 'cue' || player.mode === 'end' || (player.mode === 'lock' && Math.abs(video.currentTime - want) * 1000 > JUMP_MS)) { cue(); return; }
  }
  if (player.mode === 'idle' || player.mode === 'hold') { cue(); return; }
  if (player.mode !== 'lock' || document.hidden) return;
  if (want >= length() - 0.05 || video.ended) { player.mode = 'end'; return; }
  // No pictures for a while: the network stalled, or the browser stopped the video by itself.
  if (now - player.lastFrame > 700 && (video.paused || video.readyState < 3 || Math.abs(video.currentTime - want) * 1000 > JUMP_MS)) jump();
}

video.addEventListener('error', () => {
  if (!video.getAttribute('src')) return;
  const { id } = player;
  player.failed = (player.failed || 0) + 1;
  const wait = Math.min(8000, 1000 * player.failed);
  setTimeout(() => { if (player.id === id && video.error) { const f = player.failed; load(id); player.failed = f; } }, wait);
});
video.addEventListener('playing', () => { player.failed = 0; });
document.addEventListener('visibilitychange', () => { player.errs = []; player.lastFrame = performance.now(); if (!document.hidden) { stayAwake(); tick(); } });

/* ---------- a shared browser tab ---------- */
// Chrome's own buffers between a tab's sound and the page that captures it. It offers no way to read them; measured.
const CAPTURE_MS = 30;
let tabLatency = 25, latencyRun = 0; // ms from the tab's sound being made (and captured) until it would leave this computer
/**
 * A page shows its picture when the sound leaves the speaker, but the sound is captured before that. Another page's
 * output latency cannot be read, so ask a silent context of the same kind on the same output. The opener was clicked,
 * so sound may start there.
 */
async function measureTabLatency() {
  const run = ++latencyRun;
  let ctx = null;
  try {
    ctx = new window.opener.AudioContext({ latencyHint: 'interactive' });
    const g = ctx.createGain(); g.gain.value = 0;
    const o = ctx.createConstantSource(); o.connect(g).connect(ctx.destination); o.start();
    await ctx.resume();
    await new Promise((r) => { setTimeout(r, 1500); });
    const l = ctx.outputLatency * 1000;
    if (run === latencyRun && l > 0 && l < 600) tabLatency = l;
  } catch { /* keep the usual value */ } finally { ctx?.close().catch(() => {}); }
}
navigator.mediaDevices?.addEventListener('devicechange', () => { if (delayed) setTimeout(measureTabLatency, 1000); });
/** From a picture's capture to its place in the sound: buffer, plus the sound's way to the server, minus the head start of the sound. */
function tabDelay() {
  const way = Math.min(100, (rs?.clock?.rtt || 0) / 2);
  return Math.max(0, (state?.live?.bufferMs || 700) + way + CAPTURE_MS - tabLatency + behind());
}
let delayed = null, delayedTrack = null, delayedError = '';
const tabTrack = () => { try { const t = rs?.videoTrack?.(); return t && t.readyState === 'live' ? t : null; } catch { return null; } };
function followTab(track) {
  if (track === delayedTrack) return;
  delayed?.stop();
  delayed = null; delayedTrack = track; delayedError = '';
  if (!track) return;
  measureTabLatency();
  try {
    delayed = new DelayedVideo(track, { sharedNow: () => sharedAt(performance.now()) ?? performance.now() });
    const mine = delayed;
    Promise.resolve(delayed.start($('tab'), tabDelay))
      .catch((e) => { if (delayed === mine) delayedError = e.message; });
  } catch (e) { delayedError = e.message; }
}

/* ---------- subtitles ---------- */
let subs = { key: '', cues: [], shown: '' };

export function parseVtt(text) {
  const time = (t) => { const p = t.trim().split(':').map((x) => parseFloat(x.replace(',', '.'))); return p.reduce((a, x) => a * 60 + x, 0); };
  const cues = [];
  for (const block of text.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const m = /([\d:.,]+)\s*-->\s*([\d:.,]+)(.*)/.exec(lines[i]);
    if (!m) continue;
    let body = lines.slice(i + 1).join('\n');
    const line = /line:(-?\d+)(%?)/.exec(m[3]);
    const top = /\{\\an[789]\}/.test(body) || !!(line && (line[2] ? line[1] < 50 : line[1] >= 0 && line[1] < 5));
    body = body.replace(/\{\\[^}]*\}/g, '').trim();
    if (body) cues.push({ from: time(m[1]), to: time(m[2]), body, top });
  }
  return cues.sort((a, b) => a.from - b.from);
}
/** Only b, i and u survive; everything else in the file is plain text. */
function cueNode({ body, top }) {
  const root = document.createElement('div');
  if (top) root.className = 'top';
  const plain = (s) => s.replace(/&(amp|lt|gt|nbsp|lrm|rlm);/g, (_, n) => ({ amp: '&', lt: '<', gt: '>', nbsp: '\u00a0' })[n] || '');
  let at = root;
  for (const part of body.split(/(<[^<>]*>)/)) {
    const tag = /^<(\/?)([a-z]*)[^>]*>$/i.exec(part);
    if (!tag) { if (part) at.append(plain(part)); continue; }
    const name = tag[2].toLowerCase();
    if (!['b', 'i', 'u'].includes(name)) continue;
    if (!tag[1]) { const el = document.createElement(name); at.append(el); at = el; } else if (at !== root) at = at.parentNode;
  }
  return root;
}
function followSubs() {
  const m = movie();
  const key = m && m.subTrack !== null && m.subTrack !== undefined ? `movie-sub/${encodeURIComponent(m.id)}/${m.subTrack}.vtt` : '';
  if (key !== subs.key) {
    const mine = subs = { key, cues: [], shown: '' };
    $('subs').replaceChildren();
    const get = (tries) => fetch(key).then((r) => (r.ok ? r.text() : Promise.reject(new Error(r.status)))).then((t) => { mine.cues = parseVtt(t); })
      .catch(() => { if (subs !== mine) return; if (tries) setTimeout(() => get(tries - 1), 1500); else toast('These subtitles could not be loaded.'); });
    if (key) get(3);
  }
}
function drawSubs(perf) {
  let now = [];
  if (subs.cues.length && !video.hidden) {
    const p = positionAt(perf);
    if (p !== null) now = subs.cues.filter((c) => c.from <= p && p < c.to);
  }
  const shown = now.map((c) => c.from + c.body).join('|');
  if (shown === subs.shown) return;
  subs.shown = shown;
  $('subs').replaceChildren(...now.map(cueNode));
}

/* ---------- page ---------- */
let awakeTimer = 0, seeking = false, toastTimer = 0, askedAt = 0;
function awake(ms = 2000) {
  document.body.classList.add('awake');
  clearTimeout(awakeTimer);
  awakeTimer = setTimeout(() => { if (!seeking) document.body.classList.remove('awake'); }, ms);
}
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('on'), 1800);
}
function message(title, text = '') {
  $('message').hidden = !title;
  if ($('messageTitle').textContent !== title) $('messageTitle').textContent = title;
  if ($('messageText').textContent !== text) $('messageText').textContent = text;
}
function fullscreen() {
  if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
}
async function stayAwake() { try { await navigator.wakeLock?.request('screen'); } catch { /* battery saver */ } }

function setPlay(want) { send({ t: 'movie', action: want ? 'play' : 'pause' }); }
const wantsPlay = () => !(movie()?.playing || movie()?.loading);
let seekGoal = null, seekGoalAt = 0;
function seekBy(d) {
  const m = movie();
  if (!m) return;
  // Several quick presses add up, although the room answers later.
  const from = seekGoal !== null && performance.now() - seekGoalAt < 1200 ? seekGoal : clamp(positionAt(performance.now()) ?? m.position, m.position, m.duration || Infinity);
  seekGoal = clamp(from + d, 0, m.duration || Infinity); seekGoalAt = performance.now();
  toast(clockText(seekGoal));
  send({ t: 'movie', action: 'seek', position: seekGoal });
}
function bendLips(d) {
  const v = clamp(lipSync() + d, -500, 500);
  send({ t: 'room', patch: { lipSync: v } });
  toast(v === 0 ? 'Picture exactly with the sound' : `Picture ${Math.abs(v)} ms ${v > 0 ? 'later' : 'earlier'}`);
}

addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const el = e.target;
  if (el.tagName === 'SELECT') return;
  const act = {
    ' ': () => { if (el.tagName !== 'BUTTON') setPlay(wantsPlay()); }, k: () => setPlay(wantsPlay()),
    ArrowLeft: () => seekBy(-10), ArrowRight: () => seekBy(10), f: fullscreen,
    d: () => { $('readout').hidden = !$('readout').hidden; }, '[': () => bendLips(-20), ']': () => bendLips(20),
  }[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (!act || (e.repeat && !e.key.startsWith('Arrow') && !'[]'.includes(e.key))) return;
  if (!(e.key === ' ' && el.tagName === 'BUTTON')) e.preventDefault();
  act();
  if (e.key !== 'd') awake();
});
addEventListener('pointermove', (e) => { if (e.movementX || e.movementY || e.pointerType !== 'mouse') awake(); });
addEventListener('pointerdown', () => { awake(); stayAwake(); });
$('stage').addEventListener('dblclick', fullscreen);
$('full').onclick = fullscreen;
$('play').onclick = () => setPlay(wantsPlay());
$('seek').oninput = () => { seeking = true; $('time').textContent = clockText(+$('seek').value); drawControls(); awake(); };
$('seek').onchange = () => { seeking = false; askedAt = performance.now(); send({ t: 'movie', action: 'seek', position: +$('seek').value }); };
$('subsPick').onchange = () => { const v = $('subsPick').value; send({ t: 'movie', action: 'subs', index: v === '' ? null : +v }); $('subsPick').blur(); };

let subsKey = '';
function drawControls() {
  const m = movie();
  $('controls').hidden = !m || video.hidden;
  if (!m) return;
  const going = !wantsPlay();
  $('play').setAttribute('aria-label', going ? 'Pause' : 'Play');
  $('playIcon').setAttribute('d', going ? 'M6 4h4v16H6zM14 4h4v16h-4z' : 'M7 4l13 8-13 8z');
  const p = clamp(positionAt(performance.now()) ?? m.position, m.position, m.duration || Infinity);
  $('seek').max = m.duration || 1;
  if (!seeking && performance.now() - askedAt > 400) {
    $('seek').value = p;
    $('seek').setAttribute('aria-valuetext', clockText(p));
    $('time').textContent = clockText(p);
  }
  $('seek').style.setProperty('--done', `${(+$('seek').value / (+$('seek').max || 1)) * 100}%`);
  $('total').textContent = clockText(m.duration || 0);
  const list = (entry()?.subs || []).filter((s) => s.text);
  const key = JSON.stringify(list);
  $('subsBox').hidden = !list.length;
  if (key !== subsKey) {
    subsKey = key;
    $('subsPick').replaceChildren(new Option('Off', ''), ...list.map((s, i) => new Option([s.lang, s.title].filter(Boolean).join(' ') || `Track ${i + 1}`, s.index)));
  }
  if (document.activeElement !== $('subsPick')) $('subsPick').value = m.subTrack ?? '';
}

function drawReadout() {
  if ($('readout').hidden) return;
  if (delayed) {
    const s = delayed.stats;
    $('readout').textContent = `tab  ${s.width}x${s.height}  ${s.codec}\ndelay ${Math.round(s.delayMs)} ms  late ${s.lateMs.toFixed(1)} ms\nqueue ${s.queued} (${(s.bytes / 1e6).toFixed(1)} MB)  dropped ${s.dropped}\ncapture time ${s.exact ? 'exact' : 'estimated'}  tab sound ${Math.round(tabLatency)} ms`;
    return;
  }
  const h = player.history.filter((x) => x.now > performance.now() - 2000).map((x) => x.err);
  const off = h.length ? median(h) : null;
  const q = video.getVideoPlaybackQuality();
  $('readout').textContent = `${player.mode}  picture ${off === null ? '-' : `${off > 0 ? '+' : ''}${off.toFixed(1)} ms`}\nspeed ${(player.rate * 100).toFixed(2)} %  jumps ${player.jumps}\n`
    + `dropped ${q.droppedVideoFrames}/${q.totalVideoFrames}  lip sync ${lipSync()} ms`;
}

function drawMessage(now) {
  const wantTab = !delayedTrack && new URLSearchParams(location.search).get('show') === 'tab' && !movie();
  if (!rs) {
    lostSince ||= now;
    if (now - lostSince < 1500) return;
    video.pause();
    message('The RoomSync page was closed', 'Open RoomSync on this laptop again and press the button for the movie window there.');
    return;
  }
  lostSince = 0;
  if (delayedTrack) {
    if (delayedError) message('The picture of this tab cannot be shown', delayedError);
    else if (delayed?.stats.black) message('This picture is protected', 'Netflix, Disney+ and similar sites do not let other windows show their picture. Move that tab to the monitor yourself, or play a movie file.');
    else message('');
    return;
  }
  const m = movie();
  if (!m) {
    const busy = state?.movies?.find((x) => x.state === 'preparing');
    if (busy) message(`Preparing “${busy.title}”`, `${Math.round((busy.progress || 0) * 100)} %. This is needed only once.`);
    else if (wantTab) message('Waiting for the shared tab');
    else message('No movie yet', 'Choose a movie on the RoomSync page.');
    return;
  }
  const e = entry();
  if (e?.state === 'error') message('This movie cannot be shown', e.message);
  else if (video.error) message('The picture is being loaded again');
  else if (player.mode === 'cue' && player.cueSince && now - player.cueSince > 2500) message('Loading the picture');
  else message('');
}

function tick() {
  findOpener();
  const track = tabTrack();
  const useTab = !!track && state?.live?.source === 'tab' && state.live.active;
  followTab(useTab ? track : null);
  $('tab').hidden = !useTab;
  video.hidden = useTab || !movie();
  if (rs && !useTab) followMovie(); else if (!video.paused) { reset(); player.mode = 'idle'; video.pause(); }
  followSubs();
  drawControls();
  drawReadout();
  drawMessage(performance.now());
  const title = movie()?.title;
  document.title = title ? `${title} - RoomSync` : 'RoomSync movie';
}

if ('requestVideoFrameCallback' in video) video.requestVideoFrameCallback(onFrame);
video.preservesPitch = false; // muted anyway, and cheaper
video.muted = true;
(function paint(now) { drawSubs(now); requestAnimationFrame(paint); }(performance.now()));
setInterval(tick, 100);
tick();
awake(8000);
stayAwake();
window.roomsyncScreen = { player, positionAt, sharedAt, get delayed() { return delayed; } }; // for tests and for looking under the hood
