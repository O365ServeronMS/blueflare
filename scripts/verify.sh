#!/usr/bin/env bash
# Run the blueflare verification checklist (CLAUDE.md "Verification") and print
# one line per check. Exit 0 only if no check failed. Flags combine (`--ci --changed`).
#
#   scripts/verify.sh            the fast tier: every check
#   scripts/verify.sh --changed  only the sections the working tree touches
#   scripts/verify.sh --full     also the worker-cycle tests and scripts/e2e.sh
#   scripts/verify.sh --full-only  only the worker-cycle tests and scripts/e2e.sh (CI's full-tier job)
#   scripts/verify.sh --ci       skip the checks that probe production or read /opt/stacks
#
# VERIFY_LOG_DIR sets the log directory (CI uploads it on failure). With $GITHUB_STEP_SUMMARY set,
# the results are also written there as a markdown table; the terminal output does not change.
#
# Read-only against production: it builds locally, runs tests against throwaway
# bf-test-* containers on random loopback ports, and probes the running containers
# on 127.0.0.1, but never restarts, syncs, or reloads anything. Heavy steps (docker-
# backed tests, vitest coverage, next build) run one at a time across every agent
# under flock $HEAVY_LOCK, and only with enough MemAvailable: production shares the host.
set -uo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
STACK_ENV=${BLUEFLARE_STACK_DIR:-/opt/stacks/blueflare}/.env
if [[ -n "${VERIFY_LOG_DIR:-}" ]]; then
  LOG_DIR=$VERIFY_LOG_DIR
  mkdir -p "$LOG_DIR" || exit 2
else
  LOG_DIR=$(mktemp -d /tmp/blueflare-verify.XXXXXX)
fi
HEAVY_LOCK=${BF_TEST_HEAVY_LOCK:-/tmp/bf-test-heavy.lock}
RUN_START_MS=$(date +%s%3N)
# shellcheck source=lib/pull-image.sh
source "$ROOT/scripts/lib/pull-image.sh"
mode=all full=0 fullonly=0 ci=0
for arg in "$@"; do
  case "$arg" in
    --changed) mode=changed ;;
    --full) full=1 ;;
    --full-only) full=1 fullonly=1 ;;
    --ci) ci=1 ;;
    -h|--help) sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown flag: $arg (use --changed, --full, --full-only, --ci)" >&2; exit 2 ;;
  esac
done
if ((fullonly)) && [[ "$mode" == changed ]]; then
  echo "--full-only runs the whole full tier; it does not combine with --changed" >&2
  exit 2
fi

changed=$(cd "$ROOT" && { git diff --name-only HEAD; git ls-files --others --exclude-standard; } | sort -u)
touches() { [[ "$mode" == all ]] || grep -Eq "$1" <<<"$changed"; }

pass=0 fail=0 warn=0

# record <PASS|FAIL|SKIP|WARN> <name> <seconds or -> <note>: every result line printed below is also
# recorded, in order, for the $GITHUB_STEP_SUMMARY table. US (\x1f) separates the fields.
results=()
record() { results+=("$1"$'\x1f'"$2"$'\x1f'"$3"$'\x1f'"$4"); }

# run <name> <command...> — runs in a subshell from the repo root so no check
# can leave the next one in the wrong directory.
run() {
  local name=$1 log="$LOG_DIR/$1.log" start=$SECONDS; shift
  write_summary "$name"
  if (cd "$ROOT" && "$@") >"$log" 2>&1; then
    printf 'PASS  %-13s %4ss\n' "$name" $((SECONDS - start)); pass=$((pass + 1))
    record PASS "$name" $((SECONDS - start)) ""
  else
    printf 'FAIL  %-13s %4ss  log: %s\n' "$name" $((SECONDS - start)) "$log"
    tail -n 30 "$log" | sed 's/^/      | /'
    fail=$((fail + 1))
    record FAIL "$name" $((SECONDS - start)) "$log"
  fi
}
skip() { printf 'SKIP  %-13s        %s\n' "$1" "$2"; record SKIP "$1" - "$2"; }

