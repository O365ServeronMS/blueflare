#!/usr/bin/env bash
# Put services back on the images they ran before the last deploy, then run the
# same health gate as scripts/deploy.sh. The swap is symmetric: running it a
# second time rolls forward again.
#
#   scripts/rollback.sh [--dry-run] [--to <tag>] [service...]
#
# --to <tag> goes back to the images tagged for a release (blueflare-<service>:v5.0.0), all
# built services unless named; what runs now becomes :prev, replacing the :prev of the last deploy.
# With no service names, rolls back what $STACK_DIR/.last-deploy says the last
# deploy rebuilt. Only images move: stack files synced from infra/ and any
# migration the API already ran stay as they are. When the worker goes back to a rev
# with other n8n workflows, those imported are unpublished (scripts/lib/n8n.sh).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/stack.sh"
source "$(dirname "${BASH_SOURCE[0]}")/lib/n8n.sh"

dry=0 to='' services=()
while (( $# )); do
  case $1 in
    --dry-run) dry=1 ;;
    --to)
      to=${2:-}
      [[ $to =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ && ! $to =~ ^(latest|prev|swap)$ ]] || die "--to needs a release tag, e.g. --to v5.0.0"
      shift ;;
    -*) die "unknown flag $1" ;;
    *) is_built_service "$1" || die "'$1' is not a built service (${BUILT_SERVICES[*]})"; services+=("$1") ;;
  esac
  shift
done
if (( ${#services[@]} == 0 )); then
  if [[ -n $to ]]; then services=("${BUILT_SERVICES[@]}"); else read -ra services <<<"$(state_get services)"; fi
fi
(( ${#services[@]} )) || die "nothing to roll back: name the services ($STATE_FILE records no image change)"

# Every tag is checked before any image moves: a release is all of its services or nothing.
if [[ -n $to ]]; then
  missing=()
  for s in "${services[@]}"; do [[ -n $(img_id "blueflare-$s:$to") ]] || missing+=("blueflare-$s:$to"); done
  (( ${#missing[@]} == 0 )) || die "no such image: ${missing[*]} (nothing was changed)"
fi

from=${to:-prev}
rev=$(state_get rev) prev=$(state_get prev_rev)
if [[ -n $rev ]]; then log "running rev ${rev:0:7}, previous ${prev:0:7}"; else log "no $STATE_FILE: running rev unknown"; fi
for s in "${services[@]}"; do
  p=$(img_id "blueflare-$s:$from")
  if [[ -n $p ]]; then
    r=$(img_rev "blueflare-$s:$from")
    p="$p (built $(docker image inspect --format '{{.Created}}' "blueflare-$s:$from" | cut -c1-16)${r:+ from ${r:0:7}})"
  else
    p="missing — nothing to roll back to"
  fi
  printf '  %-9s container %-12s :latest %-12s :%s %s\n' "$s" \
    "$(docker inspect --format '{{.Image}}' "blueflare-$s" 2>/dev/null | cut -c8-19)" \
    "$(img_id "blueflare-$s:latest")" "$from" "$p"
done
has_frontend=0
for s in "${services[@]}"; do [[ $s == frontend ]] && has_frontend=1; done
if (( dry )); then
  if (( has_frontend )); then cf_purge_reminder dry; fi
  exit 0
fi

# A release: what runs becomes :prev, the release :latest. Every step can run again, so the same command
# finishes one that was cut off: a service is done only when its container runs the release too.
if [[ -n $to ]]; then
  moved=()
  for s in "${services[@]}"; do
    want=$(img_id "blueflare-$s:$to")
    if [[ $(img_id "blueflare-$s:latest") != "$want" ]]; then
      docker tag "$(rollback_image "$s")" "blueflare-$s:prev"
      docker tag "blueflare-$s:$to" "blueflare-$s:latest"
    elif [[ $(docker inspect --format '{{.Image}}' "blueflare-$s" 2>/dev/null | cut -c8-19) == "$want" ]]; then
      log "  $s: already on $to"
      [[ $s != frontend ]] || has_frontend=0
      continue
    fi
    moved+=("$s")
  done
  (( ${#moved[@]} )) || { log "nothing to do"; exit 0; }
  services=("${moved[@]}")
fi

worker_swaps=0
for s in "${services[@]}"; do
  if [[ $s == worker && -n $(img_id blueflare-worker:prev) ]]; then worker_swaps=1; fi
done
log "rolling back ${services[*]}"
[[ -n $to ]] || swap_images "${services[@]}"
ok=1
recreate "${services[@]}" || { log "recreate failed"; ok=0; }

if (( ok )); then
  for s in "${services[@]}"; do wait_healthy "$s" || ok=0; done
fi
if (( ok )); then log "smoke"; smoke || ok=0; fi
# Also after a failed gate: the worker is on the other image either way.
if (( worker_swaps )); then n8n_after_worker_rollback "$(img_rev blueflare-worker:latest)"; fi
(( ok )) || die "rollback failed its health gate; the fault is probably not the deploy (run the prod-health skill). To roll forward again: scripts/rollback.sh ${services[*]}"

if (( has_frontend )); then cf_purge_reminder; fi
# The rev that now runs is read off the images. $STATE_FILE's prev_rev is right only after a
# deploy that passed: after one that failed its gate, the state still names the code that ran
# before it, and :prev holds exactly that code (2026-12-18).
now=() away=()
for s in "${services[@]}"; do
  now+=("$(img_rev "blueflare-$s:latest")")
  away+=("$(img_rev "blueflare-$s:prev")")
done
now_rev=$(oldest_rev "${now[@]}")
if [[ -n $now_rev ]]; then
  away_rev=$(oldest_rev "${away[@]}")
  state_write "$now_rev" "${away_rev:-$rev}" "${services[@]}"
  log "rolled back ${services[*]}; running rev is now ${now_rev:0:7} (image labels)"
elif [[ -r $STATE_FILE ]]; then
  state_write "$prev" "$rev" "${services[@]}"
  log "rolled back ${services[*]}; running rev is now ${prev:0:7} (from $STATE_FILE: an image has no rev label)"
else
  log "rolled back ${services[*]}; running rev unknown (no rev labels, no $STATE_FILE)"
fi
