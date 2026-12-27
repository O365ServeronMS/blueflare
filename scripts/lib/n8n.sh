# shellcheck shell=bash
# The n8n workflows (infra/n8n/workflows) in the live n8n, for scripts/deploy.sh, scripts/rollback.sh
# and scripts/n8n-cli.sh. Sourced after stack.sh, not run.
#
# A workflow lists the worker's phases, so it must match the worker that runs: import it only once the
# new worker has passed its health gate, and do not leave it published against another phase list: every
# n8n cycle is then aborted halfway, and the worker runs a full one of its own only in between.
# `n8n import:workflow` always deactivates, so a publish follows each import.

N8N_WORKFLOW_DIR=infra/n8n/workflows
# `<hash of the workflow files last imported> <n8n volume they went into>`. Written only after a complete
# import (and publish), so a failed one is repeated by the next deploy even though .last-deploy already
# names the new rev.
N8N_STATE_FILE=$STACK_DIR/.n8n-workflows
# Exists while the n8n container still has to be reconciled with the stack's compose.yml: a deploy
# synced a new one and has not got as far as a successful `compose up n8n`.
N8N_RECONCILE_FILE=$STACK_DIR/.n8n-reconcile

N8N_CONTAINER=${N8N_CONTAINER:-blueflare-n8n}

n8n_container_id() { docker inspect --format '{{.Id}}' "$N8N_CONTAINER" 2>/dev/null || true; }
n8n_running() { [[ $(docker inspect --format '{{.State.Running}}' "$N8N_CONTAINER" 2>/dev/null) == true ]]; }

