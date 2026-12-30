// Runs the server on any computer:  npm install && npm start
// src/ is written for Cloudflare Workers; this file gives it the same things from Node: a storage folder in place of the R2
// bucket, the relay's objects in memory, and WebSockets (the ws package).
//
// Settings (environment variables):
//   PORT=8080                 HOST=0.0.0.0           where it listens
//   DATA_DIR=./data           accounts, saves, clans, replays: back this folder up
//   GAME_DIR=./public         optional: the web port's own files, served at / with the headers the game needs
//   CR_ALLOWED_ORIGINS=*      which websites' game pages may use this server ("https://a.com,https://b.com")
//   TRUST_PROXY=1             only behind a reverse proxy (Caddy, nginx, cloudflared): believe its X-Forwarded-* headers
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url)), E = process.env;
const PORT = Number(E.PORT || 8080), HOST = E.HOST || '0.0.0.0', PROXY = E.TRUST_PROXY === '1';
const DATA = path.resolve(HERE, E.DATA_DIR || 'data'), GAME = path.resolve(HERE, E.GAME_DIR || 'public');
const MAX_BODY = 8 * 1024 * 1024;

// ---------------------------------------------------------------- what the Workers runtime has and Node has not
class WorkerResponse extends Response {                 // 101 + webSocket: Node's Response refuses the status
  constructor(body, init) {
    const up = init && init.status === 101;
    super(up ? null : body, up ? { headers: init.headers } : init);
    if (up) { Object.defineProperty(this, 'status', { value: 101 }); this.webSocket = init.webSocket; }
  }
}
globalThis.Response = WorkerResponse;
class Socket {                                          // one end of a WebSocketPair
  constructor() { this.readyState = 1; this.on = { message: [], close: [], error: [] }; this.early = []; }
  accept() { this.accepted = true; }
  addEventListener(t, f) { if (this.on[t]) this.on[t].push(f); }
  emit(t, e) { for (const f of this.on[t]) try { f(e); } catch (x) { console.error('[relay]', x); } }
  send(data) { if (this.readyState !== 1) throw new Error('closed'); this.peer.receive(data); }
  receive(data) { this.emit('message', { data }); }
  close(code, reason) { if (this.readyState !== 1) return; this.readyState = 3; if (this.peer.readyState === 1) { this.peer.readyState = 3; this.peer.emit('close', { code, reason }); } }
}
globalThis.WebSocketPair = class { constructor() { const a = new Socket(), b = new Socket(); a.peer = b; b.peer = a; this[0] = a; this[1] = b; } };

