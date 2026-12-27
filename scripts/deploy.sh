#!/usr/bin/env bash
# Deploy the committed HEAD to the live stack: build only the services the
# change touches, recreate them, wait for health, smoke-test, and put the
# previous images back if that gate fails.
#
#   scripts/deploy.sh [--dry-run] [--force] [--skip-ci] [--skip-tests] [--no-rollback] [service...|all]
#
# With no service names, they come from `git diff <deployed rev>..HEAD`, the
# rev recorded in $STACK_DIR/.last-deploy. The first deploy has no record, so
# name the services (`all` = every built service).
#
#   --dry-run      print the plan, every check and the sync preview; change nothing
#   --force        deploy despite CPU steal, low RAM, or an already-unhealthy API
#   --skip-ci      do not wait for the GitHub CI result of HEAD; run node --test / vitest here instead
#   --skip-tests   skip node --test / vitest (the image build still runs next build)
#   --no-rollback  leave the new containers running when the health gate fails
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

dry=0 force=0 ci=1 tests=1 rollback=1 services=()
for a in "$@"; do
  case $a in
    --dry-run) dry=1 ;;
    --force) force=1 ;;
    --skip-ci) ci=0 ;;
    --skip-tests) tests=0 ;;
    --no-rollback) rollback=0 ;;
    all) services+=("${BUILT_SERVICES[@]}") ;;
    -*) die "unknown flag $a" ;;
    *) is_built_service "$a" || die "'$a' is not a built service (${BUILT_SERVICES[*]})"; services+=("$a") ;;
  esac
done

# In a dry run every failed check is reported and the preview continues.
gate() { if (( dry )); then printf 'WOULD ABORT: %s\n' "$1"; else die "$1"; fi; }
has() { [[ " ${services[*]} " == *" $1 "* ]]; }

cd "$ROOT"

# 1. The images are built from this working tree, so it must be exactly a
#    pushed commit — anything else ships code nobody can find in git.
[[ $(git branch --show-current) == main ]] || gate "not on main"
[[ -z $(git status --porcelain --untracked-files=no) ]] \
  || gate "uncommitted changes would be baked into the image; commit them first"
untracked=$(git ls-files -o --exclude-standard -- frontend backend/src backend/migrations infra)
[[ -z $untracked ]] || gate "untracked files inside the build context: $(tr '\n' ' ' <<<"$untracked")"
git fetch -q origin main || gate "git fetch origin main failed"
git merge-base --is-ancestor HEAD origin/main || gate "HEAD $(git rev-parse --short HEAD) is not on origin/main; push first"
rev=$(git rev-parse HEAD)
prev_rev=$(state_get rev)
n8n_before=$(n8n_container_id)

# 2. What changed since the running rev.
changed=
if [[ -n $prev_rev ]] && git cat-file -e "$prev_rev^{commit}" 2>/dev/null; then
  changed=$(git diff --name-only "$prev_rev" "$rev")
