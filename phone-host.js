'use strict';
// RoomSync's server inside the iPhone app. The app starts this file once and talks to it in lines of JSON through two
// pipes; see README, "The iPhone as host". Never call process.exit here: it would end the whole app.
const fs = require('fs');
const net = require('net');
const path = require('path');
const tls = require('tls');
const { Worker, isMainThread, workerData } = require('worker_threads');

if (!isMainThread) {
  // The two built-in tracks take a phone some seconds of calculating, which must not hold up the room.
  require('./lib/wavgen').ensureBuiltins(workerData.musicDir);
} else main();

function main() {
  const arg = Object.fromEntries(process.argv.slice(2).map((a) => {
    const m = /^--([a-z]+)=(.*)$/s.exec(a);
    return m ? [m[1], m[2]] : [a, ''];
  }));
  const out = new net.Socket({ fd: Number(arg.out), readable: false, writable: true });
  const tell = (msg) => { try { out.write(`${JSON.stringify(msg)}\n`); } catch { /* the app is gone */ } };
  out.on('error', () => {});
  const text = (parts) => parts.map((p) => (p instanceof Error ? p.stack : typeof p === 'string' ? p : JSON.stringify(p))).join(' ').trim();
  for (const f of ['log', 'info', 'warn', 'error']) console[f] = (...parts) => { const line = text(parts); if (line) tell({ t: 'log', line: line.slice(0, 2000) }); };
  process.on('uncaughtException', (e) => console.error('Unexpected:', e));
  process.on('unhandledRejection', (e) => console.error('Unexpected:', e));

  const { start } = require('./server');
  const { fingerprint } = require('./lib/announce');
  const PORTS = (process.env.ROOMSYNC_PORTS || '8443,8444,8445,8446,8447,8448,8449').split(',').map(Number);
  let app = null;
  let port = PORTS[0];
  let clients = -1;

  const running = () => tell({ t: 'running', port: app.port, fp: fingerprint(app.cert()), urls: app.urls() });

  function countClients() {
    const n = app ? app.room.online().filter((d) => d.client?.machine !== 'self').length : 0;
    if (n !== clients) tell({ t: 'clients', n: clients = n });
  }
  setInterval(countClients, 1000);

  function builtins(musicDir) {
    fs.mkdirSync(musicDir, { recursive: true });
    if (['Click test.wav', 'Demo loop.wav'].every((f) => fs.existsSync(path.join(musicDir, f)))) return;
    new Worker(__filename, { workerData: { musicDir }, argv: [], execArgv: [] }).on('error', (e) => console.error('No built-in tracks:', e));
  }

  async function open() {
    if (app) { running(); return; }
    // The port of last time first: the laptops still have that address open.
    for (const p of [port, ...PORTS.filter((x) => x !== port)]) {
      try {
        const opened = await start({
          port: p, httpPort: null, dataDir: arg.data, musicDir: arg.music, movieTools: null, openssl: false, makeBuiltins: builtins,
          host: { platform: 'phone' }, name: arg.name || 'iPhone', live: { appSupported: false, log: diary(path.join(arg.data, 'diag.log')) },
          roomOptions: { onePerMachine: process.env.ALLOW_SAME_MACHINE !== '1' }, onAddress: () => app && running(),
        });
        app = opened;
        port = p;
        running();
        return;
      } catch (e) {
        if (e.code === 'EADDRINUSE') continue;
        console.error('Could not start:', e);
        tell({ t: 'error', code: String(e.code || 'start'), message: e.code === 'ENOSPC' ? 'This iPhone is full. Make some space and try again.' : 'Hosting did not start. Try again, or restart the app.' });
        return;
      }
    }
    tell({ t: 'error', code: 'EADDRINUSE', message: 'Another app on this iPhone is in the way. Restart the iPhone and try again.' });
  }

  async function shut() {
    const old = app;
    app = null;
    await old?.close().catch((e) => console.error('While stopping:', e));
    tell({ t: 'stopped' });
    countClients();
  }

  async function wake() {
    if (!app) { tell({ t: 'stopped' }); return; }
    if (!(await answers(app.port))) {
      console.log('The port was gone; opening it again.');
      try { await app.reopen(); } catch (e) {
        console.error('Could not open the port again:', e);
        await shut();
        await open();
        return;
      }
    }
    await app.refreshCert().catch((e) => console.error('Certificate:', e)); // perhaps another Wi-Fi by now
    running();
  }

  // One after the other, whatever the app asks for in between.
  let queue = Promise.resolve();
  const commands = { start: open, stop: shut, wake };
  const input = new net.Socket({ fd: Number(arg.in), readable: true, writable: false });
  let rest = '';
  input.setEncoding('utf8');
  input.on('data', (d) => {
    const lines = (rest + d).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (Object.hasOwn(commands, m?.t)) queue = queue.then(commands[m.t]).catch((e) => { console.error(e); tell({ t: 'error', code: 'internal', message: 'Something went wrong. Close RoomSync and open it again.' }); });
    }
  });
  input.on('error', (e) => console.error('Pipe:', e));
  tell({ t: 'ready' });
}

/** Does the port still take connections? */
function answers(port) {
  return new Promise((resolve) => {
    const s = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false });
    const done = (v) => { clearTimeout(timer); s.destroy(); resolve(v); };
    const timer = setTimeout(done, 1500, false);
    s.on('secureConnect', () => done(true));
    s.on('error', () => done(false));
  });
}

/** Small log in the data folder; starts afresh when it gets long, and keeps the one before. */
function diary(file) {
  let queue = Promise.resolve();
  return (line) => {
    const text = `${new Date().toISOString()} ${line}\n`;
    queue = queue.then(async () => {
      const st = await fs.promises.stat(file).catch(() => null);
      if (st?.size > 512 * 1024) await fs.promises.rename(file, file.replace(/\.log$/, '.previous.log'));
      await fs.promises.appendFile(file, text, { mode: 0o600 });
    }).catch(() => {});
  };
}
