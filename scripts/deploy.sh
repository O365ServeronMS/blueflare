#!/usr/bin/env bash
# Deploy the committed HEAD to the live stack: build only the services the
# change touches, recreate them, wait for health, smoke-test, and put the
# previous images back if that gate fails.
#
#   scripts/deploy.sh [flags] [service...|all]
#
# With no service names, they are the ones whose container runs other code than
# HEAD has for them (the rev label of its image, else the rev recorded in
# $STACK_DIR/.last-deploy), or not its :latest image. The first deploy has no
# record, so name the services (`all` = every built service).
#
#   --dry-run      print the plan, every check and the sync preview; change nothing
#   --force        deploy despite CPU steal, low RAM or disk, running heavy tests, or an already-unhealthy API
#   --fix          deploy although api/health is not 200: this deploy is the fix
#   --skip-ci      do not wait for the GitHub CI result of HEAD; run node --test / vitest here instead
#   --skip-tests   skip node --test / vitest (the image build still runs next build)
#   --no-check     skip the production check before and after (scripts/prod-check.mjs); the smoke test stays
#   --no-rollback  leave the new containers running when the health gate fails
#   --allow-older  deploy a HEAD that does not contain the live rev
#
# Exit status: 0 deployed; 75 nothing changed and the cause passes by itself; 10 failed and rolled back, the
# old version is fine; 11 failed and the site still is not; 1 any other stop (see the ABORT line).
#
# n8n (scripts/lib/n8n.sh) comes last, once the worker it drives is healthy: its container, then the
# import and publish of its workflows. It is no part of the health gate: a failure there fails the script
# but rolls nothing back, and running the script again on the same HEAD retries just that.
# DEPLOY_N8N_PUBLISH=0 imports without publishing: only for the first deploy, while the worker is still
# in internal mode; later it would stop the live schedule.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/stack.sh"
source "$(dirname "${BASH_SOURCE[0]}")/lib/ci-gate.sh"
source "$(dirname "${BASH_SOURCE[0]}")/lib/n8n.sh"

older=0 prod=1 fix=0 dry=0 force=0 ci=1 tests=1 rollback=1 services=()
for a in "$@"; do
  case $a in
    --dry-run) dry=1 ;;
    --force) force=1 ;;
    --fix) fix=1 ;;
    --allow-older) older=1 ;;
    --no-check) prod=0 ;;
    --skip-ci) ci=0 ;;
    --skip-tests) tests=0 ;;
    --no-rollback) rollback=0 ;;
    all) services+=("${BUILT_SERVICES[@]}") ;;
    -*) die "unknown flag $a" ;;
    *) is_built_service "$a" || die "'$a' is not a built service (${BUILT_SERVICES[*]})"; services+=("$a") ;;
  esac
done

# In a dry run every failed check is reported and the preview continues.
gate() { if (( dry )); then printf 'WOULD ABORT: %s\n' "$1"; else ${2:-die} "$1"; fi; }
has() { [[ " ${services[*]} " == *" $1 "* ]]; }
disk_free() { df -Pm "$1" 2>/dev/null | awk 'NR == 2 {print $4}'; }   # MiB

cd "$ROOT"
(( dry )) || deploy_lock

# 1. The images are built from this working tree, so it must be exactly a
#    pushed commit — anything else ships code nobody can find in git.
[[ $(git branch --show-current) == main ]] || gate "not on main"
[[ -z $(git status --porcelain --untracked-files=no) ]] \
  || gate "uncommitted changes would be baked into the image; commit them first"
