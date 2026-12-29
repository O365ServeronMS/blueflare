# Operations

Owns: where the stack lives, how it is deployed, configured, backed up, restored and upgraded,
and the host-level pieces (Caddy, sysctl, the 9router stack), n8n.
Not here: health checks and the incident runbook ([OBSERVABILITY.md](OBSERVABILITY.md)), Cloudflare
rules and the purge ([../infra/CLOUDFLARE.md](../infra/CLOUDFLARE.md)), env keys (`.env.example`, root
`CLAUDE.md`). Agents do not run a production restart, a sync, a Caddy reload or a Cloudflare change
unless asked.

## Runtime/codebase split

| | Path | Holds |
| --- | --- | --- |
| Codebase | `/home/ubuntu/blueflare` | the git clone: the only source of Dockerfiles, code, migrations, `infra/compose.yml`, `infra/scripts/*` |
| Automatic deploy | `/home/ubuntu/blueflare-deploy` | a second clone that only [`scripts/autodeploy.sh`](#automatic-deploy) uses |
| Runtime | `/opt/stacks/blueflare` (path chosen so Dockhand finds it) | `compose.yml`, `.env` (chmod 600, secrets, never in git), `deploy/`, `data/images/`, `backups/`, and the state of the deploy scripts (next table) |

| State file in the stack | Means |
| --- | --- |
| `.last-deploy` | rev, previous rev and services of the last deploy or rollback that passed its gate |
| `.deploy-hold` | the last deploy was rolled back (or its end is unclear): the next automatic one needs a person |
| `.deploy.lock` | lock file, always there; held only while a deploy, a rollback, `apply-env.sh` or `sync-stack.sh` runs |
| `.compose.prev.yml` | the last `compose.yml` that passed a gate, while a newer one has not |
| `.check-before.json`, `.check-after.json` | results of the last [production check](#production-check) |
| `.n8n-reconcile`, `.n8n-workflows` | what [n8n](#n8n) still needs, what it last imported |

- Compose builds from the codebase through `BLUEFLARE_SRC`, which the deploy scripts set to their own checkout
  (contexts `${BLUEFLARE_SRC}/backend` for `api` and `worker`, `/frontend`, `/infra/backup`, each with its
  own `Dockerfile`). No registry: images are built on this host (a registry only pays with a second host);
  GitHub CI only tests and gates the deploy ([TESTING.md](../TESTING.md#ci)).
- `infra/compose.yml`, `infra/scripts/*`, `infra/cloudflare/*.json` and `infra/n8n/workflows/*.json` are the
  source of truth;
  `infra/scripts/sync-stack.sh [--dry-run]` copies `compose.yml` and `backend/.env.example` to the stack
  root and the other scripts and the JSON files into `deploy/` (n8n workflows: `deploy/n8n/workflows/`).
  It never touches `.env` or `data/`.
- Keep `name: blueflare` in compose: renaming the project makes Compose create new volumes and the
  Postgres data would appear lost.
- Never run `docker compose down -v`: `-v` deletes the named volumes, i.e. all of Postgres.

## Deploy and rollback

A push to `main` deploys itself once its CI is green ([below](#automatic-deploy)); the scripts here are what it
runs, and work by hand from `/home/ubuntu/blueflare` (`git pull` first: production may be ahead of it).

- `scripts/deploy.sh [flags] [svc...|all]` (every flag in the script header) ships only a clean, pushed `main`
  that contains the live rev (`--allow-older` ships an older one). It picks each service whose container runs other
  code than HEAD has for it (the image's rev label, not only `.last-deploy`) or is not on its `:latest` image.
  In order: CI gate, env keys, before a build a wait of up to 5 min for heavy tests to end (the lock of
  `scripts/verify.sh`, held until the build is done; not with `--fix` or `--force`) and 4 GiB of free disk, host
  pressure, API health
  (`--fix` when this deploy is the repair), [production check](#production-check), a
  [dump before a migration](#dump-before-a-migration), stack sync, build, a wait of up to 5 min for an open n8n cycle
  to end when the worker is replaced, recreate, health gate. On success it writes `.last-deploy`, then starts n8n if
  needed and imports and publishes its workflows ([n8n](#n8n)); n8n is outside the health gate.
- Health gate: a [new cache version](ARCHITECTURE.md#cache) when the api was replaced, containers healthy, smoke x3,
  then the production check again (`--no-check` skips both of its runs).
  When it fails, the images and `compose.yml` go back and the gate runs again on the old version;
  `--no-rollback` leaves the new one up. Migrations, the other synced stack files and data the new code
  wrote stay.
- `:prev` moves only when the build is done: a failed build leaves every image tag and `compose.yml` as they were.
- Exit status: `0` deployed; `75` nothing changed and the cause passes by itself (another deploy, GitHub, heavy
  tests, too little disk, host pressure, an unhealthy API); `10` failed and rolled back, the old version is fine;
  `11` failed and the site is still broken after the rollback; `1` any other stop, named in the `ABORT` line.
- `.deploy.lock` lets one deploy, rollback, `apply-env.sh` or `sync-stack.sh` run at a time, by hand or automatic;
  the second one exits `75`.
- CI gate (`scripts/lib/ci-gate.sh`): the `ci.yml` run on GitHub for exactly HEAD must have concluded
  `success`. A run still going is polled every 20 s for up to 15 min; a failed or cancelled one aborts
  with its URL and failed jobs (`gh run rerun <id> --failed` for a flaky test). A commit pushed
  together with later ones has no run of its own: deploy the tip of `origin/main` (whose run is waited
  for up to 90 s to appear). Anything unreadable (gh missing or logged out, GitHub down) fails closed.
  Passing the gate replaces the local `node --test`/`vitest`; `--skip-ci` is for an emergency only (no
  gate, the local tests run instead).
- `scripts/rollback.sh [--dry-run] [svc...]` puts services back on `:prev` and runs the containers and smoke part
  of the gate; it never waits for CI. What it takes off stays as `:undone`. A second run only finishes one that
  was cut off, otherwise it does nothing; `--to undone` rolls forward again, until the next good deploy drops that tag.
  It moves images only: migrations and synced stack files stay, so after a deploy that changed
  `infra/compose.yml`, revert the commit and deploy. One exception: it unpublishes n8n workflows that do not match
  the worker's rev, even when the gate fails ([n8n](#n8n)).
  It records in `.last-deploy` the rev read off the images' `org.opencontainers.image.revision` label
  (deploy.sh builds with `BLUEFLARE_REV=<rev>`), so it stays right after a deploy that failed its gate; images
  built before the label fall back to `prev_rev`.
- `scripts/rollback.sh --to v5.0.0` goes back to a release: the images tagged `blueflare-<service>:v5.0.0`, all
  four services unless named. It checks every tag before it moves one; what ran becomes `:prev` (the older
  `:prev` is dropped), so a plain `rollback.sh` returns.
- A worker image from before migration 046, by `--to` or as a plain `:prev`, runs on the schema of today, but its
  stale-source pass deletes without a log, a daily limit or the control titles: set `STALE_SOURCE_MODE=dry-run` while
  it runs.
- Every rollback, also the one inside `deploy.sh`, leaves `.deploy-hold`: the next automatic deploy
  [needs a person](#what-needs-run-workflow). A good deploy removes it.
- Both scripts print an `ACTION (by hand)` line when `frontend` is involved: purge `phim.bluesia.net`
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

### Dump before a migration

When HEAD has a migration that `schema_migrations` of the live database does not list, and `api` or `worker` is being
deployed, `deploy.sh` first dumps the database (about 30 s) to
`backups/postgres/pre-migration-<UTC stamp>-<rev>.dump` in the stack: custom format, mode 600, read back with
`pg_restore --list`. A dump that fails or does not fit on the disk stops the deploy with nothing changed, whatever the
flags. The three newest stay, only on this host. To go back to one, in the stack directory (everything written since is
lost):

    docker compose stop api worker
    docker exec blueflare-postgres sh -c 'dropdb --force -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
    docker exec -i blueflare-postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < backups/postgres/<name>.dump

Never `--clean` into the database as it is: what the migration added stays, but `schema_migrations` forgets it, and the
next run of it fails. Then start images from before the migration, or it is applied again:

- the deploy was rolled back: they are in place, `docker compose up -d --no-build api worker`;
- it passed: `scripts/rollback.sh api worker`. Name them, because without names it takes what the last deploy built. When
  they were built again since, their `:prev` has the migration too: `--to` a release from before it.

### Production check

`scripts/prod-check.mjs` reads the live site, directly and through Cloudflare: pages, API, images, JS/CSS files,
how long Cloudflare keeps a 404 of those, code errors in the logs, container restarts, what must stay refused, and four pages in a real browser. No account,
no write, no provider or model call. The browser part is skipped when memory is short or the Playwright image
of `scripts/e2e.sh` is not on the host. A check fails only when it fails twice, 5 s apart, and rolls a deploy back
only when it did not fail before it; one that did is printed as `STILL FAILING`. `deploy.sh` leaves both results
in the stack (`.check-before.json`, `.check-after.json`).

### Automatic deploy

1. CI passes for a push to `main`. `.github/workflows/deploy.yml` starts and waits; it only names the commit and
   cannot reach the VPS.
2. `blueflare-autodeploy.timer` (systemd, user `ubuntu`) runs `scripts/autodeploy.sh` every minute from its own clone,
   `/home/ubuntu/blueflare-deploy`. It finds the waiting run, checks that the commit is on `main` and contains the
   live rev, and runs `deploy.sh` there. Of several waiting commits the newest that may go ships; the older ones
   are in it.
3. The answer goes back as the commit status `production`, and the `deploy` run turns green or red. Green means the
   production check has run and nothing in it fails, also when there was nothing to build.

- **First worker cycle**: when the worker was replaced, the run stays open until that worker has finished a cycle,
  at most 40 min. A service of this deploy that restarts by itself, cycles that fail, or none finished in time
  roll the images back, unless the worker was already in trouble before the deploy (cycles that failed before a
  rollback are not held against the worker it put back). A phase that failed in that cycle and
  not in the last one before the deploy turns the run red with its name (`bước worker mới lỗi: …`), but the version
  stays and nothing is held: a provider that is down looks the same. As long as it goes on failing, later deploys are
  green, name it (`bước worker vẫn lỗi như trước: …`) and leave that issue open. `compose.yml` does not go back here;
  when it was the only change, nothing does, and the answer says so. The next push waits for this; Run workflow for
  other code does not. A deploy by hand has no such watch.
- **Failure**: the run is red and an issue assigned to the owner, locked, says why; the next green deploy with nothing failing closes it. Both
  are public, so a failed security check shows only as `bảo mật`. What was broken before the deploy and still
  is, is red too, without a rollback. Trouble that passes by itself (exit `75`) is tried again for 20 min. A VPS that
  does not answer turns the run red after 25 min.
- **Applied by hand**: a deploy only ships `infra/cloudflare/`, `infra/systemd/` and
  `infra/scripts/bootstrap-vps.sh` as files; the answer names the first one (`còn phải áp tay: …`). A new live env
  key goes into the stack `.env` before the push, or the deploy stops.
- **Logs**: `~/.local/state/blueflare-deploy/<run>.<attempt>.log`, the full output of one deploy, kept 30 days, with
  its record next to it (same name without `.log`); the ticks are in
  `journalctl --user -u blueflare-autodeploy.service`.
- **Off**: on GitHub, Actions > deploy > `…` > Disable workflow. On the VPS,
  `systemctl --user disable --now blueflare-autodeploy.timer`; with only the timer off, every green push still ends in
  a red run. Deploys by hand work either way.

#### What needs Run workflow

Actions > deploy > Run workflow, branch `main`, ships the tip of `main` when its CI is green, also while the API is
unhealthy (`--fix`). A push waits for it when:

- the files changed since the live rev include one that an image rollback does not undo, or that belongs to the safety
  net: `backend/migrations/`, `infra/` except `infra/cloudflare/`, `.github/`, `scripts/` except tests and
  measuring tools, or anything outside `backend/` and `frontend/`. So do a test file that is deleted or moved, a number
  in `coverage-baseline.json` that goes down or away, and a line of `backend/src/config.js` with the default of a
  `*_MODE` or `*_PER_DAY`. `*.md` never counts. The exact list is `needs_person` in `scripts/autodeploy.sh`. The answer
  names a migration first, then one other file and how many more. Later pushes wait too, until that commit is live;
- the last deploy was rolled back, by itself or by hand. A revert to exactly what runs goes by itself.

This guards against accidents, not against someone who holds the GitHub account.

#### First installation

As `ubuntu`, with lingering on (`loginctl enable-linger ubuntu`), `gh` logged in as the repository owner (`deploy.yml`
believes no other account) and one deploy by hand done, so that `.last-deploy` exists:

    (umask 0002 && git clone https://github.com/O365ServeronMS/blueflare.git /home/ubuntu/blueflare-deploy)
    touch /home/ubuntu/blueflare-deploy/.git/blueflare-autodeploy
    mkdir -p ~/.config/systemd/user
    cp /home/ubuntu/blueflare-deploy/infra/systemd/blueflare-autodeploy.* ~/.config/systemd/user/
    systemctl --user daemon-reload
    systemctl --user enable --now blueflare-autodeploy.timer

- Images are built from this clone: a umask that makes source files 0600 breaks the containers.
- Every deploy resets the clone to the commit it ships and deletes local files, so never work there. `autodeploy.sh`
  refuses a checkout without the marker file.
- Changed units are copied again by hand, then `daemon-reload`.

## Environment

- `deploy/apply-env.sh` (from `infra/scripts/apply-env.sh`) validates `.env` against `.env.example`
  and recreates containers from existing images. It fails when a live key is missing, when
  `POSTGRES_PASSWORD`, `IMAGE_SIGNING_SECRET` or `FRONTEND_REVALIDATE_SECRET` is empty or still a
  `replace-with-*` placeholder, on the URL-safety rule below, and before touching a container when
  `WORKER_ORCHESTRATOR` is unknown or `n8n` without a token of 32 characters. After the recreate it waits for
  a heartbeat of the worker's present process. It refuses (exit `75`) while a deploy or rollback runs.
- `POSTGRES_PASSWORD` must be URL-safe (hex) because compose builds `DATABASE_URL` from it, unless
  `.env` sets `DATABASE_URL` itself with the password percent-encoded. `IMAGE_SIGNING_SECRET`
  (>= 32 chars) is still required for the legacy signed-image form.
- Keep a copy of the third-party keys off the machine, including the 9router logins.

## 9router stack

The AI module's only provider runs outside this stack, from `/opt/stacks/9router` (pinned image,
loopback-only dashboard, provider logins and API keys in volume `9router-data`, own backup timer to
`/opt/stacks/9router/backups`). `worker` reaches it as `http://9router:20128/v1` over the external
network `blueflare-ai`, which only they share. On a new host create it once before the first `up`
(`docker network create blueflare-ai`); without it compose refuses to start.

## n8n

`blueflare-n8n` calls the worker's sync cycle phase by phase ([SYNC.md](SYNC.md#who-drives-the-cycle)). It
reaches only the worker's control server, over the `orchestrator` network: not PostgreSQL, Valkey or
9router. Its one secret is `WORKER_CONTROL_TOKEN`, which the workflow reads from the environment. Model
calls stay in `src/ai`: no n8n AI nodes.

- **UI**: `ssh -L 5678:127.0.0.1:5678 <host>`, then `http://localhost:5678`. The first visit creates the
  owner account. Do that right after the first deploy: until then anyone on the tunnel or the host can.
- **Workflows** (`infra/n8n/workflows/`, file name = workflow id): git is the source. After a UI edit,
  download the workflow and commit it over the file, or the next import discards the edit.
- **Red execution**: open its last node. **failed phases** names the phases that failed and why; the others ran
  ([SYNC.md](SYNC.md#who-drives-the-cycle)). Any other node: the cycle stopped there. A deploy that recreates the
  worker during a cycle also leaves one.
- **On deploy**: `deploy.sh` pulls a changed image before it syncs the stack (a failed pull changes nothing).
  As its last step, once the new worker is healthy, it runs `compose up n8n` when `compose.yml` changed
  (`.n8n-reconcile` in the stack = still to do), then imports and publishes when a file differs from the
  last import (`.n8n-workflows`) or the container or its volume is new. A workflow with another phase list aborts every
  cycle, so nothing is imported while the worker does not run an image built from HEAD's `backend/src`. A failure
  fails the script but rolls nothing back: it prints the commands to run, and `deploy.sh` retries, also on
  the same HEAD. An import always unpublishes, so a publish must follow; `DEPLOY_N8N_PUBLISH=0` skips it,
  for a worker still in internal mode.
- **By hand**: `scripts/n8n-cli.sh publish:workflow|unpublish:workflow --id=blueflare-sync-cycle`,
  `list:workflow`. Never `docker exec … n8n <command>`: right after a start the second process exceeds the
  memory limit and kills n8n.
- **Turning it on**: set `WORKER_ORCHESTRATOR=n8n` and `WORKER_CONTROL_TOKEN` in the stack `.env`, run
  `deploy/apply-env.sh`, publish. **Off**: unpublish, set `internal`, `apply-env.sh`. Without n8n nothing
  is lost: the worker runs its own cycles after two intervals.
- **Rollback**: `rollback.sh` unpublishes the workflow when the worker goes back to a rev with another
  version of it, also when its health gate fails. After rolling forward again, `import:workflow --input=/workflows/<file>` and publish.
- **Upgrade**: read the release's breaking changes, change the tag in `infra/compose.yml` and
  `.env.example`, run `scripts/n8n-smoke.sh`, deploy. n8n migrates its database at start, so going back to
  an older tag can need a fresh `n8n-data` volume: the next deploy imports, the owner is created again.

## Backup and restore

- The `backup` service (`infra/backup/`) runs `pg_dump -Fc`, verifies it with `pg_restore --list`,
  uploads to an S3-compatible store and prunes both ends, every `BACKUP_INTERVAL_SECONDS`.
- `BACKUP_KEEP_LOCAL` and `BACKUP_KEEP_REMOTE` count days, not files: of each of the last N days that have a dump the
  newest stays, so recreating the container, which takes one more, pushes out no other day. The newest of all always
  stays. A file or key that is not named `blueflare-<UTC stamp>.dump` is neither counted nor deleted.
- It is on when `BACKUP_S3_ENDPOINT` and both `BACKUP_S3_*` keys are set (`BACKUP_ENABLED=false` pauses
  it, `true` forces it). Off, it idles instead of exiting, so `restart: unless-stopped` neither loops
  nor loses it after a reboot. Changing provider is an env change (`.env.example` lists R2, B2,
  Wasabi, S3, MinIO).
- Each run writes its result to `ops_state` (key `backup`); the worker [alerts](OBSERVABILITY.md#alerts) on a
  failed run or none for 26 h. A backup that cannot write it (`could not record the backup state`) still counts.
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
5. Deploy once by hand, then turn [automatic deploy](#first-installation) back on.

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
  answering 502. A refused dial is retried for any method, body included. The frontend balancer keeps its
  port closed until a worker is ready and finishes running requests before it stops
  ([frontend/CLAUDE.md](../frontend/CLAUDE.md#source-map)); one that needs over 5 s is still cut. While a
  container runs with its port closed (about 1 s as the frontend starts), `docker-proxy` accepts the
  connection and drops it: Caddy redials a GET, but any other method gets 502.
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

- A rebuildable cache, `allkeys-lru`, capped by `VALKEY_MAXMEMORY` (512mb). It keeps RDB
  snapshots, no AOF: a host crash left zero bytes at the AOF's tail and Valkey refused to start (2026-12-23).
  A clean stop saves first; a crash loses the changes since the last snapshot (5 minutes when busy, up to an
  hour when idle), all rebuildable. RDB stays on because the worker's heartbeat is in there: without it
  every restart would make `/api/health` 503 until the next heartbeat.
- Upgrade it separately from PostgreSQL: verify the RDB load, `PING`, key count and cache hit/miss, watch
  logs and memory for 15 minutes. If the RDB cannot load, start on an empty volume; the API refills it.
- Host sysctl (cannot be set from compose), as root:

      sysctl -w vm.overcommit_memory=1
      printf '%s\n' 'vm.overcommit_memory=1' > /etc/sysctl.d/99-blueflare-valkey.conf
      sysctl --system

## PgBouncer: not used

`api` and `worker` each use one `pg.Pool` of at most 12 connections (`db.js`) against
`max_connections=50` (`infra/compose.yml`), and transaction pooling would break the migration runner's
session-level advisory lock. Reconsider only after measured connection pressure or more replicas;
migrations must then keep a direct connection or use transaction-scoped locks.
