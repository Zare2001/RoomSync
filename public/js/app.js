import { ClockSync } from './clock.js';
import { AudioEngine } from './engine.js';
import { Calibrator } from './calib.js';
import { TabCapture } from './capture.js';
import { computeDelays, geometricDelays, levelGains, dist, SPEED } from './geom.js';
import { bestPlaces, side } from './places.js';
import { planFor, roles } from './spatial.js';
import { ScenePanel } from './scene.js';
import { RoomMap, bearing, paintHeat, paintRamp, el, ECHO_MS } from './map.js';

const $ = id => document.getElementById(id);
const setText = (n, s) => { if (n.textContent !== s) n.textContent = s; };
const setAttr = (n, k, v) => { if (n.getAttribute(k) !== String(v)) n.setAttribute(k, v); };
const mk = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const num = v => typeof v === 'number' && Number.isFinite(v);
const store = {
  get(area, k) { try { return window[area].getItem(k); } catch { return null; } },
  set(area, k, v) { try { window[area].setItem(k, v); } catch { /* private mode */ } },
};
const fmtTime = s => { if (!num(s)) return '–:––'; s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const fmtMs = v => num(v) ? `${v.toFixed(1)} ms` : '–';
const names = list => list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;

let toastTimer;
function toast(msg, ms = 6000) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* ---------- identity, clock, engine ---------- */
let myId = store.get('sessionStorage', 'roomsync.id');
if (!myId) {
  myId = crypto.randomUUID ? crypto.randomUUID()
    : [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  store.set('sessionStorage', 'roomsync.id', myId);
}
let myName = '', askRole = null; // what was chosen on the join screen; sent once

/* ---------- the iPhone app around this page ---------- */
const APP = window.roomsyncApp || null;
const tellApp = msg => { try { window.webkit?.messageHandlers?.roomsync?.postMessage(msg); } catch { /* a plain browser */ } };
const IPAD = /iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const PHONE = /iPhone|iPod|Android.*Mobile/.test(navigator.userAgent);
const SMALL = IPAD || PHONE || /Android/.test(navigator.userAgent); // its own sound changes while its microphone is open
if (APP) document.documentElement.dataset.app = 'true';
if (APP?.hosting) document.documentElement.dataset.hosting = 'true';
// Shared by all tabs of this browser, so that the host can tell a second tab from another laptop.
let browserId = store.get('localStorage', 'roomsync.browser');
if (!browserId) { browserId = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join(''); store.set('localStorage', 'roomsync.browser', browserId); }

// The engine keeps one clock object. A restarted server has a new time origin, so the
// ClockSync behind that object must be replaceable.
let innerClock = new ClockSync();
const clock = new Proxy({}, {
  get(_, k) { const v = innerClock[k]; return typeof v === 'function' ? v.bind(innerClock) : v; },
});
const engine = new AudioEngine(clock);
const calibrator = new Calibrator(engine, clock);

/* ---------- state, with local edits laid over the echoed state ---------- */
let state = null;
const edits = new Map(); // "d:<id>:<field>" | "r:<field>" -> {value, held, until}
const EDIT_KEEP_MS = 1000;
let editTimer;

function edit(key, value, held) {
  edits.set(key, { value, held, until: performance.now() + EDIT_KEEP_MS });
  clearTimeout(editTimer);
  editTimer = setTimeout(scheduleRender, EDIT_KEEP_MS + 20);
}
function view() {
  const now = performance.now();
  for (const [k, e] of edits) if (!e.held && now > e.until) edits.delete(k);
  const get = (key, v) => edits.has(key) ? edits.get(key).value : v;
  const devices = state.devices.map(d => {
    const o = { ...d };
    for (const f of ['name', 'x', 'y', 'volume', 'channel', 'trim', 'role', 'ext']) o[f] = get(`d:${d.id}:${f}`, f === 'role' ? roleOf(d) : d[f]);
    o.listener = o.role === 'listener';
    return o;
  });
  const room = { ...state.room };
  for (const f of ['w', 'h', 'mode', 'listen', 'scene', 'facing', 'effect', 'orbitS', 'surround', 'lipSync', 'matchLevels', 'screen', 'volume']) room[f] = get(`r:${f}`, room[f]);
  return { devices, room };
}

const outbox = new Map(); // throttled patches, merged per target
function sendPatch(key, msg, patch) {
  let o = outbox.get(key);
  if (!o) outbox.set(key, o = { patch: {}, last: -1e9, timer: 0 });
  Object.assign(o.patch, patch);
  if (o.timer) return;
  o.timer = setTimeout(() => {
    o.timer = 0; o.last = performance.now();
    send({ ...msg, patch: o.patch }); o.patch = {};
  }, Math.max(0, o.last + 66 - performance.now()));
}
function patchDevice(id, patch, held = false) {
  for (const f in patch) edit(`d:${id}:${f}`, patch[f], held);
  sendPatch('d:' + id, { t: 'device', id }, patch);
  scheduleRender();
}
function patchRoom(patch, held = false) {
  for (const f in patch) edit(`r:${f}`, patch[f], held);
  sendPatch('r', { t: 'room' }, patch);
  scheduleRender();
}

/* ---------- connection ---------- */
let ws = null, backoff = 500, burst = 0, pingTimer, joined = false, reconnectTimer, link = null;
function send(msg) { if (ws?.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(msg)); return true; } return false; }

function pingLoop() {
  clearTimeout(pingTimer);
  if (ws?.readyState !== WebSocket.OPEN) return;
  send({ t: 'ping', c: performance.now() });
  pingTimer = setTimeout(pingLoop, burst > 0 ? (burst--, 50) : 500);
}
function pingBurst() { burst = 20; pingLoop(); }

function connect() {
  clearTimeout(reconnectTimer);
  const sock = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  sock.binaryType = 'arraybuffer';
  let lastSeen = performance.now(), closed = false;
  const lost = () => {
    if (closed) return;
    closed = true; clearInterval(watchdog); clearTimeout(pingTimer);
    if (ws !== sock) return;
    ws = null;
    $('conn').hidden = false; setText($('conn'), 'Connection lost. Reconnecting…');
    reconnectTimer = setTimeout(connect, backoff * (0.8 + Math.random() * 0.4));
    backoff = Math.min(8000, backoff * 1.8);
  };
  const watchdog = setInterval(() => { if (performance.now() - lastSeen > 8000 && !document.hidden) { lost(); sock.close(); } }, 2000);
  link = { sock, seen: () => lastSeen, drop: () => { lost(); sock.close(); } };
  sock.onopen = () => { lastSeen = performance.now(); send({ t: 'hello', id: myId, name: myName, browser: browserId, ...(askRole ? { role: askRole } : {}) }); askRole = null; pingBurst(); };
  sock.onmessage = ev => {
    const c1 = performance.now(); // first, before any parsing
    lastSeen = c1;
    if (ws !== sock) return;
    if (typeof ev.data !== 'string') { if (iPlay()) engine.pushLive(ev.data); return; }
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.t === 'pong') { innerClock.addSample(m.c, m.s, c1); return; }
    handle(m, c1);
  };
  sock.onclose = lost; sock.onerror = () => sock.close();
}

function handle(m, at) {
  if (m.t === 'welcome') {
    // The host was updated while this page was open. Old code must not stay in the room.
    if (pageVersion && m.version && m.version !== pageVersion) { location.reload(); return; }
    pageVersion = m.version || pageVersion;
    backoff = 500; $('conn').hidden = true;
    if (m.id && m.id !== myId) { myId = m.id; store.set('sessionStorage', 'roomsync.id', myId); }
    if (num(m.now) && innerClock.ready && Math.abs(innerClock.toShared(at) - m.now) > 1500) { innerClock = new ClockSync(); pingBurst(); }
    showUrls(m.urls || []);
    lastReady = -1e9; lastTransport = '';
    if (liveEpoch) { liveEpoch = 0; engine.stopLive(); } // begin again with whatever this host plays now
    if (m.state) setState(m.state);
    sendStatus();
  } else if (m.t === 'state') setState(m.state);
  else if (m.t === 'liveLine') { if (state?.live) { state.live.line = m.line; applyLive(); } }
  else if (m.t === 'speakerTest') panel?.runTest(m);
  else if (m.t === 'calibRun') runCalibration(m);
  else if (m.t === 'calibDone') finishCalibration(m);
  else if (m.t === 'replaced') standDown();
  else if (m.t === 'removed') standDown(true);
  else if (m.t === 'error' && m.message) toast(m.message);
}

/** Another tab on this laptop took over: be silent and stay away. */
let pageVersion = null;
function standDown(removed = false) {
  const sock = ws;
  ws = null; joined = false; // no reconnect
  clearTimeout(pingTimer); stopCapture();
  engine.mute(true); engine.stopLive(); engine.setTransport({ state: 'stopped', trackId: null, startAt: 0, position: 0, waitingFor: [] });
  sock?.close(); wake?.release?.().catch(() => {});
  if (removed) {
    setText($('repH'), 'This device was removed from the room');
    setText($('repText'), 'It is silent now. Its place on the map and its calibration are kept, so you can join again at any time.');
    setText($('repBtn'), 'Join again');
  }
  $('replaced').hidden = false; $('repBtn').onclick = () => location.reload(); $('repBtn').focus();
}