untracked=$(git ls-files -o --exclude-standard -- frontend backend/src backend/migrations infra)
[[ -z $untracked ]] || gate "untracked files inside the build context: $(tr '\n' ' ' <<<"$untracked")"
timeout --foreground 120 git fetch -q origin main 7>&- || gate "git fetch origin main failed" later   # its gc may outlive us
git merge-base --is-ancestor HEAD origin/main || gate "HEAD $(git rev-parse --short HEAD) is not on origin/main; push first"
rev=$(git rev-parse HEAD)
prev_rev=$(state_get rev)
n8n_before=$(n8n_container_id)
if [[ -n $prev_rev && $prev_rev != "$rev" ]] && (( ! older )) && git cat-file -e "$prev_rev^{commit}" 2>/dev/null \
   && ! git merge-base --is-ancestor "$prev_rev" "$rev"; then
  gate "HEAD ${rev:0:7} does not contain the live rev ${prev_rev:0:7}: this would take production back. git pull first (scripts/rollback.sh goes back; --allow-older deploys it anyway)"
fi

# 2. What changed since the running rev.
compose_changed=0
[[ ! -e $COMPOSE_PREV ]] && diff -q infra/compose.yml "$STACK_DIR/compose.yml" >/dev/null 2>&1 || compose_changed=1
changed= known=0
if [[ -n $prev_rev ]] && git cat-file -e "$prev_rev^{commit}" 2>/dev/null; then
  known=1
  changed=$(git diff --no-renames --name-only "$prev_rev" "$rev")   # a file that moved changes both places
