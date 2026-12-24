# Backend rules

Loaded when working under `backend/`. The root [CLAUDE.md](../CLAUDE.md) still applies and wins.
How things work is in the topic docs (root [doc map](../CLAUDE.md#documentation-map)); this file holds
what must not break.

## Source map

`src/`:

| File(s) | Role |
| --- | --- |
| `config.js` | every non-AI env key and its code default |
| `server.js`, `keepAlive.js` | API, hourly sweep; `keepAliveTimeout` 65 s (> Caddy upstream idle) |
| `worker.js`, `workerLoop.js`, `workerHealth.js` | the cycle's passes and the process, loops, heartbeat, transient-vs-fatal error rule |
| `workerPhases.js`, `workerCycle.js`, `workerControl.js` | ordered phase list of the sync cycle; cycle session (lock, deadline, lease, abort); n8n mode: control server, fallback ([SYNC.md](SYNC.md#who-drives-the-cycle)) |
| `alerts.js` | worker alerts to Telegram ([OBSERVABILITY.md](OBSERVABILITY.md#alerts)) |
| `repository.js`, `viewmodels.js`, `cache.js`, `db.js` | data access and `upsertCanonical`, API view models, Valkey `getOrBuild`, pool + `migrate()` |
| `listSnapshot.js`, `invalidation.js` | list order snapshot in Valkey + the api's search index, SQL fallback; `invalidateForSlugs` order (movie keys, snapshot, page keys, rebuild, revalidate) |
| `providers/`, `http.js`, `normalize.js`, `syncSkip.js`, `seasonSplit.js`, `staleSources.js` | NguonC/KKPhim clients, provider HTTP with retries, normalising, summary-fallback rule, season split, stale-source pass |
| `identity.js`, `ratings.js`, `ratingSort.js` | title normalising, fuzzy match, season parsing, identity conflict; rating merge shared by upsert and merges; list type filters and order, `sort=rating` SQL and keys |
| `images.js`, `imageStore.js`, `prewarm.js`, `imageCacheSweep.js`, `concurrency.js` | image cache origin, prewarm, sweep, helpers |
| `imageHeal.js`, `imageHost*.js`, `imageSource*.js` | image heal pass, image host health check, source policy |
| `heroTrending.js`, `frontendRevalidation.js`, `observability.js` | hero trending refresh, revalidate client, metrics |
| `mdblist.js`, `mdblistRatingsSync.js`, `ratingSlugs.js` | Rotten Tomatoes scores under a per-key daily budget; slugs on the home/list payloads |
| `tmdb.js`, `tmdbCreditsSync.js`, `recommendations.js`, `people.js` | TMDB client, credits pass, recommendation rail, cast/director slug |
| `tmdbReviews.js`, `tmdbReviewsSync.js`, `reviewSpoiler.js` | review normalising/score/spoiler; worker pass |
| `reviewSummary.js`, `reviewSummarySync.js` | "Có nên xem?": verdict scale, review choice, prompt, answer check; worker pass |
| `tmdbDescriptions.js`, `tmdbDescriptionsSync.js` | missing descriptions: pure rules + prompt; worker pass |
| `ai/` (`index.js`, `config.js`, `client.js`, `util.js`) | the only AI client ([AI.md](AI.md)) |
| `tmdbIdentity.js` | the identity write path: assign/merge/promote/undo, `tmdb_identity_changes` |
| `tmdbMatch.js` | cast-verified match (`tmdb_match_*`) |
| `tmdbMatchAi.js`, `tmdbMatchAiSync.js`, `tmdbMatchAiLoop.js` | AI match: candidates, prompt, gate; pass engine; loop |
| `providerIdentity.js`, `providerIdentitySync.js` | pure provider id rules; worker pass and `createUpsertIdentityGuard` |
| `tmdbSeasonInfer.js`, `tmdbSeasonInferSync.js` | pure season inference; worker pass |
| `catalogAudit.js`, `catalogAuditExtract.js`, `catalogAuditGate.js`, `catalogAuditApply.js` | audit loop/run/prompt and `catalogLock`; detectors/groups; pure gate; apply/undo |
| `duplicateMerge.js`, `duplicateMergeRepository.js` | duplicate merge plan / apply |
| `aiQuotaLedger.js`, `aiQuotaStore.js` | per key+model daily quota (`ai_quota_ledger`) |
| `auth.js`, `authLimits.js`, `turnstile.js`, `meApi.js`, `meRepository.js` | hashing, sessions, `HashGate`; rate limits; Turnstile; `/api/auth/*` + `/api/me/*` |

`scripts/` (DB scripts) and `tools/` are not in the image; run them inside the worker with
`docker cp` ([IDENTITY.md](IDENTITY.md#scripts)).

## Sync and catalog

- Provider, TMDB, MDBList and model calls happen only in the worker, never in a request path.
- When a detail fetch fails, a list-item summary never overwrites a source with streams, and a
  NguonC summary (no provider id) only refreshes an existing streamless summary row, never creates
  a movie (`syncSkip.allowSummaryFallback`).
- Rows are hidden (`catalog_state='unavailable'`), not deleted, with three exceptions:
  - stale sources in apply: two 404s at least 7 days apart mark a source unavailable, and a movie left
    with no available source is hard-deleted (`deleteMovieIfNoAvailableSource`) with its user rows,
    reviews and aliases; only the backup undoes it;
  - duplicate merge apply deletes the dropped row after snapshotting it in `movie_merges`;
  - an identity merge (`tmdbIdentity.js`, incl. the audit's `merge_rows`) deletes the dropped row after
    moving its sources and user rows to the survivor; logged in `tmdb_identity_changes`.
- A failed stale-source attempt pushes `stale_next_check_at` back, so failing sources never hold the queue.
- Duplicate merge keeps the KKPhim row; the dropped slug stays in `movie_slug_aliases` (resolved by
  `findMovie`/`listReadyBySlugs`) and `movie_merges` snapshots the dropped row for undo.
- Invalidation covers exactly what changed: Valkey keys plus Next render tags, sent in deduplicated
  sequential batches of at most 32 to the cluster balancer ([SYNC.md](SYNC.md#invalidation)).
- Reviews are stored as plain text; `hasSpoiler` and `score` are computed on the stored English text. They are
  only the input of the review summary: no endpoint serves them.

## Identity

Details and the pass order: [IDENTITY.md](IDENTITY.md). The rules:

- Writes go through `tmdbIdentity.js` (`assignTmdbIdentity`), logged in `tmdb_identity_changes` and
  undoable. The one exception: the upsert's provider fill writes `tmdb_id_source='provider'` without a
  log row.
- The upsert only *fills* an identity: an empty row, or the empty season of the same tv id; never a
  pinned row, a type conflict or a tuple another row holds. It never re-points a source attached to
  another row. Every upsert runs through `createUpsertIdentityGuard`; a tuple that fails or cannot be
  checked is stripped so the provider pass decides it later.
- A provider id is never trusted on its own: providers send one id for unrelated films. An id held by a row
  that is a different work (`differentWork`) neither attaches the record to that row nor fills its own.
- `movies_imdb_identity_idx`: an imdb_id another season-less row of the same media type holds is
  never filled; when a media_type change makes the row's own imdb_id collide, the upsert clears it
  (warn `[repository] imdb … dropped on type change`) instead of failing; `undoTmdbIdentity` does the
  same for a restored row (`imdbCleared`).
- `movies.tmdb_identity_pinned` marks an identity a person or the audit settled; the provider pass
  never rewrites a pinned row, and `assignTmdbIdentity` never merges a row pinned without an id. A manual
  batch pins with `pin: true`.
- The provider pass writes only for enabled `PROVIDER_TMDB_TIERS`; season, overwrite and merge share
  `PROVIDER_TMDB_OVERWRITE_PER_DAY`. imdb_id is only filled, an IMDb conflict only reported. A pass not
  in `apply` keeps its reviews out of the AI match and the audit.
- The model never supplies an id. The AI match picks among real TMDB candidates and the independent
  gate (`decideAiMatch`) decides; at most 3 real attempts per title/original title/year.
- Catalog audit: the model only names actions on ids of its own group; the pure gate checks each and a
  refused action refuses the rest of the group; `report` is never applied; apply holds `catalogLock`
  (shared with the sync cycle) and writes at most `CATALOG_AUDIT_MAX_ACTIONS` a run.
- Season inference never assigns a `multi-season-span`; declines are not retried for
  `BLOCK_RETRY_DAYS` (constant, 30 days).
- Undo scripts write the DB only; invalidate the affected slugs afterwards.

## AI

- Only `src/ai/` calls a model, reads AI env or implements fallback ([AI.md](AI.md)). Roles and
  defaults live only in `src/ai/config.js`; `.env.example` mirrors them.
- Paid cap is per role per UTC day (`AI_PAID_DAILY_OUTPUT_TOKENS_<ROLE>`). There is deliberately no
  total daily token cap: `OPENROUTER_*_DAILY_TOKENS` were removed on purpose; do not reintroduce them.
- Keys appear in logs only as `k1 (<6 hex of sha256>)`, never a key or prompt.

## Accounts

Contracts: [API.md](API.md#accounts); limits and internals: [ARCHITECTURE.md](ARCHITECTURE.md#accounts).

- Account responses are `no-store`; login failures lock out with 429, never by sleeping.
- `AUTH_HASH_CONCURRENCY` (2) stays well below `UV_THREADPOOL_SIZE` (8, set on `api` in
  `infra/compose.yml`): scrypt shares the threadpool with image I/O and sharp.
- `/admin` is only for a session whose email is in `ADMIN_EMAILS` (everyone else 404). Admin accounts
  cannot be deleted through it: registration is unverified, so a freed admin email could be claimed.

## Migrations

- `migrate()` (`src/db.js`) runs at both `api` and `worker` boot under advisory lock 742019, in
  filename order, each file in its own transaction.
  Forward-only: never edit or renumber a committed migration; add the next `NNN_name.sql`.
- A migration that throws keeps `api` down and the worker in a restart loop. A rollback does not
  undo it, so the previous image must still work on the new schema. Use the local `new-migration`
  skill.
- Prepared statements (`queryPrepared`, e.g. `CARD_COLUMNS`) fail on every pooled connection when a
  column they select changes type or is dropped. Change such a column in two deploys: stop reading
  it first, then migrate.
- A new table goes into the data-store table in [ARCHITECTURE.md](ARCHITECTURE.md#data-stores).

## Checklists

- **New env key:** add it to `.env.example` in its feature group, live only when the code has no
  safe default; the user adds live keys to the stack `.env`. A frontend key also needs an entry
  under `frontend.environment` in `infra/compose.yml`.
- **New worker pass:** worker only; a `*_MODE=off|dry-run|apply` for anything that writes identity
  or deletes; identity writes through `tmdbIdentity.js`; add it to `workerPhases.js` (the bucket decides
  which invalidation gets its slugs) and to the n8n workflow JSON, in the same place; place it in the
  cycle order in [SYNC.md](SYNC.md#cycle-order); log lines in [OBSERVABILITY.md](OBSERVABILITY.md#log-lines).
- **New API route:** cache keys free of `returnTo`/cookies/user agent; a 404 for unknown slugs; add
  it to [API.md](API.md) and its edge behaviour to [CLOUDFLARE.md](../infra/CLOUDFLARE.md#api-routes-at-the-edge).
- **New AI role:** one `registerRole` line in `src/ai/config.js`, its env in `.env.example` and the
  table in [AI.md](AI.md).
- **New migration:** see above; tests with `TEST_DATABASE_URL` run in `verify.sh` (`backend-db`).
