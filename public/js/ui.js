// The page around the app: theme, popovers, phone tabs, first steps, cover art, QR code.
const $ = id => document.getElementById(id);
const root = document.documentElement;
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const watch = (node, cb, opts = { childList: true, characterData: true, subtree: true }) => { new MutationObserver(cb).observe(node, opts); cb(); };
const calm = matchMedia('(prefers-reduced-motion: reduce)');

/* ---------- theme ---------- */
const night = matchMedia('(prefers-color-scheme: dark)');
let choice = store.get('roomsync.theme');
if (choice !== 'light' && choice !== 'dark') choice = 'auto';
function applyTheme() {
  const theme = choice === 'auto' ? (night.matches ? 'dark' : 'light') : choice, changed = root.dataset.theme !== theme;
  root.dataset.theme = theme;
  document.querySelector('meta[name=theme-color]').content = getComputedStyle(root).getPropertyValue('--bg').trim();
  $('themeIcon').setAttribute('href', '#i-' + choice);
  $('themeBtn').setAttribute('aria-label', `Colour theme: ${choice}`);
  for (const r of document.querySelectorAll('input[name=theme]')) r.checked = r.value === choice;
  if (changed) dispatchEvent(new CustomEvent('themechange', { detail: { theme } }));
}
$('themes').addEventListener('change', e => { choice = e.target.value; store.set('roomsync.theme', choice); applyTheme(); });
night.addEventListener('change', applyTheme);
addEventListener('storage', e => { if (e.key === 'roomsync.theme') { choice = ['light', 'dark'].includes(e.newValue) ? e.newValue : 'auto'; applyTheme(); } });
applyTheme();

/* ---------- popovers ---------- */
let openPop = null; // {pop, btn}
function closePop(focus = false) {
  if (!openPop) return;
  const { pop, btn } = openPop; openPop = null;
  pop.hidden = true; btn.setAttribute('aria-expanded', 'false');
  if (focus) btn.focus();
}
function showPop(btn) {
  const pop = $(btn.dataset.pop), same = openPop?.pop === pop;
  closePop(); if (same) return;
  pop.hidden = false; btn.setAttribute('aria-expanded', 'true'); openPop = { pop, btn };
}
for (const b of document.querySelectorAll('[data-pop]')) { b.setAttribute('aria-expanded', 'false'); b.setAttribute('aria-controls', b.dataset.pop); b.addEventListener('click', () => showPop(b)); }
for (const b of document.querySelectorAll('[data-open]')) b.addEventListener('click', e => { e.stopPropagation(); $(b.dataset.open).focus(); showPop($(b.dataset.open)); });
addEventListener('pointerdown', e => { if (openPop && !openPop.pop.contains(e.target) && !openPop.btn.contains(e.target)) closePop(); }, true);
addEventListener('focusin', e => { if (openPop && !openPop.pop.contains(e.target) && !openPop.btn.contains(e.target)) closePop(); });
addEventListener('keydown', e => { if (e.key === 'Escape' && openPop) { e.preventDefault(); closePop(true); } });

