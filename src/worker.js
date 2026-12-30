// The whole server as one request handler: the accounts/clans/TV API (api.js), the door to the relay (gate.js) and the relay
// itself (relay.js). Cloudflare runs this file as it is (wrangler.toml); node.js runs it on any computer.
import { onRequest as api } from './api.js';
import { onRequest as gate } from './gate.js';
import relay, { Lobby } from './relay.js';
export { Lobby };

const cors = request => ({
  'Access-Control-Allow-Origin': request.headers.get('Origin') || '*',
  'Access-Control-Allow-Credentials': 'true',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
  'Vary': 'Origin',
});

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    const all = Object.assign({}, env, { CR_RELAY_SVC: { fetch: (r, i) => relay.fetch(r instanceof Request ? r : new Request(r, i), env) } });
    if (path === '/clashroyale-relay/ws') return gate({ request, env: all });
    if (path.startsWith('/api/clashroyale/')) {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(request) });
      let r;
      try {
        r = await api({ request, env: all, params: { path: path.slice(17).split('/').filter(Boolean).map(decodeURIComponent) }, waitUntil: p => ctx.waitUntil(p) });
      } catch (e) {
        console.error(request.method, path, e);
        r = new Response('{"error":"Internal server error"}', { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
      r = new Response(r.body, r); for (const [k, v] of Object.entries(cors(request))) r.headers.set(k, v);
      return r;
    }
    if (path === '/' || path === '/health') return new Response('Clash Royale web port server: running.\nPut this address in the game page: const endpoint = "' + new URL(request.url).origin + '";\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    return new Response('Not found', { status: 404 });
  },
};
