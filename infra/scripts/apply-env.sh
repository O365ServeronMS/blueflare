#!/usr/bin/env bash
# Validate the stack .env against the synced .env.example, then recreate the
# affected containers in place from the current images (no rebuild). Run this
# after editing the stack .env to ship a config-only change without a code deploy.
#
# Lives in the repo as infra/scripts/apply-env.sh; infra/scripts/sync-stack.sh
# copies it to the stack dir (/opt/stacks/blueflare), where it runs.
#
# Usage: /opt/stacks/blueflare/deploy/apply-env.sh
set -euo pipefail

STACK_DIR=${BLUEFLARE_STACK_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
ENV_FILE=${BLUEFLARE_ENV_FILE:-$STACK_DIR/.env}
EXAMPLE_FILE="$STACK_DIR/.env.example"
COMPOSE_FILE=${BLUEFLARE_COMPOSE_FILE:-$STACK_DIR/compose.yml}

# Keys whose value must not be empty and must not still be the .env.example
# placeholder in a production deploy.
REQUIRED_SECRETS=(
  IMAGE_SIGNING_SECRET
  POSTGRES_PASSWORD
  FRONTEND_REVALIDATE_SECRET
)

fail=0

if [[ ! -f "$ENV_FILE" ]]; then
  echo "FAIL: $ENV_FILE not found" >&2
  exit 1
fi

# A deploy also recreates these containers and writes compose.yml, so only one of the two at a time: the lock of
# scripts/lib/stack.sh, which is not here to be sourced. A caller that holds it sets BLUEFLARE_DEPLOY_LOCKED.
if [[ -z "${BLUEFLARE_DEPLOY_LOCKED:-}" ]]; then
  exec 7>"$STACK_DIR/.deploy.lock"
  flock -n 7 || { echo "FAIL: a deploy or rollback is running; nothing was changed. Run this again when it has ended" >&2; exit 75; }
fi

env_value() {
  local key="$1" file="$2"
  grep -E "^${key}=" "$file" | tail -n1 | cut -d= -f2- || true
}

echo "== validating $ENV_FILE against $EXAMPLE_FILE =="

while IFS= read -r key; do
  if ! grep -qE "^${key}=" "$ENV_FILE"; then
    echo "FAIL: $key is a live (uncommented) key in .env.example but missing from .env" >&2
    fail=1
  fi
done < <(grep -oE '^[A-Z][A-Z_0-9]*=' "$EXAMPLE_FILE" | tr -d '=' | sort -u)

for key in "${REQUIRED_SECRETS[@]}"; do
  value=$(env_value "$key" "$ENV_FILE")
  if [[ -z "$value" ]]; then
    echo "FAIL: $key is empty in .env — dependent features silently no-op instead of erroring" >&2
    fail=1
  elif [[ "$value" == replace-with-* ]]; then
    echo "FAIL: $key is still the .env.example placeholder value" >&2
    fail=1
  fi
done

# compose builds DATABASE_URL from POSTGRES_PASSWORD unless .env sets it, so the
# password must not need URL escaping (`openssl rand -hex` is fine, -base64 is not).
if [[ -z "$(env_value DATABASE_URL "$ENV_FILE")" ]] && \
   [[ ! "$(env_value POSTGRES_PASSWORD "$ENV_FILE")" =~ ^[A-Za-z0-9._~-]+$ ]]; then
  echo "FAIL: POSTGRES_PASSWORD has URL-unsafe characters; set DATABASE_URL with it percent-encoded" >&2
  fail=1
fi

if [[ "$fail" -ne 0 ]]; then
  echo "== validation failed, aborting before touching containers ==" >&2
  exit 1
fi
echo "== validation passed =="

echo "== docker compose config --quiet =="
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" config --quiet

# The worker exits at startup on these (assertOrchestratorConfig in backend/src/workerControl.js). Read as
# compose resolves them, quotes and comments included; the token itself is never printed.
read -r orchestrator token_length < <(docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" config --format json \
  | jq -r '.services.worker.environment | "\((.WORKER_ORCHESTRATOR // "") | if . == "" then "internal" else . end) \(.WORKER_CONTROL_TOKEN // "" | length)"')
if [[ "$orchestrator" != internal && "$orchestrator" != n8n ]]; then
  echo "FAIL: WORKER_ORCHESTRATOR must be internal or n8n; nothing was changed" >&2
  exit 1
fi
if [[ "$orchestrator" == n8n && "$token_length" -lt 32 ]]; then
  echo "FAIL: WORKER_ORCHESTRATOR=n8n needs a WORKER_CONTROL_TOKEN of at least 32 characters (openssl rand -hex 32); nothing was changed" >&2
  exit 1
fi

# n8n too: it shares WORKER_CONTROL_TOKEN with the worker.
echo "== recreating api, worker, frontend, n8n from existing images (no rebuild) =="
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d --no-build api worker frontend n8n 7>&-

api_port=$(env_value PORT "$ENV_FILE")
api_port=${api_port:-3200}
frontend_port=$(env_value FRONTEND_PORT "$ENV_FILE")
frontend_port=${frontend_port:-3100}

worker_state() { docker inspect --format "$1" blueflare-worker; }
# worker_reported <api/health body>: has the worker's present process written a heartbeat? One that cannot
# start leaves its predecessor's, which keeps api/health at 200 for up to 35 minutes. It must also have
# been up for 10 s, so that one that fails a little later is seen restarting instead.
worker_reported() {
  local started beat
  started=$(date -d "$(worker_state '{{.State.StartedAt}}')" +%s)
  beat=$(jq -r '.worker.heartbeat.updated_at // empty' <<<"$1")
  [[ -n "$beat" ]] && (( $(date -d "$beat" +%s) >= started && $(date +%s) >= started + 10 ))
}

echo "== smoke test =="
restarts=$(worker_state '{{.RestartCount}}')
for attempt in $(seq 1 20); do
  if (( $(worker_state '{{.RestartCount}}') > restarts )); then
    echo "FAIL: the worker keeps restarting: docker logs --tail 20 blueflare-worker" >&2
    exit 1
  fi
  if health=$(curl -fsS "http://127.0.0.1:${api_port}/api/health") && worker_reported "$health" && \
     curl -fsS "http://127.0.0.1:${frontend_port}/healthz" >/dev/null; then
    echo "healthz + api/health OK, the worker reports ($orchestrator mode)"
    break
  fi
  if [[ "$attempt" -eq 20 ]]; then
    echo "FAIL: services did not become healthy in time, or the worker wrote no heartbeat since it started" >&2
    exit 1
  fi
  sleep 3
done

secret=$(env_value FRONTEND_REVALIDATE_SECRET "$ENV_FILE")
echo "== pinging revalidate endpoint to flush stale render cache =="
revalidate_status=$(curl -s -o /dev/null -w '%{http_code}' \
  -X POST "http://127.0.0.1:${frontend_port}/api/internal/revalidate" \
  -H 'content-type: application/json' \
  -H "x-blueflare-revalidate: ${secret}" \
  -d '{"tags":["home"]}')
if [[ "$revalidate_status" != "200" ]]; then
  echo "WARN: revalidate ping returned HTTP $revalidate_status (expected 200)" >&2
else
  echo "revalidate OK"
fi

echo "== done =="