function setState(s) {
  state = s;
  if (calibRun && s.calib && !s.calib.running) endRun(); // cancelled elsewhere
  applyAudio(); scheduleRender();
  for (const f of stateListeners) { try { f(s); } catch (e) { stateListeners.delete(f); console.warn(e); } } // a closed window
}

/* ---------- audio ---------- */
let loadedId = null, loadingId = null, failedKey = '', lastTransport = '', lastReady = -1e9, endedKey = '', audioChain = Promise.resolve();

function applyAudio() {
  const me = state.devices.find(d => d.id === myId), tr = state.transport;
  applyMute();
  engine.setAwake(!!me && roleOf(me) === 'speaker' && (me.ext || /Android/.test(navigator.userAgent)));
  if (me && roleOf(me) !== 'speaker') { // silent: no stream, no songs
    if (liveEpoch) { liveEpoch = 0; engine.stopLive(); }
    engine.setTransport({ state: 'stopped', trackId: null, startAt: 0, position: 0, waitingFor: [] }); lastTransport = '';
    return;
  }
  if (me) {
    // Only the server's state counts here, so that all laptops use the same delays.
    const on = onlineOf(state.devices), room = soundRoom(state.room), l = state.live;
    const d = computeDelays(on, room)[myId];
    if (num(d)) engine.setDelay(d);
    engine.setVolume(me.volume * (state.room.volume ?? 1)); engine.setChannel(me.channel);
    // What this laptop plays of the whole: left, right, behind, or its share of the turning image.
    const layout = l?.active ? l.layout || 'stereo' : 'stereo', key = JSON.stringify([on.map(x => [x.id, x.x, x.y]), { ...room, volume: 1 }, layout]);
    if (key !== planKey) { planKey = key; planNow = planFor(myId, on, room, layout); engine.setPlan(planNow); }
    engine.setLevel(levelGains(on, room, !!planNow)[myId] ?? 1);
  }
  applyLive();
  const attempt = `${tr.trackId}|${tr.state === 'loading' ? 'loading' : tr.startAt}`;
  if (tr.trackId && tr.trackId !== loadedId && tr.trackId !== loadingId && attempt !== failedKey) loadTrack(tr.trackId, attempt);
  if (tr.trackId && tr.trackId === loadedId && tr.waitingFor?.includes(myId) && performance.now() - lastReady > 400) sendReady();
  pushTransport();
}
/* live: Spotify's sound, streamed by the host */
let liveEpoch = 0, capture = null, planKey = '', planNow = null;
// A movie is always lined up for the seat.
const soundRoom = r => r.scene === 'movie' ? { ...r, mode: 'spot' } : r;
const liveOn = () => !!state?.live?.active;
const musicLive = () => liveOn() && state.live.source !== 'movie'; // Spotify or a shared tab
function applyLive() {
  const l = state.live;
  if (!l?.active) {
    if (liveEpoch) { liveEpoch = 0; engine.stopLive(); }
    // Sharing stopped from another laptop, or taken over by another source.
    if (capture?.running) stopCapture();
    return;
  }
  if (capture?.running && l.source === 'app') stopCapture();
  if (l.epoch && l.sampleRate && l.epoch !== liveEpoch && l.line) { liveEpoch = l.epoch; engine.startLive({ epoch: l.epoch, sampleRate: l.sampleRate, channels: l.channels || 2, layout: l.layout || 'stereo' }); }
  if (liveEpoch) engine.setLiveLine(l.line?.epoch === liveEpoch && !hushed() ? l.line : null);
}
/** Silence for a measurement. */
const hushed = () => !!state.calib?.running;
function stopCapture() { const c = capture; capture = null; c?.cap.stop(); }
async function shareTab({ picture = false } = {}) {
  const c = { cap: new TabCapture(), running: false };
  c.cap.onended = () => { if (capture === c) { capture = null; send({ t: 'live', action: 'stop' }); } };
  try {
    stopCapture();
    await c.cap.start(buf => { if (c.running && ws?.readyState === WebSocket.OPEN && ws.bufferedAmount < 400000) ws.send(buf); }, { picture });
  } catch (e) {
    c.cap.stop();
    if (e.name !== 'NotAllowedError') { console.error(e); toast(e.message || 'The tab could not be shared.', 9000); }
    return;
  }
  capture = c;
  if (!send({ t: 'live', action: 'start', source: 'tab', picture })) { stopCapture(); toast('Not connected. Try again in a moment.'); return; }
  setTimeout(() => { c.running = capture === c; }, 400); // after the server's answer, so the old state does not stop it
}
function livePos() {
  const n = state.live.now;
  if (!n) return null;
  const p = n.position + (n.playing && clock.ready ? (clock.toShared(performance.now()) - n.at - state.live.bufferMs) / 1000 : 0);
  return Math.max(0, Math.min(p, n.duration || p));
}
let tabShown = false;
const LIVE_NAME = { tab: 'Spotify tab', phone: 'Sound of an iPhone' };
function renderLive() {
  const l = state.live || {}, on = !!l.active && l.source !== 'movie', n = l.now, me = state.devices.find(d => d.id === l.sourceDevice);
  $('spOff').hidden = on; $('spOn').hidden = !on; $('spTab').hidden = on;
  const byPhone = state.host?.platform === 'phone', small = PHONE || IPAD;
  // The iPhone app can play its own music; there the Mac's Spotify comes second.
  if (small && !byPhone) { setText($('spStart'), 'Play the Mac’s Spotify'); $('spStart').className = APP?.capture ? 'btn' : 'btn-spot'; if (APP?.capture && $('spPhone').nextElementSibling !== $('spPhoneHint')) $('spPhone').after($('spPhoneHint')); if (APP?.capture) $('spPhoneHint').after($('spStart')); }
  $('spStart').hidden = byPhone; $('spAdd').hidden = !(byPhone && small);
  $('spPhone').hidden = $('spPhoneHint').hidden = !APP?.capture; $('spPhone').disabled = !!state.calib?.running;
  $('spAdd').className = APP?.capture ? 'btn' : 'btn-spot';
  if (byPhone && !small && !tabShown) { tabShown = true; $('spTab').open = true; }
  $('spStart').disabled = !l.appSupported || !!state.calib?.running;
  $('spTabBtn').disabled = !TabCapture.supported || !!state.calib?.running;
  setText($('spHint'), byPhone ? (small ? APP?.capture ? '' : 'For Spotify: join on a laptop in Chrome and share the Spotify tab there.' : 'An iPhone hosts this room. For Spotify, share a Chrome tab from this laptop, below.')
    : l.appSupported ? small ? 'For music that plays in the Spotify app on the host MacBook itself.' : 'Takes the sound from the Spotify app on the host MacBook and plays it on every device.' : `The host needs macOS 14.4 or newer and the Spotify app. ${PHONE || IPAD ? 'Or share a Chrome tab from a laptop.' : 'You can use a Chrome tab instead.'}`);
  setText($('spTitle'), n?.title || LIVE_NAME[l.source] || 'Spotify');
  setText($('spArtist'), n?.artist || (me ? `Shared by ${me.name}` : ''));
  const text = { starting: l.source === 'phone' ? 'Press play in the music app on the iPhone.' : 'Starting. The first time takes up to a minute, and macOS asks for permission on the host MacBook.', waiting: 'Press play in Spotify.', silent: 'No sound is coming through.', error: 'Not working.', playing: n && !n.playing ? 'Paused in Spotify.' : `Playing on ${onlineOf(state.devices).length} laptops.` };
  setText($('spStatus'), on ? text[l.status] || '' : '');
  $('spMsg').hidden = !l.message; setText($('spMsg'), l.message || '');
  const b = $('spBuf');
  if (document.activeElement !== b && num(l.bufferMs)) {
    if (![...b.options].some(o => +o.value === l.bufferMs)) { b.querySelector('[data-x]')?.remove(); const o = mk('option', '', `${l.bufferMs / 1000} s`); o.value = l.bufferMs; o.dataset.x = 1; b.append(o); }
    b.value = l.bufferMs;
  }
}
function sendReady() { if (send({ t: 'ready', trackId: loadedId })) lastReady = performance.now(); }
function pushTransport() {
  if (!state) return;
  let tr = state.transport;
  if (tr.trackId !== loadedId && tr.state === 'playing') tr = { ...tr, state: 'loading' };
  const key = JSON.stringify([tr.state, tr.trackId, tr.startAt, tr.position, loadedId]);
  if (key === lastTransport) return;
  lastTransport = key; engine.setTransport(tr);
}
function loadTrack(id, attempt) {
  loadingId = id;
  // One decode at a time; skip tracks that were replaced while they waited.
  audioChain = audioChain.then(async () => {
    if (loadingId !== id) return;
    try {
      await engine.load(id, '/music/' + encodeURIComponent(id));
      loadedId = id; failedKey = '';
      if (loadingId === id) sendReady();
    } catch (e) {
      console.error(e); loadedId = null;
      if (loadingId === id) { failedKey = attempt; toast(`This laptop could not load “${titleOf(id)}”. The file may be damaged or in a format this browser cannot play.`); }
    }
    if (loadingId === id) loadingId = null;
    lastTransport = ''; if (state) applyAudio(); scheduleRender();
  });
}
// 'speaker' plays, 'listener' lies silently on the listening spot, 'remote' only controls.
const roleOf = d => d.role || (d.listener ? 'listener' : 'speaker');
const onlineOf = ds => ds.filter(d => d.online && roleOf(d) === 'speaker');
const earOf = ds => ds.find(d => d.online && roleOf(d) === 'listener');
const myRole = () => { const me = state?.devices.find(d => d.id === myId); return me ? roleOf(me) : null; };
const iListen = () => myRole() === 'listener';
const iPlay = () => (myRole() || 'speaker') === 'speaker';
const applyMute = () => engine.mute(muted || !iPlay());
const titleOf = id => state?.tracks.find(t => t.id === id)?.title || id || '';

