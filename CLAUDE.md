# FilmBluesia — engineering guide

Where another doc disagrees, this file wins. Area rules load on demand from
[backend/CLAUDE.md](backend/CLAUDE.md) and [frontend/CLAUDE.md](frontend/CLAUDE.md); debugging starts
at the [debug playbook](backend/OBSERVABILITY.md#debug-playbook).

## Architecture

FilmBluesia (`phim.bluesia.net`): Next.js App Router in a Node container on the VPS, behind Caddy;
Cloudflare is only DNS/TLS/proxy/CDN (no Astro, Worker, Pages Function, edge runtime or static-host
rewrite). Server Components call the API over the Docker network (`INTERNAL_CATALOG_URL`); client
components own playback. Favorites/history live in `localStorage` for guests and sync to the account
when signed in. NguonC is primary metadata, KKPhim fills gaps and alternate streams. Video bytes are
never proxied. Request path and owners: [ARCHITECTURE.md](backend/ARCHITECTURE.md#request-path).

Services are in `infra/compose.yml`; containers are `blueflare-<service>`, but services reach each
other by service name. `image-cache-init` at `Exited (0)` and an idle `backup` are normal.

## Background jobs

- No job may move into a request path, and no request path may call a provider, TMDB, MDBList or a
  model. All jobs run in `worker` ([SYNC.md](backend/SYNC.md), [IDENTITY.md](backend/IDENTITY.md))
  except the image cache sweep (`api`).
- Hiding (`catalog_state='unavailable'`) is how a row leaves the catalog, but
  `STALE_SOURCE_MODE=apply` (the default) **hard-deletes** a movie left with no available source,
  cascading to its user favorites/history (logged in `movie_deletions`, undoable). Every delete exception and the
  identity write path: [backend/CLAUDE.md](backend/CLAUDE.md#sync-and-catalog).
- Each identity pass has a `*_MODE=off|dry-run|apply`. Never delete a non-default `*_MODE` from the
  stack `.env`: the code default may be `off` or `dry-run`.

## Commands

| Command | What it does |
| --- | --- |
| `npm --prefix frontend test` / `cd backend && node --test` | vitest / backend suite |
| `scripts/verify.sh [--changed] [--full\|--full-only] [--ci]` | the verification checklist ([TESTING.md](TESTING.md#verification)) |
| `scripts/e2e.sh [--update-snapshots]` | browser E2E in the pinned Playwright container |
| `scripts/deploy.sh [--dry-run] [--fix] [--skip-ci] [svc...\|all]` | CI gate, build and recreate changed services, health gate and production check, auto-rollback, n8n import ([OPERATIONS.md](backend/OPERATIONS.md#deploy-and-rollback)) |
| `scripts/rollback.sh [--dry-run] [--to <release tag>\|undone] [svc...]` | put services back on their `:prev` (or a release's) images; `--to undone` rolls forward; migrations and synced stack files stay |

Both print an `ACTION (by hand)` Cloudflare purge reminder when `frontend` is involved. n8n workflows
live in `infra/n8n/workflows/`; an import overwrites any UI edit.

Repo `/home/ubuntu/blueflare`; stack `/opt/stacks/blueflare`, filled only by
`infra/scripts/sync-stack.sh` from `infra/`, the source of truth.
**Do not run a production restart, a sync, or a Caddy reload unless explicitly requested.**
**A push to `main` is a production deploy**: it goes live by itself once CI is green, or waits for Run workflow
([OPERATIONS.md](backend/OPERATIONS.md#automatic-deploy)). Push only when explicitly asked, as for a deploy. Never work in
`/home/ubuntu/blueflare-deploy`, the clone it deploys from.

## Invariants

- Catalog data comes only from the repository-owned API. Query parameters, `returnTo` and the compact
  pagination window: [frontend/CLAUDE.md](frontend/CLAUDE.md#routing-and-data).
- Every model call goes through `backend/src/ai/`; no other file calls an LLM over HTTP, reads AI env
  or implements fallback ([AI.md](backend/AI.md)).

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
- Session cookie `bf_session` is HttpOnly, SameSite=Lax.

### Caching and revalidation

- Next render-cache tags and Valkey/API cache keys never vary by `returnTo`, cookies, authorization,
  user agent or analytics parameters.
- Next's `"use cache"` store is per process, so `cluster.mjs` replays every `/api/internal/revalidate`
  POST (secret-protected, not public through Caddy) to all workers and answers 2xx only if all did.
  Never point the worker at a single worker port.
- Public HTML is HTTP 200 even when a stream errors, so Cloudflare can cache an error page; hence
  the 60 s edge TTL ([CLOUDFLARE.md](infra/CLOUDFLARE.md#cache-boundaries)) and the
  `notFound()`-only-on-404 rule in [frontend/CLAUDE.md](frontend/CLAUDE.md#routing-and-data).

## Backup and environment keys

- PostgreSQL is the only irreplaceable state ([every store](backend/ARCHITECTURE.md#data-stores));
  backup and rebuild: [OPERATIONS.md](backend/OPERATIONS.md#backup-and-restore). `TMDB_API_KEY` and
  `MDBLIST_API_KEYS` cannot be regenerated; keep a copy off the machine.
- `backend/.env.example` is the only env catalogue; its header says which keys the stack `.env` must
  define. A new key is live only when the code has no safe default; a secret only a non-default mode
  needs stays commented. `frontend`/`backup`/`n8n` see only the keys under their `environment:` in
  `infra/compose.yml`; `api`/`worker` see all but `BACKUP_S3_*`. Never print the stack `.env`.

## Verification

`scripts/verify.sh` runs the fast tier; GitHub CI runs it plus worker-cycle and E2E, and `deploy.sh`
waits for that run. `node --test` must be fully green; if `providers.test.js` fails with
`Cannot find package 'pg'`, run `npm ci` in `backend/`, never skip or delete the test. Production checks
are read-only: `scripts/prod-check.mjs` inside every deploy, and the local agents `prod-tester` (`quick` after
a deploy, `full` on request) and `prod-stress-tester` (only when the user asks).

## Documentation map

Each fact has one home; every topic doc opens with "Owns / Not here".

- `CLAUDE.md`, `backend/CLAUDE.md`, `frontend/CLAUDE.md`: rules; `README.md`: overview for humans;
  `TESTING.md`: checks, test layers, CI.
- `backend/ARCHITECTURE.md` request path, cache, accounts, data stores; `backend/API.md` endpoints;
  `backend/SYNC.md` cycle, merge, enrichment, invalidation, images; `backend/IDENTITY.md` identity
  passes, audit, undo scripts; `backend/AI.md`; `backend/OPERATIONS.md` deploy, backup, Caddy,
  upgrades; `backend/OBSERVABILITY.md` debugging, logs, alerts.
- `infra/CLOUDFLARE.md` edge cache, auth hardening; `frontend/DESIGN.md`, `frontend/design/` UI, tokens.

A `docs/` directory holds only plans in progress, deleted when finished.
