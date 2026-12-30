// Clash Royale web port: multiplayer relay. gate.js forwards players here after checking their session.
//
// Who a player is, and their trophies, arena and clan, come from the server (X-CR-Player), never from the game. The relay is
// also the referee: it knows which match was played by whom and how it ended (results below), so the site can count
// trophies and accept replays without believing a game.
//
// Players are spread over many objects, named by the site in X-CR-Lobby: one per arena ("arena-7") only pairs its players,
// and every battle runs in an object of its own ("fight-<id>", or "room-<id>" for a clan friendly battle), so no single
// one carries more than two players' messages. The arena tells the battle's object who the two are (only they get in),
// then sends both there ({t:'go', fight}). A "Lobby" pairs players and runs every match the way Supercell's battle servers did for 1.1.0:
// it owns the turn clock (a turn every 500 ms) and relays both players' battle commands each turn. The battle
// itself is simulated by each player's game (the same logic, the same commands at the same ticks), set up from the
// match description sent here (both players and their decks), so the two games stay in step.
//
// WebSocket messages (JSON):
//   game -> relay  {t:'queue', player}     player = {id, name, level, trophies, arena, deck: [[id, level] x8]}
//                  {t:'cancel'}            leave the queue
//                  {t:'host', room, player, tournament}   wait for a clanmate (a clan friendly battle; the room id comes from
//                                          the site's clan API, which gives it to clan members only)
//                  {t:'join', room, player}  accept that battle: the first one in gets it
//                  {t:'tk', n}             the game's battle tick (forwarded to the opponent)
//                  {t:'ready'}             the game has the battle loaded (the turn clock starts with both)
//                  {t:'cmd', b, n}         n battle commands, concatenated (base64, the game's own encoding)
//                  {t:'end', crowns}       the game saw the battle end; crowns = [side 0, side 1]
//   relay -> game  {t:'match', side, seed, players}   players[0], players[1]; side = this player's index
//                  {t:'turn', n, cmds}     turn n and the commands to run in it ([{b, n}])
//                  {t:'go', fight}         paired: connect to /ws?fight=<id> and say {t:'fight', player}
//                  {t:'again'}             the opponent never came: search again
//                  {t:'gone'}              the opponent left the battle
//                  {t:'nojoin'}            the friendly battle is taken or cancelled
// (a friendly battle's 'match' also has friendly: true and tournament)
export class Lobby {
  constructor(state, env) { this.state = state; this.env = env; this.queue = []; this.matches = new Set(); this.rooms = new Map(); this.results = new Map(); }

  async fetch(request) {
    // asked by the site's API only (service binding): is a friendly battle still waiting / how did a match end?
    { const url = new URL(request.url);                    // from an arena: the two players of this battle
      if (url.pathname === '/expect' && request.method === 'POST' && !this.expect) {
        // written down: an object nobody is connected to is put to sleep after some seconds and forgets its memory
        this.expect = await request.json(); await this.state.storage.put('expect', this.expect); await this.state.storage.setAlarm(Date.now() + 40 * 60000);
        return Response.json({ ok: true });
      } }
    { const url = new URL(request.url), room = /^\/room\/([0-9a-f]{32})$/.exec(url.pathname), match = /^\/match\/([a-z0-9.-]{8,80})$/.exec(url.pathname);
      if (room) { const r = this.rooms.get(room[1]); return Response.json({ open: !!r && r.conn.ws.readyState === 1 }); }
      if (match) { await this.recall(match[1]); const r = this.resultOf(match[1], url.searchParams.get('take')); if (r.first) await this.keep(match[1]); return Response.json(r); } }
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('websocket only', { status: 426 });
    let who; try { who = JSON.parse(request.headers.get('X-CR-Player') || ''); } catch (e) { who = null; }
    if (!who || !who.lo) return new Response('no player', { status: 401 });
    if ((request.headers.get('X-CR-Lobby') || '').startsWith('fight-') && !this.expect) this.expect = await this.state.storage.get('expect');
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const conn = { ws: server, who, player: null, match: null, side: -1, lobby: request.headers.get('X-CR-Lobby') || 'lobby' };
    server.addEventListener('message', ev => this.onMessage(conn, ev.data));
    server.addEventListener('close', () => this.onClose(conn));
    server.addEventListener('error', () => this.onClose(conn));
    // the subprotocol the browser offered (the session token, checked by the site) must be echoed back
    const proto = request.headers.get('X-CR-Proto');
    return new Response(null, { status: 101, webSocket: client, headers: proto ? { 'Sec-WebSocket-Protocol': proto } : {} });
  }

