'use strict';
const { performance } = require('perf_hooks');
const { WebSocketServer, WebSocket } = require('ws');
const os = require('os');
const { sameOrigin } = require('./http');

/** One name per computer: this Mac reaches itself as localhost and through its own network address. */
function machineOf(address = '') {
  const a = address.replace(/^::ffff:/, '').replace(/%.*$/, '');
  if (a === '::1' || a.startsWith('127.')) return 'self';
  const own = Object.values(os.networkInterfaces()).flat().some((i) => i.address === a);
  return own ? 'self' : a;
}

const MAX_SOCKETS = 40;
const MAX_MESSAGES_PER_SECOND = 400;

const RECENT_MS = 15 * 60 * 1000;

function attachSockets(server, room, { urls, version = '' }) {
  const recent = new Map(); // address -> the device that was there last
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const refuse = (line) => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (req.url.split('?')[0] !== '/ws') return refuse('404 Not Found');
    if (!sameOrigin(req)) return refuse('403 Forbidden');
    if (wss.clients.size >= MAX_SOCKETS) return refuse('503 Service Unavailable');
    socket.setNoDelay(true);
    wss.handleUpgrade(req, socket, head, (ws) => connect(ws, machineOf(req.socket.remoteAddress)));
  });

  function connect(ws, machine) {
    const client = {
      device: null,
      machine,
      browser: null,
      ws,
      send(text) {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > 12 * 1024 * 1024) ws.terminate(); // hopelessly behind
        else ws.send(text);
      },
      sendBinary(buf, limit = 256 * 1024) {
        // Sound that is over a second late is useless: skip it and let the laptop catch up.
        if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < limit && !client.device?.listener && !client.device?.remote) ws.send(buf);
      },
    };
    ws.alive = true;
    let joining = false;
    let link = null; // set when this is the sound of an iPhone and not a page
    let windowStart = 0;
    let count = 0;

    ws.on('message', (data, isBinary) => {
      const received = performance.now();
      if (received - windowStart > 1000) { windowStart = received; count = 0; }
      if (++count > MAX_MESSAGES_PER_SECOND) { ws.close(1008, 'Too many messages'); return; }
      if (isBinary) {
        if (link) room.live.fromPhone(link, data);
        else if (client.device) room.live.fromBrowser(client.device, data);
        return;
      }
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m === null || typeof m !== 'object') return;
      if (m.t === 'ping') {
        // First and synchronous: the clocks are only as good as this reply is quick.
        if (typeof m.c === 'number') ws.send(`{"t":"pong","c":${JSON.stringify(m.c)},"s":${performance.now()}}`);
        return;
      }
      try {
        if (link) { if (m.t === 'sourceInfo') room.live.phoneSays(link, m); return; }
        if (client.device) room.handle(client.device, m);
        else if (m.t === 'source' && !joining) {
          joining = true;
          source();
        } else if (m.t === 'hello' && !joining) {
          joining = true;
          hello(m).catch((e) => console.error('Join failed:', e));
        }
      } catch (e) {
        console.error(`Ignored a "${String(m.t).slice(0, 20)}" message:`, e);
      }
    });

    /** The sound of an iPhone's own apps comes in here, next to the page that this iPhone has open. */
    function source() {
      // Behind the music app its page may sleep and lose the connection; a phone that was here a moment ago is still welcome.
      const last = recent.get(machine);
      const d = [...room.clients].find((c) => c.device && c.machine === machine)?.device
        || (last && performance.now() - last.at < RECENT_MS ? room.devices.get(last.id) : null);
      const end = (message) => {
        client.send(JSON.stringify({ t: 'sourceStop', message }));
        setTimeout(() => ws.close(1000), 500).unref();
      };
      if (!d) { end('Open the RoomSync app and join the room first.'); return; }
      link = { end };
      room.startPhone(link, d);
      client.send(JSON.stringify({ t: 'sourceOk' }));
    }

    async function hello(m) {
      const other = room.devices.get(m.id)?.client;
      if (other) {
        // Either this laptop reconnected before we noticed the drop, or its tab was duplicated.
        if (await answers(other.ws)) m = { ...m, id: undefined };
        else { room.leave(other); other.ws.terminate(); }
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      if (room.devices.get(m.id)?.online) m = { ...m, id: undefined };
      const browser = typeof m.browser === 'string' && m.browser ? m.browser.slice(0, 64) : null;
      // A second tab or browser on one laptop would play everything twice, so the newest one takes over.
      const twins = [...room.clients].filter((c) => c !== client && c.device
        && ((browser && c.browser === browser) || (room.opt.onePerMachine && c.machine === machine)));
      if (!browser && room.opt.onePerMachine) {
        // A page from before Spotify mode reconnects by itself and looks fine, but it cannot play the stream.
        client.send(JSON.stringify({ t: 'error', message: 'RoomSync was updated. Reload this page (Command-R), then press Join.' }));
        ws.close(1008, 'Old page');
        return;
      }
      client.browser = browser;
      for (const c of twins) {
        c.send(JSON.stringify({ t: 'replaced' }));
        m = { ...m, replaces: c.device.id };
        room.leave(c);
        c.device = null;
        setTimeout(() => c.ws.close(1000, 'Replaced'), 200);
      }
      const d = room.join(client, m);
      if (!d) {
        client.send(JSON.stringify({ t: 'error', message: `The room is full (${room.opt.maxOnline} laptops).` }));
        ws.close(1013, 'Room is full');
        return;
      }
      client.send(JSON.stringify({ t: 'welcome', id: d.id, now: performance.now(), state: room.snapshot(), urls: urls(), version }));
      room.movie.catchUp(client);
    }

    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (link) { room.live.phoneGone(link); return; }
      if (client.device) recent.set(machine, { id: client.device.id, at: performance.now() });
      room.leave(client);
    });
  }

  function answers(ws) {
    if (ws.readyState !== WebSocket.OPEN) return Promise.resolve(false);
    return new Promise((resolve) => {
      let timer;
      const done = (v) => { clearTimeout(timer); ws.off('pong', yes); ws.off('close', no); resolve(v); };
      const yes = () => done(true);
      const no = () => done(false);
      timer = setTimeout(no, 800);
      ws.on('pong', yes);
      ws.on('close', no);
      ws.ping();
    });
  }

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) ws.terminate();
      else { ws.alive = false; ws.ping(); }
    }
  }, 7000);
  heartbeat.unref();

  return {
    /** Everybody out; the pages come back by themselves. */
    drop() { for (const ws of wss.clients) ws.terminate(); },
    close() {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

module.exports = { attachSockets };
