// The door to the relay (relay.js): checks the player's session (the accounts of api.js) and forwards the WebSocket with
// the player's identity in X-CR-Player.
//   wss://<server>/clashroyale-relay/ws    matchmaking + battle turns
// The session token comes from the WebSocket subprotocol "crtoken.<token>", or the cookie.
const P = 'private/clashroyale/';
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));

// arenas.csv: the trophies that reach an arena, and below which it is left again
const UP = [0, 0, 400, 800, 1100, 1400, 1700, 3000], DOWN = [0, 0, 350, 750, 1050, 1350, 1650, 2950];
function arenaOf(t, a) { a = Math.min(7, Math.max(1, a | 0)); while (a < 7 && t >= UP[a + 1]) a++; while (a > 1 && t < DOWN[a]) a--; return a; }

export async function onRequest({ request, env }) {
  // any website's page, or only those in CR_ALLOWED_ORIGINS; the cookie counts on the server's own pages only
  let own = true;
  { const o = request.headers.get('Origin'), list = String(env.CR_ALLOWED_ORIGINS || '*').split(',').map(x => x.trim().replace(/\/+$/, ''));
    if (o) { let h = ''; try { h = new URL(o).hostname; } catch (e) {}
      const me = new URL(request.url).hostname, local = x => x === 'localhost' || x === '127.0.0.1', site = x => x === 'nostaliga.fun' || x.endsWith('.nostaliga.fun');
      own = h === me || (local(h) && local(me)) || (site(h) && site(me));
      if (!own && !list.includes('*') && !list.includes(o)) return new Response('not allowed from this site', { status: 403 }); } }
  if (!env.CR_RELAY_SVC) return new Response('clashroyale-relay worker not bound', { status: 503 });
  if (!env.BUCKET) return new Response('account storage not bound', { status: 503 });
  const protos = (request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map(s => s.trim()).filter(Boolean);
  const pt = protos.find(p => /^crtoken\.[0-9a-f]{64}$/.test(p));
  const cm = /(?:^|;\s*)crsess=([0-9a-f]{64})/.exec(request.headers.get('Cookie') || '');
  const tok = pt ? pt.slice(8) : own && cm ? cm[1] : '';
  if (!tok) return new Response('sign in first', { status: 401 });
  const so = await env.BUCKET.get(`${P}sessions/${await sha256(tok)}.json`);
  const s = so ? await so.json() : null;
  if (!s || s.exp < Date.now()) return new Response('sign in again', { status: 401 });
  const ro = await env.BUCKET.get(`${P}ids/${s.id}.json`);
  const ref = ro ? await ro.json() : null;
  if (!ref) return new Response('sign in again', { status: 401 });
  const get = async k => { const o = await env.BUCKET.get(P + k); return o ? o.json() : null; };
  const u = await get(`users/${ref.username.toLowerCase()}.json`);          // signed out everywhere by a password change
  if (!u || u.id !== s.id || (u.validFrom && (s.at || 0) < u.validFrom)) return new Response('sign in again', { status: 401 });
  // the in-game account id, as the game page derives it (runtime/main.c read_account_name)
  let lo = parseInt(s.id.replace(/-/g, '').slice(0, 8), 16) & 0x7fffffff; if (lo < 2) lo += 2;
  const headers = new Headers(request.headers);
  // what the relay and the opponent get to know: the site's own records, not the game's claims
  const [rating, stats, co] = await Promise.all([get(`rating/${lo}.json`), get(`stats/${s.id}.json`), get(`clanof/${lo}.json`)]);
  const c = co ? await get(`clans/${co.cid}.json`) : null, member = c && c.members.find(x => x.lo === lo);
  const trophies = rating ? rating.t : stats ? stats.trophies | 0 : 0;
  const arena = rating ? rating.a : arenaOf(trophies, 1);
  headers.set('X-CR-Player', JSON.stringify({ lo, name: ref.username, trophies, arena, clan: member ? { cid: c.cid, name: c.name, badge: c.badge, role: member.role } : null }));
  const q = new URL(request.url).searchParams, room = q.get('room') || '', fight = q.get('fight') || '', key = /^[0-9a-f]{32}$/;
  headers.set('X-CR-Lobby', key.test(room) ? 'room-' + room : key.test(fight) ? 'fight-' + fight : 'arena-' + arena);
  if (pt) headers.set('X-CR-Proto', pt);
  return env.CR_RELAY_SVC.fetch(new Request(request.url, { method: request.method, headers }));
}
