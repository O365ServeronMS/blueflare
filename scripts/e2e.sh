#!/usr/bin/env bash
# Browser E2E + UI regression run (TESTING.md, spec §7). Everything is throwaway and on loopback:
#
#   scripts/e2e.sh                       run every spec against the committed screenshot baselines
#   scripts/e2e.sh --update-snapshots    regenerate the baselines under frontend/e2e/__screenshots__
#   scripts/e2e.sh --grep <pattern>      only the matching tests
#   scripts/e2e.sh --no-build            reuse frontend/.next even when sources are newer
#
# Steps: memory check -> backend/testkit/e2e-stack.js (throwaway Postgres + Valkey, fake upstream,
# seed, admin, API) -> next build when stale -> standalone copy (as the Dockerfile) -> cluster.mjs
# with 2 workers -> Playwright in mcr.microsoft.com/playwright:v1.66.0-noble -> teardown in a trap.
# Never touches production (127.0.0.1:3100/3200, blueflare-* containers, *.bluesia.net).
set -uo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
FRONTEND="$ROOT/frontend"
HEAVY_LOCK=${BF_TEST_HEAVY_LOCK:-/tmp/bf-test-heavy.lock}
PW_IMAGE=${PLAYWRIGHT_IMAGE:-mcr.microsoft.com/playwright:v1.66.0-noble}
E2E_MIN_MIB=${E2E_MIN_MIB:-2500}
# shellcheck source=lib/pull-image.sh
source "$ROOT/scripts/lib/pull-image.sh"

update=0 build=auto grep_args=()
while (($#)); do
  case "$1" in
    --update-snapshots) update=1 ;;
    --no-build) build=no ;;
    --grep) shift; grep_args=(--grep "${1:?--grep needs a pattern}") ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
  shift
done

# Heavy step: one at a time across agents. verify.sh does not hold the lock around us.
if [[ "${BF_TEST_HEAVY_LOCKED:-}" != 1 ]]; then
  exec 9>>"$HEAVY_LOCK"
  if ! flock -n 9; then
    echo "waiting for $HEAVY_LOCK (another heavy test step is running)"
    flock 9 || exit 1
  fi
  export BF_TEST_HEAVY_LOCKED=1
fi

mem_ok() {
  local need=$1 avail i
  for i in $(seq 1 24); do
    avail=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo)
    [[ "$avail" -ge "$need" ]] && return 0
    ((i == 1)) && echo "MemAvailable ${avail} MiB < ${need} MiB; waiting up to 2 min"
    sleep 5
  done
  echo "MemAvailable still ${avail} MiB < ${need} MiB: not running E2E (production shares this host)" >&2
  return 1
}

WORK=$(mktemp -d /tmp/bf-test-e2e.XXXXXX)
RESULTS="$WORK/results"
mkdir -p "$RESULTS"
STACK_PID="" CLUSTER_PID="" PW_NAME="bf-test-e2e-pw-$$" keep_work=0

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  docker rm -f "$PW_NAME" >/dev/null 2>&1
  for pid in $CLUSTER_PID $STACK_PID; do
    [[ -n "$pid" ]] && kill -TERM "$pid" 2>/dev/null
  done
  for pid in $CLUSTER_PID $STACK_PID; do
    [[ -z "$pid" ]] && continue
    for _ in $(seq 1 150); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    kill -KILL "$pid" 2>/dev/null
  done
  rm -rf "$WORK/app"
  if ((keep_work)); then
    echo "e2e artifacts (traces, diffs, logs): $WORK"
  else
    rm -rf "$WORK"
  fi
  exit "$code"
}
trap cleanup EXIT
# Interrupted (Ctrl-C, or TERM from a caller): keep the work dir, it is the only trace of a hang. A CI
# step timeout never reaches this script (the runner signals only the step's top shell, then kills
# it), so there cleanup never runs and ci.yml uploads $WORK without app/.
trap 'keep_work=1; exit 130' INT TERM

mem_ok 1500 || exit 1

# 1. frontend build when any source is newer than the last build.
cd "$FRONTEND" || exit 1
needs_build() {
  [[ -f .next/BUILD_ID && -f .next/standalone/server.js ]] || return 0
  [[ -n $(find src lib components public next.config.ts package-lock.json tsconfig.json postcss.config.mjs \
    -newer .next/BUILD_ID -type f \( ! -name '*.test.ts' ! -name '*.test.tsx' \) -print -quit 2>/dev/null) ]]
}
if [[ "$build" == auto ]] && needs_build; then
  echo "== next build (sources newer than .next)"
  npm run build >"$WORK/build.log" 2>&1 || { keep_work=1; tail -40 "$WORK/build.log"; echo "next build failed" >&2; exit 1; }