  send(conn, msg) { try { conn.ws.send(JSON.stringify(msg)); } catch (e) { /* closed */ } }

  describe(conn, p) {
    // identity, trophies, arena and clan: as the site knows them. Level and deck: the game's, kept within what exists
    const seen = new Set(), deck = [];
    for (const c of Array.isArray(p.deck) ? p.deck.slice(0, 8) : []) {
      const id = c && c[0] | 0, lvl = c && c[1] | 0, table = Math.floor(id / 1000000);
      if (table < 26 || table > 28 || id % 1000000 > 60 || lvl < 0 || lvl > 12 || seen.has(id)) continue;
      seen.add(id); deck.push([id, lvl]);
    }
    return { id: conn.who.lo, name: String(conn.who.name).slice(0, 16), level: Math.min(13, Math.max(1, p.level | 0)),
             trophies: conn.who.trophies | 0, arena: conn.who.arena | 0, deck, clan: conn.who.clan || null };
  }

  // a match's result outlives this object's memory (the site may ask after both players are gone); all of it goes after 40 min
  async keep(id) {
    const r = this.results.get(id); if (!r) return;
    await this.state.storage.put('r:' + id, Object.assign({}, r, { left: [...r.left], taken: [...r.taken] }));
    if (!(await this.state.storage.getAlarm())) await this.state.storage.setAlarm(Date.now() + 40 * 60000);
  }
  async recall(id) {
    if (this.results.has(id)) return;
    const r = await this.state.storage.get('r:' + id); if (r) this.results.set(id, Object.assign(r, { left: new Set(r.left), taken: new Set(r.taken) }));
  }
  async alarm() { await this.state.storage.deleteAll(); }

  // How a match ended: {wait} while it is unclear, {void} when the two games disagree, else {players, crowns, friendly}.
  // Both games report the crowns; when a player leaves before the end the other one's report counts (leaving does not
  // avoid a loss). 'take' ("rating" or "replay") hands that part of the result out once.
  resultOf(id, take) {
    const r = this.results.get(id); if (!r) return { error: 'unknown match' };
    const base = { players: r.players, friendly: r.friendly, tournament: r.tournament, seed: r.seed };
    const [a, b] = r.crowns; let crowns = null;
    if (a && b) { if (a[0] !== b[0] || a[1] !== b[1]) return Object.assign(base, { void: true }); crowns = a; }
    else if (a || b) {
      const other = a ? 1 : 0;
      if (!r.left.has(other) && Date.now() - r.lastTick[other] < 8000) return Object.assign(base, { wait: true });   // the other game is still playing
      crowns = a || b;
    } else return Object.assign(base, { wait: true });
    const first = !!take && !r.taken.has(take); if (first) r.taken.add(take);
    return Object.assign(base, { crowns, first, taken: [...r.taken] });
  }

