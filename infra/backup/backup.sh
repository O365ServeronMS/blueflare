#!/usr/bin/env bash
# Blueflare offsite backup.
#
# Dumps PostgreSQL, proves the dump is readable, mirrors it to any
# S3-compatible object store, and prunes old copies on both ends.
#
# The target is deliberately generic rather than R2-specific: R2, Backblaze B2,
# Wasabi, MinIO and AWS S3 all differ only in endpoint and region, so switching
# provider is an env change, not a code change.
#
#   BACKUP_S3_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com   BACKUP_S3_REGION=auto
#   BACKUP_S3_ENDPOINT=https://s3.us-west-004.backblazeb2.com          BACKUP_S3_REGION=us-west-004
#   BACKUP_S3_ENDPOINT=https://s3.eu-central-1.amazonaws.com           BACKUP_S3_REGION=eu-central-1
#
# The dump stays local as well: restoring from disk is faster, and the object
# store can be unreachable exactly when it is needed.
#
# Usage: backup.sh [--once]
set -euo pipefail

# Unset = on exactly when the S3 credentials are there; BACKUP_ENABLED=false pauses it.
if [[ -n "${BACKUP_S3_ENDPOINT:-}" && -n "${BACKUP_S3_ACCESS_KEY_ID:-}" && -n "${BACKUP_S3_SECRET_ACCESS_KEY:-}" ]]; then
  ENABLED=${BACKUP_ENABLED:-true}
else
  ENABLED=${BACKUP_ENABLED:-false}
fi
INTERVAL=${BACKUP_INTERVAL_SECONDS:-86400}
START_DELAY=${BACKUP_START_DELAY_SECONDS:-300}
DIRECTORY=${BACKUP_DIR:-/backups}
KEEP_LOCAL=${BACKUP_KEEP_LOCAL:-3}
KEEP_REMOTE=${BACKUP_KEEP_REMOTE:-14}
PREFIX=${BACKUP_S3_PREFIX:-postgres/}
REGION=${BACKUP_S3_REGION:-auto}
BACKUP_S3_BUCKET=${BACKUP_S3_BUCKET:-blueflare-backups}
ONCE=${1:-}

EMPTY_SHA=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855

log() { printf '[backup] %s\n' "$*"; }
fail() { printf '[backup] %s\n' "$*" >&2; }

# Tell the worker, which sends the alerts (backend/src/opsSignals.js): report <ok|failed|off|paused> [error].
# last_success_at only moves on ok. Never fails the backup.
report() {
  local value sql
  case $1 in
    ok) value="jsonb_build_object('status', 'ok', 'last_success_at', now())" ;;
    *) value="jsonb_strip_nulls(jsonb_build_object('status', :'status', 'error', nullif(:'error', '')))" ;;
  esac
  sql="INSERT INTO ops_state AS s (key, value) VALUES ('backup', $value)
    ON CONFLICT (key) DO UPDATE SET value = (s.value - 'error') || EXCLUDED.value, updated_at = now()"
  PGPASSWORD="${POSTGRES_PASSWORD:-}" PGCONNECT_TIMEOUT=10 psql -X -q -v ON_ERROR_STOP=1 -v status="$1" -v error="${2:-}" \
    -h "${BACKUP_POSTGRES_HOST:-postgres}" -U "${POSTGRES_USER:-blueflare}" -d "${POSTGRES_DB:-blueflare}" <<<"$sql" >/dev/null \
    || fail "could not record the backup state ($1)"
}

if [[ "$ENABLED" != "true" && "$ENABLED" != "1" ]]; then
  log "BACKUP_ENABLED=$ENABLED; nothing to do"
  # Off because the S3 keys are missing is a fault once backups have worked; BACKUP_ENABLED=false is a decision.
  if [[ -n "${BACKUP_ENABLED:-}" ]]; then report paused; else report off; fi
  [[ "$ONCE" == "--once" ]] && exit 0
  # Idle instead of exiting: the service is `restart: unless-stopped` so a
  # reboot brings an enabled daemon back, and an exit would restart-loop.
  trap 'exit 0' TERM INT
  sleep infinity &
  wait
fi

for required in POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB \
                BACKUP_S3_ENDPOINT BACKUP_S3_BUCKET \
                BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY; do
  if [[ -z "${!required:-}" ]]; then
    fail "$required is required when BACKUP_ENABLED=true"
    exit 1
  fi
done

ENDPOINT=${BACKUP_S3_ENDPOINT%/}
HOST=${BACKUP_POSTGRES_HOST:-postgres}

