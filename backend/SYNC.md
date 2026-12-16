# Worker sync cycle

Owns: what one `worker` sync cycle does, in run order, and the image jobs (heal, host check,
cache, prewarm, sweep).
Not here: TMDB/IMDb identity passes ([IDENTITY.md](IDENTITY.md)), model calls ([AI.md](AI.md)),
log lines and alerts ([OBSERVABILITY.md](OBSERVABILITY.md)), env keys and defaults
(`.env.example`).

No step of this file runs in a request path. Browser requests never wait for a provider crawl,
and provider or rating traffic never reaches a browser:

    NguonC (primary) --\
                        -> worker -> canonical movies (PostgreSQL) -> ViewModels (api)
    KKPhim (fallback) -/
    MDBList, TMDB ------> worker -> score / credits / reviews / identity columns

## Cycle order

`syncCycle()` in `src/worker.js`, every `SYNC_INTERVAL_MS`. Each step catches its own failures
(per item, or a `.catch` around the pass), logs a warning and the cycle goes on. An error that
escapes ends the cycle: a transient dependency error (connection reset/refused, PostgreSQL
restarting) is retried with backoff and a `degraded` heartbeat; anything else writes `failed`
and exits the worker ([OBSERVABILITY.md](OBSERVABILITY.md#worker-exit-and-host-stall-response)).

1. **Head sync** per provider in `SYNC_PROVIDERS` (newest `SYNC_PAGES_PER_RUN` pages).
2. **Backfill**, once per `BACKFILL_INTERVAL_MS`: older pages behind a per-provider checkpoint.
3. **Stale sources** (`staleSources.js`).
4. **Image heal**, then **image host check**.
5. **TMDB images** (artwork check for rows with a `tmdb_id`) and **image fallback** (exact-title
   search for rows with neither artwork nor `tmdb_id`).
6. **Provider ids pass** (`providerIdentitySync.js`, [IDENTITY.md](IDENTITY.md#provider-tmdbimdb-ids)).
7. **Duplicate merge** (`reconcileDuplicates`).
8. **Invalidation #1** for every slug changed by steps 1-7 (list snapshot, keys, rebuild, tags).
9. **Enrichment**: MDBList ratings, TMDB id lookup, recommendations, credits, reviews,
   cast-verified match, AI match (only when `TMDB_MATCH_AI_LOOP=false`), identity promotion
   (`TMDB_IDENTITY_MODE=apply`), season inference, lookup-id correction, MDBList backfill.
10. **Invalidation #2** for the slugs step 9 changed.
11. **List snapshot**, always, in a `finally` around steps 1-10: it also runs when a pass without
    its own catch ended the cycle early, and never replaces that pass's error.
12. **Image prewarm**.

Before each cycle, outside `catalogLock`, `refreshHeroTrendingIfDue` rebuilds the hero list when
the last refresh is older than `HERO_TRENDING_REFRESH_MS` (1 h). Separate loops in the same
process: the AI match loop and the weekly catalog audit ([IDENTITY.md](IDENTITY.md)). The audit's
writes and the sync cycle take turns on the in-process `catalogLock`.

## Crawl and storage

- Detail fetches run `SYNC_CONCURRENCY` at a time, but upserts are written one at a time in the worker
  (two records of one work on a page would otherwise race into a duplicate or a 23505). After SIGTERM
  the rest of a page is left for the next run; a backfill page cut short keeps its checkpoint.
- Backfill starts after the head pages, keeps its position in `crawl_checkpoints` and resumes
  after a restart.
- A list item whose `modified` equals the stored `provider_updated_at`, with a stored source
  that has streams, is skipped without a detail fetch (head log `skippedUnchanged=`). A source
  whose movie has no usable thumb (empty or on a dead host) or a poster on a dead host is never
  skipped; dead hosts are `IMAGE_DEAD_HOSTS` plus those the host check learned.
- When a detail fetch fails, the list-item summary never overwrites a source that has streams.
  NguonC list items carry no provider id or category, so a NguonC summary only refreshes an
  existing streamless summary row and never creates a movie (`syncSkip.allowSummaryFallback`).
  KKPhim keeps the plain summary fallback.
- When a renamed NguonC slug's detail arrives with a provider id another row holds,
  `upsertCanonical` drops the summary source under that slug and hides (`catalog_state=
  'unavailable'`, never deletes) the movie left without a source; those slugs join the cycle's
  invalidation (warn `[repository] dropped summary source`).
- NguonC wins presentation metadata; KKPhim fills missing fields and stays an alternate stream
  source. Every source keeps provider id, slug, priority, availability, raw metadata, streams
  and success timestamps. Identity rules of the upsert: [IDENTITY.md](IDENTITY.md#resolution-and-upsert).
- Lists expose only `catalog_state='ready'` rows, ordered by `catalog_sort_at` (the provider's
  update time), then year and slug, so an old title found by backfill never shows as new. That is the
  default order; `sort=rating` orders by score ([API.md](API.md#list-sort)).
- PostgreSQL stores metadata, provenance, streams and image source URLs, never image bytes or
  raw provider payloads.
- Provider HTTP retries cover timeouts, network errors without a status, and 408, 425, 429, 500,
  502, 503, 504 (`src/http.js`); any other status fails at once. One failing detail/upsert is
  counted (`provider_health`) without aborting the page. KKPhim is paced at 1 request/s.
- Provider API docs: https://phim.nguonc.com/api-document, https://kkphim.com/api-document.
  Fixtures: `backend/test/fixtures`.

## Stale sources

`staleSources.js`, `STALE_SOURCE_MODE=off|dry-run|apply` (default `apply`). It re-fetches the
detail of sources not upserted for `STALE_SOURCE_DAYS`, `STALE_SOURCE_BATCH` per cycle.

- Every attempt that does not end in an upsert pushes the source back through
  `stale_next_check_at` (migration 036), so failing sources never hold the queue. A unique
  violation backs off the same way.
- Apply marks a source unavailable after two 404s at least 7 days apart.
- **Then it hard-deletes a movie left with no available source**
  (`deleteMovieIfNoAvailableSource`). The delete cascades to that movie's user favorites and
  history (incl. the last watched episode), reviews and aliases. There is no undo except the backup.

## Duplicate merge

`reconcileDuplicates` (`duplicateMerge.js` plans, `duplicateMergeRepository.js` applies in one
transaction), `MERGE_DUPLICATES_MODE=off|dry-run|apply` (default `apply`), at most
`MERGE_BATCH_LIMIT` pairs per cycle.

- It folds a NguonC-only row into the KKPhim-only row of the same work. A pair needs equal
  normalized original title, year and media type, a compatible season, episode totals within
  1.5x, one piece of identity evidence (agreeing slugs, the NguonC slug equal to a KKPhim source
  slug, or two shared cast/director names), and must be one-to-one in both directions; anything
  else is reported as ambiguous and left alone.
- The KKPhim row survives. The dropped canonical slug goes to `movie_slug_aliases`, and
  `findMovie`/`listReadyBySlugs` resolve it.
- `movie_merges` snapshots the dropped row and its moved user rows (`dropped_row`,
  `moved_source_ids`, `favorites`, `history`). Undo is manual from that row, plus deleting the
  matching `movie_slug_aliases` row.
- `tools/merge-backtest.mjs` is the read-only precision check; `tools/merge-duplicates.mjs
  --apply` runs the merge against a scratch `DATABASE_URL`.

## Enrichment passes

All need `TMDB_API_KEY` (and `TMDB_ENABLED`) or MDBList keys. Each is skipped while its key
is empty.

- **MDBList ratings** (`mdblist.js`, `mdblistRatingsSync.js`): Rotten Tomatoes critic and
  audience scores for approved visible rows, batched, under a per-key daily budget tracked by
  a short sha256 key id. The full-catalog backfill walks `movies` by id cursor from a persisted
  checkpoint and idles when done.
- **TMDB id lookup**: guesses a TMDB id from the title for rows with neither `tmdb_id` nor
  `imdb_id` and stores it in `tmdb_lookup_id`, never in `tmdb_id`. It only feeds MDBList, so a
  wrong guess costs one score, never a merge.
- **Recommendations** (`recommendations.js`): TMDB recommendation/similar id lists for the
  detail-page rail.
- **Credits** (`tmdbCreditsSync.js`; person slugs in `people.js`): cast and director for rows with a verified TMDB identity; feeds
  `/person/<slug>` and the cast strip. The credits request also carries TMDB's vote score.
- **Reviews** (`tmdbReviewsSync.js`, after credits): verified identities only, oldest
  `reviews_checked_at` first. Up to 2 TMDB pages (`en-US`) per title. Bodies are converted
  from markdown/HTML to plain text, truncated to 4000 characters, and dropped under 40.
  No avatars are stored. `score` (0-100 from rating, length and recency) and `has_spoiler`
  (English heuristic, `reviewSpoiler.js`) are computed at write time. A successful check,
  including empty or a TMDB 404, repeats after `TMDB_REVIEWS_REFRESH_MS`; any other failure
  retries after `TMDB_REVIEWS_RETRY_MS` and keeps the stored rows. Table `movie_reviews`
  (migration 025). Reviews are re-fetchable, not irreplaceable.
- Cast-verified match, AI match, promotion and season inference: [IDENTITY.md](IDENTITY.md).

## Invalidation

`invalidateForSlugs` (`src/invalidation.js`) runs these steps in order:

0. **Drop the per-movie keys** of the changed slugs: `movie:<slug>`, `recommendations:<slug>`,
   `reviews:<slug>:{1..4}:{2,10}` (the page sizes clients request; deeper pages expire on the 60 s
   TTL). They do not depend on the list order, so they go before the wait in step 1, which a
   shutdown could otherwise cut short.
1. **List snapshot** (`requestSnapshotBuild`, [ARCHITECTURE.md](ARCHITECTURE.md#cache)): a build
   that *starts after* the call, so it sees the change. One build per process at a time; requests
   that arrive while one runs share the next. In `syncCycle` the gap is 0; the AI match loop and the
   catalog audit (both outside `catalogLock`) ask for at most one build per 30 s. When that build
   fails or is refused, the stored snapshot predates the change, so its `catalog:snapshot:meta` is
   deleted: lists and search run SQL until the next good build instead of caching the old order.
2. **Drop** the page keys: `home` and list pages 1..`INVALIDATE_PAGE_DEPTH` of every type (plus
   `list-rating:<type>:1..INVALIDATE_PAGE_DEPTH` for the sortable types `phim-le`/`phim-bo`/`tv-shows`
   that are in `INVALIDATE_LIST_TYPES`).
3. **Rebuild** home and those list and `list-rating` pages (the same helper as the image prewarm,
   at depth `INVALIDATE_PAGE_DEPTH` instead of `IMAGE_PREWARM_PAGE_DEPTH`).
4. **Revalidate** the matching Next render tags through `/api/internal/revalidate` in sequential
   batches of at most 32; the re-render finds the API warm. The frontend replays each batch to
   every worker process (root `CLAUDE.md`, Caching and revalidation).

A failing step 1 or 3 is logged and the other steps still run. The snapshot is also built once in
the worker's startup (after `migrate()`, before the loops start) and at the end of every cycle;
`scripts/catalog-audit-apply.mjs` and `tools/split-kk-seasons.mjs` build it before their own
invalidation. Undo scripts that do not touch Valkey rely on the end-of-cycle build and the 50 min
age limit of the read path.

## Images

### Cache layout

- Disposable SSD cache at `/opt/stacks/blueflare/data/images`, mounted read-write at
  `/data/images` in `api` only; `worker` mounts it read-only.
- New files are sharded by hash prefix; old flat files stay readable.
- Variants: `m` (480x720, q75) and `d` (1280x720, q75), nothing else.
- Public URL: `GET /i/{m|d}/<image_assets.id>.webp`, built in `viewmodels.js`. The cache
  identity is `image_assets.id` plus variant, never the requester host or route. The legacy
  HMAC `?url=&sig=` form is still accepted by `images.js` (which is why `IMAGE_SIGNING_SECRET`
  is still required) but nothing emits it.
- `images.js` fetches a source only over https from an `IMAGE_ALLOWED_HOSTS` host, and follows at
  most 3 redirects, each to such a host; any other redirect is a 502 (retried after 30 s).
- A future remote backend for the image cache must keep keys aligned with
  `images/v2/{variant}/{hash-prefix}/{sha256}.webp` and the public URL contract.

### Prewarm (worker, end of every cycle)

The worker first builds any missing home/list/rating payloads through `getOrBuild` (`warmCatalogPayloads`,
`invalidation.js`). `prewarm.js` then reads those viewmodels (including the `sort=rating` pages), extracts the asset URLs the
next visitor will request, and asks the API over the Docker network to build any missing.
It never writes the image cache; it reads it only to skip existing entries. It stands down below
`IMAGE_PREWARM_MIN_FREE_BYTES` of free disk.

### Sweep (api, hourly)

`imageCacheSweep.js` removes orphan `.tmp` files and, only once the cache exceeds
`IMAGE_CACHE_MAX_BYTES`, evicts least-recently-read entries back under target. It lives in
`api` because `api` is the only writer of `/data/images`.

### Heal

`healImageSources` walks NguonC list pages (lane `image-heal`, `IMAGE_HEAL_PAGES_PER_RUN` per
cycle) and replaces thumb/poster URLs that are empty or on a dead host with the list item's
current ones. Providers keep the old URL when a fresh one is empty. NguonC moved its CDN from
`phim.nguonc.com` to `img.nguonc.com`. Once the walk has completed, every cycle also copies
another provider's stored image into movies that still have none. Re-run: delete the
`crawl_checkpoints` row (nguonc / `image-heal`).

### Host check

Once per `IMAGE_HOST_CHECK_INTERVAL_MS`, ranged GETs on `IMAGE_HOST_CHECK_SAMPLES` random stored
URLs of every `IMAGE_ALLOWED_HOSTS` host; verdicts in `image_host_health`. A redirect is not
followed and counts as a live answer.

- Dead only when every sample is 404/410, DNS-gone or connection refused. 429/5xx/timeouts are
  inconclusive, one live sample clears it, and all hosts failing at once is treated as our own
  network problem.
- After `IMAGE_HOST_DEAD_AFTER_CHECKS` dead checks the host leaves the effective allowlist (api
  reloads it every 5 minutes, worker every cycle).
- After heal has finished, the dead host's links are cleared from `movies` (up to
  `IMAGE_HOST_PURGE_LIMIT` per run, skipping images still on disk), and its unreferenced
  `image_assets` are deleted in batches of 1000. Every column referencing `image_assets` needs
  an index, or each delete scans (migration 022).
- `IMAGE_DEAD_HOSTS` is the static override; delete a host's `image_host_health` row to reset it.