  // One game's battle commands: cards only, and only the sender's own (the owner is in the command; the other game would
  // play whatever it says), placed inside the arena and set to run the game's fixed 20 ticks later.
  cardsOk(conn, b64, count) {
    let b; try { b = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); } catch (e) { return false; }
    let p = 0, bad = false;
    const vint = () => {
      if (p >= b.length) { bad = true; return 0; }
      let c = b[p++], v = c & 0x3f, sh = 6; const neg = c & 0x40;
      while (c & 0x80) { if (p >= b.length || sh > 27) { bad = true; return 0; } c = b[p++]; v += (c & 0x7f) * 2 ** sh; sh += 7; }
      return neg ? v - 2 ** sh : v;
    };
    for (let i = 0; i < count; i++) {
      const type = vint(), tick = vint(), exec = vint(), hi = vint(), lo = vint(), slot = vint(), extra = b[p++], x = vint(), y = vint();
      if (bad || type !== 1 || hi !== 0 || lo !== conn.who.lo || extra !== 0 || exec - tick !== 20 || tick < conn.tick || tick > 20 * 60 * 8) return false;
      if (slot < 0 || slot > 7 || x < 0 || x > 18000 || y < 0 || y > 32000) return false;
      conn.tick = tick;
    }
    return p === b.length;
  }

  emoteOk(conn, b64) {
    let b; try { b = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); } catch (e) { return false; }
    if (b.length < 6 || b.length > 40 || b[0] !== 3 || b[1] !== 0 || (b[2] & 0x40)) return false;
    let p = 2, v = b[p] & 0x3f, k = 2 ** 6; while (b[p] & 0x80 && p < 7) { v += (b[++p] & 0x7f) * k; k *= 128; }
    return v === conn.who.lo;
  }

  onMessage(conn, data) {
    if (typeof data !== 'string' || data.length > 8192) return;
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if ((m.t === 'host' || m.t === 'join') && !conn.match && /^[0-9a-f]{32}$/.test(m.room || '')) {
      this.unpair(conn); this.leaveQueue(conn);
      conn.player = this.describe(conn, m.player || {});
      if (m.t === 'host') { this.rooms.set(m.room, { conn, tournament: !!m.tournament }); conn.room = m.room; return; }
      const r = this.rooms.get(m.room);
      if (!r || r.conn.ws.readyState !== 1 || r.conn.match || r.conn.who.lo === conn.who.lo) { this.send(conn, { t: 'nojoin' }); return; }
      this.rooms.delete(m.room); r.conn.room = null;
      this.start(r.conn, conn, { friendly: true, tournament: r.tournament });
    } else if (m.t === 'fight' && !conn.match && this.expect && this.expect.includes(conn.who.lo) && !this.started) {
      conn.player = this.describe(conn, m.player || {});
      const w = this.first;
      if (w && w !== conn && w.ws.readyState === 1 && w.who.lo !== conn.who.lo) {
        this.started = true; clearTimeout(this.noShow); this.start(w, conn);
      } else { this.first = conn; clearTimeout(this.noShow); this.noShow = setTimeout(() => { if (!this.started) { this.started = true; this.send(conn, { t: 'again' }); } }, 12000); }
    } else if (m.t === 'queue' && !conn.match && conn.lobby.startsWith('arena-')) {
      this.unpair(conn);
      conn.player = this.describe(conn, m.player || {});
      this.queue = this.queue.filter(c => c !== conn && c.ws.readyState === 1);
      // a player in the same arena only (arena 1 with arena 1, arena 2 with arena 2 ...), the closest trophy count
      // among them (the real game matched by trophies). Clan friendly battles are not matched here.
      let best = null;
      for (const c of this.queue) if (c.who.lo !== conn.who.lo && c.player.arena === conn.player.arena && (!best || Math.abs(c.player.trophies - conn.player.trophies) < Math.abs(best.player.trophies - conn.player.trophies))) best = c;
      if (best) { this.queue = this.queue.filter(c => c !== best); this.pair(best, conn); }
      else this.queue.push(conn);
    } else if (m.t === 'cancel') {
      this.leaveQueue(conn);
    } else if (m.t === 'cmd' && conn.match && typeof m.b === 'string' && m.b.length < 4096) {
      if (!this.cardsOk(conn, m.b, Math.max(1, Math.min(16, m.n | 0)))) return;
      // n commands, concatenated: forwarded to both games at once (in the current turn), not at the next turn tick
      const mt = conn.match, cmds = [{ b: m.b, n: Math.max(1, Math.min(16, m.n | 0)) }];
      for (const c of mt.conns) this.send(c, { t: 'turn', n: mt.turn, cmds });
    } else if (m.t === 'evt' && conn.peer && typeof m.b === 'string' && m.b.length < 512) {
      // a battle event (an emote or text): shown to the opponent at once, outside the turns, and still on the result
      // screen after the match is finished (the pair lasts until one of them queues again or disconnects)
      // (only in the sender's own name: vint kind, vint 0, vint account id, then a few bytes)
      if (this.emoteOk(conn, m.b)) this.send(conn.peer, { t: 'evt', b: m.b });
    } else if (m.t === 'tk' && conn.match) {
      // the game's battle tick, for the opponent's game (the two clocks are kept together)
      const n = m.n | 0; if (n < 0 || n > 20 * 60 * 8) return;
      conn.match.result.lastTick[conn.side] = Date.now();
      for (const c of conn.match.conns) if (c !== conn) this.send(c, { t: 'tk', n });
    } else if (m.t === 'ready' && conn.match) {
      conn.match.ready.add(conn.side);
      if (conn.match.ready.size === 2) this.clock(conn.match);
    } else if (m.t === 'end' && conn.match) {
      const cr = Array.isArray(m.crowns) ? m.crowns.slice(0, 2).map(c => Math.min(3, Math.max(0, c | 0))) : [];
      if (cr.length !== 2 || conn.match.ended.has(conn.side)) return;
      conn.match.result.crowns[conn.side] = cr;
      conn.match.ended.add(conn.side); this.state.waitUntil(this.keep(conn.match.id));
      if (conn.match.ended.size === 2 || conn.match.conns.length === 1) this.finish(conn.match);
    }
  }

  leaveQueue(conn) {
    this.queue = this.queue.filter(c => c !== conn);
    if (conn.room) { const r = this.rooms.get(conn.room); if (r && r.conn === conn) this.rooms.delete(conn.room); conn.room = null; }
  }

  async pair(a, b) {
    const fight = [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, '0')).join('');
    try { await this.env.LOBBY.get(this.env.LOBBY.idFromName('fight-' + fight)).fetch('https://relay/expect', { method: 'POST', body: JSON.stringify([a.who.lo, b.who.lo]) }); }
    catch (e) { for (const c of [a, b]) this.send(c, { t: 'again' }); return; }
    for (const c of [a, b]) this.send(c, { t: 'go', fight });
  }

  start(a, b, extra) {
    const match = { conns: [a, b], turn: 0, pending: [], ended: new Set(), ready: new Set(), wait: 0, seed: (Math.random() * 0x7fffffff) | 0, timer: 0 };
    a.match = b.match = match; a.side = 0; b.side = 1; a.peer = b; b.peer = a; a.tick = b.tick = 0;
    const now = Date.now(), id = a.lobby + '.' + [...crypto.getRandomValues(new Uint8Array(8))].map(x => x.toString(16).padStart(2, '0')).join('');
    match.result = { players: [a.player, b.player], crowns: [null, null], left: new Set(), lastTick: [now, now], taken: new Set(),
                     friendly: !!(extra && extra.friendly), tournament: !!(extra && extra.tournament), seed: match.seed, at: now };
    for (const [k, r] of this.results) if (now - r.at > 20 * 60000) this.results.delete(k);   // kept 20 minutes
    this.results.set(id, match.result); match.id = id; this.state.waitUntil(this.keep(id));
    const players = [a.player, b.player];
    for (const c of match.conns) this.send(c, Object.assign({ t: 'match', id, side: c.side, seed: match.seed, players }, extra));
    this.matches.add(match);
    // the turn clock starts when both games have loaded the battle ('ready'; at most 15 s after the match): started
    // earlier it ran ahead of the games, and every card waited that much before it appeared
    match.wait = setTimeout(() => this.clock(match), 15000);
  }

  clock(match) {
    if (match.timer || !this.matches.has(match)) return;
    clearTimeout(match.wait);
    // the turn clock; a battle is at most 6 minutes (3 + 3 of overtime in a friendly battle), the clock
    // stops a little after that
    match.timer = setInterval(() => {
      match.turn++;
      const cmds = match.pending; match.pending = [];
      for (const c of match.conns) this.send(c, { t: 'turn', n: match.turn, cmds });
      if (match.turn > 2 * 60 * 8) this.finish(match);
    }, 500);
  }

  unpair(conn) {
    if (conn.peer && conn.peer.peer === conn) conn.peer.peer = null;
    conn.peer = null;
  }

  // the opponent left: the match stays open for the other game's report of how it ended
  alone(match, gone) { clearInterval(match.timer); clearTimeout(match.wait); match.timer = 0; gone.match = null; match.conns = match.conns.filter(c => c !== gone); }

  finish(match) {
    if (!this.matches.has(match)) return;
    clearInterval(match.timer); clearTimeout(match.wait); this.matches.delete(match);
    for (const c of match.conns) { c.match = null; c.side = -1; }
  }

  onClose(conn) {
    this.leaveQueue(conn);
    this.unpair(conn);
    const match = conn.match;
    if (match) {
      match.result.left.add(conn.side); this.state.waitUntil(this.keep(match.id));
      for (const c of match.conns) if (c !== conn) this.send(c, { t: 'gone' });
      if (match.ended.size) this.finish(match); else this.alone(match, conn);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/health')) return new Response('ok');
    // which object: named by the site for players; from the room or match id for the site's own questions
    const own = /^\/(room)\/([0-9a-f]{32})$|^\/match\/((?:fight|room)-[0-9a-f]{32})\.[0-9a-f]{16}$/.exec(url.pathname);
    const name = own ? (own[1] ? 'room-' + own[2] : own[3]) : request.headers.get('X-CR-Lobby') || '';
    if (url.pathname === '/expect') return new Response('no', { status: 404 });          // between objects only
    if (!/^(arena-\d|(fight|room)-[0-9a-f]{32})$/.test(name)) return new Response('no lobby', { status: 400 });
    const lobby = env.LOBBY.get(env.LOBBY.idFromName(name));
    return lobby.fetch(request);
  },
};