# A dump is the whole database in one file; keep it owner-only.
umask 077
mkdir -p "$DIRECTORY"

# Signed S3 request. Every call needs the payload hash, so it is explicit
# rather than implied.
s3() {
  local method="$1" path="$2" payload_sha="$3"
  shift 3
  curl --fail --silent --show-error --retry 3 --retry-delay 5 \
    --request "$method" \
    --aws-sigv4 "aws:amz:$REGION:s3" \
    --user "$BACKUP_S3_ACCESS_KEY_ID:$BACKUP_S3_SECRET_ACCESS_KEY" \
    --header "x-amz-content-sha256: $payload_sha" \
    "$@" \
    "$ENDPOINT$path"
}

run_once() {
  local stamp target temporary object payload_sha size
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  target="$DIRECTORY/blueflare-$stamp.dump"
  temporary="$target.tmp"

  # --- dump, and prove it is readable before it counts as a backup ----------
  if ! PGPASSWORD="$POSTGRES_PASSWORD" pg_dump \
        -h "$HOST" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > "$temporary"; then
    rm -f "$temporary"
    fail "pg_dump failed"
    report failed "pg_dump failed"
    return 1
  fi
  if ! pg_restore --list < "$temporary" >/dev/null 2>&1; then
    rm -f "$temporary"
    fail "dump failed verification and was discarded"
    report failed "dump failed verification"
    return 1
  fi
  mv "$temporary" "$target"
  size=$(du -h "$target" | cut -f1)
  log "dump $(basename "$target") ($size)"

  # --- offsite -------------------------------------------------------------
  object="$PREFIX$(basename "$target")"
  payload_sha=$(sha256sum "$target" | cut -d' ' -f1)
  if ! s3 PUT "/$BACKUP_S3_BUCKET/$object" "$payload_sha" \
        --upload-file "$target" \
        --header 'content-type: application/octet-stream' >/dev/null; then
    fail "upload failed; $(basename "$target") exists only on this host"
    report failed "offsite upload failed"
    prune_local
    return 1
  fi
  log "offsite s3://$BACKUP_S3_BUCKET/$object"
  report ok

  prune_local
  prune_remote
}

# stale_dumps <days>: of the names on stdin, the dumps to delete. The newest one of each of the last <days> days that
# have one stays, and always the newest of all: every recreate of this container takes a dump, and counted one by one
# they pushed out those of the days before. A name that is not ours is neither counted nor deleted. The UTC stamp
# sorts chronologically, so no date is parsed.
stale_dumps() {
  local keep=$1 name day='' days=0
  sort -r | while read -r name; do
    [[ "$name" =~ ^blueflare-([0-9]{8})T[0-9]{6}Z\.dump$ ]] || continue
    if [[ "${BASH_REMATCH[1]}" != "$day" ]]; then
      day=${BASH_REMATCH[1]} days=$((days + 1))
      if (( days == 1 || days <= keep )); then continue; fi
    fi
    printf '%s\n' "$name"
  done
}

prune_local() {
  local stale
  ls "$DIRECTORY" | stale_dumps "$KEEP_LOCAL" \
    | while read -r stale; do
        rm -f "$DIRECTORY/$stale"
        log "prune local $stale"
      done
}

prune_remote() {
  local stale
  s3 GET "/$BACKUP_S3_BUCKET?list-type=2&prefix=$PREFIX" "$EMPTY_SHA" \
    | grep -o '<Key>[^<]*</Key>' | sed 's/<[^>]*>//g' \
    | while read -r stale; do printf '%s\n' "${stale#"$PREFIX"}"; done \
    | stale_dumps "$KEEP_REMOTE" \
    | while read -r stale; do
        s3 DELETE "/$BACKUP_S3_BUCKET/$PREFIX$stale" "$EMPTY_SHA" >/dev/null
        log "prune remote $PREFIX$stale"
      done
}

if [[ "$ONCE" == "--once" ]]; then
  run_once
  exit $?
fi

stopping=false
trap 'stopping=true; log "signal received, stopping after current backup"' TERM INT

log "started; every ${INTERVAL}s, first run in ${START_DELAY}s, keep the newest of ${KEEP_LOCAL} days local / ${KEEP_REMOTE} remote"
sleep "$START_DELAY" &
wait $! || true

while [[ "$stopping" == false ]]; do
  run_once || fail "backup cycle failed; retrying next interval"
  [[ "$stopping" == true ]] && break
  sleep "$INTERVAL" &
  wait $! || true
done
