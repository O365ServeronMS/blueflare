# Frontend rules

Loaded when working under `frontend/`. The root [CLAUDE.md](../CLAUDE.md) still applies and wins.
UI direction: [DESIGN.md](DESIGN.md); pagination: [PAGINATION.md](PAGINATION.md).

## Source map

Paths are relative to `frontend/`.

| Path | Role |
| --- | --- |
| `src/app/` | routes: `/`, `/list/[type]`, `/search`, `/movie/[slug]`, `/person/[slug]`, `/login`, `/signup`, `/favorites`, `/history`, `/admin`, `/healthz`; `api/auth/*`, `api/me/*` (account proxy), `api/internal/revalidate` |
| `src/app/loading.tsx`, `error.tsx`, `not-found.tsx` | streamed shell; error page with one self-retry per path per 30 s; 404 page |
| `src/server/cluster.mjs` | balancer + `FRONTEND_WORKERS` Next workers; replays revalidation to all of them; answers 404 to any `Next-Action` request (the app has no Server Actions; adding one means removing that guard); br/gzip-compresses text responses that arrive uncompressed (`no-transform` makes Next, Caddy and Cloudflare skip it) |
| `src/styles/globals.css` | Tailwind and shared tokens; accent red `#e4312a` |
| `components/` | shared UI: nav, cards, rails, `Pagination`, `CastStrip`, `MoviePlayer`/`HlsVideo`/`IframePlayerFacade`, `ReviewsSection` (server) + `ReviewList` (client "Xem thêm"), `AuthForm`, `LastWatchedBadge`, `useAccount`, `AdminDashboard`, `TurnstileWidget` |
| `lib/catalog-server.ts` | cached server API helpers (`"use cache"`, tags), `CatalogHttpError` |
| `lib/catalog.ts` | browser-safe catalog client (calls `img.bluesia.net`) |
| `lib/navigation.ts` | `returnTo`/page URL contracts |
| `lib/playback.ts` | device/source ordering; keep it centralized |
| `lib/account-proxy.ts` | same-origin proxy to the API: `bf_session`, Origin check, real client IP, hardcoded `CLOUDFLARE_RANGES` |
| `lib/movie-store.ts`, `lib/movie-sync.ts` | localStorage favorites/history and account sync incl. last watched episode |
| `lib/features.ts` | server-only runtime feature flags; never import from a `"use client"` file |
| `lib/reviews.ts`, `lib/episodes.ts`, `lib/image-fallback.ts` | reviews client, episode grouping, image fallback |
| `lib/spotlight.ts`, `lib/rail-motion.ts`, `lib/media-session.ts`, `lib/types.ts`, `lib/utils.ts` | home spotlight ranking, rail scrolling, iOS lock-screen metadata, shared types, helpers |

Tests live next to the code and must match an include glob in `vitest.config.ts`.

## Routing and data

- Catalog data comes only from the API: server components via `lib/catalog-server.ts`
  (`INTERNAL_CATALOG_URL`), browser code via `lib/catalog.ts`. No provider calls.
- Public list/search/detail routes keep every query parameter. Category context travels only as
  `returnTo=<encoded path+search>` (`lib/navigation.ts`); no hash fragments. Exception: `/list/[type]`
  reads only `sort` and `page` (no country/category filter) and drops the rest; page links and
  returnTo keep both. Its header is the title plus the chips "Mới cập nhật"/"Điểm cao"
  (`?sort=rating`, phim-le/phim-bo/tv-shows only).
- Pagination follows [PAGINATION.md](PAGINATION.md); page links keep type and filters.
- `movie`/`person` call `notFound()` only on an API 404 (`getMovieServer`/`getPersonServer` return
  `null`); any other failure throws `CatalogHttpError` to `error.tsx`. Public HTML is 200 even when a
  stream errors and Cloudflare caches it, so a transient error must never become a cached 404.

## Cache

- Render-cache tags never vary by `returnTo`, cookies, authorization, user agent or analytics
  parameters. Search and user pages stay out of the public render cache.
- `"use cache"` is per process: revalidation goes to the balancer, which replays it to every worker
  and answers 503 while one restarts. Never target one worker port.
- Keep `FRONTEND_WORKERS`, `cpus` and the per-worker `--max-old-space-size` (`NODE_OPTIONS` in
  `infra/compose.yml`) inside the container `mem_limit`.

## Accounts

- The browser talks to `/api/auth/*` and `/api/me/*` on its own origin only; `lib/account-proxy.ts`
  forwards them. `CLOUDFLARE_RANGES` there must match the Caddy `@authdirect` rule in
  `infra/scripts/bootstrap-vps.sh`; refresh both from cloudflare.com/ips. Stale ranges only make the
  proxy fall back to the peer address.
- Guests keep favorites/history in `localStorage`; signed-in users sync them to the account.
- The signup page reads the public `TURNSTILE_SITE_KEY` at runtime.

## Playback and loading

- Desktop/Android prefer iframe/embed; iOS prefers native HLS. The MSE fallback dynamically imports
  only `hls.js/dist/hls.light.js`.
- Never mount an embed iframe or autoplay media before an explicit Play action.
- The first visible home hero is the only eager/high-priority image; other posters and backdrops are
  lazy and keep their aspect ratio.
- Use only the `/i/m/` and `/i/d/` URLs the API emits; never build, sign or re-key an image URL.
- Keep client boundaries small; prefer Server Components and parallel data fetching.

## Checklist: new route or page

1. Server Component first; fetch through `lib/catalog-server.ts` with a tag the worker invalidates.
2. Keep query parameters and `returnTo`; reuse `Pagination` for lists.
3. 404 only on an API 404; let other errors reach `error.tsx`.
4. A new runtime env key goes under `frontend.environment` in `infra/compose.yml` and into
   `backend/.env.example`.
5. If Cloudflare should cache it, add the path to `infra/cloudflare/cloudflare-html-cache-rule.json`
   ([CLOUDFLARE.md](../infra/CLOUDFLARE.md)).
6. `npm test` and `npm run build`; for a UI or layout change also `scripts/e2e.sh`
   (`--update-snapshots` after an intentional change, then commit the PNGs; [TESTING.md](../TESTING.md)).
