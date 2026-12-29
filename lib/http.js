'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { pipeline } = require('stream');
const { HttpError } = require('./library');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
};

/** True when the page that sent this request came from this very server. */
function sameOrigin(req) {
  try {
    const { host } = req.headers;
    // The iPhone app reaches us through a tunnel on the phone itself; its page then comes from http://localhost.
    // Its port is never our own, which tells it from any other local page.
    const phone = /^localhost:(\d+)$/.exec(host);
    if (phone && +phone[1] !== req.socket?.localPort && req.headers.origin === `http://${host}`) return true;
    return new URL(req.headers.origin).origin === new URL(`https://${host}`).origin;
  } catch { return false; }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function sendFile(req, res, file, type, headers) {
  const fh = await fsp.open(file, 'r').catch(() => { throw new HttpError(404, 'Not found'); });
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new HttpError(404, 'Not found');
    let start = 0;
    let end = st.size - 1;
    let status = 200;
    const h = { 'Content-Type': type, 'Accept-Ranges': 'bytes', ...headers };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1]);
        if (m[2]) end = Math.min(end, Number(m[2]));
      } else start = Math.max(0, st.size - Number(m[2]));
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        res.end();
        return;
      }
      status = 206;
      h['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
    h['Content-Length'] = end - start + 1;
    res.writeHead(status, h);
    if (req.method === 'HEAD' || end < start) { res.end(); return; }
    await new Promise((resolve) => {
      // A listener that goes away mid-download is normal, so errors are not reported.
      pipeline(fh.createReadStream({ start, end, autoClose: false }), res, resolve);
    });
  } finally {
    await fh.close().catch(() => {});
  }
}

/** about(): {name, phone} tells other RoomSyncs whose room this is, where announcements do not get through (a hotspot). */
function createHandler({ publicDir, library, movies = null, handleMovieHttp = null, about = () => ({}) }) {
  const root = fs.realpathSync(publicDir);

  async function route(req, res) {
    const raw = req.url.split('?')[0];
    let pathname;
    try { pathname = decodeURIComponent(raw); } catch { throw new HttpError(400, 'Bad address'); }
    if (pathname.includes('\0')) throw new HttpError(400, 'Bad address');

    if (handleMovieHttp && movies && /^\/(api\/movie$|movie\/|movie-sub\/)/.test(pathname)) {
      if (req.method === 'PUT' && !sameOrigin(req)) throw new HttpError(403, 'Uploads are only allowed from the RoomSync page.');
      if (await handleMovieHttp(req, res, new URL(req.url, 'https://localhost'), movies)) return;
      throw new HttpError(404, 'Not found');
    }
    if (pathname === '/api/upload') {
      if (req.method !== 'PUT') throw new HttpError(405, 'Use PUT');
      if (req.headers.origin && !sameOrigin(req)) throw new HttpError(403, 'Uploads are only allowed from the RoomSync page.');
      const name = new URLSearchParams(req.url.split('?').slice(1).join('?')).get('name');
      sendJson(res, 200, { id: await library.upload(name, req) });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    if (pathname === '/about') { sendJson(res, 200, { app: 'roomsync', ...about() }); return; }
    if (pathname === '/api/tracks') { sendJson(res, 200, library.tracks); return; }
    if (pathname.startsWith('/music/')) {
      const f = library.file(pathname.slice(7));
      if (!f) throw new HttpError(404, 'Not found');
      await sendFile(req, res, f.path, f.type, { 'Cache-Control': 'no-cache' });
      return;
    }
    const wanted = path.join(root, pathname === '/' ? 'index.html' : pathname);
    const real = await fsp.realpath(wanted).catch(() => '');
    if (!real.startsWith(root + path.sep) || path.relative(root, real).split(path.sep).some((p) => p.startsWith('.'))) {
      throw new HttpError(404, 'Not found');
    }
    await sendFile(req, res, real, MIME[path.extname(real).toLowerCase()] || 'application/octet-stream', { 'Cache-Control': 'no-cache' });
  }

  return (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    route(req, res).catch((e) => {
      const status = e.status || 500;
      if (status === 500 && !req.destroyed && e.code !== 'ECONNRESET') console.error('Request failed:', e.message);
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      if (!req.complete) {
        // Swallow the rest for a moment so the browser reads our answer, then hang up.
        res.setHeader('Connection', 'close');
        req.on('error', () => {});
        req.resume();
        const { socket } = req;
        setTimeout(() => socket.destroy(), 3000).unref();
      }
      sendJson(res, status, { error: status === 500 ? 'Something went wrong on the server.' : e.message });
    });
  };
}

module.exports = { createHandler, sameOrigin };
