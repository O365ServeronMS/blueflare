# FilmBluesia — engineering guide

Where another doc disagrees, this file wins. Area rules load on demand from
[backend/CLAUDE.md](backend/CLAUDE.md) and [frontend/CLAUDE.md](frontend/CLAUDE.md); debugging starts
at the [debug playbook](backend/OBSERVABILITY.md#debug-playbook).

## Architecture

FilmBluesia (`phim.bluesia.net`): Next.js 16 + React 19 App Router in a Node 26 standalone container
on the VPS, behind Caddy (`127.0.0.1:3100`); Cloudflare is only DNS/TLS/proxy/CDN (no Astro, Worker,
Pages Function, edge runtime or static-host rewrite). `backend/` holds the API, the provider sync
worker, PostgreSQL, Valkey and the image cache behind `img.bluesia.net`. Server Components call the API
over the Docker network (`INTERNAL_CATALOG_URL`); client components own playback. n8n (internal, UI on
loopback only) can drive the worker's sync cycle; the logic stays in `backend/src`. Favorites/history
live in `localStorage` for guests and sync to the account when signed in (the history row carries the
last watched episode). NguonC is primary metadata, KKPhim fills gaps and alternate streams. Video
bytes are never proxied.

## The running stack

Eight compose services, two `Exited (0)` or idle by design:

| Service | Role |
| --- | --- |
| `frontend` | `frontend/src/server/cluster.mjs`: balancer on :3000 in front of `FRONTEND_WORKERS` (3) Next workers, published on `127.0.0.1:3100` |
| `api` | catalog API + image cache origin, `127.0.0.1:3200`; runs migrations at boot (so does `worker`, under one advisory lock) |
| `worker` | provider sync cycle, enrichment, identity passes, AI match loop, catalog audit, prewarm |
| `postgres` | canonical metadata, volume `postgres-data` |
| `valkey` | JSON response cache and the list-order snapshot (`catalog:snapshot:*`); `allkeys-lru`, capped |
| `image-cache-init` | one-shot `mkdir`+`chown` of the image cache dir, then `Exited (0)` |
| `backup` | offsite dump when the `BACKUP_S3_*` endpoint and keys are set (`BACKUP_ENABLED=false` pauses it); idles otherwise |
| `n8n` | pinned image, `127.0.0.1:5678` (SSH tunnel); calls the worker's phases when `WORKER_ORCHESTRATOR=n8n` ([OPERATIONS.md](backend/OPERATIONS.md#n8n)) |

Containers are `blueflare-<service>`; services reach each other by service name, never container name. `api` (uid 1000) waits for `image-cache-init` to own the bind mount.

## Background jobs

None may move into a request path, and no request path may call a provider, TMDB, MDBList or a model.

- Sync cycle (crawl, stale sources, images, identity, merge, enrichment, invalidation, prewarm):
  `worker`, every `SYNC_INTERVAL_MS`, or phase by phase on n8n's schedule with the worker's own loop as
  fallback ([SYNC.md](backend/SYNC.md#who-drives-the-cycle)).
- TMDB AI match: `worker`, own loop every `TMDB_MATCH_AI_LOOP_MS` ([IDENTITY.md](backend/IDENTITY.md#ai-match)).
- Catalog audit: `worker`, weekly at `CATALOG_AUDIT_DAY`/`CATALOG_AUDIT_HOUR` Vietnam time
  ([IDENTITY.md](backend/IDENTITY.md#catalog-audit-weekly)).
- Image cache sweep: `api`, hourly; evicts above `IMAGE_CACHE_MAX_BYTES` ([SYNC.md](backend/SYNC.md#images)).

Know before touching a job:

- Hiding (`catalog_state='unavailable'`) is how a row leaves the catalog. Only stale sources,
  duplicate merge and identity merges delete rows ([backend/CLAUDE.md](backend/CLAUDE.md#sync-and-catalog));
  `STALE_SOURCE_MODE=apply` (the default) **hard-deletes** a movie left with no available source,
  cascading to its user favorites/history, reviews and aliases; only the backup undoes it.
- Every TMDB identity write goes through `backend/src/tmdbIdentity.js` and is logged in
  `tmdb_identity_changes` (undoable), except the upsert's own provider fill.
- Each identity pass has a `*_MODE=off|dry-run|apply`. Never delete a non-default `*_MODE` from the
  stack `.env`: the code default may be `off` or `dry-run`.

## Commands

Frontend commands run from `frontend/` (or `npm --prefix frontend <cmd>`).

| Command | What it does |
| --- | --- |
| `npm run dev` / `build` / `start` / `preview` | dev on :3000 / production build / `.next/standalone/server.js` / serve the standalone build |
| `npm test` / `cd backend && node --test` | vitest (frontend) / backend suite |
| `scripts/verify.sh [--changed] [--full\|--full-only] [--ci]` | the verification checklist ([TESTING.md](TESTING.md#verification)) |
| `scripts/e2e.sh [--update-snapshots]` | browser E2E in the pinned Playwright container |
| `scripts/deploy.sh [--dry-run] [--skip-ci] [svc...\|all]` | wait for HEAD's green CI run, build changed services, recreate, health gate, auto-rollback; then import and publish the n8n workflows ([OPERATIONS.md](backend/OPERATIONS.md#deploy-and-rollback)) |
| `scripts/rollback.sh [--dry-run] [svc...]` | swap services back to their `:prev` images |

Both print an `ACTION (by hand)` Cloudflare purge reminder when `frontend` is involved. A rollback
moves images only (it does not undo migrations or synced stack files) and unpublishes an n8n workflow that
does not match the worker. Workflows live in `infra/n8n/workflows/`; an import overwrites any UI edit.

Repo `/home/ubuntu/blueflare`; stack `/opt/stacks/blueflare` (`compose.yml`, `.env`, `deploy/`,
`data/images/`, `backups/`), built from the repo through `BLUEFLARE_SRC`. `infra/` is the source of
truth that `infra/scripts/sync-stack.sh` copies over ([OPERATIONS.md](backend/OPERATIONS.md#runtimecodebase-split)).
**Do not run a production restart, a sync, or a Caddy reload unless explicitly requested.**

## Invariants

### Data and navigation

- Catalog data comes only from the repository-owned API. Server fetches use the Docker hostname.
- Public list/search/detail routes preserve query parameters (one exception, `/list` keeps only
  `sort` and `page`: [frontend/CLAUDE.md](frontend/CLAUDE.md#routing-and-data)).
  `returnTo=<encoded path+search>` is the only category-context mechanism; no hash fragments.
- Pagination is the compact window in [frontend/CLAUDE.md](frontend/CLAUDE.md#pagination); page
  links keep type and filters.

### Images

- Exactly two variants: `/i/m/` portrait (480x720) and `/i/d/` landscape (1280x720). Live URLs are
  **path-only, keyed by `image_assets.id`** (`/i/{m,d}/<uuid>.webp`). The old HMAC `?url=&sig=` form
  in `images.js` is still accepted but nothing emits it: no new callers, never a third variant.
- `/data/images` has exactly one writer, the `api` service; anything else mounts it read-only.

### Accounts and auth

- `/api/auth/*` and `/api/me/*` are per-user and never cached (no `getOrBuild`, no response cache;
  the only Valkey use is the rate-limit counters `auth:rl:*`).
- Reachable only through the Next proxy on `phim.bluesia.net` (`frontend/lib/account-proxy.ts`): Caddy
  404s them on `img.bluesia.net`, and `@authdirect` 403s `/api/auth/*` from peers outside the
  Cloudflare ranges, which must match `CLOUDFLARE_RANGES` in `account-proxy.ts`
  ([CLOUDFLARE.md](infra/CLOUDFLARE.md#caddy-authdirect-rule)).
- Session cookie `bf_session` is HttpOnly, SameSite=Lax. Limits: [backend/CLAUDE.md](backend/CLAUDE.md#accounts).

### Caching and revalidation

- Next render-cache tags and Valkey/API cache keys never vary by `returnTo`, cookies, authorization,
  user agent or analytics parameters.
- Next's `"use cache"` store is per process, so `cluster.mjs` replays every `/api/internal/revalidate`
  POST (POST-only, secret-protected, not public through Caddy) to all workers and answers 2xx only if
  all did. Never point the worker at a single worker port.
- Public HTML is HTTP 200 even when a stream errors, so Cloudflare can cache an error page; hence
  the 60 s edge TTL ([CLOUDFLARE.md](infra/CLOUDFLARE.md#cache-boundaries)) and the
  `notFound()`-only-on-404 rule in [frontend/CLAUDE.md](frontend/CLAUDE.md).

### AI calls

Every model call goes through `backend/src/ai/` (`getAi().chat|json(role, …)`); no other file calls
an LLM over HTTP, reads AI env or implements fallback ([AI.md](backend/AI.md)).

## Backup and recovery

PostgreSQL is the only irreplaceable state ([every store](backend/ARCHITECTURE.md#data-stores)). The `backup` service and the rebuild
runbook: [OPERATIONS.md](backend/OPERATIONS.md#backup-and-restore). Third-party keys (`TMDB_API_KEY`,
`OPENROUTER_API_KEY`, `MDBLIST_API_KEYS`) cannot be regenerated; keep a copy off the machine.

## Environment keys

`backend/.env.example` is the only env catalogue. A live `KEY=value` line must exist in the stack
`.env` (secrets, hosts, `POSTGRES_VOLUME`, `ADMIN_EMAILS`, the MATCH models, four identity `*_MODE`;
`infra/scripts/apply-env.sh` fails the deploy otherwise); a `# KEY=value` line is a knob at its code
default, kept out of `.env` unless changed. A new key is live only when the code has no safe default; a secret
only a non-default mode needs (`WORKER_CONTROL_TOKEN`, for `WORKER_ORCHESTRATOR=n8n`) stays commented.
`api`/`worker` load the whole `.env`; `frontend`/`backup`/`n8n` only the keys under their `environment:`
in `infra/compose.yml`. Never print the stack `.env`.

## Verification

`scripts/verify.sh` runs the fast tier and exits non-zero on any failure; every check and flag is in
[TESTING.md](TESTING.md#verification). GitHub CI runs it plus worker-cycle and E2E, and `deploy.sh`
waits for that run. `node --test` must be fully green; if `providers.test.js` fails with
`Cannot find package 'pg'`, run `npm ci` in `backend/`, never skip or delete the test. Production
checks are read-only local agents writing to `~/.claude/reports/blueflare/`: `prod-tester` (`quick`
after each deploy, `full` on request), `prod-stress-tester` only when the user asks.

## Documentation map

Each fact has one home. Every topic doc opens with "Owns / Not here".

- `CLAUDE.md` (this file, wins on conflict): architecture, stack, jobs, commands, cross-cutting
  invariants. `backend/CLAUDE.md`, `frontend/CLAUDE.md`: source maps, area rules, change checklists
  (frontend: pagination). `README.md`: overview for humans.
- `TESTING.md`: verify.sh checks, test layers and kit, coverage ratchet, E2E baselines, CI.
- `backend/ARCHITECTURE.md` request path, cache layers, accounts, data stores; `backend/API.md` endpoint
  contracts; `backend/SYNC.md` sync cycle, stale sources, merge, enrichment, invalidation, image jobs;
  `backend/IDENTITY.md` identity passes, catalog audit, report/undo scripts; `backend/AI.md` AI module
  and AI env; `backend/OPERATIONS.md` runtime/codebase split, deploy, backup/restore, Caddy, upgrades;
  `backend/OBSERVABILITY.md` debug playbook, signals, logs, alerts, host stalls;
  `backend/.env.example` every environment variable, default and meaning.
- `infra/CLOUDFLARE.md`: edge cache rules, auth hardening, Caddy `@authdirect`.
  `frontend/DESIGN.md`, `frontend/design/`: UI direction; design tokens.

There is no `docs/` directory; if one appears it holds only plans in progress, deleted when finished.
