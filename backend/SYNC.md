# Worker sync cycle

Owns: what one `worker` sync cycle does, in run order, and the image jobs (heal, host check, cache,
prewarm, sweep).
Not here: the sync/catalog rules ([backend/CLAUDE.md](CLAUDE.md#sync-and-catalog)), identity passes
([IDENTITY.md](IDENTITY.md)), model calls ([AI.md](AI.md)), log lines and alerts
([OBSERVABILITY.md](OBSERVABILITY.md)), env defaults (`.env.example`).

NguonC (primary) and KKPhim (fallback) feed canonical `movies` rows that the `api` turns into view
models; MDBList and TMDB feed score, credits, reviews and identity columns. Nothing here runs in a
request path.

## Cycle order

The phase list in `src/workerPhases.js` (names, guards, catches; the passes are in `src/worker.js`), every
`SYNC_INTERVAL_MS`. Each step catches its own failures (per item, or a catch around the pass), logs a
warning and the cycle goes on. An error that escapes ends
the cycle: a transient dependency error (connection reset/refused, PostgreSQL restarting) is retried
with backoff and a `degraded` heartbeat; anything else writes `failed` and exits the worker
([OBSERVABILITY.md](OBSERVABILITY.md#worker-exit-and-host-stall-response)).

1. **Head sync** per provider (newest `SYNC_PAGES_PER_RUN` pages); one that `SYNC_PROVIDERS` leaves out is
   skipped, not removed from the list.
2. **Backfill**, at most once per `BACKFILL_INTERVAL_MS` (by default every cycle): older pages behind a
   per-provider checkpoint.
3. **Stale sources** (`staleSources.js`).
4. **Image heal**, then **image host check**.
5. **TMDB images** (artwork check for rows with a `tmdb_id`) and **image fallback** (exact-title search
   for rows with neither artwork nor `tmdb_id`).
6. **Provider ids pass** (`providerIdentitySync.js`, [IDENTITY.md](IDENTITY.md#provider-tmdbimdb-ids)).
7. **Duplicate merge** (`reconcileDuplicates`).
8. **Invalidation #1** for every slug changed by steps 1-7.
9. **Enrichment**: MDBList ratings, TMDB id lookup, recommendations, credits, reviews, cast-verified
   match, AI match (only when `TMDB_MATCH_AI_LOOP=false`), identity promotion
   (`TMDB_IDENTITY_MODE=apply`), season inference, lookup-id correction, descriptions, review
   summaries, MDBList backfill.
10. **Invalidation #2** for the slugs step 9 changed; those with only a new review summary get the
    [detail-only](#invalidation) one.
11. **List snapshot**, always: it is also built when a pass without its own catch ended the cycle early,
    and never replaces that pass's error.
12. **Image prewarm**.

Before step 1, outside `catalogLock`, `hero-trending` rebuilds the hero list when the
last refresh is older than `HERO_TRENDING_REFRESH_MS` (55 min: hourly). The AI match loop and the weekly catalog
audit are separate loops in the same process; the audit's writes and the cycle take turns on the
in-process `catalogLock`.

## Who drives the cycle

`WORKER_ORCHESTRATOR=internal` (default): the worker's own loop runs the phases back to back.
`WORKER_ORCHESTRATOR=n8n`: n8n starts a cycle and calls each phase in order over the worker's control
server (`src/workerControl.js`). The passes, their order, the lock, the invalidations and the log lines are
the same: a cycle session (`src/workerCycle.js`) owns them in both modes, and the caller can neither skip
nor reorder a phase. The phase list does not depend on settings: a switched-off pass answers `skipped`.
n8n's workflow lists the same phases (`scripts/n8n-workflow.test.mjs` compares them); how it gets to n8n:
[OPERATIONS.md](OPERATIONS.md#n8n).

- **Control server**: `WORKER_CONTROL_HOST:WORKER_CONTROL_PORT`, prefix `/internal/worker`, header
  `Authorization: Bearer $WORKER_CONTROL_TOKEN`, JSON. `GET /phases`, `GET /status`; `POST /cycle`
  `{executionId}` (201 with `cycleId` and the phase names; 200 for a retry with the same id; 409 `busy`);
  `POST /cycle/<id>/phase/<name>` (answers when the pass is done: counts and up to 20 slugs, or `skipped`);
  `POST /cycle/<id>/end` (its summary; `failedPhases` as below). 409 = refused, the cycle is untouched (`out-of-order`, `unknown-cycle`,
  `stopping`); 503 = the cycle was aborted (`kind` `transient` or `n8n-idle`); 500 `fatal` = the worker exits.
- **Failed phases**: most passes catch their own error so the rest of the cycle still runs. Such a phase
  answers 200 with `failure`, and `end` lists it in `failedPhases` (`outcome` stays `ok`); the workflow then
  ends in **failed phases**, so the execution is red in n8n although every phase ran. Failed = the pass threw,
  a provider, page read, model call or the list snapshot failed, page 1 of a provider's list was empty, no
  MDBList request was answered, the image prewarm stood down (low disk), no duplicate merge went through though
  one was tried, an invalidation got no new snapshot or could not rebuild its pages, or all items (3 or more)
  failed: titles, images to warm (a 404 is an image that is gone, not a failure), tags to revalidate. A few
  failed items are only counted in `stats` (`phaseFailure` in `src/workerPhases.js`).
- **Deadline**: two sync intervals + 5 minutes from the start, hero and the lock wait included; exceeding
  it is fatal in both modes.
- **Fallback**: 2 x `SYNC_INTERVAL_MS` after the last n8n cycle that completed (or the worker's start), and
  never while a cycle is open, the worker runs internal cycles at its normal interval until n8n begins one
  again. A begin alone does not count as a cycle: when every n8n cycle aborts (a workflow with another phase
  list), each partial one is followed by a full internal one. A begin that meets an internal cycle gets 409,
  and the next internal cycle then waits until n8n's next tick has had its turn.

Differences in n8n mode only:

1. Cycles start on n8n's schedule (every 15 minutes, in the workflow), not `SYNC_INTERVAL_MS` after the
   previous start; a tick that meets an open cycle gets 409 and is lost. After a deploy the first cycle
   waits for the next tick.
2. A transient error aborts the cycle instead of retrying it after a backoff; the next tick starts a new one.
3. No call for `WORKER_N8N_PHASE_IDLE_MS` between two phases aborts the cycle (after the last phase it just
   ends it).
4. SIGTERM lets the running phase finish, then aborts; the passes not run wait for the next cycle.
5. An aborted cycle (2-4) first invalidates the slugs it changed but had not invalidated yet, then builds the
   list snapshot. A fatal one does not invalidate.

## Crawl and storage

- Detail fetches run `SYNC_CONCURRENCY` at a time, but upserts are written one at a time (two records of
  one work on a page would otherwise race into a duplicate or a 23505). After SIGTERM the rest of a page
  is left for the next run; a backfill page cut short keeps its checkpoint in `crawl_checkpoints`.
- Every list page read also refreshes the TMDB/IMDb ids stored on its sources, skipped items included
  ([IDENTITY.md](IDENTITY.md#provider-tmdbimdb-ids)).
- A list item whose `modified` equals the stored `provider_updated_at`, with a stored source that has
  streams, is skipped without a detail fetch (head log `skippedUnchanged=`). Never skipped: a movie with
  no usable thumb (empty or on a dead host) or a poster on a dead host; dead hosts are
  `IMAGE_DEAD_HOSTS` plus those the host check learned.
- Summary fallback after a failed detail fetch: rule in [backend/CLAUDE.md](CLAUDE.md#sync-and-catalog)
  (NguonC list items carry no provider id or category); KKPhim keeps the plain summary fallback.
- When a renamed NguonC slug's detail arrives with a provider id another row holds, `upsertCanonical`
  drops the summary source under that slug and hides the movie left without a source; those slugs join
  the cycle's invalidation (warn `[repository] dropped summary source`). If the holder is instead an
  unavailable source of the same film (the provider retired one of its two slugs and moved the id), that
  source gives the id up and stays, so its slug still opens the film (warn `[repository] released provider id`).
  Any other holder keeps the id and the upsert fails with 23505.
- NguonC wins presentation metadata; KKPhim fills missing fields and stays an alternate stream source.
  A row left with no available NguonC source (the audit moved it off, or it was retired) is led by the
  next KKPhim upsert (`primary_provider='kkphim'`) until a NguonC record comes back. Every source keeps
  provider id, slug, priority, availability, raw metadata, streams and success timestamps. Row resolution:
  [IDENTITY.md](IDENTITY.md#resolution-and-upsert).
- Lists expose only `catalog_state='ready'` rows, by default ordered by `catalog_sort_at` (the provider's
  update time), then year and slug, so an old title found by backfill never shows as new;
  `sort=rating` orders by score ([API.md](API.md#list-sort)).
- PostgreSQL stores metadata, provenance, streams and image source URLs, never image bytes or raw
  provider payloads.
- Provider HTTP (`src/http.js`) retries timeouts, network errors without a status, and 408, 425, 429,
  500, 502, 503, 504; any other status fails at once. A 429 or 503 is retried after its `Retry-After`, and
  left for the next cycle when that is over 10 s; other statuses ignore the header. A failing detail/upsert is counted
  (`provider_health`) without aborting the page. KKPhim is paced at 1 request/s.
- Provider API docs: https://phim.nguonc.com/api-document, https://kkphim.com/api-document. Fixtures:
  `backend/test/fixtures`.

## Stale sources

`staleSources.js`, `STALE_SOURCE_MODE=off|dry-run|apply` (default `apply`): re-fetches the detail of
sources not upserted for `STALE_SOURCE_DAYS`, `STALE_SOURCE_BATCH` per cycle. Every attempt that does
not end in an upsert, a unique violation included, pushes `stale_next_check_at` back (migration 036).
The 404 rule and the **hard delete** (cascading to favorites, history incl. the last watched episode,
reviews and aliases): [backend/CLAUDE.md](CLAUDE.md#sync-and-catalog). Four things bound it in `apply`:

- **The provider's list.** A title that a list page has shown (`last_seen_at`) since its first 404 is not gone, its
  detail is broken: it stays, is checked again a day later, and that 404 counts as the first of a new pair. Counted
  as `listed=N` in every pass that meets one. The two 404s are 21 days apart because the backfill shows a listed
  title again only after `SWEEP_CYCLE_DAYS` plus its walk, for NguonC 14 to 15 days (3,400 pages, at most 5 a cycle); a
  longer `SWEEP_CYCLE_DAYS` needs a longer gap (`NOT_FOUND_MIN_GAP_MS`).
- **Control titles.** Before a provider's 404s count, the pass asks it for up to 5 titles it served recently;
  fewer than 60 % answering means that the provider moved its API, not that titles are gone. Nothing is marked
  (`guarded=N`), the sources wait for the next check, and an [alert](OBSERVABILITY.md#alerts) goes out.
- **`STALE_DELETE_MAX_PER_DAY`** (50) movies per UTC day; past it a movie stays, its source too (`capped=N`).
- **Undo.** The delete and its snapshot (movie, sources, aliases, favorites, history; reviews are fetched again in
  the cycles after an undo) are one transaction. `scripts/movie-deletion-undo.mjs <id>...` puts them back; ids are
  in `movie_deletions`, and the printed slugs must be invalidated afterwards. If the sync has created the film again
  (same provider and provider id), favorites, history, aliases and the old slug go to that row (`attached`), and what
  a user has there now wins; `noop` when the two rows have different ids of one provider
  (`provider-id-differs`) or the sources now sit on two rows (`sources-on-several-movies`). Deleting an account
  takes its rows out of these snapshots.

## Duplicate merge

`reconcileDuplicates` (`duplicateMerge.js` plans, `duplicateMergeRepository.js` applies in one
transaction), `MERGE_DUPLICATES_MODE=off|dry-run|apply` (default `apply`), at most `MERGE_BATCH_LIMIT`
pairs per cycle.

- It folds a NguonC-only row into the KKPhim-only row of the same work. A pair needs equal normalized
  original title, year and media type, a compatible season, episode totals within 1.5x, one piece of
  identity evidence (agreeing slugs, the NguonC slug equal to a KKPhim source slug, or two shared
  cast/director names), and must be one-to-one both ways; anything else is reported ambiguous and left.
- A NguonC row with no same-year match may pair with a KKPhim row one year off (evidence
  `near-year-…`): all of the above, no conflicting TMDB id or season, and two shared names. When NguonC is
  the early side, the same Vietnamese title is enough unless both cast lists are filled and share nobody.
- A NguonC year one before the row's year never replaces it, in the merge or in a later upsert
  (`mergedMovie`), so such a pair keeps the KKPhim year. Any other NguonC year still wins.
- `movie_merges` snapshots `dropped_row`, `moved_source_ids`, `favorites`, `history`. Undo is manual
  from that row, plus deleting the matching `movie_slug_aliases` row.
- `tools/merge-backtest.mjs` is the read-only precision check; `tools/merge-duplicates.mjs --apply` runs
  the merge against a scratch `DATABASE_URL`.

## Enrichment passes

Each needs `TMDB_API_KEY` (and `TMDB_ENABLED`) or MDBList keys and is skipped while its key is empty.

- **MDBList ratings** (`mdblist.js`, `mdblistRatingsSync.js`): Rotten Tomatoes critic and audience
  scores for approved visible rows, batched, under a per-key daily budget tracked by a short sha256 key
  id. The backfill walks `movies` by id cursor from a persisted checkpoint and idles when done.
- **TMDB id lookup**: guesses an id from the title for rows with neither `tmdb_id` nor `imdb_id` into
  `tmdb_lookup_id`, never `tmdb_id`. It only feeds MDBList, so a wrong guess costs one score, never a
  merge. Like the cast-verified match, it asks again only while a title is new (`RETRY_WORTH_SQL`: added in
  the last 90 days, or released this year or last); an old title TMDB does not know stays unmatched.
- **Recommendations** (`recommendations.js`): TMDB recommendation/similar ids for the detail rail.
- **Credits** (`tmdbCreditsSync.js`; slugs in `people.js`): cast and director for verified identities;
  feeds `/person/<slug>` and the cast strip; also carries TMDB's vote score.
- **Reviews** (`tmdbReviewsSync.js`, after credits): verified identities, oldest `reviews_checked_at`
  first, up to 2 TMDB pages (`en-US`). Bodies become plain text, truncated to 4000 characters, dropped
  under 40; no avatars. `score` (0-100 from rating, length, recency) and `has_spoiler`
  (`reviewSpoiler.js`) are computed at write time. A success (incl. empty or a TMDB 404) repeats after
  `TMDB_REVIEWS_REFRESH_MS`, for a title released before last year after `TMDB_REVIEWS_OLD_REFRESH_MS`; any other failure retries after `TMDB_REVIEWS_RETRY_MS` and keeps the stored
  rows. Table `movie_reviews` (025), re-fetchable.
- **Descriptions** (`tmdbDescriptionsSync.js`; rules in `tmdbDescriptions.js`): for ready titles with a
  verified identity whose provider text is under 40 visible characters (none, a placeholder, a stub). One
  TMDB call reads every translation: a Vietnamese overview is stored as is; otherwise one model call per
  cycle (role `DESCRIBE`) renders the English one, else the original language's, in Vietnamese. Never
  written from a title alone: without an identity or any overview the page keeps the provider's text.
  - At most `TMDB_DESCRIPTIONS_LIMIT` identities a cycle, never-tried and newest first; the model calls
    share 150 s, because the pass holds `catalogLock`.
  - Table `tmdb_descriptions` (043), keyed by identity, so all seasons share a row. `ok` is final (delete
    the row to redo it); no overview or a 404 is asked again after `TMDB_DESCRIPTIONS_REFRESH_MS`, a failure
    after `TMDB_DESCRIPTIONS_RETRY_MS`, doubling.
  - The view models use it only while the provider's text is short, so a real one that arrives later wins.
- **Review summaries** (`reviewSummarySync.js`; rules and prompt in `reviewSummary.js`): "Có nên xem?" on the
  detail page. One model call a cycle (role `REVIEW`) for `REVIEW_SUMMARY_LIMIT` identities, newest year first,
  so new titles go ahead of the backlog; 150 s budget, because the pass holds `catalogLock`.
  - The verdict level is computed, never chosen by the model. Each score is placed on the scale of `SCORE_MARKS`
    ("Đáng xem" starts at IMDb 7.0, critics 80%, audience 75%); IMDb counts for one half, Rotten Tomatoes for the
    other. No score, no label. TMDB reviewers' own ratings do not count: a title at IMDb 2.1 averages 8.7 among them.
  - When every review read is rated and contradicts the level, the code opens the sentence ("Điểm chung rất thấp, dù …",
    `opposingLead`) and the model only finishes it, so the text never argues against its label.
  - Input per title: the 3 best-scored reviews and the 2 lowest-rated of the rest, sharing 3 500 characters.
    Not used: reviews flagged as spoilers, reviews fetched before the row's identity last changed. Titles with
    under 300 characters left get no summary. Output is limited in the prompt and checked again (`SUMMARY_LIMITS`).
  - Table `movie_review_summaries` (044), keyed by identity. After `REVIEW_SUMMARY_REFRESH_MS` a summary is redone
    only if the level changed or the reviews at least doubled; a failure waits `REVIEW_SUMMARY_RETRY_MS`,
    doubling, and keeps the stored text. An answer needs `why` and a reason to watch; when no review rates
    the title above 5/10, a reason to skip is enough. To redo rows, set `review_count=0, next_retry_at=now()` (as 045 did).
- Cast-verified match, AI match, promotion, season inference: [IDENTITY.md](IDENTITY.md).

## Invalidation

`invalidateForSlugs` (`src/invalidation.js`) runs in order:

0. **Drop the per-movie keys**: `movie:<slug>`, `recommendations:<slug>`. They do not depend on list order, so they go before step 1's wait, which a shutdown could cut short.
1. **List snapshot** (`requestSnapshotBuild`, [ARCHITECTURE.md](ARCHITECTURE.md#cache)): a build that
   *starts after* the call, so it sees the change; one build per process at a time, later requests share
   the next. The sync cycle uses a gap of 0; the AI match loop and the audit (outside `catalogLock`) ask for
   at most one build per 30 s. If that build fails or is refused, `catalog:snapshot:meta` is deleted, so
   lists and search run SQL until the next good build instead of caching the old order.
2. **Drop** the page keys: `home` and list pages 1..`INVALIDATE_PAGE_DEPTH` of every type, plus
   `list-rating:<type>:1..INVALIDATE_PAGE_DEPTH` for the sortable types (`phim-le`/`phim-bo`/`tv-shows`)
   in `INVALIDATE_LIST_TYPES`.
3. **Rebuild** those pages (the image prewarm's helper, at `INVALIDATE_PAGE_DEPTH` instead of
   `IMAGE_PREWARM_PAGE_DEPTH`).
4. **Revalidate** the matching Next render tags through `/api/internal/revalidate` in sequential batches
   of at most 32; the frontend replays each to every worker process (root `CLAUDE.md`). Tags of a batch that
   failed are kept in memory and go out with every later call, for up to an hour.

**Detail only** (`{ detailOnly: true }`, phase bucket `detail`): a review summary shows on the movie page and
nowhere else, so its slugs only lose `movie:<slug>` (key and Next tag). No snapshot, no page key, no rebuild:
most cycles change nothing else after step 8. Credits are not in it: person pages read them and are
refreshed through the `page:N` tags.

A failing step 1 or 3 is logged and the rest still run. The snapshot is also built at worker startup
(after `migrate()`, before the loops) and at the end of every cycle; `scripts/catalog-audit-apply.mjs`,
`tools/split-kk-seasons.mjs` and `tools/split-mixed-rows.mjs` build it before their own invalidation. Undo scripts that do not touch
Valkey rely on the end-of-cycle build and the read path's 50 min age limit.

## Images

### Cache layout

- Disposable SSD cache `/opt/stacks/blueflare/data/images`, read-write at `/data/images` in `api`
  only, read-only in `worker`. New files are sharded by hash prefix; old flat files stay readable.
- Variants `m` (480x720, q75) and `d` (1280x720, q75); URL `GET /i/{m|d}/<image_assets.id>.webp`, built
  in `viewmodels.js`. The cache identity is `image_assets.id` plus variant, never the requester host or
  route. The legacy `?url=&sig=` form is why `IMAGE_SIGNING_SECRET` is still required.
- `images.js` fetches a source only over https from an `IMAGE_ALLOWED_HOSTS` host, following at most 3
  redirects, each to such a host; any other redirect is a 502 (retried after 30 s).
- A future remote backend must keep keys aligned with
  `images/v2/{variant}/{hash-prefix}/{sha256}.webp` and the public URL contract.

### Prewarm (worker, end of every cycle)

The worker builds missing home/list/rating payloads through `getOrBuild` (`warmCatalogPayloads`,
`invalidation.js`); `prewarm.js` reads those viewmodels (incl. `sort=rating` pages), extracts the asset
URLs the next visitor will request and asks the API over the Docker network to build any missing. It
never writes the image cache (reads it only to skip existing entries) and stands down below
`IMAGE_PREWARM_MIN_FREE_BYTES` of free disk.

### Sweep (api, hourly)

`imageCacheSweep.js` removes orphan `.tmp` files and, only once the cache exceeds
`IMAGE_CACHE_MAX_BYTES`, evicts least-recently-read entries back under target. It lives in `api`, the
only writer.

### Heal

`healImageSources` walks NguonC list pages (lane `image-heal`, `IMAGE_HEAL_PAGES_PER_RUN` per cycle)
and replaces thumb/poster URLs that are empty or on a dead host with the list item's current ones
(providers keep the old URL when a fresh one is empty; NguonC's CDN moved from `phim.nguonc.com` to
`img.nguonc.com`). Once the walk has completed, every cycle also copies another provider's stored image
into movies that still have none. Re-run: delete the `crawl_checkpoints` row (nguonc / `image-heal`).

### Host check

Once per `IMAGE_HOST_CHECK_INTERVAL_MS`, ranged GETs on `IMAGE_HOST_CHECK_SAMPLES` random stored URLs
of every `IMAGE_ALLOWED_HOSTS` host; verdicts in `image_host_health`. A redirect is not followed and
counts as a live answer.

- Dead only when every sample is 404/410, DNS-gone or connection refused. 429/5xx/timeouts are
  inconclusive, one live sample clears it, and all hosts failing at once is treated as our own network.
- After `IMAGE_HOST_DEAD_AFTER_CHECKS` dead checks the host leaves the effective allowlist (api reloads
  it every 5 minutes, worker every cycle).
- After heal has finished, the dead host's links are cleared from `movies` (up to
  `IMAGE_HOST_PURGE_LIMIT` per run, skipping images still on disk) and its unreferenced `image_assets`
  are deleted in batches of 1000. Every column referencing `image_assets` needs an index, or each
  delete scans (migration 022).
- `IMAGE_DEAD_HOSTS` is the static override; delete a host's `image_host_health` row to reset it.
