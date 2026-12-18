# Operations

Owns: where the stack lives, how it is deployed, configured, backed up, restored and upgraded,
and the host-level pieces (Caddy, sysctl, the 9router stack).
Not here: health checks and the incident runbook ([OBSERVABILITY.md](OBSERVABILITY.md)), Cloudflare
rules and the purge ([../infra/CLOUDFLARE.md](../infra/CLOUDFLARE.md)), env keys (`.env.example`, root
`CLAUDE.md`). Agents do not run a production restart, a sync, a Caddy reload or a Cloudflare change
unless asked.

## Runtime/codebase split

| | Path | Holds |
| --- | --- | --- |
| Codebase | `/home/ubuntu/blueflare` | the git clone: the only source of Dockerfiles, code, migrations, `infra/compose.yml`, `infra/scripts/*` |
| Runtime | `/opt/stacks/blueflare` (path chosen so Dockhand finds it) | `compose.yml`, `.env` (chmod 600, secrets, never in git), `deploy/`, `data/images/`, `backups/`, `.last-deploy` |

- Compose builds from the codebase through `BLUEFLARE_SRC` (contexts `${BLUEFLARE_SRC}/backend` for
  `api` and `worker`, `/frontend`, `/infra/backup`, each with its own `Dockerfile`). No registry:
  images are built on this host (a registry only pays with a second host); GitHub CI only tests and
  gates the deploy ([TESTING.md](../TESTING.md#ci)).
- `infra/compose.yml`, `infra/scripts/*` and `infra/cloudflare/*.json` are the source of truth;
  `infra/scripts/sync-stack.sh [--dry-run]` copies `compose.yml` and `backend/.env.example` to the stack
  root and the other scripts and the JSON files into `deploy/`. It never touches `.env` or `data/`.
- Keep `name: blueflare` in compose: renaming the project makes Compose create new volumes and the
  Postgres data would appear lost.
- Never run `docker compose down -v`: `-v` deletes the named volumes, i.e. all of Postgres.

## Deploy and rollback

- `scripts/deploy.sh [--dry-run] [--force] [--skip-ci] [--skip-tests] [--no-rollback] [svc...|all]`
  (flags in the script header) ships only a clean, pushed `main`. It picks the changed services from
  `git diff <.last-deploy>..HEAD`, waits for the CI gate, checks env keys, host pressure and
  pre-health, syncs the stack, tags each replaced image `:prev`, builds, recreates only what changed,
  health-gates (containers + smoke x3) and rolls back by itself on failure. On success it writes
  `.last-deploy`.
- CI gate (`scripts/lib/ci-gate.sh`): the `ci.yml` run on GitHub for exactly HEAD must have concluded
  `success`. A run still going is polled every 20 s for up to 15 min; a failed or cancelled one aborts
  with its URL and failed jobs (`gh run rerun <id> --failed` for a flaky test). A commit pushed
  together with later ones has no run of its own: deploy the tip of `origin/main` (whose run is waited
  for up to 90 s to appear). Anything unreadable (gh missing or logged out, GitHub down) fails closed.
  Passing the gate replaces the local `node --test`/`vitest`; `--skip-ci` is for an emergency only (no
  gate, the local tests run instead).
- `scripts/rollback.sh [--dry-run] [svc...]` swaps services back to `:prev` and runs deploy's health
  gate (containers + smoke); it never waits for CI. It moves images only: migrations and synced stack
  files stay. A deploy that changed `infra/compose.yml` is undone by reverting the commit and deploying.
  It records in `.last-deploy` the rev read off the images' `org.opencontainers.image.revision` label
  (deploy.sh builds with `BLUEFLARE_REV=<rev>`; the oldest when services differ), so it stays right
  after a deploy that failed its gate; images built before the label fall back to `prev_rev`.
- Both print an `ACTION (by hand)` line when `frontend` is involved: purge `phim.bluesia.net`
  ([CLOUDFLARE.md](../infra/CLOUDFLARE.md#cache-boundaries)). Never replace them with a hand-run
  `docker compose up --build`; that skips every gate.
- Every blueflare Dockerfile sets `LABEL dockhand.prune=false`: the host's Dockhand "prune all unused
  images" would otherwise delete every `:prev` (no container uses it) and leave nothing to roll back
  to. `scripts/rollback.sh --dry-run` shows whether `:prev` exists.
- The api/worker and frontend images run on `debian:trixie-slim` plus the `node` binary copied
  from `node:26.15.1-trixie-slim`, their build stage (npm never reaches the runtime). Bump that tag
  in both Dockerfiles together, and keep their runtime steps identical so the images share layers.
- Migrations run when `api` or `worker` boots (one advisory lock serializes them), forward-only; the
  previous image must work on the new schema.

## Environment

- `deploy/apply-env.sh` (from `infra/scripts/apply-env.sh`) validates `.env` against `.env.example`
  and recreates containers from existing images. It fails when a live key is missing, when
  `POSTGRES_PASSWORD`, `IMAGE_SIGNING_SECRET` or `FRONTEND_REVALIDATE_SECRET` is empty or still a
  `replace-with-*` placeholder, and on the URL-safety rule below.
- `POSTGRES_PASSWORD` must be URL-safe (hex) because compose builds `DATABASE_URL` from it, unless
  `.env` sets `DATABASE_URL` itself with the password percent-encoded. `IMAGE_SIGNING_SECRET`
  (>= 32 chars) is still required for the legacy signed-image form.
- Keep a copy of the third-party keys off the machine, including the 9router logins.

## 9router stack

The AI module's first provider runs outside this stack, from `/opt/stacks/9router` (pinned image,
loopback-only dashboard, provider logins and API keys in volume `9router-data`, own backup timer to
`/opt/stacks/9router/backups`). `worker` reaches it as `http://9router:20128/v1` over the external
network `blueflare-ai`, which only they share. On a new host create it once before the first `up`
(`docker network create blueflare-ai`); without it compose refuses to start.

## Backup and restore

- The `backup` service (`infra/backup/`) runs `pg_dump -Fc`, verifies it with `pg_restore --list`,
  uploads to an S3-compatible store and prunes both ends (`BACKUP_KEEP_LOCAL`, `BACKUP_KEEP_REMOTE`),
  every `BACKUP_INTERVAL_SECONDS`.
- It is on when `BACKUP_S3_ENDPOINT` and both `BACKUP_S3_*` keys are set (`BACKUP_ENABLED=false` pauses
  it, `true` forces it). Off, it idles instead of exiting, so `restart: unless-stopped` neither loops
  nor loses it after a reboot. Changing provider is an env change (`.env.example` lists R2, B2,
  Wasabi, S3, MinIO).
- What the dump must carry: [ARCHITECTURE.md](ARCHITECTURE.md#data-stores); the image cache is excluded
  on purpose. Backup outside the schedule: `/opt/stacks/blueflare/deploy/backup-postgres.sh`.

### Rebuilding the VPS from nothing

1. Clone the repository and run `infra/scripts/bootstrap-vps.sh` (installs Docker and Caddy, builds the
   stack directory, generates `.env` with fresh `POSTGRES_PASSWORD`, `IMAGE_SIGNING_SECRET`,
   `FRONTEND_REVALIDATE_SECRET` and `BACKFILL_ENABLED=false`, adds both Caddy site blocks; `--deploy`
   also builds and starts; `STACK_DIR=` changes the path). Put the off-machine keys back; remove
   `BACKFILL_ENABLED=false` once the restore is done.
2. Fill in `BACKUP_S3_*` and download the newest object under `s3://<bucket>/postgres/`.
3. Start PostgreSQL alone and restore:
   `pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists <dump>`.
4. Start the rest; check `/api/health`, `/healthz`, one list and one detail page.

Skipping the restore is not a shortcut: the site comes up empty and the worker re-crawls for weeks,
silently losing every title the providers have dropped since.

## Caddy

The host `/etc/caddy/Caddyfile` is the only place the two site blocks live. Their text is in
`infra/scripts/bootstrap-vps.sh` (`inject_caddy_block`), which appends them once, marker-guarded, then
formats, validates and reloads. It skips a block that already exists, so a deployed Caddyfile is
edited by hand, then:

    sudo caddy fmt --overwrite /etc/caddy/Caddyfile
    sudo caddy validate --config /etc/caddy/Caddyfile
    sudo systemctl reload caddy

- `phim.bluesia.net` -> `127.0.0.1:3100`: security headers, 404 for `/api/internal/revalidate`, and
  `@authdirect` ([CLOUDFLARE.md](../infra/CLOUDFLARE.md#caddy-authdirect-rule)).
- `img.bluesia.net` -> `127.0.0.1:3200`: `@account` answers 404 for `/api/auth/*`, `/api/me`,
  `/api/me/*`. Caddy holds the origin certificate, so Cloudflare Full (strict) works.
- Both `reverse_proxy` lines use `transport http { keepalive 30s }`, below the 65 s `keepAliveTimeout`
  of the API (`keepAlive.js`) and of the frontend balancer (`cluster.mjs`), so Caddy drops idle sockets
  first.
- Both set `lb_try_duration 30s` (`lb_try_interval 250ms`): a deploy recreates the container and the
  port refuses connections for several seconds, so Caddy holds the request and redials instead of
  answering 502. A refused dial is retried for any method, body included; a request already inside the
  stopping container can still fail.
- No access logs: a file log needs a writable `/var/log/caddy` owned by `caddy` and once caused a
  silent reload failure. Use `journalctl -u caddy`.
- A route loaded through the Caddy admin API is lost at the next restart unless the Caddyfile is
  edited too.

## PostgreSQL upgrades

`POSTGRES_MOUNT` is the parent directory, because PostgreSQL 18+ keeps `PGDATA` at
`/var/lib/postgresql/<major>/docker`. `POSTGRES_VOLUME` is the physical volume name, always mounted
through the logical `postgres-data`; a wrong name silently starts an empty database.

A major upgrade, or a base-OS change (Alpine/musl to Trixie/glibc changes collation), is a
dump-and-restore; never mount an Alpine data directory into a Trixie image.

1. Record `/api/health`, row counts, migration names, database size, Valkey health. Rehearse the target
   image against a copy of a dump.
2. Stop `api` and `worker`, take a final verified dump with `backup-postgres.sh`, record its checksum.
3. Set `POSTGRES_VOLUME` to a new name, start the target image, restore, verify schema, counts, indexes
   and the smoke test.
4. Start `api` and `worker`, run one sync cycle, check migration, constraint, pool and serialization
   errors. Keep the old volume until a post-cutover backup and an observation window.

Rollback before new writes: point `POSTGRES_IMAGE` and `POSTGRES_VOLUME` back and recreate postgres,
api and worker.

## Valkey

- A rebuildable cache, `allkeys-lru`, capped by `VALKEY_MAXMEMORY` (512mb); AOF is kept for
  stale-response availability.
- Upgrade it separately from PostgreSQL: verify AOF load, `PING`, key count and cache hit/miss, watch
  logs and memory for 15 minutes. If the AOF cannot load, start on an empty volume; the API refills it.
- Host sysctl (cannot be set from compose), as root:

      sysctl -w vm.overcommit_memory=1
      printf '%s\n' 'vm.overcommit_memory=1' > /etc/sysctl.d/99-blueflare-valkey.conf
      sysctl --system

## PgBouncer: not used

`api` and `worker` each use one `pg.Pool` of at most 12 connections (`db.js`) against
`max_connections=50` (`infra/compose.yml`), and transaction pooling would break the migration runner's
session-level advisory lock. Reconsider only after measured connection pressure or more replicas;
migrations must then keep a direct connection or use transaction-scoped locks.
