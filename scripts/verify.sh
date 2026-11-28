#!/usr/bin/env bash
# Run the blueflare verification checklist (CLAUDE.md "Verification") and print
# one line per check. Exit 0 only if no check failed.
#
#   scripts/verify.sh            every check
#   scripts/verify.sh --changed  only the sections the working tree touches
#
# Read-only against production: it builds locally and probes the running
# containers on 127.0.0.1, but never restarts, syncs, or reloads anything.
set -uo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
STACK_ENV=${BLUEFLARE_STACK_DIR:-/opt/stacks/blueflare}/.env
LOG_DIR=$(mktemp -d /tmp/blueflare-verify.XXXXXX)
mode=all
[[ "${1:-}" == "--changed" ]] && mode=changed

changed=$(cd "$ROOT" && { git diff --name-only HEAD; git ls-files --others --exclude-standard; } | sort -u)
touches() { [[ "$mode" == all ]] || grep -Eq "$1" <<<"$changed"; }

pass=0 fail=0 warn=0

# run <name> <command...> — runs in a subshell from the repo root so no check
# can leave the next one in the wrong directory.
run() {
  local name=$1 log="$LOG_DIR/$1.log" start=$SECONDS; shift
  if (cd "$ROOT" && "$@") >"$log" 2>&1; then
    printf 'PASS  %-13s %4ss\n' "$name" $((SECONDS - start)); pass=$((pass + 1))
  else
    printf 'FAIL  %-13s %4ss  log: %s\n' "$name" $((SECONDS - start)) "$log"
    tail -n 30 "$log" | sed 's/^/      | /'
    fail=$((fail + 1))
  fi
}
skip() { printf 'SKIP  %-13s        %s\n' "$1" "$2"; }

http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@"; }