// ---------------------------------------------------------------- the storage: one file per key, as R2 answers it
// A file is its custom metadata (one line of JSON) and then the content. Written beside and renamed, so a crash or power
// cut never leaves half a file; the check for "onlyIf" and the write happen without a pause, so nobody gets in between.
class Bucket {
  file(key) {                                           // "x_": no key becomes a name Windows reserves (con, nul...)
    const parts = key.split('/'); if (parts.some(p => !/^[\w.-]+$/.test(p) || /^\.+$/.test(p))) throw new Error('bad key');
    return path.join(DATA, ...parts.slice(0, -1), 'x_' + parts[parts.length - 1]);
  }
  read(key) {
    let b; try { b = fs.readFileSync(this.file(key)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    const n = b.indexOf(10), data = b.subarray(n + 1);
    return { etag: crypto.createHash('md5').update(b).digest('hex'), customMetadata: JSON.parse(b.subarray(0, n)), data, size: data.length };
  }
  async head(key) { const o = this.read(key); return o && { key, etag: o.etag, size: o.size, customMetadata: o.customMetadata }; }
  async get(key) {
    const o = this.read(key); if (!o) return null;
    return { key, etag: o.etag, size: o.size, customMetadata: o.customMetadata, text: async () => o.data.toString('utf8'), json: async () => JSON.parse(o.data.toString('utf8')) };
  }
  async put(key, value, opts = {}) {
    const f = this.file(key), c = opts.onlyIf;
    if (c) {
      const cur = this.read(key);
      if (c.etagMatches !== undefined && (!cur || cur.etag !== c.etagMatches)) return null;
      if (c.etagDoesNotMatch !== undefined && cur && (c.etagDoesNotMatch === '*' || c.etagDoesNotMatch === cur.etag)) return null;
    }
    const b = Buffer.concat([Buffer.from(JSON.stringify(opts.customMetadata || {}) + '\n'), Buffer.from(value)]), tmp = f + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, b, { mode: 0o600 });
    for (let i = 0; ; i++) try { fs.renameSync(tmp, f); break; } catch (e) {   // Windows: a virus scanner may hold the file for a moment
      if (i >= 5 || !/EPERM|EACCES|EBUSY/.test(e.code)) { fs.rmSync(tmp, { force: true }); throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    return { key, etag: crypto.createHash('md5').update(b).digest('hex') };
  }
  async delete(key) { fs.rmSync(this.file(key), { force: true }); }
}

// ---------------------------------------------------------------- the relay's objects (Durable Objects): in memory
function lobbies(Lobby, env) {
  const all = new Map();
  const make = name => {
    const kv = new Map(); let alarm = null, timer = 0, lobby;
    const storage = {
      get: async k => kv.get(k), put: async (k, v) => { kv.set(k, structuredClone(v)); }, deleteAll: async () => kv.clear(),
      getAlarm: async () => alarm,
      setAlarm: async t => { clearTimeout(timer); alarm = t; timer = setTimeout(async () => { alarm = null; await lobby.alarm(); all.delete(name); }, Math.max(0, t - Date.now())); timer.unref(); },
    };
    lobby = new Lobby({ storage, waitUntil: p => Promise.resolve(p).catch(e => console.error('[relay]', e)) }, env);
    // a friendly battle's room that never became a battle has no alarm of its own
    if (name.startsWith('room-')) setTimeout(() => { if (alarm === null) all.delete(name); }, 60 * 60000).unref();
    return lobby;
  };
  return {
    idFromName: name => name,
    get: name => ({ fetch: (r, i) => { if (!all.has(name)) all.set(name, make(name)); return all.get(name).fetch(r instanceof Request ? r : new Request(r, i)); } }),
  };
}

// ---------------------------------------------------------------- the game's files, if they are here
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', json: 'application/json', wasm: 'application/wasm', png: 'image/png', css: 'text/css', ico: 'image/x-icon' };
async function gameFile(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  let p; try { p = decodeURIComponent(url.pathname); } catch (e) { return false; }
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(GAME, p); if (!f.startsWith(GAME + path.sep) || p.includes('\0') || /(^|[\\/])\./.test(p)) return false;
  let st; try { st = await fs.promises.stat(f); } catch (e) { return false; }
  if (!st.isFile()) return false;
  const etag = `"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
  // the game runs on several threads: browsers allow that only on pages with these two headers
  const h = { 'Content-Type': TYPES[path.extname(f).slice(1).toLowerCase()] || 'application/octet-stream', 'ETag': etag, 'Last-Modified': st.mtime.toUTCString(), 'Cache-Control': 'no-cache',
              'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, h); res.end(); return true; }
  h['Content-Length'] = st.size; res.writeHead(200, h);
  if (req.method === 'HEAD') { res.end(); return true; }
  await pipeline(fs.createReadStream(f), res).catch(() => 0); return true;
}

// ---------------------------------------------------------------- requests
const { default: server, Lobby } = await import('./src/worker.js');
const env = { BUCKET: new Bucket(), CR_ALLOWED_ORIGINS: E.CR_ALLOWED_ORIGINS || '*' };
env.LOBBY = lobbies(Lobby, env);
const ctx = { waitUntil: p => { Promise.resolve(p).catch(e => console.error(e)); } };

function urlOf(req) {
  const first = h => String(req.headers[h] || '').split(',')[0].trim();
  const proto = PROXY && first('x-forwarded-proto') === 'https' ? 'https' : 'http', host = (PROXY && first('x-forwarded-host')) || req.headers.host || 'localhost';
  return new URL(proto + '://' + host + (req.url.startsWith('/') ? req.url : '/'));
}
function headersOf(req) {
  const h = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (!/^(x-cr-|cf-|connection$|keep-alive$|transfer-encoding$)/.test(k)) h.set(k, Array.isArray(v) ? v.join(', ') : v);
  // the player's address (for the wrong-password lock). A proxy adds what it saw at the END of X-Forwarded-For
  const fw = PROXY ? String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() : '';
  h.set('CF-Connecting-IP', fw || req.socket.remoteAddress || 'local');
  return h;
}
async function bodyOf(req) {
  const parts = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 }); parts.push(c); }
  return Buffer.concat(parts);
}
const web = http.createServer(async (req, res) => {
  try {
    const url = urlOf(req), has = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
    if (!url.pathname.startsWith('/api/') && await gameFile(req, res, url)) return;
    const r = await server.fetch(new Request(url, { method: req.method, headers: headersOf(req), body: has ? await bodyOf(req) : undefined }), env, ctx);
    const h = {}; for (const [k, v] of r.headers) if (k !== 'set-cookie') h[k] = v;
    const sc = r.headers.getSetCookie(); if (sc.length) h['set-cookie'] = sc;
    res.writeHead(r.status, h);
    if (r.body && req.method !== 'HEAD') await pipeline(Readable.fromWeb(r.body), res); else res.end();
  } catch (e) {
    if (!e.status && e.code !== 'ERR_STREAM_PREMATURE_CLOSE' && e.code !== 'ECONNRESET') console.error(req.method, req.url, e);
    if (!res.headersSent) res.writeHead(e.status || 400, { 'Connection': 'close' }); res.end();
  }
});

const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, handleProtocols: () => false });
web.on('upgrade', async (req, socket, head) => {
  socket.on('error', () => socket.destroy());
  try {
    const r = await server.fetch(new Request(urlOf(req), { headers: headersOf(req) }), env, ctx);
    if (r.status !== 101) { const t = await r.text(); socket.end(`HTTP/1.1 ${r.status} ${http.STATUS_CODES[r.status] || ''}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(t)}\r\n\r\n${t}`); return; }
    const inner = r.webSocket, proto = r.headers.get('Sec-WebSocket-Protocol');
    req.crProto = proto; socket.setNoDelay(true);
    sockets.handleUpgrade(req, socket, head, ws => {
      ws.alive = true; ws.on('pong', () => { ws.alive = true; });
      ws.on('message', (d, bin) => { if (inner.readyState === 1) inner.send(bin ? new Uint8Array(d) : d.toString('utf8')); });
      ws.on('close', () => inner.close(1000)); ws.on('error', () => inner.close(1011));
      inner.addEventListener('message', e => { if (ws.readyState === 1) ws.send(e.data); });
      inner.addEventListener('close', () => ws.close(1000));
      if (ws.readyState !== 1) inner.close(1000);
    });
  } catch (e) { console.error('[upgrade]', e); socket.destroy(); }
});
// the subprotocol the browser offered (its session token, checked above) has to be said back
sockets.options.handleProtocols = (offered, req) => req.crProto && offered.has(req.crProto) ? req.crProto : false;
// a phone that lost its connection says nothing: asked every 30 s, dropped when it does not answer
setInterval(() => { for (const ws of sockets.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); } }, 30000).unref();

fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
web.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is in use. Choose another one with the PORT setting.` : e); process.exit(1); });
web.listen(PORT, HOST, () => {
  console.log(`Clash Royale web port server: http://localhost:${PORT}`);
  console.log(`  data:  ${DATA}`);
  console.log(fs.existsSync(path.join(GAME, 'index.html')) ? `  game:  http://localhost:${PORT}/  (files from ${GAME})` : '  game:  no game files here; point your game page at this server:');
  console.log(`  in the game's index.html:  const endpoint = "http://localhost:${PORT}";`);
});
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(0));
