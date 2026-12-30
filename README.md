# IF YOU WANT THE ACTUAL GAME: https://github.com/ts-dev-debug-v2/ClashRoyaleWebport
# Clash Royale Webport Server

The multiplayer server for the Clash Royale web port by TS (https://nostaliga.fun). It keeps the accounts and cloud saves, and
runs matchmaking, live battles, trophies and seasons, clans (chat, donations, friendly battles, mail), the inbox and TV Royale.

Run it on your own computer, a VPS or your own Cloudflare account. **The game itself is not included**, only the server.

This is a fan project. It is not made, endorsed or supported by Supercell. Its accounts are separate from Supercell accounts.

## Point the game at your server

Near the top of the script in the game's `index.html`:

```js
const endpoint = "https://nostaliga.fun";
```

Change it to the address of your server, for example `"https://cr.example.com"` or `"http://localhost:8080"`. No slash or path at
the end. Leave it empty (`""`) when the game and the server share the same address.

Players on different servers do not see each other: each server has its own accounts, clans and rankings.

## Run it on any computer

You need [Node.js](https://nodejs.org) 20 or newer.

```
git clone https://github.com/TS-DEV-DEBUG-V2/ClashRoyaleWebportServer-
cd ClashRoyaleWebportServer-
npm install
npm start
```

It listens on http://localhost:8080. Check it with `npm test`.

| Setting (environment variable) | Default | |
|---|---|---|
| `PORT`, `HOST` | `8080`, `0.0.0.0` | where it listens |
| `DATA_DIR` | `./data` | accounts, saves, clans and replays. **Back this folder up** |
| `GAME_DIR` | `./public` | optional: put the web port's files here and the server also serves the game, at `/` |
| `CR_ALLOWED_ORIGINS` | `*` | websites whose game page may use this server, e.g. `https://a.com,https://b.com` |
| `TRUST_PROXY` | off | set to `1` only behind a reverse proxy, so players' real addresses are used |

Run one copy of the server per data folder.

### With Docker

```
docker build -t crserver .
docker run -d --restart unless-stopped -p 8080:8080 -v crdata:/app/data crserver
```

### Letting other people play

A game page opened over `https://` can only talk to an `https://` server (`http://localhost` is the exception). So for the
internet, put something that adds HTTPS in front and start the server with `TRUST_PROXY=1 HOST=127.0.0.1`. With
[Caddy](https://caddyserver.com), this is the whole configuration:

```
cr.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

## Run it on Cloudflare

With a Cloudflare account and R2 turned on in its dashboard:

```
npm install
npx wrangler login
npm run deploy
```

It prints the server's address (`https://clashroyale-webport-server.<you>.workers.dev`): use that as the `endpoint`.

## Good to know

- If the game page is on a different website than the server, players sign in again after each reload. On the same site they
  stay signed in.
- The page serving the game must send `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`, because the game uses threads. With `GAME_DIR` this server does it for you.
- Passwords are stored only as salted PBKDF2 hashes. Trophies come from the relay's own record of each match, not from what a
  game claims.

## What is where

| | |
|---|---|
| `src/api.js` | accounts, saves, trophies, clans, inbox, TV Royale (`/api/clashroyale/...`) |
| `src/gate.js` | checks the session before a player reaches the relay |
| `src/relay.js` | matchmaking and battles over WebSocket (`/clashroyale-relay/ws`) |
| `src/worker.js` | puts them together; runs as it is on Cloudflare |
| `node.js` | runs the same code on Node: file storage, WebSockets |
