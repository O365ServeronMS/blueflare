# Frontend rules

Loaded when working under `frontend/`. The root [CLAUDE.md](../CLAUDE.md) still applies and wins.
UI direction: [DESIGN.md](DESIGN.md).

## Source map

Not obvious from the file names:

- `src/server/cluster.mjs`: balancer + `FRONTEND_WORKERS` Next workers; replays revalidation to all of
  them (503 while one restarts); answers 404 to any `Next-Action` request (no Server Actions exist; adding
  one means removing that guard); br/gzip-compresses text responses that arrive uncompressed
  (`no-transform` makes Next, Caddy and Cloudflare skip it); serves the q11 `.br` files the Docker build
  writes (`scripts/precompress-static.mjs`).
  It kills a worker that misses three `/healthz` rounds (15 s apart) while another answers, exits (Docker
  restarts it) after eight in which no worker answers them or a visitor though it ran on time itself, and
  answers 504 when a worker sends no headers for 60 s. A bodyless GET/HEAD whose worker dies before answering is sent
  once more to another worker. Its port opens only once a worker is ready; SIGTERM closes it, lets running
  requests finish (5 s at most), then stops the workers.
- `src/app/error.tsx` retries itself once per path per 30 s.
- `lib/catalog-server.ts` is the cached server client (`"use cache"`, tags, `CatalogHttpError`; one 15 s
  deadline per read, connection errors retried for 12 s so an api deploy does not show the error page);
  `lib/catalog.ts` the browser one (calls `img.bluesia.net`).
- `lib/features.ts`: server-only runtime flags; never import it from a `"use client"` file.
- `lib/playback.ts`: device/source ordering; keep it centralized.
- `lib/account-proxy.ts`: same-origin proxy to the API: `bf_session`, Origin check, real client IP,
  hardcoded `CLOUDFLARE_RANGES`. A failed API call goes through `logFailure`, with the `route` shape only:
  never a path, slug, id, email or error message. `PUT`/`DELETE` under `/api/me` retry a
  connection error for 8 s: keep them idempotent.

Tests live next to the code and must match an include glob in `vitest.config.ts`.

## Routing and data

- Catalog data comes only from the API: server components via `lib/catalog-server.ts`
  (`INTERNAL_CATALOG_URL`), browser code via `lib/catalog.ts`. No provider calls.
- Public list/search/detail routes keep every query parameter; category context travels only as
  `returnTo=<encoded path+search>` (`lib/navigation.ts`), no hash fragments. Exception: `/list/[type]`
  reads only `sort` and `page` and drops the rest; page links and returnTo keep both. Its header is the
  title plus the chips "Mới cập nhật"/"Điểm cao" (`?sort=rating`, phim-le/phim-bo/tv-shows only).
- `movie`/`person` call `notFound()` only on an API 404 (`getMovieServer`/`getPersonServer` return
  `null`); any other failure throws `CatalogHttpError` to `error.tsx`, so a transient error never
  becomes a 404 that Cloudflare caches.

## Pagination

`components/Pagination.tsx` owns the Netflix-style compact window; never replace it with endless
scrolling, a fixed 10-page window or bare prev/next.

- Show first, last, current and 2 pages either side; a non-clickable `...` between non-contiguous
  ranges, except a gap of exactly 2, which shows the missing page. No duplicate or out-of-range pages;
  the current page is visibly active.
- Links change only `page` and keep every other query parameter and the list type (for `/list/[type]`:
  `sort`).
- Examples (`Pagination.test.tsx`; `e2e/journeys.spec.ts` scales them to 12 pages): 15 of 777 →
  `1 ... 13 14 15 16 17 ... 777`; 3 → `1 2 3 4 5 ... 777`; 776 → `1 ... 774 775 776 777`;
  5 → `1 2 3 4 5 6 7 ... 777`.

## Cache and accounts

- Search and user pages stay out of the public render cache.
- Keep `FRONTEND_WORKERS`, `cpus` and the per-worker `--max-old-space-size` (`NODE_OPTIONS` in
  `infra/compose.yml`) inside the container `mem_limit`.
- Refresh `CLOUDFLARE_RANGES` together with the Caddy `@authdirect` rule from cloudflare.com/ips; stale
  ranges only make the proxy fall back to the peer address.
- Only a 401 (or a 200 without a user) from `/api/me` means logged out (`loginState`, `lib/account-me.ts`); any
  other failure keeps the known state, and what is saved meanwhile is imported later (`blueflare:unsynced`).
- A favorites/history action names one movie or the clear (`toggleFavorite`, `removeFromList`, `clearHistory`);
  never derive a write from the rendered list, which lacks hidden titles. "Is it saved" is `isInList`, not the cards.
- The signup page reads the public `TURNSTILE_SITE_KEY` at runtime.

## Playback and loading

- Desktop/Android prefer iframe/embed; iOS prefers native HLS. The MSE fallback dynamically imports
  only `hls.js/dist/hls.light.js`.
- A title without a playable link shows "Chưa có nguồn phim" instead of Play and mounts no player.
- Never mount an embed iframe or autoplay media before an explicit Play action.
- Eager/high-priority images: the first home hero, the movie backdrop and the first two `/list`
  posters (the LCP); all others are lazy and keep their aspect ratio. Hero and backdrop take `/i/m/`
  below `md` via `srcset` (`lib/hero-image.ts`), never `<picture>` (React would drop the preload).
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
