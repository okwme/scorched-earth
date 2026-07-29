# SCORCHED 💥

A browser-based, multiplayer **artillery duel** inspired by Wendell Hicken's
classic **Scorched Earth** (1991 shareware). Take turns lobbing shells across
procedurally-generated, deformable terrain — mind the wind, blow up your friends,
be the last tank standing.

**▶ Play:** see the live Netlify link in the repo description.

## Features

- 🎯 Turn-based artillery: angle, power, wind, multiple weapons (Baby Missile, Missile, Nuke, Tri-Blast)
- 🏔️ Fully **deformable terrain** — craters, collapses and fall damage
- 🌐 **Multiplayer rooms** — share a 4-letter code, up to 6 players
- 🤖 **Practice mode** vs AI (works fully offline)
- 📱 Mouse, keyboard (← → angle, ↑ ↓ power, Space fire) and touch controls
- ⚡ Zero-build static frontend + a tiny WebSocket relay

## Architecture

```
public/            static frontend  → Netlify (autodeploy on push)
  index.html
  style.css
  game.js          terrain, physics, rendering, input, AI, netcode
  config.js        relay URL
server/            WebSocket relay   → fly.io
  server.js        rooms + turn order + wind (NO physics)
  Dockerfile
  fly.toml
```

The relay never simulates the game. The **acting player is authoritative** for
its own shot and broadcasts a full snapshot each turn, so there is no
cross-browser physics desync and the server footprint stays minimal (one small
shared-cpu machine that scales to zero when idle).

## Local development

```bash
# frontend
cd public && python3 -m http.server 8123      # open http://localhost:8123

# relay (client auto-targets ws://localhost:8080 on localhost)
cd server && npm install && PORT=8080 npm start
```

## Deploy

```bash
# relay
cd server && fly launch --now      # or: fly deploy

# frontend autodeploys from this repo via Netlify
```

## Credits

Game concept inspired by **Scorched Earth** by Wendell Hicken (1991).
This is an original from-scratch reimplementation for the browser.