function songPos() {
  const tr = state.transport;
  let p = tr.position || 0;
  if (tr.state === 'playing' && clock.ready) p += Math.max(0, (clock.toShared(performance.now()) - tr.startAt) / 1000);
  return p;
}
function duration() {
  const id = state?.transport.trackId;
  if (loadedId && loadedId === id && num(engine.duration) && engine.duration > 0) return engine.duration;
  if (!id || iPlay()) return null;
  return state.devices.find(d => d.online && d.status?.trackId === id && d.status.duration > 0)?.status.duration || null; // a remote control asks those that play
}

function sendStatus() {
  if (!state) return;
  const f = v => num(v) ? v : null;
  send({ t: 'status', rtt: f(clock.rtt), errMs: f(engine.errMs), playing: liveOn() ? state.live.status === 'playing' && !!state.live.line : state.transport.state === 'playing' && loadedId === state.transport.trackId, underruns: engine.liveStats?.underruns ?? 0, liveBufferedMs: f(engine.liveStats?.bufferedMs), outMs: f(engine.outputMs), audio: engine.running && !engine.stuck || myRole() === 'remote' ? 'ok' : 'blocked', sounding: !!engine.sounding, timing: engine.timingSource, micOk, thin: SMALL, duration: loadedId ? engine.duration || null : null, clockErr: f(clock.errorBound), trackId: loadedId });
}
setInterval(() => { if (joined) sendStatus(); }, 1000);

function tick() {
  if (!joined || !state) return;
  $('unblock').hidden = engine.running && !engine.stuck || myRole() === 'remote';
  if (calibRun) renderCalibProgress();
  if (iListen()) { scheduleRender(); return; }
  const mv = moviePlayer();
  if (mv) {
    const sk = $('seek');
    sk.disabled = !mv.duration || mv.disabled;
    if (mv.duration) setAttr(sk, 'max', mv.duration.toFixed(1));
    if (!seeking) { sk.value = mv.position; setText($('tPos'), fmtTime(mv.position)); }
    setText($('tDur'), fmtTime(mv.duration));
    return;
  }
  if (musicLive()) {
    const n = state.live.now, p = livePos(), sk = $('seek');
    sk.disabled = !n?.duration;
    if (n?.duration) setAttr(sk, 'max', n.duration.toFixed(1));
    if (!seeking) { sk.value = p || 0; setText($('tPos'), fmtTime(p)); }
    setText($('tDur'), fmtTime(n?.duration));
    return;
  }
  const tr = state.transport, dur = duration();
  let p = songPos();
  if (dur && iPlay() && tr.state === 'playing' && p > dur + 0.3) {
    const k = tr.trackId + '|' + tr.startAt;
    if (k !== endedKey && send({ t: 'ended', trackId: tr.trackId })) endedKey = k;
  }
  if (dur) p = Math.min(p, dur);
  const seek = $('seek');
  seek.disabled = !dur || tr.state === 'stopped';
  if (dur) setAttr(seek, 'max', dur.toFixed(1));
  if (!seeking) { seek.value = p; setText($('tPos'), fmtTime(p)); }
  setText($('tDur'), fmtTime(dur));
}
setInterval(tick, 200);

/* ---------- wake lock ---------- */
let wake = null;
let awakeFailed = false;
async function keepAwake() {
  if (document.hidden || (wake && !wake.released) || myRole() === 'remote') return; // a remote control may go to sleep
  try { wake = await navigator.wakeLock.request('screen'); awakeFailed = false; } catch { awakeFailed = true; /* unsupported or low battery */ }
}
/** Back from the background: a sleeping phone loses its connection, and its clock may have stood still. */
let hiddenAt = 0;
function away() { hiddenAt ||= Date.now(); }
function back() {
  const gone = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = 0;
  if (!joined) return;
  keepAwake(); scheduleRender();
  if ((PHONE || IPAD) && gone > 3000) innerClock = new ClockSync();
  if (!ws) { backoff = 500; connect(); return; }
  pingBurst();
  const l = link, before = l?.seen();
  if (gone > 3000) setTimeout(() => { if (l && ws === l.sock && l.seen() === before) l.drop(); }, 2500);
}
document.addEventListener('visibilitychange', () => { if (document.hidden) away(); else back(); });
addEventListener('roomsync:app', e => {
  const t = e.detail?.t;
  if (t === 'background') away();
  else if (t === 'foreground') { if (hiddenAt) back(); }
  else if (t === 'resumed' && joined && myRole() !== 'remote') engine.start().catch(() => {});
});

