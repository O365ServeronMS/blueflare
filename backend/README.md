# Blueflare backend

The VPS origin of phim.bluesia.net: the catalog API and image cache (`api`), the provider sync
worker (`worker`), PostgreSQL and Valkey. Rules for working here: [CLAUDE.md](CLAUDE.md). Whole
project: [../CLAUDE.md](../CLAUDE.md).

| Doc | Owns |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | request path, ownership, cache layers, accounts and auth limits, data stores (irreplaceable vs disposable) |
| [API.md](API.md) | every endpoint and its contract |
| [SYNC.md](SYNC.md) | the worker sync cycle in run order, stale sources, duplicate merge, enrichment, invalidation, image jobs |
| [IDENTITY.md](IDENTITY.md) | TMDB/IMDb identity: upsert fill rules, provider ids, cast match, season inference, AI match, catalog audit, report/undo scripts |
| [AI.md](AI.md) | the AI module: call API, roles, routing, fallback, AI env |
| [OPERATIONS.md](OPERATIONS.md) | runtime/codebase split, deploy/rollback, env workflow, backup/restore/rebuild, Caddy, upgrades |
| [OBSERVABILITY.md](OBSERVABILITY.md) | debug playbook, health signals, log lines, alerts, host-stall runbook |
| `.env.example` | every environment variable, its default and meaning |

## Layout

```
src/server.js        API + hourly image cache sweep
src/worker.js        sync cycle and the worker loops
src/ai/              the only model client
src/*.js             one module per concern (source map: CLAUDE.md)
migrations/          numbered SQL, applied by api and worker at boot (advisory lock)
scripts/             DB scripts run inside the worker (not in the image; IDENTITY.md#scripts)
tools/               offline/one-off tools
test/                node --test; the TEST_DATABASE_URL-gated files skip their DB tests without it
```

Tests: `cd backend && node --test` (must be fully green; `npm ci` if `pg` is missing). Whole
checklist: `scripts/verify.sh`.
