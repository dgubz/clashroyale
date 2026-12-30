// npm test: starts the server on a temporary folder and checks sign-up, saves, clans, a match over the relay and its result
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import net from 'node:net'; import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crserver-'));
const port = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const srv = spawn(process.execPath, ['node.js'], { cwd: root, env: { ...process.env, PORT: port, HOST: '127.0.0.1', DATA_DIR: dir }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r, x) => { srv.stdout.once('data', r); srv.once('exit', () => x(new Error('the server did not start'))); });
let bad = 0; const ok = (name, c) => { if (!c) bad++; console.log((c ? 'ok    ' : 'FAIL  ') + name); }, nap = ms => new Promise(r => setTimeout(r, ms));
const api = async (tok, p, body, method) => { const r = await fetch(`http://127.0.0.1:${port}/api/clashroyale${p}`, { method: method || (body ? 'POST' : 'GET'), headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
try {
  const [a, b] = [await api(0, '/signup', { username: 'Smoke_A', password: 'secret-a' }), await api(0, '/signup', { username: 'Smoke_B', password: 'secret-b' })];
  ok('sign up', a.token && b.token);
  ok('a taken name is refused', (await api(0, '/signup', { username: 'smoke_a', password: 'secret-c' })).status === 409);
  ok('wrong password is refused', (await api(0, '/login', { username: 'Smoke_A', password: 'nope-nope' })).status === 401);
  ok('save', (await api(a.token, '/save', { rev: 0, files: { 'files/x': 'AA==' } }, 'PUT')).rev === 1 && (await api(a.token, '/save')).files['files/x'] === 'AA==');
  ok('an outdated save is refused', (await api(a.token, '/save', { rev: 0, files: {} }, 'PUT')).status === 409);
  ok('clan', !!(await api(a.token, '/clan/create', { name: 'Smoke', desc: '', badge: 1, type: 1, required: 0, region: 0 })).clan);
  const deck = [0, 1, 2, 3, 4, 5, 6, 7].map(i => [26000000 + i, 0]);
  const play = t => { const c = { got: [] }; const open = q => { const ws = c.ws = new WebSocket(`ws://127.0.0.1:${port}/clashroyale-relay/ws${q}`, ['crtoken.' + t]);
    ws.on('open', () => ws.send(JSON.stringify(q ? { t: 'fight', player: { level: 1, deck } } : { t: 'queue', player: { level: 1, deck } })));
    ws.on('message', d => { const m = JSON.parse(d); c.got.push(m); if (m.t === 'go') { ws.close(); open('?fight=' + m.fight); } }); ws.on('error', e => console.log(e.message)); }; open(''); return c; };
  const pa = play(a.token), pb = play(b.token), match = c => c.got.find(m => m.t === 'match');
  for (let i = 0; i < 50 && !(match(pa) && match(pb)); i++) await nap(100);
  ok('two players are matched', match(pa) && match(pb) && match(pa).id === match(pb).id);
  for (const c of [pa, pb]) c.ws.send('{"t":"ready"}'); await nap(1300);
  ok('the turn clock runs', pa.got.some(m => m.t === 'turn'));
  const crowns = match(pa).side === 0 ? [2, 1] : [1, 2]; for (const c of [pa, pb]) c.ws.send(JSON.stringify({ t: 'end', crowns })); await nap(300);
  ok('the winner gets trophies', (await api(a.token, '/result', { match: match(pa).id })).trophies > 0);
  ok('no session, no relay', await new Promise(r => { const w = new WebSocket(`ws://127.0.0.1:${port}/clashroyale-relay/ws`, ['crtoken.' + '0'.repeat(64)]); w.on('error', () => r(true)); w.on('open', () => r(false)); }));
  pa.ws.close(); pb.ws.close();
} catch (e) { bad++; console.error(e); }
srv.removeAllListeners('exit'); srv.kill(); await nap(300); fs.rmSync(dir, { recursive: true, force: true });
console.log(bad ? bad + ' failed' : 'all passed'); process.exit(bad ? 1 : 0);
