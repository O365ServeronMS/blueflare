# FilmBluesia — engineering guide

The authoritative description of how the project is built and run; where another doc disagrees,
this file wins. Area rules load on demand from [backend/CLAUDE.md](backend/CLAUDE.md) and
[frontend/CLAUDE.md](frontend/CLAUDE.md). Debugging starts at the
[debug playbook](backend/OBSERVABILITY.md#debug-playbook).

## Architecture

FilmBluesia (`phim.bluesia.net`) is a Next.js 16 + React 19 App Router app rendered by a Node 26
standalone container on the VPS. Caddy terminates the public site and proxies to `127.0.0.1:3100`;
Cloudflare is only the DNS/TLS/proxy/CDN layer. There is no Astro, frontend Worker, Pages Function,
edge runtime or static-host rewrite.

`backend/` holds the API, the provider sync worker, PostgreSQL, Valkey and the image cache behind
`img.bluesia.net`. Server Components call the API over the Docker network (`INTERNAL_CATALOG_URL`);
browser components own playback. Favorites/history live in browser `localStorage` for guests and
sync to the account when signed in; the last watched episode per movie sits on the PostgreSQL
history row. NguonC is primary metadata, KKPhim fills gaps and alternate streams. Video bytes are
never proxied.

## The running stack

Seven compose services. Two of them sit at `Exited (0)` or idle by design:

| Service | Role |
| --- | --- |
| `frontend` | `frontend/src/server/cluster.mjs`: balancer on :3000 in front of `FRONTEND_WORKERS` (3) Next workers, published on `127.0.0.1:3100` |
| `api` | catalog API + image cache origin, `127.0.0.1:3200`; runs migrations at boot (so does `worker`, under one advisory lock) |
| `worker` | provider sync cycle, enrichment, identity passes, AI match loop, catalog audit, prewarm |
| `postgres` | canonical metadata, volume `postgres-data` |
| `valkey` | JSON response cache and the list-order snapshot (`catalog:snapshot:*`, [backend/ARCHITECTURE.md](backend/ARCHITECTURE.md#cache)); `allkeys-lru`, capped |
| `image-cache-init` | one-shot `mkdir`+`chown` of the image cache dir, then `Exited (0)` |
| `backup` | offsite dump when the `BACKUP_S3_*` endpoint and keys are set (`BACKUP_ENABLED=false` pauses it); idles otherwise |

Host-side container names are `blueflare-<service>`; service-to-service traffic uses the service
DNS names (`frontend`, `api`, `postgres`, `valkey`), never the container names. `api` waits for
`image-cache-init`, because it runs as uid 1000 and could not write a root-owned bind mount.

## Background jobs

None of these may be moved into a request path, and no request path may call a provider, TMDB,
MDBList or a model.

| Job | Where, when | Doc |
| --- | --- | --- |
| Provider sync cycle: crawl/backfill, stale sources, image heal, provider ids, duplicate merge, enrichment (ratings, TMDB recommendations/credits/reviews, cast match, promotion, season inference), invalidation, prewarm | `worker`, every `SYNC_INTERVAL_MS` | [SYNC.md](backend/SYNC.md#cycle-order) |
| TMDB AI match | `worker`, own loop every `TMDB_MATCH_AI_LOOP_MS` | [IDENTITY.md](backend/IDENTITY.md#ai-match) |
| Catalog audit | `worker`, weekly at `CATALOG_AUDIT_DAY`/`CATALOG_AUDIT_HOUR` Vietnam time | [IDENTITY.md](backend/IDENTITY.md#catalog-audit-weekly) |
| Image prewarm | `worker`, end of every cycle; mounts `/data/images` read-only | [SYNC.md](backend/SYNC.md#images) |
| Image cache sweep | `api`, hourly; evicts above `IMAGE_CACHE_MAX_BYTES` | [SYNC.md](backend/SYNC.md#images) |

Destructive or identity-changing behaviour to know before touching a job:

- `STALE_SOURCE_MODE=apply` (the default) **hard-deletes** a movie left with no available source,
  cascading to its user favorites/history, reviews and aliases; only the backup undoes it.
- Every TMDB identity write goes through `backend/src/tmdbIdentity.js` and is logged in
  `tmdb_identity_changes` (undoable); the one exception is the upsert's own provider fill.
- Hiding (`catalog_state='unavailable'`) is the normal way a row leaves the catalog. Only stale
  sources, duplicate merge and identity merges delete rows ([backend/CLAUDE.md](backend/CLAUDE.md#sync-and-catalog)).
- Each identity pass has a `*_MODE=off|dry-run|apply`. Never delete a non-default `*_MODE` from the
  stack `.env`: the code default may be `off` or `dry-run`.

## Commands

Frontend commands run from `frontend/` (or `npm --prefix frontend <cmd>`).

| Command | What it does |
| --- | --- |
| `npm run dev` | Next dev server on http://localhost:3000 |
| `npm run build` / `npm run start` / `npm run preview` | production build / `.next/standalone/server.js` / serve the standalone build |
| `npm test` | vitest, frontend |
| `cd backend && node --test` | backend suite |
| `scripts/verify.sh [--changed] [--full\|--full-only] [--ci]` | fast tier by default, see [Verification](#verification) |
| `scripts/e2e.sh [--update-snapshots]` | browser E2E in the pinned Playwright container ([TESTING.md](TESTING.md)) |
| `scripts/deploy.sh [--dry-run] [--skip-ci] [svc...\|all]` | wait for HEAD's green CI run, build changed services, recreate, health gate, auto-rollback; prints an `ACTION (by hand)` reminder to purge the `phim.bluesia.net` Cloudflare cache when `frontend` is involved |
| `scripts/rollback.sh [--dry-run] [svc...]` | swap services back to their `:prev` images; same purge reminder |

`scripts/deploy.sh` ships only a clean, pushed `main` whose HEAD has a green `ci.yml` run (`--skip-ci` aside), records the running rev in
`/opt/stacks/blueflare/.last-deploy` and tags each replaced image `:prev`. A rollback moves images
only; it does not undo migrations or synced stack files.

The repo lives at `/home/ubuntu/blueflare`; the stack runs from `/opt/stacks/blueflare` (`compose.yml`,
`.env`, `deploy/`, `data/images/`, `backups/`). `infra/compose.yml`, `infra/scripts/*` and
`infra/cloudflare/*.json` here are the source of truth; `infra/scripts/sync-stack.sh` copies them over
(scripts and JSON into `deploy/`), and Compose builds from the codebase through
`BLUEFLARE_SRC` ([OPERATIONS.md](backend/OPERATIONS.md#runtimecodebase-split)). **Do not run a
production restart, a sync, or a Caddy reload unless explicitly requested.**

## Invariants

### Data and navigation

- Catalog data comes only from the repository-owned API. Server fetches use the Docker hostname.
- Public list/search/detail routes preserve query parameters (one exception, `/list` keeps only
  `sort` and `page`: [frontend/CLAUDE.md](frontend/CLAUDE.md#routing-and-data)).
  `returnTo=<encoded path+search>` is the only category-context mechanism; no hash fragments.
- Pagination is the compact window in `frontend/PAGINATION.md`; page links keep type and filters.

### Images

- Exactly two variants: `/i/m/` portrait (480x720) and `/i/d/` landscape (1280x720). Live URLs are
  **path-only, keyed by `image_assets.id`** (`/i/{m,d}/<uuid>.webp`). The old HMAC `?url=&sig=` form
  in `images.js` is kept for compatibility but nothing emits it: no new callers, never a third variant.
- `/data/images` has exactly one writer, the `api` service; anything else mounts it read-only.

### Accounts and auth

- `/api/auth/*` and `/api/me/*` are per-user and never cached (no `getOrBuild`, no response cache;
  the only Valkey use is the rate-limit counters `auth:rl:*`).
- They are reachable only through the Next proxy on `phim.bluesia.net` (`frontend/lib/account-proxy.ts`).
  Caddy answers 404 for them on `img.bluesia.net`, and the `@authdirect` rule answers 403 for
  `/api/auth/*` unless the peer is in the Cloudflare ranges, which must match `CLOUDFLARE_RANGES` in
  `account-proxy.ts`. Both rules live in `infra/scripts/bootstrap-vps.sh`; an already-deployed
  Caddyfile is edited by hand ([CLOUDFLARE.md](infra/CLOUDFLARE.md#caddy-authdirect-rule)).
- Session cookie `bf_session` is HttpOnly, SameSite=Lax. API-side limits: [backend/CLAUDE.md](backend/CLAUDE.md#accounts).

### Caching and revalidation

- Next render-cache tags and Valkey/API cache keys never vary by `returnTo`, cookies, authorization,
  user agent or analytics parameters.
- Next's `"use cache"` store is per process, so `cluster.mjs` replays every
  `/api/internal/revalidate` POST to all workers and answers 2xx only if all did. Never point the
  worker at a single worker port.
- `/api/internal/revalidate` is POST-only, secret-protected and not public through Caddy.
- Public HTML is HTTP 200 even when a stream errors, so Cloudflare can cache an error page; hence
  the 60 s edge TTL ([CLOUDFLARE.md](infra/CLOUDFLARE.md#cache-boundaries)) and the
  `notFound()`-only-on-404 rule in [frontend/CLAUDE.md](frontend/CLAUDE.md).

### AI calls

Every model call goes through `backend/src/ai/` (`getAi().chat|json(role, …)`); no other file calls
an LLM over HTTP, reads AI env or implements fallback ([AI.md](backend/AI.md)).

## Backup and recovery

PostgreSQL is the only irreplaceable state; the table of what is irreplaceable, re-fetchable or
disposable is in [ARCHITECTURE.md](backend/ARCHITECTURE.md#data-stores). A new table must be added
there. The `backup` service dumps, verifies with `pg_restore --list`, uploads to an S3-compatible
store (`BACKUP_S3_*`, provider-neutral) and prunes both ends every `BACKUP_INTERVAL_SECONDS`. The
rebuild runbook is in [OPERATIONS.md](backend/OPERATIONS.md#backup-and-restore). Third-party keys
(`TMDB_API_KEY`, `OPENROUTER_API_KEY`, `MDBLIST_API_KEYS`) cannot be regenerated by bootstrap; keep a
copy off the machine. The 9router stack (`/opt/stacks/9router`) backs up its own volume.

## Environment keys

`backend/.env.example` is the only env catalogue. A live `KEY=value` line is a key the stack `.env`
must define (secrets, hosts, `POSTGRES_VOLUME`, `ADMIN_EMAILS`, the MATCH models, four identity `*_MODE`);
`infra/scripts/apply-env.sh` fails the deploy if one is missing. A `# KEY=value` line is a knob at its
code default: keep it out of the stack `.env` unless changing it. Make a new key live only when the
code has no safe default. `api` and `worker` load the whole `.env`; `frontend` and `backup` get only
the keys listed under their `environment:` in `infra/compose.yml`. Never print the stack `.env`.

## Verification

`scripts/verify.sh` runs the fast tier and exits non-zero if anything failed; flags combine, except `--full-only` with `--changed`:
`--changed` (only touched sections), `--full` (adds worker-cycle + E2E), `--full-only` (only those two), `--ci` (no production probes;
GitHub Actions runs it, and `deploy.sh` waits for that run). Layers, test kit, seed, baselines and CI: [TESTING.md](TESTING.md). The local
`verifier` agent runs it and reports only failures.

| Check | What | When |
| --- | --- | --- |
| `whitespace` | `git diff --check HEAD` | always |
| `backend` | non-gated `node --test` files under c8 | `backend/` changed |
| `backend-db` | `TEST_DATABASE_URL`-gated files (DB, Valkey, HTTP contract on a spawned `server.js`) against throwaway `bf-test-*` containers; `VERIFY_DB=0` skips | `backend/` changed |
| `vitest-scope` / `vitest` / `build` | test files inside the include globs; `vitest --coverage`; `npm run build` | `frontend/` changed |
| `coverage` | `scripts/coverage-ratchet.mjs check` against `coverage-baseline.json` | always (skips a side with no fresh summary) |
| `compose` | `docker compose … -f infra/compose.yml config --quiet` with `backend/.env.example` | `infra/` or `.env.example` changed |
| `shell` | `bash -n` on `scripts/`, `scripts/lib/`, `infra/scripts/`, `infra/backup/` | a shell script changed |
| `scripts` | `node --test scripts/*.test.mjs`: deploy CI gate, coverage ratchet | `scripts/` changed |
| `env-keys` / `env-stray` | live `.env.example` keys exist in the stack `.env` / warning for undocumented stack keys | `.env.example` changed / always; not `--ci` |
| `docs` | warning: broken links/anchors, CLAUDE.md over budget, doc missing from the map | a `.md` changed |
| `worker-cycle` / `e2e` | real `worker.js` against fake providers / `scripts/e2e.sh` (Playwright container) | `--full`/`--full-only`, CI |
| `smoke` / `revalidate` / `api-health` | live `/healthz`, list, movie, person pages; unauthenticated revalidate rejected; `/api/health` (warning) | always, not `--ci` |

`node --test` must be fully green; if `providers.test.js` fails with `Cannot find package 'pg'`,
run `npm ci` in `backend/`, never skip or delete the test. Production checks are separate and
read-only: the local `prod-tester` agent (`quick` after each deploy, `full` on request) writes to
`~/.claude/reports/blueflare/`; `prod-stress-tester` (`scripts/stress/stress-run.sh`) runs only when
the user asks.

## Documentation map

Each fact has one home. Every doc opens with "Owns / Not here".

| File | Owns |
| --- | --- |
| `CLAUDE.md` (this file) | architecture, stack, jobs, commands, cross-cutting invariants, verification; wins on conflict |
| `backend/CLAUDE.md` | backend source map, identity/AI/reviews/account rules, change checklists |
| `frontend/CLAUDE.md` | frontend source map, routing, cache, playback rules, change checklist |
| `README.md` | project overview for humans |
| `TESTING.md` | test layers, test kit, seed, coverage ratchet, E2E baselines, CI |
| `backend/README.md` | index of the backend docs and layout |
| `backend/ARCHITECTURE.md` | request path, cache layers, accounts, data stores |
| `backend/API.md` | endpoint contracts |
| `backend/SYNC.md` | worker sync cycle, stale sources, merge, enrichment, invalidation, image jobs |
| `backend/IDENTITY.md` | TMDB/IMDb identity passes, catalog audit, report/undo scripts |
| `backend/AI.md` | AI module: call API, roles, routing, fallback, AI env |
| `backend/OPERATIONS.md` | runtime/codebase split, deploy, backup/restore runbook, Caddy, upgrades |
| `backend/OBSERVABILITY.md` | debug playbook, signals, logs, alerts, host-stall runbook |
| `backend/.env.example` | every environment variable, default and meaning |
| `infra/CLOUDFLARE.md` | edge cache rules, auth hardening, Caddy `@authdirect` |
| `frontend/PAGINATION.md` | pagination algorithm, load-bearing |
| `frontend/DESIGN.md`, `frontend/design/` | UI direction; design tokens |

There is no `docs/` directory. If one appears it holds only plans still being executed; delete a
plan when it is finished.
