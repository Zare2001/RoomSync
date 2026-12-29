'use strict';
// The server as the iPhone app runs it: no other programs, no JIT, commands through pipes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { WebSocket } = require('ws');
const { makeCert } = require('../lib/x509');

const ROOT = path.join(__dirname, '..');

function engine(t, ports) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-phone-'));
  // Like on the phone: the platform is ios, and starting another program fails.
  const pre = path.join(dir, 'pre.js');
  fs.writeFileSync(pre, `Object.defineProperty(process,'platform',{value:'ios'});const os=require('os');const real=os.networkInterfaces;
    os.networkInterfaces=()=>({lo0:real().lo||[],en0:[{address:'192.0.2.7',family:'IPv4',internal:false}],pdp_ip0:[{address:'10.9.8.7',family:'IPv4',internal:false}],bridge100:[{address:'172.20.10.1',family:'IPv4',internal:false}]});
    const cp=require('child_process');for(const f of ['spawn','exec','execFile','spawnSync','execSync','execFileSync','fork'])cp[f]=()=>{throw Object.assign(new Error('not on iOS'),{code:'EPERM'})};
    process.exit=()=>{throw new Error('process.exit would end the app')};`);
  const child = spawn(process.execPath, ['--jitless', '-r', pre, path.join(ROOT, 'phone-host.js'), '--in=3', '--out=4', `--data=${path.join(dir, 'data')}`, `--music=${path.join(dir, 'music')}`, '--name=Test'],
    { stdio: ['ignore', 'inherit', 'ignore', 'pipe', 'pipe'], env: { ...process.env, ROOMSYNC_PORTS: ports.join(',') } });
  const got = [];
  const waiting = [];
  let rest = '';
  child.stdio[4].on('data', (d) => {
    const lines = (rest + d).split('\n'); rest = lines.pop();
    for (const l of lines) { got.push(JSON.parse(l)); for (const w of [...waiting]) w(); }
  });
  let from = 0;
  const next = (type, ms = 20000) => new Promise((resolve, reject) => {
    const look = () => {
      const i = got.findIndex((m, k) => k >= from && m.t === type);
      if (i < 0) return;
      from = i + 1; clearTimeout(timer); waiting.splice(waiting.indexOf(look), 1); resolve(got[i]);
    };
    const timer = setTimeout(() => { waiting.splice(waiting.indexOf(look), 1); reject(new Error(`no ${type}; got ${JSON.stringify(got.slice(-6))}`)); }, ms);
    waiting.push(look); look();
  });
  t.after(() => { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, got, next, send: (m) => child.stdio[3].write(typeof m === 'string' ? m : `${JSON.stringify(m)}\n`), child };
}

const free = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => r(port)); }); });
const peer = (port) => new Promise((resolve, reject) => {
  const s = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => { const c = s.getPeerX509Certificate(); s.destroy(); resolve(c); });
  s.on('error', reject);
});

test('the certificate made without openssl is a proper one', async () => {
  const { cert, key } = await makeCert({ dns: ['localhost'], ips: ['127.0.0.1', '192.168.1.20'], days: 397 });
  const c = new crypto.X509Certificate(cert);
  assert.ok(c.verify(c.publicKey));
  assert.ok(c.checkPrivateKey(crypto.createPrivateKey(key)));
  assert.equal(c.subjectAltName, 'DNS:localhost, IP Address:127.0.0.1, IP Address:192.168.1.20');
  assert.equal(c.ca, false);
  assert.deepEqual(c.keyUsage, ['1.3.6.1.5.5.7.3.1']);
  assert.ok(Date.parse(c.validFrom) < Date.now() && Date.parse(c.validTo) - Date.parse(c.validFrom) <= 398 * 86400e3);
  assert.equal(c.checkIP('192.168.1.20'), '192.168.1.20');
});

test('hosts like on an iPhone: start, join, wake, stop, start again', async (t) => {
  const [busy, port] = [await free(), await free()];
  const blocker = net.createServer().listen(busy);
  await new Promise((r) => { blocker.once('listening', r); });
  t.after(() => blocker.close());
  const e = engine(t, [busy, port]);
  await e.next('ready');
  e.send('{"t":"sta'); e.send('rt"}\nnonsense\n{"t":"toString"}\n');
  const run = await e.next('running');
  assert.equal(run.port, port);
  assert.deepEqual(run.urls, [`https://192.0.2.7:${port}`, `https://172.20.10.1:${port}`]); // Wi-Fi and hotspot, not the mobile network
  const cert = await peer(port);
  assert.equal(cert.fingerprint256.replace(/:/g, '').toLowerCase(), run.fp);
  assert.match(cert.subjectAltName, /192\.0\.2\.7/);

  // The phone's own page comes through the tunnel, from http://localhost:47811.
  const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { rejectUnauthorized: false, headers: { Host: 'localhost:47811', Origin: 'http://localhost:47811' } });
  const welcome = await new Promise((resolve, reject) => {
    ws.on('error', reject);
    ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', name: 'Me', role: 'remote', browser: 'b1' })));
    ws.on('message', (d) => { const m = JSON.parse(d); if (m.t === 'welcome') resolve(m); });
  });
  assert.deepEqual(welcome.state.host, { platform: 'phone', movies: false, spotifyApp: false });
  const closed = new Promise((r) => { ws.on('close', r); });

  e.send({ t: 'wake' });
  assert.equal((await e.next('running')).fp, run.fp);
  assert.equal(ws.readyState, WebSocket.OPEN); // nothing was wrong, so nobody is thrown out
  // The built-in tracks arrive later, made beside the server.
  for (let i = 0; i < 150 && !fs.existsSync(path.join(e.dir, 'music', 'Demo loop.wav')); i++) await new Promise((r) => { setTimeout(r, 200); });
  assert.ok(fs.existsSync(path.join(e.dir, 'music', 'Demo loop.wav')));

  e.send({ t: 'stop' }); await e.next('stopped'); await closed;
  await assert.rejects(peer(port));
  e.send({ t: 'start' });
  assert.equal((await e.next('running')).port, port);
  assert.ok(!e.got.some((m) => m.t === 'error' || /Unexpected/.test(m.line || '')), JSON.stringify(e.got.filter((m) => m.t === 'log')));
});
