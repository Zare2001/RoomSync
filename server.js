'use strict';
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { ensureCert } = require('./lib/cert');
const { ensureBuiltins } = require('./lib/wavgen');
const { Library } = require('./lib/library');
const { Store } = require('./lib/store');
const { Room } = require('./lib/room');
const { createHandler } = require('./lib/http');
const { attachSockets } = require('./lib/sockets');
const { publicUrls } = require('./lib/net');
const { Announcer, computerName } = require('./lib/announce');
const { AppLink } = require('./lib/app-link');
const { AppTap } = require('./lib/tap');
const { Spotify } = require('./lib/spotify');
const { MovieLibrary, handleMovieHttp } = require('./lib/movies');
const { MovieAudio } = require('./lib/movie-audio');

/** Changes whenever the page's own files change, so that open pages know they are out of date. */
function pageVersion(dir) {
  const h = crypto.createHash('sha1');
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f); else h.update(e.name).update(fs.readFileSync(f));
    }
  };
  try { walk(dir); } catch { return ''; }
  return h.digest('hex').slice(0, 12);
}

/** Tells when RoomSync's own files were replaced while it runs. Settled = the same twice in a row. */
function watchCode(room) {
  const read = () => {
    const h = crypto.createHash('sha1');
    const lib = path.join(__dirname, 'lib');
    for (const f of [__filename, ...fs.readdirSync(lib).filter((n) => n.endsWith('.js')).sort().map((n) => path.join(lib, n))]) h.update(fs.readFileSync(f));
    return h.digest('hex');
  };
  let first;
  let before;
  try { first = before = read(); } catch { return null; }
  const timer = setInterval(() => {
    try {
      const now = read();
      if (now !== first && now === before && !room.outdated) {
        room.outdated = process.env.ROOMSYNC_LOOP === '1' ? 'button' : 'manual';
        room.changed();
        console.log('\n  RoomSync was updated. Restart it: press "Restart now" on the page, or close this window and start it again.\n');
      }
      before = now;
    } catch { /* files are being replaced */ }
  }, 4000);
  timer.unref();
  return timer;
}

/** Small log in the data folder; starts afresh when it gets long, and keeps the one before. */
function fileLog(file) {
  let queue = Promise.resolve();
  return (line) => {
    const text = `${new Date().toISOString()} ${line}\n`;
    queue = queue.then(async () => {
      const st = await fs.promises.stat(file).catch(() => null);
      if (st?.size > 256 * 1024) await fs.promises.rename(file, file.replace(/\.log$/, '.previous.log')); // a tuning of half an hour ago can still be read
      await fs.promises.appendFile(file, text, { mode: 0o600 });
    }).catch(() => {});
  };
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      server.off('error', reject);
      server.on('error', (e) => console.error('Server problem:', e.message));
      resolve(server.address().port);
    });
  });
}

/** Starts everything. `httpPort: null` skips the redirect server. Port 0 picks a free port. */
async function start({
  port = 8443, httpPort = 8080,
  musicDir = path.join(__dirname, 'music'), dataDir = path.join(__dirname, 'data'), publicDir = path.join(__dirname, 'public'),
  moviesDir = path.join(__dirname, 'movies'), movieTools = MovieLibrary.tools(),
  maxUpload, roomOptions, announcer = null, openssl = true, makeBuiltins = ensureBuiltins, onAddress = () => {},
  host = { platform: process.platform === 'darwin' ? 'mac' : 'other' }, name = '',
  live = {
    appSupported: AppTap.supported() && Spotify.supported(),
    makeTap: ({ bundlePrefix } = {}) => new AppTap({ dataDir, bundlePrefix }),
    makeSpotify: () => new Spotify(),
    log: fileLog(path.join(dataDir, 'diag.log')),
  }, loadCalibMath = () => import(pathToFileURL(path.join(publicDir, 'js', 'calib-math.js')).href),
} = {}) {
  let { cert, key } = await ensureCert(dataDir, { openssl });
  let library;
  let room;
  let server;
  let redirect;
  let sockets;
  let certTimer;

  async function close() {
    clearInterval(certTimer);
    announcer?.stop();
    sockets?.close();
    await room?.close();
    library?.close();
    for (const s of [server, redirect]) {
      if (!s?.listening) continue;
      const closed = new Promise((r) => { s.close(r); });
      s.closeAllConnections?.();
      await closed;
    }
  }

  try {
    makeBuiltins(musicDir);
    library = new Library(musicDir, { maxUpload, onChange: () => room?.changed() });
    await library.start();
    let movieLibrary = null;
    if (movieTools) {
      fs.mkdirSync(moviesDir, { recursive: true });
      movieLibrary = new MovieLibrary({ dir: moviesDir, cacheDir: path.join(dataDir, 'movie-cache'), tools: movieTools });
      movieLibrary.openFolder = () => { if (process.platform === 'darwin') spawn('/usr/bin/open', [moviesDir], { stdio: 'ignore' }).on('error', () => {}); };
    }
    room = new Room({
      host: { ...host, movies: !!movieTools, spotifyApp: !!live.appSupported },
      store: new Store(dataDir), library, loadCalibMath, options: roomOptions, live,
      movies: {
        library: movieLibrary,
        makeAudio: ({ id, ...o }) => new MovieAudio({ ffmpeg: movieTools.ffmpeg, file: path.join(moviesDir, id), ...o }),
      },
    });

    server = https.createServer({ cert, key, noDelay: true }, createHandler({ publicDir, library, movies: movieLibrary, handleMovieHttp, about: () => ({ name: name ||= Announcer.supported() ? computerName() : 'RoomSync', phone: host.platform === 'phone' }) }));
    server.requestTimeout = 6 * 3600 * 1000; // a big upload over slow Wi-Fi
    let actualPort = port;
    sockets = attachSockets(server, room, { urls: () => publicUrls(actualPort), version: pageVersion(publicDir) });
    actualPort = await listen(server, port);
    announcer?.start({ port: actualPort, cert });

    // When this laptop joins another network, its new address needs to be in the certificate.
    const refreshCert = async () => {
      const c = await ensureCert(dataDir, { openssl });
      if (!c.created) return;
      ({ cert, key } = c);
      server.setSecureContext({ cert, key });
      announcer?.start({ port: actualPort, cert });
      console.log(`\n  The network changed. New address: ${publicUrls(actualPort)[0]}\n`);
      onAddress();
    };
    certTimer = setInterval(() => { refreshCert().catch(() => {}); }, 30000);
    certTimer.unref();

    let redirectPort = null;
    if (httpPort !== null) {
      redirect = http.createServer((req, res) => {
        const host = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d+)?$/i.exec(req.headers.host || '');
        const target = req.url.startsWith('/') ? req.url : '/';
        res.writeHead(302, { Location: `https://${host ? host[1] : 'localhost'}:${actualPort}${target}`, 'Cache-Control': 'no-store' });
        res.end();
      });
      try { redirectPort = await listen(redirect, httpPort); } catch (e) {
        console.warn(`  (Port ${httpPort} is not available, so only the https address works: ${e.code})`);
      }
    }
    /** iOS takes a port away from an app that was stopped for a while, without a word. */
    const reopen = async () => {
      const closed = new Promise((r) => { server.close(r); });
      sockets.drop();
      server.closeAllConnections?.();
      await closed;
      server.removeAllListeners('error');
      actualPort = await listen(server, actualPort);
    };
    return {
      port: actualPort, httpPort: redirectPort, room, library, close, reopen, refreshCert, cert: () => cert, urls: () => publicUrls(actualPort),
    };
  } catch (e) {
    await close();
    throw e;
  }
}

