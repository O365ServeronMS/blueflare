# Blueflare observability

Owns: how to debug the live stack. Covers the debug playbook, health signals, worker/api log
lines, Postgres diagnostics, alert thresholds, and the worker-exit/host-stall runbook.
Not here: what each job does ([SYNC.md](SYNC.md), [IDENTITY.md](IDENTITY.md)), deploy and
rollback ([OPERATIONS.md](OPERATIONS.md)). All checks below are read-only. Never print the stack
`.env`; give `docker inspect` a `--format`.

## Debug playbook

| Symptom | First check | Then |
| --- | --- | --- |
| site down, 5xx, slow | `curl -s 127.0.0.1:3200/api/health`, `docker ps -a --filter name=blueflare-` | skill `prod-health`; agent `prod-investigator` for host CPU steal/RAM/kernel stalls ([runbook](#worker-exit-and-host-stall-response)) |
| `/api/health` 503 / worker stale | heartbeat `status`, `failure_streak`, `ageMs` in `/api/health` | `docker logs --since 1h blueflare-worker`, then the [runbook](#worker-exit-and-host-stall-response) |
| a page shows wrong or old data | `curl 127.0.0.1:3200/api/movie/<slug>` vs the page; `x-blueflare-cache` header | skill `db-query` (one movie + sources); if the API is right, Next tags/Cloudflare ([CLOUDFLARE.md](../infra/CLOUDFLARE.md)) |
| a list or search page misses a new title, or lists/search got slow | snapshot age: `docker exec blueflare-valkey valkey-cli GET catalog:snapshot:meta` (`builtAt` is ms since epoch) | `list snapshot` lines in the worker log; rebuild by hand below ([ARCHITECTURE.md](ARCHITECTURE.md#cache)) |
| a title vanished | stale-source hard delete or audit hide: grep worker logs for the slug | `catalog_state`, `catalog_audit_actions`, `movie_slug_aliases` via `db-query` |
| wrong TMDB identity / poster / cast | `tmdb_identity_changes` for the row | [IDENTITY.md](IDENTITY.md#scripts) report/undo; agent `identity-sampler` for a sample |
| a sync step fails every cycle | the warn line below and its first occurrence | agent `bug-hunter` with the excerpt (it pins a failing test) |
| images missing / 404 | prewarm and sweep lines; `image_host_health` | [SYNC.md](SYNC.md#images) |
| Valkey down, API slower or `/api/health` 503 | `curl -s 127.0.0.1:3200/api/health` (`valkey`), `docker logs --since 15m blueflare-api \| grep '\[valkey\]'` | the API keeps answering from PostgreSQL (`x-blueflare-cache: POSTGRES`); restart Valkey only on request ([ARCHITECTURE.md](ARCHITECTURE.md#cache)) |
| AI match or audit idle | `tmdb ai match loop: blocked`, `[ai] attempt` lines | [AI.md](AI.md#routing-and-fallback), `ai_quota_ledger` |
| noisy logs, need the shape | agent `digest` (clusters, counts, first/last seen) | |
| after a deploy | agent `prod-tester` (`quick`) | `scripts/rollback.sh` only on request |

Causes seen before (so check them first): host CPU steal from the hypervisor freezing the
worker; RAM exhaustion from other sessions on the VPS; a provider CDN move leaving dead image
links; a unique-index violation in an upsert repeating every cycle.

## Runtime signals

- `/api/health` (`no-store`): PostgreSQL/Valkey latency, provider health, cache version, worker
  heartbeat. A PostgreSQL or Valkey failure, or a missing, failed or stale heartbeat, makes it 503;
  a fresh `degraded` heartbeat stays 200 but needs a look.
- The worker writes `catalog:worker:heartbeat` to Valkey at start and every cycle. TTL = two sync
  intervals + 5 minutes (35 min by default). Consume it through `/api/health`, not the key.
- `/api/metrics`: in-memory request, error, latency and cache-status counters; header
  `x-blueflare-metrics: $METRICS_TOKEN`; 404 while the token is empty; reset on api restart.
  `IMAGE-BUILD` dominating `IMAGE-DISK-HIT` is normal (Cloudflare holds images a year, the origin
  sees each once); judge the image cache by the prewarm line.
- List order snapshot: `catalog:snapshot:meta` holds `{gen, builtAt, counts, searchHash}`;
  `valkey-cli LLEN catalog:snapshot:list:phim-le` must equal `counts["list:phim-le"]`. A missing or stale
  snapshot only costs speed (lists and search run SQL). Rebuild by hand, on request only (it writes
  Valkey): `docker exec blueflare-worker node --input-type=module -e "const s = await
  import('./src/listSnapshot.js'); console.log(await s.buildListSnapshots()); process.exit(0)"`.
  The `api` reloads its search index within 5 s.
- Header `x-blueflare-cache`: `VALKEY-HIT`, `VALKEY-STALE-SERVED`, `VALKEY-HIT-AFTER-LOCK`,
  `VALKEY-REFRESH` or `POSTGRES`.
- Cloudflare: track `CF-Cache-Status`/`Age` separately for static assets, HTML, catalog JSON and
  images; never blend search, health, metrics or video into a hit rate.
- `provider_health.consecutive_failures` / `last_error`: provider outage or schema drift.

## Log lines

`docker logs` is the whole interface. `N` = a number; a warn is `console.warn`.

### Sync cycle

| Line | Meaning | Look when |
| --- | --- | --- |
| `[worker] <provider> head imported=… skippedUnchanged=… detailFailures=… durationMs=…` | head pages of one provider | `detailFailures` high: provider trouble |
| `[worker] <provider> backfill imported=…`, `… backfill sweep restarted at page …` | backfill step | |
| `[worker] <provider> detail failed for <slug>` / `upsert failed for <slug>` (warn) | one item failed, the page goes on | the same slug every cycle: a bug |
| `[worker] <provider> sync failed` / `backfill failed` (error) | the provider step failed | repeated |
| `[worker] stale source refresh mode=… checked=… refreshed=… unchanged=… notFound=… transient=… conflicts=…` | stale lane | `conflicts` stuck above 0 |
| `[worker] image heal pages=… changed=… fromAlternate=…` | heal walk | |
| `[worker] image host check probed=… dead=…` | daily host verdicts | `dead` not `-` |
| `[worker] tmdb image fallback checked=… matched=…`, `[worker] tmdb lookup checked=…` | TMDB image/lookup passes | |
| `[worker] provider ids mode=… pages=… … assigned=… merged=… conflict=… imdbFilled=… lookups=… deferred=… errors=… reasons=…` | provider id pass | `errors` rising, `deferred` high for days |
| `[worker] provider identity pass failed`, `[worker] provider ids <provider> page N failed` (warn) | pass or walk failed | repeated: the walk is stuck |
| `[worker] duplicate merge ok <drop> => <keep> …`, `… merged=… skipped=… remaining=… ambiguous=…` | merge applied / cycle summary | |
| `[worker] ALERT duplicate merge …` (warn) | failed/stale merges, ambiguous pairs, `remaining` > `MERGE_ALERT_PENDING`, or 3 cycles without progress | any |
| `[worker] resource invalidation changed=N home precomputed` / `no canonical changes; existing cache remains active` (warn) | invalidation #1 | |
| `[worker] invalidate slugs=N snapshot_ms=… rebuild_ms=…` | one `invalidateForSlugs` call, in or outside the cycle: time waiting for the list snapshot, time rebuilding home and list pages | `snapshot_ms` above ~30 000 from the AI loop is its 30 s gap; otherwise a slow build |
| `[worker] list snapshot gen=… ms=… counts=list:phim-moi-cap-nhat=…,…` | list order snapshot swapped in ([ARCHITECTURE.md](ARCHITECTURE.md#cache)); `gen` is its read time in µs; `[script]` instead of `[worker]` when a catalog script built it | `ms` above a few seconds |
| `[worker] list snapshot gen=… ms=… skipped: a newer snapshot is already stored` | another build (script or loop) stored a newer read; nothing to do | |
| `[worker] list snapshot gen=… ms=… skipped: a temp key was missing …` (warn) / `[worker] list snapshot failed: <msg>` (warn) | a build was refused or failed; the stored snapshot stays, reads fall back to SQL once it is 50 min old | repeated: Valkey memory (`evicted_keys`) or PostgreSQL trouble |
| `[worker] list snapshot before invalidation failed` / `after cycle failed` / `invalidation rebuild failed` (warn) | a step of invalidation or the end-of-cycle build threw; the rest ran | repeated |
| `[worker] list snapshot not refreshed before invalidation; …` / `list snapshot discard failed` (warn) | the build an invalidation waited for failed or was refused, so the snapshot meta was dropped: lists and search run SQL until the next good build | repeated: see the `list snapshot failed` / `skipped` lines |
| `[worker] postgres jit=off` / `[api] postgres jit=off` | boot check of the pool's `-c jit=off`; a warn with another value means `DATABASE_URL` carries `?options=` that overrides it | any value but `off` |
| `[worker] mdblist ratings …`, `[worker] mdblist backfill …` | ratings passes, budget `reserved`/`spent` | `… pass failed` |
| `[worker] tmdb recommendations\|credits\|reviews checked=… ok=… empty=… not_found=… error=…` | enrichment (`error=` is a counter) | `error` high, or `… pass failed` |
| `[worker] tmdb match checked=…` | cast-verified match | |
| `[worker] tmdb identity promote checked=… assigned=… merged=… blocked=… conflict=…` | promotion (apply only); `[worker] tmdb identity promotion failed` on error | `conflict` rising, any failure |
| `[worker] tmdb season infer mode=… checked=… assigned=… blocked=… reasons=…` | season inference | |
| `[worker] tmdb lookup corrected=N` | lookup ids fixed from cast matches | |
| `[worker] image prewarm selected=… cached=… warmed=… failed=… bytes=… durationMs=…` | prewarm; steady state `warmed=0`, all `cached`. `declined=`: cache unreadable or free disk under `IMAGE_PREWARM_MIN_FREE_BYTES` | `failed` (reason in `errors=`) or `declined` |
| `[worker] hero trending refreshed candidates=… matched=…` | hourly hero list | `hero trending refresh failed` |
| `[worker] … failed` (any other warn ending in `failed`) | that step failed this cycle | repeated |

### Repository

| Line | Meaning | Look when |
| --- | --- | --- |
| `[repository] dropped summary source provider=… slug=… hidden=…` (warn) | a renamed slug's detail arrived; the summary source was removed and source-less movies hidden (`-` if none) | repeated for one slug |
| `[repository] imdb <id> dropped on type change for <slug>, held by <owner>` (warn) | a media_type change collided on `movies_imdb_identity_idx`; the row's imdb_id was cleared | repeated for one slug (a provider flip-flopping the type) |
| `[repository] identity candidate rejected provider=…` (warn) | an identity lookup refused a candidate row | |

### AI match, audit and AI module

| Line | Meaning | Look when |
| --- | --- | --- |
| `[worker] tmdb ai match mode=… scope=… requests=… checked=… verified=… unverifiable=… none=… error=… merged=… assigned=… tokens=prompt/output/thoughts models=…` | one ranked batch | `error` rising |
| `[worker] tmdb ai match loop: blocked\|idle` | state changes only: `blocked` = no usable key/model now, `idle` = backlog empty | `blocked` for long |
| `[worker] tmdb ai match batch failed`, `… assign failed for <slug>`, `… could not record run for <slug>`, `… loop tick failed`, `… invalidation failed` (warn) | a part of the pass failed | repeated |
| `[worker] tmdb ai match: AI quota exhausted, resuming next cycle` | loop off only | |
| `[worker] ai quota ledger save failed\|could not load` (warn) | ledger counted in memory until it recovers | persistent |
| `[ai] attempt role=… provider=… model=… key=k1 error="…" status=… ms=… out=…` | one failed model attempt (successes are not logged) | the same pair failing for hours |
| `[worker] catalog audit run=N mode=… rows=… groups=… loadMs=…` | audit started | |
| `[worker] catalog audit run=N done\|partial\|failed statuses={…} requests=… [memory=… memorySkipped=… memoryWouldSkip=…]` | audit finished | `failed`, or `failedPacks` |
| `[worker] catalog audit loop stopped unexpectedly` (error) | the audit loop died | any |

### API, auth, backup

| Line | Meaning | Look when |
| --- | --- | --- |
| `[api] image cache sweep files=… bytes=… evicted=… freedBytes=… tmpRemoved=…` | hourly sweep, normally `evicted=0` | `tmpRemoved` > 0: image builds crash between write and rename |
| `[api] postgres warm-up: <ok>/4 clients, <message>` (warn) | the boot warm-up of the api pool's `min` clients failed in part; requests open clients on demand | repeated at every boot |
| `[api] request failed` (error) | an unhandled request error | any |
| `[api]` or `[worker] list snapshot stale gen=… age=…s → SQL` (warn) | the list snapshot (or the search index loaded from it) is older than 50 min; lists and search run SQL until the next build. Once per `gen` | the worker is not completing cycles |
| `[api] search index refresh failed: …` (warn) | the 5 s search-index poller threw | repeated |
| `[auth] rate-limit store unavailable, using memory counters` | Valkey down; limits per process | beyond the 5 s backoff |
| `[backup] dump … / offsite s3://… / prune local … / prune remote …` | one backup cycle | `upload failed`: the dump is only on the VPS; the daemon logs `backup cycle failed; retrying next interval` and keeps running (only `--once` exits non-zero) |

### Cache (Valkey)

| Line | Meaning | Look when |
| --- | --- | --- |
| `[valkey] connection error …` | the client lost or cannot reach Valkey; it keeps reconnecting in the background | beyond a restart: Valkey is down |
| `[valkey] read failed` / `write failed` / `lock acquire failed` / `invalidation failed` (error) | one cache operation refused; the request was built from PostgreSQL | repeated outside an outage |
| `[valkey] version bump after reconnect failed` | the new cache version after a reconnect was not written; old entries expire on their TTL | repeated |

## Postgres diagnostics

Read-only, in a quiet window (`pg_stat_statements` is optional):

```sql
SELECT relname, n_live_tup, n_dead_tup, last_autoanalyze, last_autovacuum
FROM pg_stat_user_tables WHERE relname IN ('movies', 'movie_provider_sources') ORDER BY relname;

SELECT calls, round(total_exec_time::numeric, 1) AS total_ms, round(mean_exec_time::numeric, 1) AS mean_ms,
       rows, left(query, 240) AS query
FROM pg_stat_statements WHERE query ILIKE '%FROM movies%' ORDER BY total_exec_time DESC LIMIT 20;
```

Sessions per process: `SELECT application_name, state, count(*) FROM pg_stat_activity GROUP BY 1, 2;`
shows `blueflare-api` (≥ 4 rows, idle, once warmed) and `blueflare-worker`. A
`?application_name=` in `DATABASE_URL` wins over the pool profile, which wins over `PGAPPNAME`. pg-pool
never reopens clients to reach `min`: after a postgres restart or connection errors the api sits
below 4 until load opens clients again (an api restart re-runs the warm-up).

Use `EXPLAIN (ANALYZE, BUFFERS)` on representative home/list/search queries before
and after an index change (migration 004 holds the read-path indexes and `pg_trgm`). Keep an
index only when it pays for its write cost.

## Suggested alerts

- health not `ok` for 2 consecutive checks; worker `degraded` > 5 min, or reason `missing`,
  `failed`, `stale`, `invalid` once.
- provider `consecutive_failures` >= 3.
- API 5xx > 1% over 5 min; `POSTGRES` builds > 5% of catalog reads after warmup.
- image responses 5xx or repeated source fetch failures.
- repeated `[auth] rate-limit store unavailable`, or sustained 503 `busy` on `/api/auth/*`.
- host CPU steal > 10% for 5 min, disk await > 100 ms for 5 min, any kernel `soft lockup` or
  Docker `restartmanger wait error`. These need the VPS provider, not an application restart.

## Worker exit and host-stall response

When the worker is stale, preserve evidence before changing anything (`DD` = sysstat day):

```bash
cd /opt/stacks/blueflare
docker compose ps -q worker | xargs docker inspect --format 'status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} error={{json .State.Error}} restarts={{.RestartCount}}'
docker compose logs --timestamps --since '2h' worker
journalctl -u docker -u containerd --since '2 hours ago'
journalctl -k --since '2 hours ago' | grep -Ei 'soft lockup|blocked for|oom|i/o error'
sar -u ALL -d -q -f /var/log/sysstat/saDD
```

- `ECONNRESET`, connection timeout/refused and PostgreSQL startup/recovery codes are
  dependency-transient: the worker retries with capped backoff and writes `degraded`. Anything
  else is fail-fast: it writes `failed`, exits non-zero, and Compose shows the bad release. Do not
  add a blanket catch or an infinite crash loop.
- A cycle that never settles is treated the same way. Each cycle's deadline equals the heartbeat
  TTL and each heartbeat write is bounded at 10 s. On expiry the worker writes `failed`, closes
  its pools (5 s cap) and exits so `restart: unless-stopped` replaces it. Why: Docker does not
  restart an `unhealthy` container, and a promise lost in a host freeze once left the worker
  alive and idle for good.
- If CPU steal, block-device await, soft lockups, `containerd-shim`/`runc` stalls or Docker
  restart-manager conflicts coincide, open a VPS-provider ticket with the timestamps, `sar` and
  kernel/Docker excerpts. Do not restart `containerd` automatically: it disrupts every workload
  and erases evidence. Move hosts only after a provider root cause or a recurrence under normal
  load, then validate restore and health.
