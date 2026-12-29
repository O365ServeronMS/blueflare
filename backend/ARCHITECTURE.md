# Blueflare backend architecture

Owns: the request path, who owns what, the cache layers, account internals and limits, and the
data-store table (the only list of what is irreplaceable).
Not here: endpoint contracts ([API.md](API.md)), the worker cycle ([SYNC.md](SYNC.md)), identity
([IDENTITY.md](IDENTITY.md)), operations ([OPERATIONS.md](OPERATIONS.md)).

## Request path

```text
Browser
  -> Cloudflare proxy/CDN (DNS, TLS, cache; no Worker)
  -> Caddy on the VPS (public TLS boundary)
  -> Next.js frontend 127.0.0.1:3100   (phim.bluesia.net)
  -> Blueflare API   127.0.0.1:3200    (img.bluesia.net; Server Components use INTERNAL_CATALOG_URL)
  -> Valkey final-response cache
  -> PostgreSQL canonical catalog  <-  worker (provider sync, enrichment, identity)
```

The API returns provider embed/HLS metadata and the browser connects to the provider. PostgreSQL and
Valkey stay private to the Compose network.

| Surface | Owner |
| --- | --- |
| Pages, routing, server render cache | Next.js frontend |
| Home/list/detail/search ViewModels | API (`viewmodels.js`) |
| Provider sync and health, enrichment, TMDB identity (own loops) | worker |
| Canonical identity and provenance | PostgreSQL |
| Final JSON response cache, auth rate-limit counters, list-order snapshot | Valkey |
| m/d image variants, `/data/images` (only writer) | API |
| Public TLS and reverse proxy | Caddy, then Cloudflare |
| Video transport | provider, never Blueflare |

## Cache

