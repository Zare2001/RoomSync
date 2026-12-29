// Party / Movie panel and the speaker test. app.js owns the connection, the engine and the footer player.
import { roles } from './spatial.js';
import { el } from './map.js';

const $ = id => document.getElementById(id);
const setText = (n, s) => { if (n.textContent !== s) n.textContent = s; };
// A file name may break after each underscore.
const setName = (n, s) => { if (n.textContent !== s) n.replaceChildren(...s.split(/(?<=_)/).flatMap((t, i) => i ? [document.createElement('wbr'), t] : [t])); };
const mk = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const num = v => typeof v === 'number' && Number.isFinite(v);
const wrap = d => ((d % 360) + 360) % 360;
const VIDEO = /\.(mp4|m4v|mov|mkv|webm|avi|ts|m2ts|mts|mpg|mpeg|wmv)$/i;

const fmtLength = s => { if (!num(s) || s <= 0) return ''; const m = Math.max(1, Math.round(s / 60)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const fmtMs = v => v > 0 ? `+${v} ms` : `${String(v).replace('-', '−')} ms`;
let langNames; try { langNames = new Intl.DisplayNames(['en'], { type: 'language' }); } catch { /* codes are shown instead */ }
function language(code) {
  if (!code || code === 'und') return '';
  try { return langNames?.of(code) || code; } catch { return code; }
}
const soundName = a => { const bed = a.channels >= 8 ? '7.1' : a.channels >= 6 ? '5.1' : ''; return a.atmos ? `Atmos ${bed || '5.1'} bed` : bed || (a.channels === 1 ? 'Mono' : 'Stereo'); };

/** A poster drawn from the title: the same title always gets the same picture. */
function poster(title) {
  let h = 2166136261; for (const c of title) h = Math.imul(h ^ c.codePointAt(0), 16777619) >>> 0;
  const pick = n => { h = Math.imul(h ^ h >>> 15, 2246822519) >>> 0; return h % n; };
  const hue = pick(360), other = hue + 35 + pick(150), svg = el('svg', { viewBox: '0 0 80 100', preserveAspectRatio: 'xMidYMid slice', 'aria-hidden': 'true' });
  const sky = `hsl(${hue} 38% 24%)`, mid = `hsl(${hue} 40% 38%)`, lit = `hsl(${other} 48% 70%)`, deep = `hsl(${hue} 42% 15%)`, x = 22 + pick(36), y = 30 + pick(18);
  el('rect', { width: 80, height: 100, fill: sky }, svg);
  const kind = pick(4);
  if (kind === 0) { // a sun over hills
    el('circle', { cx: x, cy: y, r: 15 + pick(7), fill: lit }, svg);
    el('path', { d: `M0 ${62 + pick(8)}Q22 ${44 + pick(12)} 44 64T80 58V100H0Z`, fill: mid }, svg); el('path', { d: `M0 80Q30 ${62 + pick(10)} 80 84V100H0Z`, fill: deep }, svg);
  } else if (kind === 1) for (let i = 5; i > 0; i--) el('circle', { cx: x, cy: y + 14, r: i * 12, fill: i === 1 ? lit : i % 2 ? mid : deep }, svg); // rings
  else if (kind === 2) { // a beam of light
    el('path', { d: `M${x} -4L-12 100H${46 + pick(20)}Z`, fill: mid }, svg); el('path', { d: `M${x} -4L16 100H${34 + pick(8)}Z`, fill: lit }, svg); el('path', { d: 'M0 88H80V100H0Z', fill: deep }, svg);
  } else { // a town at night
    el('circle', { cx: x, cy: 24, r: 9, fill: lit }, svg);
    for (let i = 0; i < 6; i++) { const t = 40 + pick(34); el('rect', { x: i * 14 - 2, y: t, width: 15, height: 100 - t, fill: i % 2 ? mid : deep }, svg); el('rect', { x: i * 14 + 3, y: t + 7, width: 3, height: 5, fill: lit }, svg); }
  }
  return svg;
}

/** The order of the speaker test: from the left front round to the right, then behind and back. */
export function testOrder(devices, room) {
  const r = roles(devices, room);
  return devices.map(d => d.id).sort((a, b) => wrap(r[a].az + 80) - wrap(r[b].az + 80));
}

/** Soft pink noise, one mono channel, with smooth ends. */
export function pinkNoise(sampleRate, seconds) {
  const n = Math.max(1, Math.round(sampleRate * seconds)), out = new Float32Array(n), fade = Math.min(n / 2, sampleRate * .04);
  let a = 0, b = 0, c = 0, sum = 0;
  for (let i = 0; i < n; i++) {
    const w = Math.random() * 2 - 1;
    a = .99765 * a + w * .099046; b = .963 * b + w * .2965164; c = .57 * c + w * 1.0526913;
    out[i] = a + b + c + w * .1848; sum += out[i] ** 2;
  }
  const k = .12 / Math.sqrt(sum / n);
  for (let i = 0; i < n; i++) out[i] = Math.max(-.9, Math.min(.9, out[i] * k)) * Math.min(1, i / fade, (n - 1 - i) / fade);
  return out;
}

export class ScenePanel {
  /**
   * roots: {app: the #app element, map: RoomMap}
   * opts: send(msg)->bool, patchRoom(patch, held), sharedNow()->ms or null, engine, getState(),
   *       openScreen('movie'|'tab'), shareTab({picture:true})
   */
  constructor({ app, map }, opts) {
    Object.assign(this, opts, { app, map });
    this.rows = new Map(); this.held = new Set(); this.uploads = Promise.resolve();
    this.view = null; this.test = null; this.testTimer = 0;
    this.wire();
  }

  wire() {
    $('scenes').addEventListener('change', e => this.patchRoom({ scene: e.target.value }));
    $('fx8d').onchange = e => this.patchRoom({ effect: e.target.checked ? '8d' : 'none' });
    // To the right is faster, so the slider runs against the seconds.
    this.slider('fxSpeed', v => ({ orbitS: 44 - v }));
    this.slider('mvBehind', v => ({ surround: v / 100 }));
    this.slider('mvLip', v => ({ lipSync: v }));
    const lip = d => this.patchRoom({ lipSync: Math.max(-500, Math.min(500, (this.view?.room.lipSync || 0) + d)) });
    $('mvLipLess').onclick = () => lip(-10);
    $('mvLipMore').onclick = () => lip(10);
    $('mvLipReset').onclick = () => this.patchRoom({ lipSync: 0 });
    $('faceScreen').onclick = () => { const f = this.map.screenFacing(); if (f != null) this.patchRoom({ facing: +f.toFixed(1) }); };

    $('screenReset').onclick = () => { this.patchRoom({ screen: null }); setTimeout(() => $('faceScreen').click(), 0); };
    $('mvAdd').onclick = () => $('mvFile').click();
    $('mvFile').onchange = e => {
      const files = [...e.target.files]; e.target.value = '';
      if (this.addMovies(files).length) this.note('Only video files can be added: MP4, MOV, MKV, WebM or similar.');
    };
    $('mvFolder').onclick = () => this.send({ t: 'movie', action: 'folder' });
    $('mvAudio').onchange = e => { this.send({ t: 'movie', action: 'audio', index: +e.target.value }); e.target.blur(); };
    $('mvSubs').onchange = e => { this.send({ t: 'movie', action: 'subs', index: e.target.value === '' ? null : +e.target.value }); e.target.blur(); };
    $('mvClose').onclick = () => this.send({ t: 'movie', action: 'close' });
    $('mvOpen').onclick = () => this.openScreen('movie');
    $('webShare').onclick = () => this.shareTab({ picture: true });
    $('webOpen').onclick = () => this.openScreen('tab');
    $('webStop').onclick = () => this.send({ t: 'live', action: 'stop' });
    $('brewCopy').onclick = async () => {
      try { await navigator.clipboard.writeText('brew install ffmpeg'); setText($('brewCopy'), 'Copied'); }
      catch { getSelection().selectAllChildren($('brewCmd')); setText($('brewCopy'), 'Press ⌘C'); }
      setTimeout(() => setText($('brewCopy'), 'Copy'), 2000);
    };
    $('testBtn').onclick = () => {
      if (!this.view || this.test) return;
      const on = this.view.devices.filter(d => d.online);
      this.send({ t: 'speakerTest', action: 'start', order: testOrder(on, this.view.room) });
    };
  }

  slider(id, patch) {
    const n = $(id);
    n.oninput = () => { this.held.add(id); this.patchRoom(patch(+n.value), true); };
    n.onchange = () => { this.held.delete(id); this.patchRoom(patch(+n.value), false); };
  }
  put(id, value) { const n = $(id); if (!this.held.has(id) && +n.value !== value) n.value = value; }
  note(text) { setText($('mvMsg'), text); $('mvMsg').hidden = !text; clearTimeout(this.noteTimer); if (text) this.noteTimer = setTimeout(() => this.note(''), 9000); }

  get movieScene() { return this.view?.room.scene === 'movie'; }

  /* ---------- render ---------- */
  update({ state, devices, room, myId }) {
    this.view = { state, devices, room, myId };
    const movie = room.scene === 'movie', on = devices.filter(d => d.online);
    this.app.dataset.scene = movie ? 'movie' : 'party';
    for (const r of document.querySelectorAll('input[name=scene]')) r.checked = r.value === (movie ? 'movie' : 'party');
    $('partyPanel').hidden = movie; $('moviePanel').hidden = !movie;
    setText($('drop').firstElementChild, movie ? 'Drop to add to the movies' : 'Drop to add to the music list');
    if (movie) this.renderMovie(state, devices, room, myId, on); else this.renderParty(room);
    $('testBtn').disabled = !on.length || !!this.test || !!state.calib?.running;
    this.map.setOrbit(!movie && room.effect === '8d' && this.streamSeconds() != null ? () => this.orbitAngle() : null);
  }

  renderParty(room) {
    const on = room.effect === '8d', s = Math.round(room.orbitS || 12);
    $('fx8d').checked = on; $('fxMore').hidden = !on;
    this.put('fxSpeed', 44 - s);
    setText($('fxOut'), `One turn in ${s} s`); $('fxSpeed').setAttribute('aria-valuetext', `One turn in ${s} seconds`);
  }

  renderMovie(state, devices, room, myId, on) {
    const m = state.movie, info = m && state.movies?.find(x => x.id === m.id), noTools = state.movieTools === false;
    const byPhone = state.host?.platform === 'phone';
    $('mvTools').hidden = !noTools || byPhone; $('mvPhone').hidden = !byPhone; $('mvFiles').hidden = noTools;
    $('mvNow').hidden = !m;
    if (m) {
      setName($('mvTitle'), m.title || m.id);
      const screen = devices.find(d => d.id === m.screen);
      setText($('mvScreen'), screen ? `The movie window is open on ${screen.id === myId ? 'this laptop' : screen.name}.` : 'Press this on the laptop with the monitor. Drag the window to the monitor, then double-click it for full screen.');
      this.options($('mvAudio'), (info?.audio || []).map((a, i) => ({ value: a.index, text: `${language(a.lang) || a.title || `Track ${i + 1}`}, ${soundName(a)}` })), m.audioTrack, 'No sound');
      this.options($('mvSubs'), [{ value: '', text: 'Off' }, ...(info?.subs || []).map((s, i) => ({ value: s.index, text: `${language(s.lang) || s.title || `Subtitles ${i + 1}`}${language(s.lang) && s.title ? `, ${s.title}` : ''}${s.text ? '' : ' (pictures, not supported)'}`, disabled: !s.text }))], m.subTrack ?? '');
      $('mvAtmos').hidden = !m.atmos;
    }
    this.renderList(state.movies || [], m?.id);
    const l = state.live || {}, web = !!l.active && l.source === 'tab', mine = l.sourceDevice === myId;
    $('webOff').hidden = web; $('webOn').hidden = !web; if (web) $('web').open = true;
    $('webShare').disabled = !navigator.mediaDevices?.getDisplayMedia || !!state.calib?.running;
    $('webOpen').hidden = !mine;
    setText($('webText'), mine ? 'The tab is shared. Keep it open. Drag the movie window to the monitor, then double-click it for full screen.' : `The tab is shared by ${devices.find(d => d.id === l.sourceDevice)?.name || 'another laptop'}. Its movie window opens there.`);
    const bad = l.active && l.source !== 'app' ? l.message || '' : '';
    setText($('mvLive'), bad); $('mvLive').hidden = !bad;

    const behind = Math.round((room.surround ?? .7) * 100), lip = Math.round(room.lipSync || 0);
    this.put('mvBehind', behind); setText($('mvBehindOut'), behind + '%');
    this.put('mvLip', lip); setText($('mvLipOut'), fmtMs(lip)); $('mvLip').setAttribute('aria-valuetext', lip ? `Picture ${Math.abs(lip)} ms ${lip > 0 ? 'later' : 'earlier'}` : 'No change');
    $('mvLipReset').disabled = !lip; $('mvLipLess').disabled = lip <= -500; $('mvLipMore').disabled = lip >= 500;

    const r = roles(on, room), front = on.filter(d => r[d.id].role.startsWith('front')).length;
    $('screenReset').hidden = !room.screen;
    $('faceScreen').disabled = this.map.screenFacing() == null;
    setText($('seats'), !front ? 'No laptop is in front of you. Turn the arrow towards the screen.'
      : front === on.length ? 'No laptop is behind you, so the sound from behind plays at the front.'
      : front === 1 ? 'Put one laptop on each side of the screen for left and right sound.'
      : `${front} laptops in front, ${on.length - front} beside or behind you.`);
  }

  options(select, list, value, empty = '') {
    const key = JSON.stringify(list), all = list.length ? list : [{ value: '', text: empty }];
    if (select.dataset.key !== key) {
      if (document.activeElement === select) return; // never change a list while it is open
      select.dataset.key = key;
      select.replaceChildren(...all.map(o => { const n = mk('option', '', o.text); n.value = o.value; n.disabled = !!o.disabled; return n; }));
    }
    select.disabled = all.length < 2;
    if (document.activeElement !== select) select.value = String(value ?? all[0].value);
  }

  renderList(movies, openId) {
    const list = $('mvList');
    movies.forEach((m, i) => {
      let r = this.rows.get(m.id);
      if (!r) {
        r = { li: mk('li'), b: mk('button', 'mv'), title: mk('span', 'mv-title'), meta: mk('span', 'mv-meta'), msg: mk('p', 'error'), bar: mk('progress'), art: mk('span', 'mv-art'), badge: mk('span', 'badge') };
        r.b.type = 'button'; r.bar.max = 1; r.bar.setAttribute('aria-label', 'Getting the movie ready');
        r.art.append(poster(m.title || m.id), r.badge); r.b.append(r.art, r.title, r.meta); r.li.append(r.b, r.bar, r.msg);
        r.b.onclick = () => this.send({ t: 'movie', action: 'open', id: m.id });
        this.rows.set(m.id, r);
      }
      if (list.children[i] !== r.li) list.insertBefore(r.li, list.children[i] || null);
      const busy = m.state === 'preparing', failed = m.state === 'error';
      const best = (m.audio || []).reduce((a, b) => !a || ((!!b.atmos - !!a.atmos) || b.channels - a.channels) > 0 ? b : a, null);
      const badge = !best ? '' : best.atmos ? 'Atmos' : best.channels >= 6 ? soundName(best) : '';
      setName(r.title, m.title || m.id); r.b.title = m.title || m.id;
      setText(r.badge, badge); r.badge.hidden = !badge;
      r.li.classList.toggle('busy', busy); r.li.classList.toggle('failed', failed);
      const key = JSON.stringify([m.duration, busy && Math.round((m.progress || 0) * 100), failed]);
      if (r.key !== key) {
        r.key = key;
        r.meta.replaceChildren(...[fmtLength(m.duration), busy ? `Getting ready, ${Math.round((m.progress || 0) * 100)}%` : ''].filter(Boolean).map(t => mk('span', '', t)));
      }
      r.bar.hidden = !busy; r.bar.value = m.progress || 0;
      r.msg.hidden = !failed; setText(r.msg, failed ? m.message || 'This movie could not be opened.' : '');
      r.b.setAttribute('aria-current', m.id === openId);
    });
    for (const [id, r] of this.rows) if (!movies.some(m => m.id === id)) { r.li.remove(); this.rows.delete(id); }
    $('mvNone').hidden = movies.length > 0;
  }

  /* ---------- files ---------- */
  /** Uploads the video files, one after the other. Returns the files that are no video. */
  addMovies(files) {
    const all = [...files], ok = all.filter(f => VIDEO.test(f.name));
    if (ok.length && this.view?.state.movieTools === false) { this.note(this.view.state.host?.platform === 'phone' ? 'An iPhone host cannot play movie files.' : 'Install the free helper program first.'); return all.filter(f => !ok.includes(f)); }
    for (const f of ok) {
      const li = mk('li'), text = mk('span', '', f.name), bar = mk('progress'), stop = mk('button', 'btn', 'Cancel');
      bar.max = 1; bar.value = 0; bar.setAttribute('aria-label', `Copying ${f.name}`); stop.type = 'button';
      li.append(text, bar, stop); $('mvUploads').append(li);
      let x = null, cancelled = false;
      stop.onclick = () => { cancelled = true; x?.abort(); li.remove(); };
      this.uploads = this.uploads.then(() => new Promise(done => {
        if (cancelled) { done(); return; }
        x = new XMLHttpRequest();
        x.open('PUT', '/api/movie?name=' + encodeURIComponent(f.name));
        x.upload.onprogress = e => { if (e.lengthComputable) { bar.value = e.loaded / e.total; setText(text, `${f.name}, ${Math.floor(e.loaded / e.total * 100)}% copied`); } };
        const fail = () => {
          if (cancelled) return;
          let why = ''; try { why = JSON.parse(x.responseText).error; } catch { /* no answer */ }
          li.replaceChildren(mk('span', 'error', `${f.name} was not added. ${why || 'Check the connection and add it again.'}`)); setTimeout(() => li.remove(), 12000);
        };
        x.onload = () => { if (x.status >= 200 && x.status < 300) li.remove(); else fail(); };
        x.onerror = fail; x.onloadend = done;
        x.send(f);
      }));
    }
    return all.filter(f => !ok.includes(f));
  }

  /* ---------- footer player ---------- */
  /** What the footer shows for the open movie, or null when no movie is open. */
  player() {
    const s = this.getState(), m = s?.movie;
    if (!m) return null;
    let p = m.position || 0;
    const now = this.sharedNow();
    if (m.playing && num(now)) p += Math.max(0, (now - m.startAt) / 1000);
    return { title: m.title || m.id, message: m.loading ? 'Loading' : m.playing ? '' : 'Paused', playing: !!(m.playing || m.loading), position: m.duration ? Math.min(p, m.duration) : p, duration: m.duration || null, disabled: !!s.calib?.running };
  }
  togglePlay() { const p = this.player(); if (p && !p.disabled) this.send({ t: 'movie', action: p.playing ? 'pause' : 'play' }); }
  seek(position) { this.send({ t: 'movie', action: 'seek', position }); }

  /* ---------- 8D ---------- */
  /** Position in the sound that all laptops play, seconds; null while nothing plays. */
  streamSeconds() {
    const s = this.getState(), l = s?.live, t = s?.transport, now = this.sharedNow();
    if (!num(now)) return null;
    if (l?.active) return l.line && l.status === 'playing' && l.now?.playing !== false ? (l.line.n0 + (now - l.line.s0) / l.line.msPerSample) / l.sampleRate : null;
    return t?.state === 'playing' ? t.position + (now - t.startAt) / 1000 : null;
  }
  orbitAngle() {
    const s = this.streamSeconds();
    return s == null ? null : wrap(s / (this.view.room.orbitS || 12) * 360);
  }

  /* ---------- speaker test ---------- */
  /** msg = {t0, order, slotMs}, the same on every laptop. */
  runTest({ t0, order, slotMs }) {
    if (!this.view || !order?.length || !(slotMs > 0)) return;
    this.stopTest();
    const { devices, room, myId } = this.view, r = roles(devices.filter(d => d.online), room), ctx = this.engine.ctx;
    const test = this.test = { sounds: [], failed: false };
    order.forEach((id, k) => {
      if (id !== myId || !ctx) return;
      const s = this.engine.playBufferAtShared(pinkNoise(ctx.sampleRate, Math.min(1, slotMs * .8 / 1000)), t0 + k * slotMs, .8);
      if (s) test.sounds.push(s); else test.failed = true;
    });
    $('testBtn').disabled = true;
    const step = () => {
      if (this.test !== test) return;
      const now = this.sharedNow(), k = num(now) ? Math.floor((now - t0) / slotMs) : -1;
      if (k >= order.length) { this.stopTest(); return; }
      const id = order[k], d = devices.find(x => x.id === id), label = r[id]?.label || '';
      this.map.setTest(d ? { id, label } : null);
      setText($('testNow'), !d ? 'Listen…' : id === myId && test.failed ? 'This laptop could not play the test sound. Click the page and try again.' : `${label}: ${id === myId ? 'this laptop' : d.name}`);
      this.testTimer = setTimeout(step, num(now) ? Math.max(20, Math.min(1000, t0 + (k + 1) * slotMs - now + 5)) : 200);
    };
    step();
  }
  stopTest() {
    clearTimeout(this.testTimer);
    for (const s of this.test?.sounds || []) try { s.source.stop(); } catch { /* has ended */ }
    this.test = null; this.map.setTest(null); setText($('testNow'), '');
    if (this.view) $('testBtn').disabled = !!this.view.state.calib?.running;
  }
}
