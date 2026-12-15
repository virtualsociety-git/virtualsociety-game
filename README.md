# VirtualSociety Web3

A multiplayer 3D city arena for `.virtualsociety` domain holders on `virtualsociety.top`.

Players sign in with a wallet (SIWE) or as a guest, walk a procedurally generated district,
play the run, and post a score to a leaderboard that only counts verified district matches.
Communities chat in a live drawer, and a holder can attach the domains they own to their
account so their name is the one shown in the city.

## What it is made of

| | |
|---|---|
| `server.ts` | one Express server: auth, domains, leaderboard, chat, and the WebSocket |
| `src/` | the React + three.js client, bundled by Vite |
| `data/virtualsociety-state.json` | the state file the server writes, created on first boot |

The client is a single-page app. In production `server.ts` serves `dist/` and answers every
unknown path with `index.html`, because the district is a client-side route.

## Run it

```bash
npm install
npm run dev          # Vite middleware on http://localhost:3000
```

Production:

```bash
npm install
npm run build        # writes dist/
NODE_ENV=production npm start
```

Node 22.18 or newer, because `start` runs the TypeScript server directly.

Before shipping a change:

```bash
npm run check        # types only
npm test             # server contract tests + the game rules
```

## Deployment

`dist/` is committed, and the host does not build it. The deploy builds in a
512 MB container, which cannot hold the Vite build of this client; the built
client is what production serves, so it travels in the repository.

After changing anything under `src/`:

```bash
npm run build      # rewrites dist/
```

and commit `dist/` with the change. Otherwise production keeps serving the old
client, and nothing complains.

The host runs `npm install --omit=dev` and `NODE_ENV=production node server.ts`.
Four packages are installed at runtime - `express`, `ws`, `ethers`, `dotenv` -
because everything else is only needed to build the client.

## Environment

| variable | needed | what it does |
|---|---|---|
| `SESSION_SECRET` | production | signs sign-in sessions, 32+ characters. Unset in production is a hard boot failure, because a random key per boot logs every player out |
| `TRUST_PROXY` | behind a proxy | how many proxies sit in front. Defaults to `1` when `NODE_ENV=production`, `false` otherwise. Without it every visitor shares the proxy's IP and the rate limits become global |
| `DATA_DIR` | optional | where `virtualsociety-state.json` is written. Defaults to `./data`, which must be writable |
| `FREENAME_API_KEY` | optional | raises the rate limit on `.virtualsociety` name lookups. The public resolver answers without it |
| `POLYGON_RPC_URL` | optional | comma-separated Polygon RPC endpoints. Defaults to public ones |
| `CSP_HEADER_VALUE` | optional | only `frame-ancestors` is read, to allow framing by one origin. Defaults to `'none'` |

None of these are in the repository. See `.env.example`.

## Things worth knowing before changing it

**The leaderboard is verified from the server, not the browser.** A run is recorded only when
the server saw that run in a live district room alongside at least one other verified
`.virtualsociety` owner. A score submitted by a client that did not play that run is refused.

**State lives in one JSON file** (`data/virtualsociety-state.json`), written on change. A
machine without a persistent disk keeps it for the life of the process only: leaderboard rows
and attached domains do not survive a restart or a deploy.

**The resolver is public and free**, so nothing here depends on credentials. A name that is
not registered answers 404, and the server treats that as "not registered" rather than an
error. It never claims a name is available.