- The API answers a fresh Valkey entry without PostgreSQL work (`cache.js`, `getOrBuild`). An expired
  entry is served at once while it is rebuilt: for `RESPONSE_CACHE_STALE_SECONDS` when an invalidation can
  drop its key by name (home, the first list pages, movie, recommendations), for 5 minutes at most otherwise
  (search, cards, person, deeper list pages; `staleSecondsFor`). A sync precomputes home data
  and invalidates exactly the changed keys and Next render tags ([SYNC.md](SYNC.md#invalidation)).
- Valkey is disposable. While it is unreachable the API builds from PostgreSQL without waiting (the
  first connection after boot waits at most 1 s; commands reject instead of queueing) and
  `/api/health` answers 503. After any lost connection, and when `catalog:run_id` shows that Valkey
  restarted, the client starts a new `catalog:version`: invalidations refused during the outage, or
  newer than the snapshot Valkey came back on, may have left stale entries. `deploy.sh` and `rollback.sh` start one
  too as soon as they have replaced the api: only until then, some seconds, it serves what another version cached.
- Next server helpers (`lib/catalog-server.ts`) use tagged render-cache entries; the internal
  revalidation route expires only the affected tags. Search never enters the public render cache.
- **List order snapshot** (`listSnapshot.js`): the worker keeps the ordered ids of every list
  (`catalog:snapshot:list:<type>`), every `sort=rating` list (`catalog:snapshot:rating:<type>`) and the
  search columns (`catalog:snapshot:search:{ids,titles,origs}`, newline-joined), with
  `catalog:snapshot:meta` = `{gen, builtAt, counts, searchHash}`. A build reads everything in one
  `REPEATABLE READ` transaction; one Lua script swaps it in only when its `gen` (snapshot time in µs) is
  newer than the stored one, after checking every temp key. These keys sit outside `response:v*`, so a
  version bump keeps them. When builds happen: [SYNC.md](SYNC.md#invalidation).
- A cache miss on `/api/list` (no keyword), `sort=rating` and every home rail reads one page of ids
  (`GET meta` + `LLEN` + `LRANGE` in one `MULTI`), then the rows by id (`catalog_state='ready'`; a row
  hidden since the build drops off its page until the next one). It falls back to SQL when the meta is
  missing or unparseable, `builtAt` is older than `SYNC_INTERVAL_MS` + the heartbeat TTL (50 min; one
  warning per `gen`), the list key is gone, or Valkey errors. The `newMovies`/`phimLe` rails add
  `overview` and `has_playable_source`, an `EXISTS … OFFSET 0` (without the fence the planner hashes
  every source).
- **Search in RAM** (`api` only): a 5 s poller reloads the three search columns when `searchHash`
  changes; `/api/search` filters them with `includes` in list order, which matches SQL `LIKE '%q%'`
  exactly because `normalizeTitle` leaves only letters, digits and spaces. A missing or inconsistent
  snapshot drops the index (SQL); a Valkey error keeps it until it is too old.
- PostgreSQL sessions from `src/db.js` run with `jit=off` (pool `options`; JIT made catalog queries
  slower); `api` and `worker` log `postgres jit=<v>` at boot. `configurePool(role)` (`POOL_PROFILES`)
  runs before `migrate()`: the `api` pool keeps `min: 4` clients, opened by `warmPool` after `listen`;
  the `worker` keeps `min: 0`; both set `application_name` ([OBSERVABILITY.md](OBSERVABILITY.md#postgres-diagnostics)).
- Reads that only feed cards (list, rating, search, home rails, person, recommendations, `/api/cards`)
  select `CARD_COLUMNS`, not `*`; the fixed-text ones (rows by id, cards by slug, person, the
  recommendation source lookup and ranked rail) are named prepared statements (`queryPrepared`), planned
  once per pooled connection. The genre fill stays unprepared: common and rare genres need different
  plans. A field `card()` reads must be in `CARD_COLUMNS` (`test/card-columns.test.js`).
- TTLs per route: [API.md](API.md); edge behaviour: [CLOUDFLARE.md](../infra/CLOUDFLARE.md).

## Accounts

Users, sessions, favorites and history (with the last watched episode) live in PostgreSQL (migrations
020, 021). `auth.js` hashes passwords and manages sessions; `meApi.js` serves `/api/auth/*` and
`/api/me/*` ([API.md](API.md#accounts)).

- `HashGate` caps concurrent scrypt at `AUTH_HASH_CONCURRENCY` (2), queue `AUTH_HASH_QUEUE` (16), 3 s
  queue wait; beyond that 503 `{error:"busy"}` + `Retry-After: 2`. scrypt shares the libuv threadpool
  with image I/O and sharp, so `api` runs with `UV_THREADPOOL_SIZE=8`.
- Rate limits (`authLimits.js`, 429 `rate_limited` + `Retry-After`):

  | Bucket | Limit |
  | --- | --- |
  | register per IP | 5/h |
  | register global (`AUTH_REGISTER_GLOBAL_PER_HOUR`) | 300/h |
  | login per IP | 30/15 min |
  | login per IP+email | 10/15 min |
  | login per email | 20/h, failures only |

- Counters live in Valkey (`auth:rl:<bucket>:<sha256>`); on an error or a reply slower than 100 ms they
  fall back to in-memory counters (fail-open, logged) and skip Valkey for 5 s.
- Consecutive login failures lock the IP+email pair with 429 instead of sleeping. Known limitation:
  someone who knows an email can lock it out of login for up to an hour.

## Data stores

PostgreSQL is the only irreplaceable state: a restore of the `backup` dump must bring back everything
marked irreplaceable here.

| Store | Status | Why |
| --- | --- | --- |
| catalog: `movies`, `movie_provider_sources`, `image_assets`, `movie_slug_aliases`, checkpoints | irreplaceable | a re-crawl takes weeks and loses titles providers dropped |
| `users`, `sessions`, `user_favorites`, `user_history` (020, 021) | irreplaceable | user data |
| `tmdb_identity_changes` (030), `movie_merges`, `catalog_audit_runs` + `catalog_audit_actions` (034), `movie_deletions` (046) | irreplaceable | needed to undo identity changes, merges, audit actions and hard deletes |
| `movies.tmdb_identity_pinned` (039, 040) | irreplaceable | settled identities |
| `movie_reviews` (025), `movie_credits`, `people`, `tmdb_credits_sync`, `tmdb_recommendations`, `hero_trending_entries`, `hero_trending_refresh_state` | re-fetchable | the worker refetches from TMDB |
| `tmdb_descriptions` (043), `movie_review_summaries` (044) | re-creatable at a cost | the worker refetches from TMDB and asks the model again (ChatGPT quota) |
| `provider_identity_reviews` (039) | disposable | the provider pass re-decides every row once |
| `ai_quota_ledger` (031/032/033) | disposable | resets the day's counts until a provider answers 429 |
| `catalog_audit_group_memory` (041) | disposable | the audit asks the model again |
| `ops_state` (046) | disposable | the last backup result, for the [alert](OBSERVABILITY.md#alerts); the next backup writes it again |
| `provider_health`, `image_host_health`, `mdblist_budget` | disposable | resets provider failure counts, dead-host verdicts and the day's MDBList key budget |
| `tmdb_match_ai_runs` (028) | disposable at a cost | reopens every title to the AI match (model spend) |
| image cache `/data/images` | disposable | rebuilds from `image_assets`, prewarm refills it |
| Valkey, incl. `catalog:snapshot:*` | disposable | rebuilt from PostgreSQL; the worker rebuilds the snapshot at start, on every invalidation and at the end of every cycle, reads fall back to SQL meanwhile |
| frontend | stateless | |
| n8n `n8n-data` volume (SQLite) | disposable | execution history and the owner account; workflows are in git ([OPERATIONS.md](OPERATIONS.md#n8n)) |
| 9router `9router-data` volume | outside this dump | own backup ([OPERATIONS.md](OPERATIONS.md#9router-stack)) |
