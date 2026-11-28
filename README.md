# 🎬 FilmBluesia

Vietnamese movie streaming, done fast 🚀 — browse, search, and watch at [phim.bluesia.net](https://phim.bluesia.net).

Engineering rules live in [CLAUDE.md](CLAUDE.md); this page is the short tour.

## ✨ What it does

- 🔍 Browse & search a canonical VN catalog merged by the Blueflare backend
- 📱 Stream via device-aware embeds or native HLS — mobile-first, always
- ⭐ Favorites & watch history in `localStorage` for guests, synced to the account when signed in
- ⚡ Server-rendered on our own VPS; Cloudflare only does DNS/TLS/CDN duty

## 🧰 Stack

| What | How |
|---|---|
| 🖥️ Pages | Next.js 16 App Router + React 19 Server Components, Tailwind CSS 4 |
| 🐳 Runtime | Node 26 standalone containers behind Caddy, Cloudflare as plain proxy/CDN |
| 🎞️ Catalog/images | Blueflare API (`backend/`) + `img.bluesia.net` image cache, two variants `/i/m/` and `/i/d/` |
| 📡 Providers | NguonC primary, KKPhim fills the gaps; TMDB/MDBList enrichment |
| 🗄️ Data/cache | PostgreSQL + Valkey + Next render cache |
| 💾 Backup | Optional daily dump to any S3-compatible store once `BACKUP_S3_*` is set |
| ▶️ Video | provider embeds + lazy hls.js light; video bytes never pass through us |

## 🏃 Run locally

```bash
cd frontend
npm install
npm run dev        # http://localhost:3000
npm run build      # production build
npm run start      # serve the standalone build
```

## 🚢 Deploy on the VPS

The codebase (`/home/ubuntu/blueflare`) and the runtime stack (`/opt/stacks/blueflare`: `compose.yml`,
`.env`, `deploy/`, `data/images/`) are separate directories
([backend/OPERATIONS.md](backend/OPERATIONS.md#runtimecodebase-split)).

First boot on a fresh Ubuntu VPS installs Docker and Caddy, creates the stack directory, generates
`.env` with random secrets and adds both Caddy site blocks. It does not start containers unless
given `--deploy`, so you can review `.env` (especially `TMDB_API_KEY`) first:

```bash
git clone git@github.com:O365ServeronMS/blueflare.git /home/ubuntu/blueflare
/home/ubuntu/blueflare/infra/scripts/bootstrap-vps.sh   # --deploy to build and start
```

After that, ship a pushed `main` with the deploy script. It builds only the changed services,
health-gates them and rolls back on failure:

```bash
scripts/deploy.sh --dry-run    # preview
scripts/deploy.sh              # deploy
scripts/rollback.sh            # back to the previous images
```

⚠️ Never run `docker compose down -v`: `-v` deletes the named volumes, i.e. all of PostgreSQL.
Backup and restore: [backend/OPERATIONS.md](backend/OPERATIONS.md#backup-and-restore).

## 🗂️ Project layout

```
frontend/          # Next.js app: src/app, components, lib, public, Dockerfile
backend/           # VPS origin: API, worker, migrations, tests, Dockerfile
infra/             # compose.yml, scripts/ (bootstrap, sync, env, backup), cloudflare/, backup/
scripts/           # deploy, rollback, verify, stress
```

## ✅ The gate

```bash
scripts/verify.sh              # whole checklist
(cd frontend && npm test && npm run build)
(cd backend && node --test)
```
