'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const INSTALLER = path.join(ROOT, 'mac', 'Install on Mac.command');
const temp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-mac-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 })); return d; };

/** server.js as the Mac app starts it. */
function asApp(t, dir, port = 0) {
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, ROOMSYNC_APP: '1', ROOMSYNC_LOOP: '1', PORT: String(port), HTTP_PORT: '0', DATA_DIR: path.join(dir, 'd'), MUSIC_DIR: path.join(dir, 'm'), MOVIES_DIR: path.join(dir, 'v') } });
  t.after(() => child.kill('SIGKILL'));
  const said = [];
  let rest = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { const lines = (rest + d).split('\n'); rest = lines.pop(); said.push(...lines.map((l) => JSON.parse(l))); });
  const ended = new Promise((r) => { child.on('exit', (code) => r(code)); });
  const heard = async (type) => { for (let i = 0; i < 400; i++) { const m = said.find((x) => x.t === type); if (m) return m; await new Promise((r) => { setTimeout(r, 50); }); } throw new Error(`no "${type}": ${JSON.stringify(said)}`); };
  return { child, said, ended, heard };
}

test('the app hears in JSON where the server is and who is there; the server ends with the app', async (t) => {
  const s = asApp(t, temp(t)), run = await s.heard('running');
  assert.match(run.url, /^https:\/\/localhost:\d+$/);
  assert.equal(run.url, `https://localhost:${run.port}`);
  assert.match(run.fp, /^[0-9a-f]{64}$/);
  assert.ok(Array.isArray(run.urls));
  assert.deepEqual(await s.heard('room'), { t: 'room', n: 0, here: false, updated: false });
  // Another RoomSync asks whose room this is, where announcements do not get through.
  const about = await new Promise((r, j) => { require('https').get(`${run.url}/about`, { rejectUnauthorized: false }, (res) => { let b = ''; res.on('data', (d) => { b += d; }).on('end', () => r(JSON.parse(b))); }).on('error', j); });
  assert.equal(about.app, 'roomsync'); assert.ok(about.name); assert.equal(about.phone, false);
  const { WebSocket } = require('ws');
  const ws = new WebSocket(`wss://localhost:${run.port}/ws`, { rejectUnauthorized: false, origin: run.url });
  await new Promise((r) => { ws.on('open', r); });
  ws.send(JSON.stringify({ t: 'hello', id: 'page', name: 'This Mac', browser: 'b1' }));
  for (let i = 0; i < 60 && !s.said.some((m) => m.t === 'room' && m.here); i++) await new Promise((r) => { setTimeout(r, 50); });
  assert.deepEqual(s.said.filter((m) => m.t === 'room').at(-1), { t: 'room', n: 0, here: true, updated: false });
  ws.on('error', () => {});
  s.child.stdin.end(); // the app is gone
  assert.equal(await s.ended, 0);
});

test('a port that is taken is reported, not printed', async (t) => {
  const blocker = net.createServer();
  await new Promise((r) => { blocker.listen(0, r); });
  t.after(() => blocker.close());
  const s = asApp(t, temp(t), blocker.address().port);
  assert.equal((await s.heard('error')).code, 'EADDRINUSE');
  assert.equal(await s.ended, 1);
});

// ---------- the installer, with stand-ins for the tools of macOS ----------

function fakeMac(t, { system = '15.5', tools = true, identity = true, nodeOk = true, blocked = [], arch = 'arm64' } = {}) {
  const dir = temp(t), bin = path.join(dir, 'bin'), root = path.join(dir, 'My RoomSync "x"'), apps = path.join(dir, 'Applications');
  for (const d of [bin, apps, path.join(root, 'mac'), path.join(root, 'node_modules', 'ws'), path.join(dir, 'home')]) fs.mkdirSync(d, { recursive: true });
  for (const f of ['RoomSync.m', 'Info.plist', 'RoomSync.icns', 'Install on Mac.command']) fs.copyFileSync(path.join(ROOT, 'mac', f), path.join(root, 'mac', f));
  const node = path.join(dir, 'fake-node');
  fs.writeFileSync(node, 'pretend this is Node.js');
  const sha = crypto.createHash('sha256').update(fs.readFileSync(node)).digest('hex');
  const script = path.join(root, 'mac', 'Install on Mac.command');
  fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace(/^(NODE_SHA_\w+)=.*$/gm, `$1=${nodeOk ? sha : 'f'.repeat(64)}`));
  const calls = path.join(dir, 'calls');
  const put = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\nprintf '%s\\n' "${name} $*" >>'${calls}'\n${body}\n`, { mode: 0o755 });
  put('uname', `[ "$1" = -m ] && echo ${arch} || echo Darwin`);
  put('sw_vers', `echo ${system}`);
  put('xcode-select', tools ? 'echo /tools' : '[ "$1" = --install ]');
  put('xcrun', `case "$*" in *--find*) echo '${bin}/clang';; *) echo /sdk;; esac`);
  put('clang', 'while [ $# -gt 0 ]; do [ "$1" = -o ] && echo app >"$2"; shift; done');
  put('shasum', 'shift 2; sha256sum "$@"');
  put('curl', `for a; do u="$a"; done\n${blocked.map((b) => `case "$u" in *${b}*) exit 22;; esac`).join('\n')}\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && echo "$u" >"$2"; shift; done`);
  put('tar', `while [ $# -gt 0 ]; do [ "$1" = -C ] && { mkdir -p "$2/$(dirname "$3")"; cp '${node}' "$2/$3"; }; shift; done`);
  put('plutil', 'printf "%s=%s\\n" "$2" "$4" >>"$5"');
  put('xattr', '');
  put('security', identity ? `echo '  1) ABCDEF "Apple Development: me@example.com (TEAM)"'` : 'echo "0 valid identities found"');
  put('codesign', '');
  put('pgrep', 'exit 1');
  put('ditto', 'cp -R "$1" "$2"');
  put('open', '');
  put('node', 'echo 0');
  const run = () => {
    const r = spawnSync('bash', [script], { input: '\n', encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: path.join(dir, 'home'), TMPDIR: dir, ROOMSYNC_APPS: apps } });
    return { ...r, calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '', log: fs.readFileSync(path.join(root, 'data', 'mac-install.log'), 'utf8') };
  };
  return { dir, root, app: path.join(apps, 'RoomSync.app'), run };
}