check_backend() {
  if [[ ! -d backend/node_modules ]]; then
    echo "backend/node_modules is missing: run 'npm ci' in backend/ (providers.test.js needs 'pg')."
    return 1
  fi
  # The TEST_DATABASE_URL-gated files run in check_backend_db instead, so nothing here is
  # skipped; with VERIFY_DB=0 they stay here and their DB tests skip.
  local files
  if [[ "${VERIFY_DB:-1}" == 0 ]]; then
    files=$(ls backend/test/*.test.js)
  else
    files=$(grep -L TEST_DATABASE_URL backend/test/*.test.js)
  fi
  cd backend && node --test $(sed 's#^backend/##' <<<"$files")
}

# The tests gated on TEST_DATABASE_URL skip in check_backend. Here they run against a
# throwaway PostgreSQL container on a loopback port, removed afterwards; production's
# database is never touched. The files share one database and some TRUNCATE it, so they
# run one at a time (--test-concurrency=1). VERIFY_DB=0 skips this check.
check_backend_db() {
  local name="bf-verify-pg-$$" port files i
  files=$(grep -l TEST_DATABASE_URL backend/test/*.test.js)
  trap 'docker rm -f "$name" >/dev/null 2>&1' RETURN
  docker run -d --rm --name "$name" -e POSTGRES_PASSWORD=verify -e POSTGRES_DB=bf_test \
    -p 127.0.0.1::5432 --memory 512m "${POSTGRES_IMAGE:-postgres:18.6-trixie}" >/dev/null || return 1
  for i in $(seq 1 30); do
    docker exec "$name" pg_isready -U postgres -d bf_test -h 127.0.0.1 >/dev/null 2>&1 && break
    sleep 1
  done
  port=$(docker port "$name" 5432/tcp | head -n1 | sed 's/.*://')
  [[ -n "$port" ]] || { echo "throwaway postgres did not publish a port"; return 1; }
  cd backend && TEST_DATABASE_URL="postgres://postgres:verify@127.0.0.1:$port/bf_test" \
    node --test --test-concurrency=1 $(sed 's#^backend/##' <<<"$files")
}

# vitest only runs what vitest.config.ts includes; a test file outside those
# globs silently never runs.
check_vitest_scope() {
  local stray
  stray=$(git ls-files -co --exclude-standard 'frontend/*.test.ts' 'frontend/*.test.tsx' \
    | grep -Ev '^frontend/((lib|src)/.*\.test\.ts|components/.*\.test\.tsx?)$')
  [[ -z "$stray" ]] && return 0
  echo "Test files outside vitest.config.ts include globs (never run):"
  echo "$stray"
  return 1
}

check_compose() {
  BLUEFLARE_ENV_FILE="$ROOT/backend/.env.example" docker compose --env-file "$ROOT/backend/.env.example" -f infra/compose.yml config --quiet
}

# Mirrors infra/scripts/apply-env.sh: every live (uncommented) key in .env.example must exist in the stack
# .env, or the next deploy aborts. Prints key names only, never values.
check_env_keys() {
  local key missing=0
  while IFS= read -r key; do
    grep -qE "^${key}=" "$STACK_ENV" || { echo "missing from $STACK_ENV: $key"; missing=1; }
  done < <(grep -oE '^[A-Z][A-Z_0-9]*=' backend/.env.example | tr -d '=' | sort -u)
  return "$missing"
}

# Stack .env keys that backend/.env.example does not document (neither as a live
# nor as a commented `# KEY=` line) are dead: a removed feature or a typo. Names only.
stray_env_keys() {
  local key stray=()
  while IFS= read -r key; do
    grep -qE "^#? ?${key}=" backend/.env.example || stray+=("$key")
  done < <(grep -oE '^[A-Z][A-Z_0-9]*=' "$STACK_ENV" | tr -d '=' | sort -u)
  ((${#stray[@]} == 0)) || printf '%s\n' "${stray[*]}"
}

# shellcheck is not installed on the VPS; bash -n still catches the syntax
# errors that would otherwise surface halfway through a deploy.
check_shell() {
  local f bad=0
  for f in scripts/*.sh scripts/lib/*.sh infra/scripts/*.sh infra/backup/*.sh; do
    [[ -e $f ]] || continue
    bash -n "$f" || { echo "syntax error: $f"; bad=1; }
  done
  return "$bad"
}

check_smoke() {
  local p code bad=0 slug person
  for p in /healthz "/list/phim-le?page=2" "/list/phim-le?page=3"; do
    code=$(http_code "http://127.0.0.1:3100$p")
    echo "$p -> $code"
    [[ "$code" == 200 ]] || bad=1
  done
  # /person/<slug> is data-dependent: before the first credits backfill there is
  # no person to probe, so a 404 here is a pass and only a 5xx is a failure.
  code=$(http_code "http://127.0.0.1:3100/person/khong-ton-tai-0")
  echo "/person/khong-ton-tai-0 -> $code"
  [[ "$code" -lt 500 ]] || bad=1
  # The detail page is the only route reading movie_credits, and it turns an API
  # failure into notFound() — so a broken credits query surfaces as 404 here, not
  # 5xx. The slug comes from the live catalog so the probe cannot rot.
  slug=$(curl -s --max-time 10 "http://127.0.0.1:3200/api/list?type=phim-le&page=1" | jq -r '.data.items[0].slug // empty')
  if [[ -z "$slug" ]]; then
    echo "/api/list returned no phim-le slug to probe"
    bad=1
  else
    code=$(http_code "http://127.0.0.1:3200/api/movie/$slug")
    echo "/api/movie/$slug -> $code"
    [[ "$code" == 200 ]] || bad=1
    code=$(http_code "http://127.0.0.1:3100/movie/$slug")
    echo "/movie/$slug -> $code"
    [[ "$code" == 200 ]] || bad=1
    # Only a real person slug reaches listPersonMovies; an invented one 404s at
    # the lookup. Absent until the worker's first credits pass has run.
    person=$(curl -s --max-time 10 "http://127.0.0.1:3200/api/movie/$slug" | jq -r '.movie.people.cast[0].slug // empty')
    if [[ -n "$person" ]]; then
      code=$(http_code "http://127.0.0.1:3100/person/$person")
      echo "/person/$person -> $code"
      [[ "$code" == 200 ]] || bad=1
    else
      echo "/person/<real> skipped: $slug has no credits yet"
    fi
  fi
  return "$bad"
}

check_revalidate() {
  local code
  code=$(http_code -X POST http://127.0.0.1:3100/api/internal/revalidate)
  echo "unauthenticated POST /api/internal/revalidate -> $code (want 401/403/404)"
  [[ "$code" =~ ^(401|403|404)$ ]]
}

cd "$ROOT" || exit 2
echo "blueflare verify ($mode) — logs in $LOG_DIR"

run whitespace git diff --check HEAD

if touches '^backend/'; then
  run backend check_backend
  if [[ "${VERIFY_DB:-1}" == 0 ]]; then
    skip backend-db "VERIFY_DB=0"
  else
    run backend-db check_backend_db
  fi
else
  skip backend "no backend/ changes"
  skip backend-db "no backend/ changes"
fi

if touches '^frontend/'; then
  run vitest-scope check_vitest_scope
  run vitest bash -c "cd frontend && npx vitest run"
  run build bash -c "cd frontend && npm run build"
else
  skip vitest "no frontend changes"
  skip build "no frontend changes"
fi

if touches '^infra/|^backend/\.env\.example$'; then
  run compose check_compose
else
  skip compose "no infra/ or .env.example changes"
fi

if touches '^(scripts|infra)/.*\.sh$'; then
  run shell check_shell
else
  skip shell "no shell script changes"
fi

if ! touches '^backend/\.env\.example$'; then
  skip env-keys "backend/.env.example unchanged"
elif [[ ! -r "$STACK_ENV" ]]; then
  skip env-keys "$STACK_ENV not readable"
else
  run env-keys check_env_keys
fi

if [[ -r "$STACK_ENV" ]] && stray=$(stray_env_keys) && [[ -n "$stray" ]]; then
  printf 'WARN  %-13s        in the stack .env but not in .env.example: %s\n' env-stray "$stray"
  warn=$((warn + 1))
fi

# Doc lint is advice, not a gate: broken links, CLAUDE.md budgets, doc map coverage.
if touches '\.md$'; then
  if docs=$(cd "$ROOT" && python3 scripts/lib/check-docs.py); then
    printf 'PASS  %-13s\n' docs; pass=$((pass + 1))
  else
    printf 'WARN  %-13s        %s\n' docs "$(tr '\n' ';' <<<"$docs")"
    warn=$((warn + 1))
  fi
else
  skip docs "no .md changes"
fi

# The smoke test probes the deployed containers, not the working tree.
run smoke check_smoke
run revalidate check_revalidate

# Worker health describes production, not the change: a warning, not a failure.
health=$(curl -s --max-time 10 http://127.0.0.1:3200/api/health | jq -c '{status, worker}' 2>/dev/null)
if [[ "$(jq -r '.status' <<<"$health" 2>/dev/null)" == ok ]]; then
  printf 'PASS  %-13s\n' api-health; pass=$((pass + 1))
else
  printf 'WARN  %-13s        production api/worker not healthy: %s (use the prod-health skill)\n' \
    api-health "${health:-no response}"
  warn=$((warn + 1))
fi

echo "== $pass passed, $fail failed, $warn warnings =="
[[ "$fail" -eq 0 ]]