fi
if (( ${#services[@]} == 0 )); then
  [[ -n $prev_rev ]] || die "no $STATE_FILE yet: name the services, e.g. scripts/deploy.sh all"
  [[ -n $changed || $prev_rev == "$rev" ]] || die "recorded rev $prev_rev is unknown to this repo; name the services"
  if [[ $prev_rev == "$rev" ]]; then
    if ! n8n_up_needed && ! n8n_pending "$n8n_before"; then log "HEAD ${rev:0:7} is already deployed"; exit 0; fi
    log "HEAD ${rev:0:7} is already deployed, its n8n part is not: finishing that"
  fi
  if grep -Eq '^frontend/' <<<"$changed"; then
    services+=(frontend)
  fi
  if grep -Eq '^backend/(src/|migrations/|package(-lock)?\.json$|Dockerfile$|\.dockerignore$)' <<<"$changed"; then
    services+=(api worker)
  fi
  if grep -q '^infra/backup/' <<<"$changed"; then services+=(backup); fi
fi
compose_changed=0
diff -q infra/compose.yml "$STACK_DIR/compose.yml" >/dev/null 2>&1 || compose_changed=1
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
    gate "$CI_GATE_MSG"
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
  # 4. A build on a starved host is how 09-06 (RAM) and 09-10 (CPU steal) began.
  mem_avail=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo)
  need=700; if has frontend; then need=1500; fi
  if [[ -z $n8n_before ]]; then need=$((need + 700)); fi  # its first start adds ~550 MiB
  read -r _ u1 n1 s1 i1 w1 q1 sq1 st1 _ </proc/stat; sleep 3
  read -r _ u2 n2 s2 i2 w2 q2 sq2 st2 _ </proc/stat
  total=$(( (u2 + n2 + s2 + i2 + w2 + q2 + sq2 + st2) - (u1 + n1 + s1 + i1 + w1 + q1 + sq1 + st1) ))
  steal=$(( total > 0 ? 100 * (st2 - st1) / total : 0 ))
  log "host: MemAvailable ${mem_avail} MiB (need ${need}), CPU steal ${steal}% over 3s"
  if (( (mem_avail < need || steal > 40) && ! force )); then
    gate "host under pressure; wait, or rerun with --force"
  fi

  # 5. The gate below cannot tell a bad deploy from a fault that was already there.
  code=$(http_code http://127.0.0.1:3200/api/health)
  if [[ $code != 200 ]] && (( ! force )); then
    gate "api/health is already $code before deploying; run the prod-health skill first, or --force if this deploy is the fix"
  fi
fi

# A workflow lists the phases of HEAD's worker, so it is only for that worker.
n8n_fits_worker() { has worker || n8n_worker_is_head; }
N8N_MISFIT="WARNING the worker does not run HEAD's code: n8n workflows not imported. Deploy it: scripts/deploy.sh worker"

if (( dry )); then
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

# 7. Stack files first, so the build and the recreate read the new compose.yml. The n8n image even
#    before that, by the repo's compose.yml and the stack's .env: when the registry fails, the stack is
#    as it was and the next deploy still sees the change.
if (( n8n_up )); then
  compose --project-directory "$STACK_DIR" -f "$ROOT/infra/compose.yml" pull --quiet --policy missing n8n \
    || die "pulling the n8n image failed; nothing was changed"
  touch "$N8N_RECONCILE_FILE"
fi
sync_out=$(infra/scripts/sync-stack.sh)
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
  if (( ${#services[@]} == 0 )) && [[ $prev_rev == "$rev" ]]; then return 0; fi
  state_write "$rev" "$prev_rev" ${services[@]+"${services[@]}"}
}

if (( ${#services[@]} == 0 && ! compose_changed )); then
  record_deploy
  log "no image changes; ${rev:0:7} is recorded as deployed"
  sync_n8n
  exit 0
fi

# 8. Build while the old containers keep serving. :prev is the rollback target.
if (( ${#services[@]} )); then
  for s in "${services[@]}"; do
    back=$(rollback_image "$s")
    if [[ -n $back ]]; then docker tag "$back" "blueflare-$s:prev"; fi
  done
  log "building ${services[*]}"
  # BLUEFLARE_REV becomes each image's org.opencontainers.image.revision label (rollback.sh reads it).
  compose build --build-arg BLUEFLARE_REV="$rev" "${services[@]}" || die "build failed; nothing was recreated"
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

# 10. Health gate (skipped when step 9 already failed: roll back at once).
if (( ok )); then
  log "waiting for health"
  for s in "${check[@]}"; do wait_healthy "$s" || ok=0; done
fi
if (( ok )); then log "smoke"; smoke || ok=0; fi

if (( ! ok )); then
  if (( rollback && ${#services[@]} )); then
    log "health gate failed — putting ${services[*]} back on their previous images"
    swap_images "${services[@]}"
    recreate "${services[@]}" || log "recreate failed during the rollback: not every service is back on its previous image"
    for s in "${services[@]}"; do wait_healthy "$s" || true; done
    smoke || log "still failing after the rollback: the fault is not only this change (run the prod-health skill)"
    (( compose_changed )) && log "compose.yml stays at the new version; revert that commit and deploy to undo it"
    if has frontend; then cf_purge_reminder; fi
  fi
  die "deploy of ${rev:0:7} failed its health gate; $STATE_FILE still names ${prev_rev:0:7}"
fi

record_deploy
if has frontend; then cf_purge_reminder; fi
docker image prune -f --filter label=com.docker.compose.project=blueflare >/dev/null || true
sync_n8n
log "deployed ${rev:0:7}: ${services[*]:-no image changes}"
