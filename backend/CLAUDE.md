# Backend rules

Loaded when working under `backend/`. The root [CLAUDE.md](../CLAUDE.md) still applies and wins.
How things work is in the topic docs (root [doc map](../CLAUDE.md#documentation-map)); this file holds
what must not break.

## Source map

File names in `src/` say what they hold: `x.js` is pure rules or a client, `xSync.js` its worker pass.
Not obvious from the names:

- `config.js` holds every non-AI env key and its code default; `ai/` is the only AI client ([AI.md](AI.md)).
- `keepAlive.js`: `keepAliveTimeout` 65 s must stay above Caddy's upstream idle.
- `workerPhases.js` is the ordered phase list; `workerCycle.js` the session (lock, deadline, lease, abort);
  `workerControl.js` n8n mode; `workerHealth.js` also holds the transient-vs-fatal error rule.
- `listSnapshot.js` is also the api's in-RAM search index; `invalidation.js` fixes the order: movie keys,
  snapshot, page keys, rebuild, revalidate.
- `syncSkip.js` holds the summary-fallback rule; `ratingSort.js` the type filters and order of every list.
- `identity.js` is title matching and season parsing; `tmdbIdentity.js` is the identity write path.
- `catalogAudit.js` owns `catalogLock`; its `Extract`, `Gate`, `Check` and `Apply` files are detectors, pure gate,
  second look, writes.
- `scripts/` (DB scripts) and `tools/` are not in the image; run them inside the worker with
  `docker cp` ([IDENTITY.md](IDENTITY.md#scripts)).

## Sync and catalog

- Provider, TMDB, MDBList and model calls happen only in the worker, never in a request path.
- When a detail fetch fails, a list-item summary never overwrites a source with streams, and a
  NguonC summary (no provider id) only refreshes an existing streamless summary row, never creates
  a movie (`syncSkip.allowSummaryFallback`).
- Rows are hidden (`catalog_state='unavailable'`), not deleted, with three exceptions:
  - stale sources in apply: two 404s at least 21 days apart, with no list page showing the title in between, mark
    a source unavailable (`retireSources` checks that again under its lock), and a movie left with no available
    source is hard-deleted (`movieDeletion.js`) with its user rows, reviews and aliases, snapshotted in
    `movie_deletions` ([limits and undo](SYNC.md#stale-sources)); never delete a movie another way;
  - duplicate merge apply deletes the dropped row after snapshotting it in `movie_merges`;
  - an identity merge (`tmdbIdentity.js`, incl. the audit's `merge_rows`) deletes the dropped row after
    moving its sources and user rows to the survivor; logged in `tmdb_identity_changes`.
- A failed stale-source attempt pushes `stale_next_check_at` back, so failing sources never hold the queue.
- Duplicate merge keeps the KKPhim row; the dropped slug stays in `movie_slug_aliases` (resolved by
  `findMovie`/`listReadyBySlugs`) and `movie_merges` snapshots the dropped row for undo.
- Invalidation covers exactly what changed: Valkey keys plus Next render tags, sent in deduplicated
  sequential batches of at most 32 to the cluster balancer ([SYNC.md](SYNC.md#invalidation)).
- A write that changes movies returns every changed slug in `slugs`; its caller passes that array on whole and
  never picks slug fields by name (`changed-slugs.test.js`).
- A cache key the worker cannot drop by name (`createNamedKeyTest` in `invalidation.js`) stays stale for 5
  minutes at most; `getOrBuild` picks the window from the key, so a new key is short until invalidation names it.
- A failed read or call is not an answer: an unreadable cap counts as used up, and a row whose lookup failed stays
  undecided, never stored as taken, unknown or a miss.
- Reviews are stored as plain text; `hasSpoiler` and `score` are computed on the stored English text. They are
  only the input of the review summary: no endpoint serves them.

## Identity

Details and the pass order: [IDENTITY.md](IDENTITY.md). The rules:

- Writes go through `tmdbIdentity.js` (`assignTmdbIdentity`), logged in `tmdb_identity_changes` and
  undoable. The one exception: the upsert's provider fill writes `tmdb_id_source='provider'` without a
  log row.
- The upsert only *fills* an identity: an empty row, or the empty season of the same tv id; never a
  pinned row, a type conflict or a tuple another row holds. It never re-points a source attached to
  another row, except a record the provider turned into another film (`recordReplaced`). Every upsert
  runs through `createUpsertIdentityGuard`; a tuple that fails or cannot be checked is stripped so the
  provider pass decides it later (a record changing pages is not written at all).
- A provider id is never trusted on its own: providers send one id for unrelated films. An id held by a row
  that is a different work (`differentWork`) neither attaches the record to that row nor fills its own. Nor is a
  provider's season: one the record's title does not back is held against TMDB's dates before it is used.
- `movies_imdb_identity_idx`: an imdb_id another season-less row of the same media type holds is
  never filled; when a media_type change makes the row's own imdb_id collide, the upsert clears it
  (warn `[repository] imdb … dropped on type change`) instead of failing; `undoTmdbIdentity` does the
  same for a restored row (`imdbCleared`).
- `movies.tmdb_identity_pinned` marks an identity a person or the audit settled; the provider pass
  never rewrites a pinned row, and `assignTmdbIdentity` never merges a row pinned without an id. A manual
  batch pins with `pin: true`.
- A merge may pass a year or title-season conflict only when a NguonC and a KKPhim source both name that season
  (`sourcesNameSeason`); an IMDb conflict, a pin and `audit-split` always block it.
- `assignTmdbIdentity` never merges two rows an applied audit `move_source` split, either way round
  (`audit-split`); only undoing that move lets them join again.
- The provider pass writes only for enabled `PROVIDER_TMDB_TIERS`; season, overwrite and merge share
  `PROVIDER_TMDB_OVERWRITE_PER_DAY`. imdb_id is only filled, an IMDb conflict only reported. A pass not
  in `apply` keeps its reviews out of the AI match and the audit.
- The model never supplies an id. The AI match picks among real TMDB candidates and the independent
  gate (`decideAiMatch`) decides; at most 3 real attempts per title/original title/year.
- Catalog audit: the model only names actions on ids of its own group; the pure gate checks each and a
  refused model action refuses the model's later ones (a refused rule action refuses nothing else);
  `report` is never applied; apply holds `catalogLock` (shared with the sync cycle) and writes at most
  `CATALOG_AUDIT_MAX_ACTIONS` a run. No move, merge or season is written unless two separate askings about the
  records themselves allow it (`catalogAuditCheck.js`): the model states facts, code decides, anything missing means no write.
- Season inference never assigns a `multi-season-span`; declines are not retried for
  `BLOCK_RETRY_DAYS` (constant, 30 days).
- Undo scripts write the DB only; invalidate the affected slugs afterwards. A snapshot row goes back through
  `insertSnapshot`, never `SELECT (jsonb_populate_record(…)).*`: that writes NULL into every column added since.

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
  or deletes, read with `jobMode` in `config.js` (a typo means `off`, never `apply`); identity writes
  through `tmdbIdentity.js`; add it to `workerPhases.js` (the bucket decides
  which invalidation gets its slugs) and to the n8n workflow JSON, in the same place; place it in the
  cycle order in [SYNC.md](SYNC.md#cycle-order); log lines in [OBSERVABILITY.md](OBSERVABILITY.md#log-lines).
- **New API route:** cache keys free of `returnTo`/cookies/user agent; a 404 for unknown slugs; add
  it to [API.md](API.md) and its edge behaviour to [CLOUDFLARE.md](../infra/CLOUDFLARE.md#api-routes-at-the-edge).
- **New AI role:** one `registerRole` line in `src/ai/config.js`, its env in `.env.example` and the
  table in [AI.md](AI.md).
- **New migration:** see above; tests with `TEST_DATABASE_URL` run in `verify.sh` (`backend-db`).