/* ---------- render ---------- */
let panel = null, screenWin = null;
const stateListeners = new Set();
const sharedNow = () => clock.ready ? clock.toShared(performance.now()) : null;
// What the movie window uses. It is opened by this page and lives on the same clock.
window.roomsync = {
  clock, now: sharedNow, state: () => state, send,
  onState(cb) { stateListeners.add(cb); return () => stateListeners.delete(cb); },
  videoTrack: () => capture?.cap.videoTrack || null,
};
function openScreen(kind) {
  if (screenWin && !screenWin.closed) { screenWin.focus(); if (kind === screenWin.roomsyncKind) return; }
  screenWin = window.open(`screen.html?show=${kind}`, 'roomsync-screen', 'popup,width=1280,height=720');
  if (!screenWin) { toast('The browser blocked the movie window. Allow pop-ups for this page, then press the button again.', 9000); return; }
  screenWin.roomsyncKind = kind;
  send({ t: 'movie', action: 'screen', open: true });
  const watch = setInterval(() => { if (!screenWin || screenWin.closed) { clearInterval(watch); screenWin = null; send({ t: 'movie', action: 'screen', open: false }); } }, 1000);
}
let renderQueued = false, map = null;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  const run = () => { renderQueued = false; render(); };
  // rAF does not run in hidden tabs
  if (document.hidden) setTimeout(run, 200); else requestAnimationFrame(run);
}
function render() {
  if (!state || !joined) return;
  const v = view();
  const ear = earOf(v.devices), playing = v.devices.filter(d => d.role === 'speaker');
  renderRole(v);
  const goals = renderBest(v, ear);
  map.update({ devices: playing, room: soundRoom(v.room), myId, chirpId: chirper()?.id, earName: ear ? `${ear.name} listens here` : '', goals });
  panel.update({ state, ...v, devices: playing, myId });
  renderEar(v, ear);
  const m = state.movie, sounding = musicLive() ? !!state.live.line && state.live.now?.playing !== false : !!(m?.playing || state.transport.state === 'playing');
  const loud = sounding && !hushed();
  setAttr(document.documentElement, 'data-playing', loud);
  if (loud !== toldLoud) { toldLoud = loud; tellApp({ t: 'playing', on: loud }); }
  dispatchEvent(new CustomEvent('roomsync:state', { detail: { ...state, myId } }));
  // An old host keeps running after an update until someone restarts it; it would silently ignore new controls.
  const old = state.outdated || (state.room.scene === undefined || state.room.matchLevels === undefined ? 'manual' : null);
  $('outdated').hidden = !old; $('outBtn').hidden = old !== 'button';
  setText($('outText'), old === 'button' ? 'RoomSync was updated. Restart it to use the new version.' : 'The host MacBook still runs the old RoomSync. Close its Terminal window and double-click start.command.');
  $('matchLevels').checked = v.room.matchLevels !== false;
  for (const n of document.querySelectorAll('.master')) {
    const input = n.querySelector('input'), all = Math.round((v.room.volume ?? 1) * 100);
    n.hidden = !num(state.room.volume); // a host of before this slider
    if (!input.dataset.held && +input.value !== all) input.value = all;
    setText(n.querySelector('output'), (input.dataset.held ? input.value : all) + '%');
  }
  for (const r of document.querySelectorAll('input[name=mode]')) r.checked = r.value === v.room.mode;
  setInput($('roomW'), v.room.w); setInput($('roomH'), v.room.h);
  renderPair(v); renderDevices(v); renderTracks(); renderLive(); renderPlayer(); renderCalib(v); renderEchoes(v);
}
/* where the devices sound best, seen from the listening spot */
let bestOn = false, best = null;
function renderBest({ devices, room }, ear) {
  setAttr($('bestBtn'), 'aria-expanded', bestOn); $('best').hidden = !bestOn; setAttr($('best').parentElement, 'data-best', bestOn);
  if (!bestOn) return [];
  const all = onlineOf(devices), key = JSON.stringify([room.w, room.h, room.listen, room.facing, room.scene, all.map(d => d.id).sort()]);
  // Who goes where stays as it is while you drag the devices there.
  if (best?.key !== key) best = { key, ...bestPlaces(all.map(d => ({ id: d.id, x: +d.x || 0, y: +d.y || 0 })), room) };
  const enough = all.length > 1, running = !!(calibRun || state.calib?.running), busy = running || !enough, m = v => `${v.toFixed(1)} m`;
  setText($('bestSay'), !enough ? 'You need at least two devices that play.' : `Drag the ${ear ? 'phone' : 'chair'} to where you sit and turn its arrow to where you look. Then put each device in its ring.`);
  const places = enough ? best.places : [], list = JSON.stringify([places.map(p => [p.id, all.find(d => d.id === p.id)]), room.w, room.h]);
  if ($('bestList').dataset.key !== list) {
    $('bestList').dataset.key = list;
    $('bestList').replaceChildren(...places.map(p => {
      const d = all.find(x => x.id === p.id), off = Math.hypot(d.x - p.x, d.y - p.y), li = mk('li', off < .25 ? 'there' : ''), left = p.x <= room.w / 2, top = p.y <= room.h / 2;
      li.title = `${m(left ? p.x : room.w - p.x)} from the ${left ? 'left' : 'right'} wall, ${m(top ? p.y : room.h - p.y)} from the ${top ? 'top' : 'bottom'} wall`;
      li.append(mk('b', '', d.name), mk('small', '', `${side(p.angle)[0].toUpperCase()}${side(p.angle).slice(1)}, ${m(p.d)}`));
      return li;
    }));
  }
  $('bestGo').hidden = !enough; $('bestGo').disabled = busy;
  setText($('bestGo'), ear ? 'They are in place: tune now' : 'They are in place');
  setText($('bestHint'), !enough ? '' : `${best.squeezed ? 'The spot is close to a wall, so not every place is ideal. ' : ''}${ear ? `${ear.name} then measures them all. Keep the room quiet.` : 'To tune from there too, put a phone without a speaker on it and set that to “Listening spot”.'}`);
  return places.map(p => ({ id: p.id, x: p.x, y: p.y }));
}
function placesDone() {
  if (!best || !state) return;
  for (const p of best.places) patchDevice(p.id, { x: +p.x.toFixed(3), y: +p.y.toFixed(3) });
  patchRoom({ mode: 'spot' });
  const ear = earOf(state.devices);
  if (!ear) { toast('The map is right now. Put a phone on the listening spot, or press “Tune the room”.', 9000); return; }
  bestOn = false; best = null; scheduleRender();
  setTimeout(() => send({ t: 'calib', action: 'start' }), 400); // after the new places have arrived
}

/* what this device does */
let toldLoud = null, shownRole = null;
function renderRole({ devices }) {
  const role = devices.find(d => d.id === myId)?.role;
  $('myExt').checked = !!devices.find(d => d.id === myId)?.ext;
  if (!role || role === shownRole) return;
  shownRole = role; store.set('localStorage', 'roomsync.role', role);
  document.documentElement.dataset.role = role;
  for (const r of document.querySelectorAll('input[name=myRole]')) r.checked = r.value === role;
  if (role !== 'listener' && calibrator.stream && (PHONE || IPAD)) calibrator.release();
  askMic();
  if (role === 'remote') { wake?.release?.().catch(() => {}); wake = null; } else keepAwake();
  tellApp({ t: 'joined', role });
  $('myExtRow').hidden = role !== 'speaker';
  dispatchEvent(new CustomEvent('roomsync:role', { detail: role }));
}
function chooseRole(role) {
  if (role !== 'remote') engine.start().catch(noSound); // now, while the tap counts
  patchDevice(myId, { role });
}
function noSound(e) {
  console.error(e);
  toast(window.AudioContext || window.webkitAudioContext ? 'Sound could not start on this device.'
    : 'This device cannot play sound from web pages. If it is in Lockdown Mode, use it as a remote control.', 9000);
}
const setInput = (n, val) => { if (document.activeElement !== n && n.value !== String(val)) n.value = val; };

function renderStats(s) {
  const put = (id, x) => { setText($(id), s.count > 1 ? fmtMs(x) : '–'); $(id).classList.toggle('bad', s.count > 1 && x > ECHO_MS); };
  put('rSpot', s.spot); put('rWorst', s.worst); put('rFloor', s.floor);
  const share = Math.min(99, Math.round((s.fusedShare ?? 1) * 100));
  const mode = state?.room.scene === 'movie' ? 'spot' : state?.room.mode;
  const good = s.count < 2 ? 'idle' : s.worst <= ECHO_MS ? 'good' : (mode === 'spot' ? s.spot <= ECHO_MS : share >= 50) ? 'fair' : 'bad';
  $('rSpot').parentElement.hidden = mode !== 'spot';
  setAttr($('verdict'), 'data-quality', good);
  const movie = state?.room.scene === 'movie';
  setText($('verdict'), good === 'idle' ? 'Add a second device to line up the sound'
    : movie ? 'Lined up for your seat' : good === 'good' ? 'Sounds like one speaker everywhere in the room'
    : mode !== 'spot' ? `${share}% of the room sounds like one speaker`
    : good === 'fair' ? `In sync at your seat. ${share}% of the room sounds like one speaker` : 'The listening spot can sound like an echo');
}
function renderPair({ devices }) {
  const on = onlineOf(devices); let best = null;
  on.forEach((a, i) => on.slice(i + 1).forEach(b => { const m = dist(a, b); if (!best || m > best.m) best = { a, b, m }; }));
  const [a, b, m] = best ? [best.a.name, best.b.name, best.m] : ['laptop A', 'laptop B', 3], ms = m / SPEED * 1000;
  setText($('whyPair'), `Take ${a} and ${b}, ${m.toFixed(1)} m apart. If both play at once, beside ${a} the sound from ${b} arrives ${ms.toFixed(1)} ms later. Beside ${b} it is the other way round. So walking from one to the other changes the difference by ${(ms * 2).toFixed(1)} ms, twice the trip between them.`);
}

function showUrls(urls) {
  if (!urls.length) urls = [location.origin];
  $('urls').replaceChildren(...urls.map(u => {
    const li = mk('li'), code = mk('code', '', u), b = mk('button', 'btn', 'Copy');
    b.type = 'button'; b.setAttribute('aria-label', 'Copy ' + u);
    b.onclick = async () => {
      try { await navigator.clipboard.writeText(u); b.textContent = 'Copied'; }
      catch { getSelection().selectAllChildren(code); b.textContent = 'Press ⌘C'; }
      setTimeout(() => { b.textContent = 'Copy'; }, 2000);
    };
    li.append(code, b); return li;
  }));
}

