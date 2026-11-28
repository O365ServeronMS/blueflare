# FilmBluesia — engineering guide

This file is the single authoritative description of how the project is built and
run. The other documents are narrower specs (see the documentation map); where they
disagree, this file wins.

Contents: [Architecture](#architecture) · [The running stack](#the-running-stack) ·
[Background jobs](#background-jobs) · [Commands](#commands) · [Source map](#source-map) ·
[Invariants](#invariants) · [Playback and loading](#playback-and-loading) ·
[Backup and recovery](#backup-and-recovery) · [Verification](#verification) ·
[Documentation map](#documentation-map)

## Architecture

FilmBluesia (`phim.bluesia.net`) is a Next.js 16 + React 19 App Router application rendered by a Node 26 standalone container on the VPS. Caddy terminates the public site and reverse-proxies to `127.0.0.1:3100`; Cloudflare is only the normal DNS/TLS/proxy/CDN layer. There is no Astro, frontend Worker, Pages Function, SSR edge runtime, or static-host rewrite.

The repository also owns `backend/`: API, provider sync worker, PostgreSQL, Valkey, and the image cache behind `img.bluesia.net`. Server Components call the API through the Docker network (`INTERNAL_CATALOG_URL`); browser components own playback. Favorites/history stay in browser `localStorage` for guests and sync to the account when signed in; the last watched episode per movie lives on the history row in PostgreSQL for signed-in users. NguonC is primary metadata, KKPhim fills gaps and alternate streams. Video bytes are never proxied.

## The running stack

Seven compose services. Two of them are *supposed* to sit at `Exited (0)` — that is
their designed finished state, not a failure:

| Service | Role |
| --- | --- |
| `frontend` | `frontend/src/server/cluster.mjs`: balancer on :3000 in front of `FRONTEND_WORKERS` (3) Next standalone workers, published on `127.0.0.1:3100` |
| `api` | catalog API + image cache origin, `127.0.0.1:3200` |
| `worker` | provider sync loop, hero-trending refresh, image prewarm |
| `postgres` | canonical metadata, volume `postgres-data` |
| `valkey` | JSON response cache, `allkeys-lru`, capped |
| `image-cache-init` | one-shot `mkdir`+`chown` of the image cache dir, then `Exited (0)` |
| `backup` | scheduled offsite dump; on when the `BACKUP_S3_*` endpoint and keys are set (`BACKUP_ENABLED=false` pauses it); idles (running, no-op) when off |

Host-side container names are pinned to `blueflare-<service>` without Compose's
replica suffix. Service-to-service traffic still uses the stable service DNS names
(`frontend`, `api`, `postgres`, and `valkey`), never the host-side container names.

`api` gates on `image-cache-init` completing successfully, because it runs as uid
1000 and would otherwise fail to write a root-owned bind mount.

## Background jobs

Five loops run outside the request path. None of them may be moved into the request path.

### Provider sync

`worker`, every `SYNC_INTERVAL_MS`. One cycle does, in order:

- **Crawl and backfill:** crawls NguonC/KKPhim head pages plus a checkpointed backfill and upserts canonical rows. When a detail fetch fails, the list-item summary never overwrites a source with streams, and a NguonC summary (no provider id) only refreshes an existing streamless summary row, never creates a movie (`syncSkip.allowSummaryFallback`). When a renamed NguonC slug's detail later arrives with an id another row already holds, `upsertCanonical` drops the summary source under that slug and hides (`catalog_state='unavailable'`, never deletes) its now source-less movie; the hidden slugs join the cycle's invalidation. The upsert only *fills* a TMDB identity (empty row, or the empty season of the same tv id; never a pinned row, a type conflict or a tuple another row holds) and never re-points a source already attached to another row. An imdb_id another season-less row of the same media type holds is never filled; when a media_type change makes the row's own imdb_id collide (`movies_imdb_identity_idx`), the upsert clears it (warn `[repository] imdb … dropped on type change`, the id stays in source metadata) instead of failing every cycle. NguonC's tmdb/imdb ids are stored in source metadata but reach the upsert only once `PROVIDER_TMDB_MODE=apply` and the `fill` tier are both on. The worker runs every upsert through `createUpsertIdentityGuard` (`providerIdentitySync.js`, same `PROVIDER_TMDB_VERIFY` year check, one TMDB lookup per row about to be filled, `PROVIDER_TMDB_LOOKUPS_PER_CYCLE` per cycle): a tuple that fails, or cannot be checked, is stripped from the record so the upsert fills nothing and the provider pass decides it later. `undoTmdbIdentity` drops the imdb id of a restored season-less row when a sibling season-less row holds it (`movies_imdb_identity_idx`) and reports it as `imdbCleared`. Upsert fills write `tmdb_id_source='provider'` directly, without a `tmdb_identity_changes` row (the one documented exception; the provider pass's own writes are logged).
- **Provider ids:** `providerIdentitySync.js` (`PROVIDER_TMDB_MODE=off|dry-run|apply`, default `dry-run`; `PROVIDER_TMDB_TIERS` default `fill`, of `fill,season,overwrite,merge`; `PROVIDER_TMDB_OVERWRITE_PER_DAY`, `PROVIDER_TMDB_BATCH`, `PROVIDER_TMDB_LOOKUPS_PER_CYCLE`, `PROVIDER_TMDB_VERIFY`, `PROVIDER_IDS_PAGES_PER_RUN`, `PROVIDER_IDS_REWALK_DAYS`) runs before the duplicate merge. It walks the provider list pages (checkpoint lane `provider-ids`) to refresh only the identity keys of source metadata, then decides each ready row with the pure rules in `providerIdentity.js` (two providers agreeing beat an inferred id; disagreeing ids, a single provider against a held id and a type contradiction go to the AI match as candidates; season questions go to the catalog audit; a tv id without season uses TMDB `/tv`, an IMDb-only row TMDB `/find`; a fill resting on one provider is written only when the TMDB title exists within one year of the row, otherwise it goes to the AI match as `provider-unverified`). Writes go through `assignTmdbIdentity` (source `provider`, `guard`, `respectPin`), only for enabled tiers; season+overwrite writes and every merge share the daily cap; a pass not in `apply` keeps its reviews out of the AI match and the catalog audit; imdb_id is only filled, an IMDb conflict is only reported. Every decision is a row of `provider_identity_reviews` (migration 039), exported by `backend/scripts/provider-identity-report.mjs` (scripts are not in the image: `docker cp` them into the worker, `backend/IDENTITY.md#scripts`).
- **Stale sources:** `staleSources.js` (`STALE_SOURCE_MODE=off|dry-run|apply`, default `apply`; `STALE_SOURCE_DAYS`, `STALE_SOURCE_BATCH`) re-fetches detail for sources not upserted for `STALE_SOURCE_DAYS`. Every attempt that does not end in an upsert pushes the source back through `stale_next_check_at` (036), so failing sources never hold the queue. Apply marks a source unavailable after two 404s at least 7 days apart and then **hard-deletes** a movie left with no available source (`deleteMovieIfNoAvailableSource`; cascades to its user favorites/history/progress, reviews and aliases; no undo except the backup).
- **Ratings:** enriches approved visible rows with MDBList Rotten Tomatoes critic/audience scores under a per-key daily budget.
- **TMDB recommendations and credits:** refreshes TMDB recommendation/similar id lists for the detail-page rail, and TMDB cast/director credits for rows with a verified TMDB identity.
- **Reviews:** refreshes TMDB user reviews (`TMDB_REVIEWS_*`, table `movie_reviews`, verified identity only; the worker is the only caller, never a request path) and stores them as plain text. Reviews are re-fetchable from TMDB, not irreplaceable state.
- **Duplicate merge:** `reconcileDuplicates` (`MERGE_DUPLICATES_MODE=off|dry-run|apply`, default `apply` in `config.js` and `.env.example`; `MERGE_BATCH_LIMIT`) runs inside the same cycle, before invalidation, and folds a NguonC-only row into the KKPhim-only row of the same work (`backend/src/duplicateMerge.js` plans, `duplicateMergeRepository.js` applies in one transaction). The KKPhim row survives; the dropped canonical slug is kept in `movie_slug_aliases` and `findMovie`/`listReadyBySlugs` resolve it; `movie_merges` snapshots the dropped row and its moved user rows for manual undo.
- **TMDB identity chain:** separate from the AI match below. `TMDB_MATCH_ENABLED` runs the deterministic cast-verified match (`tmdbMatch.js`, writes `tmdb_match_*` only), and `promoteVerifiedMatches` (`TMDB_IDENTITY_MODE=off|dry-run|apply`, default `off`) turns those verified rows into a real `tmdb_id` through `tmdbIdentity.js`. `movies.tmdb_identity_pinned` (039, back-filled by 040 from earlier audit applies and undos) marks an identity a person or the catalog audit settled (set by catalog audit applies and undo; a manual batch pins by passing `pin: true` to `assignTmdbIdentity`); the provider pass never rewrites a pinned row.
- **TMDB season inference:** `refreshSeasonInference` (`TMDB_SEASON_INFER_MODE=off|dry-run|apply`, default `off`; `TMDB_SEASON_INFER_BATCH`) runs after the identity promotion. For tv rows with a verified TMDB tv id (AI run blocked `season-unknown`, or `tmdb_match_*`) but no `(Phần N)` marker and several TMDB seasons, it fetches `/tv/{id}` and picks the one season whose first-air year (+-1) and episode count agree; when several do, the only one aired in the exact year wins, then the only one with the exact episode count (`inferSeasonFromTmdb`, rejects on conflicting title numbers, <3 episodes, gaps). A row whose total equals consecutive seasons added up is declined as `multi-season-span`, never assigned; `ambiguous`/`multi-season-span` declines keep the candidate/spanned season numbers in their evidence for a later manual batch. Writes go through `assignTmdbIdentity` (source `inferred`, evidence `pass:'season-infer'`), so they are logged in `tmdb_identity_changes` and undoable; declines are logged and not retried for `BLOCK_RETRY_DAYS`.
- **Cache invalidation:** last, invalidates Valkey keys and Next render tags for exactly what changed (reviews: the `movie:<slug>` tag plus `reviews:<slug>:*` keys).

### TMDB AI match

`worker`, its own loop every `TMDB_MATCH_AI_LOOP_MS` (`tmdbMatchAiLoop.js`; `TMDB_MATCH_AI_LOOP=false` folds it back into the sync cycle). For titles without a `tmdb_id`, it fetches real TMDB candidates and has a model rank them through the AI module (role `MATCH`), when `TMDB_MATCH_AI_MODE` is not `off` and the role has keys and models (none = pass off; each role keeps its own ledger scope and paid output cap). Never a request path.

- Pending provider reviews (`providers-disagree`, `single-vs-existing`, `type-mismatch`, `provider-unverified`) go first (only when `PROVIDER_TMDB_MODE=apply`, at most half of each batch), with the provider ids added to the TMDB candidates (provenance hidden from the prompt); a verified pick replaces the row's id or confirms it.
- Title scope only (provider reviews are ranked once per decision, `provider_identity_reviews.decided_at`, and not counted): at most 3 real attempts (`none`/`unverifiable`, or a `verified` pick `assignTmdbIdentity` refused, recorded `status='skipped'`; not `error`) per title on the same title/original title/year (`tmdb_match_ai_runs.meta_key`, 035); a metadata change reopens it.
- Pre-gate (`TMDB_MATCH_AI_PREGATE`, default true): `gatePassers` lists the candidates `decideAiMatch` would verify if chosen (the verdict depends on the pick and the candidate list only). A row that is not a provider review, has candidates and no passer skips the model: recorded `unverifiable`, reason `no-gate-candidate`, `evidence.det.passers=0`, still one try.
- Shadow (`TMDB_MATCH_DETERMINISTIC_MODE=off|dry-run`, default dry-run; `apply` not built, runs as dry-run): every ranked row also records `evidence.det {passers, key, tier}`; no decision changes. `backend/scripts/tmdb-match-det-backtest.mjs` measures it offline (no model).
- The model never supplies an id; an independent two-tier gate (`decideAiMatch`: T1 cast overlap + year, T2 exact name + year + size, no rival candidate) decides.
- `TMDB_MATCH_AI_MODE=off|dry-run|apply`, default `off` (verified in `backend/src/config.js`; a legacy `TMDB_MATCH_AI_ENABLED=false` still forces off): dry-run only writes `tmdb_match_ai_runs`; apply writes `tmdb_id` with source `inferred` through `tmdbIdentity.js` (assign, or merge into the row already holding it).
- Every assign/merge/blocked/conflict is logged in `tmdb_identity_changes` (030) and reversible with `backend/scripts/tmdb-identity-undo.mjs`.
- Films are packed into token-budget batches. Quota is tracked per key+model per UTC day in `ai_quota_ledger` (031, renamed by 032; disposable).
- Paid cap: `AI_PAID_DAILY_OUTPUT_TOKENS_<ROLE>` (default 1000000 per role in `src/ai/config.js`, `0` = no cap) caps the completion tokens of all non-`:free` models of a role together per UTC day (column `output_tokens` of `ai_quota_ledger`, 033); `:free` models keep serving after it. There is deliberately no total daily token cap (`OPENROUTER_*_DAILY_TOKENS` were removed on purpose; do not reintroduce them).

### Catalog audit

`worker`, weekly at `CATALOG_AUDIT_DAY`/`CATALOG_AUDIT_HOUR` Vietnam time (default Sunday 03:00 = Saturday 20:00 UTC; `catalogAudit.js`), with an immediate catch-up when the current slot has no finished run in the current mode (so switching dry-run to apply reruns it) and fewer than 3 failed ones (a run cut off by a restart counts as failed). Never a request path. Goal: one row per TMDB movie or tv season, so more rows can get a TMDB id.

- `catalogAuditExtract.js` loads every ready row with its sources/aliases, flags rows with fixed detector codes (multi-season, season-marker, slug-season, alias-wrong, tmdb-mismatch, type-mismatch, episode-mismatch, year-spread, orphan, dup-same-season, provider-season = a pending provider season review; tmdb-mismatch reads KKPhim sources, and NguonC too with provider-season only when `PROVIDER_TMDB_MODE=apply`, skipping a row whose review the AI match settled) and packs them into groups of at most 10 rows.
- Proposals: deterministic rules (hide orphans, rename a slug or re-point an alias naming another season) and, for groups needing judgement, the AI module (role `DEDUPE`, borrows MATCH's models/keys unless `NINEROUTER_MODEL_DEDUPE`/`OPENROUTER_MODEL_DEDUPE` are set, own paid cap `AI_PAID_DAILY_OUTPUT_TOKENS_DEDUPE`). The model only names actions on ids of its group (`set_season`, `move_source`, `merge_rows`, `fix_alias`, `rename_slug`, `clear_tmdb`, `report`).
- `catalogAuditGate.js` (pure) checks every action against the row's own titles/slug/sources and TMDB `/tv` facts; a refused action refuses the rest of its group's proposal. `report` (e.g. wrong movie/series type) is never applied. Rows are hidden (`catalog_state='unavailable'`), never deleted.
- `CATALOG_AUDIT_MODE=off|dry-run|apply`, default `dry-run`: dry-run only records. Apply writes through `catalogAuditApply.js` under `catalogLock`, the in-process lock `syncCycle` also holds, re-reading the group first; at most `CATALOG_AUDIT_MAX_ACTIONS` writes a run. TMDB season/merge writes go through `tmdbIdentity.js` (logged in `tmdb_identity_changes`); a moved source is re-ingested with `upsertCanonical(…, {relocate:true})`.
- Group memory (`CATALOG_AUDIT_MEMORY_MODE=off|dry-run|apply`, default `dry-run`; `CATALOG_AUDIT_MEMORY_DAYS`, default 28, min 1; table `catalog_audit_group_memory`, 041): a group the model really answered with no valid action (`none`) or only actions the pure gate refused (`blocked`; never `earlier-action-failed`, never a group with an applied/failed/dry-run action, never an AI-failed pack) is stored under `groupHash` = sha256 of `AUDIT_MEMORY_VERSION` + the `groupForModel` JSON (order-free, usage counts reduced to has/hasn't). `apply` leaves a remembered group (decided within DAYS) out of the model packs (`memorySkipped`; its deterministic proposals still run); `dry-run` asks everything and only reports `memoryWouldSkip` / `memoryWouldSkipApplied` in the run summary; `off` never touches the table. Rows older than 2xDAYS are pruned at the end of a run.
- Every proposal lands in `catalog_audit_actions` (034, runs in `catalog_audit_runs`); `backend/scripts/catalog-audit-report.mjs` exports a run as CSV, `catalog-audit-undo.mjs <actionId>` reverses one applied action.

### Image prewarm

`worker`, end of every sync cycle: reads the same home/list viewmodels the API serves, extracts the asset URLs the next visitor will request, and asks the API to build any that are missing. It never writes the cache itself — it mounts `/data/images` **read-only** and only uses it to skip entries that already exist.

### Image cache sweep

`api`, hourly: removes orphan `.tmp` files, and once the cache exceeds `IMAGE_CACHE_MAX_BYTES`, evicts least-recently-read entries back under target. Lives in `api` because **`api` is the only writer of `/data/images`** — keep it that way.

## Commands

Frontend commands run from `frontend/` (or `npm --prefix frontend <cmd>`).

| Command | What it does |
| --- | --- |
| `npm run dev` | Next dev server on http://localhost:3000 |
| `npm run build` | production Next build |
| `npm run start` | `.next/standalone/server.js` |
| `npm run preview` | serve the standalone build |
| `npm test` | vitest, frontend |
| `cd backend && node --test` | backend suite |
| `scripts/deploy.sh [--dry-run] [svc...\|all]` | build changed services, recreate, health gate, auto-rollback; prints an `ACTION (by hand)` reminder to purge the `phim.bluesia.net` Cloudflare cache when `frontend` is involved |
| `scripts/rollback.sh [--dry-run] [svc...]` | swap services back to their previous (`:prev`) images; same purge reminder when `frontend` is among them |

`scripts/deploy.sh` ships only a clean, pushed `main`, records the running rev in
`/opt/stacks/blueflare/.last-deploy`, and tags each replaced image `:prev`. A
rollback moves images only; it does not undo migrations or synced stack files.

Codebase and runtime are separate directories (`backend/OPERATIONS.md#runtimecodebase-split`): the repo lives at `/home/ubuntu/blueflare`, while the Docker stack runs from `/opt/stacks/blueflare` (`compose.yml`, `.env`, `deploy/`, `data/images/`, `backups/`). `infra/compose.yml` and `deploy/*` in this repo are the source of truth; `infra/scripts/sync-stack.sh` copies them to the stack directory. Compose builds straight from the codebase through `BLUEFLARE_SRC`. Do not run a production restart, a sync, or a Caddy reload unless explicitly requested.

## Source map

### Frontend

`frontend/` holds the whole Next.js app; paths are relative to it unless prefixed.

| Path | Role |
| --- | --- |
| `src/app/` | App Router pages incl. `api/auth/*` and `api/me/*` (same-origin account proxy): `/`, `/list/[type]`, `/search`, `/movie/[slug]`, `/person/[slug]`, `/login`, `/signup`, local libraries, `/healthz`, internal revalidation |
| `src/styles/globals.css` | shared design tokens and Tailwind styles; accent is red `#e4312a` |
| `components/` | shared React UI, navigation, cards, `CastStrip.tsx`, pagination, playback |
| `components/AuthForm`, `LastWatchedBadge`, `useAccount` | account UI and hook |
| `components/ReviewsSection.tsx` (server, detail page) + `ReviewList.tsx` (client, "Xem thêm") | reviews UI |
| `components/AdminDashboard.tsx` | `/admin` dashboard |
| `lib/catalog.ts` | browser-safe catalog client |
| `lib/catalog-server.ts` | cached server API helpers |
| `lib/navigation.ts` | returnTo/page URL contracts |
| `lib/playback.ts` | device/source ordering; keep it centralized |
| `lib/account-proxy.ts` | same-origin proxy to the API (`bf_session` cookie, Origin check, real client IP, hardcoded Cloudflare IP ranges) |
| `lib/movie-sync.ts`, `lib/movie-store.ts` | favorites/history sync incl. last watched episode |
| `lib/reviews.ts` | reviews client helpers |

The Cloudflare IP ranges in `lib/account-proxy.ts` are hardcoded; refresh them from cloudflare.com/ips when they change. Stale ranges only make the proxy fall back to the peer address.

### Backend

`backend/src/`:

| File(s) | Role |
| --- | --- |
| `server.js` | API + sweep scheduler |
| `keepAlive.js` | API `keepAliveTimeout` 65 s (> Caddy upstream idle) |
| `worker.js` | sync + rating enrichment + prewarm |
| `mdblist.js`, `mdblistRatingsSync.js` | batched Rotten Tomatoes scores |
| `images.js`, `imageStore.js` | image cache origin |
| `prewarm.js`, `imageCacheSweep.js`, `concurrency.js` | prewarm, sweep, concurrency helpers |
| `repository.js`, `viewmodels.js`, `cache.js` | data access, API view models, Valkey cache |
| `recommendations.js` | TMDB recommendation/similar rail |
| `people.js` | cast/director slug + identity |
| `tmdbReviews.js`, `tmdbReviewsSync.js` | plain-text normalising, score, spoiler flag; worker pass |
| `reviewSpoiler.js`, `reviewOrder.js` | spoiler detection; display order + cache keys |
| `ai/` (`index.js`, `config.js`, `client.js`, `util.js`) | the only AI client: roles, env + defaults, 9router→OpenRouter fallback, retries, response_format downgrade, quota/paid cap via the ledger, UTC-day helpers (doc `backend/AI.md`) |
| `tmdbMatch.js` | cast-verified match |
| `tmdbMatchAi.js`, `tmdbMatchAiSync.js`, `tmdbMatchAiLoop.js` | AI match: candidates, prompt, two-tier gate; pass engine (`tmdb_match_ai_runs`); fourth worker loop |
| `catalogAudit.js`, `catalogAuditExtract.js`, `catalogAuditGate.js`, `catalogAuditApply.js` | weekly catalog audit: loop + run + model prompt and `catalogLock`; loader/detectors/groups; pure gate; apply/undo |
| `tmdbSeasonInfer.js`, `tmdbSeasonInferSync.js` | pure TMDB season inference for tv rows with a known id; worker pass `refreshSeasonInference` |
| `providerIdentity.js`, `providerIdentitySync.js` | pure provider TMDB/IMDb id rules; worker pass (list walk lane `provider-ids`, resolve, `provider_identity_reviews`); `backend/scripts/provider-identity-report.mjs` read-only CSV |
| `tmdbIdentity.js` | assign/merge/promote/undo of TMDB identity (`tmdb_identity_changes`); `backend/scripts/tmdb-identity-report.mjs` read-only review CSV, `tmdb-identity-undo.mjs <changeId>` |
| `duplicateMerge.js`, `duplicateMergeRepository.js` | duplicate merge plan / apply |
| `aiQuotaLedger.js`, `aiQuotaStore.js` | per key+model daily quota in `ai_quota_ledger` |
| `auth.js` | password hashing + sessions + `HashGate` scrypt concurrency cap |
| `authLimits.js` | auth rate-limit counters: Valkey with in-memory fallback |
| `turnstile.js` | Cloudflare Turnstile siteverify |
| `meApi.js`, `meRepository.js` | `/api/auth/*` + `/api/me/*` handler (never cached) and its repository |

### Infra

| Path | Role |
| --- | --- |
| `infra/compose.yml` | canonical compose file |
| `infra/cloudflare/` | rules; the four cache rules are applied with `scripts/cf-apply-cache-rules.sh [--dry-run]` (`CF_API_TOKEN`, a temporary write token the user supplies and revokes; never stored), `cloudflare-auth-ratelimit-rule.json` by hand |
| `infra/backup/` | backup service image |
| `infra/scripts/` | `sync-stack.sh`, `apply-env.sh`, `backup-postgres.sh`, `bootstrap-vps.sh` |

The two Caddy site blocks live inline in `bootstrap-vps.sh`, not as separate files.

## Invariants

### Data and navigation

- Catalog data comes only from the repository-owned Blueflare API. Server fetches use the Docker hostname; never add provider calls to a request path.
- Public list/search/detail routes must preserve query parameters. `returnTo=<encoded path+search>` is the only new movie category-context mechanism; do not add hash fragments.
- Pagination is the compact Netflix-style window defined in `frontend/PAGINATION.md`; page links must retain type and filters.

### Images

- Images are served as exactly two variants: `/i/m/` portrait (480x720) and `/i/d/` landscape (1280x720). Live URLs are **path-only and keyed by `image_assets.id`** (`/i/{m,d}/<uuid>.webp`). An older HMAC-signed `?url=&sig=` form still exists in `images.js` for backward compatibility, but nothing emits it — do not build new callers on it, and never create a third variant.
- `/data/images` has exactly one writer: the `api` service. Anything else that needs it mounts read-only.

### Accounts and auth

- Account routes (`/api/auth/*`, `/api/me/*`) are per-user and uncached (no `getOrBuild`, no response caching; the only Valkey use is the auth rate-limit counters `auth:rl:*`, sha256 keys, fail-open to in-memory counters).
- Reachable only through the Next proxy on `phim.bluesia.net`; `img.bluesia.net` returns 404 for them via a Caddy rule in `bootstrap-vps.sh` (an already-deployed Caddyfile must be edited by hand: `inject_caddy_block` skips existing blocks).
- `/api/auth/*` on `phim.bluesia.net` is refused with 403 by the `@authdirect` Caddy rule unless the peer is in the Cloudflare ranges (must match `CLOUDFLARE_RANGES` in `lib/account-proxy.ts`; an already-deployed Caddyfile must be edited by hand). A Cloudflare rate-limit rule (`infra/cloudflare/cloudflare-auth-ratelimit-rule.json`) is applied by hand.
- Session cookie `bf_session` is HttpOnly, SameSite=Lax.
- The API answers 429 + `Retry-After` when rate-limited and 503 `{error:"busy"}` + `Retry-After: 2` when the scrypt gate is full; login failures lock out with 429 instead of sleeping.
- Signup also verifies a Cloudflare Turnstile token (`backend/src/turnstile.js`, siteverify; body field `turnstileToken`) when `TURNSTILE_SECRET_KEY` is set on `api`; empty secret disables it. The public `TURNSTILE_SITE_KEY` is read by the signup page at runtime. Failure is 400 `captcha_failed`, siteverify outage is 503 `busy`.
- The admin dashboard (`/admin`, `components/AdminDashboard.tsx`) talks to `/api/me/admin/users[/<uuid>[/sessions]]` through the same proxy allow-list; access is a session whose email is in `ADMIN_EMAILS` (api env, also in stack `.env`), everything else gets 404. Admin accounts cannot be deleted through it, because registration is unverified and a freed admin email could be claimed by anyone.
- `GET /api/cards?slugs=` is public, cached 60s, keyed by the sorted slug list only.
- scrypt shares the libuv threadpool with image I/O and sharp, so `AUTH_HASH_CONCURRENCY` (2) must stay well below `UV_THREADPOOL_SIZE` (8, set on `api` in `infra/compose.yml`). `AUTH_HASH_QUEUE` and `AUTH_REGISTER_GLOBAL_PER_HOUR` are documented in `backend/.env.example` as commented defaults.

### AI calls

- Every model call goes through `backend/src/ai/` (`getAi().chat(role, …)` / `.json(role, …)`, doc `backend/AI.md`); no other file may call an LLM over HTTP, read AI env or implement fallback. Order: 9router first when `NINEROUTER_API_KEY` is set (`NINEROUTER_BASE_URL`, `NINEROUTER_MODEL_<ROLE>` or `NINEROUTER_MODEL_PRIMARY`, default `oc/deepseek-v4.1-flash-free`; OpenAI-compatible, text only; env prefix `NINEROUTER_`; the old `ROUTER9_*` names are still read with a deprecation warning), then OpenRouter (`OPENROUTER_API_KEY`, `OPENROUTER_MODEL_<ROLE>`), next pair on 401/402/408/429/5xx, network error, timeout or a bad answer. `AI_ROUTE_<ROLE>` / `AI_ROUTE` (comma list of `9router|openrouter`, alias `router9`; unknown name = startup `AiConfigError`; a leftover `opencode` is ignored with a warning) choose a role's providers and their order; unset, MATCH uses both and DEDUPE (its own `routes: 'openrouter'`, not inherited through `modelsFrom`) uses OpenRouter only. The old primary provider (`LLM_BASE_URL`, `LLM_API_KEY`, `MODEL_*`) and the opencode sidecar (`OPENCODE_URL`, `OPENCODE_SERVER_PASSWORD`, `OPENCODE_MODEL_*`, `OPENCODE_CREDENTIALS_DIR`) are removed; those names only warn. Roles are registered in `src/ai/config.js` (`MATCH`, `DEDUPE`; `modelsFrom` lets a role borrow another's model lists); defaults live only there and `.env.example` mirrors them. Old `OPENROUTER_*` names still work with a deprecation warning.

### Reviews

- `GET /api/movies/:slug/reviews` is public and cached 60s, keyed `reviews:<slug>:<page>:<limit>` only (never cookies, user agent or `returnTo`); the browser "Xem thêm" button calls it on `img.bluesia.net` like other client catalog calls. Page 1 (2 reviews) rides along in `GET /api/movie/:slug`.
- `hasSpoiler` and `score` are computed on the stored English text.

### Caching and revalidation

- Next render-cache tags and Valkey/API cache keys must not vary by `returnTo`, cookies, authorization, user agent, or analytics parameters.
- The frontend runs several Next processes and Next's `"use cache"` store is per process, so `cluster.mjs` replays every `/api/internal/revalidate` POST to all workers and answers 2xx only if all did (503 while one restarts). Never point the sync worker at a single worker port, and keep `FRONTEND_WORKERS`, `cpus` and the per-worker `--max-old-space-size` inside the container `mem_limit`.
- Public HTML is HTTP 200 even when a stream errors (root `loading.tsx` streams the shell first), so Cloudflare can cache an error page. `movie`/`person` call `notFound()` only on an API 404 (`getMovieServer`/`getPersonServer` return `null`); any other API failure throws `CatalogHttpError` to `error.tsx`, which retries once on its own.
- `/api/internal/revalidate` is POST-only, secret-protected, and not public through Caddy. The worker sends deduplicated tags in sequential batches of at most 32; the route hard-expires each tag so changed detail data cannot remain stale.

## Playback and loading

- Desktop/Android prefer iframe/embed; iOS prefers native HLS. MSE fallback dynamically imports only `hls.js/dist/hls.light.js`.
- Never mount an embed iframe or autoplay media before an explicit Play action.
- The first visible home hero is the only eager/high-priority image. Other posters/backdrops are lazy and preserve aspect ratio.
- Keep client boundaries small; prefer Server Components and parallel data fetching.

## Backup and recovery

PostgreSQL is the only irreplaceable state, including user accounts, sessions and
per-title watch history with the last episode (migrations 020, 021), the TMDB identity audit/undo log `tmdb_identity_changes` (030) and the catalog audit log `catalog_audit_runs`/`catalog_audit_actions` (034, needed to undo an applied action), the merge snapshots `movie_merges` (needed to undo a merge) and the pin column `movies.tmdb_identity_pinned` (039), all covered by the same dump. `provider_identity_reviews` (039) is disposable: wiping it only makes the provider pass re-decide every row once. `ai_quota_ledger` (031, renamed by 032) is disposable: wiping it only resets the day's request count until the provider answers 429. `catalog_audit_group_memory` (041) is disposable: wiping it only makes the audit ask the model again. The image cache rebuilds itself from
`image_assets`; Valkey is disposable; the frontend is stateless.

The `backup` service dumps, verifies with `pg_restore --list`, uploads to an
S3-compatible store and prunes both ends. It is optional: it runs when the
`BACKUP_S3_*` endpoint and keys are set (`BACKUP_ENABLED=false` pauses it), then every
`BACKUP_INTERVAL_SECONDS` (86400 = daily). The target is generic on purpose —
changing provider is an env change (`BACKUP_S3_*`), not a code change. The full
rebuild-from-nothing runbook is in `backend/OPERATIONS.md#backup-and-restore`.

Third-party credentials such as `TMDB_API_KEY`, `OPENROUTER_API_KEY`, and
`MDBLIST_API_KEYS` (legacy `MDBLIST_API_KEY` still read) cannot be regenerated by `infra/scripts/bootstrap-vps.sh`; keep a
secure copy off the machine. The 9router stack (`/opt/stacks/9router`, outside this repo) keeps its provider logins and API keys in volume `9router-data`, backed up by its own timer to `/opt/stacks/9router/backups`; the `worker` joins it over the external network `blueflare-ai` (`docker network create blueflare-ai` once).

## Verification

`scripts/verify.sh` runs the whole checklist and exits non-zero if anything failed
(`--changed` limits it to the sections the working tree touches). The local
`verifier` agent (`.claude/`, not in the repo) runs it and reports only failures.
What it runs:

| Check | What | When |
| --- | --- | --- |
| `whitespace` | `git diff --check HEAD` | always |
| `backend` | `cd backend && node --test` on every test file except the `TEST_DATABASE_URL`-gated ones (fails if `backend/node_modules` is missing) | `backend/` changed |
| `backend-db` | the `TEST_DATABASE_URL`-gated test files against a throwaway `postgres` container on a loopback port, removed afterwards; `VERIFY_DB=0` skips it and `backend` runs those files with their DB tests skipped | `backend/` changed |
| `vitest-scope` | every frontend test file is inside a `vitest.config.ts` include glob | `frontend/` changed |
| `vitest` | `cd frontend && npx vitest run` | `frontend/` changed |
| `build` | `cd frontend && npm run build` | `frontend/` changed |
| `compose` | `docker compose --env-file backend/.env.example -f infra/compose.yml config --quiet` with `BLUEFLARE_ENV_FILE=$PWD/backend/.env.example (absolute path)` | `infra/` or `.env.example` changed |
| `shell` | `bash -n` on `scripts/*.sh`, `scripts/lib/*.sh`, `infra/scripts/*.sh`, `infra/backup/*.sh` | a shell script changed |
| `env-keys` | every live (uncommented) key of `backend/.env.example` exists in the stack `.env` | `.env.example` changed |
| `env-stray` | warning only: a stack `.env` key that `.env.example` documents neither live nor as a `# KEY=` line (dead key) | always |
| `smoke` | against the running containers: `/healthz`, `/list/phim-le?page=2`, `/list/phim-le?page=3`, a non-existent `/person/<slug>` (404 ok, 5xx fails), `/api/movie/<slug>` and `/movie/<slug>` for a live slug, and `/person/<slug>` for a real cast member when credits exist | always |
| `revalidate` | unauthenticated POST to `/api/internal/revalidate` must answer 401/403/404 | always |
| `api-health` | `/api/health` status and worker; a warning only, not a failure | always |

Production checks are separate and read-only. The local `prod-tester` agent (`quick` after each
deploy, `full` adds the security probe and background-job review) writes its report under
`~/.claude/reports/blueflare/`. The local `prod-stress-tester` agent drives
`scripts/stress/stress-run.sh` (`cdn`, `origin`, `soak <conc>`; GET only, max 40 concurrent,
aborts on host/health guardrails) and runs only when the user asks.

Run `npm run build` and `npm test` (in `frontend/`) for frontend changes, and `(cd backend && node --test)` for backend changes. Validate the compose file with
`BLUEFLARE_ENV_FILE=$PWD/backend/.env.example docker compose --env-file backend/.env.example -f infra/compose.yml config --quiet`
(the absolute `BLUEFLARE_ENV_FILE` is required because the real `.env` only exists in the stack directory), and a container smoke test for `/healthz`, `/list/phim-le?page=2`, `/list/phim-le?page=3`, and protected revalidation. Run `git diff --check HEAD`.

`backend/node_modules` is installed on the host, so `node --test` must be fully
green. If `providers.test.js` fails with `Cannot find package 'pg'`, the directory
is gone — run `npm ci` in `backend/`; do not skip or delete the test.

`backend/.env.example` is the catalogue, grouped by feature module. A `KEY=value` line
is a key the stack `.env` must define (secrets, hosts, paths, `*_ENABLED`, `*_MODE`,
values that differ from the code default); `infra/scripts/apply-env.sh` fails the deploy
if `.env` is missing one. A `# KEY=value` line is a tuning knob at its code default: keep
it out of the stack `.env` and uncomment it there only to change it. When adding a key,
make it live only if the code has no safe default; never delete a non-default `*_MODE`
from the stack `.env`, because the code default may be `off` or `dry-run`. `api` and
`worker` load the whole `.env`; `frontend` and `backup` get only the keys listed under
their `environment:` in `infra/compose.yml`, so a new frontend key needs an entry there.

## Documentation map

| File | Status | Owns |
| --- | --- | --- |
| `CLAUDE.md` (this file) | live | architecture and invariants; start here, wins on any conflict |
| `backend/README.md` | live | index of the backend docs and layout |
| `backend/API.md` | live | endpoint contracts |
| `backend/SYNC.md` | live | worker sync cycle, stale sources, merge, enrichment, invalidation, image jobs |
| `backend/IDENTITY.md` | live | TMDB/IMDb identity passes, catalog audit, report/undo scripts |
| `backend/OPERATIONS.md` | live | runtime/codebase split, deploy, backup/restore runbook, Caddy, upgrades |
| `backend/ARCHITECTURE.md` | live | request path, cache, accounts, data stores |
| `backend/OBSERVABILITY.md` | live | debug playbook, signals, logs, alerts |
| `backend/AI.md` | live | AI module: call API, roles, fallback, AI env |
| `infra/CLOUDFLARE.md` | live | Cloudflare cache rules, auth hardening, Caddy `@authdirect` |
| `frontend/PAGINATION.md` | live | pagination algorithm, load-bearing |
| `frontend/DESIGN.md` | live | UI direction |
| `frontend/design/` | live | design tokens (`theme.css`, `tokens.json`, `variables.css`) |

There is no `docs/` directory. A `docs/` directory, if it exists, holds only plans still
being executed; delete a plan when it is finished (git history keeps it).
