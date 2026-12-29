#!/usr/bin/env bash
# Đồng bộ file vận hành từ repo sang thư mục stack.
# Repo là bản chuẩn; thư mục stack chỉ giữ bản copy + .env + data/.
# Không đụng .env và data/ — hai thứ đó chỉ tồn tại ở stack.
#
# Usage: infra/scripts/sync-stack.sh [--dry-run]
set -euo pipefail

# Repo: infra/scripts/ -> repo root. The stack dir keeps its flat layout (deploy/*).
SRC_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
STACK_DIR=${BLUEFLARE_STACK_DIR:-/opt/stacks/blueflare}
DRY=${1:-}

# Not while a deploy or rollback works on the same files. deploy.sh holds the lock and says so.
if [[ "$DRY" != "--dry-run" && -z "${BLUEFLARE_DEPLOY_LOCKED:-}" ]]; then
  exec 7>"$STACK_DIR/.deploy.lock"
  flock -n 7 || { echo "FAIL: a deploy or rollback is running; nothing was changed. Run this again when it has ended" >&2; exit 75; }
fi

copy() {
  local from="$1" to="$2"
  if [[ "$DRY" == "--dry-run" ]]; then
    diff -q "$from" "$to" >/dev/null 2>&1 && echo "same: $to" || echo "WOULD UPDATE: $to"
  else
    install -m "$3" "$from" "$to"
    echo "synced: $to"
  fi
}

copy "$SRC_DIR/infra/compose.yml" "$STACK_DIR/compose.yml" 644
# apply-env.sh validates .env against this file, so a stale copy means new
# required keys stop being checked. It is a template, never real secrets.
copy "$SRC_DIR/backend/.env.example" "$STACK_DIR/.env.example" 644
for f in "$SRC_DIR"/infra/scripts/*.sh; do
  [[ "$(basename "$f")" == "sync-stack.sh" ]] && continue
  copy "$f" "$STACK_DIR/deploy/$(basename "$f")" 755
done
for f in "$SRC_DIR"/infra/cloudflare/*.json; do
  copy "$f" "$STACK_DIR/deploy/$(basename "$f")" 644
done
# Mounted read-only into n8n at /workflows. Copying changes nothing in n8n: scripts/deploy.sh imports them.
[[ "$DRY" == "--dry-run" ]] || install -d -m 755 "$STACK_DIR/deploy/n8n" "$STACK_DIR/deploy/n8n/workflows"
for f in "$SRC_DIR"/infra/n8n/workflows/*.json; do
  copy "$f" "$STACK_DIR/deploy/n8n/workflows/$(basename "$f")" 644
done
echo
echo "Chưa áp dụng gì vào container. Tiếp theo:"
echo "  (cd $STACK_DIR && docker compose config)   # kiểm tra khô"
echo "  $STACK_DIR/deploy/apply-env.sh             # đổi cấu hình, không rebuild"
echo "  $SRC_DIR/scripts/deploy.sh                 # deploy code mới"