/* laptops */
const cards = new Map();
function makeCard(id) {
  const li = mk('li', 'dev'), c = { li };
  c.dot = mk('span', 'dot'); c.dot.setAttribute('role', 'img');
  c.name = mk('input', 'dev-name'); c.name.maxLength = 40; c.name.spellcheck = false; c.name.setAttribute('aria-label', 'Laptop name');
  c.sub = mk('p', 'dev-sub');
  c.name.onchange = () => {
    const n = c.name.value.trim(); if (!n) { scheduleRender(); return; }
    patchDevice(id, { name: n });
    if (id === myId) { myName = n; store.set('localStorage', 'roomsync.name', n); }
  };
  c.name.onkeydown = e => { if (e.key === 'Enter') c.name.blur(); };

  const row = (label, input, ...kids) => {
    const r = mk('div', 'row'), l = mk('label', '', label);
    l.htmlFor = input.id = `${label.replace(' ', '')}-${id}`; r.append(l, ...kids); return r;
  };
  c.vol = mk('input'); Object.assign(c.vol, { type: 'range', min: 0, max: 100, step: 1 }); c.volOut = mk('output');
  c.vol.oninput = () => { setText(c.volOut, c.vol.value + '%'); patchDevice(id, { volume: c.vol.value / 100 }, true); };
  c.vol.onchange = () => patchDevice(id, { volume: c.vol.value / 100 });

  c.chan = mk('select');
  for (const [v, t] of [['stereo', 'Full mix'], ['left', 'Left'], ['right', 'Right'], ['mono', 'Mono']]) { const o = mk('option', '', t); o.value = v; c.chan.append(o); }
  c.chan.onchange = () => patchDevice(id, { channel: c.chan.value });

  const box = mk('div', 'trim'); c.trim = mk('input');
  Object.assign(c.trim, { type: 'number', step: 0.1, min: -3500, max: 3500, inputMode: 'decimal' });
  const setTrim = v => { v = Math.round(Math.min(3500, Math.max(-3500, v)) * 10) / 10; c.trim.value = v.toFixed(1); patchDevice(id, { trim: v }); };
  c.trim.onchange = () => { const v = c.trim.valueAsNumber; if (num(v)) setTrim(v); else scheduleRender(); };
  // By ear, a Bluetooth speaker takes bigger steps.
  const nudge = (t, d, label) => { const b = mk('button', 'btn', t); b.type = 'button'; b.setAttribute('aria-label', label); b.onclick = () => setTrim((c.trim.valueAsNumber || 0) + d * (state.devices.find(x => x.id === id)?.ext ? 50 : 1)); return b; };
  box.append(nudge('−', -0.1, 'Play a little earlier'), c.trim, nudge('+', 0.1, 'Play a little later'), mk('span', '', 'ms'));

  c.ext = mk('input'); Object.assign(c.ext, { type: 'checkbox' }); c.ext.setAttribute('role', 'switch');
  c.ext.onchange = () => patchDevice(id, { ext: c.ext.checked });
  c.extRow = mk('label', 'switch'); { const t = mk('span', '', 'Bluetooth speaker or TV'); t.append(mk('small', '', 'The sound comes out of that, not out of the device')); c.extRow.append(t, c.ext); }

  const stats = mk('div', 'stats');
  const stat = (label, title) => { const s = mk('span', '', label + ' '), b = mk('b'); s.title = title; s.append(b); stats.append(s); return b; };
  c.delay = stat('Delay', 'Total delay on this laptop: room distance plus fine tune');
  c.err = stat('Sync error', 'How far this laptop is from the shared time now');
  c.ping = stat('Ping', 'Network round trip to the host laptop');
  c.problem = mk('p', 'problem');
  c.ear = mk('button', 'btn', ''); c.ear.type = 'button';
  c.ear.onclick = () => patchDevice(id, { role: view().devices.find(d => d.id === id)?.role === 'speaker' ? 'listener' : 'speaker' });
  c.level = mk('p', 'fine');
  c.earNote = mk('p', 'fine');
  c.remove = mk('button', 'btn btn-danger', 'Remove'); c.remove.type = 'button';
  c.remove.onclick = () => send({ t: 'remove', id });
  c.vol.className = 'vol'; c.volOut.className = 'vol-out'; c.vol.setAttribute('aria-label', 'Volume');
  c.more = mk('button', 'dev-more'); c.more.type = 'button'; c.more.setAttribute('aria-expanded', 'false');
  const svg = el('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }); el('path', { d: 'M6 9l6 6 6-6' }, svg); c.more.append(svg);
  const ident = mk('div', 'dev-id'), main = mk('div', 'dev-main'), acts = mk('div', 'dev-actions');
  ident.append(c.name, c.sub); main.append(c.dot, ident, c.vol, c.volOut, c.more);
  acts.append(c.ear, c.remove);
  c.extra = mk('div', 'dev-extra'); c.extra.id = 'more-' + id; c.extra.hidden = true; c.more.setAttribute('aria-controls', c.extra.id);
  c.extra.append(c.earNote, c.level, c.extRow, c.plays = row('Plays', c.chan, c.chan), c.fine = row('Fine tune', c.trim, box), c.stats = stats, acts);
  c.more.onclick = () => { const open = c.extra.hidden; c.extra.hidden = !open; li.classList.toggle('open', open); setAttr(c.more, 'aria-expanded', open); };
  li.append(main, c.problem, c.extra);
  return c;
}
function renderDevices({ devices, room }) {
  const list = $('devices'), on = onlineOf(devices), delays = on.length ? computeDelays(on, soundRoom(room)) : {}, places = room.scene === 'movie' ? roles(on, room) : {};
  const order = [...devices].sort((a, b) => (b.id === myId) - (a.id === myId) || b.online - a.online);
  const busy = list.contains(document.activeElement) && document.activeElement.matches('input,select');
  order.forEach((d, i) => {
    let c = cards.get(d.id);
    if (!c) cards.set(d.id, c = makeCard(d.id));
    // Never move a card while someone types or drags in the list.
    if (list.children[i] !== c.li && (!c.li.isConnected || !busy)) list.insertBefore(c.li, list.children[i] || null);
    const live = document.activeElement, silent = d.role !== 'speaker';
    setInput(c.name, d.name ?? '');
    const loading = d.online && state.transport.waitingFor?.includes(d.id);
    c.li.classList.toggle('me', d.id === myId); c.li.classList.toggle('off', !d.online); c.li.classList.toggle('listens', silent);
    setAttr(c.more, 'aria-label', `More for ${d.name || 'this device'}`);
    const vol = Math.round((d.volume ?? 1) * 100);
    if (!edits.get(`d:${d.id}:volume`)?.held && +c.vol.value !== vol) c.vol.value = vol;
    setText(c.volOut, vol + '%');
    setText(c.level, num(d.level) && d.level < -0.1 && !silent ? (room.matchLevels !== false ? `Turned down ${(-d.level).toFixed(1)} dB to match the others` : `${(-d.level).toFixed(1)} dB louder than the quietest`) : '');
    c.level.hidden = !c.level.textContent;
    setText(c.ear, silent ? 'Play music on it' : 'Use as listening spot');
    setText(c.earNote, d.listener ? 'On the listening spot. It plays no music.' : 'A remote control. It plays no music.');
    c.earNote.hidden = !silent; c.ext.checked = !!d.ext; c.extRow.hidden = c.vol.hidden = c.volOut.hidden = c.fine.hidden = c.stats.hidden = silent; c.vol.disabled = !d.online;
    c.plays.hidden = silent || room.scene === 'movie' || room.effect === '8d'; // then the place in the room decides
    if (live !== c.chan) c.chan.value = d.channel || 'stereo';
    setInput(c.trim, (+d.trim || 0).toFixed(1));
    const st = d.online && d.status || {};
    setText(c.remove, d.id === myId ? 'Leave the room' : 'Remove');
    const shouldSound = !silent && liveOn() && state.live.status === 'playing' && state.live.line && state.live.now?.playing !== false && !hushed();
    if (st.sounding || !shouldSound || !c.silentAt) c.silentAt = performance.now();
    setText(c.problem, st.audio === 'blocked' ? 'Sound is blocked. Click the page on that laptop.'
      : performance.now() - c.silentAt > 5000 && 'sounding' in st ? 'Receives no sound. Reload the page on that laptop.' : '');
    c.problem.hidden = !c.problem.textContent;
    const mood = !d.online ? 'off' : c.problem.textContent ? 'bad' : loading ? 'wait' : 'ok';
    setAttr(c.dot, 'data-state', mood); setAttr(c.dot, 'aria-label', { off: 'Offline', bad: 'Needs attention', wait: 'Loading', ok: 'Connected' }[mood]);
    const what = !d.online ? 'Offline' : loading ? 'Loading' : d.listener ? 'Listening spot, silent' : silent ? 'Remote control'
      : room.scene === 'movie' ? places[d.id]?.label || '' : d.ext && !d.tuned ? 'Speaker not measured yet' : st.sounding ? 'Playing' : 'Ready';
    setText(c.sub, [d.id === myId ? 'This device' : '', what].filter(Boolean).join(' · '));
    setText(c.delay, fmtMs(delays[d.id]));
    const playing = st.playing && num(st.errMs);
    setText(c.err, playing ? fmtMs(Math.abs(st.errMs)) : '–'); c.err.classList.toggle('bad', !!playing && Math.abs(st.errMs) > 5);
    setText(c.ping, num(st.rtt) ? `${Math.round(st.rtt)} ms` : '–');
  });
  for (const [id, c] of cards) if (!devices.some(d => d.id === id)) { c.li.remove(); cards.delete(id); }
  $('alone').hidden = devices.filter(d => d.online).length > 1;
}

/* music */
let trackKey = '';
function renderTracks() {
  const cur = state.transport.state === 'stopped' ? null : state.transport.trackId, key = JSON.stringify(state.tracks);
  if (key !== trackKey) {
    trackKey = key;
    const focused = document.activeElement?.dataset?.track;
    $('tracks').replaceChildren(...state.tracks.map(t => {
      const li = mk('li'), b = mk('button', '', t.title || t.id); b.type = 'button'; b.dataset.track = t.id;
      if (num(t.size)) b.append(mk('small', '', `${(t.size / 1e6).toFixed(1)} MB`));
      b.onclick = () => send({ t: 'play', trackId: t.id, position: 0 });
      li.append(b); return li;
    }));
    if (focused) [...$('tracks').querySelectorAll('button')].find(b => b.dataset.track === focused)?.focus();
    $('noTracks').hidden = state.tracks.length > 0;
  }
  for (const b of $('tracks').querySelectorAll('button')) setAttr(b, 'aria-current', b.dataset.track === cur);
}

const AUDIO = /\.(mp3|m4a|aac|wav|flac|ogg|opus|aiff|aif)$/i;
let uploadChain = Promise.resolve();
function addFiles(files) {
  const all = [...files], ok = all.filter(f => AUDIO.test(f.name));
  if (ok.length < all.length) toast('Only audio files can be added: MP3, M4A, AAC, WAV, FLAC, OGG, Opus or AIFF.');
  for (const f of ok) {
    const li = mk('li', '', f.name), bar = mk('progress'); bar.max = 1; bar.value = 0; bar.setAttribute('aria-label', 'Upload progress');
    li.append(bar); $('uploads').append(li);
    uploadChain = uploadChain.then(() => new Promise(done => {
      const x = new XMLHttpRequest();
      x.open('PUT', '/api/upload?name=' + encodeURIComponent(f.name));
      x.upload.onprogress = e => { if (e.lengthComputable) bar.value = e.loaded / e.total; };
      const fail = () => { li.textContent = `${f.name} was not added. Check the connection and add it again.`; li.className = 'error'; setTimeout(() => li.remove(), 10000); };
      x.onload = () => { if (x.status >= 200 && x.status < 300) li.remove(); else fail(); };
      x.onerror = x.onabort = fail; x.onloadend = done;
      x.send(f);
    }));
  }
}

/* player */
let seeking = false;
const isActive = tr => tr.state === 'playing' || tr.state === 'loading';
function renderPlayer() {
  const live = musicLive(), n = state.live?.now, mv = moviePlayer();
  $('nextBtn').hidden = !!mv;
  if (mv) {
    $('prevBtn').hidden = true;
    setAttr($('playIcon'), 'd', mv.playing ? 'M6 4h4v16H6zM14 4h4v16h-4z' : 'M7 4l13 8-13 8z');
    setAttr($('playBtn'), 'aria-label', mv.playing ? 'Pause' : 'Play');
    $('playBtn').disabled = mv.disabled;
    setText($('nowTitle'), mv.title); setText($('nowMsg'), mv.message);
    return;
  }
  $('prevBtn').hidden = !live || !n;
  if (live) {
    setAttr($('playIcon'), 'd', n?.playing ? 'M6 4h4v16H6zM14 4h4v16h-4z' : 'M7 4l13 8-13 8z');
    setAttr($('playBtn'), 'aria-label', n?.playing ? 'Pause' : 'Play');
    // A shared tab can be heard but not controlled from here.
    $('playBtn').disabled = $('nextBtn').disabled = state.live.source !== 'app' || !!state.calib?.running;
    setText($('nowTitle'), n ? n.title : LIVE_NAME[state.live.source] || 'Spotify');
    setText($('nowMsg'), n ? n.artist : state.live.source === 'tab' ? 'Use the Spotify tab to change songs' : state.live.source === 'phone' ? 'Choose songs in the app on that iPhone' : '');
    return;
  }
  const tr = state.transport, on = isActive(tr);
  setAttr($('playIcon'), 'd', on ? 'M6 4h4v16H6zM14 4h4v16h-4z' : 'M7 4l13 8-13 8z');
  setAttr($('playBtn'), 'aria-label', on ? 'Pause' : 'Play');
  $('playBtn').disabled = $('nextBtn').disabled = !state.tracks.length || !!state.calib?.running;
  setText($('nowTitle'), tr.trackId && tr.state !== 'stopped' ? titleOf(tr.trackId) : 'Nothing playing');
  const wait = (tr.waitingFor || []).map(id => id === myId ? 'this laptop' : state.devices.find(d => d.id === id)?.name).filter(Boolean);
  setText($('nowMsg'), tr.state === 'loading' ? (wait.length ? `Waiting for ${names(wait)} to load` : 'Loading')
    : loadingId && loadingId === tr.trackId ? 'This laptop is loading' : tr.state === 'paused' ? 'Paused' : '');
}
// In Movie the open movie owns the player bar, whatever else sounds; in Party only while it plays.
const moviePlayer = () => state?.movie && (state.room.scene === 'movie' || state.movie.playing || state.movie.loading) ? panel.player() : null;
function togglePlay() {
  if (moviePlayer()) { panel.togglePlay(); return; }
  if (musicLive()) { if (state.live.source === 'app' && !state.calib?.running) send({ t: 'spotify', action: 'toggle' }); return; }
  if (!state?.tracks.length || state.calib?.running) return;
  const tr = state.transport;
  if (isActive(tr)) send({ t: 'pause' });
  else {
    const known = state.tracks.some(t => t.id === tr.trackId);
    send({ t: 'play', trackId: known ? tr.trackId : state.tracks[0].id, position: known && tr.state === 'paused' ? tr.position || 0 : 0 });
  }
}

/* ---------- calibration ---------- */
let micOk = false, calibRun = null, muted = false, lastSlot = null;
function openCalib(open) { $('calBody').hidden = !open; setAttr($('calToggle'), 'aria-expanded', open); setText($('calToggle'), open ? 'Close' : 'Set up'); }
const slotNow = () => clock.ready && calibRun ? Math.floor((clock.toShared(performance.now()) - calibRun.t0) / calibRun.slotMs) : -1;
function chirper() {
  if (!calibRun) return null;
  const k = slotNow(), n = calibRun.order.length;
  return k >= 0 && k < n * calibRun.rounds ? state.devices.find(d => d.id === calibRun.order[k % n]) : null;
}
function renderCalibProgress() {
  const k = slotNow(), total = calibRun.order.length * calibRun.rounds, d = chirper();
  $('calBar').value = Math.max(0, Math.min(1, (k + 1) / total));
  setText($('calNow'), k < 0 ? 'Quiet, please. Starting…' : d ? `${d.id === myId ? 'This device' : d.name} is chirping (${k + 1} of ${total})` : 'Working out the result…');
  if (k !== lastSlot) { lastSlot = k; scheduleRender(); }
}
function renderCalib({ devices }) {
  const speakers = onlineOf(devices), ear = earOf(devices), running = !!(calibRun || state.calib?.running);
  $('calSetup').hidden = running; $('calRun').hidden = !running;
  if (running && !calibRun) setText($('calNow'), 'Measuring…');
  const has = d => d.id === myId ? micOk : !!d.status?.micOk, own = speakers.filter(d => !d.ext), thin = d => d.id === myId ? SMALL : !!d.status?.thin;
  // Who listens, as in startCalib: laptops, and the device on the listening spot. Phones only if there is nobody else.
  const laptops = own.filter(d => !thin(d)), on = ear ? [ear, ...laptops] : laptops.some(has) ? laptops : own, ready = on.filter(has);
  const key = JSON.stringify(on.map(d => [d.id, d.name, has(d)]));
  if (key !== $('micList').dataset.key) {
    $('micList').dataset.key = key;
    $('micList').replaceChildren(...on.map(d => { const li = mk('li'); li.append(mk('span', '', d.name + (d.id === myId ? ' (this device)' : '')), mk('span', has(d) ? '' : 'no', has(d) ? 'Listens' : 'Mic not allowed')); return li; }));
  }
  $('micBtn').hidden = micOk || !on.some(d => d.id === myId);
  const why = state.outdated ? 'RoomSync was updated. Restart it first.' : speakers.length < 2 ? 'You need at least two devices that play.' : ear && !has(ear) ? `Allow the microphone on ${ear.name} first.` : !on.length ? 'Nothing here can listen. Set one more phone or laptop to “Listening spot” first.' : !ready.length ? `Allow the microphone on ${on.length > 1 ? 'one of these' : on[0].name} first.` : '';
  $('calStart').disabled = !!why;
  setText($('calWhy'), why || (ear || speakers.length === ready.length ? 'Ready. The music pauses while it measures.' : 'Ready. Put every device on the map where it stands first. The music pauses while it measures.'));
  // A Bluetooth speaker by hand: a laptop that plays itself is held next to it.
  const far = speakers.filter(d => d.ext), can = own.some(d => d.id === myId) && !SMALL, hand = JSON.stringify([far.map(d => [d.id, d.name, d.tuned]), can]);
  $('near').hidden = !far.length;
  if (hand !== $('nearList').dataset.key) {
    $('nearList').dataset.key = hand;
    $('nearList').replaceChildren(...far.map(d => {
      const li = mk('li'), text = mk('span', '', d.name), b = mk('button', 'btn', 'Measure');
      text.append(mk('small', d.tuned ? 'ok' : '', d.tuned ? 'Measured' : 'Not measured yet'));
      b.type = 'button'; b.hidden = !can; b.setAttribute('aria-label', `Measure ${d.name}`); b.onclick = () => measureNear(d.id);
      li.append(text, b); return li;
    }));
  }
  setText($('nearSay'), can ? 'Hold this MacBook about 10 cm from the speaker, then press Measure. Only that speaker changes.' : 'Open this on a MacBook that plays, and carry it to the speaker.');
  const last = state.calib?.last;
  $('calLast').classList.toggle('error', !!last && !last.ok);
  if (!last) { setText($('calLast'), 'Not measured yet. Do this once everything is in place.'); return; }
  const when = new Date(last.when), q = last.quality;
  const at = +when > 1e12 ? when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ': ' : '';
  const qText = typeof q === 'string' && q ? ` Quality: ${q}.` : num(q) ? ` Quality: ${q <= 1 ? Math.round(q * 100) + '%' : q.toFixed(1)}.` : '';
  setText($('calLast'), `${at}${last.message || (last.ok ? 'Measured.' : 'The measurement failed.')}${qText}`);
}

const micAnswer = async () => { try { return (await navigator.permissions.query({ name: 'microphone' })).state; } catch { return null; } };
async function openMic(keep = iListen()) {
  try { micOk = !!(await calibrator.enableMic()); } catch (e) { console.error(e); micOk = false; }
  // Where the answer is remembered, the microphone is closed again until a measurement: an open one makes music sound thin on a phone.
  if (micOk && !keep && (APP || PHONE || IPAD || await micAnswer() === 'granted')) calibrator.release();
  if (micOk || calibrator.refused) store.set('localStorage', 'roomsync.mic', micOk ? 'yes' : 'no');
  sendStatus(); scheduleRender();
  return micOk;
}
/** Asks for the microphone as soon as this device joins, so that tuning works later without looking for it. */
let asking = false;
async function askMic() {
  if (micOk || asking || myRole() === 'remote' || state.devices.find(d => d.id === myId)?.ext || !navigator.mediaDevices?.getUserMedia) return;
  asking = true;
  try {
    const before = store.get('localStorage', 'roomsync.mic'), answer = APP ? { yes: 'granted', no: 'denied' }[before] : await micAnswer();
    if (answer === 'denied') return;
    if (answer === 'granted') {
      micOk = (await navigator.mediaDevices.enumerateDevices()).some(d => d.kind === 'audioinput');
      sendStatus(); scheduleRender();
    } else if (!await openMic() && calibrator.refused) toast('Without the microphone this device cannot help to tune the room. You can still allow it later under “Tune the room”.', 7000);
  } catch (e) { console.error(e); } finally { asking = false; }
}
async function measureNear(id) {
  engine.start().catch(noSound); keepAwake();
  if (!micOk && !await openMic()) { toast(calibrator.error || 'The microphone could not be opened.', 9000); return; }
  send({ t: 'calib', action: 'near', id });
}
function renderEar({ devices }, ear) {
  const mine = !!ear && ear.id === myId;
  $('ear').hidden = !mine;
  if (!mine) return;
  const speakers = onlineOf(devices), running = !!(calibRun || state.calib?.running), last = state.calib?.last;
  $('earMic').hidden = micOk;
  $('earTune').disabled = !!state.outdated || !micOk || speakers.length < 2 || running;
  const problem = !ws || ws.readyState !== WebSocket.OPEN ? 'Connection lost. Reconnecting…' : !engine.running ? 'This page was paused. Tap anywhere to go on.' : '';
  if (problem) $('earTune').disabled = true;
  setText($('earNow'), problem || (running ? 'Listening…' : !micOk ? 'First allow the microphone.' : last ? last.message : 'Ready.'));
  $('earNow').classList.toggle('error', !running && micOk && !!last && !last.ok);
  setText($('earHint'), speakers.length < 2 ? 'At least two devices must play in the room.' : 'Moved something? Tune again.');
  if (awakeFailed) $('earHint').textContent += ' Keep the screen on while it measures.';
}

let echoKey = '';
const fmtDb = (db, n = 0) => `${db.toFixed(n).replace('-', '−')} dB`;
function renderEchoes({ devices }) {
  const a = state.calib?.last?.acoustics, pairs = a?.pairs || [], notes = a?.notes || [];
  $('echoes').hidden = !pairs.length && !notes.length;
  const name = id => devices.find(d => d.id === id)?.name || 'A laptop';
  const key = JSON.stringify([a, pairs.map(p => [name(p.from), name(p.to)])]);
  if (key === echoKey) return;
  echoKey = key;
  const echoesOf = p => (p.echoes || []).filter(e => num(e.ms) && num(e.db));
  const span = Math.max(10, Math.ceil(Math.max(0, ...pairs.flatMap(p => echoesOf(p).map(e => e.ms))) / 5) * 5); // shared axis
  const FLOOR = -30, W = 280, BASE = 32, X = ms => 4 + ms / span * (W - 12);
  const height = db => Math.max(2, 28 * Math.min(1, 1 - db / FLOOR));
  $('echoPairs').replaceChildren(...pairs.map(p => {
    const li = mk('li'), head = mk('p'), es = echoesOf(p);
    head.append(mk('span', '', `${name(p.from)} to ${name(p.to)}`));
    const top = es.reduce((m, e) => !m || e.db > m.db ? e : m, null);
    const sum = top ? `loudest ${fmtDb(top.db)} at ${top.ms.toFixed(1)} ms` : 'no clear echo';
    head.append(mk('span', '', sum));
    const svg = el('svg', { viewBox: `0 0 ${W} 46`, role: 'img', 'aria-label': `Direct sound at 0 ms. ${es.length ? 'Echoes: ' + es.map(e => `${e.db.toFixed(0)} dB at ${e.ms.toFixed(1)} ms`).join(', ') : 'No clear echo'}.` });
    el('line', { class: 'axis', x1: 0, x2: W, y1: BASE, y2: BASE }, svg);
    const bar = (cls, ms, db) => { const h = height(db), r = el('rect', { class: cls, x: X(ms) - 2, y: BASE - h, width: 4, height: h }, svg); el('title', {}, r).textContent = cls === 'direct' ? 'Direct sound' : `${fmtDb(db, 1)} at ${ms.toFixed(1)} ms`; };
    bar('direct', 0, 0); for (const e of es) bar('echo', e.ms, e.db);
    const t = (x, s, anchor) => { el('text', { x, y: 44, 'text-anchor': anchor }, svg).textContent = s; };
    t(0, 'Direct', 'start'); t(X(span / 2), `${span / 2}`, 'middle'); t(W, `${span} ms`, 'end');
    li.append(head, svg); return li;
  }));
  const s = a?.strongest;
  setText($('echoSum'), s && num(s.db) && num(s.ms) ? `Room echoes: strongest ${fmtDb(s.db)} at ${s.ms.toFixed(1)} ms` : 'Room echoes');
  $('echoNotes').replaceChildren(...notes.map(n => mk('li', '', String(n))));
}

const endRun = () => { calibrator.cancel(); calibRun = null; }; // stopped halfway: no more chirps
async function runCalibration(m) {
  calibRun = m; lastSlot = null; openCalib(true); scheduleRender();
  const rec = (m.record || m.order).includes(myId); // those that are not asked to record only play their chirps
  if (myRole() === 'remote' && !rec) return; // only shows how far it is
  // A chirp must be heard even if this laptop is muted.
  if (muted && !iListen()) engine.mute(false);
  let slots = [];
  if (!rec && !m.order.includes(myId)) { calibRun = null; return; }
  try { slots = await calibrator.run(m, myId, { listen: rec && micOk, keep: iListen(), far: !!state.devices.find(d => d.id === myId)?.ext }); }
  catch (e) { console.error(e); toast('This laptop could not record the chirps. Allow its mic again, then start again.'); }
  if (m.order.includes(myId)) send({ t: 'calibPlayed', runId: m.runId, n: calibrator.played });
  applyMute();
  if (rec && !slots?.length && calibrator.error) toast(calibrator.error, 9000);
  if (rec && calibRun?.runId === m.runId) send({ t: 'calibResult', runId: m.runId, slots: slots || [] });
}
function finishCalibration(m) {
  if (calibRun && m.runId && m.runId !== calibRun.runId) return;
  endRun(); openCalib(!m.ok || m.near);
  scheduleRender();
  if (m.message && !iListen()) toast(m.message, m.ok ? 6000 : 12000); // the listening device shows it on its own page
}

/* ---------- events ---------- */
function wire() {
  map = new RoomMap($('map'), {
    move(kind, id, p, held) {
      if (kind === 'device') { patchDevice(id, p, held); return; }
      // The screen and the listening spot move on their own; you keep looking at the screen.
      const room = view().room, listen = kind === 'listen' ? p : room.listen, screen = kind === 'screen' ? p : room.screen;
      const look = screen && Math.hypot(screen.x - listen.x, screen.y - listen.y) > 0.1 ? +bearing(listen, screen).toFixed(1) : null;
      const patch = kind === 'listen' ? { listen: p } : { screen: { x: p.x, y: p.y, angle: look ?? room.screen?.angle ?? room.facing } };
      patchRoom(look === null ? patch : { ...patch, facing: look }, held);
    },
    stats: renderStats,
    turn(deg, held) { patchRoom({ facing: deg }, held); },
  });
  panel = new ScenePanel({ app: $('app'), map }, { send, patchRoom, sharedNow, engine, getState: () => state, openScreen, shareTab });
  paintRamp($('ramp'));
  for (const input of document.querySelectorAll('.master input')) {
    input.oninput = () => { input.dataset.held = 1; patchRoom({ volume: input.value / 100 }, true); };
    input.onchange = () => { delete input.dataset.held; patchRoom({ volume: input.value / 100 }); };
  }
  $('bestBtn').onclick = () => { bestOn = !bestOn; best = null; scheduleRender(); };
  $('bestClose').onclick = () => { bestOn = false; scheduleRender(); };
  $('bestGo').onclick = placesDone;
  $('modes').addEventListener('change', e => patchRoom({ mode: e.target.value }));
  for (const [id, f] of [['roomW', 'w'], ['roomH', 'h']]) {
    const n = $(id);
    n.onchange = () => { const v = n.valueAsNumber; if (num(v)) { const c = Math.min(50, Math.max(1, v)); n.value = c; patchRoom({ [f]: c }); } else if (state) n.value = view().room[f]; };
    n.onkeydown = e => { if (e.key === 'Enter') n.blur(); };
  }
  $('playBtn').onclick = togglePlay;
  $('nextBtn').onclick = () => send(musicLive() ? { t: 'spotify', action: 'next' } : { t: 'next' });
  $('prevBtn').onclick = () => send({ t: 'spotify', action: 'previous' });
  $('unblock').onclick = () => engine.stuck ? location.reload() : engine.start().catch(noSound);
  $('myExt').onchange = e => patchDevice(myId, { ext: e.target.checked });
  for (const r of document.querySelectorAll('input[name=myRole]')) r.addEventListener('change', () => { if (r.checked && state) chooseRole(r.value); });
  if ($('leaveBtn')) $('leaveBtn').onclick = () => { if (APP?.hosting) { tellApp({ t: 'leave' }); return; } joined = false; const s = ws; ws = null; s?.close(); tellApp({ t: 'leave' }); };
  addEventListener('roomsync:haptic', e => tellApp({ t: 'haptic', kind: e.detail || 'light' }));
  $('spStart').onclick = () => send({ t: 'live', action: 'start', source: 'app' });
  $('spStop').onclick = () => send({ t: 'live', action: 'stop' });
  $('spTabBtn').onclick = () => shareTab();
  $('spPhone').onclick = () => tellApp({ t: 'capture', on: true });
  $('spAdd').onclick = () => $('fileInput').click();
  $('shareBtn').hidden = !navigator.share;
  $('shareBtn').onclick = () => navigator.share({ title: 'RoomSync', url: $('urls').querySelector('code')?.textContent.trim() }).catch(() => {});
  if (APP?.hosting) setText($('leaveBtn').lastChild, 'Stop hosting');
  $('spBuf').onchange = e => { send({ t: 'live', action: 'buffer', ms: +e.target.value }); e.target.blur(); };
  const seek = $('seek');
  seek.oninput = () => { seeking = true; setText($('tPos'), fmtTime(+seek.value)); };
  seek.onchange = () => { if (moviePlayer()) panel.seek(+seek.value); else send(musicLive() ? { t: 'spotify', action: 'seek', position: +seek.value } : { t: 'seek', position: +seek.value }); setTimeout(() => { seeking = false; }, 250); };
  $('muteBtn').onclick = () => {
    muted = !muted; if (!calibRun) applyMute();
    setAttr($('muteBtn'), 'aria-pressed', muted);
  };
  $('addBtn').onclick = () => $('fileInput').click();
  $('fileInput').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
  const hasFiles = e => joined && [...(e.dataTransfer?.types || [])].includes('Files');
  let dropTimer;
  addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); $('drop').hidden = false; clearTimeout(dropTimer); dropTimer = setTimeout(() => { $('drop').hidden = true; }, 300); });
  addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); $('drop').hidden = true; const rest = state?.room.scene === 'movie' ? panel.addMovies(e.dataTransfer.files) : e.dataTransfer.files; if (rest.length) addFiles(rest); });
  addEventListener('keydown', e => { if (joined && e.code === 'Space' && !e.repeat && !e.target.closest?.('button,input,select,summary')) { e.preventDefault(); togglePlay(); } });
  addEventListener('click', e => { for (const d of document.querySelectorAll('.why[open],.invite-help[open]')) if (!d.contains(e.target)) d.open = false; });
  $('calToggle').onclick = () => openCalib($('calBody').hidden);
  $('micBtn').onclick = async () => {
    $('micBtn').disabled = true;
    await openMic();
    $('micBtn').disabled = false;
    if (!micOk) toast(calibrator.error || 'The browser blocked the mic. Click the icon beside the address, allow the microphone, then press the button again.', 9000);
  };
  $('earTune').onclick = () => { keepAwake(); send({ t: 'calib', action: 'start' }); };
  $('earMic').onclick = () => { keepAwake(); engine.start(); $('micBtn').onclick(); };
  $('ear').addEventListener('pointerdown', () => { if (!engine.running) engine.start(); });
  // The phone can take the microphone away (a call, a locked screen) and give it back.
  calibrator.onmic = ok => { if (iListen()) { micOk = ok; sendStatus(); scheduleRender(); } };
  $('earStop').onclick = () => { calibrator.release(); chooseRole('speaker'); };
  // Sound tells distances, not which way round the room is.
  const layout = o => { edits.clear(); send({ t: 'layout', ...o }); };
  $('mapLeft').onclick = () => layout({ turn: -15 }); $('mapRight').onclick = () => layout({ turn: 15 }); $('mapMirror').onclick = () => layout({ mirror: true });
  $('outBtn').onclick = () => { send({ t: 'restart' }); $('outBtn').disabled = true; setTimeout(() => { $('outBtn').disabled = false; }, 8000); };
  $('matchLevels').onchange = e => patchRoom({ matchLevels: e.target.checked });
  $('calStart').onclick = () => send({ t: 'calib', action: 'start' });
  $('calCancel').onclick = () => { send({ t: 'calib', action: 'cancel' }); endRun(); scheduleRender(); };
}

