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

Video bytes are never proxied: the API returns provider embed/HLS metadata and the browser
connects to the provider. PostgreSQL and Valkey stay private to the Compose network.

## Ownership

| Surface | Owner |
| --- | --- |
| Pages, routing, server render cache | Next.js frontend |
| Home/list/detail/search ViewModels | API (`viewmodels.js`) |
| Provider sync, provider health, enrichment | worker |
| TMDB identity (provider ids, AI match, promotion, audit) | worker (own loops) |
| Canonical identity and provenance | PostgreSQL |
| Final JSON response cache, auth rate-limit counters | Valkey |
| m/d image variants, `/data/images` (only writer) | API |
| Public TLS and reverse proxy | Caddy, then Cloudflare |
| Video transport | provider, never Blueflare |

## Cache

- The API answers a fresh Valkey entry without PostgreSQL work (`cache.js`, `getOrBuild`). A
  stale entry is served during `RESPONSE_CACHE_STALE_SECONDS` when a refresh fails.
- A successful sync precomputes home data and invalidates exactly the changed keys and Next render
  tags ([SYNC.md](SYNC.md#invalidation)).
- Valkey is disposable. While it is unreachable the API builds from PostgreSQL without waiting (the
  first connection after boot waits at most 1 s; commands reject instead of queueing) and
  `/api/health` answers 503. After any lost connection the client starts a new `catalog:version`,
  since invalidations refused during the outage may have left stale entries.
- Next server helpers (`lib/catalog-server.ts`) use tagged render-cache entries; the protected
  internal revalidation route expires only the affected tags.
- Search is request-specific and never enters the public render cache.
- TTLs per route: [API.md](API.md); edge behaviour: [CLOUDFLARE.md](../infra/CLOUDFLARE.md).

## Accounts

User accounts, sessions, favorites and history with the last watched episode live in PostgreSQL
(migrations 020, 021). `auth.js` does password hashing and sessions; `meApi.js` serves
`/api/auth/*` and `/api/me/*` ([API.md](API.md#accounts)). The browser reaches them only through
the Next proxy on `phim.bluesia.net` (`lib/account-proxy.ts`: `bf_session` cookie HttpOnly
SameSite=Lax, Origin check, real client IP from the Cloudflare ranges).

- `HashGate` caps concurrent scrypt at `AUTH_HASH_CONCURRENCY` (2), queue `AUTH_HASH_QUEUE` (16),
  3 s queue wait; beyond that 503 `{error:"busy"}` + `Retry-After: 2`. scrypt shares the libuv
  threadpool with image I/O and sharp, so `api` runs with `UV_THREADPOOL_SIZE=8`.
- Rate limits (`authLimits.js`, 429 `rate_limited` + `Retry-After`):

  | Bucket | Limit |
  | --- | --- |
  | register per IP | 5/h |
  | register global (`AUTH_REGISTER_GLOBAL_PER_HOUR`) | 300/h |
  | login per IP | 30/15 min |
  | login per IP+email | 10/15 min |
  | login per email | 20/h, failures only |

- Counters live in Valkey (`auth:rl:<bucket>:<sha256>`). On an error or a reply slower than
  100 ms they fall back to in-memory counters (fail-open, logged) and skip Valkey for 5 s.
- Consecutive login failures lock the IP+email pair with 429 instead of sleeping. Known
  limitation: someone who knows an email can lock it out of login for up to an hour.

## Data stores

PostgreSQL is the only irreplaceable state. A restore of the `backup` dump must bring back
everything marked irreplaceable here.

| Store | Status | Why |
| --- | --- | --- |
| catalog: `movies`, `movie_provider_sources`, `image_assets`, `movie_slug_aliases`, checkpoints | irreplaceable | a re-crawl takes weeks and loses titles providers dropped |
| `users`, `sessions`, `user_favorites`, `user_history` (020, 021; history carries the last watched episode) | irreplaceable | user data |
| `tmdb_identity_changes` (030) | irreplaceable | identity audit log, needed for undo |
| `movie_merges` | irreplaceable | needed to undo a duplicate merge |
| `catalog_audit_runs`, `catalog_audit_actions` (034) | irreplaceable | needed to undo an applied audit action |
| `movies.tmdb_identity_pinned` (039, 040) | irreplaceable | settled identities |
| `movie_reviews` (025), `movie_credits`, `people`, `tmdb_credits_sync`, `tmdb_recommendations`, `hero_trending_entries`, `hero_trending_refresh_state` | re-fetchable | the worker refetches from TMDB |
| `provider_identity_reviews` (039) | disposable | wiping makes the provider pass re-decide every row once |
| `ai_quota_ledger` (031/032/033) | disposable | wiping resets the day's counts until a provider answers 429 |
| `catalog_audit_group_memory` (041) | disposable | wiping makes the audit ask the model again |
| `provider_health`, `image_host_health`, `mdblist_budget` | disposable | operational counters; wiping resets provider failure counts, dead-host verdicts and the day's MDBList key budget |
| `omdb_budget` | disposable | left over from the removed OMDb ratings, no code reads it |
| `tmdb_match_ai_runs` (028) | disposable at a cost | wiping reopens every title to the AI match (model spend) |
| image cache `/data/images` | disposable | rebuilds from `image_assets`, prewarm refills it |
| Valkey | disposable | rebuilt from PostgreSQL |
| frontend | stateless | |
| 9router `9router-data` volume | outside this dump | own backup ([OPERATIONS.md](OPERATIONS.md#9router-stack)) |
