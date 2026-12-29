# Blueflare observability

Owns: how to debug the live stack: the debug playbook, health signals, worker/api log lines, Postgres
diagnostics, alert thresholds and the worker-exit/host-stall runbook.
Not here: what each job does ([SYNC.md](SYNC.md), [IDENTITY.md](IDENTITY.md)), deploy and rollback
([OPERATIONS.md](OPERATIONS.md)), edge hit rates ([CLOUDFLARE.md](../infra/CLOUDFLARE.md)). Every check
below is read-only. Never print the stack `.env`; give `docker inspect` a `--format`.

## Debug playbook

| Symptom | First check | Then |
| --- | --- | --- |
| site down, 5xx, slow | `curl -s 127.0.0.1:3200/api/health`, `docker ps -a --filter name=blueflare-` | skill `prod-health` (also host CPU steal/RAM/kernel stalls; [runbook](#worker-exit-and-host-stall-response)) |
| `/api/health` 503 / worker stale | heartbeat `status`, `failure_streak`, `ageMs` in `/api/health` | `docker logs --since 1h blueflare-worker`, then the [runbook](#worker-exit-and-host-stall-response) |
| a page shows wrong or old data | `curl 127.0.0.1:3200/api/movie/<slug>` vs the page; `x-blueflare-cache` | skill `db-query` (one movie + sources); if the API is right, Next tags/Cloudflare ([CLOUDFLARE.md](../infra/CLOUDFLARE.md)) |
| a list or search page misses a new title, or got slow | snapshot age: `docker exec blueflare-valkey valkey-cli GET catalog:snapshot:meta` (`builtAt` in ms since epoch) | `list snapshot` lines in the worker log; rebuild by hand below ([ARCHITECTURE.md](ARCHITECTURE.md#cache)) |
| a title vanished | stale-source hard delete or audit hide: `movie_deletions` by slug ([undo](SYNC.md#stale-sources)), worker logs | `catalog_state`, `catalog_audit_actions`, `movie_slug_aliases` via `db-query` |
| wrong TMDB identity / poster / cast | `tmdb_identity_changes` for the row | [IDENTITY.md](IDENTITY.md#scripts) report/undo |
| a sync step fails every cycle (red n8n execution, a Telegram [alert](#alerts)) | the warn line below and its first occurrence | agent `bug-hunter` with the excerpt (it pins a failing test) |
| images missing / 404 | prewarm and sweep lines; `image_host_health` | [SYNC.md](SYNC.md#images) |
| Valkey down, API slower or `/api/health` 503 | `/api/health` (`valkey`), `docker logs --since 15m blueflare-api \| grep '\[valkey\]'` | the API keeps answering from PostgreSQL (`x-blueflare-cache: POSTGRES`); restart Valkey only on request |
| AI match or audit idle | `tmdb ai match loop: blocked`, `[ai] attempt` lines | [AI.md](AI.md#routing-and-fallback), `ai_quota_ledger` |
| after a deploy, or a red `deploy` run on GitHub | agent `prod-tester` (`quick`); an automatic deploy: `~/.local/state/blueflare-deploy/<run>.<attempt>.log`, `journalctl --user -u blueflare-autodeploy.service` | [what the answers mean](OPERATIONS.md#automatic-deploy); `scripts/rollback.sh` only on request |

Causes seen before (check them first): host CPU steal from the hypervisor freezing the worker; RAM
exhaustion from other sessions on the VPS; a provider CDN move leaving dead image links; a unique-index
violation in an upsert repeating every cycle.

## Runtime signals

- `GET /api/health` (also `/healthz`, `no-store`): PostgreSQL/Valkey latency, provider health, cache
  version, worker heartbeat. 503 when PostgreSQL or Valkey fails or the heartbeat is missing, stale,
  unreadable or `failed`; a fresh `degraded` heartbeat stays 200 but needs a look.
- The worker writes `catalog:worker:heartbeat` to Valkey at start and every cycle, TTL two sync
  intervals + 5 minutes (35 min by default). Read it through `/api/health`, not the key. With
  `WORKER_ORCHESTRATOR=n8n` it also carries `driver` (`n8n`, or `internal` during the fallback; shown by
  `/api/health`) and `last_n8n_cycle_at`, the end of the last n8n cycle that completed (absent until one
  has); no `driver` = internal mode. In n8n mode the last heartbeat is written again every minute, with its
  first `updated_at`, so one that Valkey lost comes back.
- `/api/health` `.worker.heartbeat.failed_phases`: names of the phases that
  [failed](SYNC.md#who-drives-the-cycle) in the last cycle this worker process completed; `[]` when none did
  or none is complete. Names only (the endpoint is public): the errors are in the worker log and the alert.
- `failure_streak`: cycles that failed in a row. A restart keeps it, only a completed cycle sets it back to
  0; failed tries to start add to it until the start succeeds. A worker that finds the heartbeat of the one before it at `running` or
  `starting` counts one more: that process died inside its cycle or before its first (crash, OOM kill). A SIGTERM, as in every deploy, does not count:
  from the signal on the heartbeat (the key, not `/api/health`) carries `stopped_at`, its status unchanged.
- `GET /api/metrics`: in-memory request, error, latency and cache-status counters, reset on api restart;
  header `x-blueflare-metrics: $METRICS_TOKEN`, 404 while the token is empty. `IMAGE-BUILD` outnumbering
  `IMAGE-DISK-HIT` is normal (Cloudflare holds images a year); judge the image cache by the prewarm line.
- Header `x-blueflare-cache`: `VALKEY-HIT`, `VALKEY-STALE-SERVED`, `VALKEY-HIT-AFTER-LOCK`,
  `VALKEY-REFRESH` or `POSTGRES`.
- List order snapshot: `catalog:snapshot:meta` = `{gen, builtAt, counts, searchHash}`;
  `valkey-cli LLEN catalog:snapshot:list:phim-le` must equal `counts["list:phim-le"]`. A missing or stale
  snapshot only costs speed (SQL). Rebuild by hand, on request only (it writes Valkey):
  `docker exec blueflare-worker node --input-type=module -e "const s = await
  import('./src/listSnapshot.js'); console.log(await s.buildListSnapshots()); process.exit(0)"`; the
  `api` reloads its search index within 5 s.
- `provider_health.consecutive_failures` / `last_error`: provider outage or schema drift.

## Log lines

`docker logs` is the whole interface; a warn is `console.warn`.

### Sync cycle

| Line | Meaning | Look when |
| --- | --- | --- |
| `[worker] <provider> head imported=… skippedUnchanged=… detailFailures=… durationMs=…` | head pages | `detailFailures` high: provider trouble |
| `[worker] <provider> backfill imported=…`, `… backfill sweep restarted at page …` | backfill | |
| `[worker] <provider> detail failed for <slug>` / `upsert failed for <slug>` (warn) | one item; the page goes on | same slug every cycle: a bug |
| `[worker] <provider> sync failed` / `backfill failed` (error) | provider step failed | repeated |
| `[worker] stale source refresh mode=… checked=… refreshed=… unchanged=… notFound=… listed=… transient=… conflicts=…` | stale lane | `conflicts` stuck above 0; `listed` above 0 for weeks: the provider lists titles whose detail is 404 |
| `[worker] image heal pages=… changed=… fromAlternate=…` | heal walk | |
| `[worker] image host check probed=… dead=…` | daily host verdicts | `dead` not `-` |
| `[worker] tmdb image fallback checked=… matched=…`, `[worker] tmdb lookup checked=…` | TMDB passes | |
| `[worker] provider ids mode=… checked=… … assigned=… merged=… conflict=… imdbFilled=… lookups=… deferred=… errors=… reasons=…` | provider id pass | `errors` rising, `deferred` high for days |
| `[worker] provider ids overwrite count failed; …` (warn) | the daily cap could not be read, so the batch overwrites and merges nothing | repeated |
| `[worker] provider identity pass failed`, `[worker] <provider> refresh of list ids failed` (warn) | pass failed / a list page's ids were not stored | repeated |
| `[worker] duplicate merge ok <drop> => <keep> …`, `… merged=… skipped=… remaining=… ambiguous=…` | merge applied / summary | |
| `[worker] ALERT duplicate merge …` (warn) | failed/stale merges, ambiguous pairs, `remaining` > `MERGE_ALERT_PENDING`, or 3 cycles without progress | any |
| `[worker] resource invalidation changed=N home precomputed` / `no canonical changes; existing cache remains active` (warn) | invalidation #1 | |
| `[worker] invalidate detail slugs=N` | movie pages with a new review summary; home and lists untouched | |
| `[worker] invalidate slugs=N snapshot_ms=… rebuild_ms=…` | one `invalidateForSlugs`: snapshot wait, then page rebuild | `snapshot_ms` > ~30 000 outside the AI loop's 30 s gap: slow build |
| `[worker] list snapshot gen=… ms=… counts=list:phim-moi-cap-nhat=…,…` (`[script]` from a catalog script) | swapped in; `gen` = read time in µs | `ms` above a few seconds |
| `[worker] list snapshot gen=… ms=… skipped: a newer snapshot is already stored`; `… skipped: a temp key was missing …` (warn); `[worker] list snapshot failed: <msg>` (warn) | first normal; others: build refused/failed, the stored snapshot stays, reads use SQL once it is 50 min old | repeated: Valkey memory (`evicted_keys`) or PostgreSQL |
| `[worker] list snapshot before invalidation failed` / `after cycle failed` / `invalidation rebuild failed`; `[worker] list snapshot not refreshed before invalidation; …` / `list snapshot discard failed` (warn) | a step or the end-of-cycle build threw (the rest ran); "not refreshed": meta dropped, lists/search on SQL until the next good build | repeated |
| `[config] <KEY>_MODE="…" is not one of off\|dry-run\|apply; using off` (warn) | a typo in the stack `.env`; that job is off | any |
| `[worker] postgres jit=off` / `[api] postgres jit=off` | boot check; another value: `DATABASE_URL` `?options=` overrides it | any value but `off` |
| `[worker] mdblist ratings …`, `[worker] mdblist backfill …` | ratings passes, budget `reserved`/`spent` | `… pass failed` |
| `[worker] tmdb recommendations\|credits\|reviews checked=… ok=… empty=… not_found=… error=…` | enrichment (`error=` counts) | `error` high, or `… pass failed` |
| `[worker] tmdb match checked=…` | cast-verified match | |
| `[worker] tmdb identity promote checked=… assigned=… merged=… blocked=… conflict=… deferred=…` | promotion (apply only); `deferred` = the season lookup failed, asked again next cycle; error: `tmdb identity promotion failed` | `conflict` rising, any failure |
| `[worker] tmdb season infer mode=… checked=… assigned=… blocked=… reasons=…` | season inference | |
| `[worker] tmdb lookup corrected=N` | lookup ids fixed from cast matches | |
| `[worker] tmdb descriptions checked=… tmdb=… ai=… empty=… not_found=… error=… changed=…` | missing descriptions: `tmdb` = TMDB had a Vietnamese one, `ai` = rendered by the model, `changed` = slugs; no line when nothing is due | `error` in every cycle |
| `[worker] tmdb descriptions ai failed titles=N <reason>` (warn) | the cycle's model call failed; those titles back off | repeated: ChatGPT quota or login in 9router |
| `[worker] tmdb description failed for <slug>` / `not stored for <slug>` (warn) | one TMDB call / write failed | same slug every time |
| `[worker] review summaries checked=… ok=… error=… inputTokens=… outputTokens=… changed=…` | review summaries, one model call; no line when nothing is due | `error` in every cycle; `outputTokens` far over 1 000 |
| `[worker] review summaries ai failed titles=N <reason>` / `not stored for <slug>` (warn) | the cycle's model call / one write failed; those titles back off | repeated: ChatGPT quota or login in 9router |
| `[worker] WARN the process before this one died inside a cycle or before its first, failure_streak=N` (warn) | crash or OOM kill, counted as a failed cycle | any: the [runbook](#worker-exit-and-host-stall-response) |
| `[worker] image prewarm selected=… cached=… warmed=… failed=… bytes=… durationMs=…` | steady: `warmed=0`, all `cached`; `declined=`: cache unreadable or disk under `IMAGE_PREWARM_MIN_FREE_BYTES` | `failed` (`errors=`) or `declined` |
| `[worker] hero trending refreshed candidates=… matched=…` | hourly hero list | `hero trending refresh failed` |
| `[worker] n8n mode: control server on <host>:<port>` | n8n mode started ([SYNC.md](SYNC.md#who-drives-the-cycle)) | |
| `[worker] n8n cycle aborted kind=… phase=… flushed=N <error>` (warn) | the n8n cycle ended early before/in `phase`; N slugs invalidated on the way out. `transient`, `n8n-idle` (n8n stopped calling), `stopping` (SIGTERM), `fatal` (the worker exits) | `n8n-idle` or `transient` repeated: the n8n execution, then the dependency |
| `[worker] invalidation after an aborted cycle failed` (warn) | those slugs expire on TTL | repeated |
| `[worker] WARN no completed n8n cycle for <m> min; running internal cycles` (warn), `[worker] n8n resumed` | fallback on / off (off = n8n began a cycle) | on: n8n is down or its workflow is unpublished; on and off at every tick, with `n8n cycle aborted` between: the workflow does not match the worker's phases |
| `[worker] ALERT ⚠️ …` / `ALERT ✅ …` (warn) | an [alert](#alerts) started, still lasts / is over | any |
| `[worker] alert not sent <reason>`, `alerts are only logged: …` (warn) | Telegram refused or is unreachable (tried again next cycle) / one of its two keys is missing | repeated: bot token, chat id |
| `[worker] alert check failed …` (warn) | the disk or backup state could not be read | repeated |
| `[worker] control request failed` (error) | a bug in the control server | any |
| `[worker] … failed` (any other warn ending in `failed`) | that step failed this cycle | repeated |

### Repository

| Line | Meaning | Look when |
| --- | --- | --- |
| `[repository] dropped summary source provider=… slug=… hidden=…` (warn) | renamed slug's detail arrived; summary source removed, source-less movies hidden (`-`: none) | repeated for one slug |
| `[repository] released provider id provider=… id=… from=…` (warn) | the provider moved a retired slug's id to another slug of the same film; the retired source gave it up | repeated for one id |
| `[repository] imdb <id> dropped on type change for <slug>, held by <owner>` (warn) | media_type change collided on `movies_imdb_identity_idx`; imdb_id cleared | repeated for one slug (provider flip-flopping the type) |
| `[repository] provider id ignored provider=… slug=… ids=… holder=… reason=different-work` (warn) | the provider's id belongs to another film's row | the two films are the same work |
| `[repository] identity candidate rejected provider=…` (warn) | an identity lookup refused a candidate row | |

### AI match, audit and AI module

| Line | Meaning | Look when |
| --- | --- | --- |
| `[worker] tmdb ai match mode=… scope=… requests=… checked=… verified=… unverifiable=… none=… error=… merged=… assigned=… tokens=prompt/output/thoughts models=…` | one ranked batch | `error` rising |
| `[worker] tmdb ai match loop: blocked\|idle` | state changes only: no usable key/model / backlog empty | `blocked` for long |
| `[worker] tmdb ai match batch failed`, `… assign failed for <slug>`, `… could not record run for <slug>`, `… loop tick failed`, `… invalidation failed` (warn) | a part of the pass failed | repeated |
| `[worker] tmdb ai match: AI quota exhausted, resuming next cycle` | loop off only | |
| `[worker] ai quota ledger save failed\|could not load` (warn) | ledger counted in memory until it recovers | persistent |
| `[ai] attempt role=… provider=… model=… key=k1 error="…" status=… ms=… out=… [detail="…"]` | one failed attempt (successes not logged); `bad JSON: invalid JSON` is asked once more, `detail` shows where the answer broke | same pair failing for hours; the pass's own `ai failed` line right after a `bad JSON`: the second answer was broken too |
| `[worker] catalog audit run=N mode=… rows=… groups=… loadMs=…` | audit started | |
| `[worker] catalog audit run=N done\|partial\|failed statuses={…} requests=… [aiWaitMs=…] [memory=… memorySkipped=… memoryWouldSkip=…]` | audit finished | `failed`, or `failedPacks` |
| `[worker] catalog audit run=N waiting <s>s for the model: <reason>` | 9router has no usable model; the run waits and asks again | repeated: ChatGPT quota or login in 9router |
| `[worker] catalog audit loop stopped unexpectedly` (error) | the audit loop died | any |

### API, auth, backup, Valkey

| Line | Meaning | Look when |
| --- | --- | --- |
| `[api] image cache sweep files=… bytes=… evicted=… freedBytes=… tmpRemoved=…` | hourly, normally `evicted=0` | `tmpRemoved` > 0: builds crash between write and rename |
| `[api] image source unavailable asset=… variant=… status=… host=…` (warn) | source error or refused redirect; remembered 1 h (404/410), else 30 s | one host for many assets: run the host check |
| `[api] postgres warm-up: <ok>/4 clients, <message>` (warn) | part of the api pool warm-up failed; clients open on demand | every boot |
| `[api] request failed` (error) | an unhandled request error | any |
| `[api]` or `[worker] list snapshot stale gen=… age=…s → SQL` (warn) | snapshot (or the search index from it) older than 50 min; SQL until the next build; once per `gen` | worker not completing cycles |
| `[api] search index refresh failed: …` (warn) | the 5 s search-index poller threw | repeated |
| `[account] api call failed method=… route=… code=… [skipped=N]` (error, in `blueflare-frontend`) | login, logout or an `/api/me` call got no usable answer (the visitor sees a 502; after a logout nothing, and the session stays valid), for a `PUT`/`DELETE` after 8 s of retries; one line a minute per route and code in each worker, `skipped` = the ones since its last line. `code`: a network error, `TimeoutError` (10 s), `NOT_JSON_<status>`, `NO_SESSION` | any outside an `api` restart |
| `no frontend worker answered a visitor or 8 health checks in a row …` (error, in `blueflare-frontend`) | every Next worker hung for two minutes; the balancer exits and Docker restarts the container | any: find the page that hangs them |
| `[auth] rate-limit store unavailable, using memory counters` | Valkey down; limits per process | beyond the 5 s backoff |
| `[backup] could not record the backup state (…)` | the backup itself is fine; `ops_state` was not written | repeated: the 26 h alert will be wrong |
| `[backup] dump … / offsite s3://… / prune local … / prune remote …` | one backup cycle | `upload failed`: the dump is only on the VPS; the daemon logs `backup cycle failed; retrying next interval` and keeps running (only `--once` exits non-zero) |
| `[valkey] connection error …` | lost/cannot reach Valkey; keeps reconnecting | beyond a restart: Valkey down |
| `[valkey] read failed` / `write failed` / `lock acquire failed` / `invalidation failed` (error) | one cache operation refused; built from PostgreSQL | repeated outside an outage |
| `[valkey] version check after connect failed, retrying` | logged once per connection, usually `LOADING`; retried every 250 ms until the new cache version is written | any other message |

## Postgres diagnostics

Read-only, in a quiet window (`pg_stat_statements` is optional):

```sql
SELECT relname, n_live_tup, n_dead_tup, last_autoanalyze, last_autovacuum
FROM pg_stat_user_tables WHERE relname IN ('movies', 'movie_provider_sources') ORDER BY relname;

SELECT calls, round(total_exec_time::numeric, 1) AS total_ms, round(mean_exec_time::numeric, 1) AS mean_ms,
       rows, left(query, 240) AS query
FROM pg_stat_statements WHERE query ILIKE '%FROM movies%' ORDER BY total_exec_time DESC LIMIT 20;
```

`SELECT application_name, state, count(*) FROM pg_stat_activity GROUP BY 1, 2;` shows `blueflare-api`
(≥ 4 idle rows once warmed) and `blueflare-worker`. A `?application_name=` in `DATABASE_URL` wins over
the pool profile, which wins over `PGAPPNAME`. pg-pool never reopens clients to reach `min`: after a
postgres restart or connection errors the api sits below 4 until load opens clients (an api restart
re-runs the warm-up).

Run `EXPLAIN (ANALYZE, BUFFERS)` on representative home/list/search queries before and after an index
change (migration 004 holds the read-path indexes and `pg_trgm`); keep an index only when it pays for
its write cost.

## Alerts

`src/alerts.js`, in the worker, at the end of every cycle in both modes. Sent to a Telegram chat when
`ALERT_TELEGRAM_BOT_TOKEN` and `ALERT_TELEGRAM_CHAT_ID` are set, otherwise only logged (`[worker] ALERT`). One
message when it starts, one a day while it lasts, one when it is over; what was sent is kept in Valkey
(`worker:alerts`, 7 days), so a restart does not repeat it.

| Alert | Sent |
| --- | --- |
| a phase failed ([rule](SYNC.md#who-drives-the-cycle)) | at the 3rd cycle in a row (a skipped or idle phase does not count) |
| the cycle ended early: `transient`, `n8n-idle`, or the worker died inside it or before its first (told by the next process) | at the 3rd in a row |
| the cycle ended early: `fatal` (the worker exits) | at once |
| the worker drives itself in n8n mode (n8n down or unpublished) | at once, about 30 minutes after n8n's last cycle |
| mass deletes held back: `guarded` or `capped` ([stale sources](SYNC.md#stale-sources)) | at once |
| the AI match loop (the model or TMDB did not answer, or every film of the turn failed) or the weekly audit failed | at the 3rd turn in a row; turns that tried nothing (idle, a quota pause, a parked provider) do not count |
| under 4 GiB free on the host disk | at once |
| the last backup failed, none for 26 h, or backups went off after having worked (`src/opsSignals.js`) | at once; `BACKUP_ENABLED=false` is silent |

Not covered: a worker that cannot start, a dead host, the site or the api being down. For those
`.github/workflows/watch.yml` looks from outside the VPS every half hour: the home page past the edge cache with its
movies, one JS file it links, and `postgres`, `valkey`, `worker` in `https://img.bluesia.net/api/health`. Three failed
tries in about 5 minutes (longer than a deploy takes to restart things) make the run red and GitHub mails it, again
every half hour while it lasts. Its limits:

- GitHub starts scheduled runs late or drops some when it is busy, and turns the schedule off after 60 days without
  activity in the repository (it mails that too; Actions > watch > Enable workflow).
- The mail goes to whoever last changed the `cron` line.
- `Cloudflare chặn máy kiểm` means that Cloudflare refused GitHub's address, not that the site is down. If it stays, turn
  the workflow off and use an outside monitor instead.

Setup: create a bot with @BotFather, send it any message, read `chat.id` from
`https://api.telegram.org/bot<token>/getUpdates`, put both keys in the stack `.env`, `deploy/apply-env.sh`. Test:
`docker exec blueflare-worker node --input-type=module -e "const { telegramSender } = await
import('./src/alerts.js'); const { config } = await import('./src/config.js'); await
telegramSender(config)('test')"`.

## Suggested alerts

Thresholds for a monitor that does not exist yet:

- health not `ok` for 2 consecutive checks; worker `degraded` > 5 min, or reason `missing`, `failed`,
  `stale`, `invalid` once.
- provider `consecutive_failures` >= 3.
- API 5xx > 1% over 5 min; `POSTGRES` builds > 5% of catalog reads after warmup.
- image responses 5xx or repeated source fetch failures.
- repeated `[auth] rate-limit store unavailable`, or sustained 503 `busy` on `/api/auth/*`.
- host CPU steal > 10% for 5 min, disk await > 100 ms for 5 min, any kernel `soft lockup` or Docker
  `restartmanger wait error`: these need the VPS provider, not an application restart.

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
  dependency-transient: the worker retries with capped backoff (n8n mode: at the next tick) and writes
  `degraded`. Anything else is
  fail-fast: it writes `failed`, exits non-zero, and Compose shows the bad release. Do not add a blanket
  catch or an infinite crash loop.
- A cycle that never settles is treated the same way: each cycle's deadline equals the heartbeat TTL and
  each heartbeat write is bounded at 10 s; on expiry the worker writes `failed`, closes its pools (5 s
  cap) and exits so `restart: unless-stopped` replaces it. Docker does not restart an `unhealthy`
  container, and a promise lost in a host freeze once left the worker alive and idle for good.
- If CPU steal, block-device await, soft lockups, `containerd-shim`/`runc` stalls or Docker
  restart-manager conflicts coincide, open a VPS-provider ticket with the timestamps, `sar` and
  kernel/Docker excerpts. Do not restart `containerd` automatically (it disrupts every workload and
  erases evidence). Move hosts only after a provider root cause or a recurrence under normal load, then
  validate restore and health.