/* ---------- join ---------- */
function drawJoin() {
  if (joined) return;
  const k = 9 / Math.max(innerWidth, innerHeight), w = innerWidth * k, h = innerHeight * k, room = { w, h, mode: 'spot', listen: h > w ? { x: w * .5, y: h * .17 } : { x: w * .72, y: h * .5 } };
  const ds = [[.5, .12], [.97, .3], [.7, .95]].map(([x, y], i) => ({ id: 'j' + i, x: x * w, y: y * h, trim: 0, online: true }));
  try { paintHeat($('joinChart'), ds, geometricDelays(ds, room), room, Math.min(1400, Math.round(innerWidth * (innerWidth < 800 ? Math.min(2, devicePixelRatio || 1) : 1)))); } catch (e) { console.warn(e); }
}
addEventListener('resize', drawJoin);
$('joinName').value = store.get('localStorage', 'roomsync.name') || `${PHONE ? (/iPhone/.test(navigator.userAgent) ? 'iPhone' : 'Phone') : IPAD ? 'iPad' : 'MacBook'} ${10 + Math.floor(Math.random() * 90)}`;
drawJoin();
wire();
let byItself = false; // the app comes back into the same room without a tap
$('joinForm').onsubmit = async e => {
  e.preventDefault();
  myName = $('joinName').value.trim() || 'Laptop';
  askRole = document.querySelector('input[name=role]:checked')?.value || 'speaker';
  store.set('localStorage', 'roomsync.name', myName); store.set('localStorage', 'roomsync.role', askRole);
  const b = $('joinBtn'); b.disabled = true; $('joinError').hidden = true;
  try {
    // Without a tap the sound may stay blocked; then the page joins anyway and shows a button for it.
    if (askRole !== 'remote') await Promise.race([engine.start(), new Promise(r => { setTimeout(r, byItself ? 2500 : 15000); })]);
  } catch (err) {
    console.error(err); b.disabled = false;
    $('joinError').hidden = false;
    setText($('joinError'), !(window.AudioContext || window.webkitAudioContext) ? 'This device cannot play sound from web pages. If it is in Lockdown Mode, join as a remote control.'
      : APP ? 'Sound could not start. Close the app and open it again.' : 'Sound could not start in this browser. Reload the page in an up-to-date Chrome and press Join again.');
    return;
  }
  joined = true; $('join').hidden = true; $('app').hidden = false;
  $('conn').hidden = false; setText($('conn'), 'Connecting…');
  keepAwake(); connect();
};
{
  const role = store.get('localStorage', 'roomsync.role');
  if (APP && role && store.get('localStorage', 'roomsync.name')) {
    const r = document.querySelector(`input[name=role][value="${CSS.escape(role)}"]`);
    if (r) { byItself = r.checked = true; $('joinForm').requestSubmit(); }
  }
}