test('installer: builds, signs with the own certificate, installs and opens; the second time it downloads nothing', (t) => {
  const mac = fakeMac(t), r = mac.run();
  assert.equal(r.status, 0, r.stdout + r.log);
  assert.match(r.stdout, /DONE: RoomSync is an app now/);
  assert.match(r.calls, /curl .*https:\/\/nodejs\.org\/dist\/v24\.\d+\.\d+\/node-v24\.\d+\.\d+-darwin-arm64\.tar\.gz/);
  assert.match(r.calls, /codesign --force --timestamp=none -s ABCDEF/);
  assert.ok(r.calls.includes(`open ${mac.app}`));
  assert.equal(fs.readFileSync(path.join(mac.app, 'Contents/Helpers/node'), 'utf8'), 'pretend this is Node.js');
  assert.ok(fs.readFileSync(path.join(mac.app, 'Contents/Info.plist'), 'utf8').includes(`RSFolder=${mac.root}\n`));
  for (const f of ['Contents/MacOS/RoomSync', 'Contents/Resources/RoomSync.icns']) assert.ok(fs.existsSync(path.join(mac.app, f)), f);
  assert.ok(!r.log.includes('me@example.com'));
  const again = mac.run();
  assert.equal(again.status, 0);
  assert.equal(again.calls.match(/^curl /gm).length, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(mac.app)), ['RoomSync.app']);
});

test('installer: the second address when the first is closed, never a wrong file', (t) => {
  const a = fakeMac(t, { blocked: ['nodejs.org'], arch: 'x86_64', identity: false }), r = a.run();
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.calls, /registry\.npmjs\.org\/node-darwin-x64/);
  assert.match(r.calls, /codesign --force -s - /);
  assert.match(r.stdout, /Signed for this Mac only/);
  const wrong = fakeMac(t, { nodeOk: false }), b = wrong.run();
  assert.match(b.stdout, /not the expected program/);
  // Then the Node.js of this computer, if it has one.
  assert.match(b.stdout, b.status ? /could not be downloaded/ : /uses the Node\.js that is on this Mac/);
  assert.ok(!fs.existsSync(path.join(wrong.app, 'Contents/Helpers/node')));
});

test('installer: says what is missing', (t) => {
  const old = fakeMac(t, { system: '12.7' }).run();
  assert.equal(old.status, 1); assert.match(old.stdout, /needs macOS 13 or newer/);
  const bare = fakeMac(t, { tools: false }).run();
  assert.equal(bare.status, 1); assert.match(bare.stdout, /command line tools are missing/);
  assert.match(bare.calls, /xcode-select --install/);
});

test('the app: asks for what it uses, and keeps to the words of the server', () => {
  const plist = fs.readFileSync(path.join(ROOT, 'mac/Info.plist'), 'utf8'), code = fs.readFileSync(path.join(ROOT, 'mac/RoomSync.m'), 'utf8');
  for (const k of ['NSAppleEventsUsageDescription', 'NSLocalNetworkUsageDescription', 'NSBonjourServices', 'NSDesktopFolderUsageDescription', 'RSFolder', 'RSNode']) assert.ok(plist.includes(`<key>${k}</key>`), k);
  assert.ok(plist.includes('<string>_roomsync._tcp</string>') && code.includes('"_roomsync._tcp"'));
  for (const w of ['running', 'room', 'error', 'log', 'updated', 'here', 'urls', 'fp', 'EADDRINUSE']) assert.ok(code.includes(`@"${w}"`), w);
  assert.ok(code.includes('code == 75'));
  assert.equal(spawnSync('bash', ['-n', INSTALLER]).status, 0);
});
