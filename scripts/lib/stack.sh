# Shared helpers for scripts/deploy.sh and scripts/rollback.sh. Sourced, not run.
#
# The stack runs from $STACK_DIR (ADR-001) and builds straight from this repo
# through BLUEFLARE_SRC, so every compose call happens from the stack directory.

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
STACK_DIR=${BLUEFLARE_STACK_DIR:-/opt/stacks/blueflare}
# rev / prev_rev / services / at of the code that is running. Written only after
# a deploy or rollback passes its health gate, so it always names healthy code.
STATE_FILE=$STACK_DIR/.last-deploy
# compose.yml falls back to /home/ubuntu/blueflare: always build the checkout this script runs from.
export BLUEFLARE_SRC=$ROOT
# Written by every rollback, with the rev it took off: the next deploy needs a person (scripts/autodeploy.sh).
# A deploy that passes removes it.
HOLD_FILE=$STACK_DIR/.deploy-hold
# The last compose.yml that passed a gate, while a newer one is in the stack and has not. It goes back when a
# deploy fails; left behind by a deploy that was cut off, it tells the next one that compose.yml is still owed.
COMPOSE_PREV=$STACK_DIR/.compose.prev.yml
# Services with a build: section; the others run pinned upstream images.
BUILT_SERVICES=(frontend api worker backup)

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { printf 'ABORT: %s\n' "$*" >&2; exit 1; }
# later: nothing was changed and the cause passes by itself; autodeploy.sh tries again on 75.
later() { printf 'ABORT: %s\n' "$*" >&2; exit 75; }
# deploy_lock: one deploy or rollback at a time. A child that may outlive the script must not inherit fd 7.
deploy_lock() {
  [[ -z ${BLUEFLARE_DEPLOY_LOCKED:-} ]] || return 0   # the caller holds it
  exec 7>"$STACK_DIR/.deploy.lock"
  flock -n 7 || later "another deploy or rollback is running"
}
compose() { (cd "$STACK_DIR" && docker compose "$@"); }
http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@" || true; }
# Empty output, not a failure, for a missing image: callers run under pipefail. run_id <service>: of the
# image its container runs.
img_id() { docker image inspect --format '{{.Id}}' "$1" 2>/dev/null | cut -c8-19 || true; }
run_id() { docker inspect --format '{{.Image}}' "blueflare-$1" 2>/dev/null | cut -c8-19 || true; }

# img_rev <image> — the git rev the image was built from: its OCI revision label, which
# deploy.sh sets through the BLUEFLARE_REV build arg. Empty for a missing image or one built
# before the label existed (it read "unknown"). run_rev <service> — the same of the image its
# container runs; the container has a copy of the label.
REV_LABEL='{{index .Config.Labels "org.opencontainers.image.revision"}}'
img_rev() { docker image inspect --format "$REV_LABEL" "$1" 2>/dev/null | grep -xE '[0-9a-f]{40}' || true; }
run_rev() { docker inspect --format "$REV_LABEL" "blueflare-$1" 2>/dev/null | grep -xE '[0-9a-f]{40}' || true; }