/* ---------- phone tabs ---------- */
function showTab(tab) {
  $('app').dataset.tab = tab;
  for (const b of $('tabs').children) if (b.dataset.tab === tab) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
  scrollTo(0, 0);
}
$('tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) showTab(b.dataset.tab); });

/* ---------- first steps ---------- */
const STEPS = ['add', 'place', 'tune', 'play'];
let done = new Set(); try { done = new Set(JSON.parse(store.get('roomsync.guide.done')) || []); } catch { /* starts empty */ }
let away = store.get('roomsync.guide') === 'off', leaving = 0;
function hideGuide() { away = true; store.set('roomsync.guide', 'off'); $('guide').hidden = true; }
function renderGuide() {
  $('guide').hidden = away;
  if (away) return;
  const next = STEPS.find(s => !done.has(s));
  for (const li of $('guide').querySelectorAll('li')) {
    const ok = done.has(li.dataset.step);
    li.classList.toggle('done', ok); li.classList.toggle('next', li.dataset.step === next);
    const text = li.querySelector('.step-text').textContent;
    li.firstElementChild.setAttribute('aria-label', ok ? `${text}, done` : text);
  }
  if (!next && !leaving) leaving = setTimeout(hideGuide, 5000);
}
function tick(step) { if (done.has(step)) return; done.add(step); store.set('roomsync.guide.done', JSON.stringify([...done])); renderGuide(); }
$('guideClose').onclick = hideGuide;
$('guide').querySelector('ol').addEventListener('click', e => {
  const step = e.target.closest('li')?.dataset.step;
  if (step === 'add') { $('inviteBtn').focus(); if (openPop?.btn !== $('inviteBtn')) showPop($('inviteBtn')); }
  if (step === 'place') { showTab('map'); $('map').scrollIntoView({ block: 'nearest' }); $('map').querySelector('.token')?.focus(); }
  if (step === 'tune') { showTab('devices'); if ($('calToggle').getAttribute('aria-expanded') !== 'true') $('calToggle').click(); $('calToggle').scrollIntoView({ block: 'nearest' }); $('calToggle').focus(); }
  if (step === 'play') { showTab('play'); ($('app').dataset.scene === 'movie' ? $('mvAdd') : $('spStart').disabled ? $('playBtn') : $('spStart')).focus(); }
});
// Where the host puts a new device, as fractions of the room (SPOTS in lib/room.js).
const SPOTS = [[.5, .15], [.18, .8], [.82, .8], [.12, .2], [.88, .2], [.5, .92], [.08, .5], [.92, .5]];
const moved = (d, room) => !SPOTS.some(([x, y]) => Math.abs(d.x - x * room.w) < .02 && Math.abs(d.y - y * room.h) < .02);

/* ---------- state ---------- */
const TUNE_LEAD = $('calHead').textContent;
let resultKey = null;
const put = (n, s) => { if (n.textContent !== s) n.textContent = s; };
function onState(s) {
  if (!s) return;
  const running = !!s.calib?.running, last = s.calib?.last;
  root.dataset.tuning = running;
  if ((s.devices || []).filter(d => d.online).length > 1) tick('add');
  if (s.room && (s.devices || []).filter(d => moved(d, s.room)).length > 1) tick('place');
  if (last?.ok) { tick('tune'); tick('place'); } // tuning also finds the places
  if (root.dataset.playing === 'true') tick('play');
  const head = running ? 'Listening. Keep the room quiet.' : last ? (last.ok ? 'The room is in tune.' : 'Tuning did not work.') : '';
  put($('calHead'), head || TUNE_LEAD);
  $('calHead').dataset.result = running ? 'busy' : last ? (last.ok ? 'ok' : 'bad') : '';
  $('earHead').hidden = !head; put($('earHead'), head); $('earHead').dataset.result = $('calHead').dataset.result;
  document.querySelector('.calib').classList.toggle('tuned', !running && !!last?.ok);
  labelTune();
  const key = last ? `${last.when}|${last.ok}` : '';
  if (key !== resultKey) { resultKey = key; if (last && !last.ok) $('calMore').open = true; } // say why it failed
}
const labelTune = () => put($('calToggle'), $('calToggle').getAttribute('aria-expanded') === 'true' ? 'Close' : document.querySelector('.calib').classList.contains('tuned') ? 'Tune again' : 'Tune the room');
watch($('calToggle'), labelTune, { attributes: true, attributeFilter: ['aria-expanded'] });
watch($('muteBtn'), () => { $('muteBtn').title = $('muteBtn').getAttribute('aria-pressed') === 'true' ? 'This device is muted. Click to hear it again' : 'Mute this device'; }, { attributes: true, attributeFilter: ['aria-pressed'] });
addEventListener('roomsync:state', e => onState(e.detail));
renderGuide();

/* ---------- cover art: two sources of sound, and the pattern where their rings cross ---------- */
const INKS = [['#12343b', '#f6b04a', '#e8785a'], ['#3b1f2b', '#f3a27a', '#f7d08a'], ['#1f3a2d', '#cfe0a4', '#f4c95d'], ['#1d3049', '#8fd0d8', '#f6e3b4'], ['#4a2a18', '#f7b267', '#f4e1c1'], ['#0f3d3e', '#e9e3c9', '#ff9d6c']];
const cover = $('cover'), pen = cover.getContext('2d'), sheet = document.createElement('canvas'), ink = sheet.getContext('2d');
sheet.width = cover.width; sheet.height = cover.height;
let look = null, phase = 0, lastFrame = 0, frame = 0;
function lookFor(text) {
  let h = 2166136261; for (const c of text) h = Math.imul(h ^ c.codePointAt(0), 16777619) >>> 0;
  const r = () => { h = Math.imul(h ^ h >>> 15, 2246822519) >>> 0; h = Math.imul(h ^ h >>> 13, 3266489917) >>> 0; return (h ^= h >>> 16) / 2 ** 32 % 1 + (h < 0 ? 1 : 0); };
  const a = r() * Math.PI * 2, gap = .2 + r() * .2, cx = .5 + (r() - .5) * .3, cy = .5 + (r() - .5) * .3;
  return { inks: INKS[Math.floor(r() * INKS.length)], pitch: .085 + r() * .05, at: [[cx + Math.cos(a) * gap, cy + Math.sin(a) * gap], [cx - Math.cos(a) * gap, cy - Math.sin(a) * gap]] };
}
function drawCover() {
  const S = cover.width, { inks, pitch, at } = look, step = pitch * S;
  ink.globalCompositeOperation = 'source-over'; ink.clearRect(0, 0, S, S);
  at.forEach(([x, y], i) => {
    ink.globalCompositeOperation = i ? 'xor' : 'source-over';
    ink.beginPath(); ink.lineWidth = step / 2;
    for (let r = phase * step; r < S * 1.5; r += step) { ink.moveTo(x * S + r, y * S); ink.arc(x * S, y * S, r, 0, Math.PI * 2); }
    ink.stroke();
  });
  ink.globalCompositeOperation = 'source-in';
  const g = ink.createLinearGradient(at[0][0] * S, at[0][1] * S, at[1][0] * S, at[1][1] * S);
  g.addColorStop(0, inks[1]); g.addColorStop(1, inks[2]); ink.fillStyle = g; ink.fillRect(0, 0, S, S);
  pen.fillStyle = inks[0]; pen.fillRect(0, 0, S, S); pen.drawImage(sheet, 0, 0);
}
const moving = () => root.dataset.playing === 'true' && !calm.matches && !document.hidden && cover.offsetParent;
function animate(t) {
  frame = 0;
  if (!moving()) return;
  if (t - lastFrame > 40) { phase = (phase + Math.min(100, t - lastFrame) / 5000) % 1; lastFrame = t; drawCover(); }
  frame = requestAnimationFrame(animate);
}
const wakeCover = () => { if (!frame && moving()) { lastFrame = performance.now(); frame = requestAnimationFrame(animate); } };
watch($('spOn'), () => { const s = $('spOn').hidden ? 'RoomSync' : `${$('spTitle').textContent}|${$('spArtist').textContent}`; if (look?.of !== s) { look = { ...lookFor(s), of: s }; drawCover(); } }, { childList: true, characterData: true, subtree: true, attributes: true });
watch(root, wakeCover, { attributes: true, attributeFilter: ['data-playing'] });
watch($('partyPanel'), wakeCover, { attributes: true, attributeFilter: ['hidden'] });
document.addEventListener('visibilitychange', wakeCover);

/* ---------- QR code: byte mode, versions 1 to 6, error correction M ---------- */
const QR = [null, [16, 10, 1], [28, 16, 1], [44, 26, 1], [32, 18, 2], [43, 24, 2], [27, 16, 4]]; // [data per block, check per block, blocks]
export function qrMatrix(text) {
  const bytes = new TextEncoder().encode(text), v = QR.findIndex(q => q && q[0] * q[2] >= bytes.length + 2);
  if (v < 0) return null;
  const [perData, perEc, blocks] = QR[v], total = perData * blocks, n = 17 + 4 * v;
  // data: mode 0100, 8 bit length, bytes, stop, padding
  const data = new Uint8Array(total); let bit = 0;
  const add = (val, len) => { for (let i = len - 1; i >= 0; i--, bit++) data[bit >> 3] |= (val >> i & 1) << (7 - (bit & 7)); };
  add(4, 4); add(bytes.length, 8); for (const b of bytes) add(b, 8);
  for (let i = bytes.length + 2, k = 0; i < total; i++, k++) data[i] = k % 2 ? 0x11 : 0xEC;
  // Reed-Solomon over GF(256)
  const mul = (a, b) => { let r = 0; for (; b; b >>= 1) { if (b & 1) r ^= a; a = a << 1 ^ (a & 128 ? 0x11D : 0); } return r; };
  let gen = [1]; for (let i = 0, x = 1; i < perEc; i++, x = mul(x, 2)) { const next = [...gen, 0]; gen.forEach((c, j) => { next[j + 1] ^= mul(c, x); }); gen = next; }
  const parts = [...Array(blocks)].map((_, b) => {
    const d = data.slice(b * perData, (b + 1) * perData), rest = [...d, ...Array(perEc).fill(0)];
    for (let i = 0; i < perData; i++) { const f = rest[i]; if (f) gen.forEach((c, j) => { rest[i + j] ^= mul(c, f); }); }
    return { d, ec: rest.slice(perData) };
  });
  const stream = [];
  for (let i = 0; i < perData; i++) for (const p of parts) stream.push(p.d[i]);
  for (let i = 0; i < perEc; i++) for (const p of parts) stream.push(p.ec[i]);
  // fixed patterns
  const m = [...Array(n)].map(() => Array(n).fill(null)), fixed = [...Array(n)].map(() => Array(n).fill(false));
  const set = (x, y, on) => { if (x >= 0 && y >= 0 && x < n && y < n) { m[y][x] = !!on; fixed[y][x] = true; } };
  for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]]) for (let y = -4; y <= 4; y++) for (let x = -4; x <= 4; x++) { const r = Math.max(Math.abs(x), Math.abs(y)); set(cx + x, cy + y, r !== 2 && r !== 4); }
  if (v > 1) for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) set(n - 7 + x, n - 7 + y, Math.max(Math.abs(x), Math.abs(y)) !== 1);
  for (let i = 8; i < n - 8; i++) { set(i, 6, i % 2 === 0); set(6, i, i % 2 === 0); }
  const format = mask => {
    let rem = mask; for (let i = 0; i < 10; i++) rem = rem << 1 ^ (rem >> 9) * 0x537; // level M = 00
    const f = (mask << 10 | rem) ^ 0x5412, b = i => f >> i & 1;
    for (let i = 0; i < 6; i++) set(8, i, b(i));
    set(8, 7, b(6)); set(8, 8, b(7)); set(7, 8, b(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, b(i));
    for (let i = 0; i < 8; i++) set(n - 1 - i, 8, b(i));
    for (let i = 8; i < 15; i++) set(8, n - 15 + i, b(i));
    set(8, n - 8, true);
  };
  format(0);
  let k = 0;
  for (let right = n - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    const up = (right + 1 & 2) === 0;
    for (let i = 0; i < n; i++) for (const x of [right, right - 1]) { const y = up ? n - 1 - i : i; if (!fixed[y][x]) { m[y][x] = !!(stream[k >> 3] >> (7 - (k & 7)) & 1); k++; } }
  }
  const MASKS = [(x, y) => (x + y) % 2, (x, y) => y % 2, x => x % 3, (x, y) => (x + y) % 3, (x, y) => ((x / 3 | 0) + (y / 2 | 0)) % 2, (x, y) => x * y % 2 + x * y % 3, (x, y) => (x * y % 2 + x * y % 3) % 2, (x, y) => ((x + y) % 2 + x * y % 3) % 2];
  const flip = i => { for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!fixed[y][x] && MASKS[i](x, y) === 0) m[y][x] = !m[y][x]; };
  const penalty = () => {
    let p = 0, dark = 0;
    for (const g of [(a, b) => m[a][b], (a, b) => m[b][a]]) for (let a = 0; a < n; a++) {
      let run = 0, row = '';
      for (let b = 0; b < n; b++) { run = b && g(a, b) === g(a, b - 1) ? run + 1 : 1; if (run === 5) p += 3; else if (run > 5) p++; row += +g(a, b); }
      for (let i = 0; i + 11 <= n; i++) { const w = row.slice(i, i + 11); if (w === '10111010000' || w === '00001011101') p += 40; }
    }
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { dark += m[y][x]; if (x && y && m[y][x] === m[y - 1][x] && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x - 1]) p += 3; }
    return p + Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
  };
  let best = 0, low = Infinity;
  for (let i = 0; i < 8; i++) { flip(i); format(i); const p = penalty(); if (p < low) { low = p; best = i; } flip(i); }
  flip(best); format(best);
  return m;
}
watch($('urls'), () => {
  const url = $('urls').querySelector('code')?.textContent.trim(), c = $('qr'), m = url && qrMatrix(url);
  c.hidden = !m; if (!m || c.dataset.url === url) return;
  c.dataset.url = url;
  const n = m.length, px = 8, edge = 4; c.width = c.height = (n + edge * 2) * px;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#0e1b20';
  m.forEach((row, y) => row.forEach((on, x) => { if (on) g.fillRect((x + edge) * px, (y + edge) * px, px, px); }));
});