http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@"; }

# wait_mem <MiB>: wait up to 2 minutes for MemAvailable to reach <MiB>, else fail the step.
wait_mem() {
  local need=$1 avail i
  for i in $(seq 1 24); do
    avail=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo 2>/dev/null)
    [[ -z "$avail" || "$avail" -ge "$need" ]] && return 0
    ((i == 1)) && echo "MemAvailable ${avail} MiB < ${need} MiB; waiting up to 2 min"
    sleep 5
  done
  echo "MemAvailable still ${avail} MiB < ${need} MiB: not running this step (production shares this host)"
  return 1
}

# heavy <command...>: run under the shared heavy-step lock after the memory check.
# BF_TEST_HEAVY_LOCKED=1 marks a caller that already holds the lock (flock is not
# re-entrant across processes), so nested scripts must not take it again.
heavy() {
  if [[ "${BF_TEST_HEAVY_LOCKED:-}" == 1 ]]; then
    wait_mem "${HEAVY_MIN_MIB:-1500}" && "$@"
    return
  fi
  (
    if ! flock -n 9; then
      echo "waiting for $HEAVY_LOCK (another heavy test step is running)"
      flock 9 || exit 1
    fi
    export BF_TEST_HEAVY_LOCKED=1
    wait_mem "${HEAVY_MIN_MIB:-1500}" || exit 1
    "$@"
  ) 9>>"$HEAVY_LOCK"
}

# start_test_services <purpose>: throwaway PostgreSQL + Valkey named bf-test-<purpose>-*-$$ on
# random loopback ports; exports TEST_DATABASE_URL and TEST_REDIS_URL. Call it inside a run()
# subshell: the traps remove both containers when that subshell ends, however it ends.
start_test_services() {
  local pg="bf-test-$1-pg-$$" vk="bf-test-$1-valkey-$$" i pg_port vk_port
  local pg_image=${POSTGRES_IMAGE:-postgres:18.6-trixie} vk_image=${VALKEY_IMAGE:-valkey/valkey:9.2-trixie}
  # shellcheck disable=SC2064 # expand the names now
  trap "docker rm -f -v $pg $vk >/dev/null 2>&1" EXIT
  # shellcheck disable=SC2064
  trap "docker rm -f -v $pg $vk >/dev/null 2>&1; exit 130" INT TERM
  # tmpfs: the image declares VOLUME /var/lib/postgresql; without it each run left an anonymous volume.
  pull_image "$pg_image" && pull_image "$vk_image" || return 1
  docker run -d --rm --name "$pg" --tmpfs /var/lib/postgresql -e POSTGRES_PASSWORD=verify -e POSTGRES_DB=bf_test \
    -p 127.0.0.1::5432 --memory 512m "$pg_image" >/dev/null || return 1
  docker run -d --rm --name "$vk" -p 127.0.0.1::6379 --memory 128m "$vk_image" >/dev/null || return 1
  for i in $(seq 1 60); do
    docker exec "$pg" pg_isready -U postgres -d bf_test -h 127.0.0.1 >/dev/null 2>&1 && break
    sleep 1
  done
  for i in $(seq 1 30); do
    [[ "$(docker exec "$vk" valkey-cli ping 2>/dev/null)" == PONG ]] && break
    sleep 1
  done
  pg_port=$(docker port "$pg" 5432/tcp | head -n1 | sed 's/.*://')
  vk_port=$(docker port "$vk" 6379/tcp | head -n1 | sed 's/.*://')
  [[ -n "$pg_port" && -n "$vk_port" ]] || { echo "throwaway postgres/valkey did not publish a port"; return 1; }
  export TEST_DATABASE_URL="postgres://postgres:verify@127.0.0.1:$pg_port/bf_test"
  export TEST_REDIS_URL="redis://127.0.0.1:$vk_port"
}