# oldest_rev <rev...> — the rev all the others descend from, so a diff from it covers every one.
# Empty when a rev is empty or unknown to the repo at $ROOT, or two of them are on diverged lines.
oldest_rev() {
  local r oldest=
  (( $# )) || return 0
  for r in "$@"; do
    if [[ -z $r ]] || ! git -C "$ROOT" cat-file -e "$r^{commit}" 2>/dev/null; then return 0; fi
    if [[ -z $oldest ]] || git -C "$ROOT" merge-base --is-ancestor "$r" "$oldest"; then
      oldest=$r
    elif ! git -C "$ROOT" merge-base --is-ancestor "$oldest" "$r"; then
      return 0
    fi
  done
  printf '%s\n' "$oldest"
}

is_built_service() {
  local s
  for s in "${BUILT_SERVICES[@]}"; do [[ $s == "$1" ]] && return 0; done
  return 1
}

# key_get <file> <key>: the last value of a key=value file; empty when the file or the key is missing.
key_get() {
  [[ -r $1 ]] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1
}
state_get() { key_get "$STATE_FILE" "$1"; }
hold() { printf 'rev=%s\n' "$1" >"$HOLD_FILE"; }

# state_write <rev> <prev_rev> <services...>
state_write() {
  local rev=$1 prev=$2 tmp
  shift 2
  tmp=$(mktemp "$STACK_DIR/.last-deploy.XXXXXX")
  printf 'rev=%s\nprev_rev=%s\nservices=%s\nat=%s\n' "$rev" "$prev" "$*" "$(date -Is)" >"$tmp"
  mv "$tmp" "$STATE_FILE"
}

# wait_healthy <service> [timeout-seconds]. api/frontend only turn `unhealthy`
# after 20 failed probes, so `unhealthy` is a verdict, not a transient.
wait_healthy() {
  local svc=$1 deadline=$((SECONDS + ${2:-300})) state=
  while (( SECONDS < deadline )); do
    state=$(docker inspect --format '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}/{{.State.ExitCode}}' "blueflare-$svc" 2>/dev/null) || state=missing
    case $state in
      running/healthy/*|running/none/*) log "  $svc: $state"; return 0 ;;
      running/starting/*|created/*|restarting/*) ;;
      # backup exited 0 when BACKUP_ENABLED=false before it idled; kept for old images.
      exited/none/0) [[ $svc == backup ]] && { log "  $svc: exited 0 (backup disabled)"; return 0; }
                     log "  $svc: $state"; return 1 ;;
      *) log "  $svc: $state"; return 1 ;;
    esac
    sleep 5
  done
  log "  $svc: still '$state' after timeout"
  return 1
}

# new_cache_version: for an api that was replaced. It no longer reads what the other version cached; that expires by itself.
# Never a reason to fail. An absent key reads as version 1 and INCR alone would make it 1 again (backend/src/cache.js).
new_cache_version() {
  timeout 15 docker exec blueflare-valkey valkey-cli -e EVAL "redis.call('SET', KEYS[1], '1', 'NX') return redis.call('INCR', KEYS[1])" 1 catalog:version >/dev/null 2>&1 \
    || log "  WARNING could not start a new cache version: pages may show what the other version cached for up to a day"
}

# page_has <url> <text>
page_has() {
  local body
  body=$(curl -s --max-time 15 "$1" || true)
  if [[ $body == *"$2"* ]]; then log "  $1 -> has $2"; else log "  $1 -> WITHOUT $2 (${#body} bytes)"; return 1; fi
}

# prod_check <file>: scripts/prod-check.mjs, the whole read-only check of the live site, into <file>.
# prod_failing [before] <after>: the public names of the checks that fail in <after>, without those that failed before.
prod_check() { node "$ROOT/scripts/prod-check.mjs" --out "$1"; }
prod_failing() { node "$ROOT/scripts/prod-check.mjs" --failing "$@"; }

# smoke — the probes from scripts/verify.sh plus the API and the public origin.
# Retries because a freshly started Next server renders its first list cold.
smoke() {
  local attempt p code bad slug person
  for attempt in 1 2 3; do
    bad=0
    code=$(http_code http://127.0.0.1:3100/healthz); [[ $code == 200 ]] || bad=1
    log "  :3100/healthz -> $code"
    # Next answers 200 for notFound() and error.tsx too, so a page must hold what it is for.
    for p in / "/list/phim-le?page=2" "/list/phim-le?page=3"; do
      page_has "http://127.0.0.1:3100$p" 'href="/movie/' || bad=1
    done
    code=$(http_code -X POST http://127.0.0.1:3100/api/internal/revalidate); [[ $code =~ ^(401|403|404)$ ]] || bad=1
    log "  unauthenticated POST revalidate -> $code (want 401/403/404)"
    code=$(http_code http://127.0.0.1:3200/api/health); [[ $code == 200 ]] || bad=1
    log "  :3200/api/health -> $code"
    # The detail page is the only route reading movie_credits, and it turns an API
    # failure into notFound() — so a broken credits query surfaces as 404 here, not
    # 5xx. The slug comes from the live catalog so the probe cannot rot.
    slug=$(curl -s --max-time 15 "http://127.0.0.1:3200/api/list?type=phim-le&page=1" | jq -r '.data.items[0].slug // empty' || true)
    if [[ -z $slug ]]; then
      log "  :3200/api/list returned no phim-le slug to probe"; bad=1
    else
      code=$(http_code "http://127.0.0.1:3200/api/movie/$slug"); [[ $code == 200 ]] || bad=1
      log "  :3200/api/movie/$slug -> $code"
      page_has "http://127.0.0.1:3100/movie/$slug" '<h1' || bad=1
      # Only a real person slug reaches listPersonMovies; an invented one 404s at the
      # lookup. Absent until the worker's first credits pass has run.
      person=$(curl -s --max-time 15 "http://127.0.0.1:3200/api/movie/$slug" | jq -r '.movie.people.cast[0].slug // empty' || true)
      if [[ -n $person ]]; then
        page_has "http://127.0.0.1:3100/person/$person" '<h1' || bad=1
      else
        log "  :3100/person skipped: $slug has no credits yet"
      fi
    fi
    code=$(http_code https://phim.bluesia.net/); [[ $code == 200 ]] || bad=1
    log "  https://phim.bluesia.net/ -> $code"
    (( bad == 0 )) && return 0
    if (( attempt < 3 )); then log "  smoke attempt $attempt failed, retrying in 15s"; sleep 15; fi
  done
  return 1
}

# cf_purge_reminder [dry] — a frontend deploy/rollback changes the /_next/static
# hashes, so Cloudflare's cached phim.bluesia.net HTML must be purged. The agent holds
# no Cloudflare token on purpose: this only tells the operator to purge by hand.
cf_purge_reminder() {
  local msg="ACTION (by hand): Cloudflare dashboard > bluesia.net > Caching > Configuration > Purge Cache > Custom Purge > Hostname: phim.bluesia.net (until then edge HTML may point at old chunks for up to ~60s + SWR)"
  if [[ ${1:-} == dry ]]; then printf 'WOULD REMIND %s\n' "$msg"; return 0; fi
  log "$msg"
  return 0
}

# rollback_image <service> — the id of the image a deploy that replaces the service must be able to go back to.
# The one its container runs, not :latest: a deploy cut off after its build left :latest on code that
# never passed a gate. An image of a rev that $STATE_FILE does not vouch for (the container of a deploy
# cut off after its recreate), or that the last rollback took off, is passed over for :latest, then for the
# :prev that deploy kept. Empty when the service has no image yet.
rollback_image() {
  local svc=$1 rev prev held image label first=
  rev=$(state_get rev) prev=$(state_get prev_rev) held=$(key_get "$HOLD_FILE" rev)
  if [[ $held == "$rev" ]]; then held=; fi   # still the recorded one: its rollback has not come to an end
  for image in "$(docker inspect --format '{{.Image}}' "blueflare-$svc" 2>/dev/null || true)" \
               "blueflare-$svc:latest" "blueflare-$svc:prev"; do
    image=$(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null) || continue
    first=${first:-$image}
    label=$(img_rev "$image")
    # No label (an image from before it existed) or no recorded rev: nothing to judge by.
    if [[ -z $label || -z $rev || ( $label != "$held" && -n $(rev_within "$label" "$rev" "$prev") ) ]]; then
      printf '%s\n' "$image"
      return 0
    fi
  done
  printf '%s\n' "$first"
}

# rev_within <rev> <recorded rev...> — prints yes when <rev> is one of the others or an ancestor of one.
rev_within() {
  local r=$1 other
  shift
  for other in "$@"; do
    if [[ -n $other ]] && git -C "$ROOT" merge-base --is-ancestor "$r" "$other" 2>/dev/null; then echo yes; return 0; fi
  done
}

# same_code <service> <rev> <rev>: is its image built from the same files at both? No when a rev is unknown here.
same_code() {
  local paths
  case $1 in
    frontend) paths=(frontend) ;;
    backup) paths=(infra/backup) ;;
    *) paths=(backend/src backend/migrations backend/package.json backend/package-lock.json backend/Dockerfile backend/.dockerignore) ;;
  esac
  git -C "$ROOT" diff --quiet --no-renames "$2" "$3" -- "${paths[@]}" 2>/dev/null
}

# undo_images <service...>: :latest goes back to :prev. What it was stays as :undone, not as :prev: rolling back
# once more must not bring the version back that was just taken off (rollback.sh --to undone does). A service with
# no :prev (its first build, e.g. a service new in compose.yml) has nothing to go back to: it is left on :latest
# with a warning, so the others still roll back.
undo_images() {
  local s prev
  for s in "$@"; do
    prev=$(img_id "blueflare-$s:prev")
    if [[ -z $prev ]]; then log "  $s: no blueflare-$s:prev image (first build); left on :latest"; continue; fi
    if [[ $(img_id "blueflare-$s:latest") != "$prev" ]]; then   # else a rollback that was cut off has been here
      docker tag "blueflare-$s:latest" "blueflare-$s:undone"
      docker tag "blueflare-$s:prev" "blueflare-$s:latest"
    fi
    log "  $s: :latest is now $prev"
  done
}

# recreate <service...> — move containers onto their current :latest image,
# without rebuilding and without touching dependencies. Containers already on
# that image are left alone.
recreate() {
  local s stale=()
  for s in "$@"; do
    [[ $(run_id "$s") == "$(img_id "blueflare-$s:latest")" ]] || stale+=("$s")
  done
  if (( ${#stale[@]} == 0 )); then log "  already on their current images: $*"; return 0; fi
  compose up -d --no-build --no-deps --force-recreate "${stale[@]}"
}
