# Cloudflare cache policy

Owns: what Cloudflare caches and why, the rule files in `infra/cloudflare/`, auth hardening at
the edge, and the Caddy `@authdirect` rule.
Not here: the API's own Valkey cache ([backend/ARCHITECTURE.md](../backend/ARCHITECTURE.md#cache)),
the Caddy site blocks ([backend/OPERATIONS.md](../backend/OPERATIONS.md#caddy)).

Cloudflare is a plain proxy/CDN in front of Caddy (no Worker, KV, Pages Function or edge rendering).
No Cloudflare token is stored on the VPS.

## Cache boundaries

- `/_next/static/*`: fingerprinted assets, `public, max-age=31536000, immutable` from the origin. No cache rule: Cloudflare
  caches these file types by default and the zone honours the origin's TTL (checked 2026-12-29). Do not add a rule with a TTL
  of its own: it would also hold a 404 for a year, `no-store` or not. A visitor between two versions does ask for files that
  are not there any more, and most file names come back with a later build.
- Public HTML (`/`, `/list/*`, `/movie/*`, `/person/*`): the origin decides. `next.config.ts` sends
  `public, max-age=0, s-maxage=60, stale-while-revalidate=300, stale-if-error=3600, no-transform` (60 s
  fresh at the edge, stale while revalidating up to 5 min, up to 1 h if the origin errors; the browser
  always revalidates) for full documents only; requests with `RSC`/`Next-Router-Prefetch` headers or a
  `_rsc` query keep `no-store`, as do search, login/signup, favorites/history and `/admin`. Cloudflare
  must honour the origin's Cache-Control there (Cache Rule "eligible for cache, use origin TTL"); with
  plain Standard cache level HTML is never stored (`CF-Cache-Status: DYNAMIC`). After a sync the edge
  copy lags up to about a minute: the sync revalidates Next tags at the origin but does not purge the edge.
  - Why the TTL is short: the prerendered root-layout shell streams first (the pages set
    `instant = false` and have no `loading.tsx`, which does not change this), so `notFound()` and `error.tsx`
    go out as HTTP 200 with the same `public` Cache-Control, and a transient API error would sit at the
    edge for the whole TTL. Hence `src/app/error.tsx` refreshes itself once per path every 30 s, and
    `movie`/`person` call `notFound()` only on an API 404.
  - `no-transform` also stops Next, Caddy's `encode` and Cloudflare from compressing these documents, so
    the frontend balancer (`frontend/src/server/cluster.mjs`) sends them br/gzip itself; Cloudflare passes
    the br body through and decodes it for clients that do not accept br (checked 2026-12-16).
  - A frontend deploy/rollback changes the `/_next/static` hashes, so the cached HTML must be purged:
    `scripts/deploy.sh`/`rollback.sh` print an `ACTION (by hand)` line and the operator purges hostname
    `phim.bluesia.net` in the dashboard (Caching > Configuration > Purge Cache > Custom Purge). Skipped,
    the edge converges within the 60 s TTL; that is what an automatic deploy relies on (its line is only in the log).
    That holds as long as the edge keeps no 404 of a static file. Every [production
    check](../backend/OPERATIONS.md#production-check) looks at that with names nobody has asked for before, so it does
    not see a 404 stored earlier: after a change to how long Cloudflare keeps the files or images, purge
    `phim.bluesia.net` and `img.bluesia.net` once.
- `/i/m/*` and `/i/d/*`: owned by `img.bluesia.net`, path-only and keyed by
  `image_assets.id` (`/i/{m,d}/<image_assets.id>.webp`); the origin's year for an image and the
  shared two-variant cache contract. No cache rule either, for the same reason. A 404 carries no
  `Cache-Control`: Cloudflare then keeps it 3 minutes.
- API JSON: cache according to Blueflare response headers and Valkey state; do
  not cache health or internal revalidation requests.
- Account routes (`/api/auth/*`, `/api/me/*`) are excluded: 404 on the img host, `no-store` on the phim
  host. Search and user-local pages stay bypass/no-store.

Verify with repeated requests (`CF-Cache-Status`, `Age`, origin `x-blueflare-cache`). Report HIT rates
separately for static assets, images, public HTML and API JSON; never blend private, search, health or
video traffic into a hit rate.

## API routes at the edge

All on `img.bluesia.net`. `<stale>` is `responseCacheStaleSeconds` of the API, `<swr>` the
key's own stale window (`staleSecondsFor` in `cache.js`: 300 for search, cards, person and list pages past
`INVALIDATE_PAGE_DEPTH`, else `<stale>`).

| Route | Edge behaviour | Origin header |
| --- | --- | --- |
| `/api/auth/*`, `/api/me/*` | never cached; Caddy answers 404 on the img host, so they are reachable only through the Next proxy on `phim.bluesia.net` (`no-store` there) | `no-store` |
| `GET /api/cards?slugs=` | public, cacheable; Valkey TTL 60 s, key = sorted slug list only | 200: `public, max-age=60, stale-while-revalidate=<swr>, stale-if-error=<stale>` + `x-blueflare-cache` |
| `GET /api/person/:slug` | public, cacheable; Valkey TTL 1 h | 200: same as above; unknown slug 404: `public, max-age=30, stale-while-revalidate=60` |
| `GET /api/movie/:slug`, `/api/recommendations/:slug`, `/api/home-data`, `/api/list`, `/api/search` | public from the origin's point of view; whether Cloudflare stores them depends on the cache rule (next section) | 200: same as above; `/api/movie/:slug` 404: `public, max-age=30, stale-while-revalidate=60` |
| `/api/health`, `/api/metrics`, `/healthz` | do not cache | `no-store` |

## Cache rules in the repository

| File | Matches | TTL |
| --- | --- | --- |
| `infra/cloudflare/cloudflare-cache-rule.json` | `img.bluesia.net` catalog API allowlist: `/api/home-data`, `/api/list`, `/api/movie/*`, `/api/recommendations/*` | edge 5 min, browser 60 s (overrides origin) |
| `infra/cloudflare/cloudflare-html-cache-rule.json` | `phim.bluesia.net` `/`, `/list/*`, `/movie/*`, `/person/*` (GET/HEAD), excluding `_rsc` and requests with `RSC`/`Next-Router-Prefetch`/`Next-Router-Segment-Prefetch` headers (Cloudflare ignores `Vary`) | respects origin (`s-maxage=60`, SWR 300, stale-if-error 3600, browser revalidates) |
| `infra/cloudflare/cloudflare-auth-ratelimit-rule.json` | `/api/auth/*` rate limit (see below) | n/a |

`cloudflare-cache-rule.json` does not list `/api/person/:slug`, `/api/cards`, `/api/search` or
`/api/health`, so those are cached only by
Valkey and the browser, not at the edge. The API rule does not apply to video/embed URLs.

The two cache rules are applied with `scripts/cf-apply-cache-rules.sh [--dry-run]` and a temporary
write token the user supplies in `CF_API_TOKEN` and revokes afterwards (never stored); the
rate-limit rule is applied by hand. A changed JSON file takes effect only after it is applied:
a deploy, automatic or not, only copies it to the stack.

Verify edge caching with two identical requests; the second should say `CF-Cache-Status: HIT`.
`DYNAMIC` means the rule is not active (or the token lacked `Zone > Cache Rules > Edit`):

    curl -sSI https://img.bluesia.net/api/home-data | grep -iE 'cf-cache-status|age|cache-control'

## Auth hardening

The owner applies these by hand; agents never touch Cloudflare or the live Caddyfile.

Rate limit and bot protection (dashboard):

1. Security > WAF > Rate limiting rules > Create rule, name `blueflare_auth_ratelimit`.
2. Expression: copy `expression` from `infra/cloudflare/cloudflare-auth-ratelimit-rule.json`.
3. Counting: IP, 10 requests per 60 s, action Block, duration 600 s.
4. If the free plan rejects it, use ip.src only and the shortest period/timeout it allows (one rule max).
5. Security > Bots > turn on Bot Fight Mode.

Recommended (needs sudo, not done by us): firewall port 443 to Cloudflare ranges only, so nothing reaches the origin directly.

## Caddy `@authdirect` rule

In the `phim.bluesia.net` block, `@authdirect` answers 403 for `/api/auth/*` unless the peer is a
Cloudflare address, so the account rate limit above cannot be bypassed by hitting the origin. Its text
is in `infra/scripts/bootstrap-vps.sh` (after `@internal_revalidate`, before `reverse_proxy`); its
ranges must match `CLOUDFLARE_RANGES` in `frontend/lib/account-proxy.ts` (refresh both from
cloudflare.com/ips). A deployed Caddyfile is edited by hand ([OPERATIONS.md](../backend/OPERATIONS.md#caddy)).