function envPort(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
  console.error(`\n  ${name}=${v} is not a valid port number.\n`);
  process.exit(1);
}

async function main() {
  const port = envPort('PORT', 8443);
  let app;
  let stop = () => process.exit(0);
  const link = AppLink.wanted() ? new AppLink({ onGone: () => stop() }) : null;
  try {
    app = await start({
      port,
      httpPort: envPort('HTTP_PORT', 8080),
      announcer: Announcer.supported() && !link ? new Announcer() : null, // the Mac app does that itself
      onAddress: () => { if (app) link?.running(app); },
      roomOptions: { onePerMachine: process.env.ALLOW_SAME_MACHINE !== '1' },
      ...(process.env.MUSIC_DIR && { musicDir: path.resolve(process.env.MUSIC_DIR) }),
      ...(process.env.MOVIES_DIR && { moviesDir: path.resolve(process.env.MOVIES_DIR) }),
      ...(process.env.DATA_DIR && { dataDir: path.resolve(process.env.DATA_DIR) }),
    });
  } catch (e) {
    if (link) {
      link.tell({ t: 'error', code: String(e.code || 'start'), message: e.message });
      setTimeout(() => process.exit(1), 100); // what was said must get out first
      return;
    }
    if (e.code === 'EADDRINUSE') {
      console.error(`\n  Port ${port} is already in use. RoomSync is probably already running in another window.`
        + `\n  Close that window, or use another port:  PORT=${port + 1} npm start\n`);
    } else console.error(`\n  RoomSync could not start: ${e.message}\n`);
    process.exit(1);
  }

  if (link) { link.running(app); link.watch(app); } else welcome(app);
  watchCode(app.room);
  app.room.onRestart = () => {
    if (app.room.outdated !== 'button') return;
    console.log('  Restarting...');
    setTimeout(() => process.exit(75), 4000).unref();
    app.close().finally(() => process.exit(75));
  };
  let stopping = false;
  stop = () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(0), 3000).unref();
    app.close().finally(() => process.exit(0));
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(s, () => stop());
}

/** For people who started it in a Terminal window. */
function welcome(app) {
  const local = `https://localhost:${app.port}`;
  const urls = app.urls();
  const line = '='.repeat(64);
  console.log(`\n${line}\n\n  RoomSync is running.\n\n  On THIS MacBook:\n\n      ${local}\n`);
  if (urls.length) {
    console.log('  Open this on the OTHER MacBooks (same Wi-Fi):\n');
    console.log(`      ${urls[0]}\n`);
    for (const u of urls.slice(1)) console.log(`      or  ${u}`);
  }
  console.log(`\n  The browser warns about the certificate once.\n  Click Advanced, then Proceed. It is your own laptop.\n\n  Keep this window open. Press Ctrl+C to stop.\n\n${line}\n`);

  if (process.platform === 'darwin' && process.env.NO_OPEN !== '1') {
    spawn('open', [local], { stdio: 'ignore' }).on('error', () => {});
  }
}

if (require.main === module) main();
module.exports = { start };
