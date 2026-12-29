'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Announcer, fingerprint } = require('../lib/announce');
const { ensureCert } = require('../lib/cert');
const { sameOrigin } = require('../lib/http');

test('announces port and certificate, again after a change or a crash, and stops', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-ann-'));
  const { cert } = await ensureCert(dir);
  const runs = [];
  const a = new Announcer({ name: () => "Zare's MacBook", retryMs: 5, run: (cmd, args) => { const c = new EventEmitter(); c.kill = () => { c.killed = true; }; runs.push({ cmd, args, c }); return c; } });
  a.start({ port: 8443, cert });
  assert.deepEqual(runs[0].args, ['-R', "Zare's MacBook", '_roomsync._tcp', 'local', '8443', 'v=1', `fp=${fingerprint(cert)}`]);
  assert.match(fingerprint(cert), /^[0-9a-f]{64}$/);
  a.start({ port: 8443, cert }); assert.equal(runs.length, 1);
  runs[0].c.emit('exit', 1); await new Promise((r) => { setTimeout(r, 30); });
  assert.equal(runs.length, 2);
  a.start({ port: 9000, cert }); assert.ok(runs[1].c.killed); assert.equal(runs.length, 3);
  a.stop(); assert.ok(runs[2].c.killed);
  runs[2].c.emit('exit', 0); await new Promise((r) => { setTimeout(r, 30); });
  assert.equal(runs.length, 3);
  fs.rmSync(dir, { recursive: true });
});

test('the phone tunnel is the only http origin that is accepted', () => {
  const ok = (origin, host) => sameOrigin({ headers: { origin, host } });
  assert.ok(ok('http://localhost:47811', 'localhost:47811'));
  assert.ok(ok('https://192.168.1.5:8443', '192.168.1.5:8443'));
  assert.ok(!ok('http://localhost:3000', 'localhost:47811'));
  assert.ok(!ok('http://evil.example', 'evil.example'));
  assert.ok(!ok('http://192.168.1.5:8443', '192.168.1.5:8443'));
  assert.ok(!ok(undefined, 'localhost:47811'));
});

test('a page on our own port over plain http is still refused', () => {
  assert.ok(!sameOrigin({ headers: { origin: 'http://localhost:8443', host: 'localhost:8443' }, socket: { localPort: 8443 } }));
  assert.ok(sameOrigin({ headers: { origin: 'http://localhost:47811', host: 'localhost:47811' }, socket: { localPort: 8443 } }));
});