fi
[[ -f .next/standalone/server.js ]] || { echo "no .next/standalone build (run without --no-build)" >&2; exit 1; }

# 2. standalone copy, laid out as in the Dockerfile.
APP="$WORK/app"
cp -a .next/standalone "$APP"
mkdir -p "$APP/.next"
cp -a .next/static "$APP/.next/static"
cp -a public "$APP/public"
cp src/server/cluster.mjs "$APP/cluster.mjs"

mem_ok "$E2E_MIN_MIB" || exit 1

# 3. backend: throwaway Postgres/Valkey, fake upstream, seed, API.
STATE="$WORK/state.json"
echo "== backend stack"
(cd "$ROOT/backend" && exec node testkit/e2e-stack.js "$STATE") >"$WORK/stack.log" 2>&1 &
STACK_PID=$!
for _ in $(seq 1 1200); do
  [[ -s "$STATE" ]] && break
  kill -0 "$STACK_PID" 2>/dev/null || break
  sleep 0.1
done
if [[ ! -s "$STATE" ]]; then
  keep_work=1; tail -60 "$WORK/stack.log"; echo "e2e backend stack did not start" >&2; exit 1
fi
field() { node -e 'const s=require(process.argv[1]); process.stdout.write(String(s[process.argv[2]]))' "$STATE" "$1"; }
API_URL=$(field apiUrl)
CONTROL_URL=$(field controlUrl)
FRONTEND_PORT=$(field frontendPort)
WORKER_BASE_PORT=$(field workerBasePort)
echo "   api $API_URL, frontend :$FRONTEND_PORT (workers :$WORKER_BASE_PORT,:$((WORKER_BASE_PORT + 1)))"

# 4. frontend cluster with an explicit env (nothing from this shell leaks in).
echo "== frontend cluster"
(cd "$APP" && exec env -i PATH="$PATH" HOME="$WORK" NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 \
  PORT="$FRONTEND_PORT" HOSTNAME=127.0.0.1 FRONTEND_WORKERS=2 FRONTEND_WORKER_BASE_PORT="$WORKER_BASE_PORT" \
  FRONTEND_SERVER_ENTRY=server.js INTERNAL_CATALOG_URL="$API_URL" FRONTEND_REVALIDATE_SECRET=e2e \
  TURNSTILE_SITE_KEY= node cluster.mjs) >"$WORK/frontend.log" 2>&1 &
CLUSTER_PID=$!
up=0
for _ in $(seq 1 600); do
  kill -0 "$CLUSTER_PID" 2>/dev/null || break
  if [[ $(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$WORKER_BASE_PORT/healthz") == 200 &&
        $(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$((WORKER_BASE_PORT + 1))/healthz") == 200 &&
        $(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$FRONTEND_PORT/healthz") == 200 ]]; then
    up=1; break
  fi
  sleep 0.2
done
if ((!up)); then keep_work=1; tail -60 "$WORK/frontend.log"; echo "frontend cluster did not start" >&2; exit 1; fi
# The balancer marks a worker up only after its own /healthz probe; a revalidate POST before that is a 503.
for _ in $(seq 1 100); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'x-blueflare-revalidate: e2e' \
    -H 'content-type: application/json' --data '{"tags":["e2e-warmup"]}' "http://127.0.0.1:$FRONTEND_PORT/api/internal/revalidate")
  [[ "$code" == 200 ]] && break
  sleep 0.2
done

# 5. Playwright in the pinned container. --network host: the browser reaches the loopback stack.
echo "== playwright"
pw_args=(npx --no-install playwright test)
((update)) && pw_args+=(--update-snapshots)
pw_args+=("${grep_args[@]}")
pull_image "$PW_IMAGE" || { keep_work=1; echo "cannot pull $PW_IMAGE" >&2; exit 1; }
start=$SECONDS
docker run --rm --name "$PW_NAME" --init --network host --shm-size 512m --memory 2g \
  --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI=1 \
  -e E2E_BASE_URL="http://localhost:$FRONTEND_PORT" -e E2E_API_URL="$API_URL" -e E2E_CONTROL_URL="$CONTROL_URL" \
  -e E2E_WORKER_PORTS="$WORKER_BASE_PORT,$((WORKER_BASE_PORT + 1))" -e E2E_RUN_ID="$$" \
  -e E2E_REVALIDATE_SECRET=e2e -e E2E_OUTPUT_DIR=/results/out \
  -v "$FRONTEND:/work" -v "$RESULTS:/results" -w /work \
  "$PW_IMAGE" "${pw_args[@]}"
status=$?
echo "== playwright exited $status after $((SECONDS - start))s"
if ((status != 0)); then
  keep_work=1
  echo "--- frontend log tail"; tail -20 "$WORK/frontend.log"
  echo "--- stack log tail"; tail -20 "$WORK/stack.log"
fi
exit "$status"
