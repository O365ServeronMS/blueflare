# Cloudflare cache policy

Owns: what Cloudflare caches and why, the rule files in `infra/cloudflare/`, auth hardening at
the edge, and the Caddy `@authdirect` rule.
Not here: the API's own Valkey cache ([backend/ARCHITECTURE.md](../backend/ARCHITECTURE.md#cache)),
the Caddy site blocks ([backend/OPERATIONS.md](../backend/OPERATIONS.md#caddy)).

Cloudflare is a normal proxy/CDN in front of Caddy. No Worker, KV, Pages Function or edge
rendering is deployed. No Cloudflare token is stored on the VPS.

## Contents

- [Cache boundaries](#cache-boundaries)
- [API routes at the edge](#api-routes-at-the-edge)
- [Cache rules in the repository](#cache-rules-in-the-repository)
- [Auth hardening](#auth-hardening)
- [Caddy `@authdirect` rule](#caddy-authdirect-rule)

## Cache boundaries

- `/_next/static/*`: immutable, fingerprinted assets; use the scoped cache rule
  in `infra/cloudflare/cloudflare-frontend-static-rule.json` (one year).
- Public HTML (`/`, `/list/*`, `/movie/*`, `/person/*`): the origin decides. `next.config.ts` sends
  `public, max-age=0, s-maxage=60, stale-while-revalidate=300, stale-if-error=3600, no-transform`
  (60 s fresh at the edge, then served stale while revalidating for up to 5 min, and for up to 1 h if the
  origin errors; the browser always revalidates) for full documents only;
  requests carrying `RSC`/`Next-Router-Prefetch` headers or a `_rsc` query keep `no-store`, as do search,
  login/signup, favorites/history and `/admin`. Cloudflare must honour the origin's Cache-Control for
  these paths (a Cache Rule "eligible for cache, use origin TTL"); with plain Standard cache level HTML is
  never stored and `CF-Cache-Status` stays `DYNAMIC`. After a sync the edge copy can lag by up to
  about a minute: Next tags are expired at the origin immediately, but the sync revalidate does not purge
  the edge.
  - Why the TTL is short: the root `loading.tsx` streams the shell first, so `notFound()` and `error.tsx`
    are sent with HTTP 200 and the same `public` Cache-Control. A transient API error would otherwise
    sit at the edge for the whole TTL. `src/app/error.tsx` therefore refreshes itself once per path
    every 30 s, and `movie`/`person` call `notFound()` only on an API 404 (other errors reach `error.tsx`).
  - `no-transform` also stops Next, Caddy's `encode` and Cloudflare from compressing these documents, so
    the frontend balancer (`frontend/src/server/cluster.mjs`) sends them br/gzip itself; Cloudflare passes an
    origin-encoded body through unchanged.
  - A frontend deploy/rollback changes the `/_next/static` hashes, so the cached HTML must be purged.
    No Cloudflare token is kept on the VPS on purpose: `scripts/deploy.sh` and `scripts/rollback.sh`
    print an `ACTION (by hand)` line when `frontend` is involved, and the operator purges hostname
    `phim.bluesia.net` in the dashboard (Caching > Configuration > Purge Cache > Custom Purge). Skipped,
    the edge converges within the 60 s TTL. Rule changes are applied with a temporary write token.
- `/i/m/*` and `/i/d/*`: owned by `img.bluesia.net`, path-only and keyed by
  `image_assets.id` (`/i/{m,d}/<image_assets.id>.webp`); retain its origin TTL and
  shared two-variant cache contract (rule: `infra/cloudflare/cloudflare-image-cache-rule.json`).
- API JSON: cache according to Blueflare response headers and Valkey state; do
  not cache health or internal revalidation requests.
- Account routes (`/api/auth/*`, `/api/me/*`) are excluded: 404 on the img host, `no-store` on the phim host. Details per route are in [API routes at the edge](#api-routes-at-the-edge).
- Search and user-local pages should remain bypass/no-store where applicable.

Verify with repeated requests and inspect `CF-Cache-Status`, `Age`, and the
origin `x-blueflare-cache` signal. Report HIT rates separately for static assets,
images, public HTML, and API JSON; never average private/search/video traffic
into a 95–99% claim.

## API routes at the edge

All on `img.bluesia.net`. `<stale>` is `responseCacheStaleSeconds` of the API.

| Route | Edge behaviour | Origin header |
| --- | --- | --- |
| `/api/auth/*`, `/api/me/*` | never cached; Caddy answers 404 on the img host, so they are reachable only through the Next proxy on `phim.bluesia.net` (`no-store` there) | `no-store` |
| `GET /api/cards?slugs=` | public, cacheable; Valkey TTL 60 s, key = sorted slug list only | 200: `public, max-age=60, stale-while-revalidate=<stale>, stale-if-error=<stale>` + `x-blueflare-cache` |
| `GET /api/movies/:slug/reviews` | public, cacheable; Valkey TTL 60 s | 200: same as above; unknown slug 404: `public, max-age=30, stale-while-revalidate=60` |
| `GET /api/person/:slug` | public, cacheable; Valkey TTL 1 h | 200: same as above; unknown slug 404: `public, max-age=30, stale-while-revalidate=60` |
| `GET /api/movie/:slug`, `/api/recommendations/:slug`, `/api/home-data`, `/api/list`, `/api/search` | public from the origin's point of view; whether Cloudflare stores them depends on the cache rule (next section) | 200: same as above; `/api/movie/:slug` 404: `public, max-age=30, stale-while-revalidate=60` |
| `/api/health`, `/api/metrics`, `/healthz` | do not cache | `no-store` |

## Cache rules in the repository

| File | Matches | TTL |
| --- | --- | --- |
| `infra/cloudflare/cloudflare-frontend-static-rule.json` | `phim.bluesia.net` `/_next/static/*` | edge and browser one year |
| `infra/cloudflare/cloudflare-image-cache-rule.json` | `img.bluesia.net` `/i/*` (GET/HEAD) | edge and browser one year (the rule's `ref` is still `blueflare_signed_images`, a leftover name) |
| `infra/cloudflare/cloudflare-cache-rule.json` | `img.bluesia.net` catalog API allowlist: `/api/home-data`, `/api/list`, `/api/movie/*`, `/api/recommendations/*` | edge 5 min, browser 60 s (overrides origin) |
| `infra/cloudflare/cloudflare-html-cache-rule.json` | `phim.bluesia.net` `/`, `/list/*`, `/movie/*`, `/person/*` (GET/HEAD), excluding `_rsc` and requests with `RSC`/`Next-Router-Prefetch`/`Next-Router-Segment-Prefetch` headers (Cloudflare ignores `Vary`) | respects origin (`s-maxage=60`, SWR 300, stale-if-error 3600, browser revalidates) |
| `infra/cloudflare/cloudflare-auth-ratelimit-rule.json` | `/api/auth/*` rate limit (see below) | n/a |

`cloudflare-cache-rule.json` does not list `/api/movies/:slug/reviews`,
`/api/person/:slug`, `/api/cards`, `/api/search` or `/api/health`, so those are cached only by
Valkey and the browser, not at the edge. Neither image nor API rule applies to video/embed URLs.

The four cache rules are applied with `scripts/cf-apply-cache-rules.sh [--dry-run]` and a temporary
write token the user supplies in `CF_API_TOKEN` and revokes afterwards (never stored); the
rate-limit rule is applied by hand. A changed JSON file takes effect only after it is applied.

Verify edge caching with two identical requests; the second should say `CF-Cache-Status: HIT`.
`DYNAMIC` means the rule is not active (or the token lacked `Zone > Cache Rules > Edit`):

    curl -sSI https://img.bluesia.net/api/home-data | grep -iE 'cf-cache-status|age|cache-control'

## Auth hardening

Steve applies these by hand; agents never touch Cloudflare or the live Caddyfile.

Rate limit and bot protection (dashboard):

1. Security > WAF > Rate limiting rules > Create rule, name `blueflare_auth_ratelimit`.
2. Expression: copy `expression` from `infra/cloudflare/cloudflare-auth-ratelimit-rule.json`.
3. Counting: IP, 10 requests per 60 s, action Block, duration 600 s.
4. If the free plan rejects it, use ip.src only and the shortest period/timeout it allows (one rule max).
5. Security > Bots > turn on Bot Fight Mode.

Recommended (needs sudo, not done by us): firewall port 443 to Cloudflare ranges only, so nothing reaches the origin directly.

## Caddy `@authdirect` rule

In the `phim.bluesia.net` block, `@authdirect` answers 403 for `/api/auth/*` unless the peer is a
Cloudflare address, so the account rate limit above cannot be bypassed by hitting the origin. The
rule text is in `infra/scripts/bootstrap-vps.sh` (after `@internal_revalidate`, before
`reverse_proxy`). Its ranges must match `CLOUDFLARE_RANGES` in `frontend/lib/account-proxy.ts`;
refresh both from cloudflare.com/ips. `inject_caddy_block` skips an existing block, so a deployed
Caddyfile is edited by hand, then validated and reloaded (needs sudo; [OPERATIONS.md](../backend/OPERATIONS.md#caddy)).