# c8 over backend/src (--all: files no test loads count as 0%). The summary is the ratchet's input.
C8=(node_modules/.bin/c8 --all --src src --include 'src/**' --reporter=json-summary --reporter=text-summary
  --reports-dir coverage --temp-directory coverage/tmp)

backend_ready() {
  if [[ ! -d backend/node_modules ]]; then
    echo "backend/node_modules is missing: run 'npm ci' in backend/ (providers.test.js needs 'pg')."
    return 1
  fi
  [[ -x backend/node_modules/.bin/c8 ]] || { echo "c8 is missing: run 'npm ci' in backend/."; return 1; }
}

# Unit tests under c8 (a fresh coverage temp dir). The TEST_DATABASE_URL-gated files run in
# check_backend_db instead, so nothing here is skipped; with VERIFY_DB=0 they stay here, their
# DB tests skip, and this run alone writes the coverage summary.
check_backend() {
  backend_ready || return 1
  local files
  if [[ "${VERIFY_DB:-1}" == 0 ]]; then
    files=$(ls backend/test/*.test.js)
  else
    files=$(grep -L TEST_DATABASE_URL backend/test/*.test.js)
  fi
  cd backend || return 1
  # shellcheck disable=SC2046 # one word per file
  "${C8[@]}" node --test $(sed 's#^backend/##' <<<"$files") && return 0
  rm -f coverage/coverage-summary.json  # a failed run's numbers would trip the ratchet
  return 1
}

# The tests gated on TEST_DATABASE_URL skip in check_backend. Here they run against throwaway
# PostgreSQL and Valkey containers (TEST_DATABASE_URL, TEST_REDIS_URL), removed afterwards;
# production is never touched. Every file that writes copies its own database from a template; the files
# still run one at a time (--test-concurrency=1) because production shares this host. Coverage merges
# into check_backend's (--clean=false), so the summary covers both.
# VERIFY_DB=0 skips this check.
check_backend_db() {
  backend_ready || return 1
  local files
  files=$(grep -l TEST_DATABASE_URL backend/test/*.test.js)
  start_test_services db || return 1
  cd backend || return 1
  # shellcheck disable=SC2046
  "${C8[@]}" --clean=false node --test --test-concurrency=1 $(sed 's#^backend/##' <<<"$files") && return 0
  rm -f coverage/coverage-summary.json
  return 1
}

# --full: backend files gated on TEST_WORKER_CYCLE spawn the real worker, whose c8 numbers go to their
# own summary (the ratchet's `worker-cycle` side): the fast tier's summary must not depend on this one
# having run. Only src/worker*.js: the fast tier measures the modules the cycle calls.
check_worker_cycle() {
  backend_ready || return 1
  start_test_services cycle || return 1
  cd backend || return 1
  # shellcheck disable=SC2046
  TEST_WORKER_CYCLE=1 node_modules/.bin/c8 --all --src src --include 'src/worker*.js' --reporter=json-summary \
    --reporter=text-summary --reports-dir coverage/worker-cycle --temp-directory coverage/worker-cycle/tmp \
    node --test --test-concurrency=1 $(sed 's#^backend/##' <<<"$1") && return 0
  rm -f coverage/worker-cycle/coverage-summary.json
  return 1
}

check_vitest() {
  cd frontend || return 1
  if [[ -d node_modules/@vitest/coverage-v8 ]]; then
    npx vitest run --coverage && return 0
    rm -f coverage/coverage-summary.json
    return 1
  fi
  echo "notice: @vitest/coverage-v8 is not installed; running without coverage"
  npx vitest run
}

# check_coverage <sides>: this run's summaries against coverage-baseline.json (the ratchet's own unit
# test runs in `scripts`).
check_coverage() {
  node scripts/coverage-ratchet.mjs check --sides "$1" --since "$RUN_START_MS"
}

# vitest only runs what vitest.config.ts includes; a test file outside those
# globs silently never runs.
check_vitest_scope() {
  local stray
  # Mirrors "{lib,src}/**/*.test.{ts,tsx}" and "components/**/*.test.{ts,tsx}".
  stray=$(git ls-files -co --exclude-standard 'frontend/*.test.ts' 'frontend/*.test.tsx' \
    | grep -Ev '^frontend/(lib|src|components)/.*\.test\.tsx?$')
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

# Unit tests of the repo scripts themselves (the deploy CI gate with a fake gh, deploy and rollback of
# n8n with a fake docker, the coverage ratchet) and the n8n workflow contract.
check_scripts() {
  node --test scripts/*.test.mjs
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

# md_cell <text>: one markdown table cell (pipes escaped, newlines flattened).
md_cell() { local t=${1//|/\\|}; printf '%s' "${t//$'\n'/ }"; }

# write_summary [running-check]: the results so far as markdown in $GITHUB_STEP_SUMMARY (GitHub
# Actions); no-op elsewhere. run() rewrites it before each check with that check as RUNNING: a step
# timeout signals only this shell and kills it ~5 s later (ci-trial 2026-12-16), so no trap could
# finish the table, but the runner still publishes what the file holds. The last call adds coverage,
# the failed logs and the totals.
write_summary() {
  [[ -n "${GITHUB_STEP_SUMMARY:-}" ]] || return 0
  local running=${1:-} r status name secs note cov
  {
    printf '\n### verify.sh (%s)\n\n' "$flags"
    printf '| Check | Result | Time | Note |\n| --- | --- | --- | --- |\n'
    for r in "${results[@]}"; do
      IFS=$'\x1f' read -r status name secs note <<<"$r"
      [[ "$status" == FAIL ]] && { status="**FAIL**"; note="log below"; }
      [[ "$secs" == - ]] && secs="" || secs="${secs}s"
      printf '| `%s` | %s | %s | %s |\n' "$name" "$status" "$secs" "$(md_cell "$note")"
    done
    if [[ -n "$running" ]]; then
      printf '| `%s` | **RUNNING** | | the step ended here (timeout or kill); its log is in the artifact |\n' "$running"
      return 0
    fi
    cov=$(grep -hE '^(backend|frontend|worker-cycle): total |DROP > |^notice: ' "$LOG_DIR/coverage.log" "$LOG_DIR/cycle-cov.log" 2>/dev/null)
    if [[ -n "$cov" ]]; then
      printf '\n**Coverage (lines)**\n\n'
      while IFS= read -r r; do printf -- '- %s\n' "$(md_cell "$r")"; done <<<"$cov"
    fi
    for r in "${results[@]}"; do
      IFS=$'\x1f' read -r status name secs note <<<"$r"
      [[ "$status" == FAIL ]] || continue
      printf '\n<details><summary><code>%s</code> failed: last 30 log lines</summary>\n\n````text\n' "$name"
      tail -n 30 "$note" 2>/dev/null
      printf '\n````\n\n</details>\n'
    done
    printf '\n**%s passed, %s failed, %s warnings**\n' "$pass" "$fail" "$warn"
  } >"$GITHUB_STEP_SUMMARY"
}

cd "$ROOT" || exit 2
flags=$mode
((full)) && flags+=" full"
((fullonly)) && flags+="-only"
((ci)) && flags+=" ci"
echo "blueflare verify ($flags) — logs in $LOG_DIR"

# --full-only (CI's full-tier job): the fast tier runs in its own job.
if ((fullonly)); then
  skip fast-tier "--full-only: whitespace, unit, DB, vitest, build, coverage, lint run elsewhere"
else
  run whitespace git diff --check HEAD

  if touches '^backend/'; then
    run backend check_backend
    if [[ "${VERIFY_DB:-1}" == 0 ]]; then
      skip backend-db "VERIFY_DB=0"
    else
      run backend-db heavy check_backend_db
    fi
  else
    skip backend "no backend/ changes"
    skip backend-db "no backend/ changes"
  fi

  if touches '^frontend/'; then
    run vitest-scope check_vitest_scope
    run vitest heavy check_vitest
    run build heavy bash -c "cd frontend && npm run build"
  else
    skip vitest "no frontend changes"
    skip build "no frontend changes"
  fi

  # After backend-db and vitest: compares only the summaries this run wrote.
  run coverage check_coverage backend,frontend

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

  # Also what the n8n workflow contract compares (the workflow, compose and the phase list) and the steps of deploy.yml.
  if touches '^scripts/|^\.github/workflows/|^infra/(n8n/|scripts/|backup/|compose\.yml$)|^backend/(src/workerPhases\.js|\.env\.example)$'; then
    run scripts check_scripts
  else
    skip scripts "no scripts/, infra/scripts/, infra/backup/ or workflow changes"
  fi

  if ((ci)); then
    skip env-keys "--ci: no stack .env"
  elif ! touches '^backend/\.env\.example$'; then
    skip env-keys "backend/.env.example unchanged"
  elif [[ ! -r "$STACK_ENV" ]]; then
    skip env-keys "$STACK_ENV not readable"
  else
    run env-keys check_env_keys
  fi

  if ((!ci)) && [[ -r "$STACK_ENV" ]] && stray=$(stray_env_keys) && [[ -n "$stray" ]]; then
    printf 'WARN  %-13s        in the stack .env but not in .env.example: %s\n' env-stray "$stray"
    warn=$((warn + 1))
    record WARN env-stray - "in the stack .env but not in .env.example: $stray"
  fi

  # Doc lint is advice, not a gate: broken links, CLAUDE.md budgets, doc map coverage.
  if touches '\.md$'; then
    if docs=$(cd "$ROOT" && python3 scripts/lib/check-docs.py); then
      printf 'PASS  %-13s\n' docs; pass=$((pass + 1))
      record PASS docs - ""
    else
      printf 'WARN  %-13s        %s\n' docs "$(tr '\n' ';' <<<"$docs")"
      warn=$((warn + 1))
      record WARN docs - "$(tr '\n' ';' <<<"$docs")"
    fi
  else
    skip docs "no .md changes"
  fi
fi

# The full tier: written by later phases, so a missing piece is a SKIP, not a failure.
if ((full)); then
  cycle_files=$(grep -l TEST_WORKER_CYCLE backend/test/*.test.js 2>/dev/null)
  if [[ -z "$cycle_files" ]]; then
    skip worker-cycle "no TEST_WORKER_CYCLE test files yet"
  else
    run worker-cycle heavy check_worker_cycle "$cycle_files"
    run cycle-cov check_coverage worker-cycle
  fi
  # e2e.sh checks memory and takes $HEAVY_LOCK itself; holding it here would deadlock.
  if [[ -x scripts/e2e.sh ]]; then
    run e2e scripts/e2e.sh
  else
    skip e2e "scripts/e2e.sh does not exist yet"
  fi
fi

if ((ci)); then
  skip smoke "--ci: probes production"
  skip revalidate "--ci: probes production"
  skip api-health "--ci: probes production"
elif ((fullonly)); then
  skip production "--full-only: smoke, revalidate and api-health run with the fast tier"
else
  # The smoke test probes the deployed containers, not the working tree.
  run smoke check_smoke
  run revalidate check_revalidate

  # Worker health describes production, not the change: a warning, not a failure.
  health=$(curl -s --max-time 10 http://127.0.0.1:3200/api/health | jq -c '{status, worker}' 2>/dev/null)
  if [[ "$(jq -r '.status' <<<"$health" 2>/dev/null)" == ok ]]; then
    printf 'PASS  %-13s\n' api-health; pass=$((pass + 1))
    record PASS api-health - ""
  else
    printf 'WARN  %-13s        production api/worker not healthy: %s (use the prod-health skill)\n' \
      api-health "${health:-no response}"
    warn=$((warn + 1))
    record WARN api-health - "production api/worker not healthy: ${health:-no response}"
  fi
fi

echo "== $pass passed, $fail failed, $warn warnings =="
write_summary
[[ "$fail" -eq 0 ]]