fi
if (( ${#services[@]} == 0 )); then
  [[ -n $prev_rev ]] || die "no $STATE_FILE yet: name the services, e.g. scripts/deploy.sh all"
  (( known )) || die "recorded rev $prev_rev is unknown to this repo; name the services"   # no change at all is a revert
  # What each container really runs decides, not the record alone: a deploy or a rollback that was cut off leaves them
  # apart, and then code nobody has checked would be called live. An image without a rev label: the recorded rev.
  for s in "${BUILT_SERVICES[@]}"; do
    r=$(run_rev "$s")
    if [[ -n $r && -z $(rev_within "$r" "$prev_rev") ]]; then log "$s runs ${r:0:7}, which no deploy recorded: replacing it"; services+=("$s")
    elif ! same_code "$s" "${r:-$prev_rev}" "$rev"; then services+=("$s")
    elif [[ $(run_id "$s") != "$(img_id "blueflare-$s:latest")" ]]; then   # the next compose up would start whatever that is
      log "$s does not run its :latest image, a deploy or rollback was cut off: building it again"; services+=("$s")
    fi
  done
  if [[ $prev_rev == "$rev" ]] && (( ${#services[@]} == 0 && ! compose_changed )); then   # a rollback of images leaves compose.yml
    if ! n8n_up_needed && ! n8n_pending "$n8n_before"; then log "HEAD ${rev:0:7} is already deployed"; exit 0; fi
    log "HEAD ${rev:0:7} is already deployed, its n8n part is not: finishing that"
  fi
fi
n8n_up=$compose_changed
if n8n_up_needed; then n8n_up=1; fi
# `compose up --no-build` below cannot start a service whose image was never built
# (a service new in this compose.yml), so build those too.
if (( compose_changed )); then
  for s in "${BUILT_SERVICES[@]}"; do
    docker image inspect "blueflare-$s:latest" >/dev/null 2>&1 || services+=("$s")
  done
fi
mapfile -t services < <(printf '%s\n' ${services[@]+"${services[@]}"} | awk 'NF && !seen[$0]++')
new_migrations=$(grep '^backend/migrations/' <<<"$changed" || true)
# What the api or worker of this deploy will apply: HEAD's migrations that the live database does not have. When it does
# not say, those that changed.
migrate=
if has api || has worker; then
  if applied=$(docker exec blueflare-postgres sh -c 'psql -X -Atq -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT name FROM schema_migrations"' 2>/dev/null); then
    migrate=$(comm -23 <(git ls-tree --name-only HEAD backend/migrations/ | sed -n 's,.*/\(.*\.sql\)$,\1,p' | sort) <(sort <<<"$applied"))
  else migrate=$new_migrations; fi
fi

log "deploy ${prev_rev:0:7}${prev_rev:+..}${rev:0:7}  services: ${services[*]:-none}  compose.yml changed: $compose_changed"
if [[ -n $new_migrations ]]; then
  log "migrations the api runs at boot — a rollback does NOT undo them:"
  sed 's/^/    /' <<<"$new_migrations"
fi

# 2b. CI gate: the ci.yml run for exactly this commit must have passed on GitHub. It then stands in
#     for the local tests of step 6 (it ran a superset of them on the same SHA). It also runs for a
#     docs-only change or named services on the running rev: the stack sync below can still change
#     production. (HEAD already deployed, n8n included, and no service named has exited in step 2.)
ci_passed=0
if (( ci )); then
  tip=0
  [[ $rev == "$(git rev-parse origin/main)" ]] && tip=1
  if ci_gate "$rev" "$tip" "$dry"; then
    log "$CI_GATE_MSG"
    ci_passed=1
  else
    case $CI_GATE_MSG in
      "cannot read"*|"CI still"*) gate "$CI_GATE_MSG" later ;;   # GitHub's trouble, not a red CI
      *) gate "$CI_GATE_MSG" ;;
    esac
  fi
else
  log "WARNING --skip-ci: deploying ${rev:0:7} without its CI result; the local tests run instead"
fi

# 3. Every live (uncommented) key .env.example defines must already be in the stack .env
#    (apply-env.sh enforces the same). Key names only, never values.
missing=$(comm -23 <(grep -oE '^[A-Z][A-Z_0-9]*=' backend/.env.example | sort -u) \
                   <(grep -oE '^[A-Z][A-Z_0-9]*=' "$STACK_DIR/.env" | sort -u) | tr -d '=' | tr '\n' ' ')
[[ -z $missing ]] || gate "$STACK_DIR/.env lacks keys documented in backend/.env.example: $missing"

if (( ${#services[@]} || compose_changed || n8n_up )); then
  # 4. A build on a starved host is how 09-06 (RAM) and 09-10 (CPU steal) began. So it does not run beside the heavy
  #    tests of scripts/verify.sh either; a repair does not wait for them.
  if (( ${#services[@]} && ! dry && ! force && ! fix )); then
    exec 9>>"${BF_TEST_HEAVY_LOCK:-/tmp/bf-test-heavy.lock}" || die "cannot open the lock of the heavy tests; nothing was changed"
    if ! flock -n 9; then
      log "heavy tests are running: waiting up to ${DEPLOY_HEAVY_SECONDS:=300} s for them"
      flock -w "$DEPLOY_HEAVY_SECONDS" 9 || later "heavy tests are still running after $DEPLOY_HEAVY_SECONDS s; nothing was changed"
    fi
  fi
  if (( ${#services[@]} )); then
    # backend/src/opsSignals.js alerts below the same 4 GiB.
    disk=$(disk_free "$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)" || disk_free /)
    log "host: $disk MiB of disk left (need 4096)"
    if (( disk < 4096 && ! force )); then
      gate "only $disk MiB of disk left, a build needs 4096; free some, or rerun with --force" later
    fi
  fi
  mem_avail=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo)
  need=700; if has frontend; then need=1500; fi
  if [[ -z $n8n_before ]]; then need=$((need + 700)); fi  # its first start adds ~550 MiB
  read -r _ u1 n1 s1 i1 w1 q1 sq1 st1 _ </proc/stat; sleep 3
  read -r _ u2 n2 s2 i2 w2 q2 sq2 st2 _ </proc/stat
  total=$(( (u2 + n2 + s2 + i2 + w2 + q2 + sq2 + st2) - (u1 + n1 + s1 + i1 + w1 + q1 + sq1 + st1) ))
  steal=$(( total > 0 ? 100 * (st2 - st1) / total : 0 ))
  log "host: MemAvailable ${mem_avail} MiB (need ${need}), CPU steal ${steal}% over 3s"
  if (( (mem_avail < need || steal > 40) && ! force )); then
    gate "host under pressure; wait, or rerun with --force" later
  fi

  # 5. The gate below cannot tell a bad deploy from a fault that was already there.
  code=$(http_code http://127.0.0.1:3200/api/health)
  if [[ $code != 200 ]] && (( ! force && ! fix )); then
    gate "api/health is already $code (prod-health skill). If this deploy is the fix: --fix, on GitHub Run workflow" later
  fi
fi

# A workflow lists the phases of HEAD's worker, so it is only for that worker.
n8n_fits_worker() { has worker || n8n_worker_is_head; }
N8N_MISFIT="WARNING the worker does not run HEAD's code: n8n workflows not imported. Deploy it: scripts/deploy.sh worker"

if (( dry )); then
  if [[ -n $migrate ]]; then log "WOULD DUMP the database before anything changes, for $(paste -sd ' ' <<<"$migrate")"; fi
  log "sync preview:"
  infra/scripts/sync-stack.sh --dry-run | grep '^WOULD' || echo "    stack files already current"
  if (( n8n_up )); then log "WOULD PULL the n8n image if missing (before the sync) and run compose up n8n (after the health gate)"; fi
  if (( n8n_up )) || n8n_pending "$n8n_before"; then
    if n8n_fits_worker; then
      log "n8n workflows, last (skipped when n8n is neither changed nor recreated):"
      n8n_plan | sed 's/^/WOULD RUN n8n /'
    else
      log "$N8N_MISFIT"
    fi
  fi
  if has frontend; then cf_purge_reminder dry; fi
  exit 0
fi

# 6. Fast tests, only without a CI pass (--skip-ci). The image build runs next build, so it is not
#    repeated here.
if (( ci_passed )); then
  log "tests: covered by the CI run above"
elif (( tests )); then
  if has api || has worker; then
    log "backend: node --test"
    (cd backend && node --test) >/tmp/blueflare-deploy-backend.log 2>&1 \
      || { tail -n 30 /tmp/blueflare-deploy-backend.log; die "backend tests failed"; }
  fi
  if has frontend; then
    log "frontend: vitest"
    (cd frontend && npx vitest run) >/tmp/blueflare-deploy-vitest.log 2>&1 \
      || { tail -n 30 /tmp/blueflare-deploy-vitest.log; die "vitest failed"; }
  fi
fi
if (( compose_changed )); then
  BLUEFLARE_ENV_FILE="$ROOT/backend/.env.example" docker compose --env-file "$ROOT/backend/.env.example" -f infra/compose.yml config --quiet \
    || die "infra/compose.yml does not validate"
fi

# 6b. What already fails is not this deploy's fault: only a check that gets worse rolls back.
before=$STACK_DIR/.check-before.json after=$STACK_DIR/.check-after.json
if (( prod && (${#services[@]} || compose_changed) )); then
  log "production check, before"
  prod_check "$before" || later "the production check could not run"
fi

# 6c. An image goes back, a migration does not: dump the database first. The backup service prunes only its own names, and
#     of these the three newest stay. The temporary name is always the same, so a run that is cut off leaves one file at most.
dump_database() {
  local dir=$STACK_DIR/backups/postgres name tmp size free old
  name=pre-migration-$(date -u +%Y%m%dT%H%M%SZ)-${rev:0:7}.dump tmp=$dir/pre-migration.tmp
  mkdir -p "$dir" || die "cannot write into $dir; nothing was changed"
  size=$(docker exec blueflare-postgres sh -c 'psql -X -Atq -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT pg_database_size(current_database()) / 1048576"') \
    || die "the database does not answer, so it cannot be dumped before the migration; nothing was changed"
  free=$(disk_free "$dir" || true)
  # Compressed it takes about a fifth of that; the migration needs room too.
  (( free > size )) || die "only $free MiB of disk left to dump a database of $size MiB before the migration; nothing was changed"
  if ! (umask 077; rm -f "$tmp"; timeout 900 docker exec blueflare-postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' >"$tmp"); then
    rm -f "$tmp"; die "pg_dump failed before the migration; nothing was changed"
  fi
  if ! docker exec -i blueflare-postgres pg_restore --list <"$tmp" >/dev/null; then
    rm -f "$tmp"; die "the dump before the migration cannot be read back; nothing was changed"
  fi
  mv "$tmp" "$dir/$name"
  log "dumped the database to $dir/$name ($(du -h "$dir/$name" | cut -f1))"
  for old in $(ls "$dir" | grep -xE 'pre-migration-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{7}\.dump' | sort -r | tail -n +4); do rm -f "$dir/$old"; done
}

# 7. Stack files first, so the build and the recreate read the new compose.yml. The n8n image even
#    before that, by the repo's compose.yml and the stack's .env: when the registry fails, the stack is
#    as it was and the next deploy still sees the change. The dump comes between the two: a registry that is down has
#    autodeploy try again every minute, and each try would push out an older dump.
if (( n8n_up )); then
  compose --project-directory "$STACK_DIR" -f "$ROOT/infra/compose.yml" pull --quiet --policy missing n8n \
    || later "pulling the n8n image failed; nothing was changed"
fi
if [[ -n $migrate ]]; then dump_database; fi
if (( n8n_up )); then touch "$N8N_RECONCILE_FILE"; fi
if (( compose_changed )) && [[ ! -e $COMPOSE_PREV && -e $STACK_DIR/compose.yml ]]; then cp -p "$STACK_DIR/compose.yml" "$COMPOSE_PREV"; fi
compose_back() { if [[ -e $COMPOSE_PREV ]]; then mv -f "$COMPOSE_PREV" "$STACK_DIR/compose.yml"; fi; }
sync_out=$(BLUEFLARE_DEPLOY_LOCKED=1 infra/scripts/sync-stack.sh)
log "synced $(grep -c '^synced:' <<<"$sync_out") stack files"

# The last step of every successful deploy, after .last-deploy names the new rev: the services are fine
# whatever n8n does, so a failure here fails the script but rolls nothing back.
sync_n8n() {
  local up_failed=0
  if (( n8n_up )); then
    log "n8n: compose up"
    if compose up -d --no-build n8n; then rm -f "$N8N_RECONCILE_FILE"; else up_failed=1; fi
  fi
  if (( ! up_failed )); then
    n8n_pending "$n8n_before" || return 0
    if ! n8n_fits_worker; then log "$N8N_MISFIT"; return 0; fi
    log "importing the n8n workflows"
    n8n_import && return 0
  fi
  {
    printf 'the services of %s are deployed, but its n8n workflows are not. Fix n8n, then run scripts/deploy.sh again, or by hand:\n' "${rev:0:7}"
    if (( up_failed )); then printf '    (cd %s && docker compose up -d --no-build n8n)\n' "$STACK_DIR"; fi
    n8n_by_hand
    printf 'until then, to keep an old workflow from driving this worker (it then runs its own cycles):\n'
    n8n_unpublish_by_hand
  } >&2
  die "n8n $( (( up_failed )) && echo 'did not start' || echo 'import failed') (the next scripts/deploy.sh tries again, also on this HEAD)"
}

# Finishing the n8n part of a rev that is already recorded must not replace what rollback.sh reads there.
record_deploy() {
  rm -f "$COMPOSE_PREV"
  if (( ${#services[@]} == 0 )) && [[ $prev_rev == "$rev" ]]; then return 0; fi
  state_write "$rev" "$prev_rev" ${services[@]+"${services[@]}"}
  rm -f "$HOLD_FILE"
  for s in "${BUILT_SERVICES[@]}"; do docker rmi "blueflare-$s:undone" >/dev/null 2>&1 || true; done   # what a rollback before this took off
}

if (( ${#services[@]} == 0 && ! compose_changed )); then
  record_deploy
  log "no image changes; ${rev:0:7} is recorded as deployed"
  sync_n8n
  exit 0
fi

# 8. Build while the old containers keep serving. What they run is held as :running (an image without a tag is gone,
#    even while a container runs it) and becomes :prev, the rollback target, only once the build is done. A build
#    that fails, or half of it, puts :latest back and leaves :prev as it was.
if (( ${#services[@]} )); then
  tag=prev
  for s in "${services[@]}"; do
    image=$(rollback_image "$s")
    if [[ -n $image ]]; then docker tag "$image" "blueflare-$s:running"; fi
  done
  log "building ${services[*]}"
  # BLUEFLARE_REV becomes each image's org.opencontainers.image.revision label (rollback.sh reads it).
  compose build --build-arg BLUEFLARE_REV="$rev" "${services[@]}" || tag=latest
  exec 9>&-   # the heavy tests may go on
  for s in "${services[@]}"; do
    if [[ -z $(img_id "blueflare-$s:running") ]]; then continue; fi   # its first build
    docker tag "blueflare-$s:running" "blueflare-$s:$tag"
    docker rmi "blueflare-$s:running" >/dev/null || true
  done
  if [[ $tag == latest ]]; then compose_back; die "build failed; nothing was recreated"; fi
fi

# 9. Recreate. A compose.yml change may touch any service, so reconcile all (image-cache-init comes with
#    the api) but n8n, which must not decide about the others: sync_n8n starts it after the gate.
#    A failure here (e.g. a new api image that never turns healthy fails frontend's
#    depends_on) must reach the rollback below, not end the script under `set -e`.
if (( compose_changed )) || has worker; then wait_cycle_end; fi
check=(${services[@]+"${services[@]}"})
ok=1
if (( compose_changed )); then
  log "compose.yml changed: reconciling every service"
  check=(postgres valkey api worker frontend backup)
  compose up -d --no-build "${check[@]}" || { log "compose up failed"; ok=0; }
fi
if (( ${#services[@]} )); then recreate "${services[@]}" || { log "recreate failed"; ok=0; }; fi
# Before the wait: until then the new api answers with what the old one cached, and the new frontend would keep that.
if (( ok )) && [[ " ${check[*]} " == *" api "* ]]; then new_cache_version; fi

# 10. Health gate (skipped when step 9 already failed: roll back at once).
if (( ok )); then
  log "waiting for health"
  for s in "${check[@]}"; do wait_healthy "$s" || ok=0; done
fi
if (( ok )); then log "smoke"; smoke || ok=0; fi
if (( ok && prod )); then
  log "production check, after"
  # It ran before the deploy, so a check that cannot run now counts against the new version.
  if ! prod_check "$after" || ! worse=$(prod_failing "$before" "$after"); then worse="bộ kiểm production không chạy được"; fi
  if [[ -n $worse ]]; then ok=0; echo "REGRESSED: $worse"
  elif still=$(prod_failing "$after") && [[ -n $still ]]; then echo "STILL FAILING: $still"; fi
fi

if (( ! ok )); then
  status=1
  if (( rollback )); then
    hold "$rev"
    if (( ${#services[@]} )); then
      log "health gate failed — putting ${services[*]} back on their previous images"
      undo_images "${services[@]}"
    fi
    if (( compose_changed )); then
      log "health gate failed — putting compose.yml back"
      compose_back
      compose up -d --no-build "${check[@]}" || log "compose up failed during the rollback"
    fi
    if (( ${#services[@]} )); then
      recreate "${services[@]}" || log "recreate failed during the rollback: not every service is back on its previous image"
    fi
    if [[ " ${check[*]} " == *" api "* ]]; then new_cache_version; fi
    for s in "${check[@]}"; do wait_healthy "$s" || true; done
    status=10
    if ! smoke || { (( prod )) && { ! prod_check "$after" || ! worse=$(prod_failing "$before" "$after") || [[ -n $worse ]]; }; }; then
      status=11
      log "still failing after the rollback: the fault is not only this change (run the prod-health skill)"
    fi
    if has frontend; then cf_purge_reminder; fi
  fi
  printf 'ABORT: deploy of %s failed its health gate; %s still names %s\n' "${rev:0:7}" "$STATE_FILE" "${prev_rev:0:7}" >&2
  exit "$status"
fi

record_deploy
if has frontend; then cf_purge_reminder; fi
docker image prune -f --filter label=com.docker.compose.project=blueflare >/dev/null || true
sync_n8n
log "deployed ${rev:0:7}: ${services[*]:-no image changes}"
