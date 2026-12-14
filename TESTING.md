# Testing

Owns: the test layers, how to run and extend them, the synthetic seed and fake upstream, the coverage
ratchet, screenshot baselines and CI.
Not here: what each `verify.sh` check is for in one line (root [CLAUDE.md](CLAUDE.md#verification)),
product contracts the tests assert ([backend/API.md](backend/API.md), [frontend/PAGINATION.md](frontend/PAGINATION.md)).

## Layers

| Layer | Where | Runs in | Catches |
| --- | --- | --- | --- |
| Backend unit | `backend/test/*.test.js` without a DB gate | fast tier, CI | pure logic: identity rules, ratings, review order, AI gate, config |
| Backend DB/Valkey | files gated on `TEST_DATABASE_URL` (+ `TEST_REDIS_URL`) | fast tier, CI | SQL that only fails when run (42P18-class), upsert/merge/identity writes, cache semantics, accounts |
| API HTTP contract | `backend/test/http-*.test.js` | fast tier, CI | the real `node src/server.js`: status, headers, cache headers on 404s, accounts, images, Valkey outage |
| Worker cycle | `backend/test/worker-cycle-*.test.js` | `--full` | the real `node src/worker.js` against fake NguonC/KKPhim: import, skip-unchanged, invalidation, provider failures, stale sources, SIGTERM, prewarm, identity collisions |
| Frontend unit/component | `frontend/{lib,src,components}/**/*.test.{ts,tsx}` | fast tier, CI | store/sync, balancer (`cluster.mjs` run for real), route handlers, error retry, image fallback, interactive components (jsdom) |
| Browser E2E + UI | `frontend/e2e/*.spec.ts`, `scripts/e2e.sh` | `--full` | full journeys in Chrome against a local stack, layout geometry, screenshots, critical a11y |
| Production | `prod-tester` agent, `verify.sh` smoke | after deploy / always | the live stack, read-only |

## Commands

| Command | What |
| --- | --- |
| `scripts/verify.sh` | fast tier (all checks, ~3–4 min): backend + DB + HTTP under c8, vitest with coverage, build, coverage ratchet, docs, production smoke |
| `scripts/verify.sh --full` | adds `worker-cycle` and `e2e` |
| `scripts/verify.sh --changed` | only sections the working tree touches; flags combine (`--full --changed`) |
| `scripts/verify.sh --ci` | skips checks that probe production or read `/opt/stacks` (CI uses it) |
| `scripts/e2e.sh [--update-snapshots] [--grep X] [--no-build]` | the E2E layer alone |
| `node scripts/coverage-ratchet.mjs check\|update` | compare with / raise `coverage-baseline.json` |
| `cd frontend && npx vitest run <file>` | one frontend file |
| `node scripts/latency-bench.mjs [--compare old.json] [--skip-next]` | latency of the API (cold = `x-blueflare-cache: POSTGRES`, warm = `VALKEY-HIT`) and the Next pages against production; read-only GETs, sequential, ≤ 1000 requests, ≤ 3 min; report `~/.claude/reports/blueflare/latency-<ts>.{json,md}`. Not part of `verify.sh` |

To run one backend DB file by hand, give it throwaway services (the kit starts its own `bf-test-*`
containers when `TEST_DATABASE_URL`/`TEST_REDIS_URL` are unset, if MemAvailable allows):
`cd backend && node --test --test-concurrency=1 test/http-catalog.test.js`. Worker-cycle files also need
`TEST_WORKER_CYCLE=1`.

## Rules every test follows

- **Never production.** Throwaway containers are named `bf-test-*`, publish on random loopback ports,
  have memory limits and are removed by traps. Nothing touches `blueflare-*`, `:3100`, `:3200` or the
  public hosts. Heavy steps take `flock /tmp/bf-test-heavy.lock` and wait for MemAvailable (production
  shares the VPS); `BF_TEST_HEAVY_LOCKED=1` marks a child already holding it.
- **Hermetic.** Spawned processes get an explicit env (never `process.env`) whose every external base URL
  points at the fake upstream; Playwright re-routes `img.bluesia.net` to the local API and aborts every
  other external host; `frontend/test/setup.ts` rejects unstubbed non-loopback `fetch`.
- **Deterministic.** Fixed seed and timestamps; poll with deadlines, never fixed sleeps.
- **Isolated.** Each DB-backed file gets its own database copied from `bf_template` (migrated once) and
  flushes its Valkey db, because other files TRUNCATE shared tables.
- **Gate strings.** `verify.sh` finds DB files by the literal `TEST_DATABASE_URL` and worker-cycle files
  by `TEST_WORKER_CYCLE` in the file text. A file that gates through a helper must still mention the
  string in a comment, or verify skips it silently.
- **Bugs.** A test that exposes a production bug asserts the correct behaviour and is marked
  `test.todo`/`test.skip` with a `// BUG:` comment until the fix lands in its own commit, which removes
  the marker (red → green).

## Backend test kit (`backend/testkit/`)

Outside `backend/test/` on purpose: `node --test` runs every `.js` under a `test/` directory.

| File | Provides |
| --- | --- |
| `stack.js` | `openTestStack(label)` (Postgres/Valkey, per-file DB from the template), `spawnApi`/`spawnWorker` (real entry points, explicit env, readiness, log tail on failure, SIGTERM `stop()`), heartbeat helpers |
| `fakeUpstream.js` | one HTTP + HTTPS server: `/nguonc`, `/kkphim`, `/tmdb/3`, `/tmdb-img`, `/mdblist`, `/revalidate`, `/img`; `setRoute` with status/delay/hang/malformed; `calls()`, `unexpectedCalls()`, `revalidations()` |
| `certs/` | test-only CA + `localhost` server cert (`NODE_EXTRA_CA_CERTS`); `generate.sh` re-creates them, the CA key is never committed |
| `seed.js` | `seedCatalog()` and `SEED` constants: 290 movies, 288 ready (274 phim-le over 12 pages, multi-season series, hidden, alias, odd titles, scores), people/credits, reviews, hero |
| `images/` | small synthetic source images + their generator |
| `http-helpers.js`, `worker-cycle-helpers.js` | per-layer helpers (`openHttpContext`, `uniqueIp`, `serveCatalog`, `waitForCycle`, ...) |

Account tests: rate limits are keyed by `X-Forwarded-For`; give every test its own (`uniqueIp()`).

## Adding a test

- **Backend logic:** a plain `backend/test/<module>.test.js`.
- **SQL / cache:** gate on `TEST_DATABASE_URL` (+ `TEST_REDIS_URL`), use `openTestStack`, insert extra rows
  into your own database.
- **Endpoint:** extend the matching `http-*.test.js` (one spawned API per file).
- **Sync behaviour:** a `worker-cycle-*.test.js` case with a fixture under `backend/test/fixtures/worker-cycle/`.
- **Frontend logic/component:** next to the code; DOM tests start with `// @vitest-environment jsdom`.
- **User journey or layout:** `frontend/e2e/*.spec.ts`.

## Coverage ratchet

`verify.sh` collects backend coverage with c8 (including spawned `server.js`/`worker.js`, through
`NODE_V8_COVERAGE`) and frontend coverage with `@vitest/coverage-v8`, then `coverage-ratchet.mjs check`
fails if the total or any file drops more than 0.5 point below `coverage-baseline.json`. After raising
coverage, run `verify.sh` twice, confirm identical summaries, then `node scripts/coverage-ratchet.mjs update`
and commit the baseline. Never lower it to make a change pass; `--allow-drop` is for deleted code.
Worker-cycle runs are not under c8, so both tiers compare against the same baseline.

## E2E and screenshots

`scripts/e2e.sh` starts throwaway Postgres/Valkey, the fake upstream, the real API, a production
frontend build behind `cluster.mjs` (2 workers), then runs Playwright in the pinned container
`mcr.microsoft.com/playwright:v1.66.0-noble` (`@playwright/test` 1.66.0 exactly; upgrade both together).
After an intentional UI change: `scripts/e2e.sh --update-snapshots`, look at the changed PNGs, commit them.

## CI

`.github/workflows/ci.yml` runs `scripts/verify.sh --ci` (the fast tier) on every push and pull request to
`main`, with Node from `.nvmrc` and the runner's Docker for the throwaway services. No secrets, no deploy.
E2E stays on the VPS (`--full`).