# n8n_cli <n8n arguments>: the n8n CLI on the running n8n's own volumes, in a one-off container. Not
# `docker exec`: the CLI is a second full n8n process, and next to a freshly started one it exceeds the
# 768m limit and takes n8n down with it (exit 137, scripts/n8n-smoke.sh 2026-12-22). The running n8n
# picks a publish or unpublish up from its database.
n8n_cli() {
  docker run --rm --network none --memory 768m --memory-swap 768m --cpus 1 --volumes-from "$N8N_CONTAINER" \
    "$(docker inspect --format '{{.Config.Image}}' "$N8N_CONTAINER")" "$@"
}
n8n_workflow_files() { (cd "$ROOT" && ls "$N8N_WORKFLOW_DIR"/*.json); }
n8n_workflow_id() { jq -er .id "$ROOT/$1"; }
n8n_hash() { (cd "$ROOT" && LC_ALL=C && sha256sum "$N8N_WORKFLOW_DIR"/*.json | sha256sum | cut -d' ' -f1); }
# n8n_hash_at <rev>: the same hash for the workflow files committed at <rev>.
n8n_hash_at() {
  local f
  for f in $(git -C "$ROOT" ls-tree --name-only "$1" "$N8N_WORKFLOW_DIR/" 2>/dev/null | grep '\.json$'); do
    printf '%s  %s\n' "$(git -C "$ROOT" show "$1:$f" | sha256sum | cut -d' ' -f1)" "$f"
  done | sha256sum | cut -d' ' -f1
}
n8n_worker_mode() { docker exec blueflare-worker printenv WORKER_ORCHESTRATOR 2>/dev/null || echo internal; }

# worker_open_phase: the phase the worker's open sync cycle is at, empty when none is open. Fails when the
# worker does not answer. The token stays inside the container.
worker_open_phase() {
  docker exec blueflare-worker node -e 'const { WORKER_CONTROL_HOST: host, WORKER_CONTROL_PORT: port = 3300, WORKER_CONTROL_TOKEN: token } = process.env; fetch(`http://${host}:${port}/internal/worker/status`, { headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(5000) }).then((r) => r.json()).then(({ open }) => console.log(open ? open.nextPhase ?? "end" : ""))' 2>/dev/null
}

# wait_cycle_end [timeout-seconds]: before the worker is replaced. That would cut an open cycle off: a red
# n8n execution, and its remaining phases not run. Bounded, and never a reason to fail the deploy.
wait_cycle_end() {
  local limit=${1:-300} deadline phase waiting=0
  deadline=$((SECONDS + limit))
  [[ $(n8n_worker_mode) == n8n ]] || return 0
  while phase=$(worker_open_phase); do
    [[ -n $phase ]] || return 0
    if (( SECONDS >= deadline )); then
      log "WARNING the cycle is still open (at $phase) after $limit s: replacing the worker cuts it off"
      return 0
    fi
    if (( ! waiting )); then log "a sync cycle is open (at $phase): waiting up to $limit s for its end"; waiting=1; fi
    sleep 3
  done
  log "WARNING the worker does not say whether a cycle is open: not waiting"
}

# n8n_volume: name and creation time of the volume with n8n's database. A volume created again by hand
# has the same name but holds no workflow.
n8n_volume() {
  local name
  name=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/home/node/.n8n"}}{{.Name}}{{end}}{{end}}' "$N8N_CONTAINER" 2>/dev/null || true)
  if [[ -n $name ]]; then docker volume inspect --format '{{.Name}}@{{.CreatedAt}}' "$name" 2>/dev/null || true; fi
}
n8n_state() { printf '%s %s\n' "$(n8n_hash)" "$(n8n_volume)"; }

# n8n_pending <container id before the deploy>: do the workflows need an import? Yes when the files or
# the volume differ from the last import, or the container is a new one.
n8n_pending() {
  [[ $(cat "$N8N_STATE_FILE" 2>/dev/null) != "$(n8n_state)" || $(n8n_container_id) != "$1" ]]
}

# n8n_up_needed: does the container have to be created or reconciled, whatever this deploy changes?
n8n_up_needed() { [[ -e $N8N_RECONCILE_FILE || -z $(n8n_container_id) ]]; }

# n8n_worker_is_head: is the worker built from HEAD's backend/src, and so has HEAD's phases? Both the
# image its container runs and :latest, which the next recreate starts, must be: a deploy cut off after
# its build leaves only :latest there. No after a rollback, or when a deploy named other services. An
# image without a rev label: no.
n8n_worker_is_head() {
  local image rev
  for image in "$(docker inspect --format '{{.Image}}' blueflare-worker 2>/dev/null || true)" blueflare-worker:latest; do
    rev=$(img_rev "$image")
    [[ -n $rev ]] && git -C "$ROOT" diff --quiet "$rev" HEAD -- backend/src 2>/dev/null || return 1
  done
}

# n8n_plan: what n8n_import will do, one line per command.
n8n_plan() {
  local f
  for f in $(n8n_workflow_files); do
    printf 'import:workflow --input=/workflows/%s\n' "$(basename "$f")"
    if [[ ${DEPLOY_N8N_PUBLISH:-1} != 0 ]]; then printf 'publish:workflow --id=%s\n' "$(n8n_workflow_id "$f")"; fi
  done
}

# n8n_import: import every workflow of the stack copy (sync-stack.sh ran) and publish it, unless
# DEPLOY_N8N_PUBLISH=0. Returns 1 on any failure, with the state file gone.
n8n_import() {
  local cmd out mode
  if ! n8n_running; then
    log "WARNING n8n is not running: workflows not imported; the next deploy that finds it running does it"
    return 0
  fi
  mode=$(n8n_worker_mode)
  if [[ ${DEPLOY_N8N_PUBLISH:-1} == 0 && $mode == n8n ]]; then
    log "WARNING DEPLOY_N8N_PUBLISH=0 with the worker in n8n mode: this stops the live schedule; the worker falls back to its own cycles"
  elif [[ ${DEPLOY_N8N_PUBLISH:-1} != 0 && $mode != n8n ]]; then
    log "WARNING publishing while WORKER_ORCHESTRATOR=$mode: every scheduled run fails until it is n8n (DEPLOY_N8N_PUBLISH=0 imports only)"
  fi
  rm -f "$N8N_STATE_FILE"
  wait_healthy n8n || return 1
  while IFS= read -r cmd; do
    log "  n8n $cmd"
    # shellcheck disable=SC2086 # the plan's words are the arguments; file names and ids hold no spaces
    if ! out=$(n8n_cli $cmd 2>&1 </dev/null); then
      tail -n 10 <<<"$out"
      return 1
    fi
    # A policy violation skips the file with a warning and exit 0.
    if [[ $cmd == import:workflow* && $out != *"Successfully imported 1 workflow"* ]]; then
      tail -n 10 <<<"$out"
      return 1
    fi
  done < <(n8n_plan)
  n8n_state >"$N8N_STATE_FILE"
}

# n8n_by_hand: the commands a failed import leaves to the operator.
n8n_by_hand() { n8n_plan | sed 's/^/    scripts\/n8n-cli.sh /'; }
n8n_unpublish_by_hand() {
  local f
  for f in $(n8n_workflow_files); do printf '    scripts/n8n-cli.sh unpublish:workflow --id=%s\n' "$(n8n_workflow_id "$f")"; done
}

# n8n_after_worker_rollback <rev the worker now runs, or empty>: a workflow imported for another phase
# list must not keep driving this worker. Unpublish it; the worker then runs its own cycles after two
# intervals, and the next deploy imports and publishes again. Never fails the rollback.
n8n_after_worker_rollback() {
  local rev=$1 f id
  n8n_running && [[ -e $N8N_STATE_FILE ]] || return 0
  if [[ -n $rev && $(n8n_hash_at "$rev") == "$(cut -d' ' -f1 "$N8N_STATE_FILE")" ]]; then return 0; fi
  log "the imported n8n workflows are not the ones of the worker's rev ${rev:0:7}: unpublishing them"
  for f in $(n8n_workflow_files); do
    id=$(n8n_workflow_id "$f")
    if n8n_cli unpublish:workflow --id="$id" >/dev/null 2>&1 </dev/null; then
      log "  $id unpublished: the worker runs its own cycles until the next deploy imports it again"
    else
      log "  ACTION (by hand): scripts/n8n-cli.sh unpublish:workflow --id=$id"
    fi
  done
  rm -f "$N8N_STATE_FILE"
  log "  if you roll the worker forward again, import by hand:"
  n8n_by_hand
}
