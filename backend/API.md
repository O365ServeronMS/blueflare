# API contracts

Owns: every HTTP endpoint the `api` service answers and its response contract.
Not here: edge caching per route ([../infra/CLOUDFLARE.md](../infra/CLOUDFLARE.md#api-routes-at-the-edge)),
cache layers and account internals ([ARCHITECTURE.md](ARCHITECTURE.md)), the cache-key rules
(root `CLAUDE.md`).

`api` listens on `127.0.0.1:3200`; the public host is `img.bluesia.net`. Server Components reach it
as `INTERNAL_CATALOG_URL` on the Docker network. Catalog responses carry `x-blueflare-cache`
([OBSERVABILITY.md](OBSERVABILITY.md#runtime-signals)). Cache keys never include `returnTo`,
cookies, authorization, user agent or analytics parameters.
Catalog lists, search, cards and detail expose only `catalog_state='ready'` rows; hidden
(`unavailable`) rows answer 404.

## Endpoints

| Endpoint | Notes |
| --- | --- |
| `GET /api/health` (also `/healthz`) | PostgreSQL/Valkey latency, provider health, cache version, worker heartbeat; `no-store`; 503 when PostgreSQL or Valkey fails, or the heartbeat is missing, stale, unreadable or `failed` |
| `GET /api/metrics` | in-memory counters; needs `METRICS_TOKEN` in header `x-blueflare-metrics`, 404 while the token is empty |
| `GET /api/home-data` | home ViewModel, precomputed by the worker |
| `GET /api/list?type=phim-le&page=1[&sort=rating]` | list ViewModel; `type` (trimmed, lowercased, default `phim-moi-cap-nhat`) is one of `phim-moi-cap-nhat`, `phim-le`, `phim-bo`, `hoat-hinh`, `tv-shows`, anything else 404 `{ error: 'List type not found' }` (short public cache, no Valkey key); `sort=rating` see [List sort](#list-sort) |
| `GET /api/search?keyword=ren%20yu&page=1` | request-specific; not in the public render cache |
| `GET /api/movie/:canonicalSlug` | detail; an old slug kept in `movie_slug_aliases` resolves to its row |
| `GET /api/recommendations/:canonicalSlug` | TMDB recommendation/similar rail |
| `GET /api/person/:slug?role=&page=` | filmography, [below](#person) |
| `GET /api/movies/:canonicalSlug/reviews?page=1&limit=10` | reviews, [below](#reviews) |
| `GET /api/cards?slugs=a,b` | public, Valkey 60 s, key = sorted slug list only |
| `GET /i/{m\|d}/<image_assets.id>.webp` | image variant, [SYNC.md](SYNC.md#cache-layout) |
| `/api/auth/*`, `/api/me/*` | accounts, [below](#accounts) |
| `POST /api/internal/revalidate` | frontend route, not api: secret-protected, Docker network only, 404 through Caddy |

## List sort

`sort=rating` (trimmed, case-insensitive) is honoured only for `phim-le`, `phim-bo` and `tv-shows`;
any other value or type gives the default list, same builder and key `list:<type>:<page>`, never a 400.

- Score: weighted (Bayesian) IMDb score when the row has IMDb score and vote count > 0, else TMDB
  (score and count > 0, not a stale self-fetched score). Priors live in `src/ratingSort.js`.
- Descending only. Rows without a usable score are excluded; one row per TV show (`tmdb_media_type='tv'`
  + `tmdb_id`), the lowest season with a score (a season-less row wins).
- Valkey key `list-rating:<type>:<page>`, TTL 300 s; envelope and title as the default list,
  `totalItems` counts the grouped scored rows, `page` is clamped.
- Each item carries `sort_rating: { source: "imdb"|"tmdb", value }` (raw score of that source). No other
  endpoint emits it.

## Detail payload

`GET /api/movie/:slug` adds:

- `movie.people`: `{ cast: [], directors: [] }`, each `{ name, slug, character, photo }`, filled
  only for a row with a verified TMDB identity ([IDENTITY.md](IDENTITY.md)). Most rows have empty
  arrays; the plain-text `actor` / `director` fields stay filled either way.
- `movie.reviews` (first 2 reviews) and `movie.reviewCount` (total stored), empty/0 without
  reviews.
- Image fields: `poster_url` is the landscape `d` variant, `thumb_url` the portrait `m` variant.

## Person

`GET /api/person/:slug`: paginated filmography for one TMDB person.

| Item | Contract |
| --- | --- |
| Query | `page` (1-based, default 1), `role` (`cast` \| `director` \| `all`, default `all`) |
| Envelope | as the list endpoints: `{ status: 'success', data: { titlePage, person: { name, slug, photo }, items: [...card], params: { pagination: { totalItems, totalItemsPerPage, currentPage, totalPages } } } }` |
| Unknown slug | 404 `{ error: 'Person not found' }` (not the list endpoints' empty-array shape) |
| Cache | key `person:<slug>:<role>:<page>`, Valkey 1 h |

## Reviews

`GET /api/movies/:slug/reviews`: one page of TMDB user reviews. Public, cached 60 s. The browser
"Xem thêm" button calls it on `img.bluesia.net` like the other client catalog calls.

| Item | Contract |
| --- | --- |
| Query | `page` (1-based, default 1), `limit` (default 10, max 20) |
| Response | no envelope: `{ reviews: [...], reviewCount, page, limit, totalPages }` |
| Review fields | `id`, `author`, `rating` (0-10 or null), `content` (plain English text; clients render it as text, never HTML), `createdAt`, `url` (themoviedb.org or null), `hasSpoiler` |
| Unknown slug | 404 `{ error: 'Movie not found' }` |
| Order | `hasSpoiler` first, then 10-wide score bands, then a shuffle stable per slug and UTC day (`reviewOrder.js`), so all pages of one day agree. Computed per request from stored rows; TMDB is never called here. Spoilers are flagged, not hidden. |
| Cache | key `reviews:<slug>:<page>:<limit>` only, TTL 60 s. 200: `public, max-age=60, stale-while-revalidate=<stale>, stale-if-error=<stale>` + `x-blueflare-cache`; 404: `public, max-age=30, stale-while-revalidate=60` |
| Invalidation | when a title's reviews change, the worker drops pages 1-4 for limits 2 (UI page size) and 10 (API default); others expire on the TTL |

`hasSpoiler` and `score` are computed on the stored English text.

## Accounts

`meApi.js` + `meRepository.js`. Never response-cached; Valkey is used only for the rate-limit
counters. Reachable only through the Next proxy on `phim.bluesia.net` (`lib/account-proxy.ts`);
Caddy answers 404 for them on `img.bluesia.net`.

| Route | Methods |
| --- | --- |
| `/api/auth/register`, `/api/auth/login`, `/api/auth/logout` | POST; register also checks Turnstile when `TURNSTILE_SECRET_KEY` is set (body `turnstileToken`, 400 `captcha_failed`, 503 `busy` on a siteverify outage) |
| `/api/me` | GET: `{ user, imported, admin }` |
| `/api/me/favorites[/<slug>]` | GET list; PUT/DELETE one |
| `/api/me/history[/<slug>]` | GET/DELETE list; PUT/DELETE one (carries the last watched episode) |
| `/api/me/import` | POST: one-time import of the guest `localStorage` lists; a slug a merge turned into an alias counts for its movie |
| `/api/me/admin/users[/<uuid>[/sessions]]` | admin dashboard; only for a session whose email is in `ADMIN_EMAILS`, everyone else 404; admin accounts cannot be deleted (403 `cannot_delete_admin`) |

A request that renews the session (sliding 30-day expiry, at most hourly) answers
`x-session-expires: <ISO-8601>` whatever its status; the proxy re-issues `bf_session` with that Expires.

Errors: 429 `rate_limited` + `Retry-After`; 503 `{error:"busy"}` + `Retry-After: 2` when the scrypt
gate is full. Limits: [ARCHITECTURE.md](ARCHITECTURE.md#accounts).
