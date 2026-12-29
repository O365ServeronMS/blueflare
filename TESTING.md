# Testing

Owns: `scripts/verify.sh` (every check and flag), the test layers, how to run and extend them, the
synthetic seed and fake upstream, the coverage ratchet, screenshot baselines and CI.
Not here: product contracts the tests assert ([backend/API.md](backend/API.md),
[frontend/CLAUDE.md](frontend/CLAUDE.md#pagination)).

## Verification

`scripts/verify.sh` runs the fast tier and exits non-zero if anything failed. Flags combine, except
`--full-only` with `--changed`: `--changed` (only the sections the working tree touches), `--full` (adds
`worker-cycle` and `e2e`), `--full-only` (only those two: CI's `full-tier` job), `--ci` (skips checks that
probe production or read `/opt/stacks`). `VERIFY_LOG_DIR` sets the log directory. The local `verifier`
agent runs it and reports only failures.

| Check | What | When |
| --- | --- | --- |
| `whitespace` | `git diff --check HEAD` | always |
| `backend` | non-gated `node --test` files under c8 | `backend/` changed |
| `backend-db` | `TEST_DATABASE_URL`-gated files (DB, Valkey, HTTP contract on a spawned `server.js`) against throwaway `bf-test-*` containers; `VERIFY_DB=0` skips | `backend/` changed |
| `vitest-scope` / `vitest` / `build` | test files inside the include globs; `vitest --coverage`; `npm run build` | `frontend/` changed |
| `coverage` | [ratchet](#coverage-ratchet) on `backend` and `frontend` | always (skips a side with no fresh summary) |
| `compose` | `docker compose … -f infra/compose.yml config --quiet` with `backend/.env.example` | `infra/` or `.env.example` changed |
| `shell` | `bash -n` on `scripts/`, `scripts/lib/`, `infra/scripts/`, `infra/backup/` | a shell script changed |
| `scripts` | `node --test scripts/*.test.mjs`: deploy CI gate, deploy, rollback and automatic deploy (the real scripts with fake docker, curl and gh: `scripts/lib/deploy-sandbox.mjs`), rollback rev helpers, n8n import on deploy/rollback, `apply-env.sh` and `sync-stack.sh` (fake docker), what `backup.sh` prunes, n8n workflow = phase list, who gets the backup keys (`compose.yml` as docker renders it), the steps of `deploy.yml` and `watch.yml`, when `prod-check.mjs` calls a kept 404 a failure, verify summary, coverage ratchet | `scripts/`, `infra/scripts/`, `infra/backup/`, `.github/workflows/`, the n8n workflows, `compose.yml`, `.env.example` or `workerPhases.js` changed |
| `env-keys` / `env-stray` | live `.env.example` keys exist in the stack `.env` / warning for undocumented stack keys | `.env.example` changed / always; not `--ci` |
| `docs` | warning: broken links/anchors, CLAUDE.md over budget, doc missing from the map | a `.md` changed |
| `worker-cycle` / `cycle-cov` / `e2e` | real `worker.js` against fake providers, under c8 / ratchet on `worker-cycle` / `scripts/e2e.sh` | `--full`/`--full-only`, CI |
| `smoke` / `revalidate` / `api-health` | live `/healthz`, list, movie pages 200; an invented `/person` slug below 500, a real one 200 once credits exist; unauthenticated revalidate rejected (a 200 is a security finding); `/api/health` (warning) | always, not `--ci` |

Other commands:

| Command | What |
| --- | --- |
| `scripts/e2e.sh [--update-snapshots] [--grep X] [--no-build]` | the E2E layer alone |
| `node scripts/coverage-ratchet.mjs check\|update [--sides a,b]` | compare with / raise `coverage-baseline.json` |
| `cd frontend && npx vitest run <file>` | one frontend file |
| `cd backend && node --test --test-concurrency=1 test/http-catalog.test.js` | one backend DB file; the kit starts its own `bf-test-*` containers when `TEST_DATABASE_URL`/`TEST_REDIS_URL` are unset (if MemAvailable allows); worker-cycle files also need `TEST_WORKER_CYCLE=1` |
| `node scripts/latency-bench.mjs [--compare old.json] [--skip-next]` | API latency (cold = `x-blueflare-cache: POSTGRES`, warm = `VALKEY-HIT`) and Next pages against production: read-only sequential GETs, ≤ 1000 requests, ≤ 3 min; report in `~/.claude/reports/blueflare/`. Not part of `verify.sh` |
| `scripts/n8n-smoke.sh` | the committed workflow on the pinned n8n image against a stand-in worker (real control server, empty passes): import, publish, a 409 tick, a full cycle, one with a failed phase (red), a wrong token, memory. ~7 min, ≥ 2 GiB available; run it after a workflow or n8n version change. Not in CI |
| `node scripts/worker-cycle-stats.mjs [--hours 48] [--compare old.json]` | sync cycles in production from the worker log: count, gaps, p50/p95 per pass, warnings, n8n executions. Read-only; take the "before" just before the deploy, which discards the log. Not in CI |

## Layers

| Layer | Where | Runs in | Catches |
| --- | --- | --- | --- |
| Backend unit | `backend/test/*.test.js` without a DB gate | fast tier, CI | pure logic: identity rules, ratings, review summary, AI gate, config |
| Backend DB/Valkey | files gated on `TEST_DATABASE_URL` (+ `TEST_REDIS_URL`) | fast tier, CI | SQL that only fails when run (42P18-class), upsert/merge/identity writes, cache semantics, accounts |
| API HTTP contract | `backend/test/http-*.test.js` | fast tier, CI | the real `node src/server.js`: status, headers, cache headers on 404s, accounts, images, Valkey outage |
| Worker cycle | `backend/test/worker-cycle-*.test.js` | `--full`, CI | the real `node src/worker.js` against fake NguonC/KKPhim: import, skip-unchanged, invalidation, provider failures, stale sources, SIGTERM, a kill mid-cycle, prewarm, identity collisions, a cycle driven over the control server (n8n mode) |
| Frontend unit/component | `frontend/{lib,src,components}/**/*.test.{ts,tsx}` | fast tier, CI | store/sync, balancer (`cluster.mjs` run for real), route handlers, page props, error retry, image fallback, interactive components (jsdom) |
| Browser E2E + UI | `frontend/e2e/*.spec.ts`, `scripts/e2e.sh` | `--full`, CI | full journeys in Chrome against a local stack, layout geometry, screenshots, critical a11y |
| Production | `scripts/prod-check.mjs` ([before and after every deploy](backend/OPERATIONS.md#production-check)), `prod-tester` agent, `verify.sh` smoke; `prod-stress-tester` (`scripts/stress/stress-run.sh`) only on request | after deploy / always | the live stack, read-only |

## Rules every test follows

- **Never production.** Throwaway containers are named `bf-test-*`, publish on random loopback ports,
  have memory limits and are removed by traps; nothing touches `blueflare-*`, `:3100`, `:3200` or the
  public hosts. Heavy steps take `flock /tmp/bf-test-heavy.lock` and wait for MemAvailable (production
  shares the VPS); `BF_TEST_HEAVY_LOCKED=1` marks a child already holding it. `scripts/deploy.sh` takes the same lock
  for its build, so a test that runs it sets `BF_TEST_HEAVY_LOCK` to a file of its own.
- **Hermetic.** Spawned processes get an explicit env (never `process.env`) whose every external base URL
  points at the fake upstream; Playwright re-routes `img.bluesia.net` to the local API and aborts every
  other external host; `frontend/test/setup.ts` rejects unstubbed non-loopback `fetch`.
- **Deterministic.** Fixed seed and timestamps; poll with deadlines, never fixed sleeps.
- **Isolated.** Each DB-backed file gets its own database copied from `bf_template` (migrated once);
  `openDb` also empties it before every test, so a test neither cleans up nor depends on the order.
  `openTestStack` flushes the file's Valkey db.
- **Gate strings.** `verify.sh` finds DB files by the literal `TEST_DATABASE_URL` and worker-cycle files
  by `TEST_WORKER_CYCLE` in the file text; a file gating through a helper must still mention the string
  in a comment, or verify skips it silently.
- **Bugs.** A test exposing a production bug asserts the correct behaviour and is marked
  `todo`/`skip` with a `// BUG:` comment until the fix lands in its own commit, which removes
  the marker.

## Backend test kit (`backend/testkit/`)

Outside `backend/test/` on purpose: `node --test` runs every `.js` under a `test/` directory.

| File | Provides |
| --- | --- |
| `stack.js` | `openTestStack(label)` (Postgres/Valkey, per-file DB from the template), `spawnApi`/`spawnWorker` (real entry points, explicit env, readiness, log tail on failure, SIGTERM `stop()`), heartbeat helpers |
| `db.js` | `openDb(label)` → `{ dbTest, pool }`: the repository layer in-process, one call per file, before any import that loads `src/db.js`; every `dbTest` starts on empty tables and is skipped without `TEST_DATABASE_URL` |
| `records.js` | `providerRecord(slug, overrides)`: a full normalized provider record for `upsertCanonical` |
| `fakeUpstream.js` | one HTTP + HTTPS server: `/nguonc`, `/kkphim`, `/tmdb/3`, `/tmdb-img`, `/mdblist`, `/revalidate`, `/img`; `setRoute` with status/delay/hang/malformed; `calls()`, `unexpectedCalls()`, `revalidations()` |
| `certs/` | test-only CA + `localhost` server cert (`NODE_EXTRA_CA_CERTS`); `generate.sh` re-creates them, the CA key is never committed |
| `seed.js` | `seedCatalog()` and `SEED` constants: a multi-page phim-le list, multi-season series, hidden, alias, odd titles, scores, people/credits, reviews, hero |
| `images/` | small synthetic source images + their generator |
| `http-helpers.js`, `worker-cycle-helpers.js` | per-layer helpers (`openHttpContext`, `uniqueIp`, `serveCatalog`, `waitForCycle`, ...); closing the HTTP context fails the file if the API called a provider, TMDB, MDBList or revalidate, or did not exit cleanly |

Account tests: rate limits are keyed by `X-Forwarded-For`; give every test its own (`uniqueIp()`).

## Adding a test

- **Backend logic:** a plain `backend/test/<module>.test.js`.
- **SQL:** `openDb` + `providerRecord`, in a file whose text names `TEST_DATABASE_URL`. With Valkey, the seed
  or a spawned process: `openTestStack`.
- **Endpoint:** extend the matching `http-*.test.js` (one spawned API per file).
- **Sync behaviour:** a `worker-cycle-*.test.js` case with a fixture under `backend/test/fixtures/worker-cycle/`.
- **Frontend logic/component:** next to the code; DOM tests start with `// @vitest-environment jsdom`.
- **User journey or layout:** `frontend/e2e/*.spec.ts`.

## Coverage ratchet

`coverage-ratchet.mjs check` fails if a side's total or any of its files drops more than 0.5 point (lines)
below `coverage-baseline.json`. A file missing from the baseline is only listed.

| Side | Measured by | Tier |
| --- | --- | --- |
| `backend` | c8 over the unit, DB and HTTP files, spawned `server.js` included (`NODE_V8_COVERAGE`) | fast |
| `frontend` | `@vitest/coverage-v8` | fast |
| `worker-cycle` | c8 over the spawned `worker.js`, `src/worker*.js` only: the fast tier never runs `worker.js` and measures the modules it calls | full |

After raising coverage or adding a file, run the tier twice, confirm identical summaries, then
`node scripts/coverage-ratchet.mjs update --sides …` and commit the baseline. Never lower it to make a
change pass; `--allow-drop` is for deleted code.

## E2E and screenshots

`scripts/e2e.sh` starts throwaway Postgres/Valkey, the fake upstream, the real API, a production
frontend build behind `cluster.mjs` (2 workers), then runs Playwright in the pinned container
`mcr.microsoft.com/playwright:v1.66.0-noble` (`@playwright/test` 1.66.0 exactly; upgrade both together).
After an intentional UI change: `scripts/e2e.sh --update-snapshots`, look at the changed PNGs and commit
them with the change, or `full-tier` fails after the push and blocks the deploy until a fix lands.

## CI

`.github/workflows/ci.yml` runs on every push to `main`, every pull request to `main`, and by hand (Run
workflow): two parallel jobs on `ubuntu-latest` (free on a public repo), Node from `.nvmrc`, the runner's
Docker for the throwaway services and the Playwright container.

| Job | Runs |
| --- | --- |
| `fast-tier` | `scripts/verify.sh --ci` |
| `full-tier` | `scripts/verify.sh --ci --full-only`: worker-cycle (with its coverage side) and E2E |

- It is the deploy gate: a green run of a push to `main` starts `.github/workflows/deploy.yml`, which has the VPS
  deploy that commit ([OPERATIONS.md](backend/OPERATIONS.md#automatic-deploy)), and `scripts/deploy.sh` waits for the
  run of the exact commit it ships. A pull request or a run by hand deploys nothing. So each `main` commit is its own
  concurrency group and no later push cancels it; a run by hand of the same commit can replace one still
  pending, and the gate then fails closed on it. A pull request cancels its own older run.
- E2E runs here, not on the VPS: it is faster on GitHub, and on the VPS it took about 1 GB of
  MemAvailable from production. Locally the fast tier is enough before a commit; `--full` is for debugging.
- Results: the run page's summary holds one row per check (as in the terminal), the coverage totals
  against the baseline and the last 30 log lines of each failure. It is rewritten as each check starts,
  so a step that hits its timeout still shows the check it stopped in. A failed job uploads
  `fast-tier-logs` / `full-tier-logs` (verify logs; for E2E also traces, screenshot diffs and stack
  logs), kept 14 days. Mail on failure is GitHub's own setting (Settings > Notifications > Actions).
- A flaky failure: `gh run rerun <id> --failed`; once green, the commit deploys like any other. Image pulls retry three times
  (`scripts/lib/pull-image.sh`, `backend/testkit/stack.js`).
- Rules: no secrets, no `pull_request_target`, no self-hosted runner (a fork's pull request would run code
  on the production host), `permissions: contents: read`, checkout with `persist-credentials: false`.
  `deploy.yml` checks nothing out, uses no action and has only `statuses: read` and `issues: write`;
  `watch.yml` ([what it looks at](backend/OBSERVABILITY.md#alerts)) has no right at all.
  GitHub-owned actions stay on their major tag; any other action is pinned to a full commit SHA with a
  version comment.
- Security scanning is set in the repository settings, not a workflow: CodeQL default setup (JS/TS,
  Actions, Python; push, pull request, weekly) and Dependabot alerts with security-update pull requests
  (nothing merges by itself); no version updates (no `.github/dependabot.yml`). Each finding is fixed,
  or dismissed through the API with a reason.
